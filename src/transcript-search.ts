import { DurableObject } from "cloudflare:workers";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Env } from "./env";
import {
  MAX_PARTS_LOOKUPS,
  MAX_PUSH_PARTS,
  MAX_PUSH_UNITS,
  MAX_QUERY_ANSWER_CHARS,
  MAX_QUERY_HITS,
  MAX_SESSION_REPOSITORIES,
  SEARCH_NAME_RULE,
  SEARCH_SCHEMA_VERSION,
  SearchForgetInput,
  SearchPartsInput,
  SearchPushInput,
  SearchQueryInput,
  comparedRepository,
  isSearchObjectName,
  type SearchAppliedFilters,
  type SearchForget,
  type SearchForgetAnswer,
  type SearchHit,
  type SearchPartText,
  type SearchParts,
  type SearchPartsAnswer,
  type SearchPush,
  type SearchPushAnswer,
  type SearchQuery,
  type SearchQueryAnswer,
  type SearchSessionMeta,
  type SearchStatsAnswer,
} from "./search-shard";
import { parsePublicId } from "./session-id";
import {
  ROLE_CLAUSES,
  SEARCH_ROLES,
  SNIPPET_CHARS,
  clip,
  quoteQuery,
  type SearchRole,
} from "./transcript-index";

const VERSION_KEY = "schema-version";

const BYTES_KEY = "text-bytes";

const ROWS_KEY = "rows";

const SESSIONS_KEY = "sessions";

const FTS_SYNTAX_ERROR = /fts5|syntax|no such column|unterminated|unknown special query/i;

const SQL_PARAMETERS_LIMIT = 100;

const SESSION_META_CHUNK = SQL_PARAMETERS_LIMIT - 10;

type HitRow = {
  session: string;
  seq: number;
  entry: number;
  role: "user" | "assistant" | "toolResult" | "compaction";
  kind: "text" | "toolCall" | "toolResult" | "summary";
  tool: string | null;
  at: number | null;
  snippet: string;
  rank: number;
};

type ShardFilter = {
  match: string;
  session?: string | undefined;
                                                                                               
  repository?: string | undefined;
  roles: readonly SearchRole[];
  since?: number | undefined;
  until?: number | undefined;
  publicOnly: boolean;
  limit: number;
  offset: number;
};

function sessionRepositories(push: {
  repository?: string | undefined;
  repositories?: readonly string[] | undefined;
}): string[] {
  const names: string[] = [];
  const seen = new Set<string>();

  for (const name of push.repositories ?? (push.repository ? [push.repository] : [])) {
    const trimmed = name.trim();
    const key = trimmed.toLowerCase();

    if (!trimmed || seen.has(key) || names.length >= MAX_SESSION_REPOSITORIES) continue;

    seen.add(key);
    names.push(trimmed);
  }

  return names;
}

function publicId(value: string, what: string) {
  const id = parsePublicId(value);

  if (id === undefined)
    throw new Error(`${what} is not a public session id: ${JSON.stringify(value)}`);

  return id;
}

const textBytes = (text: string) => new TextEncoder().encode(text).length;

function pushRefusal(watermark: number, fresh: SearchPush["parts"]): SearchPushAnswer | undefined {
  const first = fresh[0]!.seq;

  if (first !== watermark + 1)
    return {
      watermark,
      stored: 0,
      error: `A push's parts must continue the stored watermark: it is ${watermark}, so the next part is ${watermark + 1}, and this push starts at ${first}. Nothing was written, so replay from the watermark this answer carries.`,
    };

  for (let index = 1; index < fresh.length; index += 1) {
    const previous = fresh[index - 1]!.seq;
    const seq = fresh[index]!.seq;

    if (seq !== previous + 1)
      return {
        watermark,
        stored: 0,
        error: `A push's parts must carry every sequence after the stored watermark ${watermark}, in order; this push has ${previous} then ${seq}. Nothing was written, so replay from the watermark this answer carries.`,
      };
  }

  return undefined;
}

function pushFailures(value: SearchPush) {
  const fields = SearchPushInput.fields;

  const failed = [

    Option.isNone(Schema.decodeUnknownOption(fields.session)(value?.session)) ? "session" : "",
    Option.isNone(Schema.decodeUnknownOption(fields.after)(value?.after)) ? "after" : "",
    Option.isNone(Schema.decodeUnknownOption(fields.parts)(value?.parts)) ? "parts" : "",
    Option.isNone(Schema.decodeUnknownOption(fields.repository)(value?.repository))
      ? "repository"
      : "",
    Option.isNone(Schema.decodeUnknownOption(fields.repositories)(value?.repositories))
      ? "repositories"
      : "",
    Option.isNone(Schema.decodeUnknownOption(fields.public)(value?.public)) ? "public" : "",
  ].filter((name) => name !== "");

  return failed.length > 0 ? failed.join(", ") : "unknown";
}

function queryFailures(value: SearchQuery) {
  const fields = SearchQueryInput.fields;

  const failed = [

    Option.isNone(Schema.decodeUnknownOption(fields.match)(value?.match)) ? "match" : "",
    Option.isNone(Schema.decodeUnknownOption(fields.session)(value?.session)) ? "session" : "",
    Option.isNone(Schema.decodeUnknownOption(fields.repository)(value?.repository))
      ? "repository"
      : "",
    Option.isNone(Schema.decodeUnknownOption(fields.roles)(value?.roles)) ? "roles" : "",
    Option.isNone(Schema.decodeUnknownOption(fields.since)(value?.since)) ? "since" : "",
    Option.isNone(Schema.decodeUnknownOption(fields.until)(value?.until)) ? "until" : "",
    Option.isNone(Schema.decodeUnknownOption(fields.publicOnly)(value?.publicOnly))
      ? "publicOnly"
      : "",
    Option.isNone(Schema.decodeUnknownOption(fields.limit)(value?.limit)) ? "limit" : "",
    Option.isNone(Schema.decodeUnknownOption(fields.offset)(value?.offset)) ? "offset" : "",
  ].filter((name) => name !== "");

  return failed.length > 0 ? failed.join(", ") : "unknown";
}

function partsFailures(value: SearchParts) {
  const fields = SearchPartsInput.fields;

  const failed = [

    Option.isNone(Schema.decodeUnknownOption(fields.session)(value?.session)) ? "session" : "",
    Option.isNone(Schema.decodeUnknownOption(fields.seqs)(value?.seqs)) ? "seqs" : "",
  ].filter((name) => name !== "");

  return failed.length > 0 ? failed.join(", ") : "unknown";
}

export class TranscriptSearch extends DurableObject<Env> {
                                                                            
  private ready = false;

  private version = SEARCH_SCHEMA_VERSION;

  private schema() {
    if (this.ready) return;

    const sql = this.ctx.storage.sql;

    this.ctx.storage.transactionSync(() => {
      sql.exec(`CREATE TABLE IF NOT EXISTS app_search_meta (key TEXT PRIMARY KEY, value TEXT)`);
      sql.exec(`CREATE TABLE IF NOT EXISTS app_search_text (
        id INTEGER PRIMARY KEY,
        session TEXT NOT NULL,
        entry INTEGER NOT NULL,
        seq INTEGER NOT NULL,
        role TEXT NOT NULL,
        kind TEXT NOT NULL,
        tool TEXT,
        at INTEGER,
        repository TEXT,
        public INTEGER NOT NULL,
        text TEXT NOT NULL,
        UNIQUE (session, seq)
      )`);
      sql.exec(
        `CREATE INDEX IF NOT EXISTS app_search_text_by_session ON app_search_text (session, entry)`,
      );

      sql.exec(`CREATE VIRTUAL TABLE IF NOT EXISTS app_search_fts USING fts5(
        text,
        content = 'app_search_text',
        content_rowid = 'id',
        tokenize = 'porter unicode61'
      )`);
      sql.exec(`CREATE TABLE IF NOT EXISTS app_search_session (
        session TEXT PRIMARY KEY,
        watermark INTEGER NOT NULL,
        row_count INTEGER NOT NULL,
        byte_count INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`);

      sql.exec(`CREATE TABLE IF NOT EXISTS app_search_session_meta (
        session TEXT PRIMARY KEY,
        primary_repository TEXT,
        repositories TEXT NOT NULL,
        public INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`);

      const stored = sql
        .exec<{ value: string | null }>(
          `SELECT value FROM app_search_meta WHERE key = ?`,
          VERSION_KEY,
        )
        .toArray()[0];

      const storedVersion = stored === undefined ? undefined : Number(stored.value);

      if (stored === undefined) {
        sql.exec(
          `INSERT INTO app_search_meta (key, value) VALUES (?, ?)`,
          VERSION_KEY,
          String(SEARCH_SCHEMA_VERSION),
        );
      } else if ((storedVersion || 0) < SEARCH_SCHEMA_VERSION) {
        sql.exec(
          `UPDATE app_search_meta SET value = ? WHERE key = ?`,
          String(SEARCH_SCHEMA_VERSION),
          VERSION_KEY,
        );
        this.version = SEARCH_SCHEMA_VERSION;
      } else {
        this.version = storedVersion || SEARCH_SCHEMA_VERSION;
      }
    });

    this.ready = true;
  }

  private counters() {
    const rows = this.ctx.storage.sql
      .exec<{ key: string; value: string | null }>(`SELECT key, value FROM app_search_meta`)
      .toArray();

    return new Map(rows.map((row) => [row.key, Number(row.value ?? "0")]));
  }

  private setCounter(key: string, value: number) {
    this.ctx.storage.sql.exec(
      `INSERT INTO app_search_meta (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      key,
      String(value),
    );
  }

  private shard() {
    const name = this.ctx.id.name;

    if (name === undefined || !isSearchObjectName(name))
      throw new Error(`Not a search object: ${JSON.stringify(name)} is not ${SEARCH_NAME_RULE}`);

    return name;
  }

  async push(value: SearchPush): Promise<SearchPushAnswer> {
    this.shard();

    const input = Option.getOrUndefined(Schema.decodeUnknownOption(SearchPushInput)(value));

    if (input === undefined) throw new Error(`Invalid push (${pushFailures(value)})`);

    const session = publicId(input.session, "session");

    if (input.parts.length > MAX_PUSH_PARTS)
      throw new Error(
        `A push carries at most ${MAX_PUSH_PARTS} parts; this one carries ${input.parts.length}.`,
      );

    const units = input.parts.reduce((total, part) => total + part.text.length, 0);

    if (units > MAX_PUSH_UNITS)
      throw new Error(
        `A push carries at most ${MAX_PUSH_UNITS} UTF-16 code units of text (the unit the index clips parts in); this one carries ${units}.`,
      );

    for (let index = 1; index < input.parts.length; index += 1)
      if (input.parts[index]!.seq <= input.parts[index - 1]!.seq)
        throw new Error(
          `A push's parts carry strictly increasing seq values; got ${input.parts[index - 1]!.seq} then ${input.parts[index]!.seq}.`,
        );

    this.schema();

    return this.ctx.storage.transactionSync(() => this.pushNow(session, input));
  }

  private pushNow(session: string, push: SearchPush): SearchPushAnswer {
    const sql = this.ctx.storage.sql;

    const stored = sql
      .exec<{ watermark: number; row_count: number; byte_count: number }>(
        `SELECT watermark, row_count, byte_count FROM app_search_session WHERE session = ?`,
        session,
      )
      .toArray()[0];

    const watermark = stored?.watermark ?? 0;

    const fresh = push.parts.filter((part) => part.seq > watermark);

    const names = sessionRepositories(push);

    const declaresMetadata =
      push.repositories !== undefined || push.repository !== undefined || push.public !== undefined;

    const refused = fresh.length ? pushRefusal(watermark, fresh) : undefined;

    if (refused !== undefined) return refused;

    if (declaresMetadata) this.writeSessionMeta(session, names, push.public === true);

    if (!fresh.length) return { watermark, stored: 0 };

    if (push.after > watermark) return { watermark, stored: 0 };

    let written = 0;
    let writtenBytes = 0;

    for (const part of fresh) {
      const inserted = sql
        .exec<{ id: number }>(
          `INSERT INTO app_search_text (session, entry, seq, role, kind, tool, at, repository, public, text)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (session, seq) DO NOTHING
           RETURNING id`,
          session,
          part.entry,
          part.seq,
          part.role,
          part.kind,
          part.tool ?? null,
          part.at ?? null,
          push.repository ?? null,
          push.public === true ? 1 : 0,
          part.text,
        )
        .toArray()[0];

      if (inserted === undefined) continue;

      sql.exec(`INSERT INTO app_search_fts (rowid, text) VALUES (?, ?)`, inserted.id, part.text);

      written += 1;
      writtenBytes += textBytes(part.text);
    }

    const next = Math.max(watermark, fresh.at(-1)!.seq);

    sql.exec(
      `INSERT INTO app_search_session (session, watermark, row_count, byte_count, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (session) DO UPDATE SET watermark = excluded.watermark,
         row_count = excluded.row_count, byte_count = excluded.byte_count,
         updated_at = excluded.updated_at`,
      session,
      next,
      (stored?.row_count ?? 0) + written,
      (stored?.byte_count ?? 0) + writtenBytes,
      Date.now(),
    );

    const counters = this.counters();

    this.setCounter(ROWS_KEY, (counters.get(ROWS_KEY) ?? 0) + written);
    this.setCounter(BYTES_KEY, (counters.get(BYTES_KEY) ?? 0) + writtenBytes);

    if (stored === undefined && written > 0)
      this.setCounter(SESSIONS_KEY, (counters.get(SESSIONS_KEY) ?? 0) + 1);

    return { watermark: next, stored: written };
  }

  private writeSessionMeta(session: string, repositories: readonly string[], declared: boolean) {
    const isPublic = declared && repositories.length > 0;

    this.ctx.storage.sql.exec(
      `INSERT INTO app_search_session_meta (session, primary_repository, repositories, public, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (session) DO UPDATE SET primary_repository = excluded.primary_repository,
         repositories = excluded.repositories, public = excluded.public,
         updated_at = excluded.updated_at`,
      session,
      repositories[0]?.toLowerCase() ?? null,
      JSON.stringify(repositories),
      isPublic ? 1 : 0,
      Date.now(),
    );
  }

  private sessionMeta(sessions: readonly string[]): Map<string, readonly string[]> {
    const distinct = [...new Set(sessions)];
    const meta = new Map<string, readonly string[]>();

    for (let start = 0; start < distinct.length; start += SESSION_META_CHUNK) {
      const chunk = distinct.slice(start, start + SESSION_META_CHUNK);
      const placeholders = chunk.map(() => "?").join(", ");

      const rows = this.ctx.storage.sql
        .exec<{ session: string; repositories: string }>(
          `SELECT session, repositories FROM app_search_session_meta
           WHERE session IN (${placeholders})`,
          ...chunk,
        )
        .toArray();

      for (const row of rows) {
        let parsed: unknown;

        try {
          parsed = JSON.parse(row.repositories);
        } catch {

          continue;
        }

        const repositories = Option.getOrUndefined(
          Schema.decodeUnknownOption(Schema.Array(Schema.String))(parsed),
        );

        if (repositories !== undefined && repositories.length > 0)
          meta.set(row.session, repositories);
      }
    }

    return meta;
  }

  async query(value: SearchQuery): Promise<SearchQueryAnswer> {
    this.shard();

    const input = Option.getOrUndefined(Schema.decodeUnknownOption(SearchQueryInput)(value));

    if (input === undefined) throw new Error(`Invalid query (${queryFailures(value)})`);

    this.schema();

    const match = input.match.trim();

    if (!match) return { hits: [], total: 0, error: "match is required." };

    if (!Number.isFinite(input.since ?? 0) || !Number.isFinite(input.until ?? 0))
      return {
        hits: [],
        total: 0,
        error: "since and until take finite times in epoch milliseconds.",
      };

    const session = input.session === undefined ? undefined : parsePublicId(input.session);

    if (input.session !== undefined && session === undefined)
      return {
        hits: [],
        total: 0,
        error: `session is not a public session id: ${JSON.stringify(input.session)}`,
      };

    const limit = Math.min(input.limit, Math.max(0, MAX_QUERY_HITS - input.offset));
    const partial = limit < input.limit ? true : undefined;

    const repository = comparedRepository(input.repository);
    const publicOnly = input.publicOnly === true;

    const applied: SearchAppliedFilters | undefined =
      repository !== undefined || publicOnly
        ? {
            ...(repository !== undefined && { repository }),
            ...(publicOnly && { publicOnly: true as const }),
          }
        : undefined;

    const filter: ShardFilter = {
      match,
      session,
      repository,
      roles: input.roles?.length ? input.roles : SEARCH_ROLES,
      since: input.since,
      until: input.until,
      publicOnly,
      limit,
      offset: input.offset,
    };

    const answer = (page: { hits: readonly SearchHit[]; total: number }, quoted?: true) =>
      this.pageAnswer(
        page.hits,
        page.total,
        partial,
        applied,
        publicOnly ? this.sessionMeta(page.hits.map((hit) => hit.session)) : undefined,
        quoted,
      );

    try {
      return answer(this.page(filter));
    } catch (error) {
      if (!FTS_SYNTAX_ERROR.test(String(error))) throw error;

      try {
        return answer(this.page({ ...filter, match: quoteQuery(match) }), true);
      } catch (again) {
        return {
          hits: [],
          total: 0,
          error: `The match expression is not valid FTS5 syntax: ${again instanceof Error ? again.message : String(again)}`,
        };
      }
    }
  }

  private pageAnswer(
    hits: readonly SearchHit[],
    total: number,
    partial: true | undefined,
    applied: SearchAppliedFilters | undefined,
    sessions: ReadonlyMap<string, readonly string[]> | undefined,
    quoted?: true,
  ): SearchQueryAnswer {
    const answer: SearchQueryAnswer = { hits: [], total };

    if (partial !== undefined) answer.partial = true;

    if (quoted) answer.quoted = true;

    if (applied !== undefined) answer.applied = applied;

    if (sessions !== undefined) answer.sessions = {};

    let used = JSON.stringify(answer).length + 1;

    const kept: SearchHit[] = [];
    const echoed = new Map<string, SearchSessionMeta>();

    for (const hit of hits) {
      const repositories = sessions?.get(hit.session);

      const entry =
        sessions !== undefined && repositories !== undefined && !echoed.has(hit.session)
          ? { [hit.session]: { repositories } }
          : undefined;

      const cost =
        JSON.stringify(hit).length +
        1 +
        (entry === undefined ? 0 : JSON.stringify(entry).length - 2 + (echoed.size === 0 ? 0 : 1));

      if (kept.length > 0 && used + cost > MAX_QUERY_ANSWER_CHARS) {
        answer.partial = true;
        break;
      }

      kept.push(hit);
      used += cost;

      if (entry !== undefined) echoed.set(hit.session, { repositories: repositories ?? [] });
    }

    answer.hits = kept;

    if (sessions !== undefined)
      answer.sessions = Object.fromEntries([...echoed].map(([session, meta]) => [session, meta]));

    return answer;
  }

  private page(filter: ShardFilter) {
    const sql = this.ctx.storage.sql;
    const where = ["app_search_fts MATCH ?"];
    const args: (string | number)[] = [filter.match];
                                                                                            
    let usesText = false;

    if (filter.session !== undefined) {
      where.push("t.session = ?");
      args.push(filter.session);
      usesText = true;
    }

    if (filter.repository !== undefined) {
      where.push(
        `EXISTS (SELECT 1 FROM app_search_session_meta m
          WHERE m.session = t.session AND m.primary_repository = ?)`,
      );
      args.push(filter.repository);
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

    if (filter.publicOnly) {
      where.push(
        `EXISTS (SELECT 1 FROM app_search_session_meta m
          WHERE m.session = t.session AND m.public = 1)`,
      );
      usesText = true;
    }

    if (!SEARCH_ROLES.every((role) => filter.roles.includes(role))) {
      where.push(`(${filter.roles.map((role) => ROLE_CLAUSES[role]).join(" OR ") || "0"})`);
      usesText = true;
    }

    const from = `FROM app_search_fts JOIN app_search_text t ON t.id = app_search_fts.rowid
      WHERE ${where.join(" AND ")}`;

    const rows = sql
      .exec<HitRow>(
        `SELECT t.session, t.seq, t.entry, t.role, t.kind, t.tool, t.at,
          snippet(app_search_fts, 0, '«', '»', '…', 48) AS snippet,
          bm25(app_search_fts) AS rank
         ${from}
         ORDER BY bm25(app_search_fts), t.at DESC, t.id DESC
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
              : `SELECT count(*) AS total FROM app_search_fts WHERE app_search_fts MATCH ?`,
            ...(usesText ? args : [filter.match]),
          )
          .toArray()[0]?.total ?? 0);

    const hits = rows.map((row) => {
      const hit: SearchHit = {
        session: row.session,
        seq: row.seq,
        entry: row.entry,
        role:
          row.kind === "toolCall"
            ? "toolCall"
            : row.role === "toolResult" || row.role === "compaction" || row.role === "user"
              ? row.role
              : "assistant",
        snippet: clip(row.snippet, SNIPPET_CHARS),
        rank: row.rank,
      };

      if (row.tool !== null) hit.tool = row.tool;

      if (row.at !== null) hit.time = row.at;

      return hit;
    });

    return { total, hits };
  }

  async parts(value: SearchParts): Promise<SearchPartsAnswer> {
    this.shard();

    const asked = Array.isArray(value?.seqs) ? value.seqs : [];

    if (asked.length > MAX_PARTS_LOOKUPS)
      return {
        parts: [],
        error: `A parts read takes at most ${MAX_PARTS_LOOKUPS} seqs; this one asked for ${asked.length}.`,
      };

    const input = Option.getOrUndefined(Schema.decodeUnknownOption(SearchPartsInput)(value));

    if (input === undefined) return { parts: [], error: `Invalid parts (${partsFailures(value)})` };

    const session = parsePublicId(input.session);

    if (session === undefined) return { parts: [], error: "session is not a public session id." };

    const seqs = [...new Set(input.seqs)].sort((left, right) => left - right);

    if (!seqs.length) return { parts: [] };

    this.schema();

    return this.partsAnswer(this.storedParts(session, seqs));
  }

  private storedParts(session: string, seqs: readonly number[]) {
    const placeholders = seqs.map(() => "?").join(", ");

    return this.ctx.storage.sql
      .exec<{ seq: number; text: string }>(
        `SELECT seq, text FROM app_search_text
         WHERE session = ? AND seq IN (${placeholders})
         ORDER BY seq`,
        session,
        ...seqs,
      )
      .toArray();
  }

  private partsAnswer(rows: readonly { seq: number; text: string }[]): SearchPartsAnswer {
    const answer: SearchPartsAnswer = { parts: [] };
    const kept: SearchPartText[] = [];

    const complete = JSON.stringify({ parts: [] }).length;
    const cut = JSON.stringify({ parts: [], partial: true }).length;

    let inner = 0;

    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]!;
      const part: SearchPartText = { seq: row.seq, text: row.text };
      const next = inner + (kept.length === 0 ? 0 : 1) + JSON.stringify(part).length;

      const budget = index === rows.length - 1 ? complete : cut;

      if (budget + next > MAX_QUERY_ANSWER_CHARS) {
        answer.partial = true;
        break;
      }

      kept.push(part);
      inner = next;
    }

    answer.parts = kept;

    return answer;
  }

  async forget(value: SearchForget): Promise<SearchForgetAnswer> {
    this.shard();

    const input = Option.getOrUndefined(Schema.decodeUnknownOption(SearchForgetInput)(value));

    if (input === undefined) throw new Error("Invalid forget (session)");

    const session = publicId(input.session, "session");

    this.schema();

    return this.ctx.storage.transactionSync(() => {
      const sql = this.ctx.storage.sql;

      const stored = sql
        .exec<{ row_count: number; byte_count: number }>(
          `SELECT row_count, byte_count FROM app_search_session WHERE session = ?`,
          session,
        )
        .toArray()[0];

      if (stored === undefined) {
        sql.exec(`DELETE FROM app_search_session_meta WHERE session = ?`, session);

        return { removed: 0 };
      }

      sql.exec(
        `INSERT INTO app_search_fts (app_search_fts, rowid, text)
         SELECT 'delete', id, text FROM app_search_text WHERE session = ?`,
        session,
      );
      sql.exec(`DELETE FROM app_search_text WHERE session = ?`, session);
      sql.exec(`DELETE FROM app_search_session WHERE session = ?`, session);

      sql.exec(`DELETE FROM app_search_session_meta WHERE session = ?`, session);

      const counters = this.counters();

      this.setCounter(ROWS_KEY, Math.max(0, (counters.get(ROWS_KEY) ?? 0) - stored.row_count));
      this.setCounter(BYTES_KEY, Math.max(0, (counters.get(BYTES_KEY) ?? 0) - stored.byte_count));
      this.setCounter(SESSIONS_KEY, Math.max(0, (counters.get(SESSIONS_KEY) ?? 0) - 1));

      return { removed: stored.row_count };
    });
  }

  async stats(): Promise<SearchStatsAnswer> {
    this.shard();
    this.schema();

    const counters = this.counters();

    return {
      schemaVersion: this.version,
      sessions: counters.get(SESSIONS_KEY) ?? 0,
      rows: counters.get(ROWS_KEY) ?? 0,
      textBytes: counters.get(BYTES_KEY) ?? 0,
    };
  }
}
