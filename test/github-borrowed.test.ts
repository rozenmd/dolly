import { expect, it } from "vite-plus/test";
import { BORROWED_GITHUB_TTL_MS, BorrowedGitHubState } from "../src/github-borrowed";

/** A loader that answers a numbered snapshot and counts its calls. */
function loader() {
  let calls = 0;

  return {
    state: async () => {
      calls += 1;

      return { "github:accounts": [`load-${calls}`] };
    },
    calls: () => calls,
  };
}

it("refetches a borrowed snapshot after its lifetime, and on refresh before it", async () => {
  let now = 1_000;
  const loads = loader();
  const borrowed = new BorrowedGitHubState(loads.state, () => now);

  expect(await borrowed.read()).toEqual({ "github:accounts": ["load-1"] });

  now += BORROWED_GITHUB_TTL_MS - 1;
  expect(await borrowed.read()).toEqual({ "github:accounts": ["load-1"] });
  expect(loads.calls()).toBe(1);

  now += 1;
  expect(await borrowed.read()).toEqual({ "github:accounts": ["load-2"] });
  expect(loads.calls()).toBe(2);

  // A policy read can ask for a fresh answer inside the window.
  const refreshed = await borrowed.refresh();

  expect(refreshed).toEqual({ "github:accounts": ["load-3"] });
  expect(loads.calls()).toBe(3);
});

it("shares one request between concurrent reads", async () => {
  let release!: () => void;

  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });

  let calls = 0;

  const borrowed = new BorrowedGitHubState(
    async () => {
      calls += 1;
      await blocked;

      return { "github:accounts": ["example"] };
    },
    () => 0,
  );

  const first = borrowed.read();
  const second = borrowed.read();

  release();

  expect(await first).toBe(await second);
  expect(calls).toBe(1);
});

it("does not cache a failed load or serve a stale copy after it", async () => {
  let now = 0;
  let calls = 0;
  let fail = false;

  const borrowed = new BorrowedGitHubState(
    async () => {
      calls += 1;

      if (fail) throw new Error("owner unavailable");

      return { "github:accounts": ["example"] };
    },
    () => now,
  );

  expect(await borrowed.read()).toEqual({ "github:accounts": ["example"] });

  // Past the lifetime, a failing `owner` fails the read instead of serving the old copy, and the
  // failure is not cached: the next read asks again.
  now += BORROWED_GITHUB_TTL_MS;
  fail = true;

  await expect(borrowed.read()).rejects.toThrow("owner unavailable");
  expect(calls).toBe(2);

  fail = false;

  expect(await borrowed.read()).toEqual({ "github:accounts": ["example"] });
  expect(calls).toBe(3);
});
