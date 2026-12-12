import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { mockFetch } from "./titles";
import { agentFor, homeKey, resetSessionHomesForTests, sessionHasHome } from "../src/session-home";
import { SESSION_DIR_PREFIX, sessionDirKey, type SessionDirRecord } from "../src/session-directory";
import {
  isLocalConversationId,
  mintObjectSessionId,
  type PublicSessionId,
} from "../src/session-id";
import { remoteParentKey } from "../src/session-facts";
import type { RemoteSessions } from "../src/session-remote";
import { CHIEF_KEY } from "../src/chief";
import { Agent } from "../src/agent";
import { asPublicId, sessionObjectNameOf } from "./session-id";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const MODEL = "gpt-6-luna";

function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_directory",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_directory", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_directory",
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

const owner = () => env.AGENT.getByName("owner");

function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

function directory() {
  return runInDurableObject(owner(), (_, state) =>
    state.storage.list({ prefix: SESSION_DIR_PREFIX }),
  );
}

function recordOf(publicId: PublicSessionId) {
  return stored<SessionDirRecord>("owner", sessionDirKey(publicId));
}

function conversationOf(publicId: string) {
  return stored<number>("owner", `session:${publicId}`);
}

async function createSession(input: { orchestrator?: boolean } = {}) {
  const created = await owner().createSession(input);

  if (!("id" in created)) throw new Error(`owner could not create a session: ${created.error}`);

  return created.id;
}

async function spawnChild(parent: string, content: string, requestId = crypto.randomUUID()) {
  const spawned = await owner().spawnChild(parent, { content, requestId });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned;
}

async function spawnFrom(name: string, parent: PublicSessionId, content: string) {
  const spawned = await env.AGENT.getByName(name).spawnChild(parent, {
    content,
    requestId: crypto.randomUUID(),
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned;
}

function recordSpawn(publicId: PublicSessionId, parent: string) {
  return runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(publicId)]: sessionObjectNameOf(publicId),
      [remoteParentKey(publicId)]: parent,
      "homes:any": true,
    }),
  );
}

function push(publicId: PublicSessionId, seq: number, kind?: string) {
  return owner().sessionFacts({
    publicId,
    seq,
    row: {
      id: publicId,
      model: MODEL,
      title: `push ${seq}`,
      repository: "",
      updatedAt: Date.now(),
    },
    running: false,
    at: Date.now(),
    ...(kind !== undefined && { kind }),
  });
}

function remote<T>(call: (sessions: RemoteSessions) => Promise<T> | T) {
  return runInDurableObject(owner(), async (agent) => call(agent["remoteSessions"]()));
}

function countStorage() {
  return runInDurableObject(owner(), (_, state) => {
    const prototype = Object.getPrototypeOf(state.storage);

    return {
      get: vi.spyOn(prototype, "get"),
      put: vi.spyOn(prototype, "put"),
      list: vi.spyOn(prototype, "list"),
    };
  });
}

type StorageSpies = Awaited<ReturnType<typeof countStorage>>;

type PutCall = StorageSpies["put"]["mock"]["calls"][number];

type GetCall = StorageSpies["get"]["mock"]["calls"][number];

function putKeys(call: PutCall): string[] {
  const [first, ...rest] = call;

  if (rest.length > 0) return [String(first)];

  // SAFETY: the entries form hands `put` one object, whose own keys are the keys it writes.
  return Object.keys(first as object);
}

function writtenRecord(call: PutCall, key: string): SessionDirRecord | undefined {
  const [first] = call;

  if (Array.isArray(first)) return undefined;

  // SAFETY: the batched form hands `put` one entries object, whose values are what it wrote.
  return (first as Record<string, SessionDirRecord>)[key];
}

function getKeys(call: GetCall): string[] {
  const [first] = call;

  return Array.isArray(first) ? first.map(String) : [String(first)];
}

beforeEach(async () => {

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
                                                                                        
      expires: Date.now() + 30 * 86_400_000,
    });
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("writes a web-app session's record in the put that names the session", async () => {
  const spies = await countStorage();
  const created = await createSession();
  const id = asPublicId(created);
  const conversation = await conversationOf(created);
  const record = await recordOf(id);

  expect(record).toEqual({ home: "owner", kind: "web", createdAt: expect.any(Number) });
  expect(Object.keys(record ?? {}).sort()).toEqual(["createdAt", "home", "kind"]);

  const writes = spies.put.mock.calls.map(putKeys);

  expect(writes.filter((keys) => keys.includes(`session:${id}`))).toEqual([
    [`session:${id}`, `session-alias:${conversation}`, sessionDirKey(id)],
  ]);
  expect([...(await directory()).keys()]).toEqual([sessionDirKey(id)]);
});

it("writes the dev seed's record in the put that seeds it", async () => {
  const spies = await countStorage();

  await owner().devSeed();

  const records = [...(await directory())];

  expect(records).toHaveLength(1);

  const [key, record] = records[0]!;
  const id = asPublicId(key.slice(SESSION_DIR_PREFIX.length));

  expect(record).toEqual({
    home: "owner",
    kind: "web",
    createdAt: expect.any(Number),
  });

  const seeding = spies.put.mock.calls.map(putKeys).filter((keys) => keys.includes("dev:seeded"));

  expect(seeding).toHaveLength(1);
  expect(seeding[0]).toContain(sessionDirKey(id));
  expect(seeding[0]).toContain(`session:${id}`);
  expect(await stored("owner", "dev:seeded")).toBe(id);
});

it("adds no storage operation to a web-app session's create", async () => {

  await createSession();

  const spies = await countStorage();

  await createSession();

  expect({
    get: spies.get.mock.calls.length,
    put: spies.put.mock.calls.length,
    list: spies.list.mock.calls.length,
  }).toEqual({ get: 7, put: 6, list: 0 });
});

it("flags an orchestrator beside kind web, and writes the chief as an ordinary web-app session", async () => {
  const orchestrator = await createSession({ orchestrator: true });

  expect(await recordOf(asPublicId(orchestrator))).toEqual({
    home: "owner",
    kind: "web",
    createdAt: expect.any(Number),
    orchestrator: true,
  });

  const spies = await countStorage();
  const chief = await runInDurableObject(owner(), (agent) => agent["ensureChief"]());

  if (chief === undefined) throw new Error("owner did not create a chief of staff");

  const id = asPublicId(chief.session);
  const recordKey = sessionDirKey(id);
  const writes = spies.put.mock.calls;

  expect(writes.map(putKeys).filter((keys) => keys.includes(recordKey))).toEqual([
    [`session:${id}`, `session-alias:${chief.conversation}`, recordKey],
  ]);

  expect(
    writtenRecord(
      writes.find((call) => putKeys(call).includes(`session:${id}`))!,
      recordKey,
    ),
  ).toEqual({ home: "owner", kind: "web", createdAt: expect.any(Number) });

  expect(spies.get.mock.calls.map(getKeys).filter((keys) => keys.includes(recordKey))).toEqual([]);
  expect(writes.map(putKeys).filter((keys) => keys.includes(CHIEF_KEY))).toEqual([[CHIEF_KEY]]);

  expect(await recordOf(id)).toEqual({
    home: "owner",
    kind: "web",
    createdAt: expect.any(Number),
  });
  expect(Object.keys((await recordOf(id)) ?? {}).sort()).toEqual(["createdAt", "home", "kind"]);
});

it("writes a session object's record in the put that stores its first facts", async () => {
  const id = mintObjectSessionId();

  await recordSpawn(id, "2");

  const spies = await countStorage();

  expect(await push(id, 1)).toEqual({ stored: true, woke: true });

  expect(
    spies.get.mock.calls.map(getKeys).filter((keys) => keys.includes(sessionDirKey(id))),
  ).toEqual([]);

  const factsPut = spies.put.mock.calls
    .map(putKeys)
    .filter((keys) => keys.includes(`remote-facts:${id}`));

  expect(factsPut).toEqual([[`remote-facts:${id}`, sessionDirKey(id)]]);

  const record = await recordOf(id);

  expect(record).toEqual({
    home: sessionObjectNameOf(id),
    kind: "worker",
    createdAt: expect.any(Number),
  });
  expect(Object.keys(record ?? {}).sort()).toEqual(["createdAt", "home", "kind"]);
  expect(await owner().homeOf(id)).toBe(sessionObjectNameOf(id));
});

it("names the parent only when `owner` recorded a public id for it", async () => {
  const parent = mintObjectSessionId();
  const id = mintObjectSessionId();

  await recordSpawn(id, parent);
  await push(id, 1);

  const record = await recordOf(id);

  expect(record).toEqual({
    home: sessionObjectNameOf(id),
    kind: "worker",
    parent,
    createdAt: expect.any(Number),
  });
  expect(Object.keys(record ?? {}).sort()).toEqual(["createdAt", "home", "kind", "parent"]);
});

it("names a session-object parent spawned through its object's own boundary", async () => {
  mockFetch(async () => answer("Spawned from the session object"));

  await owner().setSessionObjects(true);

  const grandparent = await createSession();
  const parent = asPublicId((await spawnChild(grandparent, "Be the parent")).id);

  await expect.poll(async () => recordOf(parent), { timeout: 20_000 }).toBeDefined();

  const spawned = await spawnFrom(sessionObjectNameOf(parent), parent, "Be the child");
  const id = asPublicId(spawned.id);

  await expect.poll(async () => recordOf(id), { timeout: 20_000 }).toBeDefined();

  expect(await recordOf(id)).toEqual({
    home: sessionObjectNameOf(id),
    kind: "worker",
    parent,
    createdAt: expect.any(Number),
  });
}, 60_000);

it("writes nothing for a later push or a resend, and keeps the first push's instant", async () => {
  const id = mintObjectSessionId();

  await recordSpawn(id, "2");
  await push(id, 1);

  const first = await recordOf(id);

  expect(first).toMatchObject({ kind: "worker", createdAt: expect.any(Number) });

  const marker = { home: "owner", kind: "web", createdAt: 0 };

  await runInDurableObject(owner(), (_, state) => state.storage.put(sessionDirKey(id), marker));

  await push(id, 2);
                                                                                         
  await push(id, 2);

  expect(await recordOf(id)).toEqual(marker);

  await abortAllDurableObjects();
  await push(id, 3);

  expect(await recordOf(id)).toEqual(marker);
});

it("writes neither the facts nor the record when the first put fails, and the resend writes both", async () => {
  const id = mintObjectSessionId();

  await recordSpawn(id, "2");

  const spies = await countStorage();

  await runInDurableObject(owner(), async (agent) => {
    spies.put.mockRejectedValueOnce(new Error("the first put failed"));

    await expect(
      agent.sessionFacts({
        publicId: id,
        seq: 1,
        row: { id, model: MODEL, title: "push 1", repository: "", updatedAt: Date.now() },
        running: false,
        at: Date.now(),
      }),
    ).rejects.toThrow("the first put failed");
  });

  expect(await stored("owner", `remote-facts:${id}`)).toBeUndefined();
  expect(await stored("owner", sessionDirKey(id))).toBeUndefined();

  const before = spies.put.mock.calls.length;

  expect((await push(id, 1)).stored).toBe(true);

  const writes = spies.put.mock.calls.slice(before).map(putKeys);

  expect(writes[0]).toEqual([`remote-facts:${id}`, sessionDirKey(id)]);
  expect(await stored("owner", `remote-facts:${id}`)).toBeDefined();
  expect(await recordOf(id)).toMatchObject({ kind: "worker", createdAt: expect.any(Number) });
});

it("writes nothing for a push the home guard refuses", async () => {
  const id = mintObjectSessionId();

  expect((await push(id, 1)).stored).toBe(false);
  expect(await stored("owner", sessionDirKey(id))).toBeUndefined();
});

it("adds no storage operation to a session object's first push", async () => {
  const id = mintObjectSessionId();

  await recordSpawn(id, "2");

  const spies = await countStorage();

  await push(id, 1, "worker");

  expect({
    get: spies.get.mock.calls.length,
    put: spies.put.mock.calls.length,
    list: spies.list.mock.calls.length,
  }).toEqual({ get: 5, put: 2, list: 1 });

  spies.get.mockClear();
  spies.put.mockClear();
  spies.list.mockClear();

  await push(id, 2, "worker");

  expect({
    get: spies.get.mock.calls.length,
    put: spies.put.mock.calls.length,
    list: spies.list.mock.calls.length,
  }).toEqual({ get: 1, put: 2, list: 0 });
});

it("writes nothing when the spawn is claimed: a worker's record waits for its object to report", async () => {
  mockFetch(async () => answer("Adopted on the retry"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const requestId = crypto.randomUUID();
  const parentRecord = sessionDirKey(asPublicId(parent));

  const adopted = vi
    .spyOn(Agent.prototype, "adopt")
    .mockRejectedValueOnce(new Error("the object refused the adoption"));

  await expect(spawnChild(parent, "Do it once", requestId)).rejects.toThrow();

  adopted.mockRestore();

  expect([...(await directory())].filter(([key]) => key !== parentRecord)).toEqual([]);

  const retried = await spawnChild(parent, "Do it once", requestId);

  await expect
    .poll(async () => recordOf(asPublicId(retried.id)), { timeout: 20_000 })
    .toBeDefined();

  const record = await recordOf(asPublicId(retried.id));

  expect(record).toEqual({
    home: sessionObjectNameOf(retried.id),
    kind: "worker",
    createdAt: expect.any(Number),
  });
}, 40_000);

it("writes no second record for a retried spawn", async () => {
  mockFetch(async () => answer("Done once"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const requestId = crypto.randomUUID();
  const first = await spawnChild(parent, "Do it once", requestId);
  const id = asPublicId(first.id);

  await expect.poll(async () => recordOf(id), { timeout: 20_000 }).toBeDefined();

  const marker = { home: "owner", kind: "web", createdAt: 0 };

  await runInDurableObject(owner(), (_, state) => state.storage.put(sessionDirKey(id), marker));

  const retried = await spawnChild(parent, "Do it once", requestId);

  expect(retried.id).toBe(first.id);
  expect(await recordOf(id)).toEqual(marker);
}, 40_000);

it("writes no record for a child that has no public id", async () => {
  mockFetch(async () => answer("Stayed in owner"));

  const parent = await createSession();
  const spawned = await spawnChild(parent, "Stays local");

  expect(isLocalConversationId(spawned.id)).toBe(true);
  expect(await stored("owner", `session-dir:${spawned.id}`)).toBeUndefined();
  expect([...(await directory()).keys()]).toEqual([sessionDirKey(asPublicId(parent))]);
}, 30_000);

it("changes no routing, facts push, status or delivery when a record is corrupted or deleted", async () => {
  mockFetch(async () => answer("Still here"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const spawned = await spawnChild(parent, "Stay reachable");
  const id = asPublicId(spawned.id);
  const home = sessionObjectNameOf(spawned.id);

  const idle = () =>
    expect
      .poll(async () => (await remote((sessions) => sessions.status(spawned.id, 1))).state, {
        timeout: 20_000,
      })
      .toBe("idle");

  await idle();

  const observe = async (seq: number) => {
    resetSessionHomesForTests();

    const routed = await agentFor(env, spawned.id);
    const role = await runInDurableObject(routed, (agent) => agent["role"]);
    const status = await remote((sessions) => sessions.status(spawned.id, 1));

    const facts = await owner().sessionFacts({
      publicId: spawned.id,
      seq,
      row: {
        id: spawned.id,
        model: MODEL,
        title: `push ${seq}`,
        repository: "",
        updatedAt: Date.now(),
      },
      running: false,
      at: Date.now(),
    });

    const delivered = await remote((sessions) =>
      sessions.deliver(spawned.id, {
        requestId: crypto.randomUUID(),
        content: "Are you still there?",
      }),
    );

    return {
      homeOf: await owner().homeOf(spawned.id),
      homed: await sessionHasHome(env, spawned.id),
      role,
      state: status.state,
      facts: facts.stored,
      delivered: delivered.ok,
    };
  };

  const before = await observe(1_000_001);

  expect(before).toEqual({
    homeOf: home,
    homed: true,
    role: "session",
    state: "idle",
    facts: true,
    delivered: true,
  });

  await idle();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(sessionDirKey(id), { home: "owner", kind: "web", createdAt: 0 }),
  );

  expect(await observe(1_000_002)).toEqual(before);

  await idle();

  await runInDurableObject(owner(), (_, state) => state.storage.delete(sessionDirKey(id)));

  expect(await observe(1_000_003)).toEqual(before);
}, 60_000);
