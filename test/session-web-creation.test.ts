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

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const MODEL = "gpt-6-luna";

type WebCreation = Extract<SessionCreation, { kind: "web" }>;

type WorkerCreation = Extract<SessionCreation, { kind: "worker" }>;

type HasNoField<T, K extends PropertyKey> = K extends keyof T ? { unexpected: K } : true;

type Assert<T extends true> = T;

export type WebCreationHasNoParent = Assert<HasNoField<WebCreation, "parent">>;

export type WorkerCreationHasNoMeta = Assert<HasNoField<WorkerCreation, "meta">>;

const owner = () => env.AGENT.getByName("owner");

function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

function removed(name: string, key: string) {
  return runInDurableObject(
    env.AGENT.getByName(name),
    async (_, state) => !(await state.storage.list({ prefix: key, limit: 1 })).has(key),
  );
}

function keysOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);
}

function recordOf(publicId: PublicSessionId) {
  return stored<SessionDirRecord>("owner", sessionDirKey(publicId));
}

function conversationsOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const page = await agent["harness"].commit(
      (tx) => tx.scanConversations({}, 10),
      BACKGROUND_CONTEXT,
    );

    return page.items.map((record) => String(record.id));
  });
}

function workspaceOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const conversation = agent["adopted"]?.conversation;

    if (conversation === undefined) throw new Error("the session object adopted no conversation");

    return agent["harness"].snapshot(ConversationWorkspace, conversation, BACKGROUND_CONTEXT);
  });
}

function toolsOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const conversation = agent["adopted"]?.conversation;

    if (conversation === undefined) throw new Error("the session object adopted no conversation");

    return agent["harness"].snapshot(AgentDoc, conversation, BACKGROUND_CONTEXT);
  });
}

async function conversationOf(name: string): Promise<ConversationId> {
  const conversation = await runInDurableObject(
    env.AGENT.getByName(name),
    (agent) => agent["adopted"]?.conversation,
  );

  if (conversation === undefined) throw new Error("the session object adopted no conversation");

  return conversation;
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

function countEveryList() {
  return runInDurableObject(owner(), (_, state) => ({
    list: vi.spyOn(Object.getPrototypeOf(state.storage), "list"),
  }));
}

function passesOf(spies: { list: { mock: { calls: readonly unknown[][] } } }) {
  return spies.list.mock.calls.filter((call) => {
    // SAFETY: the storage API's only `list` overload takes one options object, so a recorded call's
    // first argument is the options this test passed it.
    const options = call[0] as { prefix?: string; limit?: number } | undefined;

    return options?.prefix === "create-open" && options.limit === 8;
  }).length;
}

function listPrefixes(spies: { list: { mock: { calls: readonly unknown[][] } } }) {
  return spies.list.mock.calls.map((call) => {
    // SAFETY: the storage API's only `list` overload takes one options object, so a recorded call's
    // first argument is the options this test passed it, and `prefix` is what it asked for.
    const options = call[0] as { prefix?: string } | undefined;

    return options?.prefix;
  });
}

function probesOf(spies: { list: { mock: { calls: readonly unknown[][] } } }, prefix: string) {
  return listPrefixes(spies).filter((listed) => listed === prefix).length;
}

function getKeys(call: readonly unknown[]): string[] {
  const [first] = call;

  return Array.isArray(first) ? first.map(String) : [String(first)];
}

function putKeys(call: readonly unknown[]): string[] {
  const [first, ...rest] = call;

  if (rest.length > 0) return [String(first)];

  // SAFETY: the entries form hands `put` one object, whose own keys are the keys it writes.
  return Object.keys(first as object);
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

function created(answered: { publicId: string } | { error: string }): PublicSessionId {
  if ("error" in answered) throw new Error(`owner refused the web creation: ${answered.error}`);

  // SAFETY: `createSessionObject` mints every id through `mintObjectSessionId`, so this is one.
  return answered.publicId as PublicSessionId;
}

async function switchWebOn() {
  await owner().setSessionObjects(false, undefined, { web: true });
}

async function connectOpenAI() {
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",

      expires: Date.now() + 30 * 86_400_000,
    });
  });
}

async function pushFacts(name: string) {
  await runInDurableObject(env.AGENT.getByName(name), (agent) => agent["flushRemoteFacts"]());
}

beforeEach(async () => {
  await reset();
  await connectOpenAI();

  mockFetch(async () => new Response("{}", { headers: { "Content-Type": "application/json" } }));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("writes one claim put for a web creation, publishes it, and removes its marker", async () => {
  await switchWebOn();

  const requestId = crypto.randomUUID();

  const adopt = vi.spyOn(Agent.prototype, "adopt");
  const begin = vi.spyOn(Agent.prototype, "begin");
  const published = vi.spyOn(Agent.prototype, "published");

  const puts = await countStorage();

  const held = vi.spyOn(Agent.prototype, "sessionFacts").mockResolvedValue({ stored: false });

  const publicId = created(
    await createWebSession({ requestId, workspace: { repository: "octo/app" } }),
  );

  const home = sessionObjectNameOf(publicId);

  expect(counted(puts)).toMatchObject({ put: 1, list: 0, delete: 1 });
  expect(counted(puts).get).toBeLessThanOrEqual(10);
  expect(puts.get.mock.calls.flatMap(getKeys).length).toBeLessThanOrEqual(18);

  const sequence = () =>
    [
      ...puts.put.mock.calls.map((call, index) => ({
        order: puts.put.mock.invocationCallOrder[index],
        text: `put ${putKeys(call).toSorted().join(",")}`,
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

  expect(sequence()).toEqual([
    `put ${[`create:${requestId}`, homeKey(publicId), sessionOriginKey(publicId), `create-open:${publicId}`, "homes:any"].toSorted().join(",")}`,
    `adopt ${publicId}`,

    `begin create:${requestId}`,
    "published",
    `delete create-open:${publicId}`,
  ]);

  expect(await stored("owner", `create:${requestId}`)).toEqual({
    publicId,
    model: MODEL,
    thinkingLevel: "medium",
    workspace: {
      config: {
        repository: "octo/app",
        ref: "HEAD",
        networkHosts: [],

        branch: `dolly/session-${publicId}`,
      },
    },
    createdAt: expect.any(Number),
    workspaceId: expect.any(String),
    speed: "standard",
    autoFallback: true,

    searchShard: "search-1",
  });
  expect(await stored("owner", homeKey(publicId))).toBe(home);
  expect(await stored("owner", sessionOriginKey(publicId))).toEqual({
    kind: "web",
    at: expect.any(Number),
  });
  expect(await stored("owner", "homes:any")).toBe(true);

  expect(await removed("owner", `create-open:${publicId}`)).toBe(true);

  const keys = await keysOf("owner");
  const claim = await stored<{ workspaceId: string }>("owner", `create:${requestId}`);

  expect(keys).not.toContain(`child-parent:${publicId}`);
  expect(keys).not.toContain(`child-branch:${publicId}`);
  expect(keys).not.toContain(`session:${publicId}`);
  expect(keys).not.toContain(`session-alias:${publicId}`);
  expect(keys).not.toContain(`workspace:${claim?.workspaceId}`);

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

  expect(await workspaceOf(home)).toMatchObject({
    config: { repository: "octo/app", ref: "HEAD", branch: `dolly/session-${publicId}` },
  });

  expect(await owner().remoteFact(publicId)).toBeUndefined();
  expect(await recordOf(publicId)).toBeUndefined();
  expect((await owner().sessions()).find((row) => row.id === publicId)).toBeUndefined();
  expect((await keysOf("owner")).filter((key) => key === sessionDirKey(publicId))).toEqual([]);

  held.mockRestore();
  await pushFacts(home);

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

  expect(listed?.parentId).toBeUndefined();

  expect(
    puts.put.mock.calls.map(putKeys).filter((written) => written.includes(sessionDirKey(publicId))),
  ).toEqual([[`remote-facts:${publicId}`, sessionDirKey(publicId)]]);
}, 40_000);

it("claims and begins an orchestrator in one put, with the flag in both records", async () => {
  await owner().setSessionObjects(false, undefined, { orchestrator: true });

  const requestId = crypto.randomUUID();
  const puts = await countStorage();

  const held = vi.spyOn(Agent.prototype, "sessionFacts").mockResolvedValue({ stored: false });

  const publicId = created(await createWebSession({ requestId, orchestrator: true }));
  const home = sessionObjectNameOf(publicId);

  held.mockRestore();

  expect(counted(puts)).toMatchObject({ put: 1, list: 0, delete: 1 });
  expect(counted(puts).get).toBeLessThanOrEqual(10);
  expect(puts.get.mock.calls.flatMap(getKeys).length).toBeLessThanOrEqual(18);

  expect(await stored("owner", `create:${requestId}`)).toMatchObject({
    publicId,
    orchestrator: true,
  });
  expect(await stored("owner", sessionOriginKey(publicId))).toEqual({
    kind: "web",
    orchestrator: true,
    at: expect.any(Number),
  });

  expect(
    await stored<SessionMetadata>(home, sessionMetadataKey(await conversationOf(home))),
  ).toMatchObject({ orchestrator: true });

  puts.put.mockClear();
  puts.delete.mockClear();

  expect(created(await createWebSession({ requestId, orchestrator: true }))).toBe(publicId);
  expect(counted(puts)).toMatchObject({ put: 0, delete: 0, list: 0 });
}, 60_000);

it("answers a finished repeat with the same session, writes nothing, and republishes nothing", async () => {
  await switchWebOn();

  const requestId = crypto.randomUUID();
  const first = created(await createWebSession({ requestId }));
  const home = sessionObjectNameOf(first);

  await expect
    .poll(
      () =>
        runInDurableObject(env.AGENT.getByName(home), (agent) => ({
          pending: agent["factsPending"],
          sending: agent["factsSending"],
        })),
      { timeout: 20_000 },
    )
    .toEqual({ pending: false, sending: false });

  expect(await owner().remoteFact(first)).toMatchObject({ publicId: first });

  const facts = await stored<SessionFacts>("owner", remoteFactsKey(first));
  const record = await recordOf(first);

  await runInDurableObject(owner(), (_, state) => state.storage.delete("credential:openai"));

  const puts = await countStorage();
  const adopt = vi.spyOn(Agent.prototype, "adopt");
  const begin = vi.spyOn(Agent.prototype, "begin");
  const published = vi.spyOn(Agent.prototype, "published");

  const again = created(await createWebSession({ requestId, model: "not-a-model" }));

  expect(again).toBe(first);

  expect(await conversationsOf(home)).toHaveLength(1);
  expect((await keysOf("owner")).filter((key) => key.startsWith("home:"))).toEqual([
    homeKey(first),
  ]);
  expect((await keysOf("owner")).filter((key) => key.startsWith("create:"))).toEqual([
    `create:${requestId}`,
  ]);
  expect(await removed("owner", `create-open:${first}`)).toBe(true);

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

  const alarmAt = await runInDurableObject(owner(), (_, state) => state.storage.getAlarm());

  expect(alarmAt).toEqual(expect.any(Number));

  await abortAllDurableObjects();

  const published = vi.spyOn(Agent.prototype, "published");

  try {
    await runInDurableObject(owner(), async (agent) => {
      expect(agent["webRepairAt"]).toBeLessThanOrEqual(Date.now());

      await agent.alarm();
    });

    expect(published).toHaveBeenCalledTimes(1);
  } finally {
    published.mockRestore();
  }

  await expect
    .poll(() => owner().remoteFact(publicId), { timeout: 20_000 })
    .toMatchObject({ publicId, row: { id: publicId } });

  expect(await conversationsOf(home)).toHaveLength(1);
  expect(await recordOf(publicId)).toMatchObject({ home, kind: "web" });
  expect((await owner().sessions()).filter((row) => row.id === publicId)).toHaveLength(1);

  expect(await removed("owner", `create-open:${publicId}`)).toBe(true);

  const puts = await countStorage();

  const repaired = await runInDurableObject(owner(), (agent) => agent["repairWebCreations"]());

  expect(repaired).toEqual({ unfinished: 0, more: false });
  expect(probesOf(puts, "create-open")).toBe(1);
  expect(counted(puts)).toEqual({ get: 0, put: 0, list: 1, delete: 0 });
  expect(await conversationsOf(home)).toHaveLength(1);
  expect((await owner().sessions()).filter((row) => row.id === publicId)).toHaveLength(1);
}, 60_000);

it("finishes an interrupted orchestrator creation as an orchestrator", async () => {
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

  await runInDurableObject(owner(), (agent) => agent.alarm());

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 20_000 })
    .toBe(true);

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

  await runInDurableObject(owner(), async (agent) => {
    agent["webRepairAt"] = Date.now() - 1;

    await agent.alarm();
  });

  expect(await stored("owner", `create-open:${publicId}`)).toBe(`create:${requestId}`);

  const alarmAt = await runInDurableObject(owner(), (_, state) => state.storage.getAlarm());

  expect(alarmAt).toEqual(expect.any(Number));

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
  expect(await createWebSession({ requestId: crypto.randomUUID() })).toEqual({
    error: "A web session cannot be started in its own object: that switch is off.",
  });

  await owner().setSessionObjects(true);

  expect(await createWebSession({})).toEqual({
    error: "A web session cannot be started in its own object: that switch is off.",
  });

  await switchWebOn();

  expect(await owner().createWebSession({ model: MODEL, orchestrator: true })).toEqual({
    error: "An orchestrator cannot be started in its own object: that switch is off.",
  });

  await switchWebOn();

  expect(await createWebSession({ requestId: "x".repeat(257) })).toEqual({
    error: "A web session's request id is 1 to 256 characters.",
  });
  expect(await createWebSession({ requestId: "" })).toEqual({
    error: "A web session's request id is 1 to 256 characters.",
  });

  expect(await owner().createWebSession({ model: "not-a-model" })).toEqual({
    error: "Select a model from the pinned OpenAI, Anthropic or OpenCode Go catalog",
  });

  expect(
    await createWebSession({
      startedOn: { from: "gpt-6-sol", to: "claude-sonnet-5-5", returnThinkingLevel: "high" },
    }),
  ).toEqual({ error: "A fallback start has to end on the session's own model." });

  await runInDurableObject(owner(), (_, state) => state.storage.delete("credential:openai"));

  expect(await createWebSession({})).toEqual({ error: "Connect ChatGPT first" });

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

  expect(await stored<SessionMetadata>(home, sessionMetadataKey(conversation))).toEqual({
    createdAt: expect.any(Number),
    workspaceId: expect.any(String),
    speed: "standard",
    autoFallback: true,
  });

  expect((await toolsOf(home))?.modelTools).toBeUndefined();

  expect(await conversationsOf(home)).toHaveLength(1);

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

  expect(await stored<number>(home, `fallback-return:${conversation}`)).toBe(
    meta?.fallback?.returnAt,
  );

  const keys = await keysOf("owner");

  expect(keys.filter((key) => key.startsWith("session-meta:"))).toEqual([]);
  expect(keys.filter((key) => key.startsWith("fallback-return:"))).toEqual([]);
}, 40_000);

it("costs owner one bounded list per instance start and nothing per alarm pass", async () => {
  const every = await countEveryList();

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

  const settled = await countStorage();

  await runInDurableObject(owner(), async (agent) => {
    await agent.alarm();
  });

  expect(passesOf(settled)).toBe(0);
}, 60_000);

it("walks past a page of open markers that cannot drain, so a later one still finishes", async () => {
  await switchWebOn();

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

  const alarm = () =>
    runInDurableObject(owner(), async (agent, state) => {
      agent["webRepairAt"] = Date.now() - 1;

      await agent.alarm();

      return state.storage.getAlarm();
    });

  const open = async () =>
    (await keysOf("owner")).filter((key) => key.startsWith("create-open:")).sort();

  expect(await alarm()).toEqual(expect.any(Number));
  expect(await open()).toEqual([markers[0], markers[8] ?? ""]);

  expect(await alarm()).toEqual(expect.any(Number));
  expect(await open()).toEqual([markers[0]]);

  stuckAdopt.mockRestore();

  await alarm();

  expect(await open()).toEqual([]);

  await alarm();

  expect(await runInDurableObject(owner(), (agent) => agent["webRepairAt"])).toBeUndefined();
}, 60_000);

it("keeps a repair deadline a start probe set, though a create finishes first", async () => {
  await switchWebOn();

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

  await abortAllDurableObjects();

  const settled = created(await createWebSession({ requestId: crypto.randomUUID() }));

  await expect
    .poll(async () => (await owner().remoteFact(settled)) !== undefined, { timeout: 20_000 })
    .toBe(true);

  await expect
    .poll(async () => (await owner().remoteFact(stranded ?? "")) !== undefined, { timeout: 20_000 })
    .toBe(true);

  expect(await removed("owner", markers[0] ?? "")).toBe(true);

  await runInDurableObject(owner(), async (agent) => {
    agent["webRepairAt"] = Date.now() - 1;

    await agent.alarm();
  });

  expect(await runInDurableObject(owner(), (agent) => agent["webRepairAt"])).toBeUndefined();
}, 60_000);

it("keeps the repair armed when an earlier page of the same sweep left a marker open", async () => {
  await switchWebOn();

  const notReady = vi
    .spyOn(Agent.prototype, "adopt")
    .mockImplementation(() => Promise.resolve({ error: "the session object is not ready" }));

  for (let attempt = 0; attempt < 8; attempt += 1)
    expect(await createWebSession({ requestId: crypto.randomUUID() })).toEqual({
      error: "the session object is not ready",
    });

  const markers = (await keysOf("owner")).filter((key) => key.startsWith("create-open:"));

  expect(markers).toHaveLength(8);

  const alarm = () =>
    runInDurableObject(owner(), async (agent, state) => {
      agent["webRepairAt"] = Date.now() - 1;

      await agent.alarm();

      return state.storage.getAlarm();
    });

  expect(await alarm()).toEqual(expect.any(Number));
  expect(await alarm()).toEqual(expect.any(Number));

  expect(notReady.mock.calls.length).toBeGreaterThan(8);

  notReady.mockRestore();

  await alarm();
  await alarm();

  expect(
    (await keysOf("owner")).filter((key) => key.startsWith("create-open:")).length,
  ).toBeLessThan(8);
}, 60_000);

it("keeps the wake for a claim created while a clean pass is waiting", async () => {
  await switchWebOn();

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

    expect(await agent.createWebSession({ model: MODEL, requestId: crypto.randomUUID() })).toEqual({
      error: "the session object is not ready",
    });

    release();

    await pass;

    expect(await state.storage.getAlarm()).toEqual(expect.any(Number));
  });

  adopt.mockRestore();

  await runInDurableObject(owner(), async (agent) => {
    agent["webRepairAt"] = Date.now() - 1;

    await agent.alarm();
  });

  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:"))).toEqual([]);
}, 60_000);

it("puts the repair deadline back when a pass throws, and a later pass repairs", async () => {
  await switchWebOn();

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
