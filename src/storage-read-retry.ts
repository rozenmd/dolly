import { isNumber } from "effect/Predicate";

type StorageRead = "r2" | "credential";

const BUDGET_MS = 2_000;
const ATTEMPTS = 3;
const BACKOFF_MS = 100;
const CREDENTIAL_TIMEOUT = "Durable Object storage operation exceeded timeout";

class StorageReadDeadline extends Error {}

export function isTransientStorageReadError(error: Error, storage: StorageRead): boolean {
  if (error.name === "AbortError") return false;

  if (error instanceof StorageReadDeadline) return true;

  if (storage === "credential") return error.message.includes(CREDENTIAL_TIMEOUT);

  const code = "code" in error ? error.code : undefined;
  const status = "status" in error ? error.status : undefined;

  const message = error.message.replace(
    /^(?:(?:r2 )?(?:get|read|text)(?: failed)?:\s*|r2\s+)/i,
    "",
  );

  return (
    error.name === "TimeoutError" ||
    code === 10058 ||
    code === "ETIMEDOUT" ||
    code === "ECONNRESET" ||
    (isNumber(status) && [429, 500, 502, 503, 504].includes(status)) ||
    /^(?:429\b|50[0234]\b|timeout\b|timed out\b|(?:operation |request )(?:timed out|exceeded timeout)\b|(?:temporarily )?unavailable\b|service unavailable\b|(?:we encountered an |an )?internal (?:server )?error\b|reduce your rate of simultaneous reads\b|transient (?:storage )?(?:error|failure)\b)/i.test(
      message,
    )
  );
}

export async function withStorageReadBudget<A>(
  storage: StorageRead,
  run: (signal: AbortSignal) => Promise<A>,
  signal?: AbortSignal,
): Promise<A> {
  const budget = new AbortController();

  const timer = setTimeout(
    () =>
      budget.abort(
        new StorageReadDeadline(
          storage === "credential" ? CREDENTIAL_TIMEOUT : "R2 read timed out",
        ),
      ),
    BUDGET_MS,
  );

  try {
    return await run(signal ? AbortSignal.any([signal, budget.signal]) : budget.signal);
  } finally {
    clearTimeout(timer);
    budget.abort();
  }
}

async function abortable<A>(signal: AbortSignal, run: () => Promise<A>): Promise<A> {
  signal.throwIfAborted();
  const { promise, reject } = Promise.withResolvers<never>();
  const abort = () => reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });

  try {
    return await Promise.race([run(), promise]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

export async function retryStorageRead<A>(
  storage: StorageRead,
  read: () => Promise<A>,
  signal: AbortSignal,
): Promise<A> {
  let lastError: unknown;

  try {
    for (let attempt = 1; ; attempt++) {
      try {
        return await abortable(signal, read);
      } catch (error) {
        signal.throwIfAborted();

        const retryable =
          storage === "r2"
            ? !(error instanceof Error && error.name === "AbortError")
            : error instanceof Error && isTransientStorageReadError(error, storage);

        if (attempt >= ATTEMPTS || !retryable) throw error;

        lastError = error;
      }

      const delay = BACKOFF_MS * 2 ** (attempt - 1) * (0.5 + Math.random());
      let timer: ReturnType<typeof setTimeout> | undefined;

      try {
        await abortable(
          signal,
          () =>
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, delay);
            }),
        );
      } finally {
        clearTimeout(timer);
      }
    }
  } catch (error) {
    throw error instanceof StorageReadDeadline ? (lastError ?? error) : error;
  }
}
