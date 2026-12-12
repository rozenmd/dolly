import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { isLocalConversationId, parsePublicId } from "./session-id";

export const WAITERS_KEY = "waiters";

export const WAITERS_MAX = 32;

const Waiter = Schema.Struct({ deadline: Schema.Number, token: Schema.String });

const StoredWaiters = Schema.Record(Schema.String, Waiter);

export type Waiters = typeof StoredWaiters.Type;

export type WaiterWake = { id: string; token: string };

export async function readWaiters(storage: Pick<DurableObjectStorage, "get">): Promise<Waiters> {
  const stored = await storage.get<unknown>(WAITERS_KEY);

  return Option.getOrUndefined(Schema.decodeUnknownOption(StoredWaiters)(stored)) ?? {};
}

export function liveWaiters(waiters: Waiters, now: number): Waiters {
  const live: Record<string, { deadline: number; token: string }> = {};

  for (const [waiter, entry] of Object.entries(waiters))
    if (Number.isFinite(entry.deadline) && entry.deadline > now) live[waiter] = entry;

  return live;
}

export function addWaiter(
  waiters: Waiters,
  waiter: string,
  registration: { deadlineAt: number; token: string },
  now: number,
): { ok: true; waiters: Waiters } | { ok: false; reason: string } {
  const live = liveWaiters(waiters, now);

  if (!(Number.isFinite(registration.deadlineAt) && registration.deadlineAt > now))
    return { ok: false, reason: "This wait has already run out." };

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

export function withoutWaiters(
  waiters: Waiters,
  handed: readonly WaiterWake[],
  now: number,
): Waiters {
  const live = { ...liveWaiters(waiters, now) };

  for (const { id, token } of handed) if (live[id]?.token === token) delete live[id];

  return live;
}

export function wakeEntries(waiters: Waiters, now: number): WaiterWake[] {
  return Object.entries(liveWaiters(waiters, now))
    .map(([id, entry]) => ({ id, token: entry.token }))
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
}

export function hasWaiters(waiters: Waiters, now: number): boolean {
  return wakeEntries(waiters, now).length > 0;
}

export function isWaiterId(value: string): boolean {
  return value.length > 0 && (isLocalConversationId(value) || parsePublicId(value) !== undefined);
}
