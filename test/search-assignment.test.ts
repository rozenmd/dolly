import { env } from "cloudflare:workers";
import {
  abortAllDurableObjects,
  reset,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { mockFetch } from "./titles";
import { sessionObjectNameOf } from "./session-id";
import { Agent } from "../src/agent";
import { homeKey } from "../src/session-home";
import { sessionOriginKey } from "../src/session-origin";
import { remoteParentKey } from "../src/session-facts";
import type { PublicSessionId } from "../src/session-id";
import { TranscriptIndex } from "../src/transcript-index";
import { TranscriptSearch } from "../src/transcript-search";
import { SearchQueryAnswerSchema, type SearchStatsAnswer } from "../src/search-shard";
import {
  SEARCH_SHARD_CHECK_MS,
  SEARCH_SHARD_CURRENT_KEY,
  SEARCH_SHARD_FULL_BYTES,
} from "../src/search-assignment";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const MODEL = "gpt-6-luna";

const owner = () => env.AGENT.getByName("owner");

const home = (publicId: string) => env.AGENT.getByName(sessionObjectNameOf(publicId));

const decodeQuery = Schema.decodeUnknownSync(SearchQueryAnswerSchema);

const StoredOlderClaim = Schema.Record(Schema.String, Schema.Unknown);

function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

function adoptionOf(publicId: string) {
  return stored<{ publicId: string; shard?: string }>(
    sessionObjectNameOf(publicId),
    "session-home:adopted",
  );
}

function currentOf() {
  return stored<{ n: number }>("owner", SEARCH_SHARD_CURRENT_KEY);
}

async function search(name: string, match: string) {
  return decodeQuery(await env.SEARCH.getByName(name).query({ match, limit: 10, offset: 0 }));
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

function countOwner() {
  return runInDurableObject(owner(), (_, state) => {
    const spies = {
      get: vi.spyOn(state.storage, "get"),
      put: vi.spyOn(state.storage, "put"),
      list: vi.spyOn(state.storage, "list"),
      delete: vi.spyOn(state.storage, "delete"),
      getAlarm: vi.spyOn(state.storage, "getAlarm"),
      setAlarm: vi.spyOn(state.storage, "setAlarm"),
      deleteAlarm: vi.spyOn(state.storage, "deleteAlarm"),
      exec: vi.spyOn(state.storage.sql, "exec"),
    };

    for (const spy of Object.values(spies)) spy.mockClear();

    return spies;
  });
}

type Counted = Awaited<ReturnType<typeof countOwner>>;

function counted(spies: Counted) {
  return {
    get: spies.get.mock.calls.length,
    put: spies.put.mock.calls.length,
    list: spies.list.mock.calls.length,
    delete: spies.delete.mock.calls.length,
    exec: spies.exec.mock.calls.length,
    alarms:
      spies.getAlarm.mock.calls.length +
      spies.setAlarm.mock.calls.length +
      spies.deleteAlarm.mock.calls.length,
  };
}

function keysOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);
}

function touched(spies: Counted) {
  return [...spies.get.mock.calls.map(getKeys), ...spies.put.mock.calls.map(putKeys)].flat();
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

async function switchWebOn() {
  await owner().setSessionObjects(false, undefined, { web: true });
}

function createWebSession(requestId?: string) {
  return owner().createWebSession({ model: MODEL, ...(requestId && { requestId }) });
}

function created(answered: { publicId: string } | { error: string }): PublicSessionId {
  if ("error" in answered) throw new Error(`owner refused the web creation: ${answered.error}`);

  // SAFETY: `createSessionObject` mints every id through `mintObjectSessionId`, so this is one.
  return answered.publicId as PublicSessionId;
}

async function spawnFrom(stub: DurableObjectStub<Agent>, parent: string, content: string) {
  const spawned = await stub.spawnChild(parent, { content, requestId: crypto.randomUUID() });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned;
}

function alarm() {
  return runInDurableObject(owner(), (agent) => agent.alarm());
}

function windowPassed() {
  return runInDurableObject(owner(), (agent) => {
    agent["searchCheckedAt"] = Date.now() - SEARCH_SHARD_CHECK_MS;
  });
}

function countersAt(textBytes: number): SearchStatsAnswer {
  return { schemaVersion: 1, sessions: 1, rows: 1, textBytes };
}

function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_assign",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_assign", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_assign",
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

beforeEach(async () => {
  await reset();
  await connectOpenAI();

  mockFetch(async () => answer("Noted"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("assigns a web session in its own object to search-1, in its claim put and its adoption", async () => {
  await switchWebOn();

  const requestId = crypto.randomUUID();

  const held = vi.spyOn(Agent.prototype, "sessionFacts").mockResolvedValue({ stored: false });
  const puts = await countOwner();

  const publicId = created(await createWebSession(requestId));

  held.mockRestore();

  expect(await stored("owner", `create:${requestId}`)).toMatchObject({
    publicId,
    searchShard: "search-1",
  });
  expect(puts.put.mock.calls.map(putKeys)).toEqual([
    [
      `create:${requestId}`,
      homeKey(publicId),
      sessionOriginKey(publicId),
      `create-open:${publicId}`,
      "homes:any",
    ],
  ]);
  expect((await keysOf("owner")).filter((key) => key.startsWith("search-shard:"))).toEqual([]);

  expect(await currentOf()).toBeUndefined();

  expect(await adoptionOf(publicId)).toMatchObject({ publicId, shard: "search-1" });
});

it("reads the current number once per instance, and costs each creation one key in its read and its put", async () => {
  await switchWebOn();

  const held = vi.spyOn(Agent.prototype, "sessionFacts").mockResolvedValue({ stored: false });
  const stats = vi.spyOn(TranscriptSearch.prototype, "stats");

  const first = await countOwner();
  const requestId = crypto.randomUUID();

  created(await createWebSession(requestId));

  const firstCost = counted(first);

  expect(first.get.mock.calls.map(getKeys)).toContainEqual([`create:${requestId}`]);
  expect(
    first.get.mock.calls.filter((call) => getKeys(call).includes(SEARCH_SHARD_CURRENT_KEY)),
  ).toHaveLength(1);

  expect(first.put.mock.calls.map(putKeys)).toContainEqual(
    expect.arrayContaining([`create:${requestId}`]),
  );

  const second = await countOwner();
  const two = created(await createWebSession(crypto.randomUUID()));

  const secondCost = counted(second);

  expect(await adoptionOf(two)).toMatchObject({ shard: "search-1" });

  expect({ ...firstCost, get: firstCost.get - secondCost.get }).toEqual({ ...secondCost, get: 1 });
  expect(
    second.get.mock.calls.filter((call) => getKeys(call).includes(SEARCH_SHARD_CURRENT_KEY)),
  ).toEqual([]);
  expect(stats).not.toHaveBeenCalled();

  held.mockRestore();
});

it("inherits a tree's search object one hop at a time, from the parent's own adoption", async () => {
  await switchWebOn();

  const adopted = vi.spyOn(Agent.prototype, "adopt");

  const root = created(await createWebSession(crypto.randomUUID()));
  const worker = await spawnFrom(home(root), root, "Do the worker's thing");
  const grand = await spawnFrom(home(worker.id), worker.id, "Do the grandchild's thing");

  for (const publicId of [root, worker.id, grand.id]) {
    expect(await adoptionOf(publicId)).toMatchObject({ publicId, shard: "search-1" });
  }

  expect(adopted.mock.calls.map((call) => call[0].searchShard)).toEqual([
    "search-1",
    "search-1",
    "search-1",
  ]);

  const spies = await countOwner();

  const second = await spawnFrom(home(worker.id), worker.id, "Another worker");

  expect(await adoptionOf(second.id)).toMatchObject({ shard: "search-1" });
  expect(
    spies.get.mock.calls.filter((call) =>
      getKeys(call).some((key) => key.startsWith("search-shard:")),
    ),
  ).toEqual([]);
  expect((await keysOf("owner")).filter((key) => key.startsWith("search-shard:"))).toEqual([]);
}, 90_000);

it("keeps an existing tree on its object when the number advances, and gives a new root the new one", async () => {
  await switchWebOn();

  const root = created(await createWebSession(crypto.randomUUID()));

  const stats = vi
    .spyOn(TranscriptSearch.prototype, "stats")
    .mockResolvedValue(countersAt(SEARCH_SHARD_FULL_BYTES + 1));

  await alarm();

  await expect.poll(() => stats.mock.calls.length, { timeout: 20_000 }).toBe(1);
  expect(await currentOf()).toEqual({ n: 2 });

  const fresh = created(await createWebSession(crypto.randomUUID()));
  const freshWorker = await spawnFrom(home(fresh), fresh, "Follow the new object");

  expect(await adoptionOf(fresh)).toMatchObject({ shard: "search-2" });
  expect(await adoptionOf(freshWorker.id)).toMatchObject({ shard: "search-2" });

  const oldWorker = await spawnFrom(home(root), root, "Stay on the old object");

  expect(await adoptionOf(oldWorker.id)).toMatchObject({ shard: "search-1" });
  expect(await adoptionOf(root)).toMatchObject({ shard: "search-1" });
}, 90_000);

it("reuses the name its claim stored when a creation is retried, and when owner's repair finishes it", async () => {
  await switchWebOn();

  const requestId = crypto.randomUUID();

  const died = vi
    .spyOn(Agent.prototype, "adopt")
    .mockResolvedValueOnce({ error: "the session object could not be reached" });

  expect(await createWebSession(requestId)).toEqual({
    error: "the session object could not be reached",
  });

  died.mockRestore();

  const claimed = (await keysOf("owner")).find((key) => key.startsWith("home:"));

  if (claimed === undefined) throw new Error("the claim put wrote no home");

  // SAFETY: `home:` is only ever written for a public id (`homeKey`), so the suffix is one.
  const publicId = claimed.slice("home:".length) as PublicSessionId;

  expect(await stored<{ searchShard?: string }>("owner", `create:${requestId}`)).toMatchObject({
    searchShard: "search-1",
  });

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(SEARCH_SHARD_CURRENT_KEY, { n: 2 }),
  );
  await abortAllDurableObjects();

  await alarm();

  await expect
    .poll(async () => (await adoptionOf(publicId))?.publicId, { timeout: 20_000 })
    .toBe(publicId);

  expect(await adoptionOf(publicId)).toMatchObject({ shard: "search-1" });

  const repeat = await countOwner();

  expect(created(await createWebSession(requestId))).toBe(publicId);
  expect(counted(repeat)).toEqual({ get: 3, put: 0, list: 0, delete: 0, exec: 0, alarms: 0 });
  expect(await adoptionOf(publicId)).toMatchObject({ shard: "search-1" });
}, 90_000);

it("advances once past the ceiling, never on a failing stats, and never at a creation", async () => {
  await switchWebOn();

  const root = created(await createWebSession(crypto.randomUUID()));

  const stats = vi
    .spyOn(TranscriptSearch.prototype, "stats")
    .mockResolvedValue(countersAt(SEARCH_SHARD_FULL_BYTES + 1));

  const second = created(await createWebSession(crypto.randomUUID()));

  expect(stats).not.toHaveBeenCalled();
  expect(await currentOf()).toBeUndefined();

  await alarm();

  await expect.poll(() => stats.mock.calls.length, { timeout: 20_000 }).toBe(1);
  expect(await currentOf()).toEqual({ n: 2 });

  await alarm();

  expect(stats).toHaveBeenCalledTimes(1);
  expect(await currentOf()).toEqual({ n: 2 });

  stats.mockRestore();

  const failing = vi
    .spyOn(TranscriptSearch.prototype, "stats")
    .mockRejectedValue(new Error("stats is not a method"));

  const third = created(await createWebSession(crypto.randomUUID()));

  expect(await adoptionOf(third)).toMatchObject({ shard: "search-2" });

  await windowPassed();
  await alarm();

  await expect.poll(() => failing.mock.calls.length, { timeout: 20_000 }).toBe(1);
  expect(await currentOf()).toEqual({ n: 2 });

  expect(await adoptionOf(root)).toMatchObject({ shard: "search-1" });
  expect(await adoptionOf(second)).toMatchObject({ shard: "search-1" });
  expect(await adoptionOf(third)).toMatchObject({ shard: "search-2" });
}, 90_000);

it("creates anyway when the current number is unreadable, and never writes a number over it", async () => {
  await switchWebOn();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(SEARCH_SHARD_CURRENT_KEY, { n: "two" }),
  );

  const stats = vi.spyOn(TranscriptSearch.prototype, "stats");

  const publicId = created(await createWebSession(crypto.randomUUID()));

  expect(await adoptionOf(publicId)).toMatchObject({ shard: "search-1" });
  expect(await adoptionOf(publicId)).toMatchObject({ shard: "search-1" });

  await alarm();

  expect(stats).not.toHaveBeenCalled();
  expect(await stored("owner", SEARCH_SHARD_CURRENT_KEY)).toEqual({ n: "two" });
});

it("reads the current number once for two creations that start together", async () => {
  await switchWebOn();

  const held = vi.spyOn(Agent.prototype, "sessionFacts").mockResolvedValue({ stored: false });
  const spies = await countOwner();

  const [one, two] = await Promise.all([
    createWebSession(crypto.randomUUID()),
    createWebSession(crypto.randomUUID()),
  ]);

  held.mockRestore();

  expect(created(one)).not.toBe(created(two));
  expect(
    spies.get.mock.calls.map(getKeys).filter((keys) => keys.includes(SEARCH_SHARD_CURRENT_KEY)),
  ).toHaveLength(1);
  expect(await adoptionOf(created(one))).toMatchObject({ shard: "search-1" });
  expect(await adoptionOf(created(two))).toMatchObject({ shard: "search-1" });
});

it("keeps a tree together when the parent's id reaches owner in another case", async () => {
  await switchWebOn();

  const root = created(await createWebSession(crypto.randomUUID()));

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(SEARCH_SHARD_CURRENT_KEY, { n: 2 }),
  );
  await abortAllDurableObjects();

  const child = await owner().createChildForSessionObject({
    spawnKey: crypto.randomUUID(),
                                                                                                    
    parentPublicId: root.toUpperCase(),
    searchShard: "search-1",
    model: MODEL,
    prompt: "Follow the tree",
    requestId: crypto.randomUUID(),
    workspace: {
      checkout: { kind: "none" as const },
      keepsAskOwner: false,
      start: {},
      title: "Follow the tree",
    },
    mode: "code",
    depth: 0,
  });

  if ("error" in child) throw new Error(`the spawn was refused: ${child.error}`);

  expect(await adoptionOf(child.publicId)).toMatchObject({ shard: "search-1" });
}, 90_000);

it("takes the name a parent's object hands in, and refuses one ahead of the number it knows", async () => {
  await switchWebOn();

  const root = created(await createWebSession(crypto.randomUUID()));

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(SEARCH_SHARD_CURRENT_KEY, { n: 2 }),
  );
  await abortAllDurableObjects();

  created(await createWebSession(crypto.randomUUID()));

  const spawn = (searchShard: string) =>
    owner().createChildForSessionObject({
      spawnKey: crypto.randomUUID(),
      parentPublicId: root,
      model: MODEL,
      prompt: "Follow the name",
      requestId: crypto.randomUUID(),
      workspace: {
        checkout: { kind: "none" as const },
        keepsAskOwner: false,
        start: {},
        title: "Follow the name",
      },
      mode: "code",
      depth: 0,
      searchShard,
    });

  const spawned = async (name: string) => {
    const child = await spawn(name);

    if ("error" in child) throw new Error(`the spawn was refused: ${child.error}`);

    return adoptionOf(child.publicId);
  };

  expect(await spawned("search-1")).toMatchObject({ shard: "search-1" });

  expect(await spawned("search-3")).toMatchObject({ shard: "search-2" });
  expect(await spawned("search-feed-a")).toMatchObject({ shard: "search-2" });
  expect(await spawned("not a shard")).toMatchObject({ shard: "search-2" });
}, 90_000);

it("hands owner its own adoption's name, whatever the caller's input says", async () => {
  await switchWebOn();

  created(await createWebSession(crypto.randomUUID()));

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(SEARCH_SHARD_CURRENT_KEY, { n: 2 }),
  );
  await abortAllDurableObjects();

  const root = created(await createWebSession(crypto.randomUUID()));
  const parent = await spawnFrom(home(root), root, "A worker on the second object");

  expect(await adoptionOf(parent.id)).toMatchObject({ shard: "search-2" });

  const spawns = vi.spyOn(Agent.prototype, "createChildForSessionObject");

  const child = await runInDurableObject(home(parent.id), (agent) =>
    agent["createChildInSessionObject"]({
      spawnKey: crypto.randomUUID(),
      parentPublicId: root,
      model: MODEL,
      prompt: "Follow the tree",
      requestId: crypto.randomUUID(),
      workspace: {
        checkout: { kind: "none" as const },
        keepsAskOwner: false,
        start: {},
        title: "Follow the tree",
      },
      mode: "code",
      depth: 1,
      searchShard: "search-1",
    }),
  );

  if (child === undefined || "error" in child)
    throw new Error(`the spawn was refused: ${child?.error}`);

  expect(spawns.mock.calls.at(-1)?.[0].searchShard).toBe("search-2");
  expect(await adoptionOf(child.publicId)).toMatchObject({ shard: "search-2" });
}, 90_000);

it("drops a name the caller's input carries when its own adoption has none", async () => {
  await switchWebOn();

  const root = created(await createWebSession(crypto.randomUUID()));

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(SEARCH_SHARD_CURRENT_KEY, { n: 2 }),
  );
  await abortAllDurableObjects();

  created(await createWebSession(crypto.randomUUID()));

  await runInDurableObject(home(root), async (_, state) => {
    const record = await state.storage.get<{ shard?: string }>("session-home:adopted");

    if (record === undefined) throw new Error("no adoption record");

    delete record.shard;

    await state.storage.put("session-home:adopted", record);
  });

  await abortAllDurableObjects();

  const spawns = vi.spyOn(Agent.prototype, "createChildForSessionObject");

  const child = await runInDurableObject(home(root), (agent) =>
    agent["createChildInSessionObject"]({
      spawnKey: crypto.randomUUID(),
      parentPublicId: root,
      model: MODEL,
      prompt: "Follow the tree",
      requestId: crypto.randomUUID(),
      workspace: {
        checkout: { kind: "none" as const },
        keepsAskOwner: false,
        start: {},
        title: "Follow the tree",
      },
      mode: "code",
      depth: 0,
      searchShard: "search-1",
    }),
  );

  if (child === undefined || "error" in child)
    throw new Error(`the spawn was refused: ${child?.error}`);

  expect(spawns.mock.calls.at(-1)?.[0].searchShard).toBeUndefined();
  expect(await adoptionOf(child.publicId)).toMatchObject({ shard: "search-2" });
}, 90_000);

it("never advances on an answer it cannot read, nor on a count that is not a number", async () => {
  await switchWebOn();

  // SAFETY: the test asks what the check does with an answer that does not carry the counters — the
  // shape an older or a broken object could answer with, which the contract's type cannot describe.
  const missing = { schemaVersion: 1, sessions: 1, rows: 1 } as SearchStatsAnswer;

  const nan = { ...countersAt(0), textBytes: Number.NaN };

  const stats = vi
    .spyOn(TranscriptSearch.prototype, "stats")
    .mockResolvedValueOnce(missing)
    .mockResolvedValueOnce(nan);

  created(await createWebSession(crypto.randomUUID()));

  await alarm();
  await expect.poll(() => stats.mock.calls.length, { timeout: 20_000 }).toBe(1);

  expect(await currentOf()).toBeUndefined();

  await windowPassed();
  await alarm();
  await expect.poll(() => stats.mock.calls.length, { timeout: 20_000 }).toBe(2);

  expect(await currentOf()).toBeUndefined();
}, 90_000);

it("retries a turn's local index pass from its alarm, so its text still reaches the object", async () => {
  await switchWebOn();

  const publicId = created(await createWebSession(crypto.randomUUID()));

  const broken = vi
    .spyOn(TranscriptIndex.prototype, "index")
    .mockRejectedValueOnce(new Error("owner secrets unavailable"));

  await home(publicId).prompt(publicId, "Remember the indigo mortar", crypto.randomUUID());

  await expect
    .poll(async () => runInDurableObject(home(publicId), (agent) => agent["feedIndexRetry"]), {
      timeout: 20_000,
    })
    .toBe(true);
  expect(broken).toHaveBeenCalledTimes(1);
  expect((await search("search-1", "indigo")).hits).toEqual([]);

  await runInDurableObject(home(publicId), async (agent, state) => {
    agent["feedRetryAt"] = Date.now() - 1;
    await state.storage.setAlarm(Date.now());
  });

  expect(await runDurableObjectAlarm(home(publicId))).toBe(true);

  await expect
    .poll(async () => (await search("search-1", "indigo")).hits.length, { timeout: 30_000 })
    .toBeGreaterThan(0);
  expect((await search("search-1", "indigo")).hits[0]).toMatchObject({ session: publicId });
  expect(await runInDurableObject(home(publicId), (agent) => agent["feedIndexRetry"])).toBe(false);
}, 90_000);

it("keeps a worker's assignment in the put that first claims it, and never rewrites it", async () => {
  await switchWebOn();

  const root = created(await createWebSession(crypto.randomUUID()));
  const requestId = crypto.randomUUID();

  const died = vi
    .spyOn(Agent.prototype, "adopt")
    .mockResolvedValueOnce({ error: "the session object could not be reached" });

  const failed = await home(root).spawnChild(root, { content: "Retry the same spawn", requestId });

  if (!failed || !("error" in failed)) throw new Error("the spawn was expected to fail");

  died.mockRestore();

  const claim = await stored<{ publicId: string }>("owner", `spawn:${root}:${requestId}`);

  if (claim === undefined) throw new Error("the failed spawn wrote no claim");

  expect(await stored("owner", `spawn:${root}:${requestId}`)).toMatchObject({
    searchShard: "search-1",
  });
  expect(await adoptionOf(claim.publicId)).toBeUndefined();

  const puts = await countOwner();

  const retried = await home(root).spawnChild(root, {
    content: "Retry the same spawn",
    requestId,
  });

  if (!retried || "error" in retried) throw new Error("the retry was refused");

  expect(retried.id).toBe(claim.publicId);
  expect(puts.put.mock.calls.map(putKeys)).toContainEqual(
    expect.arrayContaining([`spawn:${root}:${requestId}`]),
  );
  expect(puts.put.mock.calls.map(putKeys)).toEqual([
    [
      `spawn:${root}:${requestId}`,
      homeKey(claim.publicId),
      remoteParentKey(claim.publicId),
      `child-branch:${claim.publicId}`,
      "homes:any",
    ],
  ]);
  expect(await adoptionOf(claim.publicId)).toMatchObject({ shard: "search-1" });
}, 90_000);

it("finds a turn's text in the object its session was assigned, and in no other", async () => {
  await switchWebOn();

  const first = created(await createWebSession(crypto.randomUUID()));

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(SEARCH_SHARD_CURRENT_KEY, { n: 2 }),
  );
  await abortAllDurableObjects();

  const second = created(await createWebSession(crypto.randomUUID()));

  expect(await adoptionOf(first)).toMatchObject({ shard: "search-1" });
  expect(await adoptionOf(second)).toMatchObject({ shard: "search-2" });

  await home(first).prompt(first, "Remember the heliotrope lantern", crypto.randomUUID());
  await home(second).prompt(second, "Remember the cobalt kettle", crypto.randomUUID());

  await expect
    .poll(async () => (await search("search-1", "heliotrope")).hits.length, { timeout: 30_000 })
    .toBeGreaterThan(0);
  await expect
    .poll(async () => (await search("search-2", "cobalt")).hits.length, { timeout: 30_000 })
    .toBeGreaterThan(0);

  expect((await search("search-1", "heliotrope")).hits[0]).toMatchObject({ session: first });
  expect((await search("search-2", "cobalt")).hits[0]).toMatchObject({ session: second });
  expect((await search("search-1", "cobalt")).hits).toEqual([]);
  expect((await search("search-2", "heliotrope")).hits).toEqual([]);
}, 90_000);

it("costs an owner-hosted session's spawn nothing at all when the switch is off", async () => {

  mockFetch(() => new Promise<Response>(() => {}));

  const createdSession = await owner().createSession({});

  if (!("id" in createdSession)) throw new Error("owner could not create a session");

  expect(await owner().setSessionObjects(false)).toMatchObject({ enabled: false });

  await spawnFrom(owner(), createdSession.id, "Warm up");

  const stats = vi.spyOn(TranscriptSearch.prototype, "stats");
  const spies = await countOwner();

  await spawnFrom(owner(), createdSession.id, "Counted spawn");

  expect(touched(spies).filter((key) => key.startsWith("search-shard:"))).toEqual([]);
  expect(stats).not.toHaveBeenCalled();
  expect(counted(spies).list).toBe(0);
});

it("costs a creation in owner nothing when its kind's switch is off, and the alarm nothing when nothing is assigned", async () => {
  const stats = vi.spyOn(TranscriptSearch.prototype, "stats");

  await owner().setSessionObjects(false);

  const refusedCost = await countOwner();

  expect(await createWebSession(crypto.randomUUID())).toEqual({
    error: "A web session cannot be started in its own object: that switch is off.",
  });

  expect(counted(refusedCost)).toEqual({ get: 0, put: 0, list: 0, delete: 0, exec: 0, alarms: 0 });
  expect(stats).not.toHaveBeenCalled();

  const pass = await countOwner();

  await alarm();

  expect(touched(pass).filter((key) => key.startsWith("search-shard:"))).toEqual([]);
  expect(stats).not.toHaveBeenCalled();

  expect(counted(pass).alarms).toBeLessThanOrEqual(2);
});

describe("Version skew", () => {
  it("adopts anyway when the session object is older than the assignment, and feeds nothing", async () => {
    await switchWebOn();

    const known = Agent.prototype.adopt;

    const older = vi.spyOn(Agent.prototype, "adopt").mockImplementation(function (
      this: Agent,
      input,
    ) {
      const { searchShard: _searchShard, ...rest } = input;

      return known.call(this, rest);
    });

    const requestId = crypto.randomUUID();
    const publicId = created(await createWebSession(requestId));

    older.mockRestore();

    expect(await adoptionOf(publicId)).toMatchObject({ publicId });
    expect((await adoptionOf(publicId))?.shard).toBeUndefined();
    expect(await stored("owner", `create:${requestId}`)).toMatchObject({
      searchShard: "search-1",
    });

    await home(publicId).prompt(publicId, "Nothing to feed", crypto.randomUUID());

    expect((await adoptionOf(publicId))?.shard).toBeUndefined();
    expect((await search("search-1", "feed")).hits).toEqual([]);
  }, 90_000);

  it("gives a child the current object when its parent has no recorded assignment", async () => {
    await switchWebOn();

    const parent = created(await createWebSession(crypto.randomUUID()));

    await runInDurableObject(home(parent), async (_, state) => {
      const record = await state.storage.get<{ shard?: string }>("session-home:adopted");

      if (record === undefined) throw new Error("no adoption record");

      delete record.shard;

      await state.storage.put("session-home:adopted", record);
    });

    const child = await spawnFrom(home(parent), parent, "Follow the current object");

    expect(await adoptionOf(child.id)).toMatchObject({ shard: "search-1" });
  }, 90_000);

  it("assigns nothing on a retry whose claim an older owner wrote without a name", async () => {
    await switchWebOn();

    const requestId = crypto.randomUUID();

    const died = vi
      .spyOn(Agent.prototype, "adopt")
      .mockResolvedValueOnce({ error: "the session object could not be reached" });

    expect(await createWebSession(requestId)).toEqual({
      error: "the session object could not be reached",
    });

    died.mockRestore();

    const claimed = (await keysOf("owner")).find((key) => key.startsWith("home:"));

    if (claimed === undefined) throw new Error("the claim put wrote no home");

    // SAFETY: `home:` is only ever written for a public id (`homeKey`), so the suffix is one.
    const publicId = claimed.slice("home:".length) as PublicSessionId;

    await runInDurableObject(owner(), async (_, state) => {
      const claim = Option.getOrUndefined(
        Schema.decodeUnknownOption(StoredOlderClaim)(
          await state.storage.get(`create:${requestId}`),
        ),
      );

      if (claim === undefined) throw new Error("the claim is not there");

      const { searchShard: _searchShard, ...rest } = claim;

      await state.storage.put(`create:${requestId}`, rest);
    });

    await abortAllDurableObjects();

    await alarm();

    await expect
      .poll(async () => (await adoptionOf(publicId))?.publicId, { timeout: 20_000 })
      .toBe(publicId);

    expect((await adoptionOf(publicId))?.shard).toBeUndefined();
  }, 90_000);
});
