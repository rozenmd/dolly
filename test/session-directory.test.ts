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
 * The session directory: one `session-dir:<public id>` record per session with a public id, riding
 * the storage put that already makes the session exist, and read by nothing at all.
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

it("writes a spawned worker's record in the put that records its home", async () => {
  mockFetch(async () => answer("Answered from my own object"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const spies = await countStorage();
  const spawned = await spawnChild(parent, "Do the thing");
  const id = asPublicId(spawned.id);
  const home = sessionObjectNameOf(spawned.id);
  const record = await recordOf(id);

  // This parent is a session `owner` hosts, which `owner` addresses by its decimal conversation id:
  // that id is private to `owner`, so the directory leaves the parent out rather than write an id
  // nothing outside `owner` can resolve (`child-parent:` keeps it).
  expect(record).toEqual({ home, kind: "worker", createdAt: expect.any(Number) });
  expect(Object.keys(record ?? {}).sort()).toEqual(["createdAt", "home", "kind"]);

  // The record's home is the object `home:` names for the session, so the two cannot disagree.
  expect(await owner().homeOf(spawned.id)).toBe(home);

  // One put writes the spawn's claim, the home, the parent, the branches and the record: the
  // record costs the spawn no storage operation.
  const naming = spies.put.mock.calls
    .map(putKeys)
    .filter((keys) => keys.includes(homeKey(spawned.id)));

  expect(naming).toHaveLength(1);
  expect(naming[0]).toContain(sessionDirKey(id));
  expect(naming[0]).toContain(remoteParentKey(spawned.id));
}, 30_000);

it("names the parent when the spawn recorded a public id for it", async () => {
  mockFetch(async () => answer("Answered for a parent with a public id"));

  await owner().setSessionObjects(true);

  // A spawn from a session object records that object's public id as the parent: the one form of
  // parent id the directory can carry.
  const parent = mintObjectSessionId();

  const created = await remote((sessions) =>
    sessions.create({
      spawnKey: crypto.randomUUID(),
      parentPublicId: parent,
      model: MODEL,
      prompt: "Do the thing",
      requestId: crypto.randomUUID(),
      workspace: { checkout: { kind: "none" }, keepsAskOwner: false, start: {}, title: "A child" },
      mode: "code",
      depth: 0,
    }),
  );

  if ("error" in created) throw new Error(`spawn refused: ${created.error}`);

  const id = asPublicId(created.publicId);
  const record = await recordOf(id);

  expect(record).toEqual({
    home: sessionObjectNameOf(created.publicId),
    kind: "worker",
    parent,
    createdAt: expect.any(Number),
  });
  expect(Object.keys(record ?? {}).sort()).toEqual(["createdAt", "home", "kind", "parent"]);
}, 30_000);

it("keeps a worker's record when adoption fails, and the retry converges on it", async () => {
  mockFetch(async () => answer("Adopted on the retry"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const requestId = crypto.randomUUID();
  const parentRecord = sessionDirKey(asPublicId(parent));

  // The put that records the session succeeds; the object then refuses the adoption, so the spawn
  // fails with no conversation there yet. The record is a reservation in exactly the sense `home:`
  // and `child-parent:` are: `owner`'s record that it created the session for that object and that
  // parent, not proof that the object has hosted a conversation.
  const adopted = vi
    .spyOn(Agent.prototype, "adopt")
    .mockRejectedValueOnce(new Error("the object refused the adoption"));

  await expect(spawnChild(parent, "Do it once", requestId)).rejects.toThrow();

  adopted.mockRestore();

  const children = [...(await directory())].filter(([key]) => key !== parentRecord);

  expect(children).toHaveLength(1);

  const [childKey, record] = children[0]!;
  const id = asPublicId(childKey.slice(SESSION_DIR_PREFIX.length));

  expect(record).toEqual({
    home: sessionObjectNameOf(id),
    kind: "worker",
    createdAt: expect.any(Number),
  });

  // The retry finds the claim, adopts, and writes no second record: the reservation becomes the
  // session it named, with the instant the first create wrote.
  const retried = await spawnChild(parent, "Do it once", requestId);

  expect(retried.id).toBe(id);
  expect(await recordOf(id)).toEqual(record);
  expect([...(await directory())].filter(([key]) => key === childKey)).toHaveLength(1);
}, 30_000);

it("writes no second record for a retried spawn, and keeps the instant the first wrote", async () => {
  mockFetch(async () => answer("Done once"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const requestId = crypto.randomUUID();
  const first = await spawnChild(parent, "Do it once", requestId);
  const id = asPublicId(first.id);

  expect(await recordOf(id)).toMatchObject({
    home: sessionObjectNameOf(first.id),
    kind: "worker",
    createdAt: expect.any(Number),
  });

  // A retry finds the claim and writes none. Put a marker where the record is, and find it intact
  // afterwards: a retry that rewrote the record could land in the same millisecond and look equal.
  const marker = { home: "owner", kind: "web", createdAt: 0 };

  await runInDurableObject(owner(), (_, state) => state.storage.put(sessionDirKey(id), marker));

  const retried = await spawnChild(parent, "Do it once", requestId);

  expect(retried.id).toBe(first.id);
  expect(await recordOf(id)).toEqual(marker);
}, 30_000);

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
