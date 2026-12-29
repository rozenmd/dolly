import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { mockFetch } from "./titles";
import { sessionObjectNameOf } from "./session-id";
import { mintObjectSessionId } from "../src/session-id";
import { homeKey } from "../src/session-home";
import { sessionOriginKey } from "../src/session-origin";
import { remoteParentKey } from "../src/session-facts";
import { GitHubThreads } from "../src/github-inbox";
import { SlackThreads } from "../src/slack-inbox";
import { AutomationRunDoc } from "../src/automations";
import { ConversationWorkspace } from "../src/workspace";
import { Coordination } from "../src/coordination";
import { Agent } from "../src/agent";
import { Children } from "../src/coordination";
import { InstructionContext } from "../src/instruction-context";
import { RecentTaskDeliveries } from "../src/task-state";
import { waitForTurnToSettle } from "./wait-for-turn";
import { STORAGE_RESET, withDeliveryClock } from "./delivery-clock";

const ACCESS = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const REFRESH = "test-refresh";

const MODEL = "gpt-6-luna";

const REMOTE_RECEIPT =
  "It runs in its own session object, so the message was handed to the object hosting it: whether it joined a turn already in progress isn't visible from here.";

const owner = () => env.AGENT.getByName("owner");

const object = (publicId: string) => env.AGENT.getByName(sessionObjectNameOf(publicId));

function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

function adoptedConversation(publicId: string) {
  return runInDurableObject(object(publicId), (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${publicId} adopted no conversation`);

    return adopted.conversation;
  });
}

function startedFromWeb(agent: Agent, conversation: ConversationId) {
  return agent["startedFromWeb"](conversation);
}

function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_object",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_object", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_object",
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

async function workerInObject(parentPublicId: string, mode: "ask" | "code" = "code") {
  await owner().setSessionObjects(true);

  const spawned = await owner().spawnChild(parentPublicId, {
    content: "Do the worker's thing",
    requestId: crypto.randomUUID(),
    mode,
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned.id;
}

function send(
  publicId: string,
  input: { id: string; message: string; deliveryId: string },
  shouldAbort?: () => boolean,
) {
  return runInDurableObject(object(publicId), async (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${publicId} adopted no conversation`);

    const abort = new AbortController();

    const context = shouldAbort
      ? withAbortSignal(abort.signal, BACKGROUND_CONTEXT)
      : BACKGROUND_CONTEXT;

    const interval =
      shouldAbort &&
      setInterval(() => {
        if (shouldAbort()) abort.abort();
      }, 5);

    try {
      return await Effect.runPromise(
        agent["coordination"].send(adopted.conversation, input, context),
        {
          signal: context.abortSignal,
        },
      );
    } finally {
      if (interval !== undefined) clearInterval(interval);
    }
  });
}

async function transcriptOf(name: string, id: string) {
  return (await env.AGENT.getByName(name).transcript(id)) ?? "";
}

async function occurrences(name: string, id: string, needle: string) {
  return (await transcriptOf(name, id)).split(needle).length - 1;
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

function countTaskScans(publicId: string) {
  return runInDurableObject(object(publicId), (agent) => {
    const harness = agent["harness"];
    const counts = { scans: 0 };
    const original = harness.conversation.bind(harness);

    // SAFETY: the replacement has the harness's own `conversation` signature; it opens the same
    // conversation and returns it unchanged, with only its commit wrapped.
    harness.conversation = (async (id: ConversationId, context) => {
      const conversation = await original(id, context);

      if (conversation === undefined) return conversation;

      const commit = conversation.commit.bind(conversation);

      conversation.commit = (fn, commitContext) =>
        commit(async (tx) => {
          const scan = tx.scanTasks.bind(tx);

          // SAFETY: `tx` is the library's own Tx for this commit; `scanTasks` is the method the
          // delivery under test calls, and the replacement calls the bound original with the same
          // arguments.
          (tx as { scanTasks: typeof scan }).scanTasks = (...args: Parameters<typeof scan>) => {
            counts.scans += 1;

            return scan(...args);
          };

          return fn(tx);
        }, commitContext);

      return conversation;
    }) as typeof harness.conversation;

    return { scans: () => counts.scans };
  });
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

it("delivers a web session's message from its own object into a session owner hosts, once", async () => {
  const sender = await webSessionInObject();
  const target = await webSessionInOwner();

  const senderConversation = await adoptedConversation(sender);

  expect(
    await runInDurableObject(object(sender), (agent) => startedFromWeb(agent, senderConversation)),
  ).toBe(true);

  const message = "A message only this test sends";
  const deliveryId = "tool:object-to-owner";

  expect(await send(sender, { id: target.publicId, message, deliveryId })).toEqual({
    ok: true,
    deliveryId,
    status: "started",
    message: "It was idle, so the message started a new turn.",
  });

  const transcript = await transcriptOf("owner", String(target.conversation));

  expect(transcript).toContain(`[Message from session ${sender}]`);
  expect(transcript).toContain(`Session \`${sender}\` sent this with send_to_session.`);
  expect(transcript).not.toContain("Your parent session");
  expect(await occurrences("owner", String(target.conversation), message)).toBe(1);

  expect(await send(sender, { id: target.publicId, message, deliveryId })).toEqual({
    ok: true,
    deliveryId,
    status: "started",
    message: "It was idle, so the message started a new turn.",
  });

  expect(await occurrences("owner", String(target.conversation), message)).toBe(1);
}, 60_000);

it("delivers to another web session in its own object, labelled as a session's message", async () => {
  const sender = await webSessionInObject();
  const target = await webSessionInObject();
  const message = "Between two session objects";

  expect(await send(sender, { id: target, message, deliveryId: "tool:object-to-object" })).toEqual({
    ok: true,
    deliveryId: "tool:object-to-object",
    status: "started",
    message: "It was idle, so the message started a new turn.",
  });

  const name = sessionObjectNameOf(target);
  const transcript = await transcriptOf(name, target);

  expect(transcript).toContain(`[Message from session ${sender}]`);
  expect(transcript).toContain(`Session \`${sender}\` sent this with send_to_session.`);
  expect(await occurrences(name, target, message)).toBe(1);
}, 60_000);

it("lets a session in its own object reply to the session that messaged it", async () => {
  const first = await webSessionInObject();
  const second = await webSessionInOwner();
  const question = "Say something back";
  const reply = "The reply only this test sends";

  const asked = await runInDurableObject(owner(), (agent) =>
    Effect.runPromise(
      agent["coordination"].send(second.conversation, {
        id: first,
        message: question,
        deliveryId: "tool:ask",
      }),
    ),
  );

  expect(asked).toMatchObject({ ok: true, status: "sent" });
  expect(await occurrences(sessionObjectNameOf(first), first, question)).toBe(1);

  expect(
    await send(first, { id: second.publicId, message: reply, deliveryId: "tool:reply" }),
  ).toEqual({
    ok: true,
    deliveryId: "tool:reply",
    status: "started",
    message: "It was idle, so the message started a new turn.",
  });

  const transcript = await transcriptOf("owner", String(second.conversation));

  expect(transcript).toContain(`[Message from session ${first}]`);
  expect(await occurrences("owner", String(second.conversation), reply)).toBe(1);
}, 60_000);

it("lets a spawned worker in its own object whose root is web reach a session, as here", async () => {
  const parent = await webSessionInOwner();
  const worker = await workerInObject(parent.publicId);
  const target = await webSessionInOwner();
  const message = "From a worker whose root is the web app";

  const workerConversation = await adoptedConversation(worker);

  expect(
    await runInDurableObject(object(worker), (agent) => startedFromWeb(agent, workerConversation)),
  ).toBe(true);

  expect(await send(worker, { id: target.publicId, message, deliveryId: "tool:worker" })).toEqual({
    ok: true,
    deliveryId: "tool:worker",
    status: "started",
    message: "It was idle, so the message started a new turn.",
  });

  const transcript = await transcriptOf("owner", String(target.conversation));

  expect(transcript).toContain(`[Message from session ${worker}]`);
  expect(await occurrences("owner", String(target.conversation), message)).toBe(1);
}, 60_000);

it("sends to another session's published worker from its own object", async () => {
  const sender = await webSessionInObject();
  const parent = await webSessionInOwner();
  const worker = await workerInObject(parent.publicId);
  await expect.poll(() => owner().remoteFact(worker), { timeout: 10_000 }).toBeDefined();

  const message = "A message to another session's worker";

  expect(
    await send(sender, { id: worker, message, deliveryId: "tool:other-worker" }),
  ).toMatchObject({
    ok: true,
  });
  expect(await occurrences(sessionObjectNameOf(worker), worker, message)).toBe(1);
}, 60_000);

const REFUSAL = (id: string) => `No task/session with id \`${id}\`.`;

it("refuses a sender whose root is a GitHub or Slack thread, as main did", async () => {
  const parent = await webSessionInOwner();
  const worker = await workerInObject(parent.publicId);
  const target = await webSessionInObject();
  const message = "This must never arrive";

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const threads = await tx.doc(GitHubThreads);

      threads.threads["octo/app#1"] = { id: parent.conversation, events: {} };
    }, BACKGROUND_CONTEXT);
  });

  expect(await send(worker, { id: target, message, deliveryId: "tool:github" })).toEqual({
    ok: false,
    error: REFUSAL(target),
  });

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const threads = await tx.doc(GitHubThreads);
      const slack = await tx.doc(SlackThreads);

      delete threads.threads["octo/app#1"];
      slack.threads["C1:123.456"] = { id: parent.conversation, events: {} };
    }, BACKGROUND_CONTEXT);
  });

  expect(await send(worker, { id: target, message, deliveryId: "tool:slack" })).toEqual({
    ok: false,
    error: REFUSAL(target),
  });

  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(0);
}, 60_000);

it("lets a web-rooted worker under an automation run reach a session, as here", async () => {
  const parent = await webSessionInOwner();
  const worker = await workerInObject(parent.publicId);
  const target = await webSessionInObject();
  const message = "A run does not narrow a web root's reach";

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      (await tx.doc(AutomationRunDoc, parent.conversation)).run = {
        automationId: "automation-1",
        name: "Nightly",
        trigger: "schedule",
        mcpServers: [],
      };
    }, BACKGROUND_CONTEXT);
  });

  expect(
    await runInDurableObject(owner(), (agent) => startedFromWeb(agent, parent.conversation)),
  ).toBe(true);

  expect(await send(worker, { id: target, message, deliveryId: "tool:automation" })).toEqual({
    ok: true,
    deliveryId: "tool:automation",
    status: "started",
    message: "It was idle, so the message started a new turn.",
  });

  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(1);
}, 60_000);

it("refuses a read-only sender outside its own family, before it asks owner", async () => {
  const parent = await webSessionInOwner({ repository: "octo/app" });
  const worker = await workerInObject(parent.publicId, "ask");
  const target = await webSessionInObject();
  const message = "A read-only worker may not steer another session";
  const conversation = await adoptedConversation(worker);

  expect(
    await runInDurableObject(object(worker), async (agent) => {
      const workspace = await agent["harness"].snapshot(
        ConversationWorkspace,
        conversation,
        BACKGROUND_CONTEXT,
      );

      return workspace?.config?.readOnly === true;
    }),
  ).toBe(true);

  const deliverFrom = vi.spyOn(Agent.prototype, "deliverFrom");

  expect(await send(worker, { id: target, message, deliveryId: "tool:readonly" })).toEqual({
    ok: false,
    error: REFUSAL(target),
  });

  expect(deliverFrom).not.toHaveBeenCalled();
  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(0);
}, 60_000);

it("refuses a session that names itself, as main does", async () => {
  const sender = await webSessionInObject();
  const message = "A message to myself";

  for (const id of [sender, sender.toUpperCase()])
    expect(await send(sender, { id, message, deliveryId: `tool:self-${id}` })).toEqual({
      ok: false,
      error: `\`${id}\` is not a task this session spawned or its parent.`,
    });

  const parent = await webSessionInOwner();
  const worker = await workerInObject(parent.publicId);

  expect(await send(worker, { id: worker, message, deliveryId: "tool:self-worker" })).toEqual({
    ok: false,
    error: `\`${worker}\` is not a task this session spawned or its parent.`,
  });

  expect(await occurrences(sessionObjectNameOf(sender), sender, message)).toBe(0);
}, 60_000);

it("keeps refusing a self-send from a session owner hosts", async () => {
  const session = await webSessionInOwner();
  const message = "Owner-hosted, to itself";

  expect(
    await runInDurableObject(owner(), (agent) =>
      Effect.runPromise(
        agent["coordination"].send(session.conversation, {
          id: session.publicId,
          message,
          deliveryId: "tool:self-owner-hosted",
        }),
      ),
    ),
  ).toEqual({
    ok: false,
    error: `\`${session.publicId}\` is not a task this session spawned or its parent.`,
  });

  expect(await occurrences("owner", String(session.conversation), message)).toBe(0);
}, 60_000);

it("refuses unknown ids, ids whose records do not match, and an unpublished worker", async () => {
  const sender = await webSessionInObject();
  const message = "Nothing may be delivered to this";

  const unknown = mintObjectSessionId();

  expect(await send(sender, { id: unknown, message, deliveryId: "tool:unknown" })).toEqual({
    ok: false,
    error: REFUSAL(unknown),
  });

  const wrongHome = mintObjectSessionId();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      "homes:any": true,
      [homeKey(wrongHome)]: sessionObjectNameOf(mintObjectSessionId()),
      [sessionOriginKey(wrongHome)]: { kind: "web", at: Date.now() },
    }),
  );

  await owner().hasHomes();

  expect(await send(sender, { id: wrongHome, message, deliveryId: "tool:wrong-home" })).toEqual({
    ok: false,
    error: REFUSAL(wrongHome),
  });

  const elsewheres = mintObjectSessionId();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(elsewheres)]: sessionObjectNameOf(elsewheres),
      [remoteParentKey(elsewheres)]: mintObjectSessionId(),
      [sessionOriginKey(elsewheres)]: { kind: "web", at: Date.now() },
    }),
  );

  expect(
    await send(sender, { id: elsewheres, message, deliveryId: "tool:worker-elsewhere" }),
  ).toEqual({ ok: false, error: REFUSAL(elsewheres) });

  const creating = mintObjectSessionId();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(creating)]: sessionObjectNameOf(creating),
      [sessionOriginKey(creating)]: { kind: "web", at: Date.now() },
    }),
  );

  expect(await send(sender, { id: creating, message, deliveryId: "tool:creating" })).toEqual({
    ok: false,
    error: REFUSAL(creating),
  });

  for (const id of [unknown, wrongHome, elsewheres, creating])
    expect(await occurrences(sessionObjectNameOf(id), id, message)).toBe(0);
}, 60_000);

it("keeps two senders' identical delivery ids apart, so neither message is dropped", async () => {
  const first = await webSessionInObject();
  const second = await webSessionInObject();
  const target = await webSessionInOwner();

  const fromFirst = "Message from the first sender";
  const fromSecond = "Message from the second sender";

  expect(
    await send(first, { id: target.publicId, message: fromFirst, deliveryId: "tool:1" }),
  ).toMatchObject({ ok: true });

  expect(
    await send(second, { id: target.publicId, message: fromSecond, deliveryId: "tool:1" }),
  ).toMatchObject({ ok: true });

  expect(await occurrences("owner", String(target.conversation), fromFirst)).toBe(1);
  expect(await occurrences("owner", String(target.conversation), fromSecond)).toBe(1);
}, 60_000);

it("adds no storage operation or RPC on owner's deployed send path", async () => {
  const sender = await webSessionInOwner();
  const target = mintObjectSessionId();

  expect(await stored("owner", "homes:any")).toBeUndefined();

  const deliverFrom = vi.spyOn(Agent.prototype, "deliverFrom");
  const spies = await countStorage();

  expect(
    await runInDurableObject(owner(), (agent) =>
      Effect.runPromise(
        agent["coordination"].send(sender.conversation, {
          id: target,
          message: "Nothing is homed",
          deliveryId: "tool:no-homes",
        }),
      ),
    ),
  ).toEqual({ ok: false, error: REFUSAL(target) });

  const gets = spies.get.mock.calls.map((call) => {
    const [first] = call;

    return Array.isArray(first) ? first.map(String) : [String(first)];
  });

  expect(gets).toEqual([[`session:${target}`], [`child-parent:${target}`]]);
  expect(counted(spies)).toEqual({ get: 2, put: 0, list: 0, delete: 0 });
  expect(deliverFrom).not.toHaveBeenCalled();
}, 60_000);

it("costs one refused RPC and no write when owner's records place no target", async () => {
  const sender = await webSessionInObject();
  const target = mintObjectSessionId();

  await expect.poll(() => owner().remoteFact(sender), { timeout: 10_000 }).toBeDefined();

  const spies = await countStorage();

  expect(
    await send(sender, { id: target, message: "Nobody is here", deliveryId: "tool:miss" }),
  ).toEqual({ ok: false, error: REFUSAL(target) });

  expect(spies.get.mock.calls.length).toBe(5);
  expect(counted(spies)).toEqual({ get: 5, put: 0, list: 0, delete: 0 });

  expect(await occurrences(sessionObjectNameOf(target), target, "Nobody is here")).toBe(0);
}, 60_000);

it("refuses cleanly when owner is one deploy behind and has no deliverFrom", async () => {
  const sender = await webSessionInObject();
  const target = await webSessionInOwner();
  const message = "Version skew, owner side";
  const conversation = await adoptedConversation(sender);

  const refusal = await runInDurableObject(object(sender), (agent) =>
    Effect.runPromise(
      new Coordination(() => agent["harness"], {
        address: async (id) => String(id),
        deliverFrom: async () => {
          throw new Error('The RPC receiver does not implement the method "deliverFrom".');
        },
      }).send(conversation, { id: target.publicId, message, deliveryId: "tool:old-owner" }),
    ),
  );

  expect(refusal).toEqual({ ok: false, error: REFUSAL(target.publicId) });
  expect(await occurrences("owner", String(target.conversation), message)).toBe(0);
}, 60_000);

it("adds no task scan to an existing delivery, and ten to one that asks for the receipt", async () => {
  const plain = await webSessionInObject();
  const receipt = await webSessionInObject();

  const plainScans = await countTaskScans(plain);

  expect(await object(plain).deliver({ requestId: "plain", content: "No receipt" })).toEqual({
    ok: true,
  });
  expect(plainScans.scans()).toBe(0);

  const receiptScans = await countTaskScans(receipt);

  expect(
    await object(receipt).deliver({ requestId: "receipt", content: "Receipt", receipt: true }),
  ).toEqual({ ok: true, status: "started" });
  expect(receiptScans.scans()).toBe(10);
}, 60_000);

it("accepts a target object's answer with no status, and uses one when it is there", async () => {
  const sender = await webSessionInObject();
  const target = await webSessionInObject();
  const message = "Version skew, target side";

  vi.spyOn(Agent.prototype, "deliver").mockResolvedValueOnce({ ok: true });

  expect(await send(sender, { id: target, message, deliveryId: "tool:old-target" })).toEqual({
    ok: true,
    deliveryId: "tool:old-target",
    status: "sent",
    message: REMOTE_RECEIPT,
  });

  vi.spyOn(Agent.prototype, "deliver").mockResolvedValueOnce({ ok: true, status: "steered" });

  expect(await send(sender, { id: target, message, deliveryId: "tool:new-target" })).toEqual({
    ok: true,
    deliveryId: "tool:new-target",
    status: "steered",
    message:
      "It is mid-run, so the message is folded into its current turn at the next stopping point.",
  });

  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(0);
}, 60_000);

function recordHandling(message: string, keepBusy = false) {
  const handled = vi.fn();
  const started = Promise.withResolvers<void>();
  const finish = Promise.withResolvers<void>();

  if (!keepBusy) finish.resolve();

  mockFetch(async (_, init) => {
    if (Schema.is(Schema.String)(init?.body) && init.body.includes(message)) {
      handled();
      started.resolve();
      await finish.promise;
    }

    return answer("Handled the delivery");
  });

  return { handled, started: started.promise, finish: finish.resolve };
}

it.each(["before", "after"])(
  "retries a remote delivery reset %s commit with the same request id and handles one turn",
  async (fault) => {
    const sender = await webSessionInObject();
    const target = await webSessionInObject();
    const message = "Handle this remote delivery once";
    const deliveryId = "remote-retry";
    const { handled, started, finish } = recordHandling(message, true);
    const realDeliver = Agent.prototype.deliver;
    const attempts: { id: string; at: number }[] = [];

    const delivery = vi.spyOn(Agent.prototype, "deliver").mockImplementation(async function (
      this: Agent,
      input,
    ) {
      attempts.push({ id: input.requestId, at: Date.now() });

      if (attempts.length !== 1) return realDeliver.call(this, input);

      if (fault === "after") {
        expect(await realDeliver.call(this, input)).toMatchObject({ ok: true, status: "started" });
        await started;
      }

      throw new Error(STORAGE_RESET);
    });

    const receipt = await withDeliveryClock(() =>
      send(sender, { id: target, message, deliveryId }),
    ).finally(finish);

    expect(receipt).toEqual({
      ok: true,
      deliveryId,
      status: "started",
      message: "It was idle, so the message started a new turn.",
    });
    expect(delivery).toHaveBeenCalledTimes(2);
    expect(attempts.map(({ id }) => id)).toEqual(Array(2).fill(attempts[0]?.id));
    expect(attempts[0]?.id).toContain(deliveryId);
    expect(attempts[1]?.at).toBeGreaterThan(attempts[0]?.at ?? 0);
    await expect
      .poll(() => transcriptOf(sessionObjectNameOf(target), target))
      .toContain("Handled the delivery");
    expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(1);
    expect(handled).toHaveBeenCalledTimes(1);
  },
);

it("retries a lost deliverFrom reply for a legacy owner-hosted receiver without a second turn", async () => {
  const sender = await webSessionInObject();
  const target = await webSessionInOwner();
  const message = "Handle this legacy delivery once";
  const deliveryId = "legacy-retry";
  const { handled, started, finish } = recordHandling(message, true);
  const realDeliver = Agent.prototype.deliverFrom;

  const delivery = vi.spyOn(Agent.prototype, "deliverFrom").mockImplementationOnce(async function (
    this: Agent,
    ...args
  ) {
    expect(await realDeliver.apply(this, args)).toEqual({ ok: true, status: "started" });
    await started;

    throw new Error(STORAGE_RESET);
  });

  const receipt = await withDeliveryClock(() =>
    send(sender, { id: target.publicId, message, deliveryId }),
  ).finally(finish);

  expect(receipt).toEqual({
    ok: true,
    deliveryId,
    status: "started",
    message: "It was idle, so the message started a new turn.",
  });
  expect(delivery).toHaveBeenCalledTimes(2);
  expect(delivery.mock.calls[1]?.[2].requestId).toBe(delivery.mock.calls[0]?.[2].requestId);
  const legacyId = String(target.conversation);

  await expect.poll(() => transcriptOf("owner", legacyId)).toContain("Handled the delivery");
  expect(await occurrences("owner", legacyId, message)).toBe(1);
  expect(handled).toHaveBeenCalledTimes(1);
});

it("does not retry receiver refusals, cancellations or a missing target on the deliverFrom path", async () => {
  const sender = await webSessionInObject();
  const target = await webSessionInObject();
  const deliverFrom = vi.spyOn(Agent.prototype, "deliverFrom");

  await runInDurableObject(owner(), (_, state) => state.storage.delete("credential:openai"));
  const delivery = vi.spyOn(Agent.prototype, "deliver");
  const message = "Refused once";

  expect(await send(sender, { id: target, message, deliveryId: "refused" })).toEqual({
    ok: false,
    error: "Connect ChatGPT first",
  });
  expect(delivery).toHaveBeenCalledTimes(1);
  expect(deliverFrom).toHaveBeenCalledTimes(1);
  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(0);

  const missing = mintObjectSessionId();

  expect(await send(sender, { id: missing, message, deliveryId: "missing" })).toEqual({
    ok: false,
    error: `No task/session with id \`${missing}\`.`,
  });
  expect(delivery).toHaveBeenCalledTimes(1);
  expect(deliverFrom).toHaveBeenCalledTimes(2);

  const cancelled = { ok: false, error: "Delivery cancelled" };

  delivery.mockResolvedValueOnce(cancelled);
  expect(await send(sender, { id: target, message, deliveryId: "cancelled" })).toEqual(cancelled);
  expect(delivery).toHaveBeenCalledTimes(2);
  expect(deliverFrom).toHaveBeenCalledTimes(3);
  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(0);
});

async function childOfObject(parent: string) {
  await owner().setSessionObjects(true);

  const spawned = await object(parent).spawnChild(parent, {
    content: "Finish a worker turn before reporting",
    requestId: crypto.randomUUID(),
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  const worker = spawned.id;

  await waitForTurnToSettle(worker);
  await waitForTurnToSettle(parent);

  return worker;
}

async function homedReportPair() {
  const parent = await webSessionInObject();
  const worker = await childOfObject(parent);

  return { parent, worker };
}

it("retries a storage reset at the homed worker-to-owner report RPC with the same delivery id", async () => {
  const { parent, worker } = await homedReportPair();
  const message = "Handle the report after the owner reset";
  const deliveryId = "worker-owner-retry";
  const { handled } = recordHandling(message);

  const report = vi
    .spyOn(Agent.prototype, "childReport")
    .mockRejectedValueOnce(new Error(STORAGE_RESET));

  const submit = vi.spyOn(Agent.prototype, "submitChildReport");

  expect(await withDeliveryClock(() => send(worker, { id: parent, message, deliveryId }))).toEqual({
    ok: true,
    deliveryId,
    status: "sent",
    message: "Your report reached your parent session.",
  });
  expect(report.mock.calls.map(([input]) => input.requestId)).toEqual([deliveryId, deliveryId]);
  expect(submit).toHaveBeenCalledTimes(1);
  await expect
    .poll(() => transcriptOf(sessionObjectNameOf(parent), parent))
    .toContain("Handled the delivery");
  expect(await occurrences(sessionObjectNameOf(parent), parent, message)).toBe(1);
  expect(handled).toHaveBeenCalledTimes(1);
});

it("handles a committed homed report after the parent resets before arming its wake", async () => {
  const { parent, worker } = await homedReportPair();
  const message = "Handle the report whose wake was lost";
  const deliveryId = "worker-parent-wake-retry";
  const { handled } = recordHandling(message);
  let handledBeforeReset: number | undefined;

  await runInDurableObject(object(parent), (agent, state) => {
    const arm = agent["arm"];

    agent["arm"] = (wake) => {
      if (handledBeforeReset === undefined && wake.active) {
        handledBeforeReset = handled.mock.calls.length;
        state.abort(STORAGE_RESET);
      }

      return arm.call(agent, wake);
    };
  });

  let committedAtRetry = false;
  const realSubmit = Agent.prototype.submitChildReport;

  const submit = vi.spyOn(Agent.prototype, "submitChildReport").mockImplementation(async function (
    this: Agent,
    input,
  ) {
    if (handledBeforeReset !== undefined) {
      const id = this["adopted"]?.conversation;

      if (id === undefined) throw new Error("Missing parent conversation");
      committedAtRetry = await this["harness"].commit(
        async (tx) =>
          (await tx.submissionByRequest(id, `session-message:worker:${worker}:${deliveryId}`)) !==
          undefined,
        BACKGROUND_CONTEXT,
      );
    }

    return realSubmit.call(this, input);
  });

  const result = await withDeliveryClock(() => send(worker, { id: parent, message, deliveryId }));

  expect(handledBeforeReset).toBe(0);
  expect(committedAtRetry).toBe(true);
  expect(result).toEqual({
    ok: true,
    deliveryId,
    status: "sent",
    message: "Your report reached your parent session.",
  });
  expect(submit.mock.calls.map(([input]) => input.requestId)).toEqual([deliveryId, deliveryId]);
  await expect.poll(() => handled.mock.calls.length).toBe(1);
  await expect
    .poll(() => transcriptOf(sessionObjectNameOf(parent), parent))
    .toContain("Handled the delivery");
  expect(await occurrences(sessionObjectNameOf(parent), parent, message)).toBe(1);
});

it.each(["rejects", "hangs"])(
  "delivers a homed worker report once without evidence when the child's status read %s",
  async (problem) => {
    const { parent, worker } = await homedReportPair();
    const message = "Handle the report without evidence";
    const deliveryId = "best-effort-evidence";
    const { handled } = recordHandling(message);
    const submit = vi.spyOn(Agent.prototype, "submitChildReport");

    if (problem === "hangs") {
      await runInDurableObject(object(worker), async (agent) => {
        const id = agent["adopted"]?.conversation;

        if (id === undefined) throw new Error("Missing worker conversation");

        await agent["harness"].commit(async (tx) => {
          for (let index = 0; index < 64; index++) {
            await tx.appendEntry(id, {
              kind: "pi.tool-result",
              model: [
                {
                  role: "toolResult",
                  toolCallId: `fixture-${index}`,
                  toolName: "shell",
                  content: [{ type: "text", text: "large tool output ".repeat(1600) }],
                  isError: false,
                  timestamp: Date.now(),
                },
              ],
            });
          }
        }, BACKGROUND_CONTEXT);
      });
    }

    let release = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const original = Agent.prototype.status;
    const evidenceRead = vi.fn();

    const statusFailure = vi.spyOn(Agent.prototype, "status").mockImplementation(async function (
      this: Agent,
      ...args
    ) {
      if (this["adopted"]?.publicId !== worker || args[0] !== 0) return original.apply(this, args);

      evidenceRead();

      if (problem === "hangs") await held;

      throw new Error("Evidence read rejected");
    });

    try {
      expect(
        await withDeliveryClock(() => send(worker, { id: parent, message, deliveryId })),
      ).toMatchObject({
        ok: true,
        deliveryId,
        status: "sent",
      });
      expect(evidenceRead).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledTimes(1);
      expect(submit.mock.calls[0]?.[0].evidence ?? "").toBe("");
      await expect
        .poll(() => transcriptOf(sessionObjectNameOf(parent), parent))
        .toContain("Handled the delivery");
      expect(await occurrences(sessionObjectNameOf(parent), parent, message)).toBe(1);
      expect(handled).toHaveBeenCalledTimes(1);
    } finally {
      statusFailure.mockRestore();
      release();
    }
  },
);

it("keeps a report to a finished task late and does not rewrite timestamps on a duplicate", async () => {
  const { parent, worker } = await homedReportPair();
  const parentId = await adoptedConversation(parent);
  const message = "This belongs only to the finished task";
  const deliveryId = "late-report-retry";
  const { handled } = recordHandling(message);

  await runInDurableObject(object(parent), (agent) =>
    agent["harness"].commit(async (tx) => {
      (await tx.doc(InstructionContext, parentId)).taskId = "replacement-task";
    }, BACKGROUND_CONTEXT),
  );

  const state = () =>
    runInDurableObject(object(parent), async (agent) => ({
      late: (await agent["harness"].snapshot(RecentTaskDeliveries, parentId, BACKGROUND_CONTEXT))
        ?.late,
      reportedAt: Object.values(
        (await agent["harness"].snapshot(Children, parentId, BACKGROUND_CONTEXT))?.children ?? {},
      ).find((child) => child.id === worker)?.lastReportAt,
    }));

  const first = await send(worker, { id: parent, message, deliveryId });

  expect(first).toMatchObject({ ok: true, deliveryId });
  const before = await state();

  expect(before.late).toEqual([
    expect.objectContaining({ sourceId: worker, status: "late", at: expect.any(Number) }),
  ]);
  expect(before.reportedAt).toEqual(expect.any(Number));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 1_000);

  try {
    expect(await send(worker, { id: parent, message, deliveryId })).toEqual(first);
    expect(await state()).toEqual(before);
  } finally {
    vi.useRealTimers();
  }

  expect(await occurrences(sessionObjectNameOf(parent), parent, message)).toBe(0);
  expect(handled).not.toHaveBeenCalled();
});

it.each(["childReport", "deliverFrom", "remoteChildDeliver"] as const)(
  "caps %s at three receiver calls even when both the relay reply and the receiver reset",
  async (route) => {
    const parent = await webSessionInObject();

    const worker =
      route === "deliverFrom" ? await webSessionInObject() : await childOfObject(parent);

    const deliveryId = "stacked-storage-resets";
    const message = "One logical delivery across both hops";
    const receiverIds: string[] = [];
    const forwardsPerInvocation: number[] = [];
    let invocations = 0;

    const relay = async <T>(next: () => Promise<T>) => {
      const invocation = ++invocations;
      const before = receiverIds.length;

      try {
        const result = await next();

        if (invocation === 1) throw new Error(STORAGE_RESET);

        return result;
      } finally {
        forwardsPerInvocation.push(receiverIds.length - before);
      }
    };

    const receive = <T>(id: string, next: () => Promise<T>) => {
      receiverIds.push(id);

      if (receiverIds.length > 1) throw new Error(STORAGE_RESET);

      return next();
    };

    if (route === "childReport") {
      const childReport = Agent.prototype.childReport;
      const submit = Agent.prototype.submitChildReport;

      vi.spyOn(Agent.prototype, "childReport").mockImplementation(function (this: Agent, input) {
        return relay(() => childReport.call(this, input));
      });
      vi.spyOn(Agent.prototype, "submitChildReport").mockImplementation(async function (
        this: Agent,
        input,
      ) {
        return receive(input.requestId, () => submit.call(this, input));
      });
    } else {
      const deliver = Agent.prototype.deliver;

      vi.spyOn(Agent.prototype, "deliver").mockImplementation(async function (this: Agent, input) {
        return receive(input.requestId, () => deliver.call(this, input));
      });

      if (route === "deliverFrom") {
        const deliverFrom = Agent.prototype.deliverFrom;

        vi.spyOn(Agent.prototype, "deliverFrom").mockImplementation(function (
          this: Agent,
          ...args
        ) {
          return relay(() => deliverFrom.apply(this, args));
        });
      } else {
        const remoteDeliver = Agent.prototype.remoteChildDeliver;

        vi.spyOn(Agent.prototype, "remoteChildDeliver").mockImplementation(function (
          this: Agent,
          ...args
        ) {
          return relay(() => remoteDeliver.apply(this, args));
        });
      }
    }

    const [from, to] = route === "remoteChildDeliver" ? [parent, worker] : [worker, parent];
    const result = await withDeliveryClock(() => send(from, { id: to, message, deliveryId }));

    expect(receiverIds, "only three receiver calls across all invocations").toHaveLength(3);
    expect(forwardsPerInvocation, "each owner relay invocation forwards exactly once").toEqual([
      1, 1, 1,
    ]);
    expect(new Set(receiverIds).size).toBe(1);
    expect(receiverIds[0]).toContain(deliveryId);
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/delivery.*unknown/i) });
    expect(await occurrences(sessionObjectNameOf(to), to, message)).toBe(1);
  },
);

it("retries a cause-wrapped storage reset instead of treating the recipient as missing", async () => {
  const sender = await webSessionInObject();
  const target = await webSessionInObject();
  const message = "Deliver through a wrapped receiver error";
  const deliveryId = "wrapped-reset";

  const delivery = vi
    .spyOn(Agent.prototype, "deliver")
    .mockRejectedValueOnce(
      new Error("The session delivery transaction failed", { cause: new Error(STORAGE_RESET) }),
    );

  expect(
    await withDeliveryClock(() => send(sender, { id: target, message, deliveryId })),
  ).toMatchObject({
    ok: true,
    status: "started",
    deliveryId,
  });
  expect(delivery).toHaveBeenCalledTimes(2);
  expect(delivery.mock.calls[1]?.[0].requestId).toBe(delivery.mock.calls[0]?.[0].requestId);
  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(1);
});

it.each(["abort", "budget"])(
  "makes no new receiver call when the sender reaches its %s during retry backoff",
  async (stop) => {
    const sender = await webSessionInObject();
    const target = await webSessionInObject();
    const message = "Do not retry this delivery after stopping";
    const deliveryId = "stopped-relay";
    const realSetTimeout = globalThis.setTimeout;
    const now = Date.now.bind(Date);
    let replyLost = false;
    let backingOff = false;
    let advanced = false;

    const deliverFrom = Agent.prototype.deliverFrom;

    const relay = vi.spyOn(Agent.prototype, "deliverFrom").mockImplementationOnce(async function (
      this: Agent,
      ...args
    ) {
      expect(await deliverFrom.apply(this, args)).toMatchObject({ ok: true });
      replyLost = true;

      throw new Error(STORAGE_RESET);
    });

    const delivery = vi.spyOn(Agent.prototype, "deliver").mockResolvedValue({ ok: true });
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + (advanced ? 60_000 : 0));

    const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation((fn, delay, ...args) => {
      if (!replyLost || backingOff || delay === undefined || delay <= 0 || delay >= 250)
        return realSetTimeout(fn, delay, ...args);

      backingOff = true;
      advanced = stop === "budget";

      return realSetTimeout(fn, 100, ...args);
    });

    try {
      const outcome = await send(
        sender,
        { id: target, message, deliveryId },
        stop === "abort" ? () => backingOff : undefined,
      ).then(
        (result) => ({ result }),
        () => ({ aborted: true }),
      );

      expect(backingOff).toBe(true);

      if (stop === "abort") expect(outcome).toEqual({ aborted: true });
      else
        expect(outcome).toMatchObject({
          result: { ok: false, error: expect.stringMatching(/delivery.*unknown/i) },
        });

      await new Promise<void>((resolve) => realSetTimeout(resolve, 250));
      expect(relay).toHaveBeenCalledTimes(1);
      expect(delivery).toHaveBeenCalledTimes(1);
      expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(0);
    } finally {
      timer.mockRestore();
      clock.mockRestore();
    }
  },
);

it("handles a committed worker report when its owner-hosted parent resets before arming the wake", async () => {
  const parent = await webSessionInOwner();
  const worker = await workerInObject(parent.publicId);

  await waitForTurnToSettle(worker);
  await waitForTurnToSettle(parent.publicId);

  const parentAddress = await runInDurableObject(
    object(worker),
    (agent) => agent["adopted"]?.parentPublicId,
  );

  if (parentAddress === undefined) throw new Error("Missing worker parent address");

  const message = "Handle the report after the shared owner resets";
  const deliveryId = "owner-parent-wake-retry";
  const { handled } = recordHandling(message);
  let handledBeforeReset: number | undefined;

  await runInDurableObject(owner(), (agent, state) => {
    const writeChildReport = agent["writeChildReport"].bind(agent);

    agent["writeChildReport"] = (conversation, input) => {
      if (input.requestId !== deliveryId) return writeChildReport(conversation, input);

      const commit = conversation.commit.bind(conversation);
      const arm = agent["arm"];

      agent["arm"] = () => Effect.void;
      conversation.commit = (change, context, options) =>
        commit(change, context, options).then((result) => {
          handledBeforeReset = handled.mock.calls.length;
          state.abort(STORAGE_RESET);

          return result;
        });

      return writeChildReport(conversation, input).finally(() => {
        conversation.commit = commit;
        agent["arm"] = arm;
      });
    };
  });

  let committedAtRetry = false;
  const childReport = Agent.prototype.childReport;

  const report = vi.spyOn(Agent.prototype, "childReport").mockImplementation(async function (
    this: Agent,
    input,
  ) {
    if (handledBeforeReset !== undefined)
      committedAtRetry = await this["harness"].commit(
        async (tx) =>
          (await tx.submissionByRequest(
            parent.conversation,
            `session-message:worker:${worker}:${deliveryId}`,
          )) !== undefined,
        BACKGROUND_CONTEXT,
      );

    return childReport.call(this, input);
  });

  const result = await withDeliveryClock(() =>
    send(worker, { id: parentAddress, message, deliveryId }),
  );

  expect(handledBeforeReset).toBe(0);
  expect(committedAtRetry).toBe(true);
  expect(result).toEqual({
    ok: true,
    deliveryId,
    status: "sent",
    message: "Your report reached your parent session.",
  });
  expect(report.mock.calls.map(([input]) => input.requestId)).toEqual([deliveryId, deliveryId]);
  await expect
    .poll(() => transcriptOf("owner", String(parent.conversation)))
    .toContain("Handled the delivery");
  expect(await occurrences("owner", String(parent.conversation), message)).toBe(1);
  expect(handled).toHaveBeenCalledTimes(1);
});
