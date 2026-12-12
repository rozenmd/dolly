import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { mockFetch } from "./titles";
import { sessionObjectNameOf } from "./session-id";
import { mintObjectSessionId } from "../src/session-id";
import { homeKey } from "../src/session-home";
import { remoteFactsKey } from "../src/session-facts";
import { sessionOriginKey } from "../src/session-origin";
import { GitHubThreads } from "../src/github-inbox";
import { SlackThreads } from "../src/slack-inbox";
import { ConversationWorkspace } from "../src/workspace";
import { Agent } from "../src/agent";

const ACCESS = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const REFRESH = "test-refresh";

const MODEL = "gpt-6-luna";

const owner = () => env.AGENT.getByName("owner");

const object = (publicId: string) => env.AGENT.getByName(sessionObjectNameOf(publicId));

function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

function countStorage() {
  return runInDurableObject(owner(), (_, state) => {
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

function getKeys(call: readonly unknown[]): string[] {
  const [first] = call;

  return Array.isArray(first) ? first.map(String) : [String(first)];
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

function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_homed",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_homed", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_homed",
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

async function webSessionInObject() {
  await owner().setSessionObjects(false, undefined, { web: true });

  const created = await owner().createWebSession({ model: MODEL, requestId: crypto.randomUUID() });

  if ("error" in created) throw new Error(`the web creation was refused: ${created.error}`);

  return created.publicId;
}

function adoptedConversation(publicId: string) {
  return runInDurableObject(object(publicId), (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${publicId} adopted no conversation`);

    return adopted.conversation;
  });
}

async function transcriptOf(name: string, id: string) {
  return (await env.AGENT.getByName(name).transcript(id)) ?? "";
}

async function occurrences(name: string, id: string, needle: string) {
  return (await transcriptOf(name, id)).split(needle).length - 1;
}

function startedFromWeb(agent: Agent, conversation: ConversationId) {
  return agent["startedFromWeb"](conversation);
}

function send(caller: ConversationId, input: { id: string; message: string; deliveryId: string }) {
  return runInDurableObject(owner(), (agent) =>
    Effect.runPromise(agent["coordination"].send(caller, input)),
  );
}

beforeEach(async () => {
  await reset();

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access: ACCESS,
      refresh: REFRESH,

      expires: Date.now() + 30 * 86_400_000,
    });
  });

  mockFetch(async () => answer("Noted"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("delivers a web-started session's message to a web session in its own object, once", async () => {
  const sender = await webSessionInOwner();

  expect(
    await runInDurableObject(owner(), (agent) => startedFromWeb(agent, sender.conversation)),
  ).toBe(true);

  const target = await webSessionInObject();
  const message = "A message only this test sends";
  const deliveryId = "tool:homed-once";

  const sent = await send(sender.conversation, { id: target, message, deliveryId });

  expect(sent).toEqual({
    ok: true,
    deliveryId,
    status: "sent",
    message:
      "It runs in its own session object, so the message was handed to the object hosting it: whether it joined a turn already in progress isn't visible from here.",
  });

  const transcript = await transcriptOf(sessionObjectNameOf(target), target);

  expect(transcript).toContain(`[Message from session ${String(sender.conversation)}]`);
  expect(transcript).toContain(
    `Session \`${String(sender.conversation)}\` sent this with send_to_session.`,
  );
  expect(transcript).not.toContain("Your parent session");
  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(1);

  expect(await send(sender.conversation, { id: target, message, deliveryId })).toMatchObject({
    ok: true,
    deliveryId,
    status: "sent",
  });

  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(1);
}, 60_000);

it("keeps two senders' identical delivery ids apart, so neither message is dropped", async () => {
  const first = await webSessionInOwner();
  const second = await webSessionInOwner();

  expect(first.conversation).not.toBe(second.conversation);

  const target = await webSessionInObject();

  const fromFirst = "Message from the first sender";
  const fromSecond = "Message from the second sender";

  expect(
    await send(first.conversation, { id: target, message: fromFirst, deliveryId: "tool:1" }),
  ).toMatchObject({ ok: true });

  expect(
    await send(second.conversation, { id: target, message: fromSecond, deliveryId: "tool:1" }),
  ).toMatchObject({ ok: true });

  const name = sessionObjectNameOf(target);

  expect(await occurrences(name, target, fromFirst)).toBe(1);
  expect(await occurrences(name, target, fromSecond)).toBe(1);
}, 60_000);

it("still reaches a web session in its own object after the web switch is turned off", async () => {
  const sender = await webSessionInOwner();
  const target = await webSessionInObject();

  await owner().setSessionObjects(false);

  const message = "Delivered after the switch went off";

  expect(
    await send(sender.conversation, { id: target, message, deliveryId: "tool:switch-off" }),
  ).toMatchObject({ ok: true, status: "sent" });

  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(1);
}, 60_000);

it("refuses a sender the existing rule does not let reach every session", async () => {
  const sender = await webSessionInOwner({ repository: "octo/app" });
  const target = await webSessionInObject();
  const refusal = `No task/session with id \`${target}\`.`;
  const message = "This should never arrive";

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const threads = await tx.doc(GitHubThreads);

      threads.threads["octo/app#1"] = { id: sender.conversation, events: {} };
    }, BACKGROUND_CONTEXT);
  });

  expect(
    await runInDurableObject(owner(), (agent) => startedFromWeb(agent, sender.conversation)),
  ).toBe(false);

  expect(
    await send(sender.conversation, { id: target, message, deliveryId: "tool:github" }),
  ).toEqual({ ok: false, error: refusal });

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const threads = await tx.doc(GitHubThreads);
      const workspace = await tx.doc(ConversationWorkspace, sender.conversation);

      delete threads.threads["octo/app#1"];

      const config = workspace.config;

      if (config === undefined || config === null)
        throw new Error("the sender has no checkout config to make read-only");

      config.readOnly = true;
    }, BACKGROUND_CONTEXT);
  });

  expect(
    await runInDurableObject(owner(), (agent) => startedFromWeb(agent, sender.conversation)),
  ).toBe(true);

  expect(
    await send(sender.conversation, { id: target, message, deliveryId: "tool:readonly" }),
  ).toEqual({ ok: false, error: refusal });

  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(0);
}, 60_000);

it("answers an unknown id in owner's own words", async () => {
  const sender = await webSessionInOwner();
  const target = mintObjectSessionId();

  expect(
    await send(sender.conversation, {
      id: target,
      message: "Nobody is at this id",
      deliveryId: "tool:unknown",
    }),
  ).toEqual({ ok: false, error: `No task/session with id \`${target}\`.` });
}, 60_000);

it("refuses an id whose home names another object", async () => {
  const sender = await webSessionInOwner();

  const known = await webSessionInObject();

  expect(await stored("owner", homeKey(known))).toBe(sessionObjectNameOf(known));

  const target = mintObjectSessionId();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(target)]: sessionObjectNameOf(mintObjectSessionId()),
      [sessionOriginKey(target)]: { kind: "web", at: Date.now() },
    }),
  );

  expect(
    await send(sender.conversation, {
      id: target,
      message: "This must not be delivered anywhere",
      deliveryId: "tool:wrong-home",
    }),
  ).toEqual({ ok: false, error: `No task/session with id \`${target}\`.` });
}, 60_000);

const REFUSED_TARGET = { get: 3, put: 0, list: 0, delete: 0 };

it("sends to a published worker spawned by another session", async () => {
  const sender = await webSessionInOwner();
  const parent = await webSessionInOwner();
  await owner().setSessionObjects(true);

  const target = await owner().spawnChild(parent.publicId, {
    content: "Do the worker's thing",
    requestId: crypto.randomUUID(),
  });

  if (!target || "error" in target) throw new Error(`spawn refused: ${JSON.stringify(target)}`);

  await expect.poll(() => owner().remoteFact(target.id), { timeout: 10_000 }).toBeDefined();

  const message = "Another session's worker";

  expect(
    await send(sender.conversation, {
      id: target.id,
      message,
      deliveryId: "tool:spawned-elsewhere",
    }),
  ).toMatchObject({ ok: true, status: "sent" });
  expect(await occurrences(sessionObjectNameOf(target.id), target.id, message)).toBe(1);
}, 60_000);

it("reads publication once in a cold identity batch, and omits it when facts are loaded", async () => {
  const parent = await webSessionInOwner();
  await owner().setSessionObjects(true);

  const target = await owner().spawnChild(parent.publicId, {
    content: "Do the worker's thing",
    requestId: crypto.randomUUID(),
  });

  if (!target || "error" in target) throw new Error(`spawn refused: ${JSON.stringify(target)}`);

  await expect.poll(() => owner().remoteFact(target.id)).toMatchObject({ running: false });

  const unpublished = mintObjectSessionId();
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(unpublished)]: sessionObjectNameOf(unpublished),
      [`child-parent:${unpublished}`]: parent.publicId,
    }),
  );
  await abortAllDurableObjects();

  const spies = await countStorage();
  const targetOf = (id: string) => runInDurableObject(owner(), (agent) => agent["homedTarget"](id));

  const factsReads = (id: string) =>
    spies.get.mock.calls.map(getKeys).filter((keys) => keys.includes(remoteFactsKey(id)));

  expect(await targetOf(target.id)).toBe(target.id);
  expect(await targetOf(unpublished)).toBeUndefined();
  expect(factsReads(target.id)).toHaveLength(1);
  expect(factsReads(unpublished)).toHaveLength(1);

  expect(await owner().remoteFact(target.id)).toBeDefined();
  spies.get.mockClear();
  expect(await targetOf(target.id)).toBe(target.id);
  expect(await targetOf(unpublished)).toBeUndefined();
  expect(factsReads(target.id)).toEqual([]);
  expect(factsReads(unpublished)).toEqual([]);
}, 60_000);

it("refuses an unpublished worker, and writes nothing", async () => {
  const sender = await webSessionInOwner();
  const target = mintObjectSessionId();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      "homes:any": true,
      [homeKey(target)]: sessionObjectNameOf(target),
      [`child-parent:${target}`]: mintObjectSessionId(),
      [sessionOriginKey(target)]: { kind: "web", at: Date.now() },
    }),
  );

  await owner().hasHomes();

  const spies = await countStorage();
  const message = "Another session's worker";

  const sent = await send(sender.conversation, {
    id: target,
    message,
    deliveryId: "tool:spawned-elsewhere",
  });

  const total = counted(spies);

  expect(sent).toEqual({ ok: false, error: `No task/session with id \`${target}\`.` });
  expect(total).toEqual(REFUSED_TARGET);
  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(0);
}, 60_000);

it("refuses a target whose home has no origin record, and writes nothing", async () => {
  const sender = await webSessionInOwner();
  const target = mintObjectSessionId();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({ "homes:any": true, [homeKey(target)]: sessionObjectNameOf(target) }),
  );

  await owner().hasHomes();

  const spies = await countStorage();
  const message = "No origin record";

  expect(
    await send(sender.conversation, { id: target, message, deliveryId: "tool:no-origin" }),
  ).toEqual({ ok: false, error: `No task/session with id \`${target}\`.` });

  expect(counted(spies)).toEqual(REFUSED_TARGET);
  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(0);
}, 60_000);

it("lets a spawned worker owner reads as web-started reach it, as it reaches a session here", async () => {
  const parent = await webSessionInOwner();
  const target = await webSessionInObject();

  await owner().setSessionObjects(false);

  const spawned = await owner().spawnChild(parent.publicId, {
    content: "Do the worker's thing",
    requestId: crypto.randomUUID(),
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  // SAFETY: a locally spawned child is named by its conversation id in `owner`, which is what
  // `Coordination.spawn` answers as the task id.
  const worker = Number(spawned.id) as ConversationId;

  expect(await runInDurableObject(owner(), (agent) => startedFromWeb(agent, worker))).toBe(true);

  const message = "From a spawned worker";

  expect(await send(worker, { id: target, message, deliveryId: "tool:worker" })).toMatchObject({
    ok: true,
    status: "sent",
  });

  const transcript = await transcriptOf(sessionObjectNameOf(target), target);

  expect(transcript).toContain(`[Message from session ${String(worker)}]`);
  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(1);
}, 60_000);

it("adds no storage operation and reads no sender state when nothing is homed", async () => {
  const sender = await webSessionInOwner();

  expect(await stored("owner", "homes:any")).toBeUndefined();

  const spies = await countStorage();

  const snapshots = await runInDurableObject(owner(), (agent) =>
    vi.spyOn(agent["harness"], "snapshot"),
  );

  const target = mintObjectSessionId();

  const sent = await send(sender.conversation, {
    id: target,
    message: "Nothing is homed",
    deliveryId: "tool:no-homes",
  });

  const gets = spies.get.mock.calls.map(getKeys);
  const total = counted(spies);
  const documents = snapshots.mock.calls.map((call) => call[0]);

  expect(sent).toEqual({ ok: false, error: `No task/session with id \`${target}\`.` });

  expect(documents).not.toContain(ConversationWorkspace);
  expect(documents).not.toContain(GitHubThreads);
  expect(documents).not.toContain(SlackThreads);

  expect(gets).toEqual([[`session:${target}`], [`child-parent:${target}`]]);
  expect(total).toEqual({ get: 2, put: 0, list: 0, delete: 0 });
}, 60_000);

it("reads one batched get on a miss, and nothing on a hit", async () => {
  const sender = await webSessionInOwner();
  const target = await webSessionInObject();

  await expect.poll(() => owner().remoteFact(target), { timeout: 10_000 }).toBeDefined();

  vi.spyOn(Agent.prototype, "deliver").mockResolvedValueOnce({ ok: true });

  const misses = await countStorage();

  const sent = await send(sender.conversation, {
    id: target,
    message: "One batched read",
    deliveryId: "tool:counted",
  });

  const reads = misses.get.mock.calls.map(getKeys);
  const total = counted(misses);

  expect(sent).toMatchObject({ ok: true, status: "sent" });

  expect(reads).toEqual([
    [`session:${target}`],
    [`child-parent:${target}`],
    [homeKey(target), `child-parent:${target}`, sessionOriginKey(target)],
    [homeKey(target)],
  ]);
  expect(total).toEqual({ get: 4, put: 0, list: 0, delete: 0 });

  vi.restoreAllMocks();

  const local = await webSessionInOwner();
  const before = await countStorage();

  expect(
    await send(sender.conversation, {
      id: local.publicId,
      message: "A session in owner",
      deliveryId: "tool:local",
    }),
  ).toMatchObject({ ok: true });

  const hit = before.get.mock.calls
    .map(getKeys)
    .filter((keys) => keys.includes(homeKey(local.publicId)));

  expect(hit).toEqual([]);
}, 60_000);

it("keeps the homed rung off a session object, whose own conversation reads as web-started", async () => {
  const sender = await webSessionInObject();
  const target = await webSessionInObject();
  const conversation = await adoptedConversation(sender);
  const message = "A message from a session object";

  expect(
    await runInDurableObject(object(sender), (agent) => startedFromWeb(agent, conversation)),
  ).toBe(true);

  expect(
    await runInDurableObject(object(sender), (agent) => agent["homedTarget"](target)),
  ).toBeUndefined();

  expect(
    await runInDurableObject(object(sender), (agent) =>
      Effect.runPromise(
        agent["coordination"].send(conversation, {
          id: target,
          message,
          deliveryId: "tool:inside",
        }),
      ),
    ),
  ).toMatchObject({ ok: true, status: "started" });

  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(1);
}, 60_000);

it("refuses a handoff to a web session whose model cannot run", async () => {
  const sender = await webSessionInOwner();
  const target = await webSessionInObject();

  await runInDurableObject(owner(), (_, state) => state.storage.delete("credential:openai"));

  const message = "Work the target cannot do";

  expect(
    await send(sender.conversation, { id: target, message, deliveryId: "tool:no-model" }),
  ).toEqual({ ok: false, error: "Connect ChatGPT first" });

  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(0);
}, 60_000);

it("leaves an automated delivery on its existing path when the model cannot run", async () => {
  const target = await webSessionInObject();

  await runInDurableObject(owner(), (_, state) => state.storage.delete("credential:openai"));

  const message = "A draft nudge";

  expect(
    await object(target).deliver({
      requestId: "draft-watch:test:session:0:none",
      content: message,
      automated: true,
    }),
  ).toEqual({ ok: true });

  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(1);
}, 60_000);

it("answers the generic refusal when the model preflight itself cannot read", async () => {
  const sender = await webSessionInOwner();
  const target = await webSessionInObject();
  const message = "Unknown availability";

  vi.spyOn(Agent.prototype, "ownerConnected").mockImplementationOnce(async () => {
    throw new Error("storage unavailable");
  });

  expect(
    await send(sender.conversation, { id: target, message, deliveryId: "tool:unknown-model" }),
  ).toEqual({ ok: false, error: `\`${target}\` did not take the message.` });

  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(0);
}, 60_000);

it("keeps a remote child's transport failure a typed failure", async () => {
  const parent = await webSessionInOwner();

  await owner().setSessionObjects(true);

  const spawned = await owner().spawnChild(parent.publicId, {
    content: "Do the worker's thing",
    requestId: crypto.randomUUID(),
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  vi.spyOn(Agent.prototype, "deliver").mockImplementationOnce(() => {
    throw new Error('The RPC receiver does not implement the method "deliver".');
  });

  await expect(
    send(parent.conversation, {
      id: spawned.id,
      message: "Do the tests too",
      deliveryId: "tool:child-transport",
    }),
  ).rejects.toThrow('The RPC receiver does not implement the method "deliver".');
}, 60_000);

it("keeps wait_for and cancel_task refusing a homed target, and reads it with task_status", async () => {
  const sender = await webSessionInOwner();
  const target = await webSessionInObject();

  const [status, watchable, cancelled] = await runInDurableObject(owner(), async (agent) => {
    const coordination = agent["coordination"];

    return [
      await Effect.runPromise(coordination.status(sender.conversation, target)),
      await coordination.watchable(sender.conversation, target, BACKGROUND_CONTEXT),
      await Effect.runPromise(coordination.cancel(sender.conversation, target)),
    ] as const;
  });

  if (!status.ok) throw new Error(`the status was refused: ${status.error}`);

  expect(status.text).toContain(`Task \`${target}\` — *done* (idle)`);
  expect(watchable).toEqual({ error: `No task/session with id \`${target}\`.` });
  expect(cancelled).toBe(
    `\`${target}\` was not spawned by this session; cancel_task only cancels tasks this session started with spawn_task.`,
  );
}, 60_000);

it("refuses cleanly when the target object does not take the path", async () => {
  const sender = await webSessionInOwner();
  const target = await webSessionInObject();
  const message = "Version skew";
  const name = sessionObjectNameOf(target);

  const missing = vi.spyOn(Agent.prototype, "deliver").mockImplementationOnce(async () => {
    throw new Error('The RPC receiver does not implement the method "deliver".');
  });

  const failed = await countStorage();

  expect(
    await send(sender.conversation, { id: target, message, deliveryId: "tool:no-path" }),
  ).toEqual({
    ok: false,
    error: 'The RPC receiver does not implement the method "deliver".',
  });

  expect(counted(failed)).toEqual({ get: 4, put: 0, list: 0, delete: 0 });
  expect(await occurrences(name, target, message)).toBe(0);

  missing.mockResolvedValueOnce({ ok: false, error: "" });

  expect(
    await send(sender.conversation, { id: target, message, deliveryId: "tool:no-error" }),
  ).toEqual({ ok: false, error: `\`${target}\` did not take the message.` });

  expect(await occurrences(name, target, message)).toBe(0);
}, 60_000);
