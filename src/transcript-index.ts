import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  CompactionEntry,
  type ConversationId,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Harness,
} from "@earendil-works/pi-durable";
import type { Message } from "@earendil-works/pi-ai";
import * as Predicate from "effect/Predicate";
import { summaryText } from "./compaction-summary";
import { redact, redactedJson, redactText } from "./diagnostics";

export const TOOL_TEXT_CHARS = 8_000;

const TEXT_CHARS = 32_000;

export const BACKFILL_SLICE = 200;

export const BACKFILL_DONE_KEY = "migration:transcript-index";

const BACKFILL_CURSOR_KEY = "transcript-index:backfill-cursor";

const LATEST_AT_KEY = "indexed-through";

const UNINDEXED_TOOLS = new Set(["dolly"]);

const PAGE = 100;

export type TranscriptRole = "user" | "assistant" | "toolResult" | "compaction";

export type TranscriptPart = {
  seq: number;
  role: TranscriptRole;
  kind: "text" | "toolCall" | "toolResult" | "summary";
  tool?: string;
  at?: number;
  text: string;
};

export const clip = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit)}… [clipped]` : text;

type Content = Exclude<Message, { role: "system" }>["content"];

const textOf = (content: Content) =>
  Predicate.isString(content)
    ? content
    : content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n\n");

export function entryParts(entry: EntryRecord, secrets: readonly string[]): TranscriptPart[] {
  const parts: TranscriptPart[] = [];
  const compaction = entry.kind === CompactionEntry.kind;
  let seq = 0;

  const add = (part: Omit<TranscriptPart, "seq" | "text">, redacted: string, limit: number) => {
    const safe = clip(redacted.trim(), limit);

    seq += 1;

    if (safe) parts.push({ ...part, seq, text: safe });
  };

  for (const message of entry.model ?? []) {
    const at = "timestamp" in message ? message.timestamp : undefined;

    if (compaction) {
      const summary = summaryText(textOf(message.content));

      add({ role: "compaction", kind: "summary", at }, redact(summary, secrets), TEXT_CHARS);
    } else if (message.role === "user") {
      add({ role: "user", kind: "text", at }, redact(textOf(message.content), secrets), TEXT_CHARS);
    } else if (message.role === "assistant") {
      add(
        { role: "assistant", kind: "text", at },
        redact(textOf(message.content), secrets),
        TEXT_CHARS,
      );

      for (const block of message.content)
        if (block.type === "toolCall" && !UNINDEXED_TOOLS.has(block.name))
          add(
            { role: "assistant", kind: "toolCall", tool: block.name, at },
                                                                                         
            `${block.name} ${redactedJson(block.arguments ?? {}, secrets)}`,
            TOOL_TEXT_CHARS,
          );
    } else if (message.role === "toolResult" && !UNINDEXED_TOOLS.has(message.toolName)) {
      add(
        { role: "toolResult", kind: "toolResult", tool: message.toolName, at },
                                                                                         
        redactText(textOf(message.content), secrets),
        TOOL_TEXT_CHARS,
      );
    }
  }

  return parts;
}

export interface TranscriptIndexDeps {
  harness: () => Harness;
  storage: DurableObjectStorage;
                                                     
  secrets: () => Promise<readonly string[]>;
}

export class TranscriptIndex {
                                                                              
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly sql: SqlStorage,
    private readonly deps: TranscriptIndexDeps,
  ) {
    sql.exec(`CREATE TABLE IF NOT EXISTS app_transcript_text (
      id INTEGER PRIMARY KEY,
      entry_id INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      conversation_id INTEGER NOT NULL,
      role TEXT NOT NULL,
      kind TEXT NOT NULL,
      tool TEXT,
      at INTEGER,
      text TEXT NOT NULL,
      UNIQUE (entry_id, seq)
    )`);
    sql.exec(
      `CREATE INDEX IF NOT EXISTS app_transcript_text_by_conversation ON app_transcript_text (conversation_id, entry_id)`,
    );
    sql.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS app_transcript_fts USING fts5(
      text,
      content = 'app_transcript_text',
      content_rowid = 'id',
      tokenize = 'porter unicode61'
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS app_transcript_watermark (
      conversation_id INTEGER PRIMARY KEY,
      last_entry_id INTEGER NOT NULL
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS app_transcript_meta (
      key TEXT PRIMARY KEY,
      value INTEGER
    )`);
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);

    this.queue = run.catch(() => undefined);

    return run;
  }

  watermark(conversationId: ConversationId): number {
    const row = this.sql
      .exec<{ last_entry_id: number }>(
        `SELECT last_entry_id FROM app_transcript_watermark WHERE conversation_id = ?`,
        conversationId,
      )
      .toArray()[0];

    return row?.last_entry_id ?? 0;
  }

  index(conversationId: ConversationId, budget = Number.POSITIVE_INFINITY) {
    return this.serial(() => this.indexNow(conversationId, budget));
  }

  private async indexNow(conversationId: ConversationId, budget: number) {
    const conversation = await this.deps.harness().conversation(conversationId, BACKGROUND_CONTEXT);

    if (!conversation) return { indexed: 0, complete: true };

    const secrets = await this.deps.secrets();
    const from = this.watermark(conversationId);
    let indexed = 0;
    let cursor: Cursor | undefined;

    do {
      // SAFETY: entry IDs are integers; the bound is the next one after the watermark.
      const page = await conversation.entries(
        { order: "ascending", minEntryId: (from + 1) as EntryId },
        Math.min(PAGE, budget - indexed),
        cursor,
        BACKGROUND_CONTEXT,
      );

      this.write(conversationId, page.items, secrets);
      indexed += page.items.length;
      cursor = page.next;
    } while (cursor && indexed < budget);

    return { indexed, complete: cursor === undefined };
  }

  private write(
    conversationId: ConversationId,
    entries: readonly EntryRecord[],
    secrets: readonly string[],
  ) {
    if (!entries.length) return;

    this.deps.storage.transactionSync(() => {
      let latest: number | undefined;

      for (const entry of entries) {
                                                                                       
        if (entry.conversationId !== conversationId) continue;

        for (const part of entryParts(entry, secrets)) {
          if (part.at !== undefined) latest = Math.max(latest ?? part.at, part.at);

          const inserted = this.sql
            .exec<{ id: number }>(
              `INSERT INTO app_transcript_text (entry_id, seq, conversation_id, role, kind, tool, at, text)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (entry_id, seq) DO NOTHING
               RETURNING id`,
              entry.id,
              part.seq,
              conversationId,
              part.role,
              part.kind,
              part.tool ?? null,
              part.at ?? null,
              part.text,
            )
            .toArray()[0];

          if (inserted)
            this.sql.exec(
              `INSERT INTO app_transcript_fts (rowid, text) VALUES (?, ?)`,
              inserted.id,
              part.text,
            );
        }
      }

      if (latest !== undefined) {

        const through = this.indexedThrough();

        this.sql.exec(
          `INSERT INTO app_transcript_meta (key, value) VALUES (?, ?)
           ON CONFLICT (key) DO UPDATE SET value = max(coalesce(value, excluded.value), excluded.value)`,
          LATEST_AT_KEY,
          Math.max(through ?? latest, latest),
        );
      }

      this.sql.exec(
        `INSERT INTO app_transcript_watermark (conversation_id, last_entry_id) VALUES (?, ?)
         ON CONFLICT (conversation_id) DO UPDATE SET last_entry_id = max(last_entry_id, excluded.last_entry_id)`,
        conversationId,
        entries.at(-1)!.id,
      );
    });
  }

  async backfillSlice(budget = BACKFILL_SLICE): Promise<boolean> {
    const { storage } = this.deps;

    if (await storage.get(BACKFILL_DONE_KEY)) return true;

    const start = (await storage.get<number>(BACKFILL_CURSOR_KEY)) ?? 0;
    let remaining = budget;
    let cursor: Cursor | undefined;

    do {
      const page = await this.deps
        .harness()
        .commit((tx) => tx.scanConversations({}, PAGE, cursor), BACKGROUND_CONTEXT);

      for (const record of page.items) {
        if (record.id < start) continue;

        const { indexed, complete } = await this.index(record.id, remaining);

        remaining -= indexed;

        if (!complete) {
          await storage.put(BACKFILL_CURSOR_KEY, record.id);

          return false;
        }

        if (remaining <= 0) {
          await storage.put(BACKFILL_CURSOR_KEY, record.id + 1);

          return false;
        }
      }

      cursor = page.next;
    } while (cursor);

    await storage.put(BACKFILL_DONE_KEY, true);
    await storage.delete(BACKFILL_CURSOR_KEY);

    return true;
  }

  async backfill() {
    while (!(await this.backfillSlice())) {
                                                          
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  search(filter: SearchFilter) {
    try {
      return { ...searchIndex(this.sql, filter), quoted: false };
    } catch (error) {
      if (!/fts5|syntax|no such column|unterminated/i.test(String(error))) throw error;

      return {
        ...searchIndex(this.sql, { ...filter, query: quoteQuery(filter.query) }),
        quoted: true,
      };
    }
  }

  secrets() {
    return this.deps.secrets();
  }

  indexedThrough() {
    return indexedThrough(this.sql);
  }

  async backfillComplete() {
    return Boolean(await this.deps.storage.get(BACKFILL_DONE_KEY));
  }
}

export const SEARCH_ROLES = ["user", "assistant", "tool", "compaction"] as const;

export type SearchRole = (typeof SEARCH_ROLES)[number];

export type SearchFilter = {
  query: string;
                                                     
  conversations?: readonly number[];
  since?: number;
  until?: number;
  roles: readonly SearchRole[];
  limit: number;
  offset: number;
};

export type IndexHit = {
  conversationId: number;
  entry: number;
  role: "user" | "assistant" | "toolCall" | "toolResult" | "compaction";
  tool?: string;
  at?: number;
  snippet: string;
                                                                                                  
  text: string;
};

export const SNIPPET_WITHHELD =
  "[snippet withheld: this text holds a secret added after it was indexed; read_session shows it redacted]";

export const SNIPPET_CHARS = 300;

export const ROLE_CLAUSES: Record<SearchRole, string> = {
  user: "t.role = 'user'",
  assistant: "(t.role = 'assistant' AND t.kind = 'text')",
  tool: "t.kind IN ('toolCall', 'toolResult')",
  compaction: "t.role = 'compaction'",
};

export const quoteQuery = (query: string) =>
  query
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => `"${word.replace(/"/g, '""')}"`)
    .join(" ");

type HitRow = {
  conversation_id: number;
  entry_id: number;
  role: string;
  kind: string;
  tool: string | null;
  at: number | null;
  snippet: string;
  text: string;
};

export function searchIndex(sql: SqlStorage, filter: SearchFilter) {
  const where = ["app_transcript_fts MATCH ?"];
  const args: (string | number)[] = [filter.query];
                                                                                                
  let usesText = false;

  if (filter.conversations) {
    where.push("t.conversation_id IN (SELECT value FROM json_each(?))");
    args.push(JSON.stringify(filter.conversations));
    usesText = true;
  }

  if (filter.since !== undefined) {
    where.push("t.at >= ?");
    args.push(filter.since);
    usesText = true;
  }

  if (filter.until !== undefined) {
    where.push("t.at <= ?");
    args.push(filter.until);
    usesText = true;
  }

  if (!SEARCH_ROLES.every((role) => filter.roles.includes(role))) {
    where.push(`(${filter.roles.map((role) => ROLE_CLAUSES[role]).join(" OR ") || "0"})`);
    usesText = true;
  }

  const from = `FROM app_transcript_fts JOIN app_transcript_text t ON t.id = app_transcript_fts.rowid
    WHERE ${where.join(" AND ")}`;

  const rows = sql
    .exec<HitRow>(
      `SELECT t.conversation_id, t.entry_id, t.role, t.kind, t.tool, t.at, t.text,
        snippet(app_transcript_fts, 0, '«', '»', '…', 48) AS snippet
       ${from}
       ORDER BY bm25(app_transcript_fts), t.at DESC, t.id DESC
       LIMIT ? OFFSET ?`,
      ...args,
      filter.limit,
      filter.offset,
    )
    .toArray();

  const reachedEnd = rows.length < filter.limit && (rows.length > 0 || filter.offset === 0);

  const total = reachedEnd
    ? filter.offset + rows.length
    : (sql
        .exec<{ total: number }>(
          usesText
            ? `SELECT count(*) AS total ${from}`
            : `SELECT count(*) AS total FROM app_transcript_fts WHERE app_transcript_fts MATCH ?`,
          ...(usesText ? args : [filter.query]),
        )
        .toArray()[0]?.total ?? 0);

  const hits: IndexHit[] = rows.map((row) => ({
    conversationId: row.conversation_id,
    entry: row.entry_id,
    role:
      row.kind === "toolCall"
        ? "toolCall"
        : row.role === "toolResult" || row.role === "compaction" || row.role === "user"
          ? row.role
          : "assistant",
    tool: row.tool ?? undefined,
    at: row.at ?? undefined,
    snippet: clip(row.snippet, SNIPPET_CHARS),
    text: row.text,
  }));

  return { total, hits };
}

export function indexedThrough(sql: SqlStorage) {
  const read = () =>
    sql
      .exec<{ value: number | null }>(
        `SELECT value FROM app_transcript_meta WHERE key = ?`,
        LATEST_AT_KEY,
      )
      .toArray()[0];

  const stored = read();

  if (stored) return stored.value ?? undefined;

  sql.exec(
    `INSERT INTO app_transcript_meta (key, value)
     VALUES (?, (SELECT max(at) FROM app_transcript_text))
     ON CONFLICT (key) DO NOTHING`,
    LATEST_AT_KEY,
  );

  return read()?.value ?? undefined;
}
