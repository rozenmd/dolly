import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { mockFetch } from "./titles";
import { sessionObjectNameOf } from "./session-id";
import { mintObjectSessionId, mintPublicId } from "../src/session-id";
import { GitHubThreads } from "../src/github-inbox";
import { Children } from "../src/coordination";
import { Agent } from "../src/agent";

const ACCESS = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const MODEL = "gpt-6-luna";

const WAKE = "[Session wait ";

const owner = () => env.AGENT.getByName("owner");

const home = (publicId: string) => env.AGENT.getByName(sessionObjectNameOf(publicId));

function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

function keys(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);
}

function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_homed_wait",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_homed_wait", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_homed_wait",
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

async function webSessionInOwner(workspace?: { repository: string }) {
  await owner().setSessionObjects(false);

  const created = await owner().createSession(workspace === undefined ? {} : { workspace });

  if (!("id" in created)) throw new Error(`owner refused the start: ${JSON.stringify(created)}`);

  const conversation = await stored<ConversationId>("owner", `session:${created.id}`);

  if (conversation === undefined) throw new Error(`owner hosts no session ${created.id}`);

  return { publicId: created.id, conversation };
}

async function webSessionInObject(workspace?: { repository: string }) {
  await owner().setSessionObjects(false, undefined, { web: true });

  const input = { model: MODEL, requestId: crypto.randomUUID() };

  const created = await owner().createWebSession(
    workspace === undefined ? input : { ...input, workspace },
  );

  if ("error" in created) throw new Error(`the web creation was refused: ${created.error}`);

  return created.publicId;
}

async function workerInObject(
  parentPublicId: string,
  request: { mode?: "ask" | "code" | "scratch" } = {},
) {
  await owner().setSessionObjects(true);

  const spawned = await owner().spawnChild(parentPublicId, {
    content: "Do the worker's thing",
    requestId: crypto.randomUUID(),
    ...(request.mode !== undefined && { mode: request.mode }),
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned.id;
}

function adoptedConversation(publicId: string) {
  return runInDurableObject(home(publicId), (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${publicId} adopted no conversation`);

    return adopted.conversation;
  });
}

const stateOf = (publicId: string) =>
  home(publicId)
    .status(1, true)
    .then((status) => status.state)
    .catch(() => "unreadable");

async function occurrences(name: string, id: string, needle: string) {
  const text = JSON.stringify(
    await runInDurableObject(env.AGENT.getByName(name), (agent) => agent.transcript(id)),
  );

  return text.split(needle).length - 1;
}

function waitIn(
  name: string,
  caller: ConversationId,
  input: { session_id?: string; session_ids?: string[]; timeout_minutes?: number },
) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) =>
    agent["ciWaiter"].waitFor(
      caller,
      { kind: "session_turn" as const, ...input },
      BACKGROUND_CONTEXT,
    ),
  );
}

const unknownSession = (id: string) => `No task/session with id \`${id}\`.`;

async function unpublish(publicId: string) {
  await runInDurableObject(home(publicId), async (agent, state) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${publicId} adopted no session`);

    agent["adopted"] = { ...adopted, begun: false };
    await state.storage.put("session-home:adopted", { ...adopted, begun: false });
  });
}

async function registrationOf(target: string, waiter: string) {
  const stored_ = await stored<Record<string, { deadline: number; token: string }>>(
    sessionObjectNameOf(target),
    "waiters",
  );

  return stored_?.[waiter];
}

const notReachable = (id: string) => `\`${id}\` is not a task this session spawned or its parent.`;

async function startHostedTurn(publicId: string, content: string) {
  const started = await owner().prompt(publicId, content, crypto.randomUUID());

  if (!started || "error" in started)
    throw new Error(`owner refused the prompt: ${JSON.stringify(started)}`);
}

async function hostedRead(waiter: string, caller: ConversationId, target: string) {
  return runInDurableObject(home(waiter), (agent) =>
    Effect.runPromise(agent["coordination"].status(caller, target)),
  );
}

async function hostedState(waiter: string, caller: ConversationId, target: string) {
  const read = await hostedRead(waiter, caller, target);

  return read.ok ? read.state : `refused: ${read.error}`;
}

function cancelIn(name: string, caller: ConversationId, id: string) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) =>
    Effect.runPromise(agent["coordination"].cancel(caller, id)),
  );
}

async function recordSpawnedBy(parentPublicId: string, childPublicId: string) {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(`child-parent:${childPublicId}`, parentPublicId),
  );
}

function counted(spies: {
  get: { mock: { calls: readonly unknown[][] } };
  put: { mock: { calls: readonly unknown[][] } };
  list: { mock: { calls: readonly unknown[][] } };
  delete: { mock: { calls: readonly unknown[][] } };
}) {
  return {
    get: spies.get.mock.calls.length,
    put: spies.put.mock.calls.length,
    list: spies.list.mock.calls.length,
    delete: spies.delete.mock.calls.length,
  };
}

const selfWait = "A session can't wait for its own turn to end";

function countStorage(name = "owner") {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => {
    const spies = {
      get: vi.spyOn(state.storage, "get"),
      put: vi.spyOn(state.storage, "put"),
      list: vi.spyOn(state.storage, "list"),
      delete: vi.spyOn(state.storage, "delete"),
    };

    for (const spy of Object.values(spies)) spy.mockClear();

    return spies;
  });
}

function snapshotName(call: readonly unknown[]) {
  // SAFETY: every `snapshot` call the spy sees is `snapshot(Doc, …)`, and every document class this
  // build defines is a named class; anything else reads as no document.
  const [document] = call as readonly [{ name?: string }?];

  return String(document?.name ?? "");
}

function getKeys(call: readonly unknown[]): string[] {
  const [first] = call;

  return Array.isArray(first) ? first.map(String) : [String(first)];
}

function holdTurns(text: string) {
  let release!: () => void;

  const holding = new Promise<void>((resolve) => {
    release = resolve;
  });

  mockFetch(async () => {
    await holding;

    return answer(text);
  });

  return release;
}

async function startTurn(publicId: string) {
  expect(await home(publicId).deliver({ requestId: crypto.randomUUID(), content: "Work" })).toEqual(
    {
      ok: true,
    },
  );

  await expect.poll(() => stateOf(publicId), { timeout: 30_000 }).toBe("running");
}

beforeEach(async () => {
  await reset();

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access: ACCESS,
      refresh: "test-refresh",
                                                                                        
      expires: Date.now() + 30 * 86_400_000,
    });
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("wakes a wait owner holds on a session in its own object, and stores it there", async () => {
  const release = holdTurns("The target finished its turn");

  const waiter = await webSessionInOwner();
  const target = await webSessionInObject();

  await startTurn(target);

  const waited = await waitIn("owner", waiter.conversation, { session_id: target });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  expect(waited.waiting_on).toContain(target);
  expect(waited.now).toContain("finishes its turn");

  expect(await stored(sessionObjectNameOf(target), "waiters")).toEqual({
    [String(waiter.conversation)]: { deadline: expect.any(Number), token: expect.any(String) },
  });
  expect(await keys("owner")).not.toContain("waiters");
  expect(await keys(sessionObjectNameOf(target))).toContain("waiters");

  release();

  await expect.poll(() => occurrences("owner", waiter.publicId, WAKE), { timeout: 30_000 }).toBe(1);

  const transcript = JSON.stringify(await owner().transcript(waiter.publicId));

  expect(transcript).toContain(target);
  expect(transcript).toContain("The target finished its turn");

  await expect
    .poll(async () => await stored(sessionObjectNameOf(target), "waiters"), { timeout: 10_000 })
    .toEqual({});
}, 90_000);

it("wakes a wait a session in its own object holds, through owner's records", async () => {
  const release = holdTurns("The other object's turn ended");

  const waiter = await webSessionInObject();
  const target = await webSessionInObject();
  const conversation = await adoptedConversation(waiter);

  await startTurn(target);

  const asked = vi.spyOn(Agent.prototype, "waitFrom");

  const waited = await waitIn(sessionObjectNameOf(waiter), conversation, { session_id: target });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  expect(asked).toHaveBeenCalledWith(
    waiter,
    target,
    { deadlineAt: expect.any(Number), token: expect.any(String) },
    false,
  );
  expect(await stored(sessionObjectNameOf(target), "waiters")).toEqual({
    [waiter]: { deadline: expect.any(Number), token: expect.any(String) },
  });
  expect(await keys(sessionObjectNameOf(waiter))).not.toContain("waiters");

  release();

  await expect
    .poll(() => occurrences(sessionObjectNameOf(waiter), waiter, WAKE), { timeout: 30_000 })
    .toBe(1);

  expect(JSON.stringify(await home(waiter).transcript(waiter))).toContain(
    "The other object's turn ended",
  );
}, 90_000);

it("wakes a wait on an already idle target at once, and names idle ones when several are watched", async () => {
  mockFetch(async () => answer("Nothing left to do"));

  const waiter = await webSessionInOwner();
  const idle = await webSessionInObject();

  await expect.poll(() => stateOf(idle), { timeout: 30_000 }).toBe("idle");

  const atOnce = await waitIn("owner", waiter.conversation, { session_id: idle });

  if (!("id" in atOnce)) throw new Error(`wait refused: ${JSON.stringify(atOnce)}`);

  expect(atOnce.now).toContain("right away");

  await expect.poll(() => occurrences("owner", waiter.publicId, WAKE), { timeout: 20_000 }).toBe(1);

  const release = holdTurns("The running one stopped");
  const running = await webSessionInObject();
  const second = await webSessionInOwner();

  await startTurn(running);

  const several = await waitIn("owner", second.conversation, {
    session_ids: [idle, running],
  });

  if (!("id" in several)) throw new Error(`wait refused: ${JSON.stringify(several)}`);

  expect(several.idle).toEqual([idle]);
  expect(several.waiting_on).toContain(running);

  release();

  await expect.poll(() => occurrences("owner", second.publicId, WAKE), { timeout: 30_000 }).toBe(1);
}, 120_000);

it("times a wait on a target in its own object out, in the wake the timeout always writes", async () => {
                                                                                       
  holdTurns("Never arrives");

  const waiter = await webSessionInOwner();
  const target = await webSessionInObject();

  await startTurn(target);

  const waited = await waitIn("owner", waiter.conversation, {
    session_id: target,
                                                                                
    timeout_minutes: 0.02,
  });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  await expect.poll(() => occurrences("owner", waiter.publicId, WAKE), { timeout: 20_000 }).toBe(1);

  expect(JSON.stringify(await owner().transcript(waiter.publicId))).toContain(
    "still running when the wait timed out",
  );

  const bounded = await waitIn("owner", waiter.conversation, {
    session_id: target,
    timeout_minutes: 100_000,
  });

  if (!("id" in bounded)) throw new Error(`wait refused: ${JSON.stringify(bounded)}`);

  const left = Date.parse(bounded.timeout) - Date.now();

  expect(left).toBeLessThanOrEqual(24 * 60 * 60_000 + 60_000);
}, 120_000);

it("completes a wait whose wake never arrived from its own re-check", async () => {
  const release = holdTurns("Finished while nobody was listening");

  const waiter = await webSessionInObject();
  const target = await webSessionInObject();
  const conversation = await adoptedConversation(waiter);

  await startTurn(target);

  const waited = await waitIn(sessionObjectNameOf(waiter), conversation, { session_id: target });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  vi.spyOn(Agent.prototype, "waitedTurnEnded").mockRejectedValue(
    new Error('The RPC receiver does not implement the method "waitedTurnEnded".'),
  );

  release();

  await expect
    .poll(() => occurrences(sessionObjectNameOf(waiter), waiter, WAKE), { timeout: 60_000 })
    .toBe(1);

  const transcript = JSON.stringify(await home(waiter).transcript(waiter));

  expect(transcript).toContain("Finished while nobody was listening");
  expect(transcript).toContain("idle");
}, 120_000);

it("refuses a self-wait, a stranger and a read-only caller exactly as task_status does", async () => {
  const target = await webSessionInObject();

  const rooted = await webSessionInOwner({ repository: "octo/app" });

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      (await tx.doc(GitHubThreads)).threads["octo/app#9"] = {
        id: rooted.conversation,
        events: {},
      };
    }, BACKGROUND_CONTEXT);
  });

  const stranger = await workerInObject(rooted.publicId);
  const conversation = await adoptedConversation(stranger);

  const refused = await waitIn(sessionObjectNameOf(stranger), conversation, { session_id: target });

  expect(refused).toEqual({ error: notReachable(target) });

  expect(
    await runInDurableObject(home(stranger), (agent) =>
      Effect.runPromise(agent["coordination"].status(conversation, target)),
    ),
  ).toEqual({ ok: false, error: notReachable(target) });

  const parent = await webSessionInObject({ repository: "octo/app" });

  const spawned = await runInDurableObject(home(parent), (agent) =>
    agent["spawnChild"](parent, {
      content: "Read only, please",
      requestId: crypto.randomUUID(),
      mode: "ask",
    }),
  );

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  const child = spawned.id;
  const childConversation = await adoptedConversation(child);

  expect(
    await runInDurableObject(home(child), (agent) => agent["isReadOnly"](childConversation)),
  ).toBe(true);

  const allowed = await waitIn(sessionObjectNameOf(child), childConversation, {
    session_id: parent,
  });

  if (!("id" in allowed)) throw new Error(`wait refused: ${JSON.stringify(allowed)}`);

  expect(allowed.waiting_on).toContain(parent);

  expect(
    await waitIn(sessionObjectNameOf(child), childConversation, { session_id: target }),
  ).toEqual({ error: notReachable(target) });

  expect(
    await waitIn(sessionObjectNameOf(stranger), conversation, { session_id: stranger }),
  ).toEqual({ error: selfWait });

  const hosted = await webSessionInOwner();

  expect(await waitIn("owner", hosted.conversation, { session_id: hosted.publicId })).toEqual({
    error: notReachable(hosted.publicId),
  });

  const unknown = mintObjectSessionId();

  expect(
    await waitIn(sessionObjectNameOf(stranger), conversation, { session_id: unknown }),
  ).toEqual({ error: unknownSession(unknown) });
}, 150_000);

it("waits on a session owner hosts from a session in its own object, napping through owner's records", async () => {
  const release = holdTurns("The hosted session finished its turn");

  const waiter = await webSessionInObject();
  const conversation = await adoptedConversation(waiter);

  const target = await webSessionInOwner();

  await startHostedTurn(target.publicId, "Work on the hosted thing");

  await expect
    .poll(() => hostedState(waiter, conversation, target.publicId), { timeout: 30_000 })
    .toBe("running");

  const asked = vi.spyOn(Agent.prototype, "waitFrom");

  const waited = await waitIn(sessionObjectNameOf(waiter), conversation, {
    session_id: target.publicId,
  });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  expect(asked).toHaveBeenCalledWith(
    waiter,
    target.publicId,
    { deadlineAt: expect.any(Number), token: expect.any(String) },
    false,
  );
  expect(waited.waiting_on).toContain(target.publicId);
  expect(waited.now).toContain("finishes its turn");

  expect(await keys("owner")).not.toContain("waiters");
  expect(await stored("owner", "waiters")).toBeUndefined();

  release();

  await expect
    .poll(() => occurrences(sessionObjectNameOf(waiter), waiter, WAKE), { timeout: 90_000 })
    .toBe(1);

  expect(JSON.stringify(await home(waiter).transcript(waiter))).toContain(
    "The hosted session finished its turn",
  );

  expect(await stored("owner", "waiters")).toBeUndefined();
}, 180_000);

it("wakes a wait on a session owner hosts that is already idle, at once", async () => {
  mockFetch(async () => answer("Nothing left to do"));

  const waiter = await webSessionInObject();
  const conversation = await adoptedConversation(waiter);
  const target = await webSessionInOwner();

  await startHostedTurn(target.publicId, "A turn that already finished");

  await expect
    .poll(() => hostedState(waiter, conversation, target.publicId), { timeout: 30_000 })
    .toBe("done");

  const waited = await waitIn(sessionObjectNameOf(waiter), conversation, {
    session_id: target.publicId,
  });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  expect(waited.now).toContain("right away");

  await expect
    .poll(() => occurrences(sessionObjectNameOf(waiter), waiter, WAKE), { timeout: 20_000 })
    .toBe(1);

  expect(JSON.stringify(await home(waiter).transcript(waiter))).toContain("Nothing left to do");
}, 120_000);

it("times a wait on a session owner hosts out, in the wake the timeout always writes", async () => {
                                                                                       
  holdTurns("Never arrives");

  const waiter = await webSessionInObject();
  const conversation = await adoptedConversation(waiter);
  const target = await webSessionInOwner();

  await startHostedTurn(target.publicId, "A turn that never ends");

  await expect
    .poll(() => hostedState(waiter, conversation, target.publicId), { timeout: 30_000 })
    .toBe("running");

  const waited = await waitIn(sessionObjectNameOf(waiter), conversation, {
    session_id: target.publicId,
                                                                                
    timeout_minutes: 0.02,
  });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  await expect
    .poll(() => occurrences(sessionObjectNameOf(waiter), waiter, WAKE), { timeout: 30_000 })
    .toBe(1);

  expect(JSON.stringify(await home(waiter).transcript(waiter))).toContain(
    "still running when the wait timed out",
  );
}, 150_000);

it("wakes a waiter on a hosted turn the owner stopped as cancelled", async () => {

  mockFetch(async (_, init) => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;

    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        controller = stream;

        const send = (event: string, data: string) =>
          stream.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${data}\n\n`));

        send(
          "response.created",
          JSON.stringify({
            type: "response.created",
            response: { id: "resp_stalled", status: "in_progress", output: [] },
          }),
        );
        send(
          "response.output_item.added",
          JSON.stringify({
            type: "response.output_item.added",
            output_index: 0,
            item: {
              type: "message",
              id: "msg_stalled",
              role: "assistant",
              status: "in_progress",
              content: [],
            },
          }),
        );
        send(
          "response.output_text.delta",
          JSON.stringify({
            type: "response.output_text.delta",
            item_id: "msg_stalled",
            output_index: 0,
            content_index: 0,
            delta: "The first half of the answer",
          }),
        );
      },
    });

    init?.signal?.addEventListener(
      "abort",
      () => controller.error(new DOMException("Aborted", "AbortError")),
      { once: true },
    );

    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  });

  const caller = await webSessionInObject();
  const conversation = await adoptedConversation(caller);
  const target = await webSessionInOwner();

  await recordSpawnedBy(caller, target.publicId);
  await startHostedTurn(target.publicId, "A turn that will be stopped");

  await expect
    .poll(() => hostedState(caller, conversation, target.publicId), { timeout: 30_000 })
    .toBe("running");

  const waited = await waitIn(sessionObjectNameOf(caller), conversation, {
    session_id: target.publicId,
    timeout_minutes: 5,
  });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  await new Promise((resolve) => setTimeout(resolve, 500));

  expect(await cancelIn(sessionObjectNameOf(caller), conversation, target.publicId)).toBe(
    `Cancelled task \`${target.publicId}\`.`,
  );

  await expect
    .poll(
      () =>
        runInDurableObject(owner(), (agent) =>
          Effect.runPromise(
            agent["coordination"].hostedStatus(target.conversation, target.publicId, 12),
          ),
        ),
      { timeout: 30_000 },
    )
    .toMatchObject({ stopped: "aborted" });

  await expect
    .poll(() => occurrences(sessionObjectNameOf(caller), caller, WAKE), { timeout: 90_000 })
    .toBe(1);

  const transcript = JSON.stringify(await home(caller).transcript(caller));

  expect(transcript).toContain(`Session \`${target.publicId}\` is cancelled.`);
  expect(transcript).toContain("The first half of the answer");
  expect(transcript).not.toContain("idle (turn finished)");
}, 180_000);

it("refuses a wait on a session owner hosts exactly where task_status refuses it", async () => {
  mockFetch(async () => answer("Noted"));

  const target = await webSessionInOwner();

  const rooted = await webSessionInOwner({ repository: "octo/app" });

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      (await tx.doc(GitHubThreads)).threads["octo/app#51"] = {
        id: rooted.conversation,
        events: {},
      };
    }, BACKGROUND_CONTEXT);
  });

  const stranger = await workerInObject(rooted.publicId);
  const conversation = await adoptedConversation(stranger);

  expect(
    await waitIn(sessionObjectNameOf(stranger), conversation, { session_id: target.publicId }),
  ).toEqual({ error: notReachable(target.publicId) });

  expect(
    await runInDurableObject(home(stranger), (agent) =>
      Effect.runPromise(agent["coordination"].status(conversation, target.publicId)),
    ),
  ).toEqual({ ok: false, error: notReachable(target.publicId) });

  const writable = await webSessionInOwner({ repository: "octo/app" });
  const readonly = await workerInObject(writable.publicId, { mode: "ask" });
  const readonlyConversation = await adoptedConversation(readonly);

  expect(
    await waitIn(sessionObjectNameOf(readonly), readonlyConversation, {
      session_id: target.publicId,
    }),
  ).toEqual({ error: notReachable(target.publicId) });

  const release = holdTurns("The parent's turn");
  await startHostedTurn(writable.publicId, "Parent work");

  const allowed = await waitIn(sessionObjectNameOf(readonly), readonlyConversation, {
    session_id: writable.publicId,
  });

  if (!("id" in allowed)) throw new Error(`wait refused: ${JSON.stringify(allowed)}`);

  expect(allowed.waiting_on).toContain(writable.publicId);

  release();

  const unknown = mintPublicId();

  expect(
    await waitIn(sessionObjectNameOf(stranger), conversation, { session_id: unknown }),
  ).toEqual({ error: unknownSession(unknown) });
  expect(await stored("owner", "waiters")).toBeUndefined();

  const spies = await countStorage();

  expect(
    await runInDurableObject(owner(), (agent) =>
      agent.waitFrom(
        stranger,
        String(target.conversation),
        { deadlineAt: Date.now() + 60_000, token: crypto.randomUUID() },
        false,
      ),
    ),
  ).toEqual({ error: unknownSession(String(target.conversation)) });
  expect(counted(spies)).toEqual({ get: 0, put: 0, list: 0, delete: 0 });
}, 180_000);

it("refuses a registration past the target's bound, and prunes expired waiters on the write", async () => {
  mockFetch(async () => answer("Noted"));

  const waiter = await webSessionInOwner();
  const target = await webSessionInObject();

  const release = holdTurns("Noted");

  await startTurn(target);

  const live = Object.fromEntries(
    Array.from({ length: 32 }, (_, index) => [
      `waiter-${index}`,
      { deadline: Date.now() + 600_000, token: `token-${index}` },
    ]),
  );

  await runInDurableObject(home(target), (_, state) => state.storage.put("waiters", live));

  const installed = await waitIn("owner", waiter.conversation, {
    session_id: target,
    timeout_minutes: 5,
  });

  if (!("id" in installed)) throw new Error(`wait refused: ${JSON.stringify(installed)}`);
  expect(await stored(sessionObjectNameOf(target), "waiters")).toEqual(live);

  const expired = Object.fromEntries(
    Array.from({ length: 32 }, (_, index) => [
      `finished-${index}`,
      { deadline: Date.now() - 1_000, token: "gone" },
    ]),
  );

  await runInDurableObject(home(target), (_, state) => state.storage.put("waiters", expired));

  const accepted = await waitIn("owner", waiter.conversation, {
    session_id: target,
    timeout_minutes: 5,
  });

  if (!("id" in accepted)) throw new Error(`wait refused: ${JSON.stringify(accepted)}`);

  expect(await stored(sessionObjectNameOf(target), "waiters")).toEqual({
    [String(waiter.conversation)]: { deadline: expect.any(Number), token: expect.any(String) },
  });

  release();
}, 120_000);

it("wakes a wait on a session that is archived while it waits", async () => {
  const release = holdTurns("Finished, archived or not");

  const waiter = await webSessionInOwner();
  const target = await webSessionInObject();

  await startTurn(target);

  const waited = await waitIn("owner", waiter.conversation, { session_id: target });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  expect(await home(target).archiveSession(target, true)).toEqual({ archived: true });

  release();

  await expect.poll(() => occurrences("owner", waiter.publicId, WAKE), { timeout: 30_000 }).toBe(1);

  expect(JSON.stringify(await owner().transcript(waiter.publicId))).toContain(
    "Finished, archived or not",
  );
}, 90_000);

it("waits on a session in its own object when owner's answer predates `registered`", async () => {
  const release = holdTurns("Finished without a registration answer");

  const waiter = await webSessionInObject();
  const target = await webSessionInObject();
  const conversation = await adoptedConversation(waiter);

  await startTurn(target);

  const original = Agent.prototype.waitFrom;

  vi.spyOn(Agent.prototype, "waitFrom").mockImplementation(async function (
    this: Agent,
    ...args: Parameters<typeof original>
  ) {
    const answer = await original.apply(this, args);

    return "status" in answer ? { status: answer.status } : answer;
  });

  const waited = await waitIn(sessionObjectNameOf(waiter), conversation, { session_id: target });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  expect(waited.waiting_on).toContain(target);
  expect(await stored(sessionObjectNameOf(target), "waiters")).toEqual({
    [waiter]: { deadline: expect.any(Number), token: expect.any(String) },
  });

  release();

  await expect
    .poll(() => occurrences(sessionObjectNameOf(waiter), waiter, WAKE), { timeout: 90_000 })
    .toBe(1);

  expect(JSON.stringify(await home(waiter).transcript(waiter))).toContain(
    "Finished without a registration answer",
  );
}, 180_000);

it("refuses cleanly against an owner and a target one deploy behind", async () => {
  mockFetch(async () => answer("Noted"));

  const waiter = await webSessionInObject();
  const conversation = await adoptedConversation(waiter);
  const target = await webSessionInObject();

  vi.spyOn(Agent.prototype, "waitFrom").mockRejectedValueOnce(
    new Error('The RPC receiver does not implement the method "waitFrom".'),
  );

  expect(await waitIn(sessionObjectNameOf(waiter), conversation, { session_id: target })).toEqual({
    error: unknownSession(target),
  });

  // SAFETY: the point of this mock is an answer this build's type does not describe.
  vi.spyOn(Agent.prototype, "waitFrom").mockResolvedValueOnce({ future: "shape" } as never);

  expect(await waitIn(sessionObjectNameOf(waiter), conversation, { session_id: target })).toEqual({
    error: unknownSession(target),
  });

  const release = holdTurns("Finished without a registration");

  const held = await webSessionInObject();

  await startTurn(held);
  vi.spyOn(Agent.prototype, "registerWaiter").mockRejectedValueOnce(
    new Error('The RPC receiver does not implement the method "registerWaiter".'),
  );

  const waited = await waitIn(sessionObjectNameOf(waiter), conversation, { session_id: held });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  expect(await stored(sessionObjectNameOf(held), "waiters")).toBeUndefined();

  release();

  await expect
    .poll(() => occurrences(sessionObjectNameOf(waiter), waiter, WAKE), { timeout: 60_000 })
    .toBe(1);

  expect(JSON.stringify(await home(waiter).transcript(waiter))).toContain(
    "Finished without a registration",
  );
}, 150_000);

it("adds no read, no write and no call on any path when nothing is homed", async () => {
  mockFetch(async () => answer("Noted"));

  const waiter = await webSessionInOwner();
  const unknown = mintObjectSessionId();

  expect(await stored("owner", "homes:any")).toBeUndefined();

  const asked = vi.spyOn(Agent.prototype, "waitFrom");
  const registered = vi.spyOn(Agent.prototype, "registerWaiter");
  const spies = await countStorage();

  const documents = await runInDurableObject(owner(), (agent) =>
    vi.spyOn(agent["harness"], "snapshot"),
  );

  expect(await waitIn("owner", waiter.conversation, { session_id: unknown })).toEqual({
    error: unknownSession(unknown),
  });

  expect(asked).not.toHaveBeenCalled();
  expect(registered).not.toHaveBeenCalled();
                                                                          
  expect(spies.get.mock.calls.flatMap(getKeys)).not.toContain("waiters");
  expect(spies.put.mock.calls.flatMap((call) => [String(call[0])])).not.toContain("waiters");
  expect(spies.delete.mock.calls.flatMap((call) => [String(call[0])])).not.toContain("waiters");
  expect(spies.put).not.toHaveBeenCalled();
  expect(documents.mock.calls.map((call) => call[0])).not.toContain(undefined);

  const caller = mintObjectSessionId();
  const hostedId = mintPublicId();
  const deadline = { deadlineAt: Date.now() + 60_000, token: crypto.randomUUID() };

  const direct = await countStorage();

  const commits = await runInDurableObject(owner(), (agent) =>
    vi.spyOn(agent["harness"], "commit"),
  );

  const documentsBefore = documents.mock.calls.length;

  expect(
    await runInDurableObject(owner(), (agent) => agent.statusFrom(caller, hostedId, 12, false)),
  ).toEqual({ error: unknownSession(hostedId) });

  expect(
    await runInDurableObject(owner(), (agent) => agent.waitFrom(caller, hostedId, deadline, false)),
  ).toEqual({ error: unknownSession(hostedId) });

  expect(
    await runInDurableObject(owner(), (agent) => agent.cancelFrom(caller, hostedId)),
  ).toBeUndefined();

  expect(counted(direct)).toEqual({ get: 0, put: 0, list: 0, delete: 0 });
  expect(commits).not.toHaveBeenCalled();
  expect(documents.mock.calls.length).toBe(documentsBefore);
  expect(await stored("owner", "waiters")).toBeUndefined();

  const hosted = await webSessionInObject();
  const conversation = await adoptedConversation(hosted);
  const localBefore = asked.mock.calls.length;

  expect(
    await waitIn(sessionObjectNameOf(hosted), conversation, { session_id: "not-a-session" }),
  ).toEqual({ error: unknownSession("not-a-session") });
  expect(asked.mock.calls.length).toBe(localBefore);

  const pushedFacts = await countStorage();

  const pushedDocuments = await runInDurableObject(owner(), (agent) =>
    vi.spyOn(agent["harness"], "snapshot"),
  );

  const parent = await webSessionInOwner();
  const worker = await workerInObject(parent.publicId);

  await expect.poll(() => stateOf(worker), { timeout: 30_000 }).toBe("idle");

  const touching = (keys: readonly string[]) => keys.filter((key) => /wait/i.test(key));

  const ownerKeys = (spy: { mock: { calls: readonly unknown[][] } }) =>
    spy.mock.calls.map((call) => String(call[0]));

  expect(await stored(sessionObjectNameOf(worker), "waiters")).toBeUndefined();

  expect(touching(pushedFacts.get.mock.calls.flatMap(getKeys))).toEqual([]);
  expect(touching(ownerKeys(pushedFacts.put))).toEqual([]);
  expect(touching(ownerKeys(pushedFacts.delete))).toEqual([]);
  expect(touching(pushedDocuments.mock.calls.map(snapshotName))).toEqual([]);

  const hostedSpies = await countStorage(sessionObjectNameOf(hosted));

  const hostedDocuments = await runInDurableObject(home(hosted), (agent) =>
    vi.spyOn(agent["harness"], "snapshot"),
  );

  expect(await home(hosted).deliver({ requestId: crypto.randomUUID(), content: "A turn" })).toEqual(
    {
      ok: true,
    },
  );

  await expect.poll(() => stateOf(hosted), { timeout: 30_000 }).toBe("idle");

  expect(touching(hostedSpies.get.mock.calls.flatMap(getKeys))).toEqual([]);
  expect(touching(ownerKeys(hostedSpies.put))).toEqual([]);
  expect(touching(ownerKeys(hostedSpies.delete))).toEqual([]);
  expect(touching(hostedDocuments.mock.calls.map(snapshotName))).toEqual([]);
  expect(hostedSpies.put).not.toHaveBeenCalledWith("waiters", expect.anything());
}, 180_000);

it("refuses a wait on an unpublished session as task_status does, and writes nothing", async () => {
  const release = holdTurns("Never published");

  const parent = await webSessionInOwner();
  const worker = await workerInObject(parent.publicId, { mode: "ask" });

  await expect.poll(() => stateOf(worker), { timeout: 30_000 }).toBe("running");

  await unpublish(worker);

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const children = await tx.doc(Children, parent.conversation);

      delete children.children[Object.keys(children.children)[0] ?? ""];
    }, BACKGROUND_CONTEXT);
  });

  expect(await owner().recordsChild(worker)).toBe(false);
  expect(await home(worker).status(1, true)).toMatchObject({ published: false });

  const before = await keys(sessionObjectNameOf(worker));

  const peer = await webSessionInOwner();
  const hosted = await webSessionInObject();
  const conversation = await adoptedConversation(hosted);

  for (const [name, caller] of [
    ["owner", peer.conversation],
    [sessionObjectNameOf(hosted), conversation],
  ] as const) {
    expect(await waitIn(name, caller, { session_id: worker })).toEqual({
      error: unknownSession(worker),
    });
  }

  expect(await registrationOf(worker, String(peer.conversation))).toBeUndefined();
  expect(await registrationOf(worker, hosted)).toBeUndefined();
  expect(await keys(sessionObjectNameOf(worker))).toEqual(before);

  release();
}, 120_000);

it("settles a stop and wakes every other recipient when one waiter cannot be reached", async () => {
  const release = holdTurns("The watched turn is over");

  const parent = await webSessionInOwner();
  const target = await workerInObject(parent.publicId, { mode: "ask" });

  await expect.poll(() => stateOf(target), { timeout: 30_000 }).toBe("running");

  const waited = await waitIn("owner", parent.conversation, { session_id: target });

  if (!("id" in waited))
    throw new Error(`the parent's wait was refused: ${JSON.stringify(waited)}`);

  const first = await webSessionInObject();
  const second = await webSessionInObject();
  const firstConversation = await adoptedConversation(first);
  const secondConversation = await adoptedConversation(second);

  for (const [name, caller] of [
    [sessionObjectNameOf(first), firstConversation],
    [sessionObjectNameOf(second), secondConversation],
  ] as const) {
    const installed = await waitIn(name, caller, { session_id: target });

    if (!("id" in installed)) throw new Error(`wait refused: ${JSON.stringify(installed)}`);
  }

  const raced = sessionObjectNameOf(first);
  const original = Agent.prototype.waitedTurnEnded;

  const unreachable = vi.spyOn(Agent.prototype, "waitedTurnEnded").mockImplementation(function (
    this: Agent,
    child: string,
    cutoff?: number,
    token?: string,
  ) {
    if (child === target && this["ctx"].id.name === raced)
      return Promise.reject(new Error('The RPC receiver does not implement "waitedTurnEnded".'));

    return original.call(this, child, cutoff, token);
  });

  release();

  await expect.poll(() => occurrences("owner", parent.publicId, WAKE), { timeout: 30_000 }).toBe(1);

  await expect
    .poll(() => occurrences(sessionObjectNameOf(second), second, WAKE), { timeout: 30_000 })
    .toBe(1);

  await expect
    .poll(async () => await stored(sessionObjectNameOf(target), "waiters"), { timeout: 15_000 })
    .toEqual({});

  expect(unreachable).toHaveBeenCalled();

  await expect
    .poll(() => occurrences(sessionObjectNameOf(first), first, WAKE), { timeout: 30_000 })
    .toBe(1);
}, 150_000);

it("never copies a caller's text into the waiter's transcript on a wake", async () => {
  const release = holdTurns("The real state of the target");

  const waiter = await webSessionInObject();
  const target = await webSessionInObject();
  const conversation = await adoptedConversation(waiter);

  await startTurn(target);

  const installed = await waitIn(sessionObjectNameOf(waiter), conversation, { session_id: target });

  if (!("id" in installed)) throw new Error(`wait refused: ${JSON.stringify(installed)}`);

  const registration = await registrationOf(target, waiter);

  if (registration === undefined) throw new Error("the waiter was not registered in the target");

  const forged = {
    state: "idle",
    tail: ["FORGED TRANSCRIPT LINE"],
    lastAssistant: "FORGED LAST MESSAGE",
    title: "FORGED TITLE",
    evidence: "FORGED EVIDENCE",
  };

  // SAFETY: a caller this build's type does not describe, which is the shape the RPC boundary must
  // read: a payload where the registration token goes.
  const wire: string = forged as never;
  const answered = await home(waiter).waitedTurnEnded(target, Date.now(), wire);

  expect(answered).toEqual({
    ok: false,
    error: "A wake needs the token of the wait it belongs to.",
  });

  const forgedText = [
    "FORGED TRANSCRIPT LINE",
    "FORGED LAST MESSAGE",
    "FORGED TITLE",
    "FORGED EVIDENCE",
  ];

  const transcript = () =>
    runInDurableObject(home(waiter), (agent) => agent.transcript(String(conversation)));

  const before = JSON.stringify(await transcript());

  expect(before).not.toContain(WAKE);

  for (const text of forgedText) expect(before).not.toContain(text);

  release();

  await expect
    .poll(() => occurrences(sessionObjectNameOf(waiter), waiter, WAKE), { timeout: 30_000 })
    .toBe(1);

  const after = JSON.stringify(await transcript());

  expect(after).toContain("The real state of the target");

  for (const text of forgedText) expect(after).not.toContain(text);
}, 120_000);
