import * as Predicate from "effect/Predicate";
import { attempt } from "./operations";

export const DELIVERY_UNCONFIRMED = "Delivery is UNKNOWN";

const ATTEMPTS = 3;
const BUDGET_MS = 3_000;
const BACKOFF_MS = 50;

export function durableObjectStorageReset(error: Error | string | undefined): Error | undefined {
  const reset =
    /^(?:remote exception: )*Durable Object storage operation exceeded timeout which caused object to be reset\.?$/i;

  let cause: unknown = error;

  for (let depth = 0; depth < 8; depth++) {
    if (Predicate.isString(cause)) return reset.test(cause) ? new Error(cause) : undefined;

    if (!(cause instanceof Error)) return undefined;

    if (reset.test(cause.message)) return cause;

    cause = cause.cause;
  }

  return undefined;
}

export function rethrowDeliveryError(error: Error): never {
  throw durableObjectStorageReset(error) ?? error;
}

export const deliveryAttempt = <T>(operation: string, call: () => Promise<T>) =>
  attempt(operation, () => Promise.resolve().then(call).catch(rethrowDeliveryError));

export async function retryDeliveryRpc<T extends { ok: boolean }>(
  call: () => Promise<T>,
  signal?: AbortSignal,
) {
  const unconfirmed = { ok: false as const, error: DELIVERY_UNCONFIRMED };
  const deadline = Date.now() + BUDGET_MS;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let backoff: ReturnType<typeof setTimeout> | undefined;
  let abort: (() => void) | undefined;

  signal?.throwIfAborted();

  const stopped = new Promise<typeof unconfirmed>((resolve, reject) => {
    timeout = setTimeout(() => resolve(unconfirmed), BUDGET_MS);
    abort = () => reject(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
  });

  try {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      signal?.throwIfAborted();

      if (Date.now() >= deadline) return unconfirmed;

      try {
        const result = await Promise.race([
          Promise.resolve().then<T | typeof unconfirmed>(() => {
            signal?.throwIfAborted();

            return Date.now() >= deadline ? unconfirmed : call();
          }),
          stopped,
        ]);

        return attempt > 0 && !result.ok ? unconfirmed : result;
      } catch (error) {
        signal?.throwIfAborted();

        const cause = error instanceof Error || Predicate.isString(error) ? error : undefined;

        if (!durableObjectStorageReset(cause)) {
          if (attempt > 0) return unconfirmed;

          throw error;
        }

        if (attempt + 1 === ATTEMPTS) return unconfirmed;

        const delay = BACKOFF_MS * 2 ** attempt * (0.5 + Math.random());

        if (Date.now() + delay >= deadline) return unconfirmed;

        await Promise.race([
          new Promise<void>((resolve) => {
            backoff = setTimeout(resolve, delay);
          }),
          stopped,
        ]);
      }
    }

    return unconfirmed;
  } finally {
    clearTimeout(timeout);
    clearTimeout(backoff);

    if (abort) signal?.removeEventListener("abort", abort);
  }
}
