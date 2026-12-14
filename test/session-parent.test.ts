import { env } from "cloudflare:workers";
import {
  abortAllDurableObjects,
  reset,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { mockFetch } from "./titles";
import { sessionObjectNameOf } from "./session-id";
import { mintObjectSessionId, mintPublicId } from "../src/session-id";
import { Children, isWorking } from "../src/coordination";
import { homeKey } from "../src/session-home";
import { remoteParentKey } from "../src/session-facts";
import { Agent } from "../src/agent";
import { SlackThreads } from "../src/slack-inbox";
import { RecentTaskDeliveries } from "../src/task-state";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_parent",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_parent", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_parent",
        status: "completed",
        output: [item],
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      },
    },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

function refused() {
  return new Response(JSON.stringify({ error: { message: "Incorrect API key provided" } }), {
    status: 401,
    headers: { "Content-Type": "application/json" },
  });
}

const owner = () => env.AGENT.getByName("owner");

const home = (publicId: string) => env.AGENT.getByName(sessionObjectNameOf(publicId));

function stored(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get(key));
}

function countStorage() {
  return runInDurableObject(owner(), (_, state) => {
    const prototype = Object.getPrototypeOf(state.storage);

    return {
      get: vi.spyOn(prototype, "get"),
      put: vi.spyOn(prototype, "put"),
      list: vi.spyOn(prototype, "list"),
      delete: vi.spyOn(prototype, "delete"),
    };
  });
}

async function occurrences(object: string, id: string, needle: string) {
  const text = JSON.stringify(await env.AGENT.getByName(object).transcript(id));

  return text.split(needle).length - 1;
}

const SECRET = "s3cret-mcp-token-xyz";

async function refusal(call: Promise<unknown>) {
  try {
    await call;

    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function createSession() {
  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error("owner could not create a session");

  return created.id;
}

async function spawnFrom(stub: DurableObjectStub<Agent>, parent: string, content: string) {
  const spawned = await stub.spawnChild(parent, { content, requestId: crypto.randomUUID() });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned;
}

async function remoteWorker(content = "Do the worker's thing") {
  await owner().setSessionObjects(true);

  const parent = await createSession();
  const spawned = await spawnFrom(owner(), parent, content);

  return { parent, publicId: spawned.id, stub: home(spawned.id) };
}

async function grandchild(worker: Awaited<ReturnType<typeof remoteWorker>>, content: string) {
  return spawnFrom(worker.stub, worker.publicId, content);
}

function working(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) return false;

    return agent["harness"].commit((tx) => isWorking(tx, adopted.conversation), BACKGROUND_CONTEXT);
  });
}

function waitForTurn(name: string, publicId: string, timeout = 5) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${name} hosts no session`);

    return agent["ciWaiter"].waitFor(
      adopted.conversation,
      { kind: "session_turn", session_id: publicId, timeout_minutes: timeout },
      BACKGROUND_CONTEXT,
    );
  });
}

function registryOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${name} hosts no session`);

    return agent["harness"].snapshot(Children, adopted.conversation, BACKGROUND_CONTEXT);
  });
}

function reportFrom(name: string, parentPublicId: string, message: string, deliveryId: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${name} hosts no session`);

    return Effect.runPromise(
      agent["coordination"].send(adopted.conversation, {
        id: parentPublicId,
        message,
        deliveryId,
      }),
    );
  });
}

beforeEach(async () => {
  await reset();

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",

      expires: Date.now() + 30 * 86_400_000,
    });
  });
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("spawns a grandchild in its own object, with owner recording the directory", async () => {
  mockFetch(async () => answer("Noted"));

  const worker = await remoteWorker();
  const grand = await grandchild(worker, "Do the grandchild's thing");

  expect(grand.id).not.toMatch(/^\d+$/);

  expect(await stored(sessionObjectNameOf(grand.id), "session-home:adopted")).toMatchObject({
    publicId: grand.id,
  });

  expect(await stored("owner", `home:${grand.id}`)).toBe(sessionObjectNameOf(grand.id));
  expect(await stored("owner", `child-parent:${grand.id}`)).toBe(worker.publicId);

  const claims = await runInDurableObject(owner(), async (_, state) => [
    ...(await state.storage.list({ prefix: `spawn:${worker.publicId}:` })).keys(),
  ]);

  expect(claims).toHaveLength(1);

  const listed = await worker.stub.children(worker.publicId);

  expect(listed?.children.map((child) => child.id)).toEqual([grand.id]);

  expect(await stored(sessionObjectNameOf(worker.publicId), `child-parent:${grand.id}`)).toBe(
    worker.publicId,
  );

  expect(await owner().homeOf(grand.id)).toBe(sessionObjectNameOf(grand.id));
}, 60_000);

it("publishes a grandchild's row only once the remote parent's registry holds it", async () => {
  mockFetch(async () => answer("Ran once"));

  await owner().setSessionObjects(true);

  const worker = await remoteWorker();

  const published = vi
    .spyOn(Agent.prototype, "published")
    .mockRejectedValueOnce(new Error("the child restarted before its begun mark"));

  await expect(grandchild(worker, "Do the grandchild's thing")).rejects.toThrow();

  published.mockRestore();

  const listed = await worker.stub.children(worker.publicId);
  const publicId = listed?.children[0]?.id ?? "";

  expect(publicId).not.toBe("");

  expect(await owner().recordsChild(publicId)).toBe(true);
  expect(await owner().recordsChild(mintPublicId())).toBe(false);

  expect(await owner().remoteFact(publicId)).toBeUndefined();

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 20_000 })
    .toBe(true);

  expect(await stored("owner", `remote-facts:${publicId}`)).toMatchObject({ publicId });
}, 60_000);

it("keeps a grandchild hidden when the remote parent never recorded it", async () => {
  mockFetch(async () => answer("Ran unrecorded"));

  await owner().setSessionObjects(true);

  const worker = await remoteWorker();

  const created = await owner().createChildForSessionObject({
    spawnKey: crypto.randomUUID(),
    parentPublicId: worker.publicId,
    model: "gpt-6-luna",
    prompt: "Do the unrecorded thing",
    requestId: crypto.randomUUID(),
    workspace: { checkout: { kind: "none" }, keepsAskOwner: false, start: {}, title: "Unrecorded" },
    mode: "default",
    depth: 1,
  });

  if ("error" in created) throw new Error(`create refused: ${created.error}`);

  expect(await owner().recordsChild(created.publicId)).toBe(false);

  expect(await refusal(owner().publishRemote(created.publicId))).toContain(
    "registry does not hold",
  );

  await expect
    .poll(
      () => occurrences(sessionObjectNameOf(created.publicId), created.publicId, "Ran unrecorded"),
      {
        timeout: 20_000,
      },
    )
    .toBe(1);

  await new Promise((resolve) => setTimeout(resolve, 1_000));

  expect(await owner().remoteFact(created.publicId)).toBeUndefined();
}, 60_000);

it("refuses automation through the relay for an archived grandchild, and still takes a message", async () => {
  mockFetch(async () => answer("Noted"));

  const worker = await remoteWorker();
  const grand = await grandchild(worker, "Do the thing");

  await home(grand.id).archiveSession(grand.id, true);

  const automated = await owner().remoteChildDeliver(worker.publicId, grand.id, {
    requestId: crypto.randomUUID(),
    content: "Please review this pull request",
    automated: true,
  });

  expect(automated).toMatchObject({ ok: false, permanent: true });
  expect(JSON.stringify(automated)).toContain("archived");

  expect(
    await owner().remoteChildDeliver(worker.publicId, grand.id, {
      requestId: crypto.randomUUID(),
      content: "One more thing",
    }),
  ).toMatchObject({ ok: true });
}, 60_000);

it("carries a grandchild's report to a parent that is itself remote", async () => {
  mockFetch(async () => answer("Noted"));

  const worker = await remoteWorker();
  const grand = await grandchild(worker, "Report back");

  const replied = await reportFrom(
    sessionObjectNameOf(grand.id),
    worker.publicId,
    "The thing is done",
    "report-1",
  );

  expect(replied).toMatchObject({ ok: true, status: "sent" });

  await expect
    .poll(
      () =>
        occurrences(
          sessionObjectNameOf(worker.publicId),
          worker.publicId,
          `[Worker report ${grand.id}]`,
        ),
      { timeout: 20_000 },
    )
    .toBe(1);

  const transcript = JSON.stringify(await worker.stub.transcript(worker.publicId));

  expect(transcript).toContain("The thing is done");
  expect(transcript).toContain("reported back with send_to_session");

  const children = await registryOf(sessionObjectNameOf(worker.publicId));

  expect(Object.values(children?.children ?? {})[0]?.lastReportAt).toBeGreaterThan(0);
}, 60_000);

it("wakes a session_turn wait a remote parent holds on its own child", async () => {
  let calls = 0;
  let release!: () => void;

  const holding = new Promise<void>((resolve) => {
    release = resolve;
  });

  mockFetch(async () => {
    calls += 1;

    if (calls === 2) {
      await holding;

      return answer("Grandchild finished at last");
    }

    return answer("Noted");
  });

  const worker = await remoteWorker();
  const grand = await grandchild(worker, "Take your time");

  await expect
    .poll(async () => (await owner().remoteFact(grand.id))?.running, { timeout: 15_000 })
    .toBe(true);

  const waited = await waitForTurn(sessionObjectNameOf(worker.publicId), grand.id);

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  expect(waited.waiting_on).toContain(grand.id);
  expect(
    await occurrences(sessionObjectNameOf(worker.publicId), worker.publicId, "[Session wait "),
  ).toBe(0);

  release();

  await expect
    .poll(
      () => occurrences(sessionObjectNameOf(worker.publicId), worker.publicId, "[Session wait "),
      { timeout: 20_000 },
    )
    .toBe(1);

  const transcript = JSON.stringify(await worker.stub.transcript(worker.publicId));

  expect(transcript).toContain(grand.id);
  expect(transcript).toContain("Grandchild finished at last");
}, 60_000);

it("tells a remote parent a grandchild's run failed, once per run", async () => {
  let calls = 0;

  mockFetch(async () => {
    calls += 1;

    return calls === 2 ? refused() : answer("Noted");
  });

  const worker = await remoteWorker();
  const grand = await grandchild(worker, "Fail on purpose");

  await expect
    .poll(
      () =>
        occurrences(
          sessionObjectNameOf(worker.publicId),
          worker.publicId,
          `[Worker report ${grand.id}: failed]`,
        ),
      { timeout: 25_000 },
    )
    .toBe(1);

  const [runKey] = await runInDurableObject(home(grand.id), async (agent) => {
    const page = await agent["ctx"].storage.list({ prefix: "session-failed:" });

    return [...page.keys()].map((key) => key.slice("session-failed:".length));
  });

  expect(runKey).toBeDefined();

  const again = await owner().childRunFailed({
    childPublicId: grand.id,
    runKey: runKey ?? "",
    error: "Incorrect API key provided",
  });

  expect(again.ok).toBe(true);
  expect(
    await occurrences(
      sessionObjectNameOf(worker.publicId),
      worker.publicId,
      `[Worker report ${grand.id}: failed]`,
    ),
  ).toBe(1);

  const transcript = JSON.stringify(await worker.stub.transcript(worker.publicId));

  expect(transcript).toContain("ended in error without reporting back");
  expect(transcript).toContain("Incorrect API key provided");
}, 60_000);

it("redacts a report and a failed run where the parent writes them, with owner's secrets", async () => {
  mockFetch(async () => answer("Noted"));

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("mcp:servers", {
      linear: { id: "linear", url: "https://mcp.example/mcp", headers: { "X-Api-Key": SECRET } },
    });
  });

  const reports = await remoteWorker();
  const reporter = await grandchild(reports, "Report the secret");

  const reported = await reportFrom(
    sessionObjectNameOf(reporter.id),
    reports.publicId,
    `The key is ${SECRET}`,
    "report-secret",
  );

  expect(reported).toMatchObject({ ok: true });

  await expect
    .poll(
      () =>
        occurrences(
          sessionObjectNameOf(reports.publicId),
          reports.publicId,
          `[Worker report ${reporter.id}]`,
        ),
      { timeout: 20_000 },
    )
    .toBe(1);

  const failures = await remoteWorker("Another worker");
  const failing = await grandchild(failures, "Fail with the secret");

  expect(
    await owner().childRunFailed({
      childPublicId: failing.id,
      runKey: "run-with-secret",
      error: `It used ${SECRET}`,
    }),
  ).toMatchObject({ ok: true });

  await expect
    .poll(
      () =>
        occurrences(
          sessionObjectNameOf(failures.publicId),
          failures.publicId,
          `[Worker report ${failing.id}: failed]`,
        ),
      { timeout: 20_000 },
    )
    .toBe(1);

  for (const worker of [reports, failures]) {
    const stored = await runInDurableObject(home(worker.publicId), (_, state) =>
      [...state.storage.sql.exec("SELECT record FROM entries WHERE record LIKE '%Worker report%'")]
        .map((row) => String(row.record))
        .join("\n"),
    );

    expect(stored).toContain("[redacted]");
    expect(stored).not.toContain(SECRET);
  }
}, 90_000);

it("cancels the whole subtree from the top parent: the worker and its grandchild stop", async () => {
  let calls = 0;

  mockFetch(async (_input, init) => {
    calls += 1;

    if (calls === 2 || calls === 3) {
      await new Promise<void>((resolve) => {
        const signal = init?.signal;

        if (signal?.aborted) return resolve();

        signal?.addEventListener("abort", () => resolve(), { once: true });
        setTimeout(resolve, 20_000);
      });

      return answer(calls === 2 ? "Answered late" : "Answered late too");
    }

    return answer("Noted");
  });

  const worker = await remoteWorker();
  const grand = await grandchild(worker, "Hold on");

  await expect
    .poll(async () => (await owner().remoteFact(grand.id))?.running, { timeout: 15_000 })
    .toBe(true);

  await worker.stub.deliver({ requestId: crypto.randomUUID(), content: "Keep working" });

  await expect
    .poll(() => working(sessionObjectNameOf(worker.publicId)), { timeout: 15_000 })
    .toBe(true);

  const cancelled = await runInDurableObject(owner(), async (agent) => {
    const conversation = await agent["ctx"].storage.get<number>(`session:${worker.parent}`);

    // SAFETY: the alias `owner` wrote for the session it created is a Pi conversation id.
    return Effect.runPromise(agent["coordination"].cancel(conversation as never, worker.publicId));
  });

  expect(cancelled).toContain("Cancelled task");

  await expect
    .poll(() => working(sessionObjectNameOf(worker.publicId)), { timeout: 20_000 })
    .toBe(false);

  await expect.poll(() => working(sessionObjectNameOf(grand.id)), { timeout: 20_000 }).toBe(false);
}, 90_000);

it("cancels a worker that had ended its turn and was waiting on its own child", async () => {
  let calls = 0;

  mockFetch(async (_input, init) => {
    calls += 1;

    if (calls === 2) {
      await new Promise<void>((resolve) => {
        const signal = init?.signal;

        if (signal?.aborted) return resolve();

        signal?.addEventListener("abort", () => resolve(), { once: true });
        setTimeout(resolve, 20_000);
      });

      return answer("Answered late");
    }

    return answer("Noted");
  });

  const worker = await remoteWorker();
  const grand = await grandchild(worker, "Wait for me");

  await expect
    .poll(async () => (await owner().remoteFact(grand.id))?.running, { timeout: 15_000 })
    .toBe(true);

  const waited = await waitForTurn(sessionObjectNameOf(worker.publicId), grand.id, 1);

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  const cancelled = await runInDurableObject(owner(), async (agent) => {
    const conversation = await agent["ctx"].storage.get<number>(`session:${worker.parent}`);

    // SAFETY: the alias `owner` wrote for the session it created is a Pi conversation id.
    return Effect.runPromise(agent["coordination"].cancel(conversation as never, worker.publicId));
  });

  expect(cancelled).toContain("Cancelled task");

  const current = await runInDurableObject(home(worker.publicId), async (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error("no adoption");

    return agent["ciWaiter"].current(adopted.conversation);
  });

  expect(current).toBeUndefined();
  expect(
    await occurrences(sessionObjectNameOf(worker.publicId), worker.publicId, "[Session wait "),
  ).toBe(0);
  expect(await working(sessionObjectNameOf(worker.publicId))).toBe(false);
}, 60_000);

it("refuses a cross-repository spawn it cannot resolve, and registers nothing", async () => {
  mockFetch(async () => answer("Noted"));

  const worker = await remoteWorker();

  const refused = await worker.stub.spawnChild(worker.publicId, {
    content: "Work in another repository",
    requestId: crypto.randomUUID(),
    repo: "someone/elsewhere",
  });

  expect(refused).toMatchObject({
    error: expect.stringContaining("Could not use someone/elsewhere"),
  });

  const claims = await runInDurableObject(owner(), async (_, state) => [
    ...(await state.storage.list({ prefix: `spawn:${worker.publicId}:` })).keys(),
  ]);

  expect(claims).toEqual([]);
  expect(await worker.stub.children(worker.publicId)).toMatchObject({ total: 0 });
}, 60_000);

it("accepts a report from a child whose edge it lost, and repairs the edge", async () => {
  const bodies: string[] = [];

  mockFetch(async (_, init) => {
    bodies.push(await new Response(init?.body).text());

    return answer("Noted");
  });

  const worker = await remoteWorker();
  const grand = await grandchild(worker, "Report before the edge");

  await runInDurableObject(home(worker.publicId), async (_, state) => {
    await state.storage.delete(`child-parent:${grand.id}`);
  });

  const reported = await reportFrom(
    sessionObjectNameOf(grand.id),
    worker.publicId,
    "The edge was lost",
    "report-repair",
  );

  expect(reported).toMatchObject({ ok: true, status: "sent" });

  await expect
    .poll(
      () =>
        occurrences(
          sessionObjectNameOf(worker.publicId),
          worker.publicId,
          `[Worker report ${grand.id}]`,
        ),
      { timeout: 20_000 },
    )
    .toBe(1);

  expect(await stored(sessionObjectNameOf(worker.publicId), `child-parent:${grand.id}`)).toBe(
    worker.publicId,
  );

  await expect.poll(() => bodies.some((text) => text.includes("The edge was lost"))).toBe(true);
  await expect.poll(() => working(sessionObjectNameOf(worker.publicId))).toBe(false);

  const evidence = () =>
    runInDurableObject(worker.stub, async (agent) => {
      const local = await agent["conversationOf"](worker.publicId);

      if (local === undefined) throw new Error("Parent conversation missing");

      const doc = await agent["harness"].snapshot(Children, local, BACKGROUND_CONTEXT);

      return Object.values(doc?.children ?? {}).find((child) => child.id === grand.id)
        ?.lastReportAt;
    });

  const before = await evidence();
  expect(before).toBeGreaterThan(0);

  const commits = await runInDurableObject(worker.stub, (agent) =>
    vi.spyOn(agent["piStorage"], "commit"),
  );

  expect(
    await reportFrom(
      sessionObjectNameOf(grand.id),
      worker.publicId,
      "The edge was lost",
      "report-repair",
    ),
  ).toMatchObject({ ok: true });

  expect(
    await occurrences(
      sessionObjectNameOf(worker.publicId),
      worker.publicId,
      `[Worker report ${grand.id}]`,
    ),
  ).toBe(1);
  expect(await evidence()).toBe(before);
  expect(commits).not.toHaveBeenCalled();
  commits.mockRestore();
}, 90_000);

it("creates one child when two session-object creates race on one spawn key", async () => {
  mockFetch(async () => answer("Noted"));

  const worker = await remoteWorker();

  const input = {
    spawnKey: crypto.randomUUID(),
    parentPublicId: worker.publicId,
    model: "openai/gpt-6-luna",
    prompt: "Only once",
    contentDigest: undefined,
    requestId: crypto.randomUUID(),
    workspace: {
      checkout: { kind: "none" as const },
      keepsAskOwner: false,
      start: {},
      title: "Only once",
    },
    mode: "code",
    depth: 1,
  };

  const [first, second] = await Promise.all([
    owner().createChildForSessionObject(input),
    owner().createChildForSessionObject(input),
  ]);

  expect(first).toEqual(second);

  const claims = await runInDurableObject(owner(), async (_, state) => [
    ...(await state.storage.list({ prefix: `spawn:${worker.publicId}:` })).keys(),
  ]);

  expect(claims).toHaveLength(1);
  expect(await home(worker.publicId).children(worker.publicId)).toMatchObject({ total: 0 });
}, 60_000);

it("refuses a relayed call about a child the caller did not spawn", async () => {
  mockFetch(async () => answer("Noted"));

  const worker = await remoteWorker();
  const stranger = await grandchild(worker, "A child of the worker");

  const other = await remoteWorker("Another worker");

  const delivered = await owner().remoteChildDeliver(other.publicId, stranger.id, {
    requestId: crypto.randomUUID(),
    content: "hi",
  });

  expect(delivered).toMatchObject({
    ok: false,
    error: expect.stringContaining("was not spawned by"),
  });
  expect(await owner().remoteChildStop(other.publicId, stranger.id)).toEqual({ ok: false });

  expect(await refusal(owner().remoteChildStatus(other.publicId, stranger.id, 1))).toContain(
    "was not spawned by",
  );

  const report = await runInDurableObject(home(worker.publicId), async (agent) =>
    agent["submitChildReport"]({
      childPublicId: other.publicId,
      requestId: crypto.randomUUID(),
      message: "Not from a child of mine",
    }),
  );

  expect(report).toMatchObject({ ok: false, error: expect.stringContaining("not one this one") });

  const failed = await runInDurableObject(home(worker.publicId), (agent) =>
    agent["submitChildRunFailed"]({
      childPublicId: other.publicId,
      runKey: "run-1",
      error: "boom",
    }),
  );

  expect(failed).toMatchObject({ ok: false, error: expect.stringContaining("not one this one") });
}, 90_000);

it("begins a remote child with a title redacted from the parent's secrets", async () => {
  mockFetch(async () => answer("Noted"));

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("mcp:servers", {
      linear: { id: "linear", url: "https://mcp.example/mcp", headers: { "X-Api-Key": SECRET } },
    });
  });

  const worker = await remoteWorker();

  const spawned = await worker.stub.spawnChild(worker.publicId, {
    content: `The key is ${SECRET} and the rest of the task`,
    requestId: crypto.randomUUID(),
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  const title = await runInDurableObject(home(spawned.id), async (agent, state) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error("the child adopted no conversation");

    return (await state.storage.get<{ title?: string }>(`session-meta:${adopted.conversation}`))
      ?.title;
  });

  expect(title).toContain("[redacted]");
  expect(title).not.toContain(SECRET);

  expect(JSON.stringify(await registryOf(sessionObjectNameOf(worker.publicId)))).not.toContain(
    SECRET,
  );
}, 60_000);

it("walks a grandchild's dolly origin through the edges it was spawned under", async () => {
  mockFetch(async () => answer("Noted"));

  const worker = await remoteWorker();
  const grand = await grandchild(worker, "Read the sessions");

  const allowed = await owner().selfQueryFor({
    caller: grand.id,
    request: { action: "list_sessions" },
  });

  expect(allowed).toMatchObject({ ok: true });

  expect(
    await owner().selfQueryFor({ caller: "zzzzzzzzzzzz", request: { action: "list_sessions" } }),
  ).toMatchObject({ ok: false });
}, 60_000);

it("refuses a dolly origin whose chain is broken or longer than the walk", async () => {
  mockFetch(async () => answer("Noted"));

  const root = await createSession();

  const conversation = await runInDurableObject(owner(), (_, state) =>
    state.storage.get<string | number>(`session:${root}`),
  );

  if (conversation === undefined) throw new Error("the root session has no conversation");

  const hops = Array.from({ length: 6 }, () => mintPublicId());

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put(`child-parent:${hops[0]}`, String(conversation));

    for (let index = 1; index < hops.length; index += 1)
      await state.storage.put(`child-parent:${hops[index]}`, hops[index - 1]);
  });

  const near = mintPublicId();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(`child-parent:${near}`, String(conversation)),
  );

  expect(
    await owner().selfQueryFor({ caller: near, request: { action: "list_sessions" } }),
  ).toMatchObject({ ok: true });

  expect(
    await owner().selfQueryFor({
      caller: hops[hops.length - 1] ?? "",
      request: { action: "list_sessions" },
    }),
  ).toMatchObject({ ok: false });

  const worker = await remoteWorker();
  const grand = await grandchild(worker, "No chain");

  await runInDurableObject(owner(), (_, state) =>
    state.storage.delete(`child-parent:${worker.publicId}`),
  );

  expect(
    await owner().selfQueryFor({ caller: grand.id, request: { action: "list_sessions" } }),
  ).toMatchObject({ ok: false });
}, 90_000);

it("keeps spawning from a session object that is already in one once the setting is off", async () => {
  mockFetch(async () => answer("Noted"));

  const worker = await remoteWorker();

  expect(await owner().setSessionObjects(false)).toMatchObject({ enabled: false });

  const child = await worker.stub.spawnChild(worker.publicId, {
    content: "Still allowed",
    requestId: crypto.randomUUID(),
  });

  if (!child || "error" in child) throw new Error(`spawn refused: ${JSON.stringify(child)}`);

  expect(await stored("owner", homeKey(child.id))).toBe(sessionObjectNameOf(child.id));

  expect(await stored(sessionObjectNameOf(worker.publicId), remoteParentKey(child.id))).toBe(
    worker.publicId,
  );
  expect(await worker.stub.children(worker.publicId)).toMatchObject({
    total: 1,
    children: [expect.objectContaining({ id: child.id, title: "Still allowed" })],
  });
  await expect
    .poll(async () => (await owner().remoteFact(child.id)) !== undefined, { timeout: 20_000 })
    .toBe(true);

  const listed = (await owner().sessions()).find((row) => row.id === child.id);

  expect(listed).toMatchObject({ id: child.id, parentId: worker.publicId });
}, 60_000);

it("adds no storage operation to a spawn from a session owner hosts", async () => {
  mockFetch(() => new Promise<Response>(() => {}));

  const parent = await createSession();

  expect(await owner().setSessionObjects(false)).toMatchObject({ enabled: false });

  await spawnFrom(owner(), parent, "Warm up");

  const spies = await countStorage();

  const spawned = await spawnFrom(owner(), parent, "Counted spawn");

  expect({
    get: spies.get.mock.calls.length,
    put: spies.put.mock.calls.length,
    list: spies.list.mock.calls.length,
    delete: spies.delete.mock.calls.length,
  }).toEqual({ get: 25, put: 3, list: 0, delete: 0 });

  expect(await stored("owner", homeKey(spawned.id))).toBeUndefined();
  expect(await stored("owner", `child-parent:${spawned.id}`)).toBeUndefined();
}, 60_000);

it("refuses a top-of-tree claim for a session with no origin record, and a parent with no home", async () => {
  mockFetch(async () => answer("Noted"));

  const worker = await remoteWorker();

  const input = {
    spawnKey: crypto.randomUUID(),
    parentPublicId: worker.publicId,
    model: "openai/gpt-6-luna",
    prompt: "Too shallow",
    requestId: crypto.randomUUID(),
    workspace: {
      checkout: { kind: "none" as const },
      keepsAskOwner: false,
      start: {},
      title: "Too shallow",
    },
    mode: "code",
    depth: 0,
  };

  expect(await owner().createChildForSessionObject(input)).toMatchObject({
    error: expect.stringContaining("at least one hop"),
  });

  expect(
    await owner().createChildForSessionObject({
      ...input,
      depth: 2,
      spawnKey: crypto.randomUUID(),
    }),
  ).toMatchObject({ error: expect.stringContaining("is recorded at 1") });

  const orphan = mintObjectSessionId();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({ [homeKey(orphan)]: sessionObjectNameOf(orphan), "homes:any": true }),
  );

  expect(
    await owner().createChildForSessionObject({
      ...input,
      parentPublicId: orphan,
      spawnKey: crypto.randomUUID(),
    }),
  ).toMatchObject({ error: expect.stringContaining("at least one hop") });

  expect(
    await owner().createChildForSessionObject({
      ...input,
      depth: 1,
      parentPublicId: await createSession(),
      spawnKey: crypto.randomUUID(),
    }),
  ).toMatchObject({ error: expect.stringContaining("does not live in an object of its own") });
}, 60_000);

it("refuses a spawn past the depth limit, in the parent's own words", async () => {
  mockFetch(async () => answer("Noted"));

  const worker = await remoteWorker();
  const grand = await grandchild(worker, "One level down");

  const refusedSpawn = await home(grand.id).spawnChild(grand.id, {
    content: "One level too far",
    requestId: crypto.randomUUID(),
  });

  expect(refusedSpawn).toMatchObject({ error: expect.stringContaining("2 spawn hops") });
}, 60_000);

it("answers a repeated spawn with the child it created, and refuses a different task", async () => {
  mockFetch(async () => answer("Noted"));

  const worker = await remoteWorker();
  const requestId = crypto.randomUUID();

  const first = await worker.stub.spawnChild(worker.publicId, {
    content: "Do it once",
    requestId,
  });

  if (!first || "error" in first) throw new Error(`spawn refused: ${JSON.stringify(first)}`);

  const again = await worker.stub.spawnChild(worker.publicId, { content: "Do it once", requestId });

  expect(again).toMatchObject({ id: first.id });

  const listed = await worker.stub.children(worker.publicId);

  expect(listed?.children.map((child) => child.id)).toEqual([first.id]);

  const different = await worker.stub.spawnChild(worker.publicId, {
    content: "Do something else",
    requestId,
  });

  expect(different).toMatchObject({
    error: "requestId already used with different content or model",
  });

  await abortAllDurableObjects();

  const retried = await home(worker.publicId).spawnChild(worker.publicId, {
    content: "Do it once",
    requestId,
  });

  expect(retried).toMatchObject({ id: first.id });
  expect((await home(worker.publicId).children(worker.publicId))?.children).toHaveLength(1);
}, 90_000);

it("still wakes a remote parent's wait after every object is evicted mid-flow", async () => {
  let calls = 0;
  let release!: () => void;

  const holding = new Promise<void>((resolve) => {
    release = resolve;
  });

  mockFetch(async () => {
    calls += 1;

    if (calls === 2) {
      await holding;

      return answer("Finished after a restart");
    }

    return answer("Noted");
  });

  const worker = await remoteWorker();
  const grand = await grandchild(worker, "Survive a restart");

  await expect
    .poll(async () => (await owner().remoteFact(grand.id))?.running, { timeout: 15_000 })
    .toBe(true);

  const waited = await waitForTurn(sessionObjectNameOf(worker.publicId), grand.id);

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  await abortAllDurableObjects();
  release();

  expect(await runDurableObjectAlarm(home(grand.id))).toBe(true);

  await expect
    .poll(async () => (await owner().remoteFact(grand.id))?.running, { timeout: 20_000 })
    .toBe(false);

  await expect
    .poll(
      () => occurrences(sessionObjectNameOf(worker.publicId), worker.publicId, "[Session wait "),
      { timeout: 30_000 },
    )
    .toBe(1);

  expect(JSON.stringify(await home(worker.publicId).transcript(worker.publicId))).toContain(
    grand.id,
  );
}, 90_000);

it("delivers full same-task child reports but fences late reports from a restricted local parent", async () => {
  const bodies: string[] = [];

  mockFetch(async (_, init) => {
    bodies.push(await new Response(init?.body).text());

    return answer("Noted");
  });

  const parent = await createSession();
  const child = await spawnFrom(owner(), parent, "A local child");

  expect(child.id).toMatch(/^\d+$/);
  expect(await owner().sessionObjects()).toEqual({ enabled: false });

  const reported = await runInDurableObject(owner(), async (agent) => {
    const local = await agent["conversationOf"](parent);

    if (local === undefined) throw new Error("Missing parent");

    await agent["harness"].commit(async (tx) => {
      const slack = await tx.doc(SlackThreads);
      slack.threads["C1:1.0"] = { id: local, events: {} };
    }, BACKGROUND_CONTEXT);
    expect(await agent["mayReadSessions"](local)).toBe(false);

    // SAFETY: a local child's id is its conversation id in this object, decimal-encoded.
    return Effect.runPromise(
      agent["coordination"].send(Number(child.id) as never, {
        id: parent,
        message: "Local report",
        deliveryId: "report-local",
      }),
    );
  });

  expect(reported).toMatchObject({ ok: true });
  await expect
    .poll(() =>
      bodies.some((body) => body.includes("[Worker report ") && body.includes("Local report")),
    )
    .toBe(true);

  const registry = await runInDurableObject(owner(), async (agent) => {
    const conversation = await agent["ctx"].storage.get<number>(`session:${parent}`);

    // SAFETY: the alias `owner` wrote for the session it created is a Pi conversation id.
    return agent["harness"].snapshot(Children, conversation as never, BACKGROUND_CONTEXT);
  });

  expect(Object.values(registry?.children ?? {})[0]?.lastReportAt).toBeGreaterThan(0);

  const idle = () =>
    runInDurableObject(owner(), async (agent) => {
      const local = await agent["conversationOf"](parent);

      if (local === undefined) throw new Error("Missing parent");

      return agent["harness"].commit((tx) => isWorking(tx, local), BACKGROUND_CONTEXT);
    });

  await expect.poll(idle).toBe(false);

  const boundary = await owner().prompt(
    parent,
    "New parent task",
    crypto.randomUUID(),
    [],
    [],
    [],
    false,
    "new",
  );

  expect(boundary).toHaveProperty("submissionId");
  await expect.poll(() => bodies.some((body) => body.includes("New parent task"))).toBe(true);
  await expect.poll(idle).toBe(false);
  const marker = "SENTINEL_LATE_CHILD_REPORT";

  const late = await runInDurableObject(owner(), async (agent) => {
    const local = await agent["conversationOf"](parent);
    const from = await agent["conversationOf"](child.id);

    if (local === undefined || from === undefined) throw new Error("Missing parent or child");

    for (let delivery = 0; delivery < 2; delivery++)
      expect(
        await Effect.runPromise(
          agent["coordination"].send(from, {
            id: parent,
            message: marker,
            deliveryId: "late-report-local",
          }),
        ),
      ).toMatchObject({ ok: true, status: "sent" });

    return agent["harness"].snapshot(RecentTaskDeliveries, local, BACKGROUND_CONTEXT);
  });

  expect(late?.late).toMatchObject([
    { kind: "child", outcome: "reported", sourceId: child.id, status: "late", task: "initial" },
  ]);
  expect(await idle()).toBe(false);
  expect(await occurrences("owner", parent, marker)).toBe(0);
  await owner().prompt(parent, "Continue parent task", crypto.randomUUID());
  await expect.poll(() => bodies.some((body) => body.includes("Continue parent task"))).toBe(true);
  expect(bodies.some((body) => body.includes(marker))).toBe(false);

  expect(await stored("owner", `home:${child.id}`)).toBeUndefined();
  expect(await stored("owner", `child-parent:${child.id}`)).toBeUndefined();
}, 60_000);
