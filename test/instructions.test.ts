import { env } from "cloudflare:workers";
import { SELF, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vite-plus/test";
import { CHIEF_KEY } from "../src/chief";
import { DIRTY_LIMIT } from "../src/session-list-store";
import {
  GLOBAL_SCOPE_KEY,
  INSTRUCTION_CACHE_TTL_MS,
  headMapKey,
  readHeads,
  scopeKeyForLocal,
  writeFile,
  type InstructionFile,
  type Revision,
} from "../src/instructions";
import { retryStorageRead } from "../src/storage-read-retry";
import { headers, signIn } from "./session";

const global = GLOBAL_SCOPE_KEY;

const agents = "/global/AGENTS";

const globalHead = "v1/global/AGENTS/head";

const actor = { kind: "owner" } as const;

const owner = () => env.AGENT.getByName("owner");

type Payload = {
  base: string | null;
  reason: string;
  text?: string;
  revision?: string;
  actor?: typeof actor;
};

function api(path = "", method = "GET", payload?: Payload, extra?: HeadersInit) {
  const requestHeaders = new Headers(headers);

  for (const [key, value] of new Headers(extra)) requestHeaders.set(key, value);

  if (payload !== undefined) requestHeaders.set("content-type", "application/json");

  return SELF.fetch(`https://worker/api/instructions${path}`, {
    method,
    headers: requestHeaders,
    body: payload === undefined ? undefined : JSON.stringify(payload),
  });
}

const save = (base: string | null, text: string, path = agents) =>
  api(path, "PUT", { base, text, reason: "Edit" });

async function saved(base: string | null, text: string, path = agents) {
  const response = await save(base, text, path);
  expect(response.status).toBe(200);

  return (await response.json<{ head: Revision }>()).head;
}

it("requires owner sign-in and same origin even on reads", async () => {
  const unsigned = await api();
  expect(unsigned.status).toBe(403);
  expect(unsigned.headers.get("cache-control")).toBe("no-store");

  await signIn();

  expect((await api(agents, "GET", undefined, { "Sec-Fetch-Site": "cross-site" })).status).toBe(
    403,
  );
  expect(
    (
      await api(
        agents,
        "PUT",
        { base: null, reason: "Edit", text: "No" },
        { Origin: "https://elsewhere" },
      )
    ).status,
  ).toBe(403);
  expect(await env.INSTRUCTIONS.head(globalHead)).toBeNull();
});

it("serves only global AGENTS and does not create the chief while opening the editor", async () => {
  await signIn();

  expect(await (await api()).json()).toEqual({
    scopes: [
      {
        scope: "global",
        kind: "global",
        title: "Global",
        archived: false,
        files: { AGENTS: { revisionId: null } },
      },
    ],
  });
  expect((await api("/chief/AGENTS")).status).toBe(404);
  expect(await (await api(agents)).json()).toEqual({ head: null });
  expect(
    await runInDurableObject(owner(), (_, state) => state.storage.get(CHIEF_KEY)),
  ).toBeUndefined();

  for (const file of ["CREW", "NOTES", "agents"]) {
    expect((await api(`/global/${file}`)).status).toBe(404);
    expect((await save(null, "No", `/global/${file}`)).status).toBe(404);
  }
});

it("cannot create a chief through the directory's production alarm path", async () => {
  await signIn();

  const restore = await runInDurableObject(owner(), async (agent, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access: "fixture-access",
      refresh: "fixture-refresh",
      expires: Date.now() + 86_400_000,
    });

    const setting = agent["env"].DOLLY_TEST;
    agent["env"].DOLLY_TEST = "0";

    const maintenance = agent["sessionListMaintenance"];

    agent["sessionListMaintenance"] = async () => {
      agent["sessionListMaintenance"] = maintenance;
      agent["sessionList"].markDirty(
        Array.from({ length: DIRTY_LIMIT + 1 }, (_, index) => String(index + 1)),
      );
    };

    return { setting, maintenance };
  });

  try {
    expect((await api()).status).toBe(200);

    await runInDurableObject(owner(), async (agent, state) => {
      await agent.alarm();
      expect(await state.storage.get(CHIEF_KEY)).toBeUndefined();
    });
  } finally {
    await runInDurableObject(owner(), (agent) => {
      agent["env"].DOLLY_TEST = restore.setting;
      agent["sessionListMaintenance"] = restore.maintenance;
    });
  }
});

it("rejects malformed bases and reports valid stale bases as conflicts", async () => {
  await signIn();

  const head = await saved(null, "Initial");

  const restore = (base: string) =>
    api(`${agents}/restore`, "POST", { base, reason: "Restore", revision: head.revisionId });

  expect((await save("not-a-revision", "No")).status).toBe(400);
  expect((await restore("not-a-revision")).status).toBe(400);
  expect((await save(crypto.randomUUID(), "No")).status).toBe(409);
  expect((await restore(crypto.randomUUID())).status).toBe(409);
});

it("compares bases, stores Markdown verbatim, enforces strict bodies and restores as an append", async () => {
  await signIn();

  expect((await api(agents, "PUT", { base: null, reason: "Edit", text: "No", actor })).status).toBe(
    400,
  );
  expect((await api(agents, "PUT", { base: null, reason: "", text: "No" })).status).toBe(400);
  expect(
    (await api(agents, "PUT", { base: null, reason: "r".repeat(241), text: "No" })).status,
  ).toBe(400);
  expect((await save(null, "🙂".repeat(2_049))).status).toBe(413);

  const text = "  # Initial\r\n\r\n🙂  \n";
  const first = await saved(null, text);
  expect(first).toMatchObject({
    schemaVersion: 1,
    actor,
    reason: "Edit",
    text,
    parentRevision: null,
    timestamp: expect.any(Number),
  });
  expect(await (await api(agents)).json()).toEqual({ head: first });

  const staleCreate = await save(null, "stale");
  expect(staleCreate.status).toBe(409);
  expect(await staleCreate.json()).toEqual({ head: first });

  const second = await saved(first.revisionId, "");
  expect(second).toMatchObject({ parentRevision: first.revisionId, text: "" });

  const staleUpdate = await save(first.revisionId, "stale");
  expect(staleUpdate.status).toBe(409);
  expect(await staleUpdate.json()).toEqual({ head: second });
  expect(await (await api(`${agents}/revisions/${first.revisionId}`)).json()).toEqual(first);
  expect(await (await api(`${agents}/revisions/${second.revisionId}`)).json()).toEqual(second);

  const restore = (base: string, revision: string) =>
    api(`${agents}/restore`, "POST", { base, reason: "Restore", revision });

  expect((await restore(second.revisionId, crypto.randomUUID())).status).toBe(404);
  expect((await restore(first.revisionId, first.revisionId)).status).toBe(409);

  const response = await restore(second.revisionId, first.revisionId);
  expect(response.status).toBe(200);

  const { head } = await response.json<{ head: Revision }>();
  expect(head).toMatchObject({
    text,
    parentRevision: second.revisionId,
    restoredFrom: first.revisionId,
    reason: "Restore",
  });
  expect(head.revisionId).not.toBe(first.revisionId);
  expect(await (await api(`${agents}/revisions/${first.revisionId}`)).json()).toEqual(first);
});

it("walks a captured revision chain across pages even as a new head arrives", async () => {
  await signIn();

  const chain: Revision[] = [];

  for (let index = 0; index < 23; index++)
    chain.push(await saved(chain.at(-1)?.revisionId ?? null, `# Edit ${index}`));

  const path = `${agents}/revisions`;
  const page = await (await api(path)).json<{ revisions: Revision[]; next: string | null }>();
  expect(page.next).not.toBeNull();
  expect(page.revisions[0]?.revisionId).toBe(chain.at(-1)?.revisionId);
  expect(page.revisions.every((revision) => !Object.hasOwn(revision, "text"))).toBe(true);

  await saved(chain.at(-1)?.revisionId ?? null, "After page one");

  const tail = await (
    await api(`${path}?cursor=${page.next}`)
  ).json<{ revisions: Revision[]; next: string | null }>();

  expect(tail.next).toBeNull();
  expect([...page.revisions, ...tail.revisions].map((revision) => revision.revisionId)).toEqual(
    chain.map((revision) => revision.revisionId).reverse(),
  );
  expect((await api(`${path}?cursor=${crypto.randomUUID()}`)).status).toBe(404);
  expect((await api(`${path}?cursor=invalid`)).status).toBe(400);
});

it("preserves the old revision when a conditional update loses a race", async () => {
  await signIn();

  const first = await saved(null, "initial");

  const winner = {
    ...first,
    parentRevision: first.revisionId,
    revisionId: crypto.randomUUID(),
    text: "winner",
  };

  const bucket = env.INSTRUCTIONS;
  const binding = { get: bucket.get.bind(bucket), put: bucket.put.bind(bucket) };
  const archiveKey = `v1/global/AGENTS/rev/${first.revisionId}`;

  vi.spyOn(binding, "put").mockImplementationOnce(async (key, value, options) => {
    expect(key).toBe(archiveKey);

    const archived = await bucket.put(key, value, options);
    await bucket.put(globalHead, JSON.stringify(winner));

    return archived;
  });

  const loser = await writeFile({ INSTRUCTIONS: binding }, global, "AGENTS", {
    base: first.revisionId,
    actor,
    reason: "Race",
    text: "loser",
  });

  expect(loser).toEqual({ kind: "conflict", head: winner });
  expect(await (await bucket.get(archiveKey))?.json()).toEqual(first);
  expect(await (await api(`${agents}/revisions/${first.revisionId}`)).json()).toEqual(first);
  expect((await bucket.list()).objects.map((object) => object.key)).toEqual([
    globalHead,
    archiveKey,
  ]);
});

it("loads concurrent misses independently, caches absence until the hard TTL, and never serves expired bytes on R2 failure", async () => {
  const bucket = env.INSTRUCTIONS;
  const binding = { get: bucket.get.bind(bucket), put: bucket.put.bind(bucket) };
  const reads = vi.spyOn(binding, "get");
  const clock = vi.spyOn(Date, "now");
  const now = Date.now();
  const scopeFile = headMapKey(global, "AGENTS");
  const read = () => readHeads({ INSTRUCTIONS: binding }, [global]);
  const absent = new Map([[scopeFile, null]]);

  try {
    clock.mockReturnValue(now);
    expect(await Promise.all([read(), read()])).toEqual([absent, absent]);
    expect(reads).toHaveBeenCalledTimes(2);

    const first = await writeFile(env, global, "AGENTS", {
      base: null,
      reason: "Edit",
      text: "cached",
      actor,
    });

    if (first.kind !== "ok") throw new Error("Expected a committed head");

    clock.mockReturnValue(now + INSTRUCTION_CACHE_TTL_MS - 1);
    expect(await read()).toEqual(absent);
    expect(reads).toHaveBeenCalledTimes(2);

    clock.mockReturnValue(now + INSTRUCTION_CACHE_TTL_MS);

    const present = new Map([[scopeFile, first.head]]);
    expect(await read()).toEqual(present);
    expect(reads).toHaveBeenCalledTimes(3);

    clock.mockReturnValue(now + INSTRUCTION_CACHE_TTL_MS * 2);
    expect(await read()).toEqual(present);
    expect(reads).toHaveBeenLastCalledWith(globalHead, {
      onlyIf: { etagDoesNotMatch: expect.any(String) },
    });

    clock.mockReturnValue(now + INSTRUCTION_CACHE_TTL_MS * 3);
    reads.mockClear();
    await reads.withImplementation(
      async () => {
        throw new Error("R2 unavailable");
      },
      async () => {
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const random = vi.spyOn(Math, "random").mockReturnValue(0.5);

        try {
          const result = read();
          await vi.advanceTimersByTimeAsync(1_200);
          expect(await result).toEqual({
            kind: "unavailable",
            reason: "storage_transient_exhausted",
            storageRead: {
              attempts: Array.from({ length: 3 }, () => ({
                name: "Error",
                message: "R2 unavailable",
              })),
              attemptCount: 3,
              elapsedMs: expect.any(Number),
            },
          });
          expect(reads).toHaveBeenCalledTimes(3);
        } finally {
          random.mockRestore();
          vi.useRealTimers();
        }
      },
    );
    expect(await read()).toEqual(present);
  } finally {
    clock.mockRestore();
  }
});

async function withReadClock(run: () => Promise<void>, randomValues: readonly number[] = []) {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const start = Date.now();
  const clock = vi.spyOn(performance, "now").mockImplementation(() => Date.now() - start);
  const random = vi.spyOn(Math, "random").mockReturnValue(0.5);

  for (const value of randomValues) random.mockReturnValueOnce(value);

  try {
    await run();
  } finally {
    random.mockRestore();
    clock.mockRestore();
    vi.useRealTimers();
  }
}

const unavailableRead = (message = "Service unavailable") =>
  Object.assign(new Error(message), { status: 503 });

const transientAttempt = { name: "Error", message: "Service unavailable", status: 503 };

it.each([
  { name: "low jitter", random: [0, 0], second: 300, third: 900 },
  { name: "high jitter capped by the budget", random: [1, 1], second: 500, third: 1_250 },
])("spaces both retries with $name", async ({ random, second, third }) => {
  const bucket = env.INSTRUCTIONS;
  const binding = { get: bucket.get.bind(bucket), put: bucket.put.bind(bucket) };
  const starts: number[] = [];
  vi.spyOn(binding, "get").mockImplementation(async () => {
    starts.push(performance.now());
    throw unavailableRead();
  });

  await withReadClock(async () => {
    const result = readHeads({ INSTRUCTIONS: binding }, [global]);
    await vi.advanceTimersByTimeAsync(third);
    expect(starts).toEqual([0, second, third]);
    expect(await result).toEqual({
      kind: "unavailable",
      reason: "storage_transient_exhausted",
      storageRead: {
        attempts: [transientAttempt, transientAttempt, transientAttempt],
        attemptCount: 3,
        elapsedMs: third,
      },
    });
  }, random);
});

it("uses the full upper-end waits when half the remaining budget is large enough", async () => {
  const starts: number[] = [];

  await withReadClock(async () => {
    const result = retryStorageRead(
      async () => {
        if (starts.push(performance.now()) < 3) throw unavailableRead();

        return "fixture head";
      },
      { signal: new AbortController().signal, deadline: 3_000 },
    );

    await vi.advanceTimersByTimeAsync(1_500);
    expect(starts).toEqual([0, 500, 1_500]);
    expect(await result).toBe("fixture head");
  }, [1, 1]);
});

it("shortens both waits after a slow failed read without giving up either retry", async () => {
  const bucket = env.INSTRUCTIONS;
  const binding = { get: bucket.get.bind(bucket), put: bucket.put.bind(bucket) };
  const starts: number[] = [];
  vi.spyOn(binding, "get").mockImplementation(async () => {
    const attempt = starts.push(performance.now());

    if (attempt === 1) await new Promise((resolve) => setTimeout(resolve, 1_800));

    if (attempt < 3) throw unavailableRead();

    return null;
  });

  await withReadClock(async () => {
    const result = readHeads({ INSTRUCTIONS: binding }, [global]);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(starts).toEqual([0, 1_900, 1_950]);
    expect(await result).toEqual(new Map([[headMapKey(global, "AGENTS"), null]]));
  });
});

it.each([2_000, 2_100])(
  "does not wait or retry when the failed read takes %s ms",
  async (elapsedMs) => {
    const bucket = env.INSTRUCTIONS;
    const binding = { get: bucket.get.bind(bucket), put: bucket.put.bind(bucket) };

    const reads = vi.spyOn(binding, "get").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, elapsedMs));
      throw unavailableRead("Last read error");
    });

    await withReadClock(async () => {
      const settled = vi.fn();
      const result = readHeads({ INSTRUCTIONS: binding }, [global]).then(settled);
      await vi.advanceTimersByTimeAsync(elapsedMs);
      expect(reads).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
      expect(settled).toHaveBeenCalledExactlyOnceWith({
        kind: "unavailable",
        reason: "storage_transient_exhausted",
        storageRead: {
          attempts: [{ ...transientAttempt, message: "Last read error" }],
          attemptCount: 1,
          elapsedMs,
        },
      });
      await result;
    });
  },
);

function expectRecovery(
  warnCalls: unknown[][],
  attempts: unknown[],
  attemptCount: number,
  elapsedMs: number,
) {
  expect(warnCalls).toEqual([[expect.any(String)]]);
  const row: unknown = JSON.parse(String(warnCalls[0]?.[0]));
  expect(row).toEqual({
    event: "instruction_read_recovered",
    storageRead: { attempts, attemptCount, elapsedMs },
  });
}

it.each([
  [1, 0],
  [2, 400],
  [3, 1_200],
])("uses a new head on try %s and logs only if it recovered", async (attempt, elapsedMs) => {
  const bucket = env.INSTRUCTIONS;
  const binding = { get: bucket.get.bind(bucket), put: bucket.put.bind(bucket) };

  const saved = await writeFile(env, global, "AGENTS", {
    base: null,
    reason: "Fixture edit",
    text: "Fixture content",
    actor,
  });

  if (saved.kind !== "ok") throw new Error("Expected a committed head");
  const head = await bucket.get(globalHead);
  expect(head).not.toBeNull();
  const reads = vi.spyOn(binding, "get").mockResolvedValue(head);

  const failures = [
    unavailableRead(`Cannot read ${globalHead}; conversationId=42`),
    Object.assign(new Error("Read timed out"), { code: "ETIMEDOUT" }),
  ];

  for (const failure of failures.slice(0, attempt - 1)) reads.mockRejectedValueOnce(failure);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

  try {
    await withReadClock(async () => {
      const result = readHeads({ INSTRUCTIONS: binding }, [global]);
      await vi.advanceTimersByTimeAsync(elapsedMs);
      expect(await result).toEqual(new Map([[headMapKey(global, "AGENTS"), saved.head]]));
      expect(reads).toHaveBeenCalledTimes(attempt);

      if (attempt === 1) {
        expect(warn).not.toHaveBeenCalled();
      } else {
        const attempts = [
          { ...transientAttempt, message: "Cannot read [redacted instruction key]; [redacted id]" },
          { name: "Error", message: "Read timed out", code: "ETIMEDOUT" },
        ].slice(0, attempt - 1);

        expectRecovery(warn.mock.calls, attempts, attempt, elapsedMs);
      }
    });
  } finally {
    warn.mockRestore();
  }
});

it.each(["missing", "not modified"])("logs recovery when the result is %s", async (outcome) => {
  const bucket = env.INSTRUCTIONS;
  const binding = { get: bucket.get.bind(bucket), put: bucket.put.bind(bucket) };

  const options: Parameters<typeof readHeads>[2] = {
    fresh: true,
    files: new Map([[global, new Set<InstructionFile>(["AGENTS"])]]),
  };

  const read = () => readHeads({ INSTRUCTIONS: binding }, [global], options);
  let revision: Revision | null = null;
  let etag: string | undefined;

  if (outcome === "not modified") {
    const saved = await writeFile(env, global, "AGENTS", {
      base: null,
      reason: "Fixture edit",
      text: "Fixture content",
      actor,
    });

    if (saved.kind !== "ok") throw new Error("Expected a committed head");
    revision = saved.head;
    etag = (await bucket.head(globalHead))?.etag;
    expect(etag).toBeDefined();
    expect(await read()).toEqual(new Map([[headMapKey(global, "AGENTS"), revision]]));
  }

  const reads = vi.spyOn(binding, "get").mockRejectedValueOnce(unavailableRead());
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

  try {
    await withReadClock(async () => {
      const result = read();
      await vi.advanceTimersByTimeAsync(400);
      expect(await result).toEqual(new Map([[headMapKey(global, "AGENTS"), revision]]));

      const args =
        etag === undefined ? [globalHead] : [globalHead, { onlyIf: { etagDoesNotMatch: etag } }];

      expect(reads.mock.calls).toEqual([args, args]);
      expectRecovery(warn.mock.calls, [transientAttempt], 2, 400);
    });
  } finally {
    warn.mockRestore();
  }
});

it("does not log recovery when the request is cancelled after the retried get resolves", async () => {
  const bucket = env.INSTRUCTIONS;
  const binding = { get: bucket.get.bind(bucket), put: bucket.put.bind(bucket) };
  const controller = new AbortController();
  const cancelled = new Error("Fixture request was cancelled");

  const reads = vi
    .spyOn(binding, "get")
    .mockRejectedValueOnce(unavailableRead())
    .mockImplementationOnce(async () => {
      queueMicrotask(() => queueMicrotask(() => controller.abort(cancelled)));

      return null;
    });

  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

  try {
    await withReadClock(async () => {
      const result = readHeads({ INSTRUCTIONS: binding }, [global], {
        fresh: true,
        files: new Map([[global, new Set<InstructionFile>(["AGENTS"])]]),
        signal: controller.signal,
      });

      const rejection = expect(result).rejects.toBe(cancelled);
      await vi.advanceTimersByTimeAsync(400);
      await rejection;
      expect(reads).toHaveBeenCalledTimes(2);
      expect(warn).not.toHaveBeenCalled();
    });
  } finally {
    warn.mockRestore();
  }
});

it.each(["throwing logger", "awkward error"])(
  "keeps the successful head despite a %s",
  async (outcome) => {
    const bucket = env.INSTRUCTIONS;
    const binding = { get: bucket.get.bind(bucket), put: bucket.put.bind(bucket) };

    const error =
      outcome === "throwing logger"
        ? unavailableRead()
        : new Proxy(unavailableRead(), {
            getOwnPropertyDescriptor() {
              throw new Error("Fixture descriptor failure");
            },
          });

    const reads = vi.spyOn(binding, "get").mockResolvedValue(null).mockRejectedValueOnce(error);

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {
      if (outcome === "throwing logger") throw new Error("Fixture logging failure");
    });

    try {
      await withReadClock(async () => {
        const result = readHeads({ INSTRUCTIONS: binding }, [global]);
        await vi.advanceTimersByTimeAsync(400);
        expect(await result).toEqual(new Map([[headMapKey(global, "AGENTS"), null]]));
        expect(reads).toHaveBeenCalledTimes(2);
        expectRecovery(
          warn.mock.calls,
          [outcome === "throwing logger" ? transientAttempt : { name: "Other" }],
          2,
          400,
        );
      });
    } finally {
      warn.mockRestore();
    }
  },
);

it("shares one retry budget across heads without skipping a later head's first read", async () => {
  const bucket = env.INSTRUCTIONS;
  const binding = { get: bucket.get.bind(bucket), put: bucket.put.bind(bucket) };
  const scope = scopeKeyForLocal("fixture");
  const scopedHead = `v1/${scope}/AGENTS/head`;
  const siblingHead = `v1/${scope}/NOTES/head`;
  const sibling = Promise.withResolvers<null>();
  const agentsOnly = new Set<InstructionFile>(["AGENTS"]);
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);

  const reads = vi.spyOn(binding, "get").mockImplementation(async (key) => {
    if (key === globalHead) {
      clock.mockReturnValue(2_500);

      return null;
    }

    if (key === siblingHead) return sibling.promise;

    if (key !== scopedHead) throw new Error("Unexpected instruction head");
    throw new Error("R2 GET failed: 503 Service Unavailable");
  });

  try {
    expect(
      await readHeads({ INSTRUCTIONS: binding }, [global, scope], {
        files: new Map([
          [global, agentsOnly],
          [scope, new Set<InstructionFile>(["AGENTS", "NOTES"])],
        ]),
        fresh: true,
      }),
    ).toEqual({
      kind: "unavailable",
      reason: "storage_transient_exhausted",
      storageRead: {
        attempts: [{ name: "Error", message: "R2 GET failed: 503 Service Unavailable" }],
        attemptCount: 1,
        elapsedMs: 0,
      },
    });
    expect(reads.mock.calls.map(([key]) => key)).toEqual([globalHead, scopedHead, siblingHead]);
  } finally {
    sibling.resolve(null);
    clock.mockRestore();
  }
});

it("does not invoke an error name getter for diagnostics or change the retry outcome", async () => {
  const bucket = env.INSTRUCTIONS;
  const binding = { get: bucket.get.bind(bucket), put: bucket.put.bind(bucket) };
  const name = vi.fn<() => string>().mockReturnValueOnce("AbortError").mockReturnValue("Error");
  const error = Object.defineProperty(new Error("Fixture read failed"), "name", { get: name });
  const reads = vi.spyOn(binding, "get").mockRejectedValueOnce(error);

  expect(await readHeads({ INSTRUCTIONS: binding }, [global])).toEqual({
    kind: "unavailable",
    reason: "storage_read_error",
    storageRead: {
      attempts: [{ name: "Other", message: "Fixture read failed" }],
      attemptCount: 1,
      elapsedMs: expect.any(Number),
    },
  });
  expect(reads).toHaveBeenCalledOnce();
  expect(name).toHaveBeenCalledTimes(3);
});

it("counts both backoffs for the refusing head without including a sibling in backoff", async () => {
  const bucket = env.INSTRUCTIONS;
  const binding = { get: bucket.get.bind(bucket), put: bucket.put.bind(bucket) };
  const scope = scopeKeyForLocal("fixture");
  const agentsHead = `v1/${scope}/AGENTS/head`;
  const notesHead = `v1/${scope}/NOTES/head`;
  const sibling = Promise.withResolvers<null>();
  const statuses = [503, 502, 504];
  const readTimes: number[] = [];
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
  const start = Date.now();
  const clock = vi.spyOn(performance, "now").mockImplementation(() => Date.now() - start);
  const random = vi.spyOn(Math, "random").mockReturnValue(0.5);

  const reads = vi.spyOn(binding, "get").mockImplementation(async (key) => {
    if (key === notesHead) return sibling.promise;

    if (key !== agentsHead) throw new Error("Unexpected instruction head");
    const index = readTimes.push(performance.now()) - 1;

    throw Object.assign(new Error(`Service unavailable (${index + 1})`), {
      status: statuses[index],
    });
  });

  try {
    const result = readHeads({ INSTRUCTIONS: binding }, [scope], {
      fresh: true,
      files: new Map([[scope, new Set<InstructionFile>(["AGENTS", "NOTES"])]]),
    });

    await vi.advanceTimersByTimeAsync(1_000);
    expect(readTimes).toEqual([0, 400]);
    sibling.reject(new Error("Sibling read failed"));
    await vi.advanceTimersByTimeAsync(0);
    expect(random).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(200);
    expect(readTimes).toEqual([0, 400, 1_200]);
    expect(reads.mock.calls.map(([key]) => key)).toEqual([
      agentsHead,
      notesHead,
      agentsHead,
      agentsHead,
    ]);
    expect(await result).toEqual({
      kind: "unavailable",
      reason: "storage_transient_exhausted",
      storageRead: {
        attempts: statuses.map((status, index) => ({
          name: "Error",
          message: `Service unavailable (${index + 1})`,
          status,
        })),
        attemptCount: 3,
        elapsedMs: 1_200,
      },
    });
  } finally {
    random.mockRestore();
    clock.mockRestore();
    vi.useRealTimers();
  }
});

it.each([
  ["conversationId=42 session=session-abcdefghijklmnop", "[redacted id] session=[redacted id]"],
  [
    "revisionID: 42 UUID 00000000-0000-4000-8000-000000000001 scope local-42 and object-fixture; token abcdefghijkl9",
    "[redacted id] UUID [redacted id] scope [redacted id] and [redacted id]; token [redacted id]",
  ],
  [
    '{"text":"fixture text","sessionId":42,"stack":"fixture stack","cause":"fixture cause"}',
    "[redacted payload]",
  ],
  ['Read failed ["fixture payload"] more text', "Read failed [redacted payload]"],
  ["read %76%31%2Flocal-42%2FAGENTS%2Fhead", "read [redacted instruction key]"],
  ["read v1%2Flocal%2D42%2FAGENTS%2Fhead", "read [redacted instruction key]"],
  ["read 100% v1%2Flocal%2D42%2FAGENTS%2Fhead", "read 100% [redacted instruction key]"],
  ["read v1%252Flocal%252D42%252FAGENTS%252Fhead", "read [redacted instruction key]"],
  ["read v1%25252Flocal%25252D42%25252FAGENTS%25252Fhead", "read [redacted instruction key]"],
  ["read v1%2525252Flocal%2525252D42%2525252FAGENTS%2525252Fhead", "[redacted encoded text]"],
  ["read %FF v1%2Flocal%2D42%2FAGENTS%2Fhead", "[redacted encoded text]"],
  ["disk 100% full", "disk 100% full"],
  ["read v1/object-abcdefghijklmnop/AGENTS/headSuffix", "read [redacted instruction key]"],
  ["read 100% v1/local-42/NOTES/rev/fixture-revision", "read 100% [redacted instruction key]"],
  [
    "10058: Reduce your rate of simultaneous reads",
    "10058: Reduce your rate of simultaneous reads",
  ],
  ["503 Service Unavailable", "503 Service Unavailable"],
  ["operation timed out", "operation timed out"],
] as const)("reduces a synthetic read failure message (%s)", async (message, expected) => {
  const bucket = env.INSTRUCTIONS;
  const binding = { get: bucket.get.bind(bucket), put: bucket.put.bind(bucket) };
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);

  vi.spyOn(binding, "get").mockImplementation(async () => {
    clock.mockReturnValue(2_000);
    throw Object.assign(new Error(message), { status: 503 });
  });

  try {
    expect(await readHeads({ INSTRUCTIONS: binding }, [global])).toEqual({
      kind: "unavailable",
      reason: "storage_transient_exhausted",
      storageRead: {
        attempts: [{ name: "Error", message: expected, status: 503 }],
        attemptCount: 1,
        elapsedMs: 2_000,
      },
    });
  } finally {
    clock.mockRestore();
  }
});

it("reads past a stalled cache miss before the hard deadline", async () => {
  const bucket = env.INSTRUCTIONS;
  const binding = { get: bucket.get.bind(bucket), put: bucket.put.bind(bucket) };
  const held = Promise.withResolvers<null>();
  const reads = vi.spyOn(binding, "get").mockReturnValueOnce(held.promise);
  const clock = vi.spyOn(Date, "now");
  const now = Date.now();
  const read = () => readHeads({ INSTRUCTIONS: binding }, [global]);

  try {
    clock.mockReturnValue(now);

    const stalled = read();

    const saved = await writeFile(env, global, "AGENTS", {
      base: null,
      reason: "Edit",
      text: "new",
      actor,
    });

    if (saved.kind !== "ok") throw new Error("Expected a committed head");

    const current = new Map([[headMapKey(global, "AGENTS"), saved.head]]);
    const following = read();
    expect(reads).toHaveBeenCalledTimes(2);
    expect(await following).toEqual(current);

    held.resolve(null);
    await stalled;
    expect(await read()).toEqual(current);
    expect(reads).toHaveBeenCalledTimes(2);
  } finally {
    held.resolve(null);
    clock.mockRestore();
  }
});

it("resolves chief and orchestrators to typed backing addresses, including an archived object leader", async () => {
  await signIn();
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("credential:openai", {
      type: "oauth",
      access: "fixture-access",
      refresh: "fixture-refresh",
      expires: Date.now() + 86_400_000,
    }),
  );

  const start = async (orchestrator: boolean) => {
    const response = await SELF.fetch("https://worker/api/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ model: "gpt-6-luna", orchestrator }),
    });

    expect(response.status).toBe(201);

    return (await response.json<{ id: string }>()).id;
  };

  const local = await start(true);
  const ordinary = await start(false);
  const chiefList = await SELF.fetch("https://worker/api/sessions", { headers });
  expect(chiefList.status).toBe(200);

  await owner().setSessionObjects(false, undefined, { orchestrator: true });

  const remote = await start(true);
  expect(remote).toHaveLength(16);

  const remoteAgent = env.AGENT.getByName(`session-${remote}`);
  await remoteAgent.archiveSession(remote, true);
  await runInDurableObject(remoteAgent, (agent) => agent["flushRemoteFacts"]());

  const localConversation = await runInDurableObject(owner(), (_, state) =>
    state.storage.get<number>(`session:${local}`),
  );

  const chief = await runInDurableObject(owner(), (_, state) =>
    state.storage.get<{ session: string; conversation: number }>(CHIEF_KEY),
  );

  expect(localConversation).toEqual(expect.any(Number));
  expect(chief?.conversation).toEqual(expect.any(Number));

  const directoryReads = await runInDurableObject(owner(), (_, state) =>
    vi.spyOn(state.storage, "list"),
  );

  const localHead = await saved(null, "local", `/orchestrator:${local}/NOTES`);
  const chiefHead = await saved(null, "chief", "/chief/CREW");
  const remoteNotes = `/orchestrator:${remote}/NOTES`;
  const remoteHead = await saved(null, "🙂".repeat(4_096), remoteNotes);
  expect((await save(remoteHead.revisionId, "🙂".repeat(4_097), remoteNotes)).status).toBe(413);

  const escaped = "\u0000".repeat(16_384);
  const escapedHead = await saved(remoteHead.revisionId, escaped, remoteNotes);
  expect(escapedHead.text).toBe(escaped);
  expect((await save(chiefHead.revisionId, "🙂".repeat(2_049), "/chief/CREW")).status).toBe(413);
  expect((await api(`/orchestrator:${ordinary}/AGENTS`)).status).toBe(404);

  expect(
    await (await env.INSTRUCTIONS.get(`v1/local-${localConversation}/NOTES/head`))?.json(),
  ).toEqual(localHead);
  expect(
    await (await env.INSTRUCTIONS.get(`v1/local-${chief?.conversation}/CREW/head`))?.json(),
  ).toEqual(chiefHead);
  expect(await (await env.INSTRUCTIONS.get(`v1/object-${remote}/NOTES/head`))?.json()).toEqual(
    escapedHead,
  );

  expect(directoryReads.mock.calls.some(([options]) => options?.prefix === "session:")).toBe(false);
  directoryReads.mockRestore();

  const directory = await api();
  expect(directory.status).toBe(200);
  expect(await directory.json()).toEqual({
    scopes: expect.arrayContaining([
      expect.objectContaining({
        scope: `orchestrator:${local}`,
        kind: "orchestrator",
        id: local,
        archived: false,
      }),
      expect.objectContaining({
        scope: `orchestrator:${remote}`,
        kind: "orchestrator",
        id: remote,
        archived: true,
        files: {
          AGENTS: { revisionId: null },
          CREW: { revisionId: null },
          NOTES: { revisionId: escapedHead.revisionId },
        },
      }),
      expect.objectContaining({ scope: "chief", kind: "chief", id: chief?.session }),
    ]),
  });
});
