import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { isLocalConversationId, parsePublicId } from "./session-id";

/**
 * The sessions waiting for one session's turn to end, as the object that hosts the waited-on session
 * keeps them (`wait_for` kind `session_turn`, ci-wait.ts).
 *
 * Who may wait on whom is decided by `owner`, which keeps the records (`statusFrom`,
 * `statusInHomedObject`); this module is only where the answer is written down. It lives in the
 * WAITED-ON session's own object, one key and nothing else, so `owner` — the control plane, which
 * must hold no per-request state — stores no wait, no reservation and no deadline for any of this:
 * a registration it forwards is a write in the target's storage, and a stop push it forwards names
 * the waiters the target itself lists.
 *
 * The value is `{ <waiter>: <deadline> }`, where a waiter is the id that object knows the waiting
 * session by: its conversation id (`owner` hosts it) or its public id (it lives in an object of its
 * own). Deadlines are absolute milliseconds on the waiter's own clock; an entry past its deadline is
 * a wait that has already finished, so it is dropped on every write and ignored on every read. That
 * is the whole of the cleanup: nothing expires in the background, and no path stores a secret —
 * these are session ids the two objects already trade in every wake.
 */

/** The key `Agent` stores the waiters under, in the object that hosts the waited-on session. */
export const WAITERS_KEY = "waiters";

/**
 * How many sessions may wait on one session at once. The same bound a single `wait_for` list names
 * (`session_ids` carries at most 32), so one stop wakes at most that many, and the stored value
 * stays a few hundred bytes. A registration past it is refused, in the waiter's own tool result.
 */
export const WAITERS_MAX = 32;

/**
 * The stored value: waiter id → the instant its wait ends. The schema is the boundary — a value a
 * later build wrote, a string, an array or nothing at all is no waiters rather than a parse to
 * crash on — and `Agent` decodes it where it reads the key.
 */
const StoredWaiters = Schema.Record(Schema.String, Schema.Number);

export type Waiters = typeof StoredWaiters.Type;

/** The value read back from `WAITERS_KEY`, or no waiters at all: this build reads nothing else. */
export async function readWaiters(storage: Pick<DurableObjectStorage, "get">): Promise<Waiters> {
  const stored = await storage.get<unknown>(WAITERS_KEY);

  return Option.getOrUndefined(Schema.decodeUnknownOption(StoredWaiters)(stored)) ?? {};
}

/**
 * The entries whose wait is still running: `deadline > now`, so an entry is live only while its
 * wait is. Everything else — a finished wait, a value a later build wrote into an entry — is not a
 * waiter any more, and a write drops it.
 */
export function liveWaiters(waiters: Waiters, now: number): Waiters {
  const live: Record<string, number> = {};

  for (const [waiter, deadline] of Object.entries(waiters))
    if (Number.isFinite(deadline) && deadline > now) live[waiter] = deadline;

  return live;
}

/**
 * `waiter` added to `waiters`, with every expired entry dropped on the way, or the refusal that
 * names the bound. `deadlineAt` is the waiter's own deadline: the entry outlives nothing but the
 * wait it belongs to, so a wait that ends without a stop being pushed — a timeout, a replaced wait
 * — leaves at most one entry that the next write drops.
 */
export function addWaiter(
  waiters: Waiters,
  waiter: string,
  deadlineAt: number,
  now: number,
): { ok: true; waiters: Waiters } | { ok: false; error: string } {
  const live = liveWaiters(waiters, now);

  if (!(Number.isFinite(deadlineAt) && deadlineAt > now))
    return { ok: false, error: "A wait needs a deadline in the future." };

  // A second registration of the same wait moves its deadline and is never refused for the bound:
  // re-registering is what a re-armed wait does, and it adds no waiter.
  if (!(waiter in live) && Object.keys(live).length >= WAITERS_MAX)
    return {
      ok: false,
      error: `Too many sessions are waiting on this one right now (${WAITERS_MAX}); try again once some of their turns have ended.`,
    };

  return { ok: true, waiters: { ...live, [waiter]: deadlineAt } };
}

/**
 * `waiters` without the ones a stop push carried and `owner` confirmed it handed over: exactly
 * those, never one registered since (a newer wait is a later turn's). Expired entries go too, so a
 * confirmed hand-off is one write that leaves the value as clean as a fresh registration does.
 */
export function withoutWaiters(waiters: Waiters, handed: readonly string[], now: number): Waiters {
  const live = { ...liveWaiters(waiters, now) };

  for (const waiter of handed) delete live[waiter];

  return live;
}

/**
 * The live waiters a stop push carries to `owner`: at most WAITERS_MAX ids, in a stable order, so a
 * resend of the same push names the same set.
 */
export function waiterIds(waiters: Waiters, now: number): string[] {
  return Object.keys(liveWaiters(waiters, now)).sort();
}

/**
 * Whether `value` could be a waiter id: a conversation id inside the object that hosts the wait
 * (`owner` names a waiter it hosts that way) or a public session id (a session in an object of its
 * own names itself). Anything else is a registration `owner` should never make, so it is refused
 * before the write: a waiter the wake could never reach is not worth storing.
 */
export function isWaiterId(value: string): boolean {
  return value.length > 0 && (isLocalConversationId(value) || parsePublicId(value) !== undefined);
}
