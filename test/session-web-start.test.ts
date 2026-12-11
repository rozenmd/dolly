import { env } from "cloudflare:workers";
import { SELF, abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { NewSession } from "../src/models";
import { mockFetch } from "./titles";
import { scripted } from "./parity";
import { headers, signIn } from "./session";
import { asPublicId, sessionObjectNameOf } from "./session-id";
import { CHIEF_KEY, type ChiefRecord } from "../src/chief";
import { sessionDirKey, type SessionDirRecord } from "../src/session-directory";
import { homeKey } from "../src/session-home";
import { sessionOriginKey } from "../src/session-origin";
import { remoteParentKey } from "../src/session-facts";
import { SESSION_OBJECTS_KEY } from "../src/session-remote";
import { sessionMetadataKey, type SessionMetadata } from "../src/model-defaults";
import { ConversationWorkspace, type WorkspaceState } from "../src/workspace";
import { Snapshot } from "../src/transcript";
import type { PublicSessionId } from "../src/session-id";
import { Sandbox } from "../src/sandbox";
import { Agent } from "../src/agent";

/**
 * Starting a web session from the composer, through the real route: `POST /api/sessions` (`Agent`
 * `createSession` → `startSession`). With `settings:session-objects`'s `web` switch off — the
 * production state — the start is exactly main's: the same writes, in the same order, in `owner`.
 * With it on, the same start creates a session in an object of its own through the one web creation
 * path, answers the same body, and leaves `owner` no conversation-keyed record of it.
 *
 * The switch is `owner`'s own setting, read from the start's own `orchestrator` flag: an
 * orchestrator stays local whatever its switch says, and the chief of staff is pinned to `owner`
 * (`createLocalSession`), so turning `web` on can never leave the sidebar without one.
 *
 * Real Durable Objects, real storage and the real routes throughout. Every model request is the
 * scripted fake (`./titles`); nothing here contacts a provider, a container or GitHub.
 */

/** What every seeded credential carries: a JWT with an account id and a far-future expiry. */
const ACCESS = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** The refresh token the seeded credential carries; no test here needs a refresh. */
const REFRESH = "test-refresh";

/** An OpenAI catalogue model, so a session started here is one this build knows. */
const MODEL = "gpt-6-luna";

/** The fields `POST /api/sessions` answers with, in both homes and for every start that names none. */
const START_FIELDS = ["autoFallback", "id", "model", "speed", "thinkingLevel", "workspaceId"];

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

/**
 * `owner`'s key-value calls, from here until the spies are restored, and **only** those: the spies are
 * installed on `owner`'s own storage instance, so a session object's writes are not recorded here.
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

/** The keys one `put` call wrote: the entries object it was handed, or the single key. */
function putKeys(call: readonly unknown[]): string[] {
  const [first, ...rest] = call;

  if (rest.length > 0) return [String(first)];

  // SAFETY: the entries form hands `put` one object, whose own keys are the keys it writes.
  return Object.keys(first as object);
}

/**
 * The key sets one start wrote, in the order it wrote them. `sessionsChanged` writes the list
 * generation and the durable version too, and both are main's, so they are reported as they are.
 */
function writesOf(spies: { put: { mock: { calls: readonly unknown[][] } } }): string[][] {
  return spies.put.mock.calls.map((call) => putKeys(call).sort());
}

/** What `POST /api/sessions` answers a created session with: the one shape both homes produce. */
const StartedSession = Schema.Struct({
  id: Schema.String,
  workspaceId: Schema.String,
  model: Schema.String,
  thinkingLevel: Schema.String,
  speed: Schema.String,
  autoFallback: Schema.Boolean,
  workerModel: Schema.optional(Schema.String),
  workerThinkingLevel: Schema.optional(Schema.String),
  workerSpeed: Schema.optional(Schema.String),
  workerFallbackModel: Schema.optional(Schema.String),
  workerFallbackThinkingLevel: Schema.optional(Schema.String),
  workerFallbackSpeed: Schema.optional(Schema.String),
  workerAutoFallback: Schema.optional(Schema.Boolean),
});

/** A start's answer: the session it created, or the refusal it answered instead. */
const StartAnswer = Schema.Union([StartedSession, Schema.Struct({ error: Schema.String })]);

type StartAnswer = typeof StartAnswer.Type;

/** The session a start created, or the refusal it answered instead. */
function createdSession(answered: { status: number; body: StartAnswer }) {
  if (answered.status !== 201 || !("id" in answered.body))
    throw new Error(`the start was refused: ${JSON.stringify(answered.body)}`);

  return answered.body;
}

/** The public id a started session answered with, or a failure that names what it said instead. */
function started(answered: { status: number; body: StartAnswer }): PublicSessionId {
  const { id } = createdSession(answered);

  // SAFETY: `id` is the public id the start minted, which `PublicSessionId` is the branded form of.
  return id as PublicSessionId;
}

/** A conversation id as the branded type `sessionMetadataKey` takes. */
function conversationId(id: string | number): ConversationId {
  // SAFETY: `session:<public id>` stores the Pi conversation id `owner` created for it, and a
  // session object's adoption record names its own conversation: both are conversation ids.
  return Number(id) as ConversationId;
}

/** The `session-meta:` key for a conversation id `owner` recorded. */
const metaKey = (conversation: string | number) => sessionMetadataKey(conversationId(conversation));

/** One start through the route the composer calls. */
async function start(body: Partial<typeof NewSession.Type> = {}) {
  const response = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ model: MODEL, ...body }),
  });

  const answer = Option.getOrUndefined(
    Schema.decodeUnknownOption(Schema.fromJsonString(StartAnswer))(await response.text()),
  );

  if (answer === undefined) throw new Error(`the start answered no session: ${response.status}`);

  return { status: response.status, body: answer };
}

/** The session object that hosts `publicId`. */
const objectFor = (publicId: PublicSessionId) => env.AGENT.getByName(sessionObjectNameOf(publicId));

/** The conversation a session object adopted. */
function adoptedConversation(name: string): Promise<number> {
  return runInDurableObject(env.AGENT.getByName(name), (agent) => {
    const conversation = agent["adopted"]?.conversation;

    if (conversation === undefined) throw new Error(`${name} adopted no conversation`);

    return conversation;
  });
}

/** The workspace document a session object wrote for its own conversation. */
function workspaceOf(name: string): Promise<WorkspaceState | undefined> {
  return runInDurableObject(env.AGENT.getByName(name), (agent) => {
    const conversation = agent["adopted"]?.conversation;

    if (conversation === undefined) throw new Error(`${name} adopted no conversation`);

    return agent["harness"].snapshot(ConversationWorkspace, conversation, BACKGROUND_CONTEXT);
  });
}

/** The session-objects setting, as a start's own object reads it: the `web` kind switch, on or off. */
async function switchWeb(on: boolean) {
  await owner().setSessionObjects(false, undefined, { web: on });
}

/** The credential the fake provider's model needs, in `owner` (its only holder). */
async function connectOpenAI() {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("credential:openai", {
      type: "oauth",
      access: ACCESS,
      refresh: REFRESH,
      // Outlives the test, so no OAuth refresh (which would need a write) is attempted.
      expires: Date.now() + 30 * 86_400_000,
    }),
  );
}

beforeEach(async () => {
  await signIn();
  await connectOpenAI();

  // Nothing here prompts a container and no test reads a model's answer: the fake answers every
  // request so an object that decides to make one (a title, a cheap one-shot) never reaches the
  // network.
  mockFetch(async () => Response.json({}));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("with the switch off, a start writes exactly what main writes, in main's order", async () => {
  // Warm the instance first (initialize writes the list's initial generation when nothing is
  // stored), so what the spies below record is the start and nothing else.
  await owner().hasHomes();

  const spies = await countStorage();

  const answered = await start({ requestId: crypto.randomUUID() });
  const id = started(answered);

  // A session `owner` hosts: the 12-character id main mints, and the body main answers with. The
  // `requestId` a client now sends is accepted and ignored.
  expect(id).toHaveLength(12);
  expect(Object.keys(answered.body).sort()).toEqual(START_FIELDS);
  expect(createdSession(answered).model).toBe(MODEL);

  // In `owner` a session is named by its conversation id; the 12-character id is its public alias.
  const conversation = await conversationOf("owner", id);

  // The writes main makes, in main's order: the provisional metadata the harness's conversation
  // hook records (`recordCreation`) and the list generation it moves, then the put that names the
  // session with its directory record, the workspace it is the first member of, its own metadata,
  // and the list generation that put moves again. Nothing here is this change's.
  expect(writesOf(spies)).toEqual(
    mainWrites(id, conversation, createdSession(answered).workspaceId),
  );

  // And nothing of the object home: no claim, no marker, no origin record, no home.
  const keys = await keysOf("owner");

  for (const key of keys)
    expect(
      key.startsWith("create:") || key.startsWith("create-open:") || key.startsWith("home:"),
    ).toBe(false);

  expect(keys).not.toContain(sessionOriginKey(id));

  // The setting is the one read the switch adds, once per instance: the start itself, and every
  // later start on the same instance, reads and writes exactly what main does.
  expect(
    spies.get.mock.calls.map(getKeys).filter((read) => read.includes("settings:session-objects")),
  ).toHaveLength(1);

  spies.get.mockClear();
  spies.put.mockClear();
  spies.delete.mockClear();
  spies.list.mockClear();

  const again = started(await start());
  const againConversation = await conversationOf("owner", again);

  expect(again).toHaveLength(12);
  expect(
    spies.get.mock.calls.map(getKeys).filter((read) => read.includes("settings:session-objects")),
  ).toEqual([]);
  expect(writesOf(spies)).toEqual(
    mainWrites(again, againConversation, await workspaceIdOf("owner", again)),
  );
}, 60_000);

/**
 * The key sets one local start writes, in order: exactly what `POST /api/sessions` wrote before the
 * `web` switch existed, measured on this branch with the switch off. `sessions-version` is the list
 * generation: the harness's conversation hook moves it once, and the start's own `sessionsChanged`
 * moves it again.
 */
function mainWrites(id: string, conversation: string, workspaceId: string): string[][] {
  return [
    [metaKey(conversation)],
    ["sessions-version", "sessions-version-bump"],
    // SAFETY: the id `mainWrites` is given is the public id a start answered with.
    [`session-alias:${conversation}`, sessionDirKey(id as PublicSessionId), `session:${id}`],
    [`workspace:${workspaceId}`],
    [metaKey(conversation)],
    ["sessions-version", "sessions-version-bump"],
  ];
}

/** The conversation id a session in `owner` is named by, from the record `session:` holds. */
async function conversationOf(name: string, id: PublicSessionId) {
  const conversation = await stored<string>(name, `session:${id}`);

  if (conversation === undefined) throw new Error(`${name} hosts no session ${id}`);

  return conversation;
}

/** The workspace `owner` records for one of its sessions, keyed by its conversation id. */
async function workspaceIdOf(name: string, id: PublicSessionId) {
  const conversation = await conversationOf(name, id);
  const metadata = await stored<SessionMetadata>(name, metaKey(conversation));

  if (metadata?.workspaceId === undefined) throw new Error(`no workspace recorded for ${id}`);

  return metadata.workspaceId;
}

it("accepts a requestId on a session owner hosts and ignores it", async () => {
  const requestId = crypto.randomUUID();
  const first = started(await start({ requestId }));
  const second = started(await start({ requestId }));

  // Two starts, two sessions: the key is a session object's claim, and `owner` hosts this one.
  expect(first).not.toBe(second);
  expect(await stored("owner", `session:${first}`)).toBeDefined();
  expect(await stored("owner", `session:${second}`)).toBeDefined();
}, 60_000);

it("starts in owner when the session-objects setting cannot be read", async () => {
  // The switch is `owner`'s own setting, and a read of it that fails must not fail a start: the
  // session is hosted here, exactly as main hosted it before the switch existed.
  await runInDurableObject(owner(), (_, state) => {
    const read = state.storage.get.bind(state.storage);

    // `get` is overloaded; the spy sees one key at a time here (a string at runtime), and the
    // bound original answers every read that is not the setting.
    vi.spyOn(state.storage, "get").mockImplementation((keys: string[]) =>
      keys.includes(SESSION_OBJECTS_KEY)
        ? Promise.reject(new Error("storage unavailable"))
        : read(keys),
    );
  });

  const answered = await start();

  expect(answered.status).toBe(201);
  expect(started(answered)).toHaveLength(12);
  expect(await stored(`owner`, `session:${started(answered)}`)).toBeDefined();
  expect(await stored("owner", homeKey(started(answered)))).toBeUndefined();
}, 60_000);

it("refuses a requestId outside the creation paths' own bounds", async () => {
  for (const requestId of ["", "x".repeat(257)])
    expect((await start({ requestId })).status).toBe(400);
});

it("with the web switch on, the start creates a 16-character session in its own object", async () => {
  await switchWeb(true);

  const requestId = crypto.randomUUID();
  const answered = await start({ requestId, workspace: { repository: "octo/app" } });
  const id = started(answered);

  // The same answer main's start gives, with a 16-character id: its shape alone says where it lives.
  expect(id).toHaveLength(16);
  expect(Object.keys(answered.body).sort()).toEqual(START_FIELDS);
  expect(createdSession(answered).model).toBe(MODEL);
  expect(createdSession(answered).workspaceId).toMatch(/^[0-9a-f-]{36}$/);

  const home = sessionObjectNameOf(id);
  const conversation = await adoptedConversation(home);
  const workspaceId = createdSession(answered).workspaceId;

  // Its own object hosts it: the adoption record carries the kind, and its meta is that object's,
  // keyed by its own conversation — the same fields main writes for the workspace it belongs to.
  expect(
    await stored<{ kind?: string; publicId: string }>(home, "session-home:adopted"),
  ).toMatchObject({ publicId: id, kind: "web" });

  expect(await stored<SessionMetadata>(home, metaKey(conversation))).toEqual({
    createdAt: expect.any(Number),
    workspaceId,
    speed: "standard",
    autoFallback: true,
  });

  // `owner` holds the claim, the home and `owner`'s own record that it created this session, and
  // no conversation-keyed record of it at all.
  expect(await stored<{ publicId: string }>("owner", `create:${requestId}`)).toMatchObject({
    publicId: id,
    workspaceId,
  });
  expect(await stored("owner", homeKey(id))).toBe(home);
  expect(await stored("owner", sessionOriginKey(id))).toEqual({
    kind: "web",
    at: expect.any(Number),
  });

  const keys = await keysOf("owner");

  expect(keys).not.toContain(`session:${id}`);
  expect(keys).not.toContain(`session-meta:${conversation}`);
  expect(keys).not.toContain(`session-alias:${conversation}`);
  expect(keys).not.toContain(`workspace:${workspaceId}`);

  // The workspace it created is joinable by a later session through a record that names no
  // conversation: the checkout it was started on, as the session's own object wrote it.
  expect(await stored("owner", `workspace-source:${workspaceId}`)).toEqual({
    repository: "octo/app",
    ref: "HEAD",
    networkHosts: [],
  });
  expect(await workspaceOf(home)).toMatchObject({
    config: { repository: "octo/app", ref: "HEAD", branch: `dolly/session-${id}` },
  });

  // Its row is the object's own first push, and it reaches the sidebar as a local start's does.
  await expect.poll(() => owner().remoteFact(id), { timeout: 20_000, interval: 100 }).toBeDefined();

  const listed = (await owner().sessions()).find((row) => row.id === id);

  expect(listed).toMatchObject({ id, repository: "octo/app" });
  expect(await stored<SessionDirRecord>("owner", sessionDirKey(id))).toMatchObject({
    kind: "web",
    home,
  });
  expect((await SELF.fetch(`https://worker/api/sessions/${id}/row`, { headers })).status).toBe(200);
}, 60_000);

it("keeps the owner's worker settings on the session in either home", async () => {
  const worker = {
    workerModel: MODEL,
    workerThinkingLevel: "high",
    workerSpeed: "fast",
    workerAutoFallback: false,
  } satisfies Partial<typeof NewSession.Type>;

  // `owner`-hosted first: the fields are the session's own metadata, and the answer echoes them.
  const local = await start(worker);
  const localId = started(local);

  expect(local.body).toMatchObject(worker);

  await switchWeb(true);

  const web = await start({ ...worker, workspace: { repository: "octo/app" } });
  const id = started(web);

  // The same body, field for field: the object home records the settings with the rest of its meta,
  // so nothing the composer asked for is dropped by where the session lives.
  expect(Object.keys(web.body).sort()).toEqual(Object.keys(local.body).sort());
  expect(web.body).toMatchObject(worker);

  const home = sessionObjectNameOf(id);
  const conversation = await adoptedConversation(home);

  expect(await stored<SessionMetadata>(home, metaKey(conversation))).toEqual({
    createdAt: expect.any(Number),
    workspaceId: createdSession(web).workspaceId,
    speed: "standard",
    autoFallback: true,
    ...worker,
  });
  expect(localId).toHaveLength(12);
}, 60_000);

it("writes one claim put before it answers, with the workspace record in it, and nothing conversation-keyed", async () => {
  await switchWeb(true);

  const requestId = crypto.randomUUID();

  // The object's first push is held at the RPC it sends, so everything below is what the start
  // itself does: a push that landed mid-request would write `owner`'s facts for the session.
  const held = vi.spyOn(Agent.prototype, "sessionFacts").mockResolvedValue({ stored: false });
  const spies = await countStorage();

  const answered = await start({ requestId, workspace: { repository: "octo/app" } });
  const id = started(answered);
  const workspaceId = createdSession(answered).workspaceId;

  // One put before the answer, and nothing else: the claim's own five keys, the search object its
  // transcript feed pushes to (search-assignment.ts, in the claim's own value rather than a key), and —
  // in the same put — the record a later session joining this workspace reads, under the workspace the
  // claim stores. No `session:`,
  // `session-alias:`, `session-meta:`, directory record or `workspace:` names the session or its
  // conversation, and no later put exists.
  expect(writesOf(spies)).toEqual([
    [
      `create:${requestId}`,
      `create-open:${id}`,
      homeKey(id),
      "homes:any",
      sessionOriginKey(id),
      `workspace-source:${workspaceId}`,
    ].sort(),
  ]);

  // The assignment itself: a start with no parent takes the current object, and the name is the
  // claim's own copy — the put writes no key for it.
  expect(await stored<{ searchShard?: string }>("owner", `create:${requestId}`)).toMatchObject({
    searchShard: "search-1",
  });
  expect((await keysOf("owner")).filter((key) => key.startsWith("workspace-source:"))).toEqual([
    `workspace-source:${workspaceId}`,
  ]);

  // Nothing is visible yet: no facts, no directory record, no row.
  expect(await owner().remoteFact(id)).toBeUndefined();
  expect(await stored("owner", sessionDirKey(id))).toBeUndefined();
  expect((await owner().sessions()).find((row) => row.id === id)).toBeUndefined();

  held.mockRestore();

  // The object's own push makes it a row, and its directory record rides that write.
  await runInDurableObject(objectFor(id), (agent) => agent["flushRemoteFacts"]());

  await expect.poll(() => owner().remoteFact(id), { timeout: 20_000, interval: 100 }).toBeDefined();

  expect(await stored("owner", sessionDirKey(id))).toMatchObject({
    kind: "web",
    home: objectFor(id).name,
  });
  // One workspace record, under the workspace the claim stores — read after the spies' own
  // assertions, because reading the key list is a storage call itself.
  expect((await keysOf("owner")).filter((key) => key.startsWith("workspace-source:"))).toEqual([
    `workspace-source:${workspaceId}`,
  ]);
}, 60_000);

it("routes a web-started session's page work through its own object", async () => {
  await switchWeb(true);

  const id = started(await start({ workspace: { repository: "octo/app" } }));

  // The composer's first prompt, through the route the web app sends it on.
  mockFetch(async (input) => fakeProvider(input));

  const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content: "Say hello", requestId: crypto.randomUUID() }),
  });

  expect(sent.status).toBe(202);

  await expect
    .poll(
      async () => {
        const response = await SELF.fetch(`https://worker/api/sessions/${id}`, { headers });

        if (response.status !== 200) return "no transcript";

        const snapshot = Schema.decodeUnknownSync(Snapshot)(await response.json());

        return snapshot.entries
          .flatMap((entry) => entry.model ?? [])
          .some((message) => message.role === "assistant");
      },
      { timeout: 30_000, interval: 100 },
    )
    .toBe(true);

  // The transcript, history and prompt index the page reads, all from the session's own object.
  for (const path of ["", "/history?through=999999", "/prompts?through=999999"])
    expect((await SELF.fetch(`https://worker/api/sessions/${id}${path}`, { headers })).status).toBe(
      200,
    );

  // Its live stream: the upgrade reaches the object that hosts it, from the id alone.
  const stream = await SELF.fetch(`https://worker/api/sessions/${id}/events`, {
    headers: { ...headers, Upgrade: "websocket", Origin: "https://worker" },
  });

  expect(stream.status).toBe(101);

  const frames: string[] = [];

  stream.webSocket!.addEventListener("message", (event) => frames.push(String(event.data)));
  stream.webSocket!.accept();

  await expect.poll(() => frames.length).toBeGreaterThan(0);

  // The sidebar's own choices, written by the object that hosts it.
  const renamed = await SELF.fetch(`https://worker/api/sessions/${id}/title`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ title: "Parity rename" }),
  });

  expect(renamed.status).toBe(200);

  const settings = await SELF.fetch(`https://worker/api/sessions/${id}/settings`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ thinkingLevel: "high" }),
  });

  expect(settings.status).toBe(200);

  const archived = await SELF.fetch(`https://worker/api/sessions/${id}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ archived: true }),
  });

  expect(archived.status).toBe(200);

  // Each choice reaches `owner` as a fresh row, through the object's own push.
  await expect
    .poll(
      async () => {
        const rows = await owner().sessions();
        const row = rows.find((candidate) => candidate.id === id);

        return row === undefined ? "no row" : JSON.stringify([row.title, row.archived]);
      },
      { timeout: 20_000, interval: 100 },
    )
    .toBe(JSON.stringify(["Parity rename", true]));
}, 90_000);

it("answers a repeated requestId with the same session and writes nothing", async () => {
  await switchWeb(true);

  const requestId = crypto.randomUUID();
  const body = { requestId, workspace: { repository: "octo/app" } };
  const answered = await start(body);
  const first = started(answered);

  // Its row, so the creation is finished before the repeat is measured.
  await expect
    .poll(() => owner().remoteFact(first), { timeout: 20_000, interval: 100 })
    .toBeDefined();
  await new Promise((resolve) => setTimeout(resolve, 1_000));

  const prewarm = vi.spyOn(Agent.prototype, "prewarmWorkspace");
  const spies = await countStorage();
  const repeated = await start(body);

  expect(started(repeated)).toBe(first);
  // A repeat wrote nothing and started nothing: no sandbox is warmed for a session this call did
  // not create.
  expect(prewarm).not.toHaveBeenCalled();
  // The same answer as the first start, its workspace included: a repeat reports the workspace its
  // session really belongs to, never a fresh one.
  expect(repeated.body).toEqual(answered.body);

  // One claim read, one marker read that is not there: no adoption, no begin, no publication, no
  // write of any kind — including the workspace record the first start wrote. The reads around them
  // are the start's own validation (the owner's session and credentials, the model it runs on), and
  // the setting is not among them: it is answered from the instance's cache.
  expect(spies.put.mock.calls).toEqual([]);
  expect(spies.delete.mock.calls).toEqual([]);
  expect(spies.list.mock.calls).toEqual([]);
  expect(
    spies.get.mock.calls
      .map(getKeys)
      .flat()
      .filter((key) => key.startsWith("create:") || key.startsWith("create-open:")),
  ).toEqual([`create:${requestId}`, `create-open:${first}`]);
  expect(spies.get.mock.calls.map(getKeys).flat()).not.toContain("settings:session-objects");

  // The workspace record the first call wrote is the only one, and the repeat added none.
  expect((await keysOf("owner")).filter((key) => key.startsWith("workspace-source:"))).toEqual([
    `workspace-source:${createdSession(answered).workspaceId}`,
  ]);

  const listed = (await owner().sessions()).filter((row) => row.id === first);

  expect(listed).toHaveLength(1);
}, 90_000);

it("answers a start retried after its first call died at the claim with one session and one workspace record", async () => {
  await switchWeb(true);

  const requestId = crypto.randomUUID();
  const body = { requestId, workspace: { repository: "octo/app" } };

  // The first call dies at the adoption, after its claim put: the session exists for `owner` but
  // was never published, and its marker is still open.
  vi.spyOn(Agent.prototype, "adopt").mockRejectedValueOnce(new Error("the object never answered"));

  const died = await start(body);

  expect(died.status).toBeGreaterThanOrEqual(500);
  expect((await keysOf("owner")).filter((key) => key.startsWith("home:"))).toHaveLength(1);

  const retried = await start(body);
  const id = started(retried);
  const workspaceId = createdSession(retried).workspaceId;

  // The retry resumed the claim: the same session, published, and exactly one workspace record —
  // under the workspace the claim stores, never under an id this call minted for itself.
  const keys = await keysOf("owner");

  expect(keys.filter((key) => key.startsWith("home:"))).toEqual([homeKey(id)]);
  expect(keys.filter((key) => key.startsWith("workspace-source:"))).toEqual([
    `workspace-source:${workspaceId}`,
  ]);
  expect(await stored("owner", `workspace-source:${workspaceId}`)).toEqual({
    repository: "octo/app",
    ref: "HEAD",
    networkHosts: [],
  });

  await expect.poll(() => owner().remoteFact(id), { timeout: 20_000, interval: 100 }).toBeDefined();
  expect((await owner().sessions()).filter((row) => row.id === id)).toHaveLength(1);

  // And the workspace it made is one a later session joins, from the record the claim wrote.
  const joined = started(await start({ workspaceId }));

  expect(await workspaceOf(sessionObjectNameOf(joined))).toMatchObject({
    config: { repository: "octo/app" },
  });
}, 90_000);

it("a creation finished by owner's own repair leaves a workspace a later session joins", async () => {
  await switchWeb(true);

  const requestId = crypto.randomUUID();
  const body = { requestId, workspace: { repository: "octo/app" } };

  // The create dies at its adoption and nothing retries it: `owner`'s alarm is the only thing left
  // that can finish it (`repairWebCreations`), and it runs the same creation from the claim.
  vi.spyOn(Agent.prototype, "adopt").mockRejectedValueOnce(new Error("the object never answered"));

  expect((await start(body)).status).toBeGreaterThanOrEqual(500);

  const claim = await stored<{ publicId: string; workspaceId: string }>(
    "owner",
    `create:${requestId}`,
  );

  if (claim === undefined) throw new Error("the claim put wrote no claim");

  // Nothing is published yet, and the workspace record is the claim's own — written before the
  // failure, never afterwards.
  expect(await owner().remoteFact(claim.publicId)).toBeUndefined();
  expect((await keysOf("owner")).filter((key) => key.startsWith("workspace-source:"))).toEqual([
    `workspace-source:${claim.workspaceId}`,
  ]);

  await runInDurableObject(owner(), (agent) => agent["repairWebCreations"]());

  // The repair published it, removed its marker and wrote nothing else: the record was already
  // there, under the one workspace the session belongs to.
  await expect
    .poll(() => owner().remoteFact(claim.publicId), { timeout: 20_000, interval: 100 })
    .toBeDefined();

  const keys = await keysOf("owner");

  expect(keys).not.toContain(`create-open:${claim.publicId}`);
  expect(keys.filter((key) => key.startsWith("workspace-source:"))).toEqual([
    `workspace-source:${claim.workspaceId}`,
  ]);

  const joined = started(await start({ workspaceId: claim.workspaceId }));

  expect(await workspaceOf(sessionObjectNameOf(joined))).toMatchObject({
    config: { repository: "octo/app" },
  });
}, 90_000);

it("starts an orchestrator in owner when the web switch is on and the orchestrator's is not", async () => {
  await switchWeb(true);

  // Warm the instance first, so what the spies below record is the start and nothing else.
  await owner().hasHomes();

  const spies = await countStorage();

  const answered = await start({ orchestrator: true });
  const id = started(answered);
  const conversation = await conversationOf("owner", id);

  // Main's start: a 12-character id, a conversation here, and the orchestrator flag recorded. The
  // `web` switch never moves an orchestrator: its kind's own switch is what would.
  expect(id).toHaveLength(12);
  expect(writesOf(spies)).toEqual(
    mainWrites(id, conversation, createdSession(answered).workspaceId),
  );
  expect(await stored("owner", `session:${id}`)).toBeDefined();
  expect(await stored("owner", homeKey(id))).toBeUndefined();
  expect(await stored("owner", sessionOriginKey(id))).toBeUndefined();
  expect(await stored<{ orchestrator?: boolean }>("owner", sessionDirKey(id))).toMatchObject({
    home: "owner",
    kind: "web",
    orchestrator: true,
  });
  expect(await stored<SessionMetadata>("owner", metaKey(conversation))).toMatchObject({
    orchestrator: true,
    workspaceId: createdSession(answered).workspaceId,
  });

  // Nothing of the object home was written: no claim, no marker, no origin record, no home.
  expect((await keysOf("owner")).filter((key) => key.startsWith("create:"))).toEqual([]);

  // The setting is read at most once per instance — `switchWeb` already wrote it, which is what
  // this instance's cache holds — and a second orchestrator start reads nothing either.
  expect(
    spies.get.mock.calls.map(getKeys).filter((read) => read.includes("settings:session-objects")),
  ).toHaveLength(0);

  spies.get.mockClear();

  const again = started(await start({ orchestrator: true }));

  expect(again).toHaveLength(12);
  expect(
    spies.get.mock.calls.map(getKeys).filter((read) => read.includes("settings:session-objects")),
  ).toEqual([]);
}, 60_000);

it("reads the session-objects setting once per instance for orchestrators, as for any web start", async () => {
  // Neither switch is touched, so this instance's cache is cold: the start's one look at the
  // setting is what makes the switch work at all, and every later start on the same instance
  // answers from memory. Nothing else about the start changes: the writes are main's.
  await owner().hasHomes();

  const spies = await countStorage();
  const answered = await start({ orchestrator: true });
  const id = started(answered);

  expect(id).toHaveLength(12);
  expect(
    spies.get.mock.calls.map(getKeys).filter((read) => read.includes("settings:session-objects")),
  ).toHaveLength(1);
  expect(writesOf(spies)).toEqual(
    mainWrites(id, await conversationOf("owner", id), createdSession(answered).workspaceId),
  );

  spies.get.mockClear();
  spies.put.mockClear();

  expect(started(await start({ orchestrator: true }))).toHaveLength(12);
  expect(
    spies.get.mock.calls.map(getKeys).filter((read) => read.includes("settings:session-objects")),
  ).toEqual([]);
}, 60_000);

it("starts an orchestrator in its own object when the orchestrator switch is on", async () => {
  // Its own switch alone: the `web` switch stays off, and a plain start below still goes to `owner`.
  await owner().setSessionObjects(false, undefined, { orchestrator: true });

  const requestId = crypto.randomUUID();

  const answered = await start({
    requestId,
    orchestrator: true,
    workspace: { repository: "octo/app" },
    // The settings its own children start on, which are the orchestrator's own metadata.
    workerModel: MODEL,
    workerThinkingLevel: "high",
  });

  const id = started(answered);
  const home = sessionObjectNameOf(id);
  const workspaceId = createdSession(answered).workspaceId;

  // The same body main answers, with a 16-character id: its shape alone says where it lives.
  expect(id).toHaveLength(16);
  expect(Object.keys(answered.body).sort()).toEqual(
    [...START_FIELDS, "workerModel", "workerThinkingLevel"].sort(),
  );

  const conversation = await adoptedConversation(home);

  // `owner`'s own record of the creation says it was started as an orchestrator, in the one put that
  // brings the session into being, and its claim carries the flag a retry resumes from.
  expect(await stored("owner", sessionOriginKey(id))).toEqual({
    kind: "web",
    orchestrator: true,
    at: expect.any(Number),
  });

  const claim = await stored<{ publicId: string; workspaceId: string; orchestrator?: boolean }>(
    "owner",
    `create:${requestId}`,
  );

  expect(claim).toMatchObject({ publicId: id, workspaceId, orchestrator: true });

  // Its object writes the flag into its own meta with the rest of the start, which is what briefs it
  // and what its row carries; `owner` keeps no conversation-keyed record of the session at all.
  expect(await stored<SessionMetadata>(home, metaKey(conversation))).toEqual({
    createdAt: expect.any(Number),
    workspaceId,
    speed: "standard",
    autoFallback: true,
    orchestrator: true,
    workerModel: MODEL,
    workerThinkingLevel: "high",
  });

  const keys = await keysOf("owner");

  expect(keys).not.toContain(`session:${id}`);
  expect(keys).not.toContain(`session-meta:${conversation}`);
  expect(keys).not.toContain(`session-alias:${conversation}`);

  // Its first push is where everything `owner` lists it by comes from: the directory record is built
  // from the origin record above, never from the push, and the row is listed as an orchestrator.
  await expect.poll(() => owner().remoteFact(id), { timeout: 20_000, interval: 100 }).toBeDefined();

  expect(await stored("owner", sessionDirKey(id))).toMatchObject({
    kind: "web",
    home,
    orchestrator: true,
  });
  expect((await owner().sessions()).find((row) => row.id === id)).toMatchObject({
    id,
    orchestrator: true,
  });

  // A plain start on the same setting stays in `owner`: the orchestrator switch never moves one.
  expect(started(await start({}))).toHaveLength(12);

  // A repeat of the same request id is the same orchestrator, and writes nothing: the answer is the
  // first call's, worker settings included, because the caller named the same start again.
  const repeated = await start({
    requestId,
    orchestrator: true,
    workerModel: MODEL,
    workerThinkingLevel: "high",
  });

  expect(started(repeated)).toBe(id);
  expect(repeated.body).toEqual(answered.body);
}, 90_000);

it("briefs an orchestrator in its own object, and lists it by its area", async () => {
  await owner().setSessionObjects(false, undefined, { orchestrator: true });

  // Every model request body, in order: the orchestrator's own first run is the one under test.
  const bodies: string[] = [];

  mockFetch(async (input, init) => {
    bodies.push(new TextDecoder().decode(await new Response(init?.body).arrayBuffer()));

    return scripted([{ say: "Ready" }])(input, init);
  });

  const id = started(await start({ orchestrator: true }));

  const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      content: "Own the public API in api/\nand keep it green",
      requestId: crypto.randomUUID(),
    }),
  });

  expect(sent.status).toBe(202);
  await expect.poll(() => bodies.length, { timeout: 30_000, interval: 100 }).toBeGreaterThan(0);

  // Its prompt carries the orchestrator briefing, from the meta its own begin wrote: the same
  // section a session `owner` hosts is given, not a worker's.
  expect(bodies[0]).toContain("You are an orchestrator");
  expect(bodies[0]).toContain("Coordinate, don't investigate.");

  // Its row carries the flag and its area: the first line of the owner's first message, which is
  // also the title the transcript gives it.
  await expect
    .poll(
      async () => {
        const row = (await owner().sessions()).find((candidate) => candidate.id === id);

        return row === undefined ? "no row" : JSON.stringify([row.orchestrator, row.area]);
      },
      { timeout: 20_000, interval: 200 },
    )
    .toBe(JSON.stringify([true, "Own the public API in api/"]));

  // The chief's way of finding one: `list_sessions orchestrator: true` includes it, by area. The
  // reader is an ordinary session `owner` hosts, which may read the list as it always could.
  const reader = started(await start({}));
  const readerConversation = conversationId(await conversationOf("owner", reader));

  expect(reader).toHaveLength(12);

  // The model menu an orchestrator's control writes (its workers' settings): the object that hosts
  // the session applies it, and its next push carries it to the row `owner` serves.
  const settings = await SELF.fetch(`https://worker/api/sessions/${id}/settings`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ workerModel: MODEL, workerThinkingLevel: "high" }),
  });

  expect(settings.status).toBe(200);
  await expect
    .poll(
      async () =>
        (await owner().sessions()).find((candidate) => candidate.id === id)?.workerThinkingLevel,
      { timeout: 20_000, interval: 200 },
    )
    .toBe("high");

  const listed = Schema.decodeUnknownSync(
    Schema.Struct({
      ok: Schema.Boolean,
      sessions: Schema.optional(
        Schema.Array(
          Schema.Struct({
            id: Schema.String,
            orchestrator: Schema.optional(Schema.Boolean),
            area: Schema.optional(Schema.String),
          }),
        ),
      ),
    }),
  )(
    await runInDurableObject(owner(), (agent) =>
      agent["answerSelfQuery"]({ action: "list_sessions", orchestrator: true }, readerConversation),
    ),
  );

  expect(listed.ok).toBe(true);
  expect(listed.sessions?.find((session) => session.id === id)).toMatchObject({
    orchestrator: true,
    area: "Own the public API in api/",
  });
  expect(listed.sessions?.some((session) => session.id === reader)).toBe(false);
}, 90_000);

it("spawns a worker into an object of its own and keeps ask_owner", async () => {
  await owner().setSessionObjects(false, undefined, { orchestrator: true });

  mockFetch(
    scripted([
      {
        call: {
          name: "spawn_task",
          arguments: () => ({ prompt: "Read the API's billing module", mode: "ask" }),
        },
      },
      {
        call: {
          name: "ask_owner",
          arguments: () => ({ question: "Should the API stay on one workspace?" }),
        },
      },
      { say: "Spawned, and asked" },
    ]),
  );

  const before = new Set(await keysOf("owner"));
  const id = started(await start({ orchestrator: true }));

  const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content: "Own the API", requestId: crypto.randomUUID() }),
  });

  expect(sent.status).toBe(202);

  // The worker it spawned: `owner` minted it a home of its own, and recorded this session as its
  // parent. Depth 0 is what got it created at all: `createChildForSessionObject` refuses a spawn
  // from a session that is not at the top of its tree, so a wrong depth is a refused spawn.
  await expect
    .poll(
      async () =>
        (await keysOf("owner")).filter(
          (key) => key.startsWith("home:") && !before.has(key) && key !== homeKey(id),
        ).length,
      { timeout: 30_000, interval: 200 },
    )
    .toBe(1);

  const childKey = (await keysOf("owner")).filter(
    (key) => key.startsWith("home:") && !before.has(key) && key !== homeKey(id),
  )[0];

  if (childKey === undefined) throw new Error("the spawn recorded no home for its worker");

  const child = asPublicId(childKey.slice("home:".length));

  expect(await stored("owner", homeKey(child))).toBe(sessionObjectNameOf(child));
  expect(await stored("owner", remoteParentKey(child))).toBe(id);

  const adopted = await runInDurableObject(objectFor(child), (agent) => agent["adopted"]);

  // The worker lives in an object of its own, as a spawned worker always does, and its adoption
  // names the orchestrator as its parent: nothing about it is hosted in `owner`.
  expect(adopted).toMatchObject({ publicId: child, kind: "worker", parentPublicId: id });
  expect(await stored("owner", `session:${child}`)).toBeUndefined();

  // ask_owner: the orchestrator is a top-level session, so the question is the owner's, and its
  // own object's row carries it — `owner` stores the row the object pushed.
  await expect
    .poll(
      async () => {
        const row = (await owner().sessions()).find((candidate) => candidate.id === id);

        return row?.attention?.reason === "question" ? row.attention.detail : "no question";
      },
      { timeout: 30_000, interval: 200 },
    )
    .toBe("Should the API stay on one workspace?");
}, 120_000);

it("follows the worker it spawned: a no-id session_turn wait watches it and wakes on its end", async () => {
  await owner().setSessionObjects(false, undefined, { orchestrator: true });

  // The model is keyed on which session is asking, never on request order: the orchestrator's prompt
  // carries the orchestrator section, a worker's does not.
  const woken: string[] = [];

  mockFetch(async (input, init) => {
    const body = new TextDecoder().decode(
      new Uint8Array(await new Response(init?.body).arrayBuffer()),
    );

    if (!body.includes("You are an orchestrator")) {
      // The worker's own first run: it answers a few seconds later, so the orchestrator registers its
      // wait while the worker is still running. A timer, not a promise resolved from the test: a
      // request that outlives its turn that way crashes the Workers runtime.
      await new Promise((resolve) => setTimeout(resolve, 3_000));

      return scripted([{ say: "Worker done" }])(input, init);
    }

    // How many tool results the orchestrator already has: none, the spawn's, then the wait's.
    const rounds = body.split("function_call_output").length - 1;

    if (rounds === 0)
      return scripted([
        {
          call: {
            name: "spawn_task",
            arguments: () => ({ prompt: "Do the tiny thing", mode: "ask" }),
          },
        },
      ])(input, init);

    if (rounds === 1)
      return scripted([
        { call: { name: "wait_for", arguments: () => ({ kind: "session_turn" }) } },
      ])(input, init);

    // The wake, and nothing else, carries a watched session's last message.
    if (body.includes("Last assistant message (tail):")) {
      woken.push(body.includes("Worker done") ? "woken with the worker's end" : "woken without it");

      return scripted([{ say: "Woken" }])(input, init);
    }

    // The turn that registered the wait ends with a short status line.
    return scripted([{ say: "Waiting" }])(input, init);
  });

  const id = started(await start({ orchestrator: true }));

  const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content: "Own the API", requestId: crypto.randomUUID() }),
  });

  expect(sent.status).toBe(202);

  /** The tool results the orchestrator's own transcript holds, newest last. */
  const results = async () => {
    const response = await SELF.fetch(`https://worker/api/sessions/${id}`, { headers });

    if (response.status !== 200) return [];

    const snapshot = Schema.decodeUnknownSync(Snapshot)(await response.json());

    return snapshot.entries
      .flatMap((entry) => entry.model ?? [])
      .filter((message) => message.role === "toolResult")
      .map((message) => ({
        tool: message.toolName ?? "",
        text: Schema.is(Schema.String)(message.content)
          ? message.content
          : message.content.map((block) => block.text ?? "").join(""),
      }));
  };

  // A wait with no session named watches this session's own children — the worker it just spawned,
  // which lives in an object of its own. It is not the "this session has none" refusal an empty
  // conversation-keyed registry would give.
  await expect
    .poll(
      async () => {
        const waited = (await results()).find((result) => result.tool === "wait_for");

        return waited === undefined ? "no wait yet" : waited.text;
      },
      { timeout: 30_000, interval: 100 },
    )
    .toContain("'s turn");

  const waited = (await results()).find((result) => result.tool === "wait_for");

  expect(waited?.text).not.toContain("this session has none");

  // Its end wakes the orchestrator, in its own object, through `owner`: the wake carries the
  // worker's last words, and the session carries on.
  await expect
    .poll(() => woken, { timeout: 30_000, interval: 100 })
    .toContain("woken with the worker's end");
  await expect.poll(async () => (await results()).length, { timeout: 30_000 }).toBe(2);
}, 120_000);

it("starts the worker it spawns on the orchestrator's worker model, not its own", async () => {
  await owner().setSessionObjects(false, undefined, { orchestrator: true });

  // Two catalogue models, so the model a request really ran on is in the request's own body: the
  // orchestrator started on `MODEL`, and the worker model its owner set is the other one.
  const workerModel = "gpt-6-sol";
  const askedLead: string[] = [];
  const askedWorker: string[] = [];

  mockFetch(async (input, init) => {
    const body = new TextDecoder().decode(
      new Uint8Array(await new Response(init?.body).arrayBuffer()),
    );

    // `mockFetch` answers a session's automatic title one-shot before this callback, so a title
    // request is never counted here: every request that reaches this point is one of the two runs.
    const model = /"model":"([^"]+)"/.exec(body)?.[1] ?? "no model in the request";

    if (!body.includes("You are an orchestrator")) {
      askedWorker.push(model);

      return scripted([{ say: "Worker done" }])(input, init);
    }

    askedLead.push(model);

    if (body.split("function_call_output").length - 1 === 0)
      return scripted([
        {
          call: {
            name: "spawn_task",
            arguments: () => ({ prompt: "Do the tiny thing", mode: "ask" }),
          },
        },
      ])(input, init);

    return scripted([{ say: "Spawned" }])(input, init);
  });

  const id = started(await start({ orchestrator: true, workerModel }));

  const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content: "Own the API", requestId: crypto.randomUUID() }),
  });

  expect(sent.status).toBe(202);

  // The worker the orchestrator spawned really ran…
  await expect
    .poll(() => askedWorker.length, { timeout: 30_000, interval: 100 })
    .toBeGreaterThan(0);

  // …and it ran on the worker model its owner set on the orchestrator, not on the orchestrator's own:
  // the setting being stored in `session-meta`, and returned by `/settings`, is not the same thing as
  // a child starting on it.
  expect(askedWorker).toEqual([workerModel]);
  expect(askedLead[0]).toBe(MODEL);
}, 120_000);

it("creates the chief of staff in owner with the web switch on", async () => {
  await switchWeb(true);

  // Its one creator, from the list path: called directly here so the test owns when it runs.
  const chief = await runInDurableObject(owner(), (agent) => agent["ensureChief"]());

  expect(chief).toBeDefined();

  const record = await stored<ChiefRecord>("owner", CHIEF_KEY);

  expect(record).toEqual(chief);
  // `owner` hosts it: `ensureChief` records the conversation it read back for it, and a session in
  // an object would have none — the sidebar would have no chief at all.
  expect(String(record?.session)).toHaveLength(12);
  expect(record?.conversation).toBeDefined();
  expect(await stored("owner", `session:${record?.session}`)).toBe(record?.conversation);
  expect(await stored("owner", homeKey(String(record?.session)))).toBeUndefined();
}, 60_000);

it("joins the workspace a web session created, and one an owner-hosted session created", async () => {
  await switchWeb(true);

  const first = await start({
    workspace: { repository: "octo/app", ref: "main", networkHosts: ["example.com"] },
  });

  const firstId = started(first);

  const workspaceId = createdSession(first).workspaceId;

  const spies = await countStorage();
  const joined = started(await start({ workspaceId }));

  // The same workspace, inherited from the record the first start wrote: no `workspace:` record is
  // created, and no source record is rewritten.
  expect(joined).not.toBe(firstId);
  expect(
    await stored<SessionMetadata>(
      sessionObjectNameOf(joined),
      metaKey(await adoptedConversation(sessionObjectNameOf(joined))),
    ),
  ).toMatchObject({ workspaceId });
  expect(await workspaceOf(sessionObjectNameOf(joined))).toMatchObject({
    config: {
      repository: "octo/app",
      ref: "main",
      networkHosts: ["example.com"],
      branch: `dolly/session-${joined}`,
    },
  });
  expect(writesOf(spies).flat()).not.toContain(`workspace:${workspaceId}`);
  expect(writesOf(spies).flat()).not.toContain(`workspace-source:${workspaceId}`);

  // A workspace an `owner`-hosted session created is found the way main finds it, by a web start.
  await switchWeb(false);

  const local = await start({ workspace: { repository: "octo/local" } });
  const localWorkspace = createdSession(local).workspaceId;

  await switchWeb(true);

  const fromLocal = started(await start({ workspaceId: localWorkspace }));

  expect(await workspaceOf(sessionObjectNameOf(fromLocal))).toMatchObject({
    config: { repository: "octo/local" },
  });
}, 90_000);

it("refuses an unknown workspace before it claims anything", async () => {
  await switchWeb(true);

  const spies = await countStorage();
  const answered = await start({ workspaceId: crypto.randomUUID() });

  expect(answered.status).toBe(409);
  expect(answered.body).toEqual({ error: "Workspace not found" });
  // Nothing was written, and nothing was claimed: the refusal is the local start's own.
  expect(spies.put.mock.calls).toEqual([]);
  expect(spies.delete.mock.calls).toEqual([]);
  expect(
    spies.get.mock.calls
      .map(getKeys)
      .filter((read) => read.some((key) => key.startsWith("create:"))),
  ).toEqual([]);
}, 60_000);

it("warms the checkout only after the session is published", async () => {
  await switchWeb(true);

  // The container is never asked: the session object's warm RPC is what this test is about, and the
  // sandbox's own preparation needs Docker.
  vi.spyOn(Sandbox.prototype, "warm").mockResolvedValue({ queued: true });

  const begin = vi.spyOn(Agent.prototype, "begin");
  const published = vi.spyOn(Agent.prototype, "published");
  const prewarm = vi.spyOn(Agent.prototype, "prewarmWorkspace");

  const id = started(await start({ workspace: { repository: "octo/app" } }));

  await expect.poll(() => prewarm.mock.calls.length, { timeout: 20_000 }).toBe(1);

  expect(published.mock.calls.length).toBe(1);
  expect(begin.mock.calls.length).toBe(1);
  expect(prewarm.mock.invocationCallOrder[0]).toBeGreaterThan(
    published.mock.invocationCallOrder[0]!,
  );
  expect(prewarm.mock.invocationCallOrder[0]).toBeGreaterThan(begin.mock.invocationCallOrder[0]!);
  // It asked the object that hosts the session, by the id it had just answered with.
  expect(id).toHaveLength(16);
}, 60_000);

/** The scripted model: one answer, so a session's first prompt settles. */
function fakeProvider(input: RequestInfo | URL) {
  const url = new URL(input instanceof Request ? input.url : String(input));

  if (url.hostname !== "api.openai.com") return Response.json({});

  const item = {
    type: "message",
    id: "msg_web_start",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "Hello from the session", annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_web_start", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_web_start",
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
