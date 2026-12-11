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
import { redact, redactedJson, redactText } from "./diagnostics";

/**
 * Transcript search index: a derived, redacted copy of every session's searchable text, kept in
 * app tables next to Pi's own (never triggers on Pi's tables), with an FTS5 index over it.
 *
 * - `app_transcript_text`: one row per searchable part of an entry. An entry can hold several
 *   messages, and an assistant message its text plus each tool call, so a row is keyed by
 *   (entry_id, seq) and carries its own integer id for FTS5's `content_rowid`.
 * - `app_transcript_fts`: external-content FTS5 over `text` (porter unicode61). Rows are only
 *   ever added, so the index is written alongside each new text row and never needs deletes.
 * - `app_transcript_watermark`: the newest entry indexed per conversation. Indexing resumes from
 *   it, so a pass that stops partway (eviction, a crash) picks up where it left off.
 *
 * What is indexed: user and assistant text, tool calls as their name and JSON arguments, tool
 * results clipped to {@link TOOL_TEXT_CHARS}, and compaction summaries. Thinking is skipped, and
 * so are the `dolly` tool's calls and results (see {@link UNINDEXED_TOOLS}). All of
 * it goes through `redact()` with the owner's current secrets before it is written; a secret added
 * later is not removed from rows already written.
 */

/** Longest tool call or tool result text kept, after redaction. */
export const TOOL_TEXT_CHARS = 8_000;

/** Longest user, assistant or summary text kept, after redaction. */
const TEXT_CHARS = 32_000;

/** Entries indexed per backfill slice. */
export const BACKFILL_SLICE = 200;

/** Set once every conversation that existed has been indexed. */
export const BACKFILL_DONE_KEY = "migration:transcript-index";

/** The conversation a backfill stopped in; earlier ones are done. */
const BACKFILL_CURSOR_KEY = "transcript-index:backfill-cursor";

/**
 * Meta key holding the newest `at` written to the index, so `indexedThrough()` reads one row
 * instead of scanning the table. Rows are only ever added, so it never needs to go backwards.
 */
const LATEST_AT_KEY = "indexed-through";

/**
 * Tools whose calls and results aren't indexed: the `dolly` tool's results are copies of other
 * sessions (read_session, search) or instance state (usage, listings), and its calls are past
 * searches, so indexing them would make every search find earlier searches for the same words.
 */
const UNINDEXED_TOOLS = new Set(["dolly"]);

/** Entries read from Pi per page. */
const PAGE = 100;

export type TranscriptRole = "user" | "assistant" | "toolResult" | "compaction";

/** One searchable part of an entry, before it is written. */
export type TranscriptPart = {
  seq: number;
  role: TranscriptRole;
  kind: "text" | "toolCall" | "toolResult" | "summary";
  tool?: string;
  at?: number;
  text: string;
};

const SUMMARY_PREFIX =
  /^The conversation history before this point was compacted into the following summary:\s*<summary>\s*/;

const SUMMARY_SUFFIX = /\s*<\/summary>\s*$/;

/** A text cut to `limit`, with the marker the index appends where it stopped; shared with the search shard. */
export const clip = (text: string, limit: number) =>
  text.length > limit ? `${text.slice(0, limit)}… [clipped]` : text;

type Content = Exclude<Message, { role: "system" }>["content"];

/** The text blocks of a message, joined; images, thinking and tool calls are left out. */
const textOf = (content: Content) =>
  Predicate.isString(content)
    ? content
    : content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n\n");

/** The searchable parts of one entry, redacted and clipped. */
export function entryParts(entry: EntryRecord, secrets: readonly string[]): TranscriptPart[] {
  const parts: TranscriptPart[] = [];
  const compaction = entry.kind === CompactionEntry.kind;
  let seq = 0;

  // Callers redact first and this clips after: a secret cut at the limit would no longer match.
  const add = (part: Omit<TranscriptPart, "seq" | "text">, redacted: string, limit: number) => {
    const safe = clip(redacted.trim(), limit);

    seq += 1;

    if (safe) parts.push({ ...part, seq, text: safe });
  };

  for (const message of entry.model ?? []) {
    const at = "timestamp" in message ? message.timestamp : undefined;

    if (compaction) {
      const summary = textOf(message.content)
        .replace(SUMMARY_PREFIX, "")
        .replace(SUMMARY_SUFFIX, "");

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
            // Each argument is redacted before JSON escaping could hide a quoted secret.
            `${block.name} ${redactedJson(block.arguments ?? {}, secrets)}`,
            TOOL_TEXT_CHARS,
          );
    } else if (message.role === "toolResult" && !UNINDEXED_TOOLS.has(message.toolName)) {
      add(
        { role: "toolResult", kind: "toolResult", tool: message.toolName, at },
        // A serialized result (shell's JSON) is redacted value by value, like arguments.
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
  /** The owner's current secrets, for `redact()`. */
  secrets: () => Promise<readonly string[]>;
}

export class TranscriptIndex {
  /** Index passes run one at a time, so two never read the same watermark. */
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

  /** The newest entry indexed for a conversation; 0 when none is. */
  watermark(conversationId: ConversationId): number {
    const row = this.sql
      .exec<{ last_entry_id: number }>(
        `SELECT last_entry_id FROM app_transcript_watermark WHERE conversation_id = ?`,
        conversationId,
      )
      .toArray()[0];

    return row?.last_entry_id ?? 0;
  }

  /**
   * Index a conversation's entries after its watermark, at most `budget` of them. `complete` says
   * whether it reached the newest entry.
   */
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

  /** Write one page of entries and move the watermark past them, in one transaction. */
  private write(
    conversationId: ConversationId,
    entries: readonly EntryRecord[],
    secrets: readonly string[],
  ) {
    if (!entries.length) return;

    this.deps.storage.transactionSync(() => {
      let latest: number | undefined;

      for (const entry of entries) {
        // History is fork-aware: an ancestor's entries are indexed under the ancestor.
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
        // A page can be indexed before the first search after a deploy (the startup backfill
        // resuming an older conversation). Seed the missing key from the rows already indexed, as
        // the read path does, so the kept time never starts below the newest one in the index.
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

  /**
   * One backfill slice: index up to `budget` entries of conversations that existed before the
   * index did, resuming where the last slice stopped. Returns whether the backfill is complete.
   */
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

        // Resume in this conversation (its watermark says where), or after it.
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

  /** Run backfill slices until it completes. Safe to call again after an interruption. */
  async backfill() {
    while (!(await this.backfillSlice())) {
      // Let other work in this object run between slices.
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  }

  /** Search the index; bad FTS5 syntax is retried with every word quoted. */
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

  /** The owner's current secrets, to redact snippets again on the way out. */
  secrets() {
    return this.deps.secrets();
  }

  indexedThrough() {
    return indexedThrough(this.sql);
  }

  /** Whether the backfill of existing conversations has completed. */
  async backfillComplete() {
    return Boolean(await this.deps.storage.get(BACKFILL_DONE_KEY));
  }
}

/** The roles a search can ask for; `tool` is tool calls and their results. */
export const SEARCH_ROLES = ["user", "assistant", "tool", "compaction"] as const;

export type SearchRole = (typeof SEARCH_ROLES)[number];

export type SearchFilter = {
  query: string;
  /** Only these conversations; undefined for all. */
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
  /** The whole indexed text, to check against the current secrets before the snippet goes out. */
  text: string;
};

/** A hit's snippet when its text holds a secret configured after it was indexed. */
export const SNIPPET_WITHHELD =
  "[snippet withheld: this text holds a secret added after it was indexed; read_session shows it redacted]";

/** Characters of context a snippet keeps; FTS5 counts tokens, so it is clipped after too. */
export const SNIPPET_CHARS = 300;

/** The SQL each role filter means; shared with the search shard so both index the same roles. */
export const ROLE_CLAUSES: Record<SearchRole, string> = {
  user: "t.role = 'user'",
  assistant: "(t.role = 'assistant' AND t.kind = 'text')",
  tool: "t.kind IN ('toolCall', 'toolResult')",
  compaction: "t.role = 'compaction'",
};

/** Every word quoted as an FTS5 string, so punctuation and operators match literally. */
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

/** Ranked full-text search of the index (bm25, then newest first). Throws on bad FTS syntax. */
export function searchIndex(sql: SqlStorage, filter: SearchFilter) {
  const where = ["app_transcript_fts MATCH ?"];
  const args: (string | number)[] = [filter.query];
  // Set when the filter reads `app_transcript_text`; without it the count reads only the index.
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

  // Asking for every role is the same as not filtering on them: the clauses cover every row.
  if (!SEARCH_ROLES.every((role) => filter.roles.includes(role))) {
    where.push(`(${filter.roles.map((role) => ROLE_CLAUSES[role]).join(" OR ") || "0"})`);
    usesText = true;
  }

  const from = `FROM app_transcript_fts JOIN app_transcript_text t ON t.id = app_transcript_fts.rowid
    WHERE ${where.join(" AND ")}`;

  // One pass ranks and returns the page. A page shorter than asked for is the end of the
  // results, so the total falls out of it; otherwise count the matches (once) for `total`.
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

  // Counting over the FTS index alone is exact because text rows are only ever added: the join
  // could only drop a row for a deleted part, which never happens.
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

/**
 * When the newest indexed message was written; undefined for an empty index.
 *
 * Reads the meta row that indexing keeps current. An object indexed before that row existed is
 * seeded from `max(at)` once, by the first read or the first write after a deploy, whichever comes
 * first: a single scan of the index, not one per search response, and no index on `at` to build
 * (which would block the object on its first start after a deploy and add a write to every row
 * from then on).
 */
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
