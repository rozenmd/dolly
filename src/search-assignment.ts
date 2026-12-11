/**
 * Which numbered search object a session's transcript feed pushes to, and the two `owner` records
 * that answer it: the assignment half of moving transcript search out of `owner`.
 *
 * Search objects are a small numbered set — `search-1`, `search-2`, … — each an instance of
 * `TranscriptSearch` (transcript-search.ts, named by search-shard.ts's `SEARCH_NAME`) that holds the
 * redacted transcript text of the sessions assigned to it and answers a ranked page over it. Nothing
 * here holds text, counts parts or talks to one: the assignment is two keys in `owner`, and the feed
 * that uses it is the session object's own (transcript-feed.ts).
 *
 * ## The unit of assignment is a tree
 *
 * A session created with a parent takes its PARENT's search object, always, so one orchestrator's
 * whole tree shares one for ever and a new parentless session is the only thing that can land on a
 * newer object. A session created with no parent (a web session, an orchestrator, and later other
 * kinds) takes the current object.
 *
 * ## What is stored, and where
 *
 * - `search-shard:<public id>` → the object name (a plain string), written once in the SAME put that
 *   claims the session: the web creation's claim put and the worker creation's claim put add this one
 *   key to a write that already happens. A record therefore never precedes the session it describes,
 *   and `owner` trusts only its own record: a parent's name is read from this key, never from the
 *   caller. Nothing is moved, rewritten or deleted by this step. The claim itself stores the same
 *   name (its own copy), which is what a retried or repaired creation reuses rather than choosing a
 *   second one (`Agent.createSessionObjectNow`).
 * - `search-shard:current` → `{ n }`: the number a new parentless session takes. Read at most once
 *   per `owner` instance, and only by a creation that is about to assign, so nothing else in `owner`
 *   pays for it. Absent means `search-1`.
 *
 * ## Filling: checked off the create path
 *
 * A creation never calls a search object and never waits on one. Whether the current object is full
 * is asked later, from `owner`'s existing alarm: at most one `stats()` call per alarm pass and at
 * most once every SEARCH_SHARD_CHECK_MS, and only once this instance knows a number (which it only
 * does after assigning a creation, so an `owner` that assigned nothing does no call at all). When the
 * current object's stored text passes SEARCH_SHARD_FULL_BYTES, the key advances to `n + 1` and the
 * next parentless session takes the new object. The number never goes down, and an overshoot —
 * sessions assigned to the old object after it passed the ceiling — is accepted: the check is a step,
 * not a gate, and the create path must never block on one.
 *
 * ## Not assigned, and not fed
 *
 * - Sessions hosted in `owner` (every session the setting does not send to an object of its own) keep
 *   their transcript index there: no record, no feed.
 * - A session in its own object created before this step has no `search-shard:` record, and gets
 *   none later: there is no backfill and no lazy assignment, so it is never fed.
 * - A parent hosted in `owner` has no record either, so its children take whatever was current when
 *   each was created. Such a tree can therefore be split across objects; a parent in an object of
 *   its own keeps its tree together.
 */

import * as Schema from "effect/Schema";
import { SEARCH_NAME, isSearchObjectName } from "./search-shard";

/** `owner`'s prefix for a session's assignment: `search-shard:<public id>`. */
export const SEARCH_SHARD_PREFIX = "search-shard:";

/**
 * The key one session's assignment is stored under (`search-shard:<public id>`), beside its claim and
 * its home. Written by the creation put, read by the creation path alone: a child's assignment is its
 * parent's key, and nothing else in `owner` asks for one.
 */
export function searchShardKey(publicId: string): string {
  return `${SEARCH_SHARD_PREFIX}${publicId}`;
}

/**
 * The key the current number is stored under (`search-shard:current`): one small value that says
 * which object a new parentless session takes. Absent means SEARCH_SHARD_FIRST, so a deployment that
 * never assigned anything has no such key and no work reading it.
 */
export const SEARCH_SHARD_CURRENT_KEY = `${SEARCH_SHARD_PREFIX}current`;

/**
 * What the current-number key stores: just the number. It gains no text, no session id and no clock,
 * so reading it stays one small key and writing it stays one small put.
 */
export const SearchShardCurrent = Schema.Struct({
  n: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});

/** The number a deployment starts on, and the answer while the current-number key is absent. */
export const SEARCH_SHARD_FIRST = 1;

/** The object name a number is: `search-1`, `search-2`, … (search-shard.ts's `SEARCH_NAME`). */
export function searchShardName(n: number): string {
  return `search-${n}`;
}

/**
 * A stored object name, as the strings this build would use: `SEARCH_NAME`'s pattern. Decoded at the
 * storage boundary, so a record this build did not write, or one whose name is not a search object,
 * names no shard instead of being followed.
 */
export const StoredShardName = Schema.String.check(Schema.isPattern(SEARCH_NAME));

/**
 * The name a stored value gives, when it is one this build would use, or undefined: the one place a
 * record becomes an object this build will call, so no session is ever sent to a name that is not a
 * search shard.
 */
export function storedSearchShard(value: string | undefined): string | undefined {
  return value !== undefined && isSearchObjectName(value) ? value : undefined;
}

/**
 * The stored text at which the current search object counts as full: 1 GiB, summed over every part it
 * holds (`stats().textBytes`).
 *
 * PLACEHOLDER, to be tuned from measurements. It is a step, not a gate: the check runs on `owner`'s
 * alarm at most once every SEARCH_SHARD_CHECK_MS, so an object being written to passes it by however
 * much a few minutes of transcripts hold, and that overshoot is accepted. The number is chosen to be
 * far above one object's working set and far below what one object's SQLite storage, and the FTS
 * tables over its stored text, want to hold; those limits are what it should be measured against.
 */
export const SEARCH_SHARD_FULL_BYTES = 1024 * 1024 * 1024;

/**
 * The least time between two fullness checks: ten minutes, so the alarm's new duty is a rounding
 * error against the transcript text a search object gains in that time, and a full object is noticed
 * in the same window however often the alarm runs. Per `owner` instance, in memory: the check rides
 * an alarm pass that was happening anyway and never arms one of its own.
 */
export const SEARCH_SHARD_CHECK_MS = 10 * 60_000;
