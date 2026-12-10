import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc } from "@earendil-works/pi-durable";
import { mockFetch } from "./titles";
import { sessionObjectNameOf } from "./session-id";
import { Agent, type SessionCreation } from "../src/agent";
import { sessionDirKey, type SessionDirRecord } from "../src/session-directory";
import { sessionOriginKey } from "../src/session-origin";
import { homeKey } from "../src/session-home";
import { remoteFactsKey, type SessionFacts } from "../src/session-facts";
import type { PublicSessionId } from "../src/session-id";
import type { SessionMetadata } from "../src/model-defaults";
import { ConversationWorkspace } from "../src/workspace";

/**
 * A web-app session `owner` starts itself, in an object of its own, through the one creator the
 * worker path already uses (`Agent.createWebSession` → `createSessionObject`). Nothing calls it yet:
 * `POST /api/sessions` still goes through `startSession`, and these tests are its only callers.
 *
 * What they prove, through the production paths and real Durable Objects: a web creation's writes are
 * one claim put (`create:<requestId>`, the home, the `session-origin:` record and the gate's flag)
 * and nothing else in `owner`; a session with no parent cannot write a `child-parent:`; the session
 * object begins with its own checkout and its own meta and no first prompt; `owner` publishes it
 * itself, and nothing is listed until its object's first push lands; a repeat with the same request
 * id is the same session and writes nothing; a create that dies after its claim is finished by
 * `owner`'s own alarm; and the switch is read and enforced by the creator, so a create with it off
 * writes nothing at all.
 *
 * Real Durable Objects and real storage throughout. No test here prompts a session, runs a shell
 * command, touches a git repository or starts a container: nothing calls a model either, so the only
 * thing faked is the fetch the harness installs and never uses.
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** An OpenAI catalogue model, so a session started here is one this build knows. */
const MODEL = "gpt-6-luna";

/** A web creation's shape, and a spawned worker's, as the one creator takes them. */
type WebCreation = Extract<SessionCreation, { kind: "web" }>;

type WorkerCreation = Extract<SessionCreation, { kind: "worker" }>;

/** `true` when `T` has no field `K`, so a shape that gains one fails to compile. */
type HasNoField<T, K extends PropertyKey> = K extends keyof T ? { unexpected: K } : true;

/**
 * The two records a claim put can write are exclusive **by type**, not by a comment: a web creation
 * has no `parent` to write a `child-parent:` from, and a worker creation has no `meta` (a worker's
 * claim put writes its parent and its branches). These two lines are the test — `pnpm typecheck`
 * compiles this file, so either shape gaining the other's field is a compile error — and the tests
 * below check the same thing at runtime, in the keys `owner` really stores.
 */
export type WebCreationHasNoParent = HasNoField<WebCreation, "parent">;

export type WorkerCreationHasNoMeta = HasNoField<WorkerCreation, "meta">;

const owner = () => env.AGENT.getByName("owner");

/** One value in one object's key-value storage. */
function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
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

/**
 * `owner`'s key-value calls, from here until the spies are restored, and **only** those: the spies
 * are installed on `owner`'s own storage instance (the runtime hands the same object to
 * `ctx.storage`), so a session object's writes — which share the runtime's prototype implementation —
 * are not recorded here.
 */
function countStorage() {
  return runInDurableObject(owner(), (_, state) => ({
    get: vi.spyOn(state.storage, "get"),
    put: vi.spyOn(state.storage, "put"),
    list: vi.spyOn(state.storage, "list"),
  }));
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
}) {
  return {
    get: spies.get.mock.calls.length,
    put: spies.put.mock.calls.length,
    list: spies.list.mock.calls.length,
  };
}

/** A web creation, through the owner-only method the later route will call. */
function createWebSession(input: { requestId?: string; workspace?: { repository: string } }) {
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

  // No test here prompts a session, so nothing calls the provider; the fake is in place so an object
  // that decides to (a title, a cheap one-shot) answers the same way in every run.
  mockFetch(async () => new Response("{}", { headers: { "Content-Type": "application/json" } }));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("writes one claim put for a web creation, and owner publishes it", async () => {
  await switchWebOn();

  const requestId = crypto.randomUUID();

  // The three RPCs the creation makes into the session's object, in the order it makes them.
  const adopt = vi.spyOn(Agent.prototype, "adopt");
  const begin = vi.spyOn(Agent.prototype, "begin");
  const published = vi.spyOn(Agent.prototype, "published");

  const puts = await countStorage();

  const publicId = created(
    await createWebSession({ requestId, workspace: { repository: "octo/app" } }),
  );

  const home = sessionObjectNameOf(publicId);

  // What `owner` did for one web creation: the claim read, the one put, and the three reads its own
  // publication makes (no parent's registry to check, its origin record, its home). Nothing else: no
  // conversation, no alias, no meta and no workspace record here.
  // The create's own four reads are the claim, the parent it has none of, its origin record and its
  // home; the fifth is the batched settings read any new session object borrows from `owner` when it
  // starts (`remoteDefaults`), which is the object's cost and not the creation's. One put, no list.
  expect(puts.get.mock.calls.map((call) => call[0])).toEqual([
    `create:${requestId}`,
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
  expect(counted(puts)).toEqual({ get: 5, put: 1, list: 0 });

  /** Every recorded call, in the order the runtime made them: vitest numbers all spies together. */
  const sequence = () =>
    [
      ...puts.put.mock.calls.map((call, index) => ({
        order: puts.put.mock.invocationCallOrder[index],
        text: `put ${putKeys(call).join(",")}`,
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

  // One put of four keys — the claim, the home, the origin record and the routing gate's flag —
  // then the adoption, the session's own setup, and the publication its creator owes it. No
  // `child-parent:` and no `child-branch:`, because a web session has no parent and no spawn.
  expect(sequence()).toEqual([
    `put create:${requestId},${homeKey(publicId)},${sessionOriginKey(publicId)},homes:any`,
    `adopt ${publicId}`,
    // The claim key is the spawn key: the one durable name a create of this kind has.
    `begin create:${requestId}`,
    "published",
  ]);

  // What that put stored: the claim a repeat and the repair finish the creation from, the home the
  // routing gate reads, and `owner`'s own record that it created this session itself.
  expect(await stored("owner", `create:${requestId}`)).toEqual({
    publicId,
    model: MODEL,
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
  });
  expect(await stored("owner", homeKey(publicId))).toBe(home);
  expect(await stored("owner", sessionOriginKey(publicId))).toEqual({
    kind: "web",
    at: expect.any(Number),
  });
  expect(await stored("owner", "homes:any")).toBe(true);

  // Nothing of the parented kind, and nothing a session `owner` hosts would leave here: no parent,
  // no branch list, no `session:`/`session-alias:`/`session-meta:` and no `workspace:` record — the
  // session's meta is its own object's, and it holds no decimal conversation id of `owner`'s.
  const keys = await keysOf("owner");

  expect(keys.filter((key) => key.startsWith("child-parent:"))).toEqual([]);
  expect(keys.filter((key) => key.startsWith("child-branch:"))).toEqual([]);
  expect(keys.filter((key) => key.startsWith("session:"))).toEqual([]);
  expect(keys.filter((key) => key.startsWith("session-alias:"))).toEqual([]);
  expect(keys.filter((key) => key.startsWith("session-meta:"))).toEqual([]);
  expect(keys.filter((key) => key.startsWith("workspace:"))).toEqual([]);

  // A record never precedes the session it describes: the claim put writes no directory record, and
  // nothing is listed before the object has reported for itself.
  expect(keys.filter((key) => key.startsWith("session-dir:"))).toEqual([]);
  expect(await owner().remoteFact(publicId)).toBeUndefined();
  expect((await owner().sessions()).find((row) => row.id === publicId)).toBeUndefined();

  // The session's own object: the kind travelled with the adoption (so a restart still knows what it
  // is), and its meta is here, not in `owner`.
  expect(
    await stored<{ kind?: string; begun?: boolean; publicId: string }>(
      home,
      "session-home:adopted",
    ),
  ).toMatchObject({ publicId, kind: "web", begun: true });

  const conversation = (await conversationsOf(home))[0];

  if (conversation === undefined) throw new Error("the session object holds no conversation");

  expect(await stored<SessionMetadata>(home, `session-meta:${conversation}`)).toEqual({
    createdAt: expect.any(Number),
    workspaceId: expect.any(String),
    speed: "standard",
    autoFallback: true,
  });

  // Its checkout, as `owner` built it: the repository it was started on, on its own branch.
  expect(await workspaceOf(home)).toMatchObject({
    config: { repository: "octo/app", ref: "HEAD", branch: `dolly/session-${publicId}` },
  });

  // Then its first push: the one write that makes it a sidebar row, and the one that carries its
  // directory record — a web session in an object of its own, with the instant `owner` created it.
  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 20_000 })
    .toBe(true);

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

it("returns the same session for a repeated request id, and writes nothing new", async () => {
  await switchWebOn();

  const requestId = crypto.randomUUID();
  const first = created(await createWebSession({ requestId }));

  // Let its first push land, so the repeat's window holds nothing of the first create's.
  await expect
    .poll(async () => (await owner().remoteFact(first)) !== undefined, { timeout: 20_000 })
    .toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 1_000));

  const puts = await countStorage();
  const adopt = vi.spyOn(Agent.prototype, "adopt");

  const again = created(await createWebSession({ requestId }));

  const home = sessionObjectNameOf(first);

  // The same session, and no second object: one conversation, one home, one claim.
  expect(again).toBe(first);
  expect(await conversationsOf(home)).toHaveLength(1);
  expect((await keysOf("owner")).filter((key) => key.startsWith("home:"))).toEqual([
    homeKey(first),
  ]);
  expect((await keysOf("owner")).filter((key) => key.startsWith("create:"))).toEqual([
    `create:${requestId}`,
  ]);

  // Nothing written: no claim put, no second claim, no rewrite of the one it found, whatever else
  // `owner` does in this window (its own list maintenance runs on the same instance). The repeat
  // reads the claim once — to resume from it — and the publication's own reads converge on the same
  // session, and the adoption is asked again only to answer the record it already holds.
  const ours = [`create:${requestId}`, homeKey(first), sessionOriginKey(first)];

  expect(
    puts.put.mock.calls.map(putKeys).filter((keys) => keys.some((key) => ours.includes(key))),
  ).toEqual([]);
  expect(
    puts.get.mock.calls.map(getKeys).filter((keys) => keys.includes(`create:${requestId}`)),
  ).toEqual([[`create:${requestId}`]]);
  expect(adopt).toHaveBeenCalledTimes(1);
}, 40_000);

it("leaves nothing visible when a create dies after its claim, and the alarm finishes it", async () => {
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

  // SAFETY: `home:` is only ever written for a public id (`homeKey`), so the suffix of a recorded
  // home key is one: a 16-character id, which `sessionObjectNameOf` takes.
  const publicId = key.slice("home:".length) as PublicSessionId;
  const home = sessionObjectNameOf(publicId);

  // Claimed, and nothing else: no row, no directory record, no conversation in its object.
  expect(await stored("owner", `create:${requestId}`)).toMatchObject({ publicId });
  expect(await stored("owner", sessionOriginKey(publicId))).toEqual({
    kind: "web",
    at: expect.any(Number),
  });
  expect(await owner().remoteFact(publicId)).toBeUndefined();
  expect(await recordOf(publicId)).toBeUndefined();
  expect((await owner().sessions()).find((row) => row.id === publicId)).toBeUndefined();
  expect(await conversationsOf(home)).toEqual([]);

  // `owner`'s own alarm finishes it: the creator armed it, and the repair runs the same creation
  // again from the claim — adopt, its setup, and the publication it owes it.
  await runInDurableObject(owner(), async (agent) => {
    await agent.alarm();
  });

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 20_000 })
    .toBe(true);

  expect(await conversationsOf(home)).toHaveLength(1);
  expect(await recordOf(publicId)).toMatchObject({ home, kind: "web" });
  expect((await owner().sessions()).filter((row) => row.id === publicId)).toHaveLength(1);

  // Idempotent: a second pass writes nothing, starts no second conversation and adds no second row.
  const before = await keysOf(home);
  const puts = await countStorage();

  await runInDurableObject(owner(), (agent) => agent["repairWebCreations"]());

  // One bounded read of the prefix, one batched read of the facts a finished creation leaves, and
  // nothing written: whatever else `owner` does in this window, the repair adds no create.
  expect(probesOf(puts, "create:")).toBe(1);
  expect(
    puts.get.mock.calls.map(getKeys).filter((keys) => keys.includes(remoteFactsKey(publicId))),
  ).toEqual([[remoteFactsKey(publicId)]]);
  expect(
    puts.put.mock.calls
      .map(putKeys)
      .filter((keys) => keys.some((key) => key.startsWith("create:"))),
  ).toEqual([]);
  expect(await conversationsOf(home)).toHaveLength(1);
  expect(await keysOf(home)).toEqual(before);
  expect((await owner().sessions()).filter((row) => row.id === publicId)).toHaveLength(1);
  expect(await stored<SessionFacts>("owner", remoteFactsKey(publicId))).toMatchObject({ publicId });
}, 60_000);

it("refuses a web creation with the switch off, and an orchestrator always, writing nothing", async () => {
  const refused = await createWebSession({ requestId: crypto.randomUUID() });

  expect(refused).toEqual({
    error: "A web session cannot be started in its own object: that switch is off.",
  });

  // An idempotency key names a storage key, so it is held to the size the other creation paths hold
  // theirs to — refused before anything is read, switched on or off.
  expect(await createWebSession({ requestId: "x".repeat(257) })).toEqual({
    error: "A web session's request id is 1 to 256 characters.",
  });
  expect(await createWebSession({ requestId: "" })).toEqual({
    error: "A web session's request id is 1 to 256 characters.",
  });

  // The worker switch does not gate it, and neither kind's switch gates the other.
  await owner().setSessionObjects(true);

  expect(await createWebSession({})).toEqual({
    error: "A web session cannot be started in its own object: that switch is off.",
  });

  // An orchestrator is chosen by its own switch, and is not built yet: with the web switch on and the
  // orchestrator's off it is refused by the switch, and with its own switch on it is refused as a
  // change this one does not make. Neither writes anything.
  await switchWebOn();

  expect(await owner().createWebSession({ model: MODEL, orchestrator: true })).toEqual({
    error: "An orchestrator cannot be started in its own object: that switch is off.",
  });

  await owner().setSessionObjects(false, undefined, { orchestrator: true });

  expect(await owner().createWebSession({ model: MODEL, orchestrator: true })).toEqual({
    error:
      "An orchestrator in its own session object is not built yet, so this start made nothing.",
  });

  // Nothing was claimed, recorded or created for any of those four attempts.
  const keys = await keysOf("owner");

  expect(keys.filter((key) => key.startsWith("create:"))).toEqual([]);
  expect(keys.filter((key) => key.startsWith("home:"))).toEqual([]);
  expect(keys.filter((key) => key.startsWith("session-origin:"))).toEqual([]);
  expect(keys).not.toContain("homes:any");
}, 30_000);

it("begins a web session with no prompt, keeps ask_owner, and stores no secret", async () => {
  await switchWebOn();

  const publicId = created(await createWebSession({ requestId: crypto.randomUUID() }));
  const home = sessionObjectNameOf(publicId);
  const conversation = (await conversationsOf(home))[0];

  if (conversation === undefined) throw new Error("the session object holds no conversation");

  // Not a spawned worker: its meta carries no `spawned`, so the list never treats it as one, and its
  // speed and auto-fallback are the creation's own.
  expect(await stored<SessionMetadata>(home, `session-meta:${conversation}`)).toEqual({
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

it("costs owner nothing per alarm pass once it has found there is no web creation to repair", async () => {
  const probes = (spies: { list: { mock: { calls: readonly unknown[][] } } }) =>
    probesOf(spies, "create:");

  // An owner that never created a web session: the first pass reads the prefix once, and every pass
  // after it costs no storage operation at all.
  const spies = await countStorage();

  await runInDurableObject(owner(), async (agent) => {
    await agent.alarm();
  });

  expect(probes(spies)).toBe(1);

  await runInDurableObject(owner(), async (agent) => {
    await agent.alarm();
  });

  expect(probes(spies)).toBe(1);

  // And with a web session created and published, a pass is one list and one batched read: no
  // creation runs, because its facts push already stored its row.
  await switchWebOn();

  const publicId = created(await createWebSession({ requestId: crypto.randomUUID() }));

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 20_000 })
    .toBe(true);

  const repair = vi.spyOn(Agent.prototype, "adopt");
  const after = await countStorage();

  // These are the spies installed above (a second `vi.spyOn` of one method returns the same spy), so
  // clear what the first half of the test recorded: this window starts here.
  after.get.mockClear();
  after.put.mockClear();
  after.list.mockClear();

  await runInDurableObject(owner(), (agent) => agent["repairWebCreations"]());

  // One bounded read of the prefix and one batched read of the facts it already has; no write, and no
  // creation run: the row is there, so there is nothing to repair.
  expect(probesOf(after, "create:")).toBe(1);
  expect(
    after.get.mock.calls.map(getKeys).filter((keys) => keys.includes(remoteFactsKey(publicId))),
  ).toEqual([[remoteFactsKey(publicId)]]);
  expect(
    after.put.mock.calls
      .map(putKeys)
      .filter((keys) => keys.some((key) => key.startsWith("create:"))),
  ).toEqual([]);
  expect(repair).not.toHaveBeenCalled();
}, 60_000);
