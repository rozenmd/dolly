import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import { mockFetch } from "./titles";
import { sessionObjectNameOf } from "./session-id";
import { Agent, type SessionCreation } from "../src/agent";
import { sessionDirKey, type SessionDirRecord } from "../src/session-directory";
import { sessionOriginKey } from "../src/session-origin";
import { homeKey } from "../src/session-home";
import { remoteFactsKey, type SessionFacts } from "../src/session-facts";
import type { PublicSessionId } from "../src/session-id";
import { sessionMetadataKey, type SessionMetadata } from "../src/model-defaults";
import { ConversationWorkspace } from "../src/workspace";

/**
 * A web-app session `owner` starts itself, in an object of its own, through the one creator the worker
 * path already uses (`Agent.createWebSession` → `createSessionObject`). `POST /api/sessions` reaches it
 * through `startSession`, for a start whose own kind's switch is on (test/session-web-start.test.ts
 * walks that whole path); these tests call it directly, so they own every step of a creation.
 *
 * What they prove, through the production paths and real Durable Objects: a web creation's writes are
 * one claim put (`create:<requestId>`, the home, the `session-origin:` record, the open marker and the
 * gate's flag), the session object's own setup, and its own publication — which removes the marker;
 * nothing is listed before the object's first push; a repeat of a finished creation answers the same
 * session and does nothing at all; a create that dies after its claim is finished by `owner`'s own alarm,
 * even across a restart, and the wake it needs is scheduled before the claim is written; the input is
 * validated before anything is claimed; the switch is enforced by the creator; a fallback start is
 * recorded in the session object; and nothing secret reaches the object's storage.
 *
 * Real Durable Objects and real storage throughout. No test prompts a session, so no model is called;
 * the fake provider is installed and unused, and no test runs a shell command or a git operation.
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** An OpenAI catalogue model, so a session started here is one this build knows. */
const MODEL = "gpt-6-luna";

/** A web creation's shape, and a spawned worker's, as the one creator takes them. */
type WebCreation = Extract<SessionCreation, { kind: "web" }>;

type WorkerCreation = Extract<SessionCreation, { kind: "worker" }>;

/** `true` when `T` has no field `K`, so a shape that gains one fails to compile. */
type HasNoField<T, K extends PropertyKey> = K extends keyof T ? { unexpected: K } : true;

/** A type that must be `true`: an overlap above is this constraint's failure, not a silent alias. */
type Assert<T extends true> = T;

/**
 * The two records a claim put can write are exclusive **by type**, not by a comment: a web creation has
 * no `parent` to write a `child-parent:` from, and a worker creation has no `meta` (a worker's claim put
 * writes its parent and its branches). These two lines are the test — `pnpm typecheck` compiles this
 * file, so either shape gaining the other's field is a compile error — and the tests below check the
 * same thing at runtime, in the keys `owner` really stores.
 */
export type WebCreationHasNoParent = Assert<HasNoField<WebCreation, "parent">>;

export type WorkerCreationHasNoMeta = Assert<HasNoField<WorkerCreation, "meta">>;

const owner = () => env.AGENT.getByName("owner");

/** One value in one object's key-value storage. */
function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

/** One key removed from one object's key-value storage. */
function removed(name: string, key: string) {
  return runInDurableObject(
    env.AGENT.getByName(name),
    async (_, state) => !(await state.storage.list({ prefix: key, limit: 1 })).has(key),
  );
}

/** Every key one object's own key-value storage holds. */
function keysOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);
}

/** One session's directory record as stored, or undefined when nothing wrote one. */
function recordOf(publicId: PublicSessionId) {
  return stored<SessionDirRecord>("owner", sessionDirKey(publicId));
}

/** The conversations one object's own Pi storage holds. */
function conversationsOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const page = await agent["harness"].commit(
      (tx) => tx.scanConversations({}, 10),
      BACKGROUND_CONTEXT,
    );

    return page.items.map((record) => String(record.id));
  });
}

/** The workspace document one object wrote for its own conversation. */
function workspaceOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const conversation = agent["adopted"]?.conversation;

    if (conversation === undefined) throw new Error("the session object adopted no conversation");

    return agent["harness"].snapshot(ConversationWorkspace, conversation, BACKGROUND_CONTEXT);
  });
}

/** The tools document one object wrote for its own conversation. */
function toolsOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const conversation = agent["adopted"]?.conversation;

    if (conversation === undefined) throw new Error("the session object adopted no conversation");

    return agent["harness"].snapshot(AgentDoc, conversation, BACKGROUND_CONTEXT);
  });
}

/** One session object's own conversation id, which its storage keys are written under. */
async function conversationOf(name: string): Promise<ConversationId> {
  const conversation = await runInDurableObject(
    env.AGENT.getByName(name),
    (agent) => agent["adopted"]?.conversation,
  );

  if (conversation === undefined) throw new Error("the session object adopted no conversation");

  return conversation;
}

/**
 * `owner`'s key-value calls, from here until the spies are restored, and **only** those: the spies are
 * installed on `owner`'s own storage instance (the runtime hands the same object to `ctx.storage`), so a
 * session object's writes — which share the runtime's prototype implementation — are not recorded here.
 */
function countStorage() {
  return runInDurableObject(owner(), (_, state) => {
    const spies = {
      get: vi.spyOn(state.storage, "get"),
      put: vi.spyOn(state.storage, "put"),
      list: vi.spyOn(state.storage, "list"),
      delete: vi.spyOn(state.storage, "delete"),
    };

    // `vi.spyOn` hands back the spy already installed on this instance, history included: clear it, so
    // this window is what the test measures and not the previous one's calls.
    for (const spy of Object.values(spies)) spy.mockClear();

    return spies;
  });
}

/**
 * Every object's `list` calls, which is what the one measurement that has to span an eviction needs: a
 * started instance probes the open markers from its own storage, so an instance spy would miss it. The
 * `create-open` prefix (both creations' markers: agent.ts's `CREATION_MARKER_PREFIX`) is only ever
 * asked for here, so the filter is exact.
 */
function countEveryList() {
  return runInDurableObject(owner(), (_, state) => ({
    list: vi.spyOn(Object.getPrototypeOf(state.storage), "list"),
  }));
}

/** The `list` calls that are repair passes: the marker prefix, at the pass's own page size. */
function passesOf(spies: { list: { mock: { calls: readonly unknown[][] } } }) {
  return spies.list.mock.calls.filter((call) => {
    // SAFETY: the storage API's only `list` overload takes one options object, so a recorded call's
    // first argument is the options this test passed it.
    const options = call[0] as { prefix?: string; limit?: number } | undefined;

    return options?.prefix === "create-open" && options.limit === 8;
  }).length;
}

/** The prefix each recorded `list` call asked for, so a probe is counted by its own prefix. */
function listPrefixes(spies: { list: { mock: { calls: readonly unknown[][] } } }) {
  return spies.list.mock.calls.map((call) => {
    // SAFETY: the storage API's only `list` overload takes one options object, so a recorded call's
    // first argument is the options this test passed it, and `prefix` is what it asked for.
    const options = call[0] as { prefix?: string } | undefined;

    return options?.prefix;
  });
}

/** How many times those calls read one prefix, which is what a repair pass costs when it is due. */
function probesOf(spies: { list: { mock: { calls: readonly unknown[][] } } }, prefix: string) {
  return listPrefixes(spies).filter((listed) => listed === prefix).length;
}

/** The keys one `get` call read: the batched array of keys, or the single key. */
function getKeys(call: readonly unknown[]): string[] {
  const [first] = call;

  return Array.isArray(first) ? first.map(String) : [String(first)];
}

/** The keys one `put` call wrote: the entries object it was handed, or the single key. */
function putKeys(call: readonly unknown[]): string[] {
  const [first, ...rest] = call;

  if (rest.length > 0) return [String(first)];

  // SAFETY: the entries form hands `put` one object, whose own keys are the keys it writes.
  return Object.keys(first as object);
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

/** A web creation, through the owner-only method the later route will call. */
function createWebSession(input: {
  requestId?: string;
  model?: string;
  workspace?: { repository: string };
  orchestrator?: boolean;
  startedOn?: {
    from: string;
    to: string;
    returnThinkingLevel: "high";
    speed?: "standard" | "fast";
  };
}) {
  return owner().createWebSession({ model: MODEL, ...input });
}

/** The public id a create answered, or a failure that names what it said instead. */
function created(answered: { publicId: string } | { error: string }): PublicSessionId {
  if ("error" in answered) throw new Error(`owner refused the web creation: ${answered.error}`);

  // SAFETY: `createSessionObject` mints every id through `mintObjectSessionId`, so this is one.
  return answered.publicId as PublicSessionId;
}

/** The switch this change is gated by, on and alone: the worker switch stays off. */
async function switchWebOn() {
  await owner().setSessionObjects(false, undefined, { web: true });
}

/** The credential the fake provider's model needs, in `owner` (its only holder). */
async function connectOpenAI() {
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      // Outlives the test, so no OAuth refresh (which would need a write) is attempted.
      expires: Date.now() + 30 * 86_400_000,
    });
  });
}

/** Send the push the hold above held back, as the object's own coalesced timer would. */
async function pushFacts(name: string) {
  await runInDurableObject(env.AGENT.getByName(name), (agent) => agent["flushRemoteFacts"]());
}

beforeEach(async () => {
  await reset();
  await connectOpenAI();

  // No test here prompts a session, so nothing calls the provider; the fake is in place so an object
  // that decides to (a title, a cheap one-shot) answers the same way in every run.
  mockFetch(async () => new Response("{}", { headers: { "Content-Type": "application/json" } }));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("writes one claim put for a web creation, publishes it, and removes its marker", async () => {
  await switchWebOn();

  const requestId = crypto.randomUUID();

  // The three RPCs the creation makes into the session's object, in the order it makes them.
  const adopt = vi.spyOn(Agent.prototype, "adopt");
  const begin = vi.spyOn(Agent.prototype, "begin");
  const published = vi.spyOn(Agent.prototype, "published");

  const puts = await countStorage();

  // Hold the object's first push at the RPC it sends, so "nothing is listed yet" below is a fact rather
  // than a race with the object's 250 ms coalescing timer. Every attempt is held until the release.
  const held = vi.spyOn(Agent.prototype, "sessionFacts").mockResolvedValue({ stored: false });

  const publicId = created(
    await createWebSession({ requestId, workspace: { repository: "octo/app" } }),
  );

  const home = sessionObjectNameOf(publicId);

  // What `owner` did for one web creation: the validation's four reads (the subscriptions and the Go
  // model list, as `startSession` reads them), the claim, the one put, the delete that says it is
  // published, and the three reads its own publication makes (no parent's registry to check, its origin
  // record, its home). The batched settings read is the new session object borrowing `owner`'s defaults
  // when it starts (`remoteDefaults`), which is that object's own cost, not the creation's.
  //
  // One read is the search assignment's (search-assignment.ts): a new parentless session reads the
  // current number once — the extra key this creation costs, and the only one. The claim is read on its
  // own, one key, as it always was.
  expect(puts.get.mock.calls.map((call) => call[0])).toEqual([
    // The claim first: a repeat answers it before anything is validated.
    `create:${requestId}`,
    // The model's subscription, settled as `startSession` settles it: three credentials (one
    // connected, two not) and the Go account's model list.
    "credential:openai",
    "credential:anthropic",
    "credential:opencode-go",
    "opencode-go:models",
    // The object this session's feed pushes to, decided before the claim records it.
    "search-shard:current",
    [
      "settings:default-model",
      "settings:default-effort",
      "settings:default-speed",
      "settings:auto-fallback",
      "settings:fallback-model",
      "settings:fallback-effort",
      "settings:fallback-speed",
      "opencode-go:models",
      "settings:claude-transport",
    ],
    `child-parent:${publicId}`,
    sessionOriginKey(publicId),
    homeKey(publicId),
  ]);
  expect(counted(puts)).toEqual({ get: 10, put: 1, list: 0, delete: 1 });

  /** Every recorded call, in the order the runtime made them: vitest numbers all spies together. */
  const sequence = () =>
    [
      ...puts.put.mock.calls.map((call, index) => ({
        order: puts.put.mock.invocationCallOrder[index],
        text: `put ${putKeys(call).join(",")}`,
      })),
      ...puts.delete.mock.calls.map((call, index) => ({
        order: puts.delete.mock.invocationCallOrder[index],
        text: `delete ${String(call[0])}`,
      })),
      ...adopt.mock.calls.map((call, index) => ({
        order: adopt.mock.invocationCallOrder[index],
        text: `adopt ${call[0].publicId}`,
      })),
      ...begin.mock.calls.map((call, index) => ({
        order: begin.mock.invocationCallOrder[index],
        text: `begin ${call[0].spawnKey}`,
      })),
      ...published.mock.calls.map((_call, index) => ({
        order: published.mock.invocationCallOrder[index],
        text: "published",
      })),
    ]
      .sort((left, right) => left.order - right.order)
      .map((event) => event.text);

  // One put of five keys — the claim, the home, the origin record, the open marker and the routing
  // gate's flag — then the adoption, the session's own setup, the publication its creator owes it, and
  // the marker's removal. No `child-parent:` and no `child-branch:`, because a web session has no
  // parent and no spawn; no per-session record of the search assignment either, which lives in the
  // claim's own value.
  expect(sequence()).toEqual([
    `put create:${requestId},${homeKey(publicId)},${sessionOriginKey(publicId)},create-open:${publicId},homes:any`,
    `adopt ${publicId}`,
    // The claim key is the spawn key: the one durable name a create of this kind has.
    `begin create:${requestId}`,
    "published",
    `delete create-open:${publicId}`,
  ]);

  // What that put stored: the claim a repeat and the repair finish the creation from, the home the
  // routing gate reads, and `owner`'s own record that it created this session itself.
  expect(await stored("owner", `create:${requestId}`)).toEqual({
    publicId,
    model: MODEL,
    thinkingLevel: "medium",
    workspace: {
      config: {
        repository: "octo/app",
        ref: "HEAD",
        networkHosts: [],
        // Its own checkout, named after the id it was minted.
        branch: `dolly/session-${publicId}`,
      },
    },
    createdAt: expect.any(Number),
    workspaceId: expect.any(String),
    speed: "standard",
    autoFallback: true,
    // The claim's own copy of the assignment, in the same value a retry reads: no second write.
    searchShard: "search-1",
  });
  expect(await stored("owner", homeKey(publicId))).toBe(home);
  expect(await stored("owner", sessionOriginKey(publicId))).toEqual({
    kind: "web",
    at: expect.any(Number),
  });
  expect(await stored("owner", "homes:any")).toBe(true);

  // Published, so the marker it wrote is gone: it is the one state this path keeps beside the claim, and
  // a finished creation leaves none.
  expect(await removed("owner", `create-open:${publicId}`)).toBe(true);

  // Nothing of the parented kind, and nothing that would mean `owner` hosts this session: no parent, no
  // branch list, no `session:`/`session-alias:` for it and no `workspace:` record for the workspace its
  // claim names. Its meta is its own object's, keyed by that object's conversation, which `owner` holds
  // no record of at all.
  const keys = await keysOf("owner");
  const claim = await stored<{ workspaceId: string }>("owner", `create:${requestId}`);

  expect(keys).not.toContain(`child-parent:${publicId}`);
  expect(keys).not.toContain(`child-branch:${publicId}`);
  expect(keys).not.toContain(`session:${publicId}`);
  expect(keys).not.toContain(`session-alias:${publicId}`);
  expect(keys).not.toContain(`workspace:${claim?.workspaceId}`);

  // The session's own object: the kind travelled with the adoption (so a restart still knows what it
  // is), and its meta is here, not in `owner`.
  expect(
    await stored<{ kind?: string; begun?: boolean; publicId: string }>(
      home,
      "session-home:adopted",
    ),
  ).toMatchObject({ publicId, kind: "web", begun: true });

  const conversation = await conversationOf(home);

  expect(await stored<SessionMetadata>(home, sessionMetadataKey(conversation))).toEqual({
    createdAt: expect.any(Number),
    workspaceId: expect.any(String),
    speed: "standard",
    autoFallback: true,
  });

  // Its checkout, as `owner` built it: the repository it was started on, on its own branch.
  expect(await workspaceOf(home)).toMatchObject({
    config: { repository: "octo/app", ref: "HEAD", branch: `dolly/session-${publicId}` },
  });

  // Nothing is listed before its object reports: the row and the directory record are that push's.
  expect(await owner().remoteFact(publicId)).toBeUndefined();
  expect(await recordOf(publicId)).toBeUndefined();
  expect((await owner().sessions()).find((row) => row.id === publicId)).toBeUndefined();
  expect((await keysOf("owner")).filter((key) => key === sessionDirKey(publicId))).toEqual([]);

  held.mockRestore();
  await pushFacts(home);

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 20_000 })
    .toBe(true);

  // Then its first push: the one write that makes it a sidebar row, and the one that carries its
  // directory record — a web session in an object of its own, with the instant `owner` created it.
  expect(await recordOf(publicId)).toEqual({
    home,
    kind: "web",
    createdAt: (await stored<{ at: number }>("owner", sessionOriginKey(publicId)))?.at,
  });

  const listed = (await owner().sessions()).find((row) => row.id === publicId);

  expect(listed).toMatchObject({ id: publicId, repository: "octo/app" });
  // No parent edge: it is a root, and nothing nests it under a session that never existed.
  expect(listed?.parentId).toBeUndefined();

  // Its directory record rides that push, one key in a put that already happens.
  expect(
    puts.put.mock.calls.map(putKeys).filter((written) => written.includes(sessionDirKey(publicId))),
  ).toEqual([[`remote-facts:${publicId}`, sessionDirKey(publicId)]]);
}, 40_000);

it("claims and begins an orchestrator in one put, with the flag in both records", async () => {
  // Its own switch, alone: a start asking to be an orchestrator is the only one it moves.
  await owner().setSessionObjects(false, undefined, { orchestrator: true });

  const requestId = crypto.randomUUID();
  const puts = await countStorage();

  // The object's first push is held, so everything below is the creation itself.
  const held = vi.spyOn(Agent.prototype, "sessionFacts").mockResolvedValue({ stored: false });

  const publicId = created(await createWebSession({ requestId, orchestrator: true }));
  const home = sessionObjectNameOf(publicId);

  held.mockRestore();

  // One put, and the same reads and the same single put a plain web creation makes: the kind adds
  // no storage operation to the creation, and nothing is written before the acknowledgement.
  expect(counted(puts)).toEqual({ get: 10, put: 1, list: 0, delete: 1 });

  // The claim a repeat or a repair rebuilds it from carries the flag, so a retried start is the
  // same orchestrator — never a plain one, and never a second session.
  expect(await stored("owner", `create:${requestId}`)).toMatchObject({
    publicId,
    orchestrator: true,
  });
  expect(await stored("owner", sessionOriginKey(publicId))).toEqual({
    kind: "web",
    orchestrator: true,
    at: expect.any(Number),
  });

  // Its own object's meta is the other record: what briefs it and what its row carries.
  expect(
    await stored<SessionMetadata>(home, sessionMetadataKey(await conversationOf(home))),
  ).toMatchObject({ orchestrator: true });

  // A repeat of the same request id answers the same orchestrator, and writes nothing.
  puts.put.mockClear();
  puts.delete.mockClear();

  expect(created(await createWebSession({ requestId, orchestrator: true }))).toBe(publicId);
  expect(counted(puts)).toMatchObject({ put: 0, delete: 0, list: 0 });
}, 60_000);

it("answers a finished repeat with the same session, writes nothing, and republishes nothing", async () => {
  await switchWebOn();

  const requestId = crypto.randomUUID();
  const first = created(await createWebSession({ requestId }));

  // Let its first push land, then read the row and the facts it stored: a repeat must not move either.
  await expect
    .poll(async () => (await owner().remoteFact(first)) !== undefined, { timeout: 20_000 })
    .toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 1_000));

  const facts = await stored<SessionFacts>("owner", remoteFactsKey(first));
  const record = await recordOf(first);

  // The subscription behind that session is disconnected between the two calls (the owner deletes their
  // ChatGPT connection): the retry still answers the id it minted, exactly as a retry of a session
  // `owner` hosts does — the model was settled when the session was created, not on every repeat.
  await runInDurableObject(owner(), (_, state) => state.storage.delete("credential:openai"));

  const puts = await countStorage();
  const adopt = vi.spyOn(Agent.prototype, "adopt");
  const begin = vi.spyOn(Agent.prototype, "begin");
  const published = vi.spyOn(Agent.prototype, "published");

  const again = created(await createWebSession({ requestId, model: "not-a-model" }));

  // The same session, and no second object: one conversation, one home, one claim, and no marker (it
  // was removed when the first create published). The body is not read at all: this one names a model
  // that is not in the catalogue, and the claim still answers before anything validates it.
  expect(again).toBe(first);

  const home = sessionObjectNameOf(first);

  expect(await conversationsOf(home)).toHaveLength(1);
  expect((await keysOf("owner")).filter((key) => key.startsWith("home:"))).toEqual([
    homeKey(first),
  ]);
  expect((await keysOf("owner")).filter((key) => key.startsWith("create:"))).toEqual([
    `create:${requestId}`,
  ]);
  expect(await removed("owner", `create-open:${first}`)).toBe(true);

  // A finished repeat reads its claim and the marker that is not there, and writes nothing: no claim
  // written, no second session minted, no adoption, no begin, no publication and no second facts push.
  // (A total is not assertable here: `owner`'s own list maintenance shares the instance in this window.)
  expect(
    puts.get.mock.calls.map(getKeys).filter((keys) => keys.includes(`create:${requestId}`)),
  ).toEqual([[`create:${requestId}`]]);
  expect(
    puts.get.mock.calls.map(getKeys).filter((keys) => keys.includes(`create-open:${first}`)),
  ).toEqual([[`create-open:${first}`]]);
  expect(puts.put.mock.calls.map(putKeys)).toEqual([]);
  expect(puts.delete.mock.calls).toEqual([]);
  expect(adopt).not.toHaveBeenCalled();
  expect(begin).not.toHaveBeenCalled();
  expect(published).not.toHaveBeenCalled();

  expect(await stored<SessionFacts>("owner", remoteFactsKey(first))).toEqual(facts);
  expect(await recordOf(first)).toEqual(record);
}, 40_000);

it("finishes a create that died after its claim, from its alarm, across a restart", async () => {
  await switchWebOn();

  const requestId = crypto.randomUUID();

  // The create dies where a crash between the claim put and the session's own object leaves it: the
  // adoption fails, so nothing is adopted, nothing is begun and nothing is published.
  const died = vi
    .spyOn(Agent.prototype, "adopt")
    .mockImplementationOnce(() =>
      Promise.resolve({ error: "the session object could not be reached" }),
    );

  expect(await createWebSession({ requestId })).toEqual({
    error: "the session object could not be reached",
  });

  died.mockRestore();

  const key = (await keysOf("owner")).find((key) => key.startsWith("home:"));

  if (key === undefined) throw new Error("the claim put wrote no home");

  // SAFETY: `home:` is only ever written for a public id (`homeKey`), so the suffix of a recorded home
  // key is one: a 16-character id, which `sessionObjectNameOf` takes.
  const publicId = key.slice("home:".length) as PublicSessionId;
  const home = sessionObjectNameOf(publicId);

  // Claimed, open, and nothing else: no row, no directory record, no conversation in its object.
  expect(await stored("owner", `create:${requestId}`)).toMatchObject({ publicId });
  expect(await stored("owner", `create-open:${publicId}`)).toBe(`create:${requestId}`);
  expect(await stored("owner", sessionOriginKey(publicId))).toEqual({
    kind: "web",
    at: expect.any(Number),
  });
  expect(await owner().remoteFact(publicId)).toBeUndefined();
  expect(await recordOf(publicId)).toBeUndefined();
  expect((await owner().sessions()).find((row) => row.id === publicId)).toBeUndefined();
  expect(await conversationsOf(home)).toEqual([]);

  // The wake it needs was scheduled before the claim was written, so nothing in memory has to survive
  // the restart: a fresh instance finds the open marker at its start and finishes the creation.
  const alarmAt = await runInDurableObject(owner(), (_, state) => state.storage.getAlarm());

  expect(alarmAt).toEqual(expect.any(Number));

  await abortAllDurableObjects();

  // The instance start finds the marker and schedules the repair **due now**, so the alarm that woke it
  // runs the repair: a deadline a window out would make that pass skip it, and every cold wake after it
  // defer again.
  await runInDurableObject(owner(), async (agent) => {
    expect(agent["webRepairAt"]).toBeLessThanOrEqual(Date.now());

    await agent.alarm();
  });

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 20_000 })
    .toBe(true);

  expect(await conversationsOf(home)).toHaveLength(1);
  expect(await recordOf(publicId)).toMatchObject({ home, kind: "web" });
  expect((await owner().sessions()).filter((row) => row.id === publicId)).toHaveLength(1);
  // Published, so the marker went with it: the repair has nothing left to look at.
  expect(await removed("owner", `create-open:${publicId}`)).toBe(true);

  // Idempotent: a pass with nothing open reads its marker prefix once, writes nothing, and starts no
  // second conversation or row.
  const puts = await countStorage();

  const repaired = await runInDurableObject(owner(), (agent) => agent["repairWebCreations"]());

  expect(repaired).toEqual({ unfinished: 0, more: false });
  expect(probesOf(puts, "create-open")).toBe(1);
  expect(counted(puts)).toEqual({ get: 0, put: 0, list: 1, delete: 0 });
  expect(await conversationsOf(home)).toHaveLength(1);
  expect((await owner().sessions()).filter((row) => row.id === publicId)).toHaveLength(1);
}, 60_000);

it("finishes an interrupted orchestrator creation as an orchestrator", async () => {
  // The same failure the test above repairs — a create that died between its claim put and the
  // session's own setup — for the one kind whose flag has to survive it: the claim, the origin
  // record and the repaired session's own meta all carry `orchestrator`, and so does its row.
  await owner().setSessionObjects(false, undefined, { orchestrator: true });

  const requestId = crypto.randomUUID();

  const died = vi
    .spyOn(Agent.prototype, "adopt")
    .mockImplementationOnce(() =>
      Promise.resolve({ error: "the session object could not be reached" }),
    );

  expect(await createWebSession({ requestId, orchestrator: true })).toEqual({
    error: "the session object could not be reached",
  });

  died.mockRestore();

  const key = (await keysOf("owner")).find((key) => key.startsWith("home:"));

  if (key === undefined) throw new Error("the claim put wrote no home");

  // SAFETY: `home:` names a public id, as above.
  const publicId = key.slice("home:".length) as PublicSessionId;
  const home = sessionObjectNameOf(publicId);

  // Claimed as an orchestrator, before anything else exists: no row, no directory record, no
  // conversation in its object.
  expect(await stored("owner", `create:${requestId}`)).toMatchObject({
    publicId,
    orchestrator: true,
  });
  expect(await stored("owner", sessionOriginKey(publicId))).toEqual({
    kind: "web",
    orchestrator: true,
    at: expect.any(Number),
  });
  expect(await owner().remoteFact(publicId)).toBeUndefined();
  expect(await recordOf(publicId)).toBeUndefined();
  expect(await conversationsOf(home)).toEqual([]);

  await abortAllDurableObjects();

  // A fresh instance's alarm finishes the creation from the claim, as it does for a web start.
  await runInDurableObject(owner(), (agent) => agent.alarm());

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 20_000 })
    .toBe(true);

  // Finished as the orchestrator it was claimed as: its origin record, the meta its own object wrote
  // from that claim, its row flag and its directory record.
  expect(await stored("owner", sessionOriginKey(publicId))).toMatchObject({
    kind: "web",
    orchestrator: true,
  });
  expect(
    await stored<SessionMetadata>(home, sessionMetadataKey(await conversationOf(home))),
  ).toMatchObject({ orchestrator: true });
  expect((await owner().sessions()).find((row) => row.id === publicId)?.orchestrator).toBe(true);
  expect(await recordOf(publicId)).toMatchObject({ home, kind: "web", orchestrator: true });
}, 60_000);

it("keeps the repair armed when a pass cannot finish the creation", async () => {
  await switchWebOn();

  const requestId = crypto.randomUUID();

  // The claim lands; the session's own object then refuses its setup, which is the shape of an object
  // that is wedged or restarting.
  const stuck = vi
    .spyOn(Agent.prototype, "begin")
    .mockImplementation(() => Promise.resolve({ error: "the session object is not ready" }));

  expect(await createWebSession({ requestId })).toEqual({
    error: "the session object is not ready",
  });

  const key = (await keysOf("owner")).find((key) => key.startsWith("home:"));

  if (key === undefined) throw new Error("the claim put wrote no home");

  // SAFETY: `home:` names a public id, as above.
  const publicId = key.slice("home:".length) as PublicSessionId;

  expect(await stored("owner", `create-open:${publicId}`)).toBe(`create:${requestId}`);

  // A pass that cannot finish it keeps its deadline, so the alarm the pass ends with still holds it.
  await runInDurableObject(owner(), async (agent) => {
    agent["webRepairAt"] = Date.now() - 1;

    await agent.alarm();
  });

  expect(await stored("owner", `create-open:${publicId}`)).toBeDefined();

  const alarmAt = await runInDurableObject(owner(), (_, state) => state.storage.getAlarm());

  expect(alarmAt).toEqual(expect.any(Number));

  // The object answers again: the next window finishes the creation and removes the marker.
  stuck.mockRestore();

  await runInDurableObject(owner(), async (agent) => {
    agent["webRepairAt"] = Date.now() - 1;

    await agent.alarm();
  });

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 20_000 })
    .toBe(true);

  expect(await removed("owner", `create-open:${publicId}`)).toBe(true);
}, 60_000);

it("refuses what a web start in owner refuses, before anything is claimed", async () => {
  // The switch first, and the same refusal for the worker switch: neither kind's switch gates the other.
  expect(await createWebSession({ requestId: crypto.randomUUID() })).toEqual({
    error: "A web session cannot be started in its own object: that switch is off.",
  });

  await owner().setSessionObjects(true);

  expect(await createWebSession({})).toEqual({
    error: "A web session cannot be started in its own object: that switch is off.",
  });

  // An orchestrator is chosen by its own switch: with the web switch on and the orchestrator's off
  // it is refused by the switch, and the refusal writes nothing — the same two writes' worth of
  // proof as every refusal below.
  await switchWebOn();

  expect(await owner().createWebSession({ model: MODEL, orchestrator: true })).toEqual({
    error: "An orchestrator cannot be started in its own object: that switch is off.",
  });

  await switchWebOn();

  // An idempotency key names a storage key, so it is held to the size the other creation paths hold
  // theirs to — refused before anything is claimed.
  expect(await createWebSession({ requestId: "x".repeat(257) })).toEqual({
    error: "A web session's request id is 1 to 256 characters.",
  });
  expect(await createWebSession({ requestId: "" })).toEqual({
    error: "A web session's request id is 1 to 256 characters.",
  });

  // The model and its subscription are settled first, as `startSession` settles them: a creation that
  // could never run is not claimable.
  expect(await owner().createWebSession({ model: "not-a-model" })).toEqual({
    error: "Select a model from the pinned OpenAI, Anthropic or OpenCode Go catalog",
  });

  // A fallback start says which model it moved off, and has to end on the one this session runs on.
  expect(
    await createWebSession({
      startedOn: { from: "gpt-6-sol", to: "claude-sonnet-5-5", returnThinkingLevel: "high" },
    }),
  ).toEqual({ error: "A fallback start has to end on the session's own model." });

  await runInDurableObject(owner(), (_, state) => state.storage.delete("credential:openai"));

  expect(await createWebSession({})).toEqual({ error: "Connect ChatGPT first" });

  // Nothing was claimed, recorded or created for any of those attempts.
  const keys = await keysOf("owner");

  expect(keys.filter((key) => key.startsWith("create:"))).toEqual([]);
  expect(keys.filter((key) => key.startsWith("create-open:"))).toEqual([]);
  expect(keys.filter((key) => key.startsWith("home:"))).toEqual([]);
  expect(keys.filter((key) => key.startsWith("session-origin:"))).toEqual([]);
  expect(keys).not.toContain("homes:any");
}, 30_000);

it("begins a web session with no prompt, keeps ask_owner, and stores no secret", async () => {
  await switchWebOn();

  const publicId = created(await createWebSession({ requestId: crypto.randomUUID() }));
  const home = sessionObjectNameOf(publicId);
  const conversation = await conversationOf(home);

  // Not a spawned worker: its meta carries no `spawned`, so the list never treats it as one, and its
  // speed and auto-fallback are the creation's own.
  expect(await stored<SessionMetadata>(home, sessionMetadataKey(conversation))).toEqual({
    createdAt: expect.any(Number),
    workspaceId: expect.any(String),
    speed: "standard",
    autoFallback: true,
  });

  // It keeps ask_owner: nothing removed it, and a web session started here asks its owner, as the one
  // `owner` hosts does.
  expect((await toolsOf(home))?.modelTools).toBeUndefined();

  // One conversation and no input: a web start has no first prompt, so nothing was submitted.
  expect(await conversationsOf(home)).toHaveLength(1);

  // No secret in the object's storage: the credential it calls models with is borrowed over RPC, and
  // neither the owner's key nor the token it carries is stored here.
  const values = await runInDurableObject(env.AGENT.getByName(home), async (_, state) => [
    ...(await state.storage.list()).entries(),
  ]);

  expect(values.filter(([key]) => key.startsWith("credential:"))).toEqual([]);
  expect(JSON.stringify(values)).not.toContain(access);
  expect(JSON.stringify(values)).not.toContain("test-refresh");
}, 40_000);

it("records a fallback start in the session object, so the return happens there", async () => {
  await switchWebOn();

  const publicId = created(
    await createWebSession({
      requestId: crypto.randomUUID(),
      startedOn: {
        from: "claude-sonnet-5-5",
        to: MODEL,
        returnThinkingLevel: "high",
        speed: "fast",
      },
    }),
  );

  const home = sessionObjectNameOf(publicId);
  const conversation = await conversationOf(home);

  // The meta a session `owner` hosts keeps: the fallback it started on, and when it returns.
  const meta = await stored<SessionMetadata>(home, sessionMetadataKey(conversation));

  expect(meta).toMatchObject({
    speed: "standard",
    autoFallback: true,
    fallback: {
      from: "claude-sonnet-5-5",
      to: MODEL,
      reason: "unavailable",
      returnThinkingLevel: "high",
      speed: "fast",
      returnAt: expect.any(Number),
    },
  });

  // Its return index lives in this object, not in `owner`: the alarm that returns it is this object's.
  expect(await stored<number>(home, `fallback-return:${conversation}`)).toBe(
    meta?.fallback?.returnAt,
  );

  // And nothing about the fallback was written in `owner`: no meta there, and no return index.
  const keys = await keysOf("owner");

  expect(keys.filter((key) => key.startsWith("session-meta:"))).toEqual([]);
  expect(keys.filter((key) => key.startsWith("fallback-return:"))).toEqual([]);
}, 40_000);

it("costs owner one bounded list per instance start and nothing per alarm pass", async () => {
  // The probe that spans an eviction: a started instance asks for the open markers once. Two alarm
  // passes with nothing open cost nothing at all, because only a create (or a probe) sets the deadline
  // and only a completed cycle drops it.
  const every = await countEveryList();

  // The instance this installed on has already started (and probed); the measurement is what a *started*
  // instance pays, so clear that and start a fresh one.
  every.list.mockClear();

  await abortAllDurableObjects();

  await runInDurableObject(owner(), async (agent) => {
    await agent.alarm();
  });

  expect(probesOf(every, "create-open")).toBe(1);

  await runInDurableObject(owner(), async (agent) => {
    await agent.alarm();
  });

  expect(probesOf(every, "create-open")).toBe(1);

  // A create costs exactly one pass, one window later: the deadline it set is due then, the cycle finds
  // nothing open and stands the repair down.
  await switchWebOn();

  const publicId = created(await createWebSession({ requestId: crypto.randomUUID() }));

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 20_000 })
    .toBe(true);

  expect(await removed("owner", `create-open:${publicId}`)).toBe(true);

  const after = await countStorage();

  await runInDurableObject(owner(), async (agent) => {
    agent["webRepairAt"] = Date.now() - 1;

    await agent.alarm();
  });

  expect(passesOf(after)).toBe(1);
  expect(await runInDurableObject(owner(), (agent) => agent["webRepairAt"])).toBeUndefined();

  // And the pass after that one does no list at all.
  const settled = await countStorage();

  await runInDurableObject(owner(), async (agent) => {
    await agent.alarm();
  });

  expect(passesOf(settled)).toBe(0);
}, 60_000);

it("walks past a page of open markers that cannot drain, so a later one still finishes", async () => {
  await switchWebOn();

  // Nine creations that all die at their adoption: nine claims, nine open markers, nothing published.
  const notReady = vi
    .spyOn(Agent.prototype, "adopt")
    .mockImplementation(() => Promise.resolve({ error: "the session object is not ready" }));

  for (let attempt = 0; attempt < 9; attempt += 1)
    expect(await createWebSession({ requestId: crypto.randomUUID() })).toEqual({
      error: "the session object is not ready",
    });

  notReady.mockRestore();

  const markers = (await keysOf("owner")).filter((key) => key.startsWith("create-open:")).sort();

  expect(markers).toHaveLength(9);

  // The first marker's object keeps refusing its setup, so the page it is on never drains: the cursor is
  // what lets a later pass reach the ninth instead of reading the same eight for ever.
  const stuck = markers[0]?.slice("create-open:".length);

  if (stuck === undefined) throw new Error("no open marker was written");

  const realAdopt = Agent.prototype.adopt;

  const stuckAdopt = vi.spyOn(Agent.prototype, "adopt").mockImplementation(function (
    this: Agent,
    input: Parameters<Agent["adopt"]>[0],
  ) {
    return input.publicId === stuck
      ? Promise.resolve({ error: "the session object is not ready" })
      : realAdopt.call(this, input);
  });

  /** One alarm pass, forced due, as production runs it, answering the alarm it leaves behind. */
  const alarm = () =>
    runInDurableObject(owner(), async (agent, state) => {
      agent["webRepairAt"] = Date.now() - 1;

      await agent.alarm();

      return state.storage.getAlarm();
    });

  const open = async () =>
    (await keysOf("owner")).filter((key) => key.startsWith("create-open:")).sort();

  // The first pass reads its page (eight), finishes seven and leaves the stuck one; the ninth is past the
  // page, so it is still open too. The cycle goes on, so the alarm is still there.
  expect(await alarm()).toEqual(expect.any(Number));
  expect(await open()).toEqual([markers[0], markers[8] ?? ""]);

  // The second pass continues after that page and finds the ninth, whose creation finishes and whose
  // marker goes. The stuck one is still open, so the cycle re-arms rather than standing down.
  expect(await alarm()).toEqual(expect.any(Number));
  expect(await open()).toEqual([markers[0]]);

  // The object answers again: the third pass, from the top of the prefix, finishes it and stands down.
  stuckAdopt.mockRestore();

  await alarm();

  expect(await open()).toEqual([]);

  // The pass that finished it repaired a creation, which armed the deadline on its way in; a pass that
  // only looks at an empty prefix leaves it cleared.
  await alarm();

  expect(await runInDurableObject(owner(), (agent) => agent["webRepairAt"])).toBeUndefined();
}, 60_000);

it("keeps a repair deadline a start probe set, though a create finishes first", async () => {
  await switchWebOn();

  // One creation dies at its adoption and leaves its marker open.
  const notReady = vi
    .spyOn(Agent.prototype, "adopt")
    .mockImplementation(() => Promise.resolve({ error: "the session object is not ready" }));

  expect(await createWebSession({ requestId: crypto.randomUUID() })).toEqual({
    error: "the session object is not ready",
  });

  notReady.mockRestore();

  const markers = (await keysOf("owner")).filter((key) => key.startsWith("create-open:"));

  expect(markers).toHaveLength(1);

  const stranded = (markers[0] ?? "").slice("create-open:".length);

  // An eviction: the instance that knew that marker is gone, and only the start probe can find it again.
  await abortAllDurableObjects();

  // A second creation wakes the new instance (whose probe finds the stranded marker and makes the repair
  // due now) and finishes before any repair pass. Finishing it must not take the deadline with it: the
  // create cannot know about a marker it never wrote, and this one is the only thing that will finish
  // the stranded session.
  const settled = created(await createWebSession({ requestId: crypto.randomUUID() }));

  await expect
    .poll(async () => (await owner().remoteFact(settled)) !== undefined, { timeout: 20_000 })
    .toBe(true);

  // The pass the probe scheduled finishes the stranded creation by itself — no restart, no caller, and
  // no explicit alarm call here: a finished create cannot clear a deadline it knows nothing about.
  await expect
    .poll(async () => (await owner().remoteFact(stranded ?? "")) !== undefined, { timeout: 20_000 })
    .toBe(true);

  expect(await removed("owner", markers[0] ?? "")).toBe(true);

  // The pass that finished it repaired a creation, which armed the deadline on its way in; a pass that
  // has nothing to look at leaves it cleared.
  await runInDurableObject(owner(), async (agent) => {
    agent["webRepairAt"] = Date.now() - 1;

    await agent.alarm();
  });

  expect(await runInDurableObject(owner(), (agent) => agent["webRepairAt"])).toBeUndefined();
}, 60_000);

it("keeps the repair armed when an earlier page of the same sweep left a marker open", async () => {
  await switchWebOn();

  // Eight creations whose objects keep refusing their setup: exactly one full page of open markers, and
  // none of them can ever drain.
  const notReady = vi
    .spyOn(Agent.prototype, "adopt")
    .mockImplementation(() => Promise.resolve({ error: "the session object is not ready" }));

  for (let attempt = 0; attempt < 8; attempt += 1)
    expect(await createWebSession({ requestId: crypto.randomUUID() })).toEqual({
      error: "the session object is not ready",
    });

  const markers = (await keysOf("owner")).filter((key) => key.startsWith("create-open:"));

  expect(markers).toHaveLength(8);

  /** One alarm pass, forced due, as production runs it, answering the alarm it leaves behind. */
  const alarm = () =>
    runInDurableObject(owner(), async (agent, state) => {
      agent["webRepairAt"] = Date.now() - 1;

      await agent.alarm();

      return state.storage.getAlarm();
    });

  // Both passes retry the same eight, and neither may stand the repair down: the first reads a full
  // page, the second reads the empty page behind it, and the cycle still left everything open.
  expect(await alarm()).toEqual(expect.any(Number));
  expect(await alarm()).toEqual(expect.any(Number));

  // The eighth object is the nth retry of the first page, so one of them really was retried twice.
  expect(notReady.mock.calls.length).toBeGreaterThan(8);

  // It keeps going, one pass per window, until the objects answer.
  notReady.mockRestore();

  await alarm();
  await alarm();

  expect(
    (await keysOf("owner")).filter((key) => key.startsWith("create-open:")).length,
  ).toBeLessThan(8);
}, 60_000);

it("keeps the wake for a claim created while a clean pass is waiting", async () => {
  await switchWebOn();

  // One creation dies at its adoption and leaves its marker open: the pass below has a session to repair.
  const notReady = vi
    .spyOn(Agent.prototype, "adopt")
    .mockImplementation(() => Promise.resolve({ error: "the session object is not ready" }));

  expect(await createWebSession({ requestId: crypto.randomUUID() })).toEqual({
    error: "the session object is not ready",
  });

  notReady.mockRestore();

  const markers = (await keysOf("owner")).filter((key) => key.startsWith("create-open:"));

  expect(markers).toHaveLength(1);

  const first = (markers[0] ?? "").slice("create-open:".length);

  // The pass is held at that session's adoption, so a second creation can claim while it waits.
  const realAdopt = Agent.prototype.adopt;
  let release: () => void = () => {};

  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  let entered: () => void = () => {};

  const inPass = new Promise<void>((resolve) => {
    entered = resolve;
  });

  const adopt = vi.spyOn(Agent.prototype, "adopt").mockImplementation(function (
    this: Agent,
    input: Parameters<Agent["adopt"]>[0],
  ) {
    if (input.publicId !== first)
      return Promise.resolve({ error: "the session object is not ready" });

    entered();

    return gate.then(() => realAdopt.call(this, input));
  });

  await runInDurableObject(owner(), async (agent, state) => {
    agent["webRepairAt"] = Date.now() - 1;

    const pass = agent.alarm();

    await inPass;

    // The second creation claims and fails its adoption inside the pass's await: its marker stays open
    // and it arms the deadline the pass never took.
    expect(await agent.createWebSession({ model: MODEL, requestId: crypto.randomUUID() })).toEqual({
      error: "the session object is not ready",
    });

    release();

    await pass;

    // The pass finished its own session cleanly, but it must not clear the wake the second one set.
    expect(await state.storage.getAlarm()).toEqual(expect.any(Number));
  });

  // The objects answer again, and a later pass finishes the second one.
  adopt.mockRestore();

  await runInDurableObject(owner(), async (agent) => {
    agent["webRepairAt"] = Date.now() - 1;

    await agent.alarm();
  });

  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:"))).toEqual([]);
}, 60_000);

it("puts the repair deadline back when a pass throws, and a later pass repairs", async () => {
  await switchWebOn();

  // One creation dies at its adoption: its marker is the thing a later pass has to find.
  const notReady = vi
    .spyOn(Agent.prototype, "adopt")
    .mockImplementation(() => Promise.resolve({ error: "the session object is not ready" }));

  expect(await createWebSession({ requestId: crypto.randomUUID() })).toEqual({
    error: "the session object is not ready",
  });

  notReady.mockRestore();

  const markers = (await keysOf("owner")).filter((key) => key.startsWith("create-open:"));

  expect(markers).toHaveLength(1);

  const stranded = (markers[0] ?? "").slice("create-open:".length);

  // The pass's first read fails: the deadline it took at the start of the pass must come back, or the
  // marker it never reached has no wake at all.
  await runInDurableObject(owner(), async (agent, state) => {
    const real = state.storage.list.bind(state.storage);

    vi.spyOn(state.storage, "list").mockImplementation((options?: { prefix?: string }) =>
      options?.prefix === "create-open"
        ? Promise.reject(new Error("storage unavailable"))
        : // SAFETY: this branch is every other caller's own options object, passed straight through to
          // the storage API, which is what typed it.
          real(options as never),
    );

    agent["webRepairAt"] = Date.now() - 1;

    await agent.alarm();

    expect(agent["webRepairAt"]).toEqual(expect.any(Number));
    expect(await state.storage.getAlarm()).toEqual(expect.any(Number));
  });

  vi.restoreAllMocks();

  // The storage answers again: a later pass finishes the stranded creation.
  await runInDurableObject(owner(), async (agent) => {
    agent["webRepairAt"] = Date.now() - 1;

    await agent.alarm();
  });

  await expect
    .poll(async () => (await owner().remoteFact(stranded ?? "")) !== undefined, { timeout: 20_000 })
    .toBe(true);

  expect(await removed("owner", markers[0] ?? "")).toBe(true);
}, 60_000);

it("answers the row route for a web session as a root row, the same on both paths", async () => {
  await switchWebOn();

  const publicId = created(await createWebSession({ requestId: crypto.randomUUID() }));
  const home = sessionObjectNameOf(publicId);

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 20_000 })
    .toBe(true);

  // `GET /api/sessions/:id/row` for a session in its own object: its object builds the row, asking
  // `owner` for the half only `owner` can decide (`ownerRowOrigin`). A web session has no
  // `child-parent:`, so the answer is a root: no parent — and the workspace it starts, from its own
  // meta, is the one its row keeps (`owner`'s `session-origin:` record is what says so), so the
  // scope groups it there rather than under a workspace named after the session.
  const hers = await runInDurableObject(env.AGENT.getByName(home), (agent) =>
    agent.sessionRow(publicId),
  );

  const merged = await owner().remoteSessionRow(publicId);
  const conversation = await conversationOf(home);
  const metadata = await stored<SessionMetadata>(home, sessionMetadataKey(conversation));

  expect(hers).toBeDefined();
  expect(hers).toEqual(merged);
  expect(hers?.id).toBe(publicId);
  expect(hers?.workspaceId).toBe(metadata?.workspaceId);
  expect(hers?.parentId).toBeUndefined();
  expect(hers?.sidebarParentId).toBeUndefined();
}, 60_000);

it("never marks a web session's row as a kept worker, whatever its metadata says", async () => {
  await switchWebOn();

  const publicId = created(await createWebSession({ requestId: crypto.randomUUID() }));
  const home = sessionObjectNameOf(publicId);
  const conversation = await conversationOf(home);

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 20_000 })
    .toBe(true);

  // `kept` is a spawned worker's own "keep in sidebar" choice, and the row builder reads it only for a
  // session the object marks as spawned. This one writes the choice too — the field a worker's metadata
  // would carry — so the flag, not the absence of data, is what the assertion holds down.
  await runInDurableObject(env.AGENT.getByName(home), async (_, state) => {
    const key = sessionMetadataKey(conversation);
    const meta = await state.storage.get<SessionMetadata>(key);

    if (meta === undefined) throw new Error("the object wrote no metadata");

    await state.storage.put(key, { ...meta, kept: true });
  });

  const row = await runInDurableObject(env.AGENT.getByName(home), (agent) =>
    agent.sessionRow(publicId),
  );

  expect(row?.kept).toBeUndefined();
  expect((await owner().remoteSessionRow(publicId))?.kept).toBeUndefined();
}, 60_000);

it("skips an unknown creation marker even when its value names a readable claim", async () => {
  await switchWebOn();

  const adopt = vi.spyOn(Agent.prototype, "adopt").mockResolvedValueOnce({ error: "not ready" });
  const requestId = crypto.randomUUID();

  expect(await createWebSession({ requestId })).toEqual({ error: "not ready" });
  adopt.mockRestore();

  const unknown = "create-open+future:readable";
  const claim = `create:${requestId}`;
  const warn = vi.spyOn(console, "warn");

  await runInDurableObject(owner(), async (agent, state) => {
    const marker = [...(await state.storage.list({ prefix: "create-open:" })).keys()][0];

    if (marker === undefined) throw new Error("No open web creation");

    expect(await state.storage.get(marker)).toBe(claim);
    expect(await state.storage.get(claim)).toBeDefined();
    await state.storage.put(unknown, claim);

    const real = agent["finishOpenCreation"];
    const finish = vi.fn(real.bind(agent));

    agent["finishOpenCreation"] = finish;

    try {
      agent["webRepairAt"] = Date.now() - 1;
      await agent.alarm();
      expect(finish).toHaveBeenCalledTimes(1);
      expect(await state.storage.get(marker)).toBeUndefined();
      expect(await state.storage.get(unknown)).toBe(claim);

      agent["webRepairAt"] = Date.now() - 1;
      await agent.alarm();
      expect(finish).toHaveBeenCalledTimes(1);
      expect(await state.storage.get(unknown)).toBe(claim);
    } finally {
      agent["finishOpenCreation"] = real;
    }
  });
  expect(warn.mock.calls.filter(([event]) => event === "web_creation_unreadable")).toHaveLength(1);
}, 60_000);

it("preflights known root kinds, not an unknown adopted kind", async () => {
  await switchWebOn();

  const id = created(await createWebSession({ requestId: crypto.randomUUID() }));
  const stub = env.AGENT.getByName(sessionObjectNameOf(id));

  await runInDurableObject(stub, async (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error("No adopted session");

    const real = agent["deliverableModel"];
    const preflight = vi.fn(async () => "Model unavailable");

    agent["deliverableModel"] = preflight;

    try {
      const input = { requestId: crypto.randomUUID(), content: "Test preflight scope" };

      expect(await agent.deliver(input)).toEqual({ ok: false, error: "Model unavailable" });
      expect(preflight).toHaveBeenCalledTimes(1);

      agent["adopted"] = Object.defineProperty({ ...adopted }, "kind", { value: "future" });
      expect(await agent.deliver(input)).toMatchObject({ ok: true });
      expect(preflight).toHaveBeenCalledTimes(1);
    } finally {
      agent["adopted"] = adopted;
      agent["deliverableModel"] = real;
    }
  });
}, 60_000);
