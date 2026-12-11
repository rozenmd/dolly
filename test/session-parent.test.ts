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

/**
 * A session that lives in its own object as a parent: it spawns workers of its own (each in its own
 * object), lists them, reads their status, messages and cancels them, waits on them and receives
 * their reports and failed-run notices.
 *
 * Real Durable Objects and real storage throughout: `owner` mints the public id, records the home,
 * the parent and the spawn claim, `session-<public id>` adopts the conversation, and the fake model
 * provider answers the runs. Nothing here runs a shell command or a git operation: the container is
 * not exercised.
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** A Codex Responses SSE stream answering `text`, as the fake provider answers. */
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

/** A model request the provider refuses, the way a bad credential is refused: the run fails. */
function refused() {
  return new Response(JSON.stringify({ error: { message: "Incorrect API key provided" } }), {
    status: 401,
    headers: { "Content-Type": "application/json" },
  });
}

const owner = () => env.AGENT.getByName("owner");

/** The object that hosts a session: its home, named by the public id `owner` minted. */
const home = (publicId: string) => env.AGENT.getByName(sessionObjectNameOf(publicId));

function stored(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get(key));
}

/** The runtime's key-value calls on `owner`'s storage, from here until the spies are restored. */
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

/** How many times a session's transcript carries `needle`, read through a fresh stub each time. */
async function occurrences(object: string, id: string, needle: string) {
  const text = JSON.stringify(await env.AGENT.getByName(object).transcript(id));

  return text.split(needle).length - 1;
}

/** A secret that reaches this Worker only through `owner`'s storage. */
const SECRET = "s3cret-mcp-token-xyz";

/** The message a throwing call answered with, or undefined when it answered. */
async function refusal(call: Promise<unknown>) {
  try {
    await call;

    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** A session `owner` created, as the composer would. */
async function createSession() {
  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error("owner could not create a session");

  return created.id;
}

/** A child spawned through an object's own spawn boundary (Agent.spawnChild). */
async function spawnFrom(stub: DurableObjectStub<Agent>, parent: string, content: string) {
  const spawned = await stub.spawnChild(parent, { content, requestId: crypto.randomUUID() });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned;
}

/** A worker `owner` spawned into its own object, behind the setting. */
async function remoteWorker(content = "Do the worker's thing") {
  await owner().setSessionObjects(true);

  const parent = await createSession();
  const spawned = await spawnFrom(owner(), parent, content);

  return { parent, publicId: spawned.id, stub: home(spawned.id) };
}

/** A worker of that worker: a grandchild, spawned from the session object that hosts the parent. */
async function grandchild(worker: Awaited<ReturnType<typeof remoteWorker>>, content: string) {
  return spawnFrom(worker.stub, worker.publicId, content);
}

/** Whether a session object's one conversation is working, read in that object. */
function working(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) return false;

    return agent["harness"].commit((tx) => isWorking(tx, adopted.conversation), BACKGROUND_CONTEXT);
  });
}

/** Register a `session_turn` wait the way the `wait_for` tool does, in the object that holds it. */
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

/** The sessions one object's session spawned, read in that object's own registry. */
function registryOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${name} hosts no session`);

    return agent["harness"].snapshot(Children, adopted.conversation, BACKGROUND_CONTEXT);
  });
}

/** A remote child's report, through the same call its `send_to_session` tool makes. */ function reportFrom(
  name: string,
  parentPublicId: string,
  message: string,
  deliveryId: string,
) {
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

  // The owner is the only object with a credential: a session object reaches it through
  // OwnerServices, never by keeping a copy.
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      // Outlives the test, so no OAuth refresh (which would need a write) is attempted.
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

  // A public id, never a conversation id: it is the only name the child has outside its object.
  expect(grand.id).not.toMatch(/^\d+$/);

  // The grandchild has an object of its own, which adopted it.
  expect(await stored(sessionObjectNameOf(grand.id), "session-home:adopted")).toMatchObject({
    publicId: grand.id,
  });

  // `owner` keeps the directory: where the grandchild lives, and that its parent is the worker —
  // named by the worker's public id, because the worker is not a conversation `owner` hosts.
  expect(await stored("owner", `home:${grand.id}`)).toBe(sessionObjectNameOf(grand.id));
  expect(await stored("owner", `child-parent:${grand.id}`)).toBe(worker.publicId);

  const claims = await runInDurableObject(owner(), async (_, state) => [
    ...(await state.storage.list({ prefix: `spawn:${worker.publicId}:` })).keys(),
  ]);

  expect(claims).toHaveLength(1);

  // The parent's registry lives in the parent's object, by public id.
  const listed = await worker.stub.children(worker.publicId);

  expect(listed?.children.map((child) => child.id)).toEqual([grand.id]);

  // The parent keeps the edge `reach` reads, so it names its child in one key read.
  expect(await stored(sessionObjectNameOf(worker.publicId), `child-parent:${grand.id}`)).toBe(
    worker.publicId,
  );

  expect(await owner().homeOf(grand.id)).toBe(sessionObjectNameOf(grand.id));
}, 60_000);

it("publishes a grandchild's row only once the remote parent's registry holds it", async () => {
  mockFetch(async () => answer("Ran once"));

  await owner().setSessionObjects(true);

  const worker = await remoteWorker();

  // Publication is the last spawn step: the child restarts before writing its begun mark, so the
  // spawn reports the failure with the parent's registry already holding the child.
  const published = vi
    .spyOn(Agent.prototype, "published")
    .mockRejectedValueOnce(new Error("the child restarted before its begun mark"));

  await expect(grandchild(worker, "Do the grandchild's thing")).rejects.toThrow();

  published.mockRestore();

  const listed = await worker.stub.children(worker.publicId);
  const publicId = listed?.children[0]?.id ?? "";

  expect(publicId).not.toBe("");

  // The registry that makes the row cancellable lives in the parent's object, so `owner` relays
  // the question there: true for the child the parent committed, false for one it never saw.
  expect(await owner().recordsChild(publicId)).toBe(true);
  expect(await owner().recordsChild(mintPublicId())).toBe(false);

  // While it is unpublished nothing is pushed: a row nobody could cancel must not appear.
  expect(await owner().remoteFact(publicId)).toBeUndefined();

  // The child repairs the publication itself, from the relayed answer. Here the only path that can
  // run it is the end of its first turn: the object is not restarted, and nothing reads its status,
  // so the start-up and status-read repairs cannot have fired.
  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 20_000 })
    .toBe(true);

  expect(await stored("owner", `remote-facts:${publicId}`)).toMatchObject({ publicId });
}, 60_000);

it("keeps a grandchild hidden when the remote parent never recorded it", async () => {
  mockFetch(async () => answer("Ran unrecorded"));

  await owner().setSessionObjects(true);

  const worker = await remoteWorker();

  // `owner`'s create alone: the home and the edge are recorded, the parent's registry is not (that
  // commit is the parent object's, one step later). This is the begun-but-unrecorded child.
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

  // No row, and the child's own repair asks the parent's registry — which does not hold it.
  expect(await owner().recordsChild(created.publicId)).toBe(false);

  // Publishing it is refused at the boundary rather than answered as success — the call a session
  // object's `publish` forward makes — so a begun child nobody can cancel never appears.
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

  // Archiving a remote session writes its flag in its own object (#310), which is where the
  // refusal is decided: `owner` only forwards the relayed call there.
  await home(grand.id).archiveSession(grand.id, true);

  const automated = await owner().remoteChildDeliver(worker.publicId, grand.id, {
    requestId: crypto.randomUUID(),
    content: "Please review this pull request",
    automated: true,
  });

  expect(automated).toMatchObject({ ok: false, permanent: true });
  expect(JSON.stringify(automated)).toContain("archived");

  // An ordinary message is what a stopped session still takes, exactly as on main.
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

  // The same report a local child's parent receives, with the server's evidence block.
  const transcript = JSON.stringify(await worker.stub.transcript(worker.publicId));

  expect(transcript).toContain("The thing is done");
  expect(transcript).toContain("reported back with send_to_session");

  // The parent recorded when it last heard from the child, in its own registry.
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

    // The worker's own first turn answers; its grandchild's first turn is held, so the wait in the
    // worker's object is registered while the grandchild is still running.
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

  // Its turn ends in its own object; the push that says so reaches `owner`, which relays it to the
  // object that holds the wait — the parent's own.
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

    // The worker's own turn answers; its grandchild's fails without reporting back.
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

  // A second delivery of the same run — a retried notice — adds nothing: the parent's own registry
  // holds the mark, and the request id would drop it anyway.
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

  // A secret only `owner` holds, as an MCP header value is. The receiving parent borrows the list
  // (#306) and redacts at its own write, so a worker's staler copy cannot put it in the transcript.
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

  // A second parent, for the run that fails before it reports: a report inside the grace window
  // suppresses the failed-run notice, which is a different rule under test here.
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
    // The stored entry, read raw: `transcript()` redacts on read, so asking it would pass even if
    // nothing had been masked on the way in.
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

    // The worker's first turn answers; the grandchild's first turn and the worker's follow-up are
    // held, so both objects are running when the tree is cancelled. The hold ends when the run is
    // stopped — the harness aborts the request, as it would abort a real one — and on its own after
    // a while, so a regression fails an assertion rather than the clock.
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

  // Both runs stop: the worker's own work first, then the session under it, which runs in an
  // object of its own and stops the sessions under it in turn.
  await expect
    .poll(() => working(sessionObjectNameOf(worker.publicId)), { timeout: 20_000 })
    .toBe(false);

  await expect.poll(() => working(sessionObjectNameOf(grand.id)), { timeout: 20_000 }).toBe(false);
}, 90_000);

it("cancels a worker that had ended its turn and was waiting on its own child", async () => {
  let calls = 0;

  mockFetch(async (_input, init) => {
    calls += 1;

    // The worker's own first turn answers; its grandchild's first turn is held, so the worker has
    // ended its turn and is waiting on a child that is still running.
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

  // The wait was the only thing this worker had left to run, and it counts as something to cancel.
  expect(cancelled).toContain("Cancelled task");

  const current = await runInDurableObject(home(worker.publicId), async (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error("no adoption");

    return agent["ciWaiter"].current(adopted.conversation);
  });

  // The wait is gone, so the turn end this cancel handed down cannot wake it back up.
  expect(current).toBeUndefined();
  expect(
    await occurrences(sessionObjectNameOf(worker.publicId), worker.publicId, "[Session wait "),
  ).toBe(0);
  expect(await working(sessionObjectNameOf(worker.publicId))).toBe(false);
}, 60_000);

it("refuses a cross-repository spawn it cannot resolve, and registers nothing", async () => {
  mockFetch(async () => answer("Noted"));

  const worker = await remoteWorker();

  // No GitHub App is installed in this test Worker, so a spawn into another repository is refused
  // by the App's own resolution. What the test proves is the refusal path: the spawn reaches the
  // resolution and names the repository, and the attempt leaves no claim and no child. The success
  // path — an App answering with a canonical name — needs a live installation and is not exercised.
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
  mockFetch(async () => answer("Noted"));

  const worker = await remoteWorker();
  const grand = await grandchild(worker, "Report before the edge");

  // The window: `owner` created and began the child, and the parent was evicted before it wrote its
  // own copy of the edge. Without the fallback this child could never report again.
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

  // The edge is back, written by the object that accepted the report.
  expect(await stored(sessionObjectNameOf(worker.publicId), `child-parent:${grand.id}`)).toBe(
    worker.publicId,
  );

  // And the retry of the same report is still one report, now on the normal path.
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

  // A second session object, which spawned nothing: `owner` refuses to forward its claim about the
  // worker's child, and the parent's own inbox refuses a report that is not from its child.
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

  // A status read has no refusal shape, so it throws the same sentence instead.
  expect(await refusal(owner().remoteChildStatus(other.publicId, stranger.id, 1))).toContain(
    "was not spawned by",
  );

  // The receiving session checks its own edge too, for a caller that skips that check.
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

  // A secret only `owner` holds, as an MCP header value is: the spawning session borrows the list
  // (#306) and `Coordination` redacts the title with it before the child is begun (#318).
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

  // The title the child's own object recorded when it began the session.
  const title = await runInDurableObject(home(spawned.id), async (agent, state) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error("the child adopted no conversation");

    return (await state.storage.get<{ title?: string }>(`session-meta:${adopted.conversation}`))
      ?.title;
  });

  expect(title).toContain("[redacted]");
  expect(title).not.toContain(SECRET);

  // And the copy the parent's own registry holds.
  expect(JSON.stringify(await registryOf(sessionObjectNameOf(worker.publicId)))).not.toContain(
    SECRET,
  );
}, 60_000);

it("walks a grandchild's dolly origin through the edges it was spawned under", async () => {
  mockFetch(async () => answer("Noted"));

  const worker = await remoteWorker();
  const grand = await grandchild(worker, "Read the sessions");

  // The grandchild's parent is a session in an object of its own, so `owner` follows two
  // `child-parent:` records — the worker's and the worker's own — to reach the root session, which
  // is what the local rule reads the origin from. Without the walk the answer is an unknown origin.
  const allowed = await owner().selfQueryFor({
    caller: grand.id,
    request: { action: "list_sessions" },
  });

  expect(allowed).toMatchObject({ ok: true });

  // An id `owner` never spawned has no edge and no origin, and is refused as it always was.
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

  // A chain of six hosted parents, each naming the next, ending at the root conversation: one hop
  // more than the walk follows.
  const hops = Array.from({ length: 6 }, () => mintPublicId());

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put(`child-parent:${hops[0]}`, String(conversation));

    for (let index = 1; index < hops.length; index += 1)
      await state.storage.put(`child-parent:${hops[index]}`, hops[index - 1]);
  });

  // One hop to the same root is inside the walk and is allowed, so the bound is what refuses the
  // long chain rather than the origin rule.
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

  // A real chain with one hop deleted fails closed the same way: the worker is a session `owner`
  // spawned, and without its record the grandchild's walk has nowhere to go.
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

  // The setting decides where sessions that start in `owner` go. This worker already lives in an
  // object of its own, and `owner`'s records say so, so switching the setting off strands nothing:
  // the tree it is in keeps working and keeps spawning.
  expect(await owner().setSessionObjects(false)).toMatchObject({ enabled: false });

  const child = await worker.stub.spawnChild(worker.publicId, {
    content: "Still allowed",
    requestId: crypto.randomUUID(),
  });

  if (!child || "error" in child) throw new Error(`spawn refused: ${JSON.stringify(child)}`);

  // Its child is created in an object of its own too, whatever the setting says now.
  expect(await stored("owner", homeKey(child.id))).toBe(sessionObjectNameOf(child.id));

  // Recorded where the spawn put it: the edge in the parent's own object, the registry entry the
  // parent's list reads, and the row the child published to `owner`.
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

  // And `owner`'s list nests it under the parent that spawned it.
  const listed = (await owner().sessions()).find((row) => row.id === child.id);

  expect(listed).toMatchObject({ id: child.id, parentId: worker.publicId });
}, 60_000);

it("adds no storage operation to a spawn from a session owner hosts", async () => {
  // A model call that never answers: the child's first turn stops at its request, so nothing after
  // that point writes and the counts below are the spawn's own operations.
  mockFetch(() => new Promise<Response>(() => {}));

  // Warm `owner` first: the model catalogue, the worker settings and the spawning session's own
  // records are read once, and this test is about the spawn path alone.
  const parent = await createSession();

  expect(await owner().setSessionObjects(false)).toMatchObject({ enabled: false });

  await spawnFrom(owner(), parent, "Warm up");

  const spies = await countStorage();

  const spawned = await spawnFrom(owner(), parent, "Counted spawn");

  // Measured on main (0a1d360) with this same warm-up and the same stalled model call: 25 gets,
  // 3 puts, 0 lists and 0 deletes. A spawn from a session `owner` hosts is the local path it always
  // was — this change reads and writes nothing on it (the setting is still consulted here, and only
  // here).
  expect({
    get: spies.get.mock.calls.length,
    put: spies.put.mock.calls.length,
    list: spies.list.mock.calls.length,
    delete: spies.delete.mock.calls.length,
  }).toEqual({ get: 25, put: 3, list: 0, delete: 0 });

  // And the spawn is the ordinary local one: a conversation in `owner`, with no home and no spawn
  // claim naming it — the setting decides where a session that starts here goes, and nothing about
  // a session already in an object of its own reaches this path.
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

  // A spawned worker records a parent (`child-parent:`) and no origin, so a `depth: 0` naming it is
  // a session object claiming to be a top of a tree it is not.
  expect(await owner().createChildForSessionObject(input)).toMatchObject({
    error: expect.stringContaining("at least one hop"),
  });

  // And its records settle exactly one hop, so a create that claims to be two hops out is refused
  // rather than given a child that records three and cannot delegate: `owner` decides the depth.
  expect(
    await owner().createChildForSessionObject({
      ...input,
      depth: 2,
      spawnKey: crypto.randomUUID(),
    }),
  ).toMatchObject({ error: expect.stringContaining("is recorded at 1") });

  // The same for a homed id `owner` has neither record for: a home alone is not evidence of a
  // session at the top, only a session object's address.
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

  // A session `owner` hosts itself has no home, so nothing can spawn under its name from a session
  // object — even when a create carries a plausible depth.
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

  // top → worker → grandchild is the whole depth a spawn chain may have, so the grandchild — two
  // hops from a human-created session — may not delegate further.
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

  // One child, however many times the call is repeated.
  const listed = await worker.stub.children(worker.publicId);

  expect(listed?.children.map((child) => child.id)).toEqual([first.id]);

  // The same key with a different task is refused, by the parent's registry and by owner's claim.
  const different = await worker.stub.spawnChild(worker.publicId, {
    content: "Do something else",
    requestId,
  });

  expect(different).toMatchObject({
    error: "requestId already used with different content or model",
  });

  // A retry after both objects restart still finds the same child, and creates no second one.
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

  // Owner, the parent and the child all lose their instances: the wait is stored in the parent's
  // object, and the child's own alarm is what restarts it and resumes the run.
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

it("leaves a local parent's spawn, report and wait exactly as they were", async () => {
  mockFetch(async () => answer("Noted"));

  // The setting stays off: nothing about the remote path runs.
  const parent = await createSession();
  const child = await spawnFrom(owner(), parent, "A local child");

  expect(child.id).toMatch(/^\d+$/);
  expect(await owner().sessionObjects()).toEqual({ enabled: false });

  // A local child's report reaches its parent through the same in-process commit as ever: it is a
  // conversation in the same object, so `owner.childReport` — the RPC a session object uses — is
  // not its path, and the report is submitted as `Coordination.send` always did.
  const reported = await runInDurableObject(owner(), async (agent) => {
    // SAFETY: a local child's id is its conversation id in this object, decimal-encoded.
    return Effect.runPromise(
      agent["coordination"].send(Number(child.id) as never, {
        // `reach` resolves the parent by the alias `owner` wrote for it, as the tool's call does.
        id: parent,
        message: "Local report",
        deliveryId: "report-local",
      }),
    );
  });

  expect(reported).toMatchObject({ ok: true });

  // The parent's registry records when the worker last reported, in the same commit as the report
  // itself: the one fact a report leaves that no harness schedule can delay.
  const registry = await runInDurableObject(owner(), async (agent) => {
    const conversation = await agent["ctx"].storage.get<number>(`session:${parent}`);

    // SAFETY: the alias `owner` wrote for the session it created is a Pi conversation id.
    return agent["harness"].snapshot(Children, conversation as never, BACKGROUND_CONTEXT);
  });

  expect(Object.values(registry?.children ?? {})[0]?.lastReportAt).toBeGreaterThan(0);

  // Nothing of the remote path was written for it.
  expect(await stored("owner", `home:${child.id}`)).toBeUndefined();
  expect(await stored("owner", `child-parent:${child.id}`)).toBeUndefined();
}, 60_000);
