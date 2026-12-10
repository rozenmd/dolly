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

/**
 * The session directory: one `session-dir:<public id>` record per session with a public id, written
 * in the storage put that already brings the session into being — the create that names it, or the
 * first facts push its own object sends — and read by nothing at all.
 *
 * Real Durable Objects and real storage throughout: `owner` starts a web-app session, an
 * orchestrator and the chief of staff, and spawns a worker into its own object behind
 * `settings:session-objects`; each record is then read straight out of the object's key-value
 * storage, and the key-value calls the object made are counted from the runtime's own storage
 * prototype (as test/agent-rows-read.test.ts counts SQL). The model is the fake provider; no test
 * here runs a shell command or a git operation.
 *
 * What these tests prove is the rule for this change: the record is written only, in the same put
 * as the session it describes, with no extra storage operation; a retry writes none; kinds without
 * a public id write none; and corrupting or deleting a record changes nothing that runs.
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** An OpenAI catalogue model, so the fake provider's Responses request is used. */
const MODEL = "gpt-6-luna";

/** A Codex Responses SSE stream answering `text`, as the fake provider answers. */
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

/** One record in one object's key-value storage. */
function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

/** Every session directory record `owner` holds, by key. */
function directory() {
  return runInDurableObject(owner(), (_, state) =>
    state.storage.list({ prefix: SESSION_DIR_PREFIX }),
  );
}

/** One session's directory record as stored, or undefined when nothing wrote one. */
function recordOf(publicId: PublicSessionId) {
  return stored<SessionDirRecord>("owner", sessionDirKey(publicId));
}

/** The conversation a public id names in `owner`. */
function conversationOf(publicId: string) {
  return stored<number>("owner", `session:${publicId}`);
}

/** A session `owner` started, through the same call the web app's composer makes. */
async function createSession(input: { orchestrator?: boolean } = {}) {
  const created = await owner().createSession(input);

  if (!("id" in created)) throw new Error(`owner could not create a session: ${created.error}`);

  return created.id;
}

/** A child spawned through `owner`'s own spawn boundary (Agent.spawnChild). */
async function spawnChild(parent: string, content: string, requestId = crypto.randomUUID()) {
  const spawned = await owner().spawnChild(parent, { content, requestId });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned;
}

/** A child spawned through a session object's own spawn boundary (Agent.spawnChild). */
async function spawnFrom(name: string, parent: PublicSessionId, content: string) {
  const spawned = await env.AGENT.getByName(name).spawnChild(parent, {
    content,
    requestId: crypto.randomUUID(),
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned;
}

/** `owner`'s records for a spawn it claimed: its home, the parent it recorded, and the gate's flag. */
function recordSpawn(publicId: PublicSessionId, parent: string) {
  return runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(publicId)]: sessionObjectNameOf(publicId),
      [remoteParentKey(publicId)]: parent,
      "homes:any": true,
    }),
  );
}

/** One facts push, as a session object's own loop sends it: `kind` is what the object states. */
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

/** `owner`'s RemoteSessions, called inside its object: the exact object Coordination is handed. */
function remote<T>(call: (sessions: RemoteSessions) => Promise<T> | T) {
  return runInDurableObject(owner(), async (agent) => call(agent["remoteSessions"]()));
}

/** The runtime's key-value calls on one object's storage, from here until the spies are restored. */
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

/**
 * The keys one `put` call wrote: the entries object it was handed, or the single key of a
 * `put(key, value)` call. The object only ever uses those two forms.
 */
function putKeys(call: PutCall): string[] {
  const [first, ...rest] = call;

  if (rest.length > 0) return [String(first)];

  // SAFETY: the entries form hands `put` one object, whose own keys are the keys it writes.
  return Object.keys(first as object);
}

/** The value one batched `put` wrote for `key`, or undefined when that call did not write it. */
function writtenRecord(call: PutCall, key: string): SessionDirRecord | undefined {
  const [first] = call;

  if (Array.isArray(first)) return undefined;

  // SAFETY: the batched form hands `put` one entries object, whose values are what it wrote.
  return (first as Record<string, SessionDirRecord>)[key];
}

/**
 * The keys one `get` call read: the batched array of keys, or the single key. (The object never
 * passes anything else.)
 */
function getKeys(call: GetCall): string[] {
  const [first] = call;

  return Array.isArray(first) ? first.map(String) : [String(first)];
}

beforeEach(async () => {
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

  // The whole record: where it lives, what it is, when it was created. No conversation id, no
  // title, no model, no secret.
  expect(record).toEqual({ home: "owner", kind: "web", createdAt: expect.any(Number) });
  expect(Object.keys(record ?? {}).sort()).toEqual(["createdAt", "home", "kind"]);

  // The one put that names the session writes its record too, so a record cannot describe a
  // session that was never created, and no later write is needed to complete it.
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

  // The seeded session is a web-app session: `devSeed` is local development only, and what it
  // creates is the ordinary session the web app lists.
  expect(record).toEqual({
    home: "owner",
    kind: "web",
    createdAt: expect.any(Number),
  });

  // One put seeds it: the session, its alias, its workspace, its metadata, the seed marker and the
  // record, together.
  const seeding = spies.put.mock.calls.map(putKeys).filter((keys) => keys.includes("dev:seeded"));

  expect(seeding).toHaveLength(1);
  expect(seeding[0]).toContain(sessionDirKey(id));
  expect(seeding[0]).toContain(`session:${id}`);
  expect(await stored("owner", "dev:seeded")).toBe(id);
});

it("adds no storage operation to a web-app session's create", async () => {
  // Warm the object first: settings, the model catalogue and the migrations are read and written
  // once, and this test is about the create path alone.
  await createSession();

  const spies = await countStorage();

  await createSession();

  // Measured on main (b853204) with the same warm-up: a create makes 7 gets and 6 puts. The record
  // adds none — it is one more key in a put that already happens.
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

  // The chief of staff is a web-app session and nothing more: one put writes its record, with the
  // session and its alias, and it carries no flag of its own (`chief:session` names the chief).
  expect(writes.map(putKeys).filter((keys) => keys.includes(recordKey))).toEqual([
    [`session:${id}`, `session-alias:${chief.conversation}`, recordKey],
  ]);

  expect(
    writtenRecord(
      writes.find((call) => putKeys(call).includes(`session:${id}`))!,
      recordKey,
    ),
  ).toEqual({ home: "owner", kind: "web", createdAt: expect.any(Number) });

  // Creating the chief reads no directory record, and its appointment (`chief:session`) writes only
  // that key: the record is written once and never read. (Checked before the storage assertions
  // below, whose own reads the spy would count too.)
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

  // `owner`'s spawn records: a home, and a parent `owner` addresses by its decimal conversation id
  // (the form this parent has, so the record leaves it out rather than write an id nothing outside
  // `owner` can resolve).
  await recordSpawn(id, "2");

  const spies = await countStorage();

  expect(await push(id, 1)).toEqual({ stored: true, woke: true });

  // The push never reads the record: it is written, and only written (checked before the storage
  // assertions below, whose own reads the spy counts too).
  expect(
    spies.get.mock.calls.map(getKeys).filter((keys) => keys.includes(sessionDirKey(id))),
  ).toEqual([]);

  const factsPut = spies.put.mock.calls
    .map(putKeys)
    .filter((keys) => keys.includes(`remote-facts:${id}`));

  // One put stores the facts and the record together: the record appears when the object has spoken,
  // and costs the push no storage operation.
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

  // A spawn from a session object records that object's public id: the one form of parent id the
  // directory carries.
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

  // A web-app session's worker, then that worker's own child: the parent is itself a session object,
  // and it spawns the child through `Agent.spawnChild` on its own object, as `spawn_task` does.
  const grandparent = await createSession();
  const parent = asPublicId((await spawnChild(grandparent, "Be the parent")).id);

  await expect.poll(async () => recordOf(parent), { timeout: 20_000 }).toBeDefined();

  const spawned = await spawnFrom(sessionObjectNameOf(parent), parent, "Be the child");
  const id = asPublicId(spawned.id);

  await expect.poll(async () => recordOf(id), { timeout: 20_000 }).toBeDefined();

  // `owner` recorded the parent's public id for this spawn, so the child's first push names it: the
  // one form of parent id the directory carries, and the only way a record has one.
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

  // A marker where the record is: a later push that rewrote it could land in the same millisecond
  // and look equal, so the marker is what proves it wrote nothing.
  const marker = { home: "owner", kind: "web", createdAt: 0 };

  await runInDurableObject(owner(), (_, state) => state.storage.put(sessionDirKey(id), marker));

  await push(id, 2);
  // The same seq again: `owner` stores nothing for it, so the record cannot move either.
  await push(id, 2);

  expect(await recordOf(id)).toEqual(marker);

  // A restart reloads the facts from storage: the push is still not the session's first, so the
  // record is left alone.
  await abortAllDurableObjects();
  await push(id, 3);

  expect(await recordOf(id)).toEqual(marker);
});

it("writes neither the facts nor the record when the first put fails, and the resend writes both", async () => {
  const id = mintObjectSessionId();

  await recordSpawn(id, "2");

  const spies = await countStorage();

  // The first push's one put fails: `owner` keeps neither half of it.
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

  // The session object resends the same push: one put writes the facts and the record together, so
  // the record cannot be lost while the facts are kept.
  const before = spies.put.mock.calls.length;

  expect((await push(id, 1)).stored).toBe(true);

  const writes = spies.put.mock.calls.slice(before).map(putKeys);

  expect(writes[0]).toEqual([`remote-facts:${id}`, sessionDirKey(id)]);
  expect(await stored("owner", `remote-facts:${id}`)).toBeDefined();
  expect(await recordOf(id)).toMatchObject({ kind: "worker", createdAt: expect.any(Number) });
});

it("writes nothing for a push the home guard refuses", async () => {
  const id = mintObjectSessionId();

  // No `home:` was recorded for this id (it was never spawned here), so the push is refused before
  // anything is stored, and no record is written.
  expect((await push(id, 1)).stored).toBe(false);
  expect(await stored("owner", sessionDirKey(id))).toBeUndefined();
});

it("adds no storage operation to a session object's first push", async () => {
  const id = mintObjectSessionId();

  await recordSpawn(id, "2");

  const spies = await countStorage();

  // The push states its kind, as a session object's own loop does: one field more in the value the
  // push already writes, and no storage operation more for it (the one budget test for a push).
  await push(id, 1, "worker");

  // Measured on main (b853204) with the same warm-up: a first push makes 5 gets, 2 puts and 1 list
  // (the prefix read, the facts put and the list version it bumps). The record adds none — it is one
  // more key in the put that stores the facts.
  expect({
    get: spies.get.mock.calls.length,
    put: spies.put.mock.calls.length,
    list: spies.list.mock.calls.length,
  }).toEqual({ get: 5, put: 2, list: 1 });

  spies.get.mockClear();
  spies.put.mockClear();
  spies.list.mockClear();

  await push(id, 2, "worker");

  // A later push is main's too: one read, the facts put and the version bump, and nothing written
  // for the record.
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

  // The put that records the spawn succeeds; the object then refuses the adoption, so no object ever
  // speaks for this session.
  const adopted = vi
    .spyOn(Agent.prototype, "adopt")
    .mockRejectedValueOnce(new Error("the object refused the adoption"));

  await expect(spawnChild(parent, "Do it once", requestId)).rejects.toThrow();

  adopted.mockRestore();

  // The claim and the home exist, but no record: a record never precedes the session it describes.
  expect([...(await directory())].filter(([key]) => key !== parentRecord)).toEqual([]);

  // The retry adopts, the object speaks, and the record appears with what the object's first push
  // knows: its home, no parent (a web-app parent is a decimal id), and the instant it first reported.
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

  // A retry finds the claim and writes no record of its own. Put a marker where the record is, and
  // find it intact afterwards.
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

  // The setting is off: the child is a conversation in `owner` with a decimal id, so it gets no
  // record — this change mints no public id for it.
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

  // Everything a session's own object answers for it, observed through the production paths: the
  // home `owner` recorded, the Worker's routing gate, the object that gate picks, its status, a
  // facts push and a delivery. Routing is re-derived for every observation (no cached answer), so
  // a record that was read would be the one read.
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

  // A record saying the opposite of the truth: `owner` hosts it and it is a plain web-app session.
  // Nothing that ran above may notice.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(sessionDirKey(id), { home: "owner", kind: "web", createdAt: 0 }),
  );

  expect(await observe(1_000_002)).toEqual(before);

  await idle();

  await runInDurableObject(owner(), (_, state) => state.storage.delete(sessionDirKey(id)));

  expect(await observe(1_000_003)).toEqual(before);
}, 60_000);
