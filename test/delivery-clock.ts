import { vi } from "vite-plus/test";

export const STORAGE_RESET =
  "Durable Object storage operation exceeded timeout which caused object to be reset";

export async function withDeliveryClock<T>(run: () => Promise<T>) {
  const realSetTimeout = globalThis.setTimeout;
  const watchdog = Promise.withResolvers<never>();

  const timer = realSetTimeout(() => {
    watchdog.reject(new Error("delivery did not settle within the test deadline"));
  }, 4_000);

  const clock = vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementation((callback, delay, ...args) =>
      realSetTimeout(
        callback,
        delay !== undefined && delay <= 5_000 ? Math.ceil(delay / 4) : delay,
        ...args,
      ),
    );

  try {
    return await Promise.race([run(), watchdog.promise]);
  } finally {
    clearTimeout(timer);
    clock.mockRestore();
  }
}
