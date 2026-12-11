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
 * The value is `{ <waiter>: { deadline, token } }`, where a waiter is the id that object knows the
 * waiting session by — its conversation id (`owner` hosts it) or its public id (it lives in an
 * object of its own) — and `token` is the registration the entry belongs to: the wait that wrote it
 * has a token of its own, the stop push carries it back, and a wake that names another token
 * belongs to a wait that has since been replaced, so it is not delivered and its entry is not
 * cleared.
 *
 * Deadlines are absolute milliseconds on the waiter's own clock; an entry past its deadline is a
 * wait that has already finished, so it is dropped on every write and ignored on every read. That
 * is the whole of the cleanup: nothing expires in the background, and no path stores a secret —
 * these are session ids the two objects already trade in every wake.
 */

/** The key `Agent` stores the waiters under, in the object that hosts the waited-on session. */
export const WAITERS_KEY = "waiters";

/**
 * How many sessions may wait on one session at once. The same bound a single `wait_for` list names
 * (`session_ids` carries at most 32), so one stop wakes at most that many, and the stored value
 * stays a few hundred bytes.
 *
 * A registration past it is not a failed `wait_for`: `owner` answers that it did not register, and
 * the waiter is installed anyway and re-checks the target on its own alarm (ci-wait.ts). Nothing
 * evicts another session's entry, so a full list only means those waiters are woken by their naps
 * rather than by this stop.
 */
export const WAITERS_MAX = 32;

/** One registration: when the wait ends, and which registration of it the entry belongs to. */
const Waiter = Schema.Struct({ deadline: Schema.Number, token: Schema.String });

/**
 * The stored value. The schema is the boundary — a value a later build wrote, a string, an array
 * or nothing at all is no waiters rather than a parse to crash on — and `Agent` decodes it where it
 * reads the key.
 */
const StoredWaiters = Schema.Record(Schema.String, Waiter);

export type Waiters = typeof StoredWaiters.Type;

/** One waiter as a stop push carries it: who to wake, and which registration owes it. */
export type WaiterWake = { id: string; token: string };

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
  const live: Record<string, { deadline: number; token: string }> = {};

  for (const [waiter, entry] of Object.entries(waiters))
    if (Number.isFinite(entry.deadline) && entry.deadline > now) live[waiter] = entry;

  return live;
}

/**
 * `waiter` added to `waiters`, with every expired entry dropped on the way. `deadlineAt` is the
 * waiter's own deadline: the entry outlives nothing but the wait it belongs to, so a wait that ends
 * without a stop being pushed — a timeout, a replaced wait — leaves at most one entry that the next
 * write drops. A registration when WAITERS_MAX waiters are live writes nothing and answers
 * `refused`, which is a wait that naps instead of one that fails.
 */
export function addWaiter(
  waiters: Waiters,
  waiter: string,
  registration: { deadlineAt: number; token: string },
  now: number,
): { ok: true; waiters: Waiters } | { ok: false; reason: string } {
  const live = liveWaiters(waiters, now);

  if (!(Number.isFinite(registration.deadlineAt) && registration.deadlineAt > now))
    return { ok: false, reason: "This wait has already run out." };

  // A second registration of the same wait replaces its entry and is never refused for the bound:
  // re-registering is what a re-armed wait does, and it adds no waiter.
  if (!(waiter in live) && Object.keys(live).length >= WAITERS_MAX)
    return {
      ok: false,
      reason: `Too many sessions are waiting on this one right now (${WAITERS_MAX}); try again once some of their turns have ended.`,
    };

  return {
    ok: true,
    waiters: {
      ...live,
      [waiter]: { deadline: registration.deadlineAt, token: registration.token },
    },
  };
}

/**
 * `waiters` without the registrations a stop push carried and `owner` confirmed it handed over:
 * exactly those, never one registered since — the token says which registration is being cleared,
 * so a wait re-armed between the push and the hand-off keeps its own entry. Expired entries go too,
 * so a confirmed hand-off is one write that leaves the value as clean as a fresh registration does.
 */
export function withoutWaiters(
  waiters: Waiters,
  handed: readonly WaiterWake[],
  now: number,
): Waiters {
  const live = { ...liveWaiters(waiters, now) };

  for (const { id, token } of handed) if (live[id]?.token === token) delete live[id];

  return live;
}

/**
 * The live waiters a stop push carries to `owner`, in a stable order so a resend of the same push
 * names the same set: at most WAITERS_MAX of them, each with the registration it belongs to.
 */
export function wakeEntries(waiters: Waiters, now: number): WaiterWake[] {
  return Object.entries(liveWaiters(waiters, now))
    .map(([id, entry]) => ({ id, token: entry.token }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

/** Whether any live waiter is left, for the object's in-memory `hasWaiters` flag. */
export function hasWaiters(waiters: Waiters, now: number): boolean {
  return wakeEntries(waiters, now).length > 0;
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
