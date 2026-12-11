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
import { GitHubThreads } from "../src/github-inbox";
import { SlackThreads } from "../src/slack-inbox";
import { ConversationWorkspace } from "../src/workspace";
import { Agent } from "../src/agent";

/**
 * A session `owner` hosts messaging a session that lives in its own object (`session-<16-character
 * id>`).
 *
 * `owner` is the directory, so the two names `send_to_session` knew were a conversation it hosts and
 * a remote child of the caller's own. A web session the owner started in an object of its own is
 * neither: it is recorded only by `home:<public id>` and `session-origin:<public id>` (no
 * `child-parent:`), so before this change it read as `No task/session`. A sender that may reach
 * every session — one started from the web app — can now message it, decided from `owner`'s own
 * records and delivered by the existing remote path.
 *
 * Real Durable Objects, real storage and real RPC throughout: `createSession` and `createWebSession`
 * are the production creation paths, `Coordination.send` is the call the tool's execute makes, and
 * the transcript read is the target object's own. The fake provider answers the runs a delivery
 * starts; nothing here contacts a provider, a container or GitHub.
 */

/** What every seeded credential carries: a JWT with an account id and a far-future expiry. */
const ACCESS = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** The refresh token the seeded credential carries; no test here needs a refresh. */
const REFRESH = "test-refresh";

/** An OpenAI catalogue model, so a session started here is one this build knows. */
const MODEL = "gpt-6-luna";

const owner = () => env.AGENT.getByName("owner");

/** The object that hosts a session: its home, named by the public id `owner` minted. */
const object = (publicId: string) => env.AGENT.getByName(sessionObjectNameOf(publicId));

/** One value in one object's key-value storage. */
function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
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

/** The keys one `get` call read: the batched array of keys, or the single key. */
function getKeys(call: readonly unknown[]): string[] {
  const [first] = call;

  return Array.isArray(first) ? first.map(String) : [String(first)];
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

/** A Codex Responses SSE stream answering `text`, so a delivered turn ends cleanly. */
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

/**
 * A session the web app starts while the `web` switch is off: `owner` hosts it, as it does on main,
 * and its root conversation is what makes it a session started from the web app.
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

/** The conversation a session object adopted: the id its own transcripts are keyed by. */
function adoptedConversation(publicId: string) {
  return runInDurableObject(object(publicId), (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${publicId} adopted no conversation`);

    return adopted.conversation;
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

/** Whether `agent` reads the conversation as a session started from the web app. */
function startedFromWeb(agent: Agent, conversation: ConversationId) {
  return agent["startedFromWeb"](conversation);
}

/** The exact call `send_to_session`'s execute makes, in `owner`, for the session `caller` names. */
function send(caller: ConversationId, input: { id: string; message: string; deliveryId: string }) {
  return runInDurableObject(owner(), (agent) =>
    Effect.runPromise(agent["coordination"].send(caller, input)),
  );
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

it("delivers a web-started session's message to a web session in its own object, once", async () => {
  const sender = await webSessionInOwner();

  // The rule this rung rides on, from `owner`'s own conversation: a session started from the web app
  // may reach every session.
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

  // It arrived in the target's own object, labelled with the sender's address: a session's message,
  // not a parent's (`your parent session` is what a remote child of the caller is told).
  const transcript = await transcriptOf(sessionObjectNameOf(target), target);

  expect(transcript).toContain(`[Message from session ${String(sender.conversation)}]`);
  expect(transcript).toContain(
    `Session \`${String(sender.conversation)}\` sent this with send_to_session.`,
  );
  expect(transcript).not.toContain("Your parent session");
  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(1);

  // A repeat of the same delivery id is the same input in the target's object, so it is not
  // delivered twice — nor refused: the sender repeats a delivery that may have been cut off.
  expect(await send(sender.conversation, { id: target, message, deliveryId })).toMatchObject({
    ok: true,
    deliveryId,
    status: "sent",
  });

  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(1);
}, 60_000);

it("keeps two senders' identical delivery ids apart, so neither message is dropped", async () => {
  // Both are web sessions `owner` hosts, and both name their delivery `tool:1`: a delivery id is the
  // caller's, and tool task ids are numbered inside each sender's own object.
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

  // The setting gates what `owner` creates, as it does for a remote child: the home and origin
  // records stay, so a session made while it was on stays reachable when it is off.
  await owner().setSessionObjects(false);

  const message = "Delivered after the switch went off";

  expect(
    await send(sender.conversation, { id: target, message, deliveryId: "tool:switch-off" }),
  ).toMatchObject({ ok: true, status: "sent" });

  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(1);
}, 60_000);

it("refuses a sender the existing rule does not let reach every session", async () => {
  // A checkout of its own, so the workspace has a config a read-only flag can be set on.
  const sender = await webSessionInOwner({ repository: "octo/app" });
  const target = await webSessionInObject();
  const refusal = `No task/session with id \`${target}\`.`;
  const message = "This should never arrive";

  // A session whose root is a GitHub thread rather than the composer: not web-started, so the rule
  // that lets a web session reach every session does not apply to it.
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

  // The same sender, web-started but read-only (a reviewer): it must not steer a session outside its
  // own family, exactly as the local rule already says.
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

  // A real web session, so this deployment has recorded a home and the flag that gates the read is
  // set: the refusal below is the home check, not `homesRecorded`.
  const known = await webSessionInObject();

  expect(await stored("owner", homeKey(known))).toBe(sessionObjectNameOf(known));

  // An id whose records disagree with the object it names: `owner`'s own write always names
  // `session-<id>`, so a home that names another object is not a session this object can reach.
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

/** A refusal's storage cost: the two existing miss reads, then the one batched read, and no write. */
const REFUSED_TARGET = { get: 3, put: 0, list: 0, delete: 0 };

it("refuses a target another session spawned in its own object, and writes nothing", async () => {
  const sender = await webSessionInOwner();
  const target = mintObjectSessionId();

  // `owner`'s records for a worker another session spawned: a home, a parent that is not the sender,
  // and (defence in depth) a web origin a later creation path could also write.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      "homes:any": true,
      [homeKey(target)]: sessionObjectNameOf(target),
      [`child-parent:${target}`]: mintObjectSessionId(),
      [sessionOriginKey(target)]: { kind: "web", at: Date.now() },
    }),
  );

  // The instance reads the durable flag it has not seen yet, so the refusal below is the record
  // check rather than the in-memory gate.
  await owner().hasHomes();

  const spies = await countStorage();
  const message = "Another session's worker";

  const sent = await send(sender.conversation, {
    id: target,
    message,
    deliveryId: "tool:spawned-elsewhere",
  });

  const total = counted(spies);

  // Main's own words for a name `reach` cannot place: a spawned child in its own object is its
  // parent's to reach, not any web session's, and nothing is delivered or written.
  expect(sent).toEqual({ ok: false, error: `No task/session with id \`${target}\`.` });
  expect(total).toEqual(REFUSED_TARGET);
  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(0);
}, 60_000);

it("refuses a target whose home has no origin record, and writes nothing", async () => {
  const sender = await webSessionInOwner();
  const target = mintObjectSessionId();

  // A home that names its own object and no origin record: `owner` cannot say how it came to be
  // (a create that died before the put would leave no home at all), so it is not a session this
  // rung may reach.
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

  // A worker here, not in an object of its own: its root is the web session that spawned it, so
  // `owner`'s existing rule already lets it reach any session, and the rung rides on that rule
  // unchanged — it neither widens nor narrows what a worker could do to a session hosted here.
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

  // The premise: no session object was ever created here, so `homes:any` was never written.
  expect(await stored("owner", "homes:any")).toBeUndefined();

  const spies = await countStorage();

  // The gate is synchronous and in memory, so the sender's own state (its workspace, its origin)
  // is not read either: those go through the harness's SQLite store, which the KV spies cannot see.
  const snapshots = await runInDurableObject(owner(), (agent) =>
    vi.spyOn(agent["harness"], "snapshot"),
  );

  const target = mintObjectSessionId();

  const sent = await send(sender.conversation, {
    id: target,
    message: "Nothing is homed",
    deliveryId: "tool:no-homes",
  });

  // Read before the assertions below, whose own reads the same spy counts.
  const gets = spies.get.mock.calls.map(getKeys);
  const total = counted(spies);
  const documents = snapshots.mock.calls.map((call) => call[0]);

  expect(sent).toEqual({ ok: false, error: `No task/session with id \`${target}\`.` });

  // No read of the sender's workspace (the read-only leg of the rule) and no walk of its origin
  // (the web-started leg): the in-memory gate answers first.
  expect(documents).not.toContain(ConversationWorkspace);
  expect(documents).not.toContain(GitHubThreads);
  expect(documents).not.toContain(SlackThreads);

  // Exactly the two reads a miss cost before this change: the alias and the recorded parent. The
  // rung answers from the in-memory flag and touches nothing, so no `home:` key is read at all.
  expect(gets).toEqual([[`session:${target}`], [`child-parent:${target}`]]);
  expect(total).toEqual({ get: 2, put: 0, list: 0, delete: 0 });
}, 60_000);

it("reads one batched get on a miss, and nothing on a hit", async () => {
  const sender = await webSessionInOwner();
  const target = await webSessionInObject();

  // The target's own first facts push is settled before the spies go in, so what they record is the
  // send and nothing the target object happened to send beside it.
  await expect.poll(() => owner().remoteFact(target), { timeout: 10_000 }).toBeDefined();

  // Its object takes the message without running it: this test measures `owner`'s storage
  // operations for a delivery, not the target's work (the tests above deliver for real).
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

  // A miss on the existing lookups costs what it did (the alias, the recorded parent), then the one
  // batched read of `owner`'s three records — the same keys `sessionFacts` reads — then the home the
  // delivery resolves to reach the object at all. No write of any kind.
  expect(reads).toEqual([
    [`session:${target}`],
    [`child-parent:${target}`],
    [homeKey(target), `child-parent:${target}`, sessionOriginKey(target)],
    [homeKey(target)],
  ]);
  expect(total).toEqual({ get: 4, put: 0, list: 0, delete: 0 });

  // A target `owner` hosts itself is a hit of the existing lookups: the rung is never consulted, so
  // no `home:` key is read for it, whatever else the local delivery costs.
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

  // The trap this change must not fall into: inside a session object the adopted conversation is
  // `ownerless` with no thread to say otherwise, so the sender reads as web-started there.
  expect(
    await runInDurableObject(object(sender), (agent) => startedFromWeb(agent, conversation)),
  ).toBe(true);

  // And the homed rung answers nothing there: only `owner` keeps the records, and it is the only
  // object allowed to decide that a sender may reach a session outside its own family. `send` asks
  // it (`deliverFrom`) rather than taking the local answer, so the message arrives.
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

  // The owner disconnects ChatGPT: the target can no longer run on its model, and (unlike a spawned
  // worker) it has no parent to notice the run that would fail.
  await runInDurableObject(owner(), (_, state) => state.storage.delete("credential:openai"));

  const message = "Work the target cannot do";

  // The local message path's own words for the same situation (`Coordination.send` refuses a local
  // target whose model cannot run before it submits): the sender is told, and nothing is submitted.
  expect(
    await send(sender.conversation, { id: target, message, deliveryId: "tool:no-model" }),
  ).toEqual({ ok: false, error: "Connect ChatGPT first" });

  expect(await occurrences(sessionObjectNameOf(target), target, message)).toBe(0);
}, 60_000);

it("leaves an automated delivery on its existing path when the model cannot run", async () => {
  const target = await webSessionInObject();

  // The owner disconnects ChatGPT after the draft was opened. A draft watch (or a review hand-off)
  // must still be admitted, or its adapter reads the refusal as `retry` and the watch never leaves
  // this rung, so a stuck draft never reaches the owner's Feed.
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

  // The account's subscriptions cannot be read (`ownerConnected` is what a session object borrows):
  // the preflight cannot say the target can run, so the sender is told the generic refusal rather
  // than the raw operation message, and nothing is submitted.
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

  // Its object restarting mid-delivery: Durable Object RPC rejects the call.
  vi.spyOn(Agent.prototype, "deliver").mockImplementationOnce(() => {
    throw new Error('The RPC receiver does not implement the method "deliver".');
  });

  // A remote child's delivery keeps main's typed failure: the tool reports a failed call (which
  // `tool_failures` counts), not ordinary text a reader would take for a delivered message. The new
  // homed path is the one that turns a rejected call into a refusal the sender is told.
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

  // A message is what this change reaches: waiting on and cancelling such a session keep the answer
  // `main` gives them (`No task/session`, and cancel_task's own sentence), while task_status now
  // reads it from `owner`'s own records, as if both sessions were hosted there.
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

  // An object one deploy behind that has no such path: Durable Object RPC rejects the call. (The
  // runtime logs that rejection on the object side; what the sender is told is the assertion.)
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

  // A refusal, not a half-delivery: nothing reached the target, and `owner` wrote nothing.
  expect(counted(failed)).toEqual({ get: 4, put: 0, list: 0, delete: 0 });
  expect(await occurrences(name, target, message)).toBe(0);

  // An answer this build does not know (an older build, a stub answering `{}`): refused in `owner`'s
  // own words rather than handed to the tool as an empty error next to a delivered receipt.
  missing.mockResolvedValueOnce({ ok: false, error: "" });

  expect(
    await send(sender.conversation, { id: target, message, deliveryId: "tool:no-error" }),
  ).toEqual({ ok: false, error: `\`${target}\` did not take the message.` });

  expect(await occurrences(name, target, message)).toBe(0);
}, 60_000);
