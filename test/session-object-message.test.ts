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
import { sessionOriginKey } from "../src/session-origin";
import { remoteParentKey } from "../src/session-facts";
import { GitHubThreads } from "../src/github-inbox";
import { SlackThreads } from "../src/slack-inbox";
import { AutomationRunDoc } from "../src/automations";
import { ConversationWorkspace } from "../src/workspace";
import { Coordination } from "../src/coordination";
import { Agent } from "../src/agent";

/**
 * A session that lives in its own object (`session-<16-character id>`) messaging a session its own
 * `reach` cannot name: `owner`'s `deliverFrom` rung.
 *
 * Inside a session object `reach` resolves only the one conversation it adopted and the remote
 * children it spawned, so every other name used to be refused with `No task/session`. `owner` keeps
 * the `home:`, `child-parent:` and `session-origin:` records that decide who may message whom, and
 * this rung asks it — never the local `reachesAll`, which reads any adopted conversation as
 * web-started whatever spawned it.
 *
 * Real Durable Objects, real storage and real RPC throughout: `createSession`, `createWebSession`
 * and `spawnChild` are the production creation paths, `Coordination.send` is the call the tool's
 * execute makes, and the transcripts are the objects' own. The fake provider answers the runs a
 * delivery starts; nothing here contacts a provider, a container or GitHub.
 */

/** What every seeded credential carries: a JWT with an account id and a far-future expiry. */
const ACCESS = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** The refresh token the seeded credential carries; no test here needs a refresh. */
const REFRESH = "test-refresh";

/** An OpenAI catalogue model, so a session started here is one this build knows. */
const MODEL = "gpt-6-luna";

/** The receipt a delivery handed to another object answers with (`Coordination.deliveryReceipt`). */
const REMOTE_RECEIPT =
  "It runs in its own session object, so the message was handed to the object hosting it: whether it joined a turn already in progress isn't visible from here.";

const owner = () => env.AGENT.getByName("owner");

/** The object that hosts a session: its home, named by the public id `owner` minted. */
const object = (publicId: string) => env.AGENT.getByName(sessionObjectNameOf(publicId));

/** One value in one object's key-value storage. */
function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

/** The conversation a session object adopted: the id its own transcripts are keyed by. */
function adoptedConversation(publicId: string) {
  return runInDurableObject(object(publicId), (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${publicId} adopted no conversation`);

    return adopted.conversation;
  });
}

/** Whether `agent` reads the conversation as a session started from the web app. */
function startedFromWeb(agent: Agent, conversation: ConversationId) {
  return agent["startedFromWeb"](conversation);
}

/** A Codex Responses SSE stream answering `text`, so a delivered turn ends cleanly. */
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

/**
 * A session the web app starts while the `web` switch is off: `owner` hosts it, as it does on main.
 */
async function webSessionInOwner(workspace?: { repository: string }) {
  await owner().setSessionObjects(false);

  const created = await owner().createSession(workspace === undefined ? {} : { workspace });

  if (!("id" in created)) throw new Error(`owner refused the start: ${JSON.stringify(created)}`);

  const conversation = await stored<ConversationId>("owner", `session:${created.id}`);

  if (conversation === undefined) throw new Error(`owner hosts no session ${created.id}`);

  return { publicId: created.id, conversation };
}

/** A web session `owner` creates in an object of its own, through the one web creation path. */
async function webSessionInObject() {
  await owner().setSessionObjects(false, undefined, { web: true });

  const created = await owner().createWebSession({ model: MODEL, requestId: crypto.randomUUID() });

  if ("error" in created) throw new Error(`the web creation was refused: ${created.error}`);

  return created.publicId;
}

/** A worker spawned from `parentPublicId` into an object of its own. */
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

/** The exact call `send_to_session`'s execute makes, inside the session object hosting `publicId`. */
function send(publicId: string, input: { id: string; message: string; deliveryId: string }) {
  return runInDurableObject(object(publicId), (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${publicId} adopted no conversation`);

    return Effect.runPromise(agent["coordination"].send(adopted.conversation, input));
  });
}

/** One session's transcript as the object hosting it serves it, or the empty string for none. */
async function transcriptOf(name: string, id: string) {
  return (await env.AGENT.getByName(name).transcript(id)) ?? "";
}

/** How many times `needle` appears in `id`'s transcript, read through a fresh stub each time. */
async function occurrences(name: string, id: string, needle: string) {
  return (await transcriptOf(name, id)).split(needle).length - 1;
}

/**
 * `owner`'s key-value calls, from here until the spies are restored, and **only** those: the spies
 * are installed on `owner`'s own storage instance, so a session object's reads and writes are not
 * recorded here.
 */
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

/**
 * Count the live-task scans (`isWorking`) one session object makes: its harness hands out a
 * conversation whose every commit counts `scanTasks` calls, whichever path opened it.
 */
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

/** The storage operations those spies recorded, as the counts a change is measured by. */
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

  // The owner is the only object with a credential: a session object reaches it through
  // OwnerServices, never by keeping a copy.
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access: ACCESS,
      refresh: REFRESH,
      // Outlives the test, so no OAuth refresh (which would need a write) is attempted.
      expires: Date.now() + 30 * 86_400_000,
    });
  });

  // Every run a delivery starts is answered by the fake provider, so nothing reaches a network.
  mockFetch(async () => answer("Noted"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("delivers a web session's message from its own object into a session owner hosts, once", async () => {
  const sender = await webSessionInObject();
  const target = await webSessionInOwner();

  // The trap this rung must not lean on: inside its own object the sender's adopted conversation
  // reads as web-started whatever spawned it, because it is ownerless and has no thread.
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

  // A repeat of the same tool call is the same input in the target's conversation: delivered once,
  // and still answered as the delivery it already was.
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

  // `owner`'s existing rung: the web session it hosts messages the one in its own object.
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

  // The reply is the new rung: the first session's own `reach` cannot name a conversation in
  // `owner`, so `owner` resolves it from its own records and delivers there.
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

  // The worker's own object reads its adopted conversation as web-started (the same trap). `owner`
  // decides the reach from the chain it recorded: the worker, then the web conversation that
  // spawned it. A worker `owner` hosts with the same root may message any session, so this one does.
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

/** What a session in an object of its own is told about a target `owner` will not place. */
const REFUSAL = (id: string) => `No task/session with id \`${id}\`.`;

it("refuses a sender whose root is a GitHub or Slack thread, as main did", async () => {
  const parent = await webSessionInOwner();
  const worker = await workerInObject(parent.publicId);
  const target = await webSessionInObject();
  const message = "This must never arrive";

  // The root conversation of the worker becomes a GitHub thread, then a Slack one: neither is a
  // session the owner typed in, so the sender keeps main's family-only reach.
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

  // The run `owner` records on the root conversation. Main's messaging gate never reads it —
  // `startedFromWeb` is `sessionOrigin(root).kind === "web"` — so an `owner`-hosted worker under
  // this root may message any session, and the worker in its own object must reach the same ones.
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
  // A checkout of its own, so the worker gets a workspace a read-only spawn can inherit.
  const parent = await webSessionInOwner({ repository: "octo/app" });
  const worker = await workerInObject(parent.publicId, "ask");
  const target = await webSessionInObject();
  const message = "A read-only worker may not steer another session";
  const conversation = await adoptedConversation(worker);

  // The sender's own object keeps its workspace: `owner` holds none for it, so this narrowing can
  // only happen here, and it can only narrow what `owner` would allow.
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

  // Nothing was asked: the refusal is the sender's own, and `owner` never saw the message.
  expect(deliverFrom).not.toHaveBeenCalled();
  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(0);
}, 60_000);

it("refuses a session that names itself, as main does", async () => {
  const sender = await webSessionInObject();
  const message = "A message to myself";

  // Its own id twice: the canonical spelling and an upper-case one, which names the same session
  // (`canonicalSessionId` lower-cases a public id). Neither reaches `owner`'s records at all.
  for (const id of [sender, sender.toUpperCase()])
    expect(await send(sender, { id, message, deliveryId: `tool:self-${id}` })).toEqual({
      ok: false,
      error: `\`${id}\` is not a task this session spawned or its parent.`,
    });

  // A worker in its own object naming itself: the same refusal, from the two ids alone.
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

  // Main's own answer for a session hosted in `owner`: `reach` refuses the self-send, and the
  // session-object rung must not have widened that for the sessions it adds.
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

it("refuses unknown ids, ids whose records do not match, and another session's worker", async () => {
  const sender = await webSessionInObject();
  const message = "Nothing may be delivered to this";

  const unknown = mintObjectSessionId();

  expect(await send(sender, { id: unknown, message, deliveryId: "tool:unknown" })).toEqual({
    ok: false,
    error: REFUSAL(unknown),
  });

  // A home that names an object other than `session-<id>`: `owner`'s own write always names its
  // own object, so this id is not a session anything can reach.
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

  // A worker another session spawned: its home is real, but its parent is not this sender, so a
  // web session may not reach it — exactly as a web session `owner` hosts may not.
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

  // A target whose creation is still in flight: its home and origin are written, its object has
  // not adopted the session yet. Nothing can be delivered to a name like that, and `owner` refuses
  // in main's words rather than passing the object's own error back.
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
  // The deployed state: session objects have never been turned on, so this session is one `owner`
  // hosts and nothing is homed.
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

  // Read before the assertions, whose own reads these spies would count.
  const gets = spies.get.mock.calls.map((call) => {
    const [first] = call;

    return Array.isArray(first) ? first.map(String) : [String(first)];
  });

  // Main's two miss reads and nothing else: no `home:` key, no sender state, no RPC.
  expect(gets).toEqual([[`session:${target}`], [`child-parent:${target}`]]);
  expect(counted(spies)).toEqual({ get: 2, put: 0, list: 0, delete: 0 });
  expect(deliverFrom).not.toHaveBeenCalled();
}, 60_000);

it("costs one refused RPC and no write when owner's records place no target", async () => {
  const sender = await webSessionInObject();
  const target = mintObjectSessionId();

  // The sender's own first facts push is settled before the spies go in, so what they record is
  // the send and not something its object happened to write beside it.
  await expect.poll(() => owner().remoteFact(sender), { timeout: 10_000 }).toBeDefined();

  const spies = await countStorage();

  expect(
    await send(sender, { id: target, message: "Nobody is here", deliveryId: "tool:miss" }),
  ).toEqual({ ok: false, error: REFUSAL(target) });

  // The sender's own origin (its `child-parent:` and `session-origin:` records), the two edges in
  // one batched read, the alias, and the target's three records in one batched read. No write.
  expect(spies.get.mock.calls.length).toBe(5);
  expect(counted(spies)).toEqual({ get: 5, put: 0, list: 0, delete: 0 });

  expect(await occurrences(sessionObjectNameOf(target), target, "Nobody is here")).toBe(0);
}, 60_000);

it("refuses cleanly when owner is one deploy behind and has no deliverFrom", async () => {
  const sender = await webSessionInObject();
  const target = await webSessionInOwner();
  const message = "Version skew, owner side";
  const conversation = await adoptedConversation(sender);

  // An `owner` one deploy behind has no such method: Durable Object RPC rejects the call, and the
  // sender catches the rejection and answers the refusal main gave, never a thrown tool call. The
  // rejection is driven through a `Coordination` wired as the sender's own, so the test asserts the
  // catch without workerd logging an escaped RPC error on the owner's side.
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

  // A delivery that predates the receipt — every existing one — answers exactly as it did, and
  // reads no live task for a status.
  expect(await object(plain).deliver({ requestId: "plain", content: "No receipt" })).toEqual({
    ok: true,
  });
  expect(plainScans.scans()).toBe(0);

  // The rung asks for the receipt: `isWorking` is five statuses with two queries each, so ten
  // scans on an idle target. This is the whole added cost, and it is the target object's.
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

  // A target object one deploy behind answers `{ ok: true }` and no status: a delivery, which gets
  // the receipt a delivery handed to an object has always had.
  vi.spyOn(Agent.prototype, "deliver").mockResolvedValueOnce({ ok: true });

  expect(await send(sender, { id: target, message, deliveryId: "tool:old-target" })).toEqual({
    ok: true,
    deliveryId: "tool:old-target",
    status: "sent",
    message: REMOTE_RECEIPT,
  });

  // A build that answers the status says whether the message steered or started, and the sender's
  // receipt is the one a session `owner` hosts would get.
  vi.spyOn(Agent.prototype, "deliver").mockResolvedValueOnce({ ok: true, status: "steered" });

  expect(await send(sender, { id: target, message, deliveryId: "tool:new-target" })).toEqual({
    ok: true,
    deliveryId: "tool:new-target",
    status: "steered",
    message:
      "It is mid-run, so the message is folded into its current turn at the next stopping point.",
  });

  // Neither was delivered for real: the object's own `deliver` answers were the fake ones.
  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(0);
}, 60_000);
