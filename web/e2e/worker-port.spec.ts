import { expect, it } from "vite-plus/test";
import { startTestWorker } from "./browser/setup";

it("can start another Worker without binding the running preview's port", async () => {
  const first = process.env.E2E_BASE_URL!;
  const second = await startTestWorker();

  try {
    expect(new URL(second.url).origin).not.toBe(new URL(first).origin);
    const response = await fetch(new URL("/api/health", second.url));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
  } finally {
    await second.stop();
  }
});
