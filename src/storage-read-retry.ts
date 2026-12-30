import { isNumber } from "effect/Predicate";

const BUDGET_MS = 2_000;
const ATTEMPTS = 3;
const BACKOFF_MS = 400;

export type StorageReadBudget = { deadline: number; signal: AbortSignal };

export function isTransientStorageReadError(error: Error): boolean {
  if (error.name === "AbortError") return false;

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
  run: (budget: StorageReadBudget) => Promise<A>,
  signal?: AbortSignal,
): Promise<A> {
  const remaining = new AbortController();
  const deadline = performance.now() + BUDGET_MS;

  try {
    return await run({
      deadline,
      signal: signal ? AbortSignal.any([signal, remaining.signal]) : remaining.signal,
    });
  } finally {
    remaining.abort();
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

type StorageReadFailures = unknown[];

export async function retryStorageRead<A>(
  read: () => Promise<A>,
  { signal, deadline }: StorageReadBudget,
  failures?: StorageReadFailures,
): Promise<A> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await abortable(signal, read);
    } catch (error) {
      signal.throwIfAborted();

      try {
        failures?.push(error);
      } catch {}

      if (attempt >= ATTEMPTS || (error instanceof Error && error.name === "AbortError"))
        throw error;

      const remaining = deadline - performance.now();

      if (remaining <= 0) throw error;

      const backoff = BACKOFF_MS * 2 ** (attempt - 1) * (0.75 + 0.5 * Math.random());
      const delay = Math.min(backoff, remaining / 2);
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

      if (performance.now() >= deadline) throw error;
    }
  }
}
