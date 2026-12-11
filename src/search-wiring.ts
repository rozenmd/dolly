import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { redact } from "./diagnostics";
import { searchShardName } from "./search-assignment";
import {
  MAX_PARTS_LOOKUPS,
  MAX_QUERY_HITS,
  SearchPartsAnswerSchema,
  SearchQueryAnswerSchema,
  type SearchHit,
  type SearchParts,
  type SearchPartsAnswer,
  type SearchQuery,
  type SearchQueryAnswer,
} from "./search-shard";
import { canonicalSessionId } from "./session-id";
import type { HomedSearchFilter, HomedSearchHit, HomedSearchSource } from "./self-query";
import { SNIPPET_WITHHELD } from "./transcript-index";

/**
 * The `homedSearch` provider `search_sessions` is given (self-query.ts): the same query asked of
 * every numbered transcript-search object (`search-1`, `search-2`, …, transcript-search.ts), each
 * answer authorised against `owner`'s own records and each snippet re-masked against the secrets
 * `owner` holds now.
 *
 * This module is only the fan-out and the two checks. Everything it needs from `owner` — how many
 * objects exist, how to reach one, which sessions it lists, which secrets it holds — arrives as
 * `HomedSearchObjects`, so nothing here reads storage, and the whole thing is driven by whatever
 * a caller hands it. `owner` wires it in one method (agent.ts's `homedSearch`).
 *
 * ## What a search object cannot decide, and who decides it
 *
 * A search object holds redacted text that session objects pushed, keyed by the session's public
 * id. It cannot tell which sessions exist, who is asking, which repositories are public now, or
 * what a secret is: it knows only its own name, and `push`/`query`/`parts` take the session id as
 * unchecked data (search-shard.ts). So every hit it answers goes through here before it is served:
 *
 * - Authorisation: a hit for a session `owner` lists no row for is dropped silently. The caller's
 *   own right to read sessions at all is decided before this runs (`canReadSessions` in
 *   self-query.ts) and is deliberately NOT repeated here: one gate, in one place.
 * - Masking: the text in a search object was redacted when it was pushed, and a secret configured
 *   since then is in it and not in any redaction pass that ran then. A snippet alone cannot decide
 *   it — the «» marks split a secret and the clip can cut one in half — so each hit's WHOLE part is
 *   read back (`parts`) and checked the way `owner` checks its own index: `redact(text, secrets)`
 *   equals the text, or the snippet is replaced with SNIPPET_WITHHELD. A part that could not be
 *   read for any reason — no `parts` method on an older object, a rejected or timed-out call, an
 *   error answer, a part the answer did not carry — is withheld the same way. The hit is kept: the
 *   match is real even when its text may not be shown.
 * - Failure: an object that fails, times out, lacks the method or answers something the wire
 *   schemas refuse contributes no hits and marks the answer `partial`; nothing here throws, so the
 *   other objects' hits and `owner`'s own index are still an answer.
 *
 * ## The cost, and its bound
 *
 * Per merged query, with `n` search objects and `SECRETS` one read of `owner`'s secret list: one
 * storage get (agent.ts reads `search-shard:current`), `n` `query` RPCs asked in parallel, and at
 * most PARTS_READS_PER_QUERY `parts` RPCs, each for one session and at most MAX_PARTS_LOOKUPS
 * sequences. Nothing else: no statement, no document read, no key of `owner`'s own.
 *
 * PARTS_READS_PER_QUERY × MAX_PARTS_LOOKUPS is 256, above the deepest merged page a search object
 * can answer (MAX_QUERY_HITS = 250), so a query one object answers has every hit of a servable page
 * checked. When several objects answer, their hits are checked round-robin — the first hit of every
 * list, then the second of every list, the order the fusion draws a page from — and whatever the
 * bound leaves unread is served with its snippet withheld. That is the only way a hit loses its
 * snippet by budget rather than by a secret; it is never dropped.
 *
 * ## Version skew
 *
 * - An older search object with no `parts` rejects the call: every snippet of its hits is withheld
 *   and the hits are kept.
 * - An older (or newer) object answering `query` with the fields this build knows, plus any it does
 *   not, is decoded by `SearchQueryAnswerSchema` and served: an unknown field is ignored.
 * - An older `owner` never calls any of this, and a session object never calls a search object:
 *   there is no session → search-object read path here or anywhere.
 */

/**
 * How long one search object has to answer one RPC, in milliseconds. Four seconds: a query fans out
 * to every object at once, so this bounds a merged answer's wait however many objects exist, and a
 * query is a page of one shard's FTS index — an object that has not answered in four seconds is an
 * object to answer without.
 */
export const SEARCH_RPC_DEADLINE_MS = 4_000;

/**
 * The most `parts` reads one merged query makes, each for one session and at most
 * MAX_PARTS_LOOKUPS sequences. Four calls of 64 is 256 parts: one more than the deepest page a
 * search object answers (MAX_QUERY_HITS, 250), so a query one object answers can check every hit
 * that page could serve. A hit past the bound is served with its snippet withheld, never dropped.
 */
export const PARTS_READS_PER_QUERY = 4;

/**
 * What one search object answers: its wire contract, as search-shard.ts states it. An object built
 * before a method existed may not answer it at all, and a broken one may answer anything; the
 * schemas below are what a caller really trusts, so this type only saves a caller a cast.
 */
export type SearchObjectAnswer = SearchQueryAnswer | SearchPartsAnswer;

/**
 * One numbered search object, as much of it as this needs: the two methods it may have. A method an
 * older object does not have is absent (or rejects when called), and either way that object cannot
 * answer.
 */
export type SearchObject = {
  query?: ((value: SearchQuery) => Promise<SearchObjectAnswer>) | undefined;
  parts?: ((value: SearchParts) => Promise<SearchObjectAnswer>) | undefined;
};

/**
 * What `owner` alone can answer, handed in so this module reads nothing: how many objects exist,
 * how to reach one, which sessions it lists, and the secrets it holds now.
 */
export type HomedSearchObjects = {
  /** How many numbered objects exist (`search-shard:current`), read once by the caller. */
  count: number;
  /** The object a name (`search-1`) is, or a stand-in for one that cannot be reached. */
  object: (name: string) => SearchObject | undefined;
  /** Whether `owner` holds a row for this canonical public id: its authorisation of a hit. */
  knows: (id: string) => boolean;
  /** `owner`'s current secrets, read once per query (`titleSecrets`). */
  secrets: () => Promise<readonly string[]>;
};

/** One hit that survived authorisation, with the object that answered it and its part's key. */
type Candidate = {
  /** The object that answered, by name: the shard a `parts` read goes to. */
  shard: string;
  /** The session's canonical public id, as `owner` lists sessions by. */
  session: string;
  hit: SearchHit;
};

/** One object's answer, as far as this module uses it: its page, its total, its own partial flag. */
type Page = { hits: readonly SearchHit[]; total: number; partial: boolean };

/**
 * Ask every numbered search object the same query, in parallel, and answer one source per object,
 * in the order they were asked. Never throws: a failed object is a source with no hits and
 * `partial`, and a query nothing answers is an empty list of sources.
 */
export async function searchHomed(
  objects: HomedSearchObjects,
  filter: HomedSearchFilter,
): Promise<readonly HomedSearchSource[]> {
  const count = Number.isSafeInteger(objects.count) ? Math.max(0, objects.count) : 0;
  const names = Array.from({ length: count }, (_, index) => searchShardName(index + 1));

  const pages = await Promise.all(names.map((name) => ask(objects, name, filter)));

  // A hit is served only for a session `owner` itself lists a row for: the objects' pages are
  // ranked lists of parts of sessions, not a directory, and the title and repository a merged hit
  // carries come from that row, never from the object. A dropped hit changes no total: it is a
  // floor either way (self-query.ts's FILTERED_TOTAL_NOTE).
  const lists: Candidate[][] = pages.map((page, index) => {
    const shard = names[index]!;

    return (page?.hits ?? []).flatMap((hit) => {
      const session = canonicalSessionId(hit.session);

      return objects.knows(session) ? [{ shard, session, hit }] : [];
    });
  });

  const snippets = await checkedSnippets(objects, lists);

  return pages.map((page, index) => {
    if (page === undefined) return { hits: [], total: 0, partial: true as const };

    const shard = names[index]!;

    const hits = lists[index]!.map(({ session, hit }): HomedSearchHit => {
      const key = partKey(shard, session, hit.seq);

      return {
        session,
        entry: hit.entry,
        role: hit.role,
        ...(hit.tool !== undefined && { tool: hit.tool }),
        ...(hit.time !== undefined && { time: hit.time }),
        snippet: snippets.get(key) ?? SNIPPET_WITHHELD,
      };
    });

    return { hits, total: page.total, ...(page.partial && { partial: true as const }) };
  });
}

/**
 * One object's page, or undefined when it contributed nothing: the object is unreachable, has no
 * `query` (an older object), rejects or runs past its deadline, or answers something the wire
 * schema refuses. An `error` answer is a value, not a failed call, and is treated the same way: no
 * hits, and the answer is partial because its matches are unknown.
 */
async function ask(
  objects: HomedSearchObjects,
  name: string,
  filter: HomedSearchFilter,
): Promise<Page | undefined> {
  const request: SearchQuery = {
    match: filter.query,
    ...(filter.session !== undefined && { session: filter.session }),
    ...(filter.since !== undefined && { since: filter.since }),
    ...(filter.until !== undefined && { until: filter.until }),
    roles: [...filter.roles],
    // The depth a merged page can reach, clamped to what one object accepts: a request it would
    // refuse is a request no hit comes back for.
    limit: Math.max(1, Math.min(filter.depth, MAX_QUERY_HITS)),
    offset: 0,
  };

  // One RPC, and an object without `query` makes none: an older object is not a failure, it is a
  // source with nothing to say, exactly as an unreachable one is. The call is inside the try
  // because an object that does not implement it may refuse it either way — a rejection or a
  // synchronous throw at the stub — and both mean the same thing here.
  let raw: SearchObjectAnswer | undefined;

  try {
    raw = await within(
      objects.object(name)?.query?.(request) ?? Promise.resolve(undefined),
      SEARCH_RPC_DEADLINE_MS,
    );
  } catch {
    return undefined;
  }

  if (raw === undefined) return undefined;

  const answer = Option.getOrUndefined(Schema.decodeUnknownOption(SearchQueryAnswerSchema)(raw));

  if (answer === undefined) return undefined;

  if (answer.error !== undefined) return { hits: [], total: 0, partial: true };

  return { hits: answer.hits, total: answer.total, partial: answer.partial === true };
}

/**
 * Each surviving hit's snippet, when its whole part is safe to show: `redact(text, secrets)` over
 * the WHOLE stored text (never the snippet) leaves it unchanged, exactly as the local path checks
 * its own index (agent.ts's `search`). Every other hit is absent from the map and served with
 * SNIPPET_WITHHELD.
 *
 * The reads are bounded (PARTS_READS_PER_QUERY calls, MAX_PARTS_LOOKUPS sequences each, one session
 * per call) and asked in parallel, each with its own deadline. A session's sequences are taken in
 * the order the round-robin reached them, so a bound that cuts a session short leaves out its
 * lowest-ranked hits.
 */
async function checkedSnippets(
  objects: HomedSearchObjects,
  lists: readonly (readonly Candidate[])[],
): Promise<Map<string, string>> {
  const snippet = new Map<string, string>();
  const priority = roundRobin(lists);

  if (!priority.length) return snippet;

  // The exact keys to read, in priority order: one entry per distinct `(shard, session)`, its
  // sequences deduplicated and kept in the order the priority list reached them.
  const wanted = new Map<string, { shard: string; session: string; seqs: number[] }>();

  for (const { shard, session, hit } of priority) {
    const group = `${shard}\u0000${session}`;
    const entry = wanted.get(group) ?? { shard, session, seqs: [] };

    if (!entry.seqs.includes(hit.seq)) entry.seqs.push(hit.seq);
    wanted.set(group, entry);
  }

  const calls = [...wanted.values()].flatMap(({ shard, session, seqs }) => {
    const chunks: { shard: string; session: string; seqs: number[] }[] = [];

    for (let start = 0; start < seqs.length; start += MAX_PARTS_LOOKUPS)
      chunks.push({ shard, session, seqs: seqs.slice(start, start + MAX_PARTS_LOOKUPS) });

    return chunks;
  });

  // The list is deliberately not trimmed further: one call per session, up to the bound, is how a
  // page's hits are checked, and each call costs one point lookup on `(session, seq)`.
  const reads = calls.slice(0, PARTS_READS_PER_QUERY);

  // Read before the parts, in the same fan-out: an unreadable secret list proves nothing is safe,
  // so nothing is shown rather than everything.
  const [secrets, answers] = await Promise.all([
    objects.secrets().catch(() => undefined),
    Promise.all(reads.map((read) => readParts(objects, read.shard, read.session, read.seqs))),
  ]);

  if (secrets === undefined) return snippet;

  const text = new Map<string, string>();

  answers.forEach((parts, index) => {
    const { shard, session } = reads[index]!;

    for (const part of parts) text.set(partKey(shard, session, part.seq), part.text);
  });

  for (const { shard, session, hit } of priority) {
    const whole = text.get(partKey(shard, session, hit.seq));

    // Not read (no method, a failed or cut answer, a part that did not fit): withheld.
    if (whole === undefined) continue;

    if (redact(whole, secrets) !== whole) continue;

    snippet.set(partKey(shard, session, hit.seq), hit.snippet);
  }

  return snippet;
}

/** One stored part's key: exactly what a hit names (`session`, `seq`), in the object that holds it. */
function partKey(shard: string, session: string, seq: number): string {
  return `${shard}\u0000${session}\u0000${seq}`;
}

/**
 * One `parts` read: this session's stored parts, exactly as they were pushed. Empty for every
 * reason a read can fail — a missing method, a rejected or timed-out call, an `error` answer, a
 * malformed one — so the caller withholds those hits' snippets.
 *
 * A `partial` answer is NOT (on its own) a reason to withhold a part it does carry: a part is whole
 * or absent by the shard's contract, so a part that came back can be checked, and one that did not
 * is withheld. What a `partial` answer can never do is prove a part absent from it is clean.
 */
async function readParts(
  objects: HomedSearchObjects,
  shard: string,
  session: string,
  seqs: readonly number[],
): Promise<readonly { seq: number; text: string }[]> {
  // A `parts` method an older object does not have is not an answer at all: the call is absent or
  // refuses (a rejection, or a throw at the stub), and either way the read failed, which withholds
  // the snippet.
  let raw: SearchObjectAnswer | undefined;

  try {
    raw = await within(
      objects.object(shard)?.parts?.({ session, seqs: [...seqs] }) ?? Promise.resolve(undefined),
      SEARCH_RPC_DEADLINE_MS,
    );
  } catch {
    return [];
  }

  if (raw === undefined) return [];

  const answer = Option.getOrUndefined(Schema.decodeUnknownOption(SearchPartsAnswerSchema)(raw));

  if (answer === undefined || answer.error !== undefined) return [];

  return answer.parts;
}

/**
 * Every hit of every list, best first across the lists: the first hit of each list, then the second
 * of each, and so on. That is the order the fusion in self-query.ts draws a page from — it ranks by
 * each list's position — so a bound that stops part-way leaves out hits no page is likely to serve.
 */
function roundRobin(lists: readonly (readonly Candidate[])[]): Candidate[] {
  const ordered: Candidate[] = [];
  const deepest = lists.reduce((most, list) => Math.max(most, list.length), 0);

  for (let position = 0; position < deepest; position += 1)
    for (const list of lists) {
      const candidate = list[position];

      if (candidate !== undefined) ordered.push(candidate);
    }

  return ordered;
}

/**
 * `work`, or a rejection after `ms` naming what did not answer. The timer is cleared either way and
 * the race observes the work's own settlement, so a late rejection is nobody's unhandled rejection
 * (the same guard agent.ts's `deadline` makes for a session tail read).
 */
function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const expiry = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`a search object did not answer within ${ms} ms`)),
      ms,
    );
  });

  return Promise.race([work, expiry]).finally(() => clearTimeout(timer));
}
