import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mockFetch } from "./titles";
import { sessionObjectNameOf } from "./session-id";
import { SESSION_DIR_PREFIX, sessionDirKey, type SessionDirRecord } from "../src/session-directory";
import { sessionOriginKey, sessionOriginRecord } from "../src/session-origin";
import { mintObjectSessionId, type PublicSessionId } from "../src/session-id";
import { homeKey } from "../src/session-home";
import { remoteFactsKey, remoteParentKey, type SessionFacts } from "../src/session-facts";

/**
 * A session that has no parent: `owner` created it itself, in an object of its own, and recorded
 * that in `session-origin:<public id>` (session-origin.ts). Nothing creates one yet — this change is
 * the half that lets `owner` accept one — so the tests write the record directly, exactly as the
 * creation path will: in the same storage put as the session's `home:`.
 *
 * What these tests prove, through the production paths: a first facts push is accepted on that
 * record alone and costs the push no storage operation more than a spawned child's; its directory
 * record says `web` in the object, with no parent, built from `owner`'s own record rather than from
 * the push; a push with a home and neither record is still refused; the publication step accepts it;
 * and the origin walk, the MCP scope and the `dolly` tool's session reads answer it as they answer a
 * web-started session in `owner` today.
 *
 * Real Durable Objects and real storage throughout: the model is the fake provider, and no test here
 * runs a shell command or a git operation.
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** An OpenAI catalogue model, so the fake provider's Responses request is used. */
const MODEL = "gpt-6-luna";

/** A Codex Responses SSE stream answering `text`, as the fake provider answers. */
function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_origin",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_origin", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_origin",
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

/** One value in one object's key-value storage. */
function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

/** One session's directory record as stored, or undefined when nothing wrote one. */
function recordOf(publicId: PublicSessionId) {
  return stored<SessionDirRecord>("owner", sessionDirKey(publicId));
}

/**
 * The message a throwing call answered with, or undefined when it answered: an RPC the object
 * refuses rejects over the boundary, so it is read rather than expected on a bare promise.
 */
async function refusal(call: Promise<unknown>) {
  try {
    await call;

    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** A session `owner` started, through the same call the web app's composer makes. */
async function createSession() {
  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error(`owner could not create a session: ${created.error}`);

  return created.id;
}

/** A child spawned through `owner`'s own spawn boundary (Agent.spawnChild). */
async function spawnChild(parent: string, content: string) {
  const spawned = await owner().spawnChild(parent, { content, requestId: crypto.randomUUID() });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned;
}

/**
 * What the creation path writes for a session `owner` created itself, in one put as it will: the
 * home the routing gate and every `owner` check read, the origin record, and the gate's own flag.
 * Answers the record it wrote, so a test can compare what `owner` builds from it.
 */
async function recordOrigin(publicId: PublicSessionId, orchestrator?: boolean) {
  const record = sessionOriginRecord({
    kind: "web",
    at: Date.now(),
    ...(orchestrator !== undefined && { orchestrator }),
  });

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(publicId)]: sessionObjectNameOf(publicId),
      [sessionOriginKey(publicId)]: record,
      "homes:any": true,
    }),
  );

  return record;
}

/**
 * The origin record `owner` writes when an automation's run gets an object of its own:
 * `{ kind: "automation", automationId, at }`, in the same put as the home. The creation path lives
 * in agent.ts's `startAutomationRun` (test/automation-run-object.test.ts drives it); these tests
 * write the record by hand, so each reader of it is decided in one place.
 */
async function recordAutomationOrigin(
  publicId: PublicSessionId,
  automationId = crypto.randomUUID(),
) {
  const record = sessionOriginRecord({ kind: "automation", automationId, at: Date.now() });

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(publicId)]: sessionObjectNameOf(publicId),
      [sessionOriginKey(publicId)]: record,
      "homes:any": true,
    }),
  );

  return record;
}

/**
 * The origin record a GitHub delivery's session gets: `{ kind: "github", review, at }`, written with
 * the home in the same put, exactly as the web creation writes its own. A review's session
 * (`review: true`) and a comment thread's (`review: false`) differ in that flag alone.
 */
async function recordGitHubOrigin(publicId: PublicSessionId, review: boolean) {
  const record = sessionOriginRecord({ kind: "github", review, at: Date.now() });

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(publicId)]: sessionObjectNameOf(publicId),
      [sessionOriginKey(publicId)]: record,
      "homes:any": true,
    }),
  );

  return record;
}

/**
 * A session `owner` started from the web app in an object of its own, through the real creator: the
 * one kind of session that may message any session `owner` created itself, so it is the sender a
 * target's own record is decided on (an `owner`-hosted sender is refused before that check).
 */
async function webSessionInObject() {
  await owner().setSessionObjects(false, undefined, { web: true });

  const created = await owner().createWebSession({ model: MODEL });

  if ("error" in created) throw new Error(`the web creation was refused: ${created.error}`);

  return created.publicId;
}

/**
 * One `createChildForSessionObject` call, as a session object's `Coordination` sends it: the strings
 * and the depth are what `owner`'s directory decision reads, and the workspace is the document the
 * caller built (never used by a create that is refused).
 */
function childCreate(parentPublicId: string, depth: number) {
  return {
    spawnKey: crypto.randomUUID(),
    parentPublicId,
    model: MODEL,
    prompt: "Do the child's thing",
    requestId: crypto.randomUUID(),
    workspace: {
      checkout: { kind: "none" as const },
      keepsAskOwner: false,
      start: {},
      title: "Child",
    },
    mode: "default",
    depth,
  };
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
      updatedAt: Date.now() + seq,
    },
    running: false,
    at: Date.now(),
    ...(kind !== undefined && { kind }),
  });
}

/** The runtime's key-value calls on `owner`'s storage, from here until the spies are restored. */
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
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("accepts a parentless session's first push on owner's own origin record", async () => {
  const id = mintObjectSessionId();

  // What the creation path writes, and nothing else: no `child-parent:` — this session was not
  // spawned — and the origin record that says `owner` created it itself.
  const origin = await recordOrigin(id, true);

  const spies = await countStorage();

  // The push states a kind a spawned session would: it cannot decide what `owner` records about a
  // session it created itself.
  expect(await push(id, 1, "worker")).toEqual({ stored: true, woke: true });

  // What the push's own storage operations were, read before this test's assertions read anything
  // (their reads are counted by the same spy).
  const gets = spies.get.mock.calls.map(getKeys);
  const writes = spies.put.mock.calls.map(putKeys);

  const counted = {
    get: spies.get.mock.calls.length,
    put: spies.put.mock.calls.length,
    list: spies.list.mock.calls.length,
  };

  // The record is `owner`'s own answer: a web session, an orchestrator because its origin record
  // says so, living in the object named after its id, and with no parent at all.
  const record = await recordOf(id);

  expect(record).toEqual({
    home: sessionObjectNameOf(id),
    kind: "web",
    orchestrator: true,
    // When `owner` created the session, from its own record: the push reporting later does not move
    // it, as it would for a worker's record.
    createdAt: origin.at,
  });
  expect(Object.keys(record ?? {}).sort()).toEqual(["createdAt", "home", "kind", "orchestrator"]);

  // The record rode the put that stored the facts: it is never written on its own, and the push
  // reads it never.
  expect(writes.filter((keys) => keys.includes(sessionDirKey(id)))).toEqual([
    [`remote-facts:${id}`, sessionDirKey(id)],
  ]);
  expect(gets.filter((keys) => keys.includes(sessionDirKey(id)))).toEqual([]);

  // The origin record is one more key in the batched get the home guard already makes: the same
  // storage operations a spawned child's first push makes (test/session-directory.test.ts pins
  // those at 5 gets / 2 puts / 1 list), one key inside a read that already happened.
  expect(gets.filter((keys) => keys.includes(homeKey(id)))).toEqual([
    [expect.any(String), homeKey(id), sessionOriginKey(id), expect.any(String)],
  ]);
  expect(counted).toEqual({ get: 4, put: 2, list: 1 });
});

it("gives a parentless session a row with no parent, and writes its record once", async () => {
  const id = mintObjectSessionId();

  await recordOrigin(id);
  await push(id, 1);

  expect(await recordOf(id)).toEqual({
    home: sessionObjectNameOf(id),
    kind: "web",
    createdAt: expect.any(Number),
  });

  // The row the sidebar merges: the pushed facts, with no parent edge of any kind — `owner` recorded
  // none, so the row is a root and nests under nothing.
  const listed = (await owner().sessions()).find((row) => row.id === id);

  expect(listed).toMatchObject({ id, title: "push 1" });
  expect(listed?.parentId).toBeUndefined();
  expect(await owner().remoteSessionRow(id)).toMatchObject({ id, title: "push 1" });

  // A marker where the record is: a later push that rewrote it could land in the same millisecond
  // and look equal, so the marker is what proves it wrote nothing. The second push states another
  // kind again, and a record is not built from a push.
  const marker = { home: sessionObjectNameOf(id), kind: "worker", createdAt: 0 };

  await runInDurableObject(owner(), (_, state) => state.storage.put(sessionDirKey(id), marker));

  expect(await push(id, 2, "web")).toEqual({ stored: true, woke: true });
  expect(await push(id, 2)).toEqual({ stored: false, woke: true });
  expect(await recordOf(id)).toEqual(marker);
});

it("still refuses a push for an id with a home but neither a parent nor an origin record", async () => {
  const id = mintObjectSessionId();

  // The home alone: no spawn recorded a parent, and `owner` did not create this session itself, so
  // nothing says it exists. This is the refusal `owner` has always made, unchanged.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({ [homeKey(id)]: sessionObjectNameOf(id), "homes:any": true }),
  );

  expect(await push(id, 1)).toEqual({ stored: false });
  expect(await stored<SessionFacts>("owner", remoteFactsKey(id))).toBeUndefined();
  expect(await stored("owner", sessionDirKey(id))).toBeUndefined();

  // And a home naming another object is refused too, whatever else is recorded for the id: the home
  // is what proves the caller hosts this session.
  const other = mintObjectSessionId();

  await recordOrigin(other);
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(homeKey(other), sessionObjectNameOf(mintObjectSessionId())),
  );

  expect(await push(other, 1)).toEqual({ stored: false });
  expect(await stored("owner", sessionDirKey(other))).toBeUndefined();
});

it("publishes a parentless session on its origin record, and still refuses one with neither", async () => {
  const id = mintObjectSessionId();
  const home = sessionObjectNameOf(id);

  await recordOrigin(id);

  // The object hosts the session, as the creation path will have made it, but `owner` never
  // confirmed the publication (the spawn's step is what fails in this shape): the session is
  // unpublished until it is.
  const adopted = await env.AGENT.getByName(home).adopt({
    publicId: id,
    spawnKey: crypto.randomUUID(),
    model: MODEL,
  });

  if ("error" in adopted) throw new Error(`the object refused the adoption: ${adopted.error}`);

  expect(await stored<{ begun?: boolean }>(home, "session-home:adopted")).not.toHaveProperty(
    "begun",
  );

  // No parent's registry holds it, and none ever will: the origin record is the evidence, and it is
  // `owner`'s own, so the publication goes ahead.
  await expect(owner().publishRemote(id)).resolves.toBeUndefined();

  expect(await stored<{ begun?: boolean }>(home, "session-home:adopted")).toMatchObject({
    begun: true,
  });

  // An id with a home and neither record is refused exactly as before: a row nobody could cancel
  // or archive is not published.
  const orphan = mintObjectSessionId();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({ [homeKey(orphan)]: sessionObjectNameOf(orphan), "homes:any": true }),
  );

  expect(await refusal(owner().publishRemote(orphan))).toContain(
    `The parent's registry does not hold ${orphan}, so it cannot be published`,
  );
});

it("answers a parentless session where it came from, as a web-started session in owner", async () => {
  mockFetch(async () => answer("Done"));

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("mcp:servers", {
      linear: { type: "http", id: "linear-1", url: "https://mcp.linear.example/mcp" },
    }),
  );

  const id = mintObjectSessionId();

  await recordOrigin(id);

  // The walk `selfQueryFor` and the MCP scope both make: no `child-parent:` to follow, so the answer
  // is `owner`'s own origin record — the web origin a web-started conversation here reads, with no
  // parent conversation because there is none.
  expect(await runInDurableObject(owner(), (agent) => agent["hostedFrom"](id))).toEqual({
    origin: { kind: "web" },
  });

  // What a non-web origin and an unknown id answer: the refusals beneath, unchanged.
  expect(await runInDurableObject(owner(), (agent) => agent["hostedFrom"]("zzzzzzzzzzzz"))).toBe(
    undefined,
  );

  // The MCP scope: every server the owner has, because a web-started session with no automation run
  // gets `{}` — the answer below is compared against a real worker of a web-started parent.
  const borrowed = await owner().ownerMcp(id);

  expect(borrowed.scope).toEqual({});
  expect(Object.keys(borrowed.servers)).toEqual(["linear"]);

  // The `dolly` tool's session reads are allowed, as they are for a web-started session here.
  expect(
    await owner().selfQueryFor({ caller: id, request: { action: "list_sessions" } }),
  ).toMatchObject({ ok: true });

  // The same two answers, measured on a session `owner` really did create: a worker whose parent is
  // a web-started session in `owner` — the shape that gets all of the owner's servers and may read
  // other sessions today.
  await owner().setSessionObjects(true);

  const parent = await createSession();
  const worker = await spawnChild(parent, "Do the worker's thing");

  await expect
    .poll(async () => (await owner().remoteFact(worker.id)) !== undefined, { timeout: 20_000 })
    .toBe(true);

  expect((await owner().ownerMcp(worker.id)).scope).toEqual(borrowed.scope);
  expect(
    await owner().selfQueryFor({ caller: worker.id, request: { action: "list_sessions" } }),
  ).toMatchObject({ ok: true });

  // A session `owner` hosts is not reachable by the same walk (it has no home and no origin record),
  // and an id with neither record is refused: the new route is the record, not a default.
  const unknown = mintObjectSessionId();

  expect(await runInDurableObject(owner(), (agent) => agent["hostedFrom"](unknown))).toBe(
    undefined,
  );
  expect((await owner().ownerMcp(unknown)).scope).toBe(false);
}, 60_000);

it("stores a push's kind only when owner's own records agree with it", async () => {
  // A session a parent spawned is a worker, whatever its push says: a stated `web` is dropped from
  // the value stored, exactly as a kind this build did not know always was, and the record says
  // worker.
  const worker = mintObjectSessionId();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(worker)]: sessionObjectNameOf(worker),
      [remoteParentKey(worker)]: "2",
      "homes:any": true,
    }),
  );

  expect(await push(worker, 1, "web")).toEqual({ stored: true, woke: true });
  expect(await stored<SessionFacts>("owner", remoteFactsKey(worker))).not.toHaveProperty("kind");
  expect(await recordOf(worker)).toMatchObject({ kind: "worker" });

  // A session `owner` created itself is the kind its origin record names, so a stated `worker` is
  // dropped the same way, and the record still says web.
  const parentless = mintObjectSessionId();

  await recordOrigin(parentless);

  expect(await push(parentless, 1, "worker")).toEqual({ stored: true, woke: true });
  expect(await stored<SessionFacts>("owner", remoteFactsKey(parentless))).not.toHaveProperty(
    "kind",
  );
  expect(await recordOf(parentless)).toMatchObject({ kind: "web" });

  // The kind the push states is kept when it is the one `owner` recorded: an object that says what
  // it is keeps saying it in the stored facts.
  const agreeing = mintObjectSessionId();

  await recordOrigin(agreeing);

  expect(await push(agreeing, 1, "web")).toEqual({ stored: true, woke: true });
  expect(await stored<SessionFacts>("owner", remoteFactsKey(agreeing))).toMatchObject({
    kind: "web",
  });

  // `automation` is a kind this build knows, and no session it hosts is one: a worker's push and a
  // web session's push that state it are dropped by the same agreement, so the vocabulary reaching
  // this build's `SESSION_OBJECT_KINDS` cannot make a push rename a session `owner` did not create
  // as an automation run.
  const stating = mintObjectSessionId();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(stating)]: sessionObjectNameOf(stating),
      [remoteParentKey(stating)]: "2",
      "homes:any": true,
    }),
  );

  expect(await push(stating, 1, "automation")).toEqual({ stored: true, woke: true });
  expect(await stored<SessionFacts>("owner", remoteFactsKey(stating))).not.toHaveProperty("kind");
  expect(await recordOf(stating)).toMatchObject({ kind: "worker" });

  const webStating = mintObjectSessionId();

  await recordOrigin(webStating);

  expect(await push(webStating, 1, "automation")).toEqual({ stored: true, woke: true });
  expect(await stored<SessionFacts>("owner", remoteFactsKey(webStating))).not.toHaveProperty(
    "kind",
  );
  expect(await recordOf(webStating)).toMatchObject({ kind: "web" });
});

it("walks a worker's ancestry through a parentless parent to the web origin", async () => {
  const parentless = mintObjectSessionId();
  const worker = mintObjectSessionId();

  await recordOrigin(parentless);

  // A spawn from that session records the worker's home and its parent: the edge the walk follows,
  // and the only edge there is — the parent has no conversation in `owner` and no parent of its own,
  // so the walk has to end at the parent's own origin record.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(worker)]: sessionObjectNameOf(worker),
      [remoteParentKey(worker)]: parentless,
      "homes:any": true,
    }),
  );

  expect(await runInDurableObject(owner(), (agent) => agent["hostedFrom"](worker))).toEqual({
    origin: { kind: "web" },
    // The session the walk ended at: a run's workers are scoped from *its* admitted copy, so the
    // walk names the id it found as well as the origin.
    root: parentless,
  });

  // Which is what the two callers ask for: every server, and other sessions' history readable —
  // the answers its parent gets.
  expect((await owner().ownerMcp(worker)).scope).toEqual({});
  expect(
    await owner().selfQueryFor({ caller: worker, request: { action: "list_sessions" } }),
  ).toMatchObject({ ok: true });

  // An edge that ends at an id with no origin record and no conversation still refuses: the record
  // is the only thing that ends a walk, never the absence of a parent edge.
  const broken = mintObjectSessionId();
  const nowhere = mintObjectSessionId();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(broken)]: sessionObjectNameOf(broken),
      [remoteParentKey(broken)]: nowhere,
      "homes:any": true,
    }),
  );

  expect(await runInDurableObject(owner(), (agent) => agent["hostedFrom"](broken))).toBe(undefined);
  expect((await owner().ownerMcp(broken)).scope).toBe(false);
});

it("keeps the directory record out of the creation put: only the first push writes it", async () => {
  const id = mintObjectSessionId();

  // The creation path's put records the home and the origin, and no directory record: a record must
  // never precede the session it describes, and this is the rule the creation PR inherits. Nothing
  // has reported, so there is none — and the home, which is what `owner` recorded, is there.
  await recordOrigin(id);

  const records = await runInDurableObject(owner(), (_, state) =>
    state.storage.list({ prefix: SESSION_DIR_PREFIX }),
  );

  expect([...records.keys()]).toEqual([]);
  expect(await recordOf(id)).toBeUndefined();
  expect(await stored("owner", homeKey(id))).toBe(sessionObjectNameOf(id));

  // The session speaks, and the record appears with it: the one write, and only after the session
  // exists.
  await push(id, 1);

  expect(await recordOf(id)).toEqual({
    home: sessionObjectNameOf(id),
    kind: "web",
    createdAt: expect.any(Number),
  });
});

it("gives a web session owner created in its own object every server, with no record written by hand", async () => {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("mcp:servers", {
      linear: { type: "http", id: "linear-1", url: "https://mcp.linear.example/mcp" },
      posthog: { type: "http", id: "posthog-1", url: "https://mcp.posthog.example/mcp" },
    }),
  );

  // The switch the web creation is gated by, written the way the settings route writes it.
  await owner().setSessionObjects(true, undefined, { web: true });

  // The real creation path — the one `POST /api/sessions` reaches through `startSession` — with
  // nothing here writing a `home:`, an origin record or a parent edge by hand.
  const created = await owner().createWebSession({
    model: MODEL,
    workspace: { repository: "octo/app" },
  });

  if ("error" in created) throw new Error(`owner refused the web creation: ${created.error}`);

  const id = created.publicId;

  // What the creation really recorded: a home naming the session's own object, its web origin, no
  // parent edge, and no conversation of its own here at all.
  expect(await stored("owner", homeKey(id))).toBe(sessionObjectNameOf(id));
  expect(await stored("owner", sessionOriginKey(id))).toMatchObject({ kind: "web" });
  expect(await stored("owner", remoteParentKey(id))).toBeUndefined();
  expect(await stored("owner", `session:${id}`)).toBeUndefined();

  // The scope `owner` answers for it: every server Settings holds, and the copies themselves rather
  // than names with nothing behind them. An id `owner` cannot place answers `false` (the tests
  // above), so this is the unrestricted answer, from records the creation wrote.
  const borrowed = await owner().ownerMcp(id);

  expect(borrowed.scope).toEqual({});
  expect(borrowed.servers).toEqual({
    linear: { type: "http", id: "linear-1", url: "https://mcp.linear.example/mcp" },
    posthog: { type: "http", id: "posthog-1", url: "https://mcp.posthog.example/mcp" },
  });

  // And the origin walk behind it, read as `selfQueryFor` (the `dolly` tool) reads it: a web origin
  // with no parent conversation, because the session has none here — not a default and not a guess.
  expect(await runInDurableObject(owner(), (agent) => agent["hostedFrom"](id))).toEqual({
    origin: { kind: "web" },
  });
  expect(
    await owner().selfQueryFor({ caller: id, request: { action: "list_sessions" } }),
  ).toMatchObject({ ok: true });
}, 60_000);

/**
 * The `automation` origin record (session-origin.ts): what a run of an automation looks like in an
 * object of its own.
 *
 * Every permission reader accepts it where it accepts the web origin a run `owner` hosts reads as on
 * main (such a run is an ownerless conversation with no thread, so `sessionOrigin` says `web`):
 * `originMayReadSessions` (the `dolly` tool's session reads), `webRooted` (`statusFrom`/`waitFrom`'s
 * widest leg), `homedTarget` and `deliverFrom`'s target leg (a home a web-rooted session may
 * message), and `deliverFrom`'s sender leg (a sender that may reach every session). `ownerAutomations`
 * is the one that still refuses it, because the `automations` tool is not a run's. The readers that
 * read it for what a run may use or by presence accept it as any record `owner` wrote (`workerScope`,
 * `rowOrigin`, `createChildForSessionObject`, `sessionFacts` and the push-kind agreement). Each is
 * pinned here, one test per reader.
 */
it("answers where a run of an automation came from, at no cost (hostedFrom)", async () => {
  const id = mintObjectSessionId();
  const origin = await recordAutomationOrigin(id);
  const unknown = mintObjectSessionId();

  // What is stored is the record this test wrote, of the kind this build knows.
  expect(await stored("owner", sessionOriginKey(id))).toEqual(origin);
  expect(origin).toMatchObject({ kind: "automation", automationId: expect.any(String) });

  const spies = await countStorage();

  // The walk `selfQueryFor` (the `dolly` tool) and the MCP scope make: no `child-parent:` to follow,
  // so the answer is `owner`'s own origin record — a run of the automation it names. The permission
  // readers downstream accept it as the web origin a run `owner` hosts reads as on main; each has
  // its own test below.
  expect(await runInDurableObject(owner(), (agent) => agent["hostedFrom"](id))).toEqual({
    origin: {
      kind: "automation",
      automationId: origin.kind === "automation" ? origin.automationId : "",
    },
  });

  const counted = {
    get: spies.get.mock.calls.length,
    put: spies.put.mock.calls.length,
    list: spies.list.mock.calls.length,
  };

  // The same walk for an id with no records at all, measured on the same spies.
  expect(
    await runInDurableObject(owner(), (agent) => agent["hostedFrom"](unknown)),
  ).toBeUndefined();

  const unknownCounted = {
    get: spies.get.mock.calls.length - counted.get,
    put: spies.put.mock.calls.length - counted.put,
    list: spies.list.mock.calls.length - counted.list,
  };

  // The parent edge and the origin record: the two keys the walk has always read, the same two an
  // id with no records costs. The record adds no storage operation, no list and no write.
  expect(counted).toEqual({ get: 2, put: 0, list: 0 });
  expect(unknownCounted).toEqual(counted);
});

it("gives a run of an automation no MCP server when its automation is gone (workerScope)", async () => {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("mcp:servers", {
      linear: { type: "http", id: "linear-1", url: "https://mcp.linear.example/mcp" },
    }),
  );

  const id = mintObjectSessionId();

  await recordAutomationOrigin(id);

  // A run's servers are its automation's, read from `owner`'s own `AutomationDoc` (`workerScope` →
  // `automationRunScope`); this record names an automation that was never stored, so the answer is
  // the failing-closed one — and it is the same answer an id `owner` cannot place gets, which is
  // what makes this the reader's only failing leg. A run whose automation lists servers gets exactly
  // those (test/automation-run-object.test.ts drives it).
  const borrowed = await owner().ownerMcp(id);
  const unknown = await owner().ownerMcp(mintObjectSessionId());

  expect(borrowed).toEqual(unknown);
  expect(borrowed.scope).toBe(false);
  expect(borrowed.servers).toEqual({});
});

it("treats an automation origin record as a home a message can reach (homedTarget)", async () => {
  const id = mintObjectSessionId();

  await recordAutomationOrigin(id);

  // The session's own object reports, as it would from the first minute: the push is accepted on the
  // record (the test below pins that), which is what arms the home checks for this instance.
  await push(id, 1);

  // The check `Coordination.send` asks `owner` for: a home naming the session's own object plus an
  // origin record `owner` accepts as a session it created itself. Both kinds are one — a web start
  // and a run of an automation — because a run `owner` hosts is a session any web-rooted session may
  // message on main, so this record is one a message reaches.
  expect(await runInDurableObject(owner(), (agent) => agent["homedTarget"](id))).toBe(id);

  // The contrast this answer is measured against: the web record beside it, answered the same way.
  const web = mintObjectSessionId();

  await recordOrigin(web);

  expect(await runInDurableObject(owner(), (agent) => agent["homedTarget"](web))).toBe(web);
});

it("delivers to an automation origin record as it does to a web one (deliverFrom)", async () => {
  // Both legs at the boundary that decides a target: the sender is a web session in an object of
  // its own, which `deliverFrom` reads as the web app's, so the target's own record is what the
  // answer is decided on. A sender `owner` hosts is refused before the target's record is read at
  // all, and that version of this test passed whatever the target held.
  const sender = await webSessionInObject();
  const webTarget = await webSessionInObject();
  const automation = mintObjectSessionId();

  await recordAutomationOrigin(automation);

  // The object hosts that session, as the creation that writes such a record would have made it. An
  // object that has not adopted is answered "no such session" whatever its record says (`deliver`'s
  // own no-session answer is translated), so without this the assertion below could not tell a
  // refused record from an accepted one.
  const adopted = await env.AGENT.getByName(sessionObjectNameOf(automation)).adopt({
    publicId: automation,
    spawnKey: crypto.randomUUID(),
    model: MODEL,
  });

  if ("error" in adopted) throw new Error(`the object refused the adoption: ${adopted.error}`);

  // Every run a delivery starts is answered by the fake provider, so nothing reaches a network.
  mockFetch(async () => answer("Noted"));

  const message = () => ({ requestId: crypto.randomUUID(), content: "Hello from the session" });

  // The run's record is a target a web-rooted sender may message: it is one `owner` created itself
  // with no parent, exactly like a web start, and a run `owner` hosts is a conversation on main that
  // the same sender reaches. The answer is the target object's own delivery, not a refusal here.
  expect(await owner().deliverFrom(sender, automation, message())).toMatchObject({ ok: true });

  // The web record beside it is answered the same way, so the assertion above is the record's kind
  // and not a broken fixture.
  expect(await owner().deliverFrom(sender, webTarget, message())).toMatchObject({ ok: true });
}, 60_000);

it("accepts an automation origin record by presence where the answer is not a permission (rowOrigin, createChildForSessionObject)", async () => {
  const id = mintObjectSessionId();
  const automationId = crypto.randomUUID();

  await recordAutomationOrigin(id, automationId);

  // `rowOrigin` reads the record to know that this is a session `owner` created itself, whatever its
  // kind: any record makes the row keep the workspace it states (`RowOrigin.ownWorkspace`), exactly
  // as a web record does. That is today's answer for a record of this kind, and the step that writes
  // one decides whether it is still the answer it wants.
  expect(await runInDurableObject(owner(), (agent) => agent["rowOrigin"](id))).toEqual({
    chiefChild: false,
    ownWorkspace: true,
  });

  const web = mintObjectSessionId();

  await recordOrigin(web);

  expect(await runInDurableObject(owner(), (agent) => agent["rowOrigin"](web))).toEqual(
    await runInDurableObject(owner(), (agent) => agent["rowOrigin"](id)),
  );

  // `createChildForSessionObject` reads the same record by presence to place the parent at the top
  // of a tree: a parentless session spawns from depth 0. A create claiming one hop out is refused in
  // the words that name the depth the record settles, so this answer is the record's — a record no
  // build treated as parentless would take the worker branch and expect depth 1 instead.
  const refused = (publicId: string) =>
    `A session in its own object spawns from at least one hop out, and one \`owner\` created itself with no parent spawns from the top. \`${publicId}\` is recorded at 0, so a create cannot claim 1.`;

  expect(await owner().createChildForSessionObject(childCreate(id, 1))).toEqual({
    error: refused(id),
  });
  expect(await owner().createChildForSessionObject(childCreate(web, 1))).toEqual({
    error: refused(web),
  });
});

it("lets an automation origin record read other sessions, as a run owner hosts does (originMayReadSessions)", async () => {
  const id = mintObjectSessionId();

  await recordAutomationOrigin(id);

  // `originMayReadSessions` is what grants the `dolly` tool's session reads, and it is asked with the
  // origin `hostedFrom` reports: a run of an automation, from `owner`'s own record. That is the
  // origin a run `owner` hosts has on main — its conversation is `ownerless` with no thread, so
  // `sessionOrigin` says `web` — and the answer is the same one, read-only or not.
  expect(
    await owner().selfQueryFor({ caller: id, request: { action: "list_sessions" } }),
  ).toMatchObject({ ok: true });

  // A web record reads the same way, so the two kinds are one answer here.
  const web = mintObjectSessionId();

  await recordOrigin(web);

  expect(
    await owner().selfQueryFor({ caller: web, request: { action: "list_sessions" } }),
  ).toMatchObject({ ok: true });
});

it("refuses an automation origin record where the record is decoded on its own (ownerAutomations)", async () => {
  const id = mintObjectSessionId();

  await recordAutomationOrigin(id);

  // The call that decodes the record itself before deciding anything (`StoredSessionOrigin`,
  // unchanged: `kind: "web"` alone): the `automations` tool is not forwarded to a session of this
  // kind, which is the refusal an id `owner` did not create from the web app gets.
  expect(await owner().ownerAutomations(id, { action: "list" })).toMatchObject({
    refused: expect.any(String),
  });
});

it("lets an automation origin record read a status outside its own family, as a run owner hosts does (statusFrom)", async () => {
  // The read a session object relays for `task_status` (`OwnerServices.statusFrom`, main's new leg):
  // `owner` places the target by its `home:` and the two family edges, and decides the widest leg
  // from what started the caller — `webRooted`, which reads the caller's own record through
  // `hostedFrom`. A run of an automation is web-rooted for the same reason a run `owner` hosts is:
  // on main its conversation is `ownerless` with no thread, so `reachesAll` answers true.
  const target = await webSessionInObject();
  const automation = mintObjectSessionId();

  await recordAutomationOrigin(automation);

  // The widest leg is allowed, so the read answers the target's status.
  expect(await owner().statusFrom(automation, target, 5)).toMatchObject({
    status: { state: "idle" },
  });

  // The contrast this answer is measured against: a web record reads the same target the same way.
  const web = mintObjectSessionId();

  await recordOrigin(web);

  expect(await owner().statusFrom(web, target, 5)).toMatchObject({ status: { state: "idle" } });
});

it("knows the automation kind a later creation will write, and still creates nothing with it", async () => {
  const id = mintObjectSessionId();
  const automationId = crypto.randomUUID();

  await recordAutomationOrigin(id, automationId);

  // A push that states the kind its own origin record states is kept, as a web session's is: the
  // vocabulary reaches the stored facts, and the directory record built from `owner`'s own record
  // states it too — the two writes a later creation inherits without a change here.
  expect(await push(id, 1, "automation")).toEqual({ stored: true, woke: true });
  expect(await stored<SessionFacts>("owner", remoteFactsKey(id))).toMatchObject({
    kind: "automation",
  });
  expect(await recordOf(id)).toEqual({
    home: sessionObjectNameOf(id),
    kind: "automation",
    createdAt: expect.any(Number),
  });

  // A push that states another kind is dropped, as it is for the web record: a push is
  // unauthenticated and cannot choose what the session is.
  const other = mintObjectSessionId();

  await recordAutomationOrigin(other);

  expect(await push(other, 1, "worker")).toEqual({ stored: true, woke: true });
  expect(await stored<SessionFacts>("owner", remoteFactsKey(other))).not.toHaveProperty("kind");
  expect(await recordOf(other)).toMatchObject({ kind: "automation" });
});

/**
 * A session a GitHub delivery started in an object of its own (`session-origin.ts`'s `github` kind):
 * the record the admission path writes for a thread's first delivery, and the permissions it stands
 * for. Every answer here is the one a GitHub-started session `owner` hosts gets today — a review may
 * read other sessions, a comment thread may not, neither has MCP, neither is web-rooted for the
 * widest reach, and the automations tool refuses both — so the new host changes nothing a session may
 * do.
 */
it("accepts a github session's first push on its origin record and records the github kind", async () => {
  const review = mintObjectSessionId();
  const thread = mintObjectSessionId();

  const recorded = await recordGitHubOrigin(review, true);

  expect(recorded).toEqual({ kind: "github", review: true, at: expect.any(Number) });

  // The push states what the record says, and that is kept; the record's kind and instant are the
  // ones `owner` wrote, never the push's.
  expect(await push(review, 1, "github")).toEqual({ stored: true, woke: true });
  expect(await stored<SessionFacts>("owner", remoteFactsKey(review))).toMatchObject({
    kind: "github",
  });
  expect(await recordOf(review)).toEqual({
    home: sessionObjectNameOf(review),
    kind: "github",
    createdAt: recorded.at,
  });
  // The row has no parent at all: `owner` recorded none, and the record is what accepts the push.
  expect((await owner().sessions()).find((row) => row.id === review)?.parentId).toBeUndefined();

  // A comment thread's record is the same shape with the flag off, and it is accepted the same way.
  await recordGitHubOrigin(thread, false);
  expect(await push(thread, 1, "github")).toEqual({ stored: true, woke: true });
  expect(await recordOf(thread)).toMatchObject({ kind: "github" });
});

it("answers a github session where it came from, with the flag its thread has (hostedFrom)", async () => {
  const review = mintObjectSessionId();
  const thread = mintObjectSessionId();

  await recordGitHubOrigin(review, true);
  await recordGitHubOrigin(thread, false);

  // The walk `selfQueryFor` and the MCP scope make: no `child-parent:` to follow, so the answer is
  // the record `owner` wrote — the github origin a thread's session here reads with that flag.
  expect(await runInDurableObject(owner(), (agent) => agent["hostedFrom"](review))).toEqual({
    origin: { kind: "github", review: true },
  });
  expect(await runInDurableObject(owner(), (agent) => agent["hostedFrom"](thread))).toEqual({
    origin: { kind: "github", review: false },
  });

  // MCP: none, exactly as a GitHub-started parent gets today (only a web-started session's run
  // decides a scope), even with servers configured.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("mcp:servers", {
      linear: { type: "http", id: "linear-1", url: "https://mcp.linear.example/mcp" },
    }),
  );

  const borrowed = await owner().ownerMcp(review);

  expect(borrowed.scope).toBe(false);
  expect(borrowed.servers).toEqual({});

  // The `dolly` tool's session reads: a review may read other sessions' history — it is read-only
  // and nobody else writes in its thread — and a comment thread may not. Both are `main`'s answer
  // for the session `owner` hosts with the same thread.
  expect(
    await owner().selfQueryFor({ caller: review, request: { action: "list_sessions" } }),
  ).toMatchObject({ ok: true });
  expect(
    await owner().selfQueryFor({ caller: thread, request: { action: "list_sessions" } }),
  ).toMatchObject({ ok: false });
});

it("lets a web-rooted session message a github session in its own object (homedTarget, deliverFrom)", async () => {
  const sender = await webSessionInObject();
  const review = mintObjectSessionId();

  await recordGitHubOrigin(review, true);

  // The object hosts it, as the admission path will have made it; the push arms the home checks.
  const adopted = await env.AGENT.getByName(sessionObjectNameOf(review)).adopt({
    publicId: review,
    spawnKey: crypto.randomUUID(),
    model: MODEL,
    kind: "github",
  });

  if ("error" in adopted) throw new Error(`the object refused the adoption: ${adopted.error}`);

  await push(review, 1, "github");

  // `owner`'s own answer to `Coordination.send`'s last rung: a session it created itself with no
  // parent is a target, whatever parentless kind it is — the session `owner` hosts with this thread
  // is reachable from a web-started session today, and the host changes nothing about that.
  expect(await runInDurableObject(owner(), (agent) => agent["homedTarget"](review))).toBe(review);

  mockFetch(async () => answer("Noted"));

  expect(
    await owner().deliverFrom(sender, review, {
      requestId: crypto.randomUUID(),
      content: "Hello from the web session",
    }),
  ).toMatchObject({ ok: true });
}, 60_000);

it("refuses the automations tool and the widest status reach for a github session (ownerAutomations, webRooted)", async () => {
  const target = await webSessionInObject();
  const review = mintObjectSessionId();

  await recordGitHubOrigin(review, true);

  // The record is decoded on its own here, and a github one is refused exactly as the GitHub session
  // `owner` hosts is: the `automations` tool is the web session's.
  expect(await owner().ownerAutomations(review, { action: "list" })).toMatchObject({
    refused: expect.any(String),
  });

  // And it is not web-rooted, so `task_status` outside its own family is `main`'s refusal.
  expect(await owner().statusFrom(review, target, 5)).toEqual({
    error: `\`${target}\` is not a task this session spawned or its parent.`,
  });
});

it("accepts a github origin record by presence where the answer is not a permission (rowOrigin, depth, publish)", async () => {
  const review = mintObjectSessionId();

  await recordGitHubOrigin(review, true);

  // The row keeps the workspace it states, as a web record's row does.
  expect(await runInDurableObject(owner(), (agent) => agent["rowOrigin"](review))).toEqual({
    chiefChild: false,
    ownWorkspace: true,
  });

  // A parentless session is at the top of a tree: a create claiming one hop out names the depth the
  // record settles, which is the web record's answer (a worker's parent is expected at 1 instead).
  expect(await owner().createChildForSessionObject(childCreate(review, 1))).toEqual({
    error: `A session in its own object spawns from at least one hop out, and one \`owner\` created itself with no parent spawns from the top. \`${review}\` is recorded at 0, so a create cannot claim 1.`,
  });

  // And the publication step accepts it: no parent's registry holds such a session, so `owner`'s
  // origin record is the evidence — the same answer a web creation gets.
  await env.AGENT.getByName(sessionObjectNameOf(review)).adopt({
    publicId: review,
    spawnKey: crypto.randomUUID(),
    model: MODEL,
    kind: "github",
  });

  await expect(owner().publishRemote(review)).resolves.toBeUndefined();
});

/**
 * The deploy window for a `github` record: the previous build's decoder of the `session-origin:`
 * value, copied here as it is on main — `kind: "web"` and nothing else — so the assertions below
 * measure the build that would actually run during the first minutes of a deploy rather than a
 * guess. It is the decode `homedTarget`, `deliverFrom`'s target leg and `ownerAutomations` make,
 * and `originFromRecord` narrows the same way in every reader behind `hostedFrom`.
 */
const OlderStoredOrigin = Schema.Struct({ kind: Schema.Literal("web") });

it("reads a github record as an unknown origin on a build one deploy behind (version skew)", async () => {
  const review = mintObjectSessionId();
  const record = await recordGitHubOrigin(review, true);

  // The record this build writes, and the older build's answer: not an origin it knows, exactly as
  // it answers a value it cannot read. Nothing is misread as web, and nothing is half-accepted.
  expect(record).toEqual({ kind: "github", review: true, at: expect.any(Number) });
  expect(Option.isNone(Schema.decodeUnknownOption(OlderStoredOrigin)(record))).toBe(true);
  expect(Option.isSome(Schema.decodeUnknownOption(OlderStoredOrigin)({ kind: "web", at: 1 }))).toBe(
    true,
  );

  // What that costs in the window, from `owner`'s own records: the older build's target leg refuses
  // the session as a message target, and its automations check refuses it — both the refusal an id
  // it cannot place gets, never a widened one. This build's answers are the test above's.
  //
  // The first push arms the home checks, as the tests above do; it is accepted on the record (the
  // record is one this build reads, whatever the older build makes of it).
  await push(review, 1, "github");

  expect(await runInDurableObject(owner(), (agent) => agent["homedTarget"](review))).toBe(review);
  expect(await owner().ownerAutomations(review, { action: "list" })).toMatchObject({
    refused: expect.any(String),
  });
});
