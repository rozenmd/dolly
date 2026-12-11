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
import type { PublicSessionId } from "../src/session-id";
import { TranscriptIndex } from "../src/transcript-index";
import { TranscriptSearch } from "../src/transcript-search";
import { SearchQueryAnswerSchema, type SearchStatsAnswer } from "../src/search-shard";
import {
  SEARCH_SHARD_CHECK_MS,
  SEARCH_SHARD_CURRENT_KEY,
  SEARCH_SHARD_FULL_BYTES,
  searchShardKey,
} from "../src/search-assignment";

/**
 * Which numbered search object a new session is assigned, and what that costs
 * (src/search-assignment.ts): the tree rule, the two `owner` records, the fullness check on
 * `owner`'s alarm, and — with the feed merged in #354 — a turn's text landing in the object its
 * session was assigned and in no other.
 *
 * Real Durable Objects and real storage throughout: a creation goes through the production paths
 * (`owner.createWebSession`, and a session object's own `spawnChild`), so the claim put, the
 * adoption record and `owner`'s records are what the assertions read, and the search objects are the
 * real ones. Only the model provider's responses are faked.
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** An OpenAI catalogue model, so a creation here is one this build knows. */
const MODEL = "gpt-6-luna";

const owner = () => env.AGENT.getByName("owner");

/** The object that hosts a session: its home, named by the public id `owner` minted. */
const home = (publicId: string) => env.AGENT.getByName(sessionObjectNameOf(publicId));

const decodeQuery = Schema.decodeUnknownSync(SearchQueryAnswerSchema);

/** A stored claim as any build wrote it: the fields the repair reads, and whatever else is beside them. */
const StoredOlderClaim = Schema.Record(Schema.String, Schema.Unknown);

/** One value in one object's key-value storage. */
function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

/** The session object's own adoption record, where its `shard` is. */
function adoptionOf(publicId: string) {
  return stored<{ publicId: string; shard?: string }>(
    sessionObjectNameOf(publicId),
    "session-home:adopted",
  );
}

/** The current number `owner` has recorded, or undefined while it has recorded none. */
function currentOf() {
  return stored<{ n: number }>("owner", SEARCH_SHARD_CURRENT_KEY);
}

/** One page of one search object's own search, decoded with the wire contract. */
async function search(name: string, match: string) {
  return decodeQuery(await env.SEARCH.getByName(name).query({ match, limit: 10, offset: 0 }));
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

/**
 * `owner`'s own key-value calls, its SQLite statements and its alarm calls, from here until the
 * spies are restored: the measurement a creation's cost is stated in. The spies are installed on
 * `owner`'s storage instance (the runtime hands the same object to `ctx.storage`), so a session
 * object's own writes are not counted here.
 */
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

    // `vi.spyOn` hands back the spy already installed on this instance, history included: clear it,
    // so this window is what the test measures and not the previous one's calls.
    for (const spy of Object.values(spies)) spy.mockClear();

    return spies;
  });
}

type Counted = Awaited<ReturnType<typeof countOwner>>;

/** What those spies recorded, as the counts a creation's cost is stated in. */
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

/** Every key one object's own key-value storage holds. */
function keysOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);
}

/** The keys a window of `owner` calls touched, batched or not. */
function touched(spies: Counted) {
  return [...spies.get.mock.calls.map(getKeys), ...spies.put.mock.calls.map(putKeys)].flat();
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

/** The web switch on, alone: a start asking to be an orchestrator keeps its own switch off. */
async function switchWebOn() {
  await owner().setSessionObjects(false, undefined, { web: true });
}

/** A web creation, through the owner-only method the route calls. */
function createWebSession(requestId?: string) {
  return owner().createWebSession({ model: MODEL, ...(requestId && { requestId }) });
}

/** The public id a create answered, or a failure that names what it said instead. */
function created(answered: { publicId: string } | { error: string }): PublicSessionId {
  if ("error" in answered) throw new Error(`owner refused the web creation: ${answered.error}`);

  // SAFETY: `createSessionObject` mints every id through `mintObjectSessionId`, so this is one.
  return answered.publicId as PublicSessionId;
}

/** A child spawned through an object's own spawn boundary (`Agent.spawnChild`). */
async function spawnFrom(stub: DurableObjectStub<Agent>, parent: string, content: string) {
  const spawned = await stub.spawnChild(parent, { content, requestId: crypto.randomUUID() });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned;
}

/**
 * One alarm pass of `owner`, run in its object: the same handler the platform calls, so the
 * fullness check runs in the place it really runs in, beside the alarm's other duties.
 */
function alarm() {
  return runInDurableObject(owner(), (agent) => agent.alarm());
}

/** Let the window between two fullness checks pass, without waiting ten real minutes. */
function windowPassed() {
  return runInDurableObject(owner(), (agent) => {
    agent["searchCheckedAt"] = Date.now() - SEARCH_SHARD_CHECK_MS;
  });
}

/** A search object whose counters say it holds this many bytes of text. */
function countersAt(textBytes: number): SearchStatsAnswer {
  return { schemaVersion: 1, sessions: 1, rows: 1, textBytes };
}

/** A Codex Responses SSE stream answering `text`, as the fake provider answers. */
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

  // No test here needs a real model; the provider is in place so a title or a turn answers the same
  // way in every run.
  mockFetch(async () => answer("Noted"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("assigns a web session in its own object to search-1, in its claim put and its adoption", async () => {
  await switchWebOn();

  const requestId = crypto.randomUUID();

  // The object's first push is held, so everything measured below is the creation itself.
  const held = vi.spyOn(Agent.prototype, "sessionFacts").mockResolvedValue({ stored: false });
  const puts = await countOwner();

  const publicId = created(await createWebSession(requestId));

  held.mockRestore();

  // One record, in the put that claims the session: the name, and no write beside it.
  expect(await stored("owner", searchShardKey(publicId))).toBe("search-1");
  expect(await stored("owner", `create:${requestId}`)).toMatchObject({
    publicId,
    searchShard: "search-1",
  });
  expect(puts.put.mock.calls.map(putKeys)).toEqual([
    [
      `create:${requestId}`,
      homeKey(publicId),
      searchShardKey(publicId),
      sessionOriginKey(publicId),
      `create-open:${publicId}`,
      "homes:any",
    ],
  ]);

  // The number itself is read and never written: nothing but the alarm's own check advances it.
  expect(await currentOf()).toBeUndefined();

  // The object adopted with it, in the one write it already makes for an adoption.
  expect(await adoptionOf(publicId)).toMatchObject({ publicId, shard: "search-1" });
});

it("reads the current number once per instance, and costs each creation one key in its read and its put", async () => {
  await switchWebOn();

  const held = vi.spyOn(Agent.prototype, "sessionFacts").mockResolvedValue({ stored: false });
  const stats = vi.spyOn(TranscriptSearch.prototype, "stats");

  const first = await countOwner();
  const requestId = crypto.randomUUID();
  const one = created(await createWebSession(requestId));

  const firstCost = counted(first);

  // The claim read is one batched get, and it gained one key: the number a new root takes. A web
  // creation has no parent, so there is no parent record to read beside it.
  expect(first.get.mock.calls.map(getKeys)).toContainEqual([`create:${requestId}`]);
  expect(
    first.get.mock.calls.filter((call) => getKeys(call).includes(SEARCH_SHARD_CURRENT_KEY)),
  ).toHaveLength(1);

  // And the put gained exactly one key, the session's own assignment.
  expect(first.put.mock.calls.map(putKeys)).toContainEqual(
    expect.arrayContaining([searchShardKey(one)]),
  );

  const second = await countOwner();
  const two = created(await createWebSession(crypto.randomUUID()));

  const secondCost = counted(second);

  expect(await stored("owner", searchShardKey(two))).toBe("search-1");

  // The second creation on the same instance reads the number from memory: exactly one fewer `get`
  // than the first, and the same puts, statements and alarm calls — one key of overhead each, and no
  // extra operation of any other kind. Nothing calls a search object from a creation.
  expect({ ...firstCost, get: firstCost.get - secondCost.get }).toEqual({ ...secondCost, get: 1 });
  expect(
    second.get.mock.calls.filter((call) => getKeys(call).includes(SEARCH_SHARD_CURRENT_KEY)),
  ).toEqual([]);
  expect(stats).not.toHaveBeenCalled();

  held.mockRestore();
});

it("inherits a tree's search object one hop at a time, from the parent's own record", async () => {
  await switchWebOn();

  const adopted = vi.spyOn(Agent.prototype, "adopt");

  // A parentless session takes the current object; every child of it takes its parent's.
  const root = created(await createWebSession(crypto.randomUUID()));
  const worker = await spawnFrom(home(root), root, "Do the worker's thing");
  const grand = await spawnFrom(home(worker.id), worker.id, "Do the grandchild's thing");

  for (const publicId of [root, worker.id, grand.id]) {
    expect(await stored("owner", searchShardKey(publicId))).toBe("search-1");
    expect(await adoptionOf(publicId)).toMatchObject({ publicId, shard: "search-1" });
  }

  // The name travelled in `adopt`'s own input every time: the object records it, nothing else does.
  expect(adopted.mock.calls.map((call) => call[0].searchShard)).toEqual([
    "search-1",
    "search-1",
    "search-1",
  ]);

  // The grandchild's creation found its parent's assignment in the claim's own batched read — the
  // parent's key and nothing else — so the tree needs no second look at the current number.
  const spies = await countOwner();

  const second = await spawnFrom(home(worker.id), worker.id, "Another worker");

  expect(await stored("owner", searchShardKey(second.id))).toBe("search-1");
  expect(spies.get.mock.calls.map(getKeys).filter((keys) => keys.length === 2)).toEqual([
    [expect.stringMatching(/^spawn:/), searchShardKey(worker.id)],
  ]);
  expect(
    spies.get.mock.calls.filter((call) => getKeys(call).includes(SEARCH_SHARD_CURRENT_KEY)),
  ).toEqual([]);
}, 90_000);

it("keeps an existing tree on its object when the number advances, and gives a new root the new one", async () => {
  await switchWebOn();

  const root = created(await createWebSession(crypto.randomUUID()));

  // The current object reports it is past the ceiling, and one alarm pass advances the number — after
  // the pass's own deadline is written, so the test waits for it.
  const stats = vi
    .spyOn(TranscriptSearch.prototype, "stats")
    .mockResolvedValue(countersAt(SEARCH_SHARD_FULL_BYTES + 1));

  await alarm();

  await expect.poll(() => stats.mock.calls.length, { timeout: 20_000 }).toBe(1);
  expect(await currentOf()).toEqual({ n: 2 });

  // A new parentless session takes the new object, and its tree follows it there.
  const fresh = created(await createWebSession(crypto.randomUUID()));
  const freshWorker = await spawnFrom(home(fresh), fresh, "Follow the new object");

  expect(await stored("owner", searchShardKey(fresh))).toBe("search-2");
  expect(await stored("owner", searchShardKey(freshWorker.id))).toBe("search-2");
  expect(await adoptionOf(freshWorker.id)).toMatchObject({ shard: "search-2" });

  // The tree that was already assigned keeps its own object for ever: a record is never rewritten,
  // so a worker spawned under it now is still on `search-1`.
  const oldWorker = await spawnFrom(home(root), root, "Stay on the old object");

  expect(await stored("owner", searchShardKey(oldWorker.id))).toBe("search-1");
  expect(await stored("owner", searchShardKey(root))).toBe("search-1");
  expect(await adoptionOf(oldWorker.id)).toMatchObject({ shard: "search-1" });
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

  expect(await stored("owner", searchShardKey(publicId))).toBe("search-1");
  expect(await stored<{ searchShard?: string }>("owner", `create:${requestId}`)).toMatchObject({
    searchShard: "search-1",
  });

  // The number moves on while the creation is unfinished. Its repair must not follow it: the name is
  // the one the claim recorded, read back rather than chosen again.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(SEARCH_SHARD_CURRENT_KEY, { n: 2 }),
  );
  await abortAllDurableObjects();

  await alarm();

  await expect
    .poll(async () => (await adoptionOf(publicId))?.publicId, { timeout: 20_000 })
    .toBe(publicId);

  expect(await adoptionOf(publicId)).toMatchObject({ shard: "search-1" });
  expect(await stored("owner", searchShardKey(publicId))).toBe("search-1");

  // And a repeat of the finished creation writes nothing at all, so the name cannot move either:
  // three reads and no more — the switch this start's kind is gated on, the claim, and the marker
  // that says the creation is finished — plus no write, no statement and no alarm of its own.
  const repeat = await countOwner();

  expect(created(await createWebSession(requestId))).toBe(publicId);
  expect(counted(repeat)).toEqual({ get: 3, put: 0, list: 0, delete: 0, exec: 0, alarms: 0 });
  expect(await stored("owner", searchShardKey(publicId))).toBe("search-1");
}, 90_000);

it("advances once past the ceiling, never on a failing stats, and never at a creation", async () => {
  await switchWebOn();

  const root = created(await createWebSession(crypto.randomUUID()));

  const stats = vi
    .spyOn(TranscriptSearch.prototype, "stats")
    .mockResolvedValue(countersAt(SEARCH_SHARD_FULL_BYTES + 1));

  // Nothing advances at a creation: the create path calls no search object at all.
  const second = created(await createWebSession(crypto.randomUUID()));

  expect(stats).not.toHaveBeenCalled();
  expect(await currentOf()).toBeUndefined();

  // The alarm is where the check lives, and it asks once — after its own deadline is written, so the
  // pass is over before the search object is called.
  await alarm();

  await expect.poll(() => stats.mock.calls.length, { timeout: 20_000 }).toBe(1);
  expect(await currentOf()).toEqual({ n: 2 });

  // At most once every ten minutes, whatever the alarm does: a second pass inside the window does
  // not ask again, and the number does not move twice.
  await alarm();

  expect(stats).toHaveBeenCalledTimes(1);
  expect(await currentOf()).toEqual({ n: 2 });

  // A search object that cannot answer — one built before `stats` existed — is a soft failure: no
  // advance, no throw out of the alarm, and no second attempt inside the window.
  stats.mockRestore();

  const failing = vi
    .spyOn(TranscriptSearch.prototype, "stats")
    .mockRejectedValue(new Error("stats is not a method"));

  const third = created(await createWebSession(crypto.randomUUID()));

  expect(await stored("owner", searchShardKey(third))).toBe("search-2");

  await windowPassed();
  await alarm();

  await expect.poll(() => failing.mock.calls.length, { timeout: 20_000 }).toBe(1);
  expect(await currentOf()).toEqual({ n: 2 });

  // An overshoot is accepted and the number never goes down: the sessions already assigned to
  // `search-1` stay there, and so does the number.
  expect(await stored("owner", searchShardKey(root))).toBe("search-1");
  expect(await stored("owner", searchShardKey(second))).toBe("search-1");
  expect(await stored("owner", searchShardKey(third))).toBe("search-2");
}, 90_000);

it("creates anyway when the current number is unreadable, and never writes a number over it", async () => {
  await switchWebOn();

  // A value this build cannot decode, where a number belongs.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(SEARCH_SHARD_CURRENT_KEY, { n: "two" }),
  );

  const stats = vi.spyOn(TranscriptSearch.prototype, "stats");

  const publicId = created(await createWebSession(crypto.randomUUID()));

  // The session is created, on the first object: the fault costs it nothing, it is logged, and the
  // alarm never overwrites the value it could not read with a number it would have to guess.
  expect(await stored("owner", searchShardKey(publicId))).toBe("search-1");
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

  // Two sessions, one read of the number: the second creation awaits the first's promise.
  expect(created(one)).not.toBe(created(two));
  expect(
    spies.get.mock.calls.map(getKeys).filter((keys) => keys.includes(SEARCH_SHARD_CURRENT_KEY)),
  ).toHaveLength(1);
  expect(await stored("owner", searchShardKey(created(one)))).toBe("search-1");
  expect(await stored("owner", searchShardKey(created(two)))).toBe("search-1");
});

it("finds a parent's record through an id in another case, and keeps that tree together", async () => {
  await switchWebOn();

  const root = created(await createWebSession(crypto.randomUUID()));

  // The number moves on, so a child that failed to find its parent's record would take `search-2`.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(SEARCH_SHARD_CURRENT_KEY, { n: 2 }),
  );
  await abortAllDurableObjects();

  const child = await owner().createChildForSessionObject({
    spawnKey: crypto.randomUUID(),
    // The same session, written in another case: `parsePublicId` folds it, so its key is found.
    parentPublicId: root.toUpperCase(),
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

  expect(await stored("owner", searchShardKey(child.publicId))).toBe("search-1");
  expect(await adoptionOf(child.publicId)).toMatchObject({ shard: "search-1" });
}, 90_000);

it("falls back to the current object when a parent's record is not a search name", async () => {
  await switchWebOn();

  const root = created(await createWebSession(crypto.randomUUID()));

  // A record of another type, and a string that is not a search object's name: neither names a shard.
  for (const corrupt of [{ n: 3 }, "not a shard"]) {
    await runInDurableObject(owner(), (_, state) =>
      state.storage.put(searchShardKey(root), corrupt),
    );

    const child = await home(root).spawnChild(root, {
      content: "Follow the current object",
      requestId: crypto.randomUUID(),
    });

    if (!child || "error" in child) throw new Error("the spawn was refused");

    expect(await stored("owner", searchShardKey(child.id))).toBe("search-1");
    expect(await adoptionOf(child.id)).toMatchObject({ shard: "search-1" });
  }
}, 90_000);

it("never advances on an answer it cannot read, nor on a count that is not a number", async () => {
  await switchWebOn();

  // SAFETY: the test asks what the check does with an answer that does not carry the counters — the
  // shape an older or a broken object could answer with, which the contract's type cannot describe.
  const missing = { schemaVersion: 1, sessions: 1, rows: 1 } as SearchStatsAnswer;

  // A count that is not a number either.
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

  // A secrets read that fails once, the way `ownerSecrets()` can: the turn's index pass writes no
  // rows at all, so the feed behind it reads an empty backlog and would arm nothing.
  const broken = vi
    .spyOn(TranscriptIndex.prototype, "index")
    .mockRejectedValueOnce(new Error("owner secrets unavailable"));

  await home(publicId).prompt(publicId, "Remember the indigo mortar", crypto.randomUUID());

  // The failure is kept for the alarm rather than swallowed into "nothing new".
  await expect
    .poll(async () => runInDurableObject(home(publicId), (agent) => agent["feedIndexRetry"]), {
      timeout: 20_000,
    })
    .toBe(true);
  expect(broken).toHaveBeenCalledTimes(1);
  expect((await search("search-1", "indigo")).hits).toEqual([]);

  // One alarm pass, with no second prompt: the index resumes from its own watermark, and the feed
  // pushes what that pass wrote.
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

  // A spawn whose adoption fails: the claim and the assignment are written, the session is not begun.
  const died = vi
    .spyOn(Agent.prototype, "adopt")
    .mockResolvedValueOnce({ error: "the session object could not be reached" });

  const failed = await home(root).spawnChild(root, { content: "Retry the same spawn", requestId });

  if (!failed || !("error" in failed)) throw new Error("the spawn was expected to fail");

  died.mockRestore();

  const claim = await stored<{ publicId: string }>("owner", `spawn:${root}:${requestId}`);

  if (claim === undefined) throw new Error("the failed spawn wrote no claim");

  expect(await stored("owner", searchShardKey(claim.publicId))).toBe("search-1");

  // The retry finds its claim, so it rewrites the claim, its parent and its branches as it always
  // has — and leaves the assignment record alone: it was written once, by the put that created it.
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
  expect(puts.put.mock.calls.map(putKeys).flat()).not.toContain(searchShardKey(claim.publicId));
  expect(await stored("owner", searchShardKey(claim.publicId))).toBe("search-1");
  expect(await adoptionOf(claim.publicId)).toMatchObject({ shard: "search-1" });
}, 90_000);

it("finds a turn's text in the object its session was assigned, and in no other", async () => {
  await switchWebOn();

  // Two roots on two objects: the first takes `search-1`, and the number advances between them.
  const first = created(await createWebSession(crypto.randomUUID()));

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(SEARCH_SHARD_CURRENT_KEY, { n: 2 }),
  );
  await abortAllDurableObjects();

  const second = created(await createWebSession(crypto.randomUUID()));

  expect(await stored("owner", searchShardKey(first))).toBe("search-1");
  expect(await stored("owner", searchShardKey(second))).toBe("search-2");

  // Both run a turn, through the object the creation made.
  await home(first).prompt(first, "Remember the heliotrope lantern", crypto.randomUUID());
  await home(second).prompt(second, "Remember the cobalt kettle", crypto.randomUUID());

  // The feed (#354) carries each turn's text to the object its session was assigned, and only there.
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
  // A model call that never answers: the child's own first turn stops at its request, so nothing
  // after that point writes and the counts below are the spawn's own operations.
  mockFetch(() => new Promise<Response>(() => {}));

  const createdSession = await owner().createSession({});

  if (!("id" in createdSession)) throw new Error("owner could not create a session");

  expect(await owner().setSessionObjects(false)).toMatchObject({ enabled: false });

  // Warm `owner` first: the model catalogue, the worker settings and the spawning session's own
  // records are read once, and this test is about the spawn path alone.
  await spawnFrom(owner(), createdSession.id, "Warm up");

  const stats = vi.spyOn(TranscriptSearch.prototype, "stats");
  const spies = await countOwner();

  await spawnFrom(owner(), createdSession.id, "Counted spawn");

  // The local spawn is the path it always was: not a key of this step's, not one search object call.
  // Its exact cost is the one test/session-parent.test.ts pins for the same warm-up and the same
  // stalled model call — this step adds nothing to it, so those numbers are the proof and this is
  // the check that nothing `search-shard:` reached the path at all.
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

  // Refused before anything this step owns: no write, no statement, no alarm, no search object.
  expect(counted(refusedCost)).toEqual({ get: 0, put: 0, list: 0, delete: 0, exec: 0, alarms: 0 });
  expect(stats).not.toHaveBeenCalled();

  // And an `owner` that assigned nothing runs an alarm pass without asking a search object anything
  // or touching a `search-shard:` key: the check needs a number this instance read, and it read
  // none. It writes no alarm of its own either — one pass, bounded by the alarm's other duties.
  const pass = await countOwner();

  await alarm();

  expect(touched(pass).filter((key) => key.startsWith("search-shard:"))).toEqual([]);
  expect(stats).not.toHaveBeenCalled();
  // The pass's two alarm calls are `arm`'s own bookkeeping at its start and end, which every alarm
  // pass has: the check keeps no deadline, so it writes and drops no wake of its own.
  expect(counted(pass).alarms).toBeLessThanOrEqual(2);
});

describe("Version skew", () => {
  it("adopts anyway when the session object is older than the assignment, and feeds nothing", async () => {
    await switchWebOn();

    // An object built before #354: it takes the input it knew and drops the field it does not.
    const known = Agent.prototype.adopt;

    const older = vi.spyOn(Agent.prototype, "adopt").mockImplementation(function (
      this: Agent,
      input,
    ) {
      const { searchShard: _searchShard, ...rest } = input;

      return known.call(this, rest);
    });

    const publicId = created(await createWebSession(crypto.randomUUID()));

    older.mockRestore();

    // `owner`'s record is written exactly as it would be, and the object simply has no shard: it is
    // never fed, and nothing retries or rewrites the record to give it one.
    expect(await stored("owner", searchShardKey(publicId))).toBe("search-1");
    expect(await adoptionOf(publicId)).toMatchObject({ publicId });
    expect((await adoptionOf(publicId))?.shard).toBeUndefined();

    await home(publicId).prompt(publicId, "Nothing to feed", crypto.randomUUID());

    expect((await adoptionOf(publicId))?.shard).toBeUndefined();
    expect((await search("search-1", "feed")).hits).toEqual([]);
  }, 90_000);

  it("gives a child the current object when its parent has no recorded assignment", async () => {
    await switchWebOn();

    // A parent in its own object created before this step: its home and its origin record are there,
    // its assignment never was.
    const parent = created(await createWebSession(crypto.randomUUID()));

    await runInDurableObject(owner(), (_, state) => state.storage.delete(searchShardKey(parent)));

    const child = await spawnFrom(home(parent), parent, "Follow the current object");

    // The child is created now, so it takes what is current now; nothing backfills the parent.
    expect(await stored("owner", searchShardKey(child.id))).toBe("search-1");
    expect(await adoptionOf(child.id)).toMatchObject({ shard: "search-1" });
    expect(await stored("owner", searchShardKey(parent))).toBeUndefined();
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

    // The claim an older `owner` wrote: no name in the claim, and none beside it.
    await runInDurableObject(owner(), async (_, state) => {
      const claim = Option.getOrUndefined(
        Schema.decodeUnknownOption(StoredOlderClaim)(
          await state.storage.get(`create:${requestId}`),
        ),
      );

      if (claim === undefined) throw new Error("the claim is not there");

      const { searchShard: _searchShard, ...rest } = claim;

      await state.storage.put(`create:${requestId}`, rest);
      await state.storage.delete(searchShardKey(publicId));
    });

    // A fresh instance's start probe finds the open marker and makes the repair due now; the
    // deadline an earlier instance armed is a window out and would defer it past this poll.
    await abortAllDurableObjects();

    await alarm();

    await expect
      .poll(async () => (await adoptionOf(publicId))?.publicId, { timeout: 20_000 })
      .toBe(publicId);

    // Repaired, and fed by nothing: no name is invented for a session that was created without one.
    expect((await adoptionOf(publicId))?.shard).toBeUndefined();
    expect(await stored("owner", searchShardKey(publicId))).toBeUndefined();
  }, 90_000);
});
