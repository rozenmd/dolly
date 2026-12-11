import * as Schema from "effect/Schema";
import { SEARCH_ROLES, type SearchRole } from "./transcript-index";

/**
 * What a transcript-search shard is told and what it answers: the wire contract of the dedicated
 * `TranscriptSearch` Durable Object (transcript-search.ts).
 *
 * Every session transcript is indexed for full-text search today inside the control-plane `owner`
 * object (the `Agent` class: `app_transcript_text`, `app_transcript_fts`, transcript-index.ts).
 * Search is moving into its own object class, so that `owner` keeps no index of its own and only
 * forwards a query and merges the answers. One shard holds the redacted text an object that hosted
 * a session pushed there, and answers a ranked page over it.
 *
 * This module is the boundary between the two, and it is deliberately plain data:
 *
 * - Every answer may gain fields later, so a caller ignores the ones it does not know. A field is
 *   never renamed, retyped or reused, and a required field never changes its meaning: during a
 *   deploy the Worker, `owner` and a shard can run different versions for a few minutes, and the
 *   session objects that push will run versions this file cannot see.
 * - Every input is decoded at the RPC boundary (transcript-search.ts), so a caller cannot talk the
 *   object into a shape it does not store: an unknown field is ignored and a wrong type is refused.
 * - The limits below are part of the contract, so a sender can size a push before it makes one and
 *   a caller knows how deep a page may go.
 * - A session's stored parts are a SEQUENCE, and a push has to continue it: the parts above the
 *   session's stored watermark must be exactly the next sequences (`watermark + 1`, `watermark + 2`,
 *   …). A push with a hole, a repeat or a step back above the watermark is refused as a whole —
 *   nothing written, and an answer carrying the watermark to replay from — because accepting it
 *   would move the watermark past a part that was never stored, and a later genuine push of that
 *   part would then be dropped as a repeat. The shard cannot tell who is pushing (its own id names
 *   the shard, not the sender), so `session` on a push is unchecked data by construction, and this
 *   rule — not the caller's identity — is what keeps a session's sequence whole.
 * - A hit is its clipped snippet and its metadata, never the whole indexed part: an answer carries
 *   at most MAX_QUERY_ANSWER_CHARS of JSON. Because the shard masks nothing, a caller that shows a
 *   snippet must read that part's stored text and mask it with the secrets it holds now — so a hit
 *   names its part exactly (`session` and `seq`, the shard's own key for a row) even though it does
 *   not carry the text. `parts` is that read: the whole stored text of the parts a hit names, one
 *   session at a time, which `owner`'s search provider calls for each hit before it shows one.
 * - `rank` is this shard's own score. bm25 counts a corpus's document frequencies and average
 *   length, so two shards' scores are not comparable; merging pages across shards needs an explicit
 *   policy and must not sort by it.
 * - A push may carry per-session METADATA — the session's repositories (primary first, then those it
 *   attached) and a `public` flag computed over them — and a query may narrow by `repository`
 *   (primary only) and `publicOnly`. The shard keeps one metadata row per session, newest push wins,
 *   and applies the filters to it. These filters are a NARROWING AID, NEVER AN AUTHORISATION: the
 *   shard stores what it was told, at the time it was told, and can prove nothing about a session
 *   now. A caller that shows a hit still checks it against its own records, re-checks every
 *   repository the answer echoes against the current visibility, and treats what it cannot check as
 *   not public. `publicOnly` is the sensitive one — a wrong `true` would show private text in a
 *   public context — so `SearchQueryAnswer.applied` says which filters an answer really applied and
 *   {@link filtersApplied} is how a caller tells a narrowed page from an older shard's unfiltered
 *   one, and `SearchQueryAnswer.sessions` echoes the names `publicOnly` was decided on.
 *
 * The feed from session objects and the `search_sessions` path in `owner` are separate steps; this
 * module is the object and its contract. The rule that picks which shard a session pushes to is a
 * later step and is deliberately not decided here, which is why a shard is named by a pattern rather
 * than one fixed name.
 *
 * VERSION SKEW. The feed from session objects is the push's first caller (transcript-feed.ts), and
 * it is written against the sequence rule. Around a deploy the Worker, `owner`, a session object and
 * a shard can still run different versions for a few minutes, so each direction of this change is
 * stated:
 *
 * - An older shard, built before the rule, stores a contiguous push exactly as this build does: the
 *   same rows and FTS entries, the same watermark, the same counters and the same
 *   `{ watermark, stored }` answer, with no `error` field. Every push a correct caller makes is
 *   contiguous, so the two versions agree on all of them.
 * - A newer shard answering an older reader is why `SearchPushAnswer.error` is an optional field
 *   rather than a new answer type: an older reader ignores a field it does not know, sees
 *   `{ watermark, stored: 0 }` — the no-write answer it already handles for a repeat or for a push
 *   whose `after` is ahead of the watermark — and retries from that watermark. Nothing is written on
 *   either side and the hole is never stored, so a sender that keeps offering one keeps being
 *   refused: a safe dead end, never a watermark moved past a missing part.
 * - `parts` is a method an older shard does not have: calling it on one is not an answer at all but
 *   a rejected RPC (the object has no such method). That is the one direction a new method cannot
 *   smooth over, so the future caller treats every failed read — no method, a failed call, a part
 *   absent from an answer — as "this snippet is withheld": a hit whose whole text could not be
 *   checked against the secrets configured now is not safe to show, so it is not shown. Nothing is
 *   built for that here; the read is dormant until the merging step wires it up.
 * - The session METADATA and its filters are new optional fields on existing calls, so all three
 *   skew directions are values, not refused calls:
 *   * An older session object pushes no `repositories` and no `public`: the shard accepts the push
 *     as it always did, stores its parts, and records no metadata (or, for a push that carries only
 *     the older `repository` field, a one-name list from it). No metadata matches neither filter —
 *     a session the shard was told nothing about is never claimed to be public or to be in a
 *     repository.
 *   * A newer session object pushes `repositories` (and `applied`-era filters) to an older shard:
 *     an unknown field is ignored at the boundary, so the push is accepted and stored exactly as an
 *     older one would be. Nothing is refused, and the shard's answer is the older answer.
 *   * An older shard receives a query with `repository` and/or `publicOnly`: the same decoding
 *     ignores them and it answers every match, with no `applied` and no `sessions`. The caller sees
 *     `filtersApplied` false for its request and falls back to applying the filters to the hits
 *     itself, keeping the total a floor (`partial`) — exactly today's post-merge behaviour. So a
 *     filtered `search_sessions` answer is never more precise than the mechanism it runs on.
 */

/**
 * A shard's object name: `search-` and 1 to 48 lower-case letters, digits or dashes. Any such name
 * is a shard; nothing here chooses which one a session uses.
 */
export const SEARCH_NAME = /^search-[a-z0-9-]{1,48}$/;

/** The name rule again, for an error message a person has to act on. */
export const SEARCH_NAME_RULE = "search-[a-z0-9-]{1,48} (lower case)";

/** Whether an object name is a search shard's: every other name is refused by every method. */
export function isSearchObjectName(name: string): boolean {
  return SEARCH_NAME.test(name);
}

/**
 * The most parts one `push` may carry. A caller with more sends another push: the watermark makes
 * the next call pick up exactly where this one stopped.
 */
export const MAX_PUSH_PARTS = 64;

/**
 * The most text one `push` may carry, summed over its parts: 65,536 UTF-16 code units, the measure
 * the existing index clips a part in, so one maximum part always fits. `entryParts`
 * (transcript-index.ts) keeps at most 32,000 code units of user, assistant or summary text and 8,000
 * of tool text; counting this budget in bytes instead would refuse a legitimate part of CJK or
 * emoji text (32,000 CJK characters are 96,000 UTF-8 bytes), and a sender could not even retry it in
 * smaller batches. Refused as a whole, so a push is all or nothing.
 *
 * In bytes a full push is at most 196,608 (three bytes per code unit is the worst case, for BMP text
 * above U+07FF; an astral character is two code units for four bytes, so it is lighter). The byte
 * counter and `stats().textBytes` still count UTF-8 bytes.
 */
export const MAX_PUSH_UNITS = 64 * 1024;

/**
 * The most repository names one session's metadata may carry (`SearchPush.repositories`): its
 * primary plus the ones it attached.
 *
 * A bound, not an expectation: a session works in a handful, and a push is small. It is refused
 * above this (the whole push, naming the field) rather than silently cut, because a caller that
 * computed `public` over the names it could not send would be sending a flag about a list the shard
 * does not hold; a sender with more names sends `public: false` and the first
 * MAX_SESSION_REPOSITORIES, which narrows every filter safely.
 */
export const MAX_SESSION_REPOSITORIES = 32;

/**
 * The most JSON one answer may carry, in UTF-16 code units of its serialization: the same ceiling
 * `search_sessions` puts on its own answer (`MAX_RESPONSE_CHARS`, self-query.ts). A query page that
 * would pass it loses its lowest-ranked hits and answers `partial`, and a parts read that would pass
 * it leaves out the parts that do not fit and answers `partial` — rather than growing without bound
 * as snippets, metadata or whole texts add up.
 */
export const MAX_QUERY_ANSWER_CHARS = 40_000;

/**
 * The most hits one `query` may return, and the deepest match a call may reach: a page that would
 * pass it is answered short (with `partial`), not refused.
 */
export const MAX_QUERY_HITS = 250;

/**
 * The most parts one `parts` read may ask for.
 *
 * It is capped below MAX_QUERY_HITS on purpose. The answer's size is what really binds a read
 * (MAX_QUERY_ANSWER_CHARS: a single maximum-sized part can fill it), so asking for a whole page of
 * 250 hits would read far more text than one answer can carry and throw most of it away. 64 is one
 * push's worth (MAX_PUSH_PARTS), which keeps a read a bounded handful of indexed point lookups
 * rather than a walk over a session's stream; a caller that needs more asks again for the sequences
 * its answer did not carry (`partial`, SearchPartsAnswer) — the same way a push continues from a
 * watermark.
 */
export const MAX_PARTS_LOOKUPS = 64;

/**
 * The schema version the shard's tables are at (transcript-search.ts). A later version only adds
 * tables, columns or keys; nothing is renamed, retyped or removed, because a shard created by an
 * older build must keep answering for a newer one during a deploy.
 */
export const SEARCH_SCHEMA_VERSION = 1;

/**
 * One searchable part of one transcript entry, as the object that hosted the session already
 * redacted and clipped it (transcript-index.ts's `entryParts`): the shard stores it, it never
 * masks anything itself.
 */
export type SearchPart = {
  /**
   * The pushed sequence number: strictly increasing within a session, and the only cursor the
   * shard keeps. It doubles as the part's index in the session's stream, so two pushes can never
   * store the same part twice and a retry costs nothing.
   */
  seq: number;
  /** The entry id in the transcript that produced it (the hosting object's own numbering). */
  entry: number;
  /** Who said it, in the existing index's vocabulary (transcript-index.ts's `TranscriptRole`). */
  role: "user" | "assistant" | "toolResult" | "compaction";
  /** What part of the entry it is, in the existing index's vocabulary. */
  kind: "text" | "toolCall" | "toolResult" | "summary";
  /** The tool a call or result belongs to; absent on text and on compaction summaries. */
  tool?: string;
  /** When the part was written, in epoch milliseconds; absent when the sender had no time. */
  at?: number;
  /** The text itself, already redacted by the sender. At least one character. */
  text: string;
};

/**
 * A push: the parts a session indexed after the sequence it had acknowledged.
 *
 * `session` is data here, never an authorisation, and it is unchecked by construction: a shard knows
 * only its own name (`this.ctx.id`), never which caller is pushing, so nothing in this contract can
 * prove the sender hosted the session it names. What keeps an index coherent is the sequence instead
 * — the parts above a session's watermark must be exactly the next ones (`parts` below) — so a wrong
 * or misbehaving caller cannot move a watermark past a part that was never stored. Its shape is
 * checked against session-id.ts, so anything that could not name a session is refused before storage
 * is touched; whether a caller may push for that session is a later step's question.
 */
export type SearchPush = {
  /** The pushing session's public id (session-id.ts). */
  session: string;
  /**
   * The last sequence the sender had acknowledged. The stored watermark decides what is written —
   * rows at or below it are ignored — so a retry, a duplicate delivery or a push that overtook an
   * older one cannot store a part twice.
   *
   * A value *ahead* of the stored watermark says the sender believes the shard holds sequences it
   * does not. Writing this push's parts would close the gap with a hole: the sender would never send
   * the missing parts again, and a later replay of them would be below the new watermark and
   * dropped. So such a push writes nothing and answers `{ watermark, stored: 0 }` with the shard's
   * real watermark, and the sender replays from there.
   *
   * That answer is for a push whose parts continue the watermark. A push whose parts have a hole (or
   * a jump) of their own is refused for that instead — `stored: 0` and `error` with the watermark
   * (SearchPushAnswer) — even when `after` is also ahead, so a gapped push is never passed off as a
   * plain no-write success.
   */
  after: number;
  /**
   * The session's primary repository: the one a repository filter is matched against, because that
   * is the repository `search_sessions` matches today (its row for a session carries the primary
   * one). Recorded in the session's metadata beside `repositories` and, as before, stored with every
   * part of this push, so a part's own row still says where it came from. Absent for a session that
   * worked in none.
   *
   * `repositories` supersedes it for the metadata when both are present (it is the whole list, and
   * the primary must be its first name); a push carrying only this older field describes a session
   * with one repository.
   */
  repository?: string;
  /**
   * Every repository the session's text can come from, the PRIMARY one first and then each it
   * attached: the list `public` was computed over, and the record of what a session's text belongs
   * to (the query answer echoes it, SearchQueryAnswer.sessions, so a caller can re-check each name
   * before it shows a hit). Absent when the sender has no metadata to report — an older sender, a
   * session object that does not read its workspace — which is NOT the same as an empty list: a
   * session whose metadata was never pushed matches neither a repository nor a public-only filter.
   *
   * At most MAX_SESSION_REPOSITORIES names of at most 200 characters each, compared
   * case-insensitively; a repeat is stored once. It describes the whole SESSION, not this push: the shard keeps one metadata row per
   * session (transcript-search.ts, `app_search_session_meta`), and the newest push that carries
   * metadata replaces it, so a name pushed now filters the parts pushed before it too.
   *
   * STALENESS. Nothing here is a live fact. A repository attached later reaches the shard with the
   * next push that carries metadata — the feed signs every push with the session's current list, so
   * that is the push which carries the text written in it — and until then the shard holds the older
   * list. The metadata has no sequence of its own: the LAST push that carried it wins, whatever
   * order its parts are in, so a sender that delivers a stale list late overwrites a fresher one. The
   * feed sends one push at a time, settling its cursor before the next, so its own order is delivery
   * order; a caller that pushes out of order, or for a session it does not host, is the case this
   * cannot detect, and the next in-order push is what puts it right. A repository made private later keeps a `public: true` pushed before it until a later
   * metadata push says otherwise; the correction is to push the metadata again, including
   * `public: false` (an omitted flag leaves the stored one alone). The caller's re-check of every
   * name against the current visibility is what covers the gap in between; this list can only make
   * the answer narrower, never prove it.
   */
  readonly repositories?: readonly string[];
  /**
   * Whether this text may be shown as public: the least public visibility of the repositories in
   * `repositories` (its primary and each it attached), as the sender knew it. Unknown is not public,
   * so the sender leaves this out — or sends `false` — rather than guessing, and a flag with no
   * repository list to have been computed over is not public either (a query's `publicOnly` never
   * matches it).
   *
   * It is a SNAPSHOT taken at push time, never a live gate: the repositories a session worked in and
   * their visibility both change after a push, and this flag keeps what the sender knew then. A
   * caller exposing a hit to a reader must re-check the session's current visibility itself: a wrong
   * `true` would show private text in a public context, and nothing in this object can prove a
   * session is public now.
   */
  public?: boolean;
  /**
   * At most MAX_PUSH_PARTS, at most MAX_PUSH_UNITS of text, `seq` strictly increasing.
   *
   * The parts above the session's stored watermark must be exactly its next sequences: `watermark +
   * 1`, `watermark + 2`, … with no hole, no repeat and no step back. Parts at or below the watermark
   * are ignored (a retry, a duplicated delivery or an overtaken push stores nothing twice), so one
   * push may carry both old and fresh parts — but the fresh run is all or nothing. A hole, a jump or
   * a step back in it refuses the whole push, writing nothing, because the watermark would move past
   * a sequence no later push is allowed to store: that part would be lost for good.
   *
   * A refusal answers `stored: 0` and an `error` naming what the shard expected, with the watermark
   * to replay from (SearchPushAnswer); a push whose parts are all at or below the watermark, and one
   * with no parts at all, answer the watermark with `stored: 0` and no error. The shard checks this,
   * not the caller: nothing else about a push proves who sent it (the session id is unchecked data).
   */
  parts: readonly SearchPart[];
};

/**
 * What a push stored: the watermark after it, and how many parts it wrote (0 for a repeat).
 */
export type SearchPushAnswer = {
  /** The highest sequence this session's stored parts reach; 0 when none are stored. */
  watermark: number;
  /** Parts written by this call. Rows already at or below the watermark are not counted. */
  stored: number;
  /**
   * Present only when the push was REFUSED: it did not continue the stored sequence
   * (`SearchPush.parts`), so nothing was written and `stored` is 0. `watermark` is what the shard
   * holds, and it is the sequence a sender replays from.
   *
   * A refusal is an answer, not a failed call — the call arrived, was understood, and says what a
   * sender can act on — the way a query's `error` answers an expression the index cannot run.
   * Absent on success: parts written, a push that only repeated stored ones, or an empty probe.
   *
   * It is an optional field on the existing answer rather than a new answer type, so an older
   * reader ignores it, sees `{ watermark, stored: 0 }` and retries from the watermark — the same
   * no-write answer it already handles for a repeat. Nothing was written either way.
   */
  error?: string;
};

/** A query: one FTS5 MATCH expression over the shard's text, with the existing search's filters. */
export type SearchQuery = {
  /**
   * The expression, in the same FTS5 syntax `search_sessions` accepts today (words, "exact
   * phrase", OR, NOT, prefix*). An expression the index cannot run is answered as a clean error,
   * as the existing search answers one, never as a failed call.
   */
  match: string;
  /** One session's parts only: a public id (session-id.ts). */
  session?: string;
  /**
   * Only sessions whose PRIMARY repository is this one, compared case-insensitively after trimming.
   * The primary is the row `search_sessions` filters on today; a repository a session attached does
   * not match this filter, exactly as it does not match there (`self-query.ts`'s post-merge filter
   * reads the session row's `repository`). Attached repositories count for `publicOnly` only.
   *
   * A session whose metadata was never pushed, or whose metadata lists no repositories, never
   * matches — the filter narrows to sessions the shard was told about, and a set it does not know is
   * not a set it can claim contains this repository.
   */
  repository?: string;
  /** Which parts to search; every role when absent or empty (SEARCH_ROLES). */
  roles?: readonly SearchRole[];
  /** Parts written at or after this epoch millisecond. */
  since?: number;
  /** Parts written at or before this epoch millisecond. */
  until?: number;
  /**
   * Only sessions whose newest metadata says public (`SearchPush.public`) over a non-empty
   * `repositories` list.
   *
   * This is a filter on a stored snapshot, NOT a visibility check: a session's repositories can
   * become private (or public) after it pushed, and this flag still says what the sender knew. A
   * caller that returns hits to a reader re-checks current visibility per session, against the names
   * the answer echoes (`SearchQueryAnswer.sessions`), and never treats this filter as proof.
   *
   * An answer to a query that set it carries that echo, and `applied` (SearchQueryAnswer) says the
   * filter was applied at all: a shard built before these fields ignores them and answers
   * unfiltered, so a caller must check the echo before it believes a page is narrowed
   * ({@link filtersApplied}).
   */
  publicOnly?: boolean;
  /** At most MAX_QUERY_HITS; a page that would pass the shard's cap comes back short. */
  limit: number;
  /**
   * How many ranked matches to skip; 0 for the first page.
   *
   * `limit + offset` is capped at MAX_QUERY_HITS, so the deepest match any sequence of calls can
   * reach is that cap: past it every page comes back empty with `partial`, and there is no next
   * page. A caller that needs more narrows the query (a session, a repository, a time range)
   * instead of paging deeper.
   */
  offset: number;
};

/**
 * One ranked hit: a snippet of one indexed part, its matched words marked with «», and the metadata
 * that names the part.
 *
 * It is NOT already safe to show. The shard stores text the sender redacted when it was indexed, and
 * a secret configured since then is in that stored text but not in any redaction pass that ran then;
 * only the caller holds the owner's current secret list (`owner`). The snippet alone cannot decide
 * it: the «» marks split a secret so it no longer matches, and the clip can cut one in half. So a
 * caller that shows a snippet first reads that part's stored text and checks it the way `owner`
 * checks its own index (`redact(text, secrets) === text`, else `SNIPPET_WITHHELD`,
 * transcript-index.ts).
 *
 * Masking therefore needs the WHOLE part, not this snippet, and the hit names it so the caller can
 * fetch it: `session` and `seq` are that part's key, unique together in the shard's text table, and
 * nothing else in a hit is. Never look a part up by `entry`, `role` or `tool`: one entry holds
 * several parts (a message's text, each tool call, each result), so two tool calls can share the
 * entry, role, tool and timestamp and differ only in `seq`.
 *
 * Reading a part by `(session, seq)` is `parts` (SearchParts): one session and the exact sequences a
 * page of hits named, bounded in count and in answer size. A caller that cannot read a hit's part —
 * no read wired (an older shard without `parts` rejects the call), the part gone, the read failed,
 * the part too large for an answer — must WITHHOLD that hit's snippet: a snippet whose text could
 * not be checked for a secret configured since it was indexed is not safe to show. This answer stays
 * small on purpose (`MAX_QUERY_ANSWER_CHARS`) and never carries the text.
 */
export type SearchHit = {
  /** The public id of the session the part belongs to. */
  session: string;
  /**
   * The part's pushed sequence: with `session` it names exactly one stored part, which is the key a
   * caller reads that part's text by before showing its snippet.
   */
  seq: number;
  /** The entry id in that session's transcript, as the sending object numbered it. */
  entry: number;
  /** The part's role, narrowed the way the existing search reports it. */
  role: "user" | "assistant" | "toolCall" | "toolResult" | "compaction";
  /** The tool a call or result names, when it names one. */
  tool?: string;
  /** The part's created-at time in epoch milliseconds; absent when the sender had none. */
  time?: number;
  /** A window of the text around the match, matched words wrapped in «…», clipped as today. */
  snippet: string;
  /**
   * FTS5's bm25 score **within this shard's own statistics**: lower (more negative) is a better
   * match, and that is the order a page arrives in. It is not comparable across shards — bm25
   * counts the corpus's document frequencies and average document length, so the same rows split
   * over two shards score differently from the same rows in one — and a caller merging several
   * shards' pages must apply an explicit fusion policy (interleaving by time, or reranking from
   * shared statistics once that exists) rather than sorting the merged list by this number.
   */
  rank: number;
};

/**
 * Which of a query's filters the answer actually applied.
 *
 * This is the answer's half of the version skew around the filters: a shard built before
 * `repository` and `publicOnly` ignores both fields (an unknown field is ignored at the boundary)
 * and answers every match, so a caller cannot tell a narrowed page from an unfiltered one by looking
 * at the hits. The echo says it: a build that understands a filter names it here with the value it
 * compared, and a build that predates it omits `applied` entirely. A caller that asked for a filter
 * whose value is not echoed must treat the page as UNFILTERED — apply the filter itself and keep the
 * total a floor ({@link filtersApplied}).
 */
export type SearchAppliedFilters = {
  /** The repository the page was narrowed to, trimmed and lower-cased as it was compared. */
  repository?: string;
  /** The page was narrowed to sessions whose newest metadata declares them public. */
  publicOnly?: true;
};

/**
 * What the shard holds for one session, echoed with a public-only page so the caller can re-check it.
 *
 * The names are the `repositories` list of the session's newest metadata push — the whole list
 * `public` was computed over, at most MAX_SESSION_REPOSITORIES. They are a SNAPSHOT, and one taken
 * when that push happened: a repository attached after it is not here, and one listed here may have
 * become private since. So the caller's job is to ask what each name's visibility is NOW and to
 * treat a name it cannot check — or a session with no entry at all — as not public.
 */
export type SearchSessionMeta = {
  /**
   * The session's repositories from its newest metadata push: primary first, then those it attached.
   * Never empty in an entry (a list that was empty is stored as unknown and matches nothing).
   */
  repositories: readonly string[];
};

/**
 * One ranked page. `total` counts every match the filters leave, not just this page, so a caller can
 * tell whether another page exists — but `total` can be larger than any page can reach: matching is
 * capped at MAX_QUERY_HITS (limit + offset), so beyond that depth there is no next page.
 */
export type SearchQueryAnswer = {
  hits: readonly SearchHit[];
  total: number;
  /**
   * This page holds fewer hits than `limit` asked for, while `total` says more matches remain: it
   * was cut either by the depth cap (limit + offset beyond MAX_QUERY_HITS, past which no page
   * exists) or by MAX_QUERY_ANSWER_CHARS. Absent otherwise.
   */
  partial?: true;
  /**
   * The expression was not valid FTS5, so every word was searched as a literal phrase (exactly what
   * `search_sessions` does with a malformed query today). Absent when it was searched as written.
   */
  quoted?: true;
  /**
   * Which filters this answer applied (`SearchQuery`'s `repository` and `publicOnly`). Present only
   * on a build that understands them, and only for a filter it was asked for: an older build omits
   * the field, and a query that asked for no filter gets no echo. Absent therefore means "this page
   * is not narrowed, or the shard cannot say that it is" — never "narrowed by nothing".
   */
  applied?: SearchAppliedFilters;
  /**
   * For a page a `publicOnly` query narrowed: the repositories the shard holds for each session its
   * hits belong to, so the caller can re-check every name against GitHub's CURRENT visibility before
   * it shows a hit (SearchSessionMeta). Keyed by the hit's `session`; every session named in `hits`
   * has an entry when this build answers. Absent for a query that did not ask for `publicOnly`, and
   * on a build that predates these fields.
   *
   * It is an echo of a pushed snapshot, NOT a proof: a name attached after the push is missing, and
   * a name made private since still appears. A caller that cannot check every name — no entry for
   * the session, `unknown` for a name, no answer from GitHub — treats the hit as not public. The
   * field is inside MAX_QUERY_ANSWER_CHARS like everything else, and a page that could not fit it
   * loses its lowest-ranked hits and sets `partial`.
   */
  sessions?: Readonly<Record<string, SearchSessionMeta>>;
  /**
   * The index could not run the expression at all, not even with every word quoted: a clean error
   * answer, with no hits, rather than a failed call. Absent on success.
   */
  error?: string;
};

/**
 * The repository a query filters on, as the shard compares it: case-insensitive, so trimmed and
 * lower-cased (GitHub names are case-insensitive). Undefined when the query names none.
 */
export function comparedRepository(repository: string | undefined): string | undefined {
  const trimmed = repository?.trim().toLowerCase();

  return trimmed ? trimmed : undefined;
}

/**
 * Whether `answer` proves it applied every filter `query` asked for.
 *
 * The one direction of version skew a caller has to handle itself: a shard built before `repository`
 * and `publicOnly` ignores those fields and answers every match — unfiltered hits, and a `total`
 * that counts them. Such an answer has no `applied` echo, so this is false for a filtered query and
 * a caller must fall back to today's behaviour: apply the filter to the hits itself, and keep the
 * total a floor (with `partial`, as `search_sessions` does for its post-merge filters).
 *
 * True when the query asked for no filter (nothing to prove), and true only when every filter it
 * asked for is echoed with the value compared. A `publicOnly: false` asks for no filter. A
 * repository value that differs in case is the same filter, as the shard compares it that way.
 *
 * Even a narrowed answer is no authorisation: the caller still checks every hit against its own
 * records and re-checks each of the echoed repositories against the current visibility before it
 * shows a hit (SearchQueryAnswer.sessions).
 */
export function filtersApplied(
  query: Pick<SearchQuery, "repository" | "publicOnly">,
  answer: Pick<SearchQueryAnswer, "applied">,
): boolean {
  const wanted = comparedRepository(query.repository);
  const applied = answer.applied;

  if (wanted !== undefined || query.publicOnly === true) {
    if (applied === undefined) return false;

    if (wanted !== undefined && applied.repository !== wanted) return false;

    if (query.publicOnly === true && applied.publicOnly !== true) return false;
  }

  return true;
}

/**
 * A read of whole parts: one session, and the exact sequences to fetch.
 *
 * This is the other half of a hit (SearchHit). A hit names its part by `session` and `seq` and
 * carries only a clipped, «»-marked snippet, so a caller that must mask that part with the secrets
 * configured since it was pushed reads the whole text here (`owner` is the only holder of that
 * list). It is not a search: there is no expression, no pattern and no range, only the keys a hit
 * already gave, so one call can never widen into a walk over a session's stream — each sequence is
 * one lookup in the shard's unique `(session, seq)` key.
 *
 * `session` is decoded like a query's: a public id (session-id.ts), compared in canonical form, so a
 * part of any other session is unreachable however the call is shaped. A shape that cannot name a
 * session is answered as an error value, not searched for (SearchPartsAnswer).
 */
export type SearchParts = {
  /** The session whose parts to read: a public id (session-id.ts). */
  session: string;
  /**
   * At most MAX_PARTS_LOOKUPS exact sequences, each a non-negative integer.
   *
   * A sequence that is not stored — never pushed, forgotten, or a number this shard never reached —
   * is simply absent from the answer, with no error: a caller is walking the keys its hits named,
   * and a missing part is one more hit whose snippet it withholds. A sequence repeated in the
   * request is answered once, ascending.
   */
  seqs: readonly number[];
};

/**
 * One stored part's whole text, keyed by the sequence a hit names.
 *
 * It is NEVER clipped, because a clipped part cannot be checked for a secret: a clip can cut one in
 * half, and a half does not match. A part that would not fit the answer's budget is left out of the
 * answer instead, with `partial` (SearchPartsAnswer), and a caller that cannot read a part withholds
 * that hit's snippet — what it must never do is decide a snippet is safe from a piece of the text.
 */
export type SearchPartText = {
  /** The sequence this text was pushed under; with the read's session it is the part's key. */
  seq: number;
  /** The stored text, exactly as pushed. At least one character. */
  text: string;
};

/**
 * What a parts read found: the stored text of the requested parts that exist and fit, in ascending
 * `seq` order, and whether a bound cut it short.
 */
export type SearchPartsAnswer = {
  /** At most MAX_PARTS_LOOKUPS parts, ascending by `seq`; empty when none exists or none fit. */
  parts: readonly SearchPartText[];
  /**
   * The answer was cut by MAX_QUERY_ANSWER_CHARS: some requested parts that are stored are not in
   * `parts`, so a caller asks again for the sequences it did not get, in a smaller batch.
   *
   * Absent when every requested part that exists came back. A sequence the shard does not hold is
   * NOT a reason to set this — it would never fit either — so a caller can tell "not stored" from
   * "not in this answer".
   *
   * The bound is measured on the answer a part would really make, so a part that fits a COMPLETE
   * answer is returned whole and this stays absent; nothing is charged for a `partial` the answer
   * would not carry. A part whose own complete answer passes the bound cannot be read back at all:
   * the answer is `partial` with no parts, and that hit's snippet is withheld, which is safe. The
   * largest part a push may store does NOT fit one `parts` answer on its own — a push may carry
   * MAX_PUSH_UNITS = 65,536 UTF-16 code units, while one answer may carry only
   * MAX_QUERY_ANSWER_CHARS = 40,000 characters of JSON — so a part pushed at that ceiling is stored
   * but unreadable; the sender clips to TEXT_CHARS = 32,000, which fits unless much of the text
   * needs JSON escaping.
   */
  partial?: true;
  /**
   * The call could not be read as a request: not a public session id, a `seqs` element that is not
   * a non-negative integer (a pattern, a range or a string is refused here, not interpreted), or
   * more sequences than MAX_PARTS_LOOKUPS. `parts` is empty and the call itself succeeded — an
   * error a caller can act on, not a failed call, the way a query's `error` answers an expression
   * the index cannot run. This is the one difference from `push` and `forget`, which throw: a read
   * is how a caller learns it must withhold, so it answers instead of failing.
   */
  error?: string;
};

/** A forget: the one session whose text and counters go. */
export type SearchForget = {
  /** The session's public id (session-id.ts). */
  session: string;
};

/** What a forget removed: the parts deleted, and with them the session's row and its counters. */
export type SearchForgetAnswer = {
  /** Parts deleted. 0 when the shard held nothing for that session. */
  removed: number;
};

/**
 * The shard's own numbers, read from counters: no table scan, so asking costs the same whether the
 * shard holds one part or a million.
 */
export type SearchStatsAnswer = {
  /** The schema version the tables are at; a later build's version is not downgraded. */
  schemaVersion: number;
  /** Sessions with at least one stored part. */
  sessions: number;
  /** Stored parts. */
  rows: number;
  /** Summed UTF-8 bytes of stored text. */
  textBytes: number;
};

/**
 * The vocabulary a part declares. `role` mirrors transcript-index.ts's `TranscriptRole` and `kind`
 * its part kinds, because a query filters on them exactly as the existing index's roles do.
 */
const PartRole = Schema.Literals(["user", "assistant", "toolResult", "compaction"]);

const PartKind = Schema.Literals(["text", "toolCall", "toolResult", "summary"]);

/** The push boundary: one body of parts. The public id's shape is checked against session-id.ts. */
export const SearchPushInput = Schema.Struct({
  session: Schema.String,
  after: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  repository: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  // The names are trimmed and de-duplicated by the shard (a repeat spends the bound for nothing);
  // an empty name is a caller's mistake, and a list over the bound is refused rather than cut
  // (MAX_SESSION_REPOSITORIES).
  repositories: Schema.optional(
    Schema.Array(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))).check(
      Schema.isMaxLength(MAX_SESSION_REPOSITORIES),
    ),
  ),
  public: Schema.optional(Schema.Boolean),
  parts: Schema.Array(
    Schema.Struct({
      seq: Schema.Int.check(Schema.isGreaterThan(0)),
      entry: Schema.Int.check(Schema.isGreaterThan(0)),
      role: PartRole,
      kind: PartKind,
      tool: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
      at: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
      text: Schema.String.check(Schema.isMinLength(1)),
    }),
  ),
});

/** The query boundary: one page of ranked matches. */
export const SearchQueryInput = Schema.Struct({
  match: Schema.String,
  session: Schema.optional(Schema.String),
  repository: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
  roles: Schema.optional(Schema.Array(Schema.Literals(SEARCH_ROLES))),
  since: Schema.optional(Schema.Number),
  until: Schema.optional(Schema.Number),
  publicOnly: Schema.optional(Schema.Boolean),
  limit: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: MAX_QUERY_HITS })),
  offset: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
});

/** The forget boundary: one session. */
export const SearchForgetInput = Schema.Struct({ session: Schema.String });

/**
 * The parts boundary: one session, and the exact sequences to read.
 *
 * Every sequence is a non-negative integer and the list is bounded by MAX_PARTS_LOOKUPS, so nothing
 * in a read can be a pattern (`"1-9"`), a range or a list of strings: the element type is what makes
 * that true, not a parse inside the method.
 */
export const SearchPartsInput = Schema.Struct({
  session: Schema.String,
  seqs: Schema.Array(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).check(
    Schema.isMaxLength(MAX_PARTS_LOOKUPS),
  ),
});

/** A push's answer, as a caller checks it. Fields may be added; unknown ones are ignored. */
export const SearchPushAnswerSchema = Schema.Struct({
  watermark: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  stored: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  error: Schema.optional(Schema.String),
});

/** One hit, as a caller reads it: the fields a hit carries today, and room for more. */
export const SearchHitSchema = Schema.Struct({
  session: Schema.String,
  seq: Schema.Int.check(Schema.isGreaterThan(0)),
  entry: Schema.Int,
  role: Schema.Literals(["user", "assistant", "toolCall", "toolResult", "compaction"]),
  tool: Schema.optional(Schema.String),
  time: Schema.optional(Schema.Number),
  snippet: Schema.String,
  rank: Schema.Number,
});

/** A query's answer, as a caller checks it: hits, total and the flags a page may carry. */
export const SearchQueryAnswerSchema = Schema.Struct({
  hits: Schema.Array(SearchHitSchema),
  total: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  partial: Schema.optional(Schema.Literal(true)),
  quoted: Schema.optional(Schema.Literal(true)),
  // The filters this answer applied. Optional, and absent from an older build: a caller asks
  // `filtersApplied` rather than reading it directly.
  applied: Schema.optional(
    Schema.Struct({
      repository: Schema.optional(Schema.String),
      publicOnly: Schema.optional(Schema.Literal(true)),
    }),
  ),
  // The repositories each returned session's newest metadata push named, for a public-only page.
  sessions: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({ repositories: Schema.Array(Schema.String.check(Schema.isMinLength(1))) }),
    ),
  ),
  error: Schema.optional(Schema.String),
});

/** One part's whole text, as a caller reads it. */
export const SearchPartTextSchema = Schema.Struct({
  seq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  text: Schema.String.check(Schema.isMinLength(1)),
});

/** A parts answer, as a caller checks it: the parts that fit, and the flags a read may carry. */
export const SearchPartsAnswerSchema = Schema.Struct({
  parts: Schema.Array(SearchPartTextSchema),
  partial: Schema.optional(Schema.Literal(true)),
  error: Schema.optional(Schema.String),
});

/** A forget's answer. */
export const SearchForgetAnswerSchema = Schema.Struct({
  removed: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

/** The shard's counters, as a caller reads them. */
export const SearchStatsAnswerSchema = Schema.Struct({
  schemaVersion: Schema.Int.check(Schema.isGreaterThan(0)),
  sessions: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  rows: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  textBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
