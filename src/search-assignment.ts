/**
 * Which numbered search object a session's transcript feed pushes to, and the one `owner` key that
 * answers it: the assignment half of moving transcript search out of `owner`.
 *
 * Search objects are a small numbered set — `search-1`, `search-2`, … — each an instance of
 * `TranscriptSearch` (transcript-search.ts, named by search-shard.ts's `SEARCH_NAME`) that holds the
 * redacted transcript text of the sessions assigned to it and answers a ranked page over it. Nothing
 * here holds text, counts parts or talks to one: the assignment adds ONE key in `owner`, and the feed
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
 * - `search-shard:current` → `{ n }`: the number a new parentless session takes. The only key this
 *   step adds, in total. Read at most once per `owner` instance, and only by a creation that is about
 *   to assign, so nothing else in `owner` pays for it. Absent means `search-1`.
 * - The name itself lives in the session's own CLAIM, the record the creation already writes and a
 *   retry or a repair already reads (`searchShard` on the claim): there is no per-session key, and
 *   nothing here is moved, rewritten or deleted.
 * - A child's name does not come from a record at all: the parent's own object passes the `shard` of
 *   its adoption in the spawn call `owner` already receives, and `owner` checks it — a search
 *   object's name, from the numbered set, never ahead of the current number it knows — before using
 *   it (`Agent.parentSearchShard`), falling back to the current object otherwise.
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
 *   their transcript index there: no assignment, no feed.
 * - A session in its own object adopted before this step has no `shard` on its adoption, and gets
 *   none later: there is no backfill and no lazy assignment, so it is never fed.
 * - A parent hosted in `owner` has no adoption to pass a name from, so its children take whatever was
 *   current when each was created. Such a tree can therefore be split across objects; a parent in an
 *   object of its own keeps its tree together.
 */

import * as Schema from "effect/Schema";
import { isSearchObjectName } from "./search-shard";

/** `owner`'s prefix for the assignment: `search-shard:current` is the only key under it. */
export const SEARCH_SHARD_PREFIX = "search-shard:";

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
 * The number a name from the numbered set carries (`search-3` → 3), or undefined for any other name:
 * one outside the set, with leading zeros, or not numeric at all. `owner` compares this with the
 * current number before it accepts a name a session object handed it.
 */
export function searchShardNumber(name: string): number | undefined {
  const match = /^search-([1-9][0-9]{0,8})$/.exec(name);

  if (match === null) return undefined;

  // SAFETY: the pattern above matches one group of one or more digits, and `searchShardName` gives
  // back exactly the name it came from, so this is that number.
  const n = Number(match[1]);

  return searchShardName(n) === name ? n : undefined;
}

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
