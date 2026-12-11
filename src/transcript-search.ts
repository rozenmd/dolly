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

/**
 * The `TranscriptSearch` object: one shard of the transcript search index, and nothing else.
 *
 * The control-plane `owner` object (the `Agent` class) indexes the sessions it hosts itself
 * (transcript-index.ts: `app_transcript_text`, its external-content `app_transcript_fts` and the
 * watermarks that keep it to date). A session that lives in its own object indexes its transcript
 * the same way locally, and PUSHES what it indexed here: `Agent.feedTranscript` builds each batch
 * with `feedBatch` (transcript-feed.ts) and sends it to the shard its adoption names. For those
 * sessions `owner` only forwards the query and merges the answers: `search_sessions` asks the
 * numbered shards through its `homedSearch` provider (search-wiring.ts), which calls `query` for a
 * page and `parts` for the whole text of each hit before its snippet is shown. This file is that
 * shard — its tables, and its push, query, parts, forget and stats calls. It adds no key to
 * `owner`, holds no secret list, and has no HTTP route of its own.
 *
 * A shard is named `search-<something>` (search-shard.ts). The rule that picks which shard a
 * session pushes to is a later step and is deliberately not decided here, so any matching name is
 * a shard and every other name is refused by every method: a misnamed object must fail loudly
 * rather than quietly hold someone's half index.
 *
 * THE FOUR TABLES (`app_search_` prefix, created lazily and idempotently, versioned in
 * `app_search_meta`; a later version only ever ADDS a table, a column or a key, because a shard
 * outlives every build that writes to it):
 *
 * - `app_search_text`: one row per searchable part of one transcript entry — the session's public
 *   id, the entry id it came from, the part's pushed sequence (its index in the session's stream),
 *   its role, its kind and tool, when it was written, the repository and the public flag the sender
 *   pushed with, and the text. `(session, seq)` is unique, which is what makes a push idempotent.
 *   The repository and public columns are a per-part record kept from older builds; the filters read
 *   the session's row below, which is the one a newer push can correct.
 * - `app_search_fts`: external-content FTS5 over that text, in the same style as `owner`'s
 *   `app_transcript_fts`, so ranking and snippets behave the same (see the DDL and the page query
 *   below, each of which names the lines it mirrors in transcript-index.ts).
 * - `app_search_session`: one row per session — its highest pushed sequence (the watermark), its
 *   row and byte counts, and when it last changed. The counters in `app_search_meta` (sessions,
 *   rows, text bytes) are kept current in the same transaction as every write, so `stats` and
 *   `forget` never scan.
 * - `app_search_session_meta`: one row per session — its repositories (primary first, then those it
 *   attached, as JSON) and the public flag computed over them, from the newest push that carried
 *   metadata. It is what a query's `repository` and `publicOnly` filters read, so metadata can be
 *   corrected by a later push without rewriting a single part row (a repository attached later, a
 *   repository made private). A session with no row — metadata never pushed, or an older sender that
 *   sends none — matches neither filter.
 *
 * THE FILTERS ARE A NARROWING AID, NEVER AN AUTHORISATION. This object stores what it was told, when
 * it was told, and proves nothing about a session now: the metadata row is a snapshot, and the
 * public flag in it was computed by the sender. A caller that shows a hit checks it against its own
 * records, re-checks every repository name the answer echoes (`SearchQueryAnswer.sessions`) against
 * the current visibility, and treats a session with no entry or a name it cannot check as not
 * public. `publicOnly` is the sensitive filter: a wrong `true` would show private text in a public
 * context, which is why the answer says which filters it applied (`applied`) and echoes the names.
 *
 * SECRETS: this object stores text that was already redacted by the sender and performs NO masking
 * itself; it holds no secret list and imports none. Read-time masking with the owner's current
 * secret list stays with the caller — `owner` — exactly as today, where `search_sessions` checks
 * every hit's whole text against the secrets configured since it was indexed and withholds the
 * snippet when one matches (`SNIPPET_WITHHELD`, transcript-index.ts). Moving masking in here would
 * mean copying the secret list into every shard, which is what today's design avoids.
 *
 * So an answer carries each hit's clipped snippet and metadata, never the whole part: it is bounded
 * by MAX_QUERY_ANSWER_CHARS, and the caller runs that same check on the part's stored text before it
 * shows a snippet. The snippet alone cannot answer it (its «» marks split a secret, and its clip can
 * cut one), so the caller reads the text it needs by the key the hit carries (`session` and `seq`,
 * unique per stored part) — that read is `parts` below, one session and exact sequences, still
 * bounded and still read-only. `owner`'s provider reads it for every hit it may serve, and one
 * that cannot read the whole part withholds the snippet instead of guessing.
 *
 * VERSION SKEW: adding a Durable Object class means this deploy cannot be rolled back on
 * Cloudflare, and for a few minutes around it the Worker, `owner`, a session object and each shard
 * can run different versions. Every answer is plain JSON with room for optional fields, an unknown
 * field in an answer is meant to be ignored, and a later schema version only adds — so an older
 * writer and a newer shard keep answering each other. `push`'s contiguous-run refusal is one of
 * those additions: it is an optional `error` on the answer rather than a new answer type, so an
 * older reader of a push answer sees the no-write answer it already handles and retries from the
 * watermark. `parts` is the one addition a shard can be too old for at all: an object built before
 * it has no such method and rejects the call, which the caller treats as "snippet withheld" — a read
 * that failed proves nothing about the text, so the text is not shown.
 *
 * The session metadata (schema version 2) is inert in both directions. An older sender pushes none:
 * the push is accepted, no metadata row is written, and the session never matches either filter. A
 * newer sender's metadata pushed to an older shard is an unknown field, ignored at the boundary, so
 * it is accepted and stored exactly as an older shard stores any push. A query with the filters
 * reaching an older shard is ignored there in the same way, and its answer has no `applied` echo —
 * `filtersApplied` (search-shard.ts) is how a caller tells that page from a narrowed one and falls
 * back to post-filtering. This file only ever ADDS the table and moves the recorded version up: a
 * version-1 store keeps every part row exactly as it was, and its sessions simply have no metadata
 * until their next push carries some.
 */

/** The meta key holding the schema version the tables are at. */
const VERSION_KEY = "schema-version";

/** The meta key holding the summed UTF-8 bytes of stored text: a counter, never a scan. */
const BYTES_KEY = "text-bytes";

/** The meta key holding the number of stored parts. */
const ROWS_KEY = "rows";

/** The meta key holding the number of sessions with at least one stored part. */
const SESSIONS_KEY = "sessions";

/**
 * What makes an FTS5 statement fail on its syntax: the messages `owner`'s index treats as "search
 * again with every word quoted" (transcript-index.ts:375), plus `unknown special query`, which is
 * what FTS5 answers a bare `*` with — an expression the owner's pattern misses, so a `*` query
 * fails there today. A malformed expression always gets a clean answer here.
 */
const FTS_SYNTAX_ERROR = /fts5|syntax|no such column|unterminated|unknown special query/i;

/**
 * The most values one statement may bind in a Durable Object's SQLite: `SQLITE_MAX_VARIABLE_NUMBER`
 * defaults to 100, and workerd refuses more with `too many SQL variables` — a THROWN error, not an
 * empty answer, so a statement that passes it fails the whole call it is part of.
 *
 * Every variable-length statement in this file is sized against this: the parts read binds one
 * session plus at most MAX_PARTS_LOOKUPS sequences (65), the page query binds its match plus at most
 * six filters, a push writes one row at a time (ten values), and the metadata read below is the only
 * one that grows with a page — up to MAX_QUERY_HITS distinct sessions — so it is chunked.
 */
const SQL_PARAMETERS_LIMIT = 100;

/**
 * How many sessions one metadata read asks for. Inside SQL_PARAMETERS_LIMIT with headroom for a
 * value that statement may gain later, so a page of up to MAX_QUERY_HITS distinct sessions costs at
 * most three statements rather than one that would be refused.
 */
const SESSION_META_CHUNK = SQL_PARAMETERS_LIMIT - 10;

/** A hit as the page query reads it, before it is narrowed to `SearchHit`. */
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

/** One page's filters, the shard's half of `SearchFilter` (src/transcript-index.ts). */
type ShardFilter = {
  match: string;
  session?: string | undefined;
  /** The PRIMARY repository to narrow to, trimmed and lower-cased; undefined for no filter. */
  repository?: string | undefined;
  roles: readonly SearchRole[];
  since?: number | undefined;
  until?: number | undefined;
  publicOnly: boolean;
  limit: number;
  offset: number;
};

/**
 * The repository names a push declares, in the order they are stored: trimmed, empty names dropped,
 * and a repeat dropped case-insensitively (it would spend the bound and tell a reader nothing new).
 *
 * `repositories` is the whole list and wins when present; the older singular `repository` describes a
 * session with one repository. At most MAX_SESSION_REPOSITORIES are kept — the schema already refuses
 * a longer list, so this is only the same rule, in one place, for the callers that build one.
 */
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

/** The session a push or a forget names, in its canonical form, or a refusal. */
function publicId(value: string, what: string) {
  const id = parsePublicId(value);

  if (id === undefined)
    throw new Error(`${what} is not a public session id: ${JSON.stringify(value)}`);

  return id;
}

/**
 * The UTF-8 bytes `text` occupies: what the byte counter records. The push limit is counted in code
 * units instead (search-shard.ts's MAX_PUSH_UNITS), so a maximum part of multibyte text still fits.
 */
const textBytes = (text: string) => new TextEncoder().encode(text).length;

/**
 * The refusal a push earns when the parts above the stored `watermark` do not continue it exactly,
 * or undefined when they do. The run must be `watermark + 1`, `watermark + 2`, … with no hole, no
 * repeat and no step back: anything else would move the watermark past a part that was never stored,
 * and a later genuine push of that part would be dropped as a repeat (search-shard.ts's
 * `SearchPush.parts`). Nothing has been written when this answers, so the answer carries the
 * watermark the sender replays from.
 */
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

/** Which fields of a push fail their own schema: names only, never transcript text. */
function pushFailures(value: SearchPush) {
  const fields = SearchPushInput.fields;

  const failed = [
    // A call with nothing at all has none of these fields; reading one must not throw a TypeError
    // out of the refusal path.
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

/** Which fields of a query fail their own schema: names only, never the expression. */
function queryFailures(value: SearchQuery) {
  const fields = SearchQueryInput.fields;

  const failed = [
    // A call with nothing at all has none of these fields; reading one must not throw a TypeError
    // out of the refusal path.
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

/** Which fields of a parts read fail their own schema: names only, never a sequence list. */
function partsFailures(value: SearchParts) {
  const fields = SearchPartsInput.fields;

  const failed = [
    // A call with nothing at all has none of these fields; reading one must not throw a TypeError
    // out of the refusal path.
    Option.isNone(Schema.decodeUnknownOption(fields.session)(value?.session)) ? "session" : "",
    Option.isNone(Schema.decodeUnknownOption(fields.seqs)(value?.seqs)) ? "seqs" : "",
  ].filter((name) => name !== "");

  return failed.length > 0 ? failed.join(", ") : "unknown";
}

export class TranscriptSearch extends DurableObject<Env> {
  /** Whether this instance has already created and versioned the tables. */
  private ready = false;

  /** The schema version the tables are at, read once when they are created or checked. */
  private version = SEARCH_SCHEMA_VERSION;

  /**
   * The tables, created once per instance and idempotently (a shard's storage outlives every
   * instance), with the schema version recorded beside them.
   *
   * A version newer than this build's is left exactly as it is: a later version only adds tables
   * and columns, so everything this build reads and writes is still there, and writing this build's
   * older number over a newer one would make the next deploy migrate backwards.
   */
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
      // Mirrors owner's external-content index (src/transcript-index.ts:176-181): the same
      // tokenizer and content table shape, so bm25 ranking and snippets behave identically.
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
      // Schema version 2 (search-shard.ts's SEARCH_SCHEMA_VERSION): one row per session, the
      // metadata its newest push carried. A NEW table, so a version-1 store gains it with nothing
      // rewritten; `primary_repository` is the lower-cased name a repository filter compares, and
      // `repositories` is the JSON list the public flag was computed over, echoed to a caller that
      // has to re-check it.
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

      // A version-1 store is upgraded where it stands: the tables above were created, so the one
      // key that records the shape is moved up. Nothing else is written — no part row is touched,
      // no metadata is invented for a session whose sender never pushed any. A store whose version
      // is NEWER than this build is left exactly as it is: a later version only adds, so everything
      // this build reads is still there, and writing this build's older number over it would make
      // the next deploy migrate backwards.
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

  /** Every counter the shard keeps, read in one statement: the meta table is a handful of rows. */
  private counters() {
    const rows = this.ctx.storage.sql
      .exec<{ key: string; value: string | null }>(`SELECT key, value FROM app_search_meta`)
      .toArray();

    return new Map(rows.map((row) => [row.key, Number(row.value ?? "0")]));
  }

  /** Write one counter, inside the transaction that changed what it counts. */
  private setCounter(key: string, value: number) {
    this.ctx.storage.sql.exec(
      `INSERT INTO app_search_meta (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      key,
      String(value),
    );
  }

  /**
   * This object's name, or a refusal. A shard is `search-<something>` (search-shard.ts); anything
   * else was never meant to hold an index, so every method refuses before touching storage.
   */
  private shard() {
    const name = this.ctx.id.name;

    if (name === undefined || !isSearchObjectName(name))
      throw new Error(`Not a search object: ${JSON.stringify(name)} is not ${SEARCH_NAME_RULE}`);

    return name;
  }

  /**
   * Store the parts a session pushed after the sequence it had acknowledged.
   *
   * Idempotent by the stored watermark: a part at or below the session's highest stored sequence is
   * ignored, so a retry, a duplicated delivery or a push that overtook an older one stores nothing
   * twice and the answer's `watermark` is still the truth. Everything happens in one transaction —
   * rows, the FTS index, the session's watermark, the counters — so a failure stores nothing and a
   * later push resumes from the last sequence that is really there.
   *
   * A push whose `after` is ahead of the stored watermark writes nothing and answers the real
   * watermark with `stored: 0`: storing past the hole would lose the missing parts for good, because
   * the sender believes it has already sent them and a replay of them would land below the new
   * watermark. Its parts must still continue the watermark for it to be answered that way — the
   * contiguous-run refusal below comes first, so an `after` ahead of the watermark cannot hide a
   * sequence that is really missing from the parts it carries.
   *
   * The parts ABOVE the watermark must continue it exactly — `watermark + 1`, `watermark + 2`, …,
   * contiguous and ascending, no repeat and no step back. Anything else refuses the whole push and
   * writes nothing: the answer carries the watermark and an `error` naming the sequence this shard
   * expected, and the sender replays from there. A push that only repeats stored parts, or carries
   * none at all, stays a no-write success answering the watermark. Accepting a hole is what this
   * refuses: the watermark would move past a part that was never stored, and every later genuine
   * push of that part would be dropped as a repeat. This object cannot tell which caller is pushing,
   * so this rule is what protects a session's sequence from a wrong or misbehaving sender.
   *
   * The limits are refused here, naming the limit: at most MAX_PUSH_PARTS parts, at most
   * MAX_PUSH_UNITS (65,536) UTF-16 code units of text — the unit `entryParts` clips a part in, so one
   * maximum part always fits — and strictly increasing `seq`.
   *
   * A push may also carry the session's metadata (`repositories`, the older `repository`, and
   * `public`), which is written to `app_search_session_meta` — one row per session, newest push
   * wins — whenever the push is not refused. That includes a push that stores no part and one whose
   * `after` is ahead of the watermark (`push.after`): the metadata is a fact about the session, not
   * about these parts, so it does not wait for one, and writing it never moves the watermark or the
   * counters. At most MAX_SESSION_REPOSITORIES names are stored; the schema refuses more.
   */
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

  /** The one transaction a push is: rows, index, watermark and counters together. */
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

    // The session's metadata, when this push carries any: `repositories` is the whole list, the
    // older `repository` a one-name one, and `public` is kept only over a non-empty list (a flag
    // with no repositories to have been computed over proves nothing, so it matches no filter).
    // It is written even when this push stores no part — that is how a repository attached later,
    // or one made private, is corrected without rewriting a row — and never when the push is
    // refused below.
    const names = sessionRepositories(push);

    const declaresMetadata =
      push.repositories !== undefined || push.repository !== undefined || push.public !== undefined;

    // The parts above the watermark must be exactly the next sequences, all or nothing. A hole here
    // could never be filled: the watermark would move past it, and a later push of the missing part
    // would arrive at or below the watermark and be dropped for good. This is the one check that
    // stands between a wrong or misbehaving caller and every later genuine push for the session —
    // the parts' own order is checked before the transaction, the stored watermark only here. It
    // runs before the `after` answer below, so an `after` ahead of the watermark cannot pass off a
    // gapped push as a plain no-write success: the gap is the more specific problem either way.
    // Nothing fresh has nothing to continue, so nothing to refuse: an empty push and one that only
    // repeats stored parts are the no-write answers below, not a gap.
    const refused = fresh.length ? pushRefusal(watermark, fresh) : undefined;

    if (refused !== undefined) return refused;

    if (declaresMetadata) this.writeSessionMeta(session, names, push.public === true);

    if (!fresh.length) return { watermark, stored: 0 };

    // The sender has acknowledged more than this shard holds: a part between the two was never
    // stored here, and this push would close the gap with a hole. Write nothing and answer the real
    // watermark, so the sender replays from it (search-shard.ts's `SearchPush.after`). Its parts are
    // contiguous, so there is nothing wrong with what it carries — only with what it believes is
    // already here — and the no-write answer is the whole of the correction.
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

      // An external-content index does not follow its content table: each row is added here too.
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

    // A session counts once, from the push that stored its first part.
    if (stored === undefined && written > 0)
      this.setCounter(SESSIONS_KEY, (counters.get(SESSIONS_KEY) ?? 0) + 1);

    return { watermark: next, stored: written };
  }

  /**
   * Record what a push says about the session as a whole: its repositories and whether their least
   * public visibility is public. One row per session, and the newest push that carries metadata
   * REPLACES it — a repository attached later, a repository made private, are corrected here without
   * rewriting a single part row (search-shard.ts's `SearchPush.repositories`).
   *
   * `public` is kept only over a non-empty list. A push that says `public: true` while naming no
   * repository is not evidence of anything, so it stores `0`: the flag is the sender's word about a
   * list, and with no list there is nothing the word is about. The same row is what a query's
   * `publicOnly` and `repository` filters read, so an unknown value simply never matches.
   *
   * Called inside the push transaction, before any part is written and before the no-write answers,
   * so it lands with the parts that carry it — but never when the push was refused (nothing about a
   * refused push is stored).
   */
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

  /**
   * The repositories each of these sessions' newest metadata push declared, by session, for a
   * public-only answer's echo (`SearchQueryAnswer.sessions`). At most one statement per
   * SESSION_META_CHUNK sessions — a page may name up to MAX_QUERY_HITS, and binding them all in one
   * `IN (...)` passes SQL_PARAMETERS_LIMIT, which SQLite refuses as a thrown error: the whole page
   * would fail instead of answering, and every match in this object would be lost with it.
   *
   * Each chunk is one statement over `session`, the table's primary key, so a page costs at most
   * three lookups rather than a scan. A session with no metadata row is simply absent: the caller
   * treats a missing entry as not public, as it must for an answer from a build without the field.
   */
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
          // Storage is I/O: a value this build cannot read is treated as no list, and the caller then
          // treats the session as not public, which is the safe direction.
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

  /**
   * One ranked page of the shard's index, with the same filters, ranking, snippet settings and
   * total as `owner`'s index.
   *
   * `repository` and `publicOnly` narrow by the session's metadata (`SearchPush.repositories`), not
   * by a part's own columns: one row per session means a repository attached later, or one made
   * private, is corrected by the next metadata push without a rewrite. The answer says what it
   * applied (`applied`) and, for `publicOnly`, echoes each kept hit's session repositories
   * (`sessions`) so the caller can re-check them — the shard's flag is a snapshot and the caller's
   * current check is what decides whether a hit may be shown. Neither field is present when it was
   * not asked for, and an older build answers without either, which is what `filtersApplied` is for.
   *
   * A malformed FTS5 expression is searched again with every word quoted (what `search_sessions`
   * does with one today), and an expression that fails even then is answered as a clean error
   * result rather than a thrown internal error.
   */
  async query(value: SearchQuery): Promise<SearchQueryAnswer> {
    this.shard();

    const input = Option.getOrUndefined(Schema.decodeUnknownOption(SearchQueryInput)(value));

    if (input === undefined) throw new Error(`Invalid query (${queryFailures(value)})`);

    this.schema();

    const match = input.match.trim();

    // The same refusal `search_sessions` makes for an empty query.
    if (!match) return { hits: [], total: 0, error: "match is required." };

    // A time that is not a finite number cannot bound anything (NaN compares false to every row),
    // so it is answered the way `search_sessions` answers one rather than filtering silently.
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

    // A call reaches at most MAX_QUERY_HITS matches deep, and `limit + offset` is what is capped:
    // a page that would pass it is answered short with `partial`. Unlike the existing search, whose
    // response cap trims a page a caller can then resume deeper with `nextOffset`, nothing is
    // reachable past this cap — so `partial` here says the rest of the matches are out of reach of
    // any page, and a caller that needs them narrows the query instead of paging.
    const limit = Math.min(input.limit, Math.max(0, MAX_QUERY_HITS - input.offset));
    const partial = limit < input.limit ? true : undefined;

    // The repository a filter compares, as both sides compare it. A blank one is no filter at all,
    // exactly as `search_sessions` reads one (`request.repository?.trim().toLowerCase()` then
    // `!repository`), so it is not echoed as though it had narrowed anything.
    const repository = comparedRepository(input.repository);
    const publicOnly = input.publicOnly === true;

    // What this answer really applied, for a caller that must tell it apart from an older build's
    // unfiltered page (search-shard.ts's `filtersApplied`). Only a filter this query asked for.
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

    // A public-only page echoes the repositories of every session its hits belong to, so the caller
    // can re-check each name against the visibility it sees now. It is an echo, never a proof.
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

  /**
   * One page as it leaves the shard: at most MAX_QUERY_ANSWER_CHARS of JSON, dropping the
   * lowest-ranked hits from the end (as `searchSessions` trims its own answer) and setting `partial`
   * so the caller knows the page is shorter than the limit it asked for. `total` is unchanged: it
   * counts matches, not what fitted.
   *
   * `applied` and the per-session metadata a public-only page echoes are part of that budget, judged
   * with the hit that needs them: a hit whose session has no entry yet pays for the entry, so a kept
   * hit always arrives with the names the caller must re-check. When the budget cannot fit the next
   * hit (and its entry), the hit is dropped and the answer says `partial` — never the other way
   * round, because a hit whose names were cut could not be re-checked, and a caller must then treat
   * it as not public.
   */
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

    // Count what each hit costs once, so a full page is one pass, not one serialization per hit.
    let used = JSON.stringify(answer).length + 1;

    const kept: SearchHit[] = [];
    const echoed = new Map<string, SearchSessionMeta>();

    for (const hit of hits) {
      const repositories = sessions?.get(hit.session);

      const entry =
        sessions !== undefined && repositories !== undefined && !echoed.has(hit.session)
          ? { [hit.session]: { repositories } }
          : undefined;

      // The hit's own serialization, plus (the first time its session appears) the JSON of its
      // entry in `sessions` and the comma before it — the map's braces are already in `used`.
      const cost =
        JSON.stringify(hit).length +
        1 +
        (entry === undefined ? 0 : JSON.stringify(entry).length - 2 + (echoed.size === 0 ? 0 : 1));

      // The first hit stays whatever it costs: a hit is already bounded by its snippet, and an
      // answer with no hit at all could never show what it matched.
      if (kept.length > 0 && used + cost > MAX_QUERY_ANSWER_CHARS) {
        answer.partial = true;
        break;
      }

      kept.push(hit);
      used += cost;

      if (entry !== undefined) echoed.set(hit.session, { repositories: repositories ?? [] });
    }

    answer.hits = kept;

    // Only the sessions this page actually kept: an entry for a hit that did not fit would be text a
    // caller cannot act on, and dropping it can only make the answer smaller.
    if (sessions !== undefined)
      answer.sessions = Object.fromEntries([...echoed].map(([session, meta]) => [session, meta]));

    return answer;
  }

  /**
   * One ranked page and its total.
   *
   * The SQL mirrors `searchIndex` in src/transcript-index.ts:460-525 line for line — the same
   * `JOIN app_search_text ON id = rowid`, the same `WHERE app_search_fts MATCH ?` plus filters, the
   * same `ORDER BY bm25(app_search_fts), t.at DESC, t.id DESC`, the same
   * `snippet(app_search_fts, 0, '«', '»', '…', 48)`, and the same "a short page is the end,
   * otherwise count the matches once" total — over this shard's tables. It throws on an expression
   * FTS5 cannot parse, exactly as that function does.
   */
  private page(filter: ShardFilter) {
    const sql = this.ctx.storage.sql;
    const where = ["app_search_fts MATCH ?"];
    const args: (string | number)[] = [filter.match];
    // Set when the filter reads app_search_text; without it the count reads only the index.
    let usesText = false;

    if (filter.session !== undefined) {
      where.push("t.session = ?");
      args.push(filter.session);
      usesText = true;
    }

    // A repository is the session's PRIMARY one, read from the session's metadata row — the row a
    // later push can correct — and compared case-insensitively on both sides, as `search_sessions`
    // compares one. A session with no metadata row (never pushed, or pushed by an older sender that
    // sends none) has no primary here and so never matches: the shard cannot claim a repository for
    // a session it was never told about.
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

    // Public is the session's newest metadata, not a part's own column: a repository made private
    // after the parts were pushed is corrected by one metadata push, and an unknown value (no row,
    // no names, a flag pushed with none) never matches — unknown is not public.
    if (filter.publicOnly) {
      where.push(
        `EXISTS (SELECT 1 FROM app_search_session_meta m
          WHERE m.session = t.session AND m.public = 1)`,
      );
      usesText = true;
    }

    // Asking for every role is the same as not filtering on them: the clauses cover every row.
    if (!SEARCH_ROLES.every((role) => filter.roles.includes(role))) {
      where.push(`(${filter.roles.map((role) => ROLE_CLAUSES[role]).join(" OR ") || "0"})`);
      usesText = true;
    }

    const from = `FROM app_search_fts JOIN app_search_text t ON t.id = app_search_fts.rowid
      WHERE ${where.join(" AND ")}`;

    // One pass ranks and returns the page. A page shorter than asked for is the end of the
    // results, so the total falls out of it; otherwise count the matches (once) for `total`.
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

    // Counting over the index alone is exact because every text row is written to the index in the
    // same transaction, and a forgotten session deletes from both: the join could only drop a row
    // for a part present on one side and missing from the other, which this shard never creates.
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

  /**
   * Read back the stored text of whole parts by their key, for the caller that has to mask a hit's
   * snippet with the secrets it holds now.
   *
   * A hit names its part (`session` and `seq`) but carries only a clipped, «»-marked snippet. The
   * text stored here was redacted when it was pushed, and a secret configured since then is in it
   * but not in that redaction pass; only `owner` holds the current list, so only `owner` can decide
   * whether a snippet may be shown — and it needs the WHOLE part, because «» marks split a secret
   * and a clip can cut one. This is that read: each requested part of one session, exactly as it
   * was pushed, and nothing else.
   *
   * Read-only: no row, counter, watermark or `updated_at` moves. Like `query` and `stats` it does
   * create the tables if this is the first call an instance ever makes (lazy DDL, as every read
   * does); it stores nothing and counts nothing. It answers only the session it names — the key is
   * `(session, seq)` and both come from the call — and it takes exact sequences, never a pattern or
   * a range, because `seqs` is decoded as an array of non-negative integers.
   *
   * Bounds: at most MAX_PARTS_LOOKUPS sequences, and at most MAX_QUERY_ANSWER_CHARS of JSON in the
   * answer. A read that would pass the size bound keeps the parts that fit — whole parts only, in
   * ascending `seq` order; a text is never clipped, because a clipped part cannot be checked for a
   * secret — and sets `partial`, so a caller asks for the rest in a smaller batch. Each part is
   * judged against the answer it would really make, so one that fits a complete answer comes back
   * whole with no `partial`. A part that does not exist is simply absent, and is not `partial`: it
   * would never fit either.
   *
   * An invalid input is answered, not thrown (`parts` is how a caller learns to withhold a snippet,
   * so a malformed read must itself come back as a value it can act on). A misnamed object still
   * throws, as it does for every method: that is not a caller's mistake about the request but a
   * place that was never a shard.
   *
   * `owner`'s search provider calls this for every hit it may serve (`searchHomed`,
   * search-wiring.ts): a part it cannot read — no such method on a shard older than this build, a
   * failed call, a part that is gone or too large for an answer — withholds that hit's snippet
   * (`SNIPPET_WITHHELD`) rather than showing text it could not check. No key is added to `owner`
   * for it: the read goes to the shard the hit already names.
   */
  async parts(value: SearchParts): Promise<SearchPartsAnswer> {
    this.shard();

    // The count is a schema bound too (SearchPartsInput), but it is checked here first so the
    // refusal can name the limit a caller must respect rather than only the field.
    const asked = Array.isArray(value?.seqs) ? value.seqs : [];

    if (asked.length > MAX_PARTS_LOOKUPS)
      return {
        parts: [],
        error: `A parts read takes at most ${MAX_PARTS_LOOKUPS} seqs; this one asked for ${asked.length}.`,
      };

    const input = Option.getOrUndefined(Schema.decodeUnknownOption(SearchPartsInput)(value));

    if (input === undefined) return { parts: [], error: `Invalid parts (${partsFailures(value)})` };

    const session = parsePublicId(input.session);

    // The rejected value is not echoed: an answer is bounded, and the input's length is not, so a
    // long string in `session` would otherwise make the error answer larger than any read may be.
    if (session === undefined) return { parts: [], error: "session is not a public session id." };

    // One entry per distinct sequence, in ascending order: a repeat would only spend the answer's
    // budget on the same text twice, and the order makes what did not come back easy to diff.
    const seqs = [...new Set(input.seqs)].sort((left, right) => left - right);

    if (!seqs.length) return { parts: [] };

    this.schema();

    return this.partsAnswer(this.storedParts(session, seqs));
  }

  /**
   * The requested parts of one session, read by the unique `(session, seq)` key.
   *
   * One statement over at most MAX_PARTS_LOOKUPS exact sequences: the planner seeks
   * `sqlite_autoindex_app_search_text_1`, the index the `UNIQUE (session, seq)` constraint creates,
   * once per value (`session = ? AND seq = ?`), so this reads the requested rows and nothing else —
   * no table scan, no scan of the session's stream, and no LIKE or range to widen the key. Rows come
   * back in `seq` order.
   */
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

  /**
   * What a read answers: at most MAX_QUERY_ANSWER_CHARS of JSON, keeping whole parts from the front
   * of the ascending list and setting `partial` when one did not fit.
   *
   * Each part is judged against the answer it would actually make: the last row leaves nothing
   * behind, so it is judged against a COMPLETE answer and never charged for a `partial` it would not
   * carry — otherwise a part that fits whole would be refused, and since asking for that sequence
   * alone would be refused the same way, its snippet would be withheld for good. No part is ever
   * clipped to fit: a caller checks the text for secrets, and half a secret does not match, so a
   * part that does not fit is left out entirely and its snippet is withheld by the caller.
   */
  private partsAnswer(rows: readonly { seq: number; text: string }[]): SearchPartsAnswer {
    const answer: SearchPartsAnswer = { parts: [] };
    const kept: SearchPartText[] = [];

    // What the JSON around the list costs: `{"parts":[…]}`, and that answer when it has to say it
    // was cut. Both include the list's brackets, so n parts cost this plus their serializations and
    // the n - 1 commas between them.
    const complete = JSON.stringify({ parts: [] }).length;
    const cut = JSON.stringify({ parts: [], partial: true }).length;

    // The parts' serializations and the commas between them, grown one part at a time.
    let inner = 0;

    for (let index = 0; index < rows.length; index += 1) {
      const row = rows[index]!;
      const part: SearchPartText = { seq: row.seq, text: row.text };
      const next = inner + (kept.length === 0 ? 0 : 1) + JSON.stringify(part).length;

      // A part with rows after it is judged against a cut answer, which is what it makes if the
      // next one does not fit; the last row is judged against a complete one.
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

  /**
   * Delete one session's text, its index entries, its session row and its share of the counters,
   * in one transaction.
   *
   * The FTS5 'delete' rows come first: an external-content index does not follow a delete on its
   * content table, so leaving them out would keep a forgotten session's words matchable (and
   * corrupt the index's own bookkeeping).
   */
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

      // A session may hold metadata with no part at all: a push with metadata and no fresh part
      // writes the row and leaves the watermark, and that row must go too.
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
      // The metadata row goes with the text it described: a forgotten session that kept its
      // repositories would still match a repository or public-only filter with no part to show,
      // and a later push without metadata would inherit a snapshot nobody can see.
      sql.exec(`DELETE FROM app_search_session_meta WHERE session = ?`, session);

      const counters = this.counters();

      this.setCounter(ROWS_KEY, Math.max(0, (counters.get(ROWS_KEY) ?? 0) - stored.row_count));
      this.setCounter(BYTES_KEY, Math.max(0, (counters.get(BYTES_KEY) ?? 0) - stored.byte_count));
      this.setCounter(SESSIONS_KEY, Math.max(0, (counters.get(SESSIONS_KEY) ?? 0) - 1));

      return { removed: stored.row_count };
    });
  }

  /** The shard's counters, read from `app_search_meta`: no table scan, whatever it holds. */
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
