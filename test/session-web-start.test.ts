import { env } from "cloudflare:workers";
import {
  SELF,
  abortAllDurableObjects,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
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

const ACCESS = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const REFRESH = "test-refresh";

const MODEL = "gpt-6-luna";

const START_FIELDS = ["autoFallback", "id", "model", "speed", "thinkingLevel", "workspaceId"];

const owner = () => env.AGENT.getByName("owner");

function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

function keysOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);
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

function writesOf(spies: { put: { mock: { calls: readonly unknown[][] } } }): string[][] {
  return spies.put.mock.calls.map((call) => putKeys(call).sort());
}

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

const StartAnswer = Schema.Union([StartedSession, Schema.Struct({ error: Schema.String })]);

type StartAnswer = typeof StartAnswer.Type;

function createdSession(answered: { status: number; body: StartAnswer }) {
  if (answered.status !== 201 || !("id" in answered.body))
    throw new Error(`the start was refused: ${JSON.stringify(answered.body)}`);

  return answered.body;
}

function started(answered: { status: number; body: StartAnswer }): PublicSessionId {
  const { id } = createdSession(answered);

  // SAFETY: `id` is the public id the start minted, which `PublicSessionId` is the branded form of.
  return id as PublicSessionId;
}

function conversationId(id: string | number): ConversationId {
  // SAFETY: `session:<public id>` stores the Pi conversation id `owner` created for it, and a
  // session object's adoption record names its own conversation: both are conversation ids.
  return Number(id) as ConversationId;
}

const metaKey = (conversation: string | number) => sessionMetadataKey(conversationId(conversation));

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

const objectFor = (publicId: PublicSessionId) => env.AGENT.getByName(sessionObjectNameOf(publicId));

function adoptedConversation(name: string): Promise<number> {
  return runInDurableObject(env.AGENT.getByName(name), (agent) => {
    const conversation = agent["adopted"]?.conversation;

    if (conversation === undefined) throw new Error(`${name} adopted no conversation`);

    return conversation;
  });
}

function workspaceOf(name: string): Promise<WorkspaceState | undefined> {
  return runInDurableObject(env.AGENT.getByName(name), (agent) => {
    const conversation = agent["adopted"]?.conversation;

    if (conversation === undefined) throw new Error(`${name} adopted no conversation`);

    return agent["harness"].snapshot(ConversationWorkspace, conversation, BACKGROUND_CONTEXT);
  });
}

async function switchWeb(on: boolean) {
  await owner().setSessionObjects(false, undefined, { web: on });
}

async function connectOpenAI() {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("credential:openai", {
      type: "oauth",
      access: ACCESS,
      refresh: REFRESH,

      expires: Date.now() + 30 * 86_400_000,
    }),
  );
}

beforeEach(async () => {
  await signIn();
  await connectOpenAI();

  mockFetch(async () => Response.json({}));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("with the switch off, a start writes exactly what main writes, in main's order", async () => {
  await owner().hasHomes();

  const spies = await countStorage();

  const answered = await start({ requestId: crypto.randomUUID() });
  const id = started(answered);

  expect(id).toHaveLength(12);
  expect(Object.keys(answered.body).sort()).toEqual(START_FIELDS);
  expect(createdSession(answered).model).toBe(MODEL);

  const conversation = await conversationOf("owner", id);

  expect(writesOf(spies)).toEqual(
    mainWrites(id, conversation, createdSession(answered).workspaceId),
  );

  const keys = await keysOf("owner");

  for (const key of keys)
    expect(
      key.startsWith("create:") || key.startsWith("create-open:") || key.startsWith("home:"),
    ).toBe(false);

  expect(keys).not.toContain(sessionOriginKey(id));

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

async function conversationOf(name: string, id: PublicSessionId) {
  const conversation = await stored<string>(name, `session:${id}`);

  if (conversation === undefined) throw new Error(`${name} hosts no session ${id}`);

  return conversation;
}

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

  expect(first).not.toBe(second);
  expect(await stored("owner", `session:${first}`)).toBeDefined();
  expect(await stored("owner", `session:${second}`)).toBeDefined();
}, 60_000);

it("starts in owner when the session-objects setting cannot be read", async () => {
  await runInDurableObject(owner(), (_, state) => {
    const read = state.storage.get.bind(state.storage);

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

  expect(id).toHaveLength(16);
  expect(Object.keys(answered.body).sort()).toEqual(START_FIELDS);
  expect(createdSession(answered).model).toBe(MODEL);
  expect(createdSession(answered).workspaceId).toMatch(/^[0-9a-f-]{36}$/);

  const home = sessionObjectNameOf(id);
  const conversation = await adoptedConversation(home);
  const workspaceId = createdSession(answered).workspaceId;

  expect(
    await stored<{ kind?: string; publicId: string }>(home, "session-home:adopted"),
  ).toMatchObject({ publicId: id, kind: "web" });

  expect(await stored<SessionMetadata>(home, metaKey(conversation))).toEqual({
    createdAt: expect.any(Number),
    workspaceId,
    speed: "standard",
    autoFallback: true,
  });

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

  expect(await stored("owner", `workspace-source:${workspaceId}`)).toEqual({
    repository: "octo/app",
    ref: "HEAD",
    networkHosts: [],
  });
  expect(await workspaceOf(home)).toMatchObject({
    config: { repository: "octo/app", ref: "HEAD", branch: `dolly/session-${id}` },
  });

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

  const local = await start(worker);
  const localId = started(local);

  expect(local.body).toMatchObject(worker);

  await switchWeb(true);

  const web = await start({ ...worker, workspace: { repository: "octo/app" } });
  const id = started(web);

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

  const held = vi.spyOn(Agent.prototype, "sessionFacts").mockResolvedValue({ stored: false });
  const spies = await countStorage();

  const answered = await start({ requestId, workspace: { repository: "octo/app" } });
  const id = started(answered);
  const workspaceId = createdSession(answered).workspaceId;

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

  expect(await stored<{ searchShard?: string }>("owner", `create:${requestId}`)).toMatchObject({
    searchShard: "search-1",
  });
  expect((await keysOf("owner")).filter((key) => key.startsWith("workspace-source:"))).toEqual([
    `workspace-source:${workspaceId}`,
  ]);

  expect(await owner().remoteFact(id)).toBeUndefined();
  expect(await stored("owner", sessionDirKey(id))).toBeUndefined();
  expect((await owner().sessions()).find((row) => row.id === id)).toBeUndefined();

  held.mockRestore();

  await runInDurableObject(objectFor(id), (agent) => agent["flushRemoteFacts"]());

  await expect.poll(() => owner().remoteFact(id), { timeout: 20_000, interval: 100 }).toBeDefined();

  expect(await stored("owner", sessionDirKey(id))).toMatchObject({
    kind: "web",
    home: objectFor(id).name,
  });

  expect((await keysOf("owner")).filter((key) => key.startsWith("workspace-source:"))).toEqual([
    `workspace-source:${workspaceId}`,
  ]);
}, 60_000);

it("reads model access once for a homed web start", async () => {
  await switchWeb(true);
  vi.spyOn(Agent.prototype, "sessionFacts").mockResolvedValue({ stored: false });

  const spies = await countStorage();

  expect(started(await start({ requestId: crypto.randomUUID() }))).toHaveLength(16);
  expect(
    spies.get.mock.calls.flatMap(getKeys).filter((key) => key === "credential:openai"),
  ).toHaveLength(1);
});

it("arms the same web claim deadline once", async () => {
  await switchWeb(true);
  vi.spyOn(Agent.prototype, "sessionFacts").mockResolvedValue({ stored: false });

  const alarm = await runInDurableObject(owner(), (_, state) =>
    vi.spyOn(state.storage, "setAlarm"),
  );

  const at = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(at);

  try {
    expect(started(await start({ requestId: crypto.randomUUID() }))).toHaveLength(16);
    expect(alarm.mock.calls).toHaveLength(1);
    expect(await runInDurableObject(owner(), (_, state) => state.storage.getAlarm())).toBe(
      at + 30_000,
    );
  } finally {
    clock.mockRestore();
    alarm.mockRestore();
  }
});

it("does not write homes:any again after a claim survives eviction", async () => {
  await switchWeb(true);
  vi.spyOn(Agent.prototype, "sessionFacts").mockResolvedValue({ stored: false });
  vi.spyOn(Agent.prototype, "adopt").mockRejectedValueOnce(new Error("adoption interrupted"));

  const requestId = crypto.randomUUID();
  expect((await start({ requestId })).status).toBeGreaterThanOrEqual(500);
  expect(await stored("owner", "homes:any")).toBe(true);
  await abortAllDurableObjects();

  const spies = await countStorage();
  expect(started(await start({ requestId }))).toHaveLength(16);
  expect(started(await start({ requestId: crypto.randomUUID() }))).toHaveLength(16);
  expect(writesOf(spies).flat()).not.toContain("homes:any");
});

it("fires a scheduled follow-up once on a homed web session after eviction", async () => {
  await switchWeb(true);
  mockFetch(scripted([{ say: "Follow-up complete" }]));

  const id = started(await start({ requestId: crypto.randomUUID() }));
  const path = `https://worker/api/sessions/${id}`;
  const when = Date.now() + 3 * 60_000;

  const request = await SELF.fetch(`${path}/scheduled`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      content: "Run the scheduled follow-up",
      at: new Date(when).toISOString(),
      requestId: crypto.randomUUID(),
    }),
  });

  expect(request.status).toBe(201);
  await abortAllDurableObjects();
  vi.spyOn(Date, "now").mockReturnValue(when + 1_000);
  expect(await runDurableObjectAlarm(objectFor(id))).toBe(true);

  const transcript = async () => (await SELF.fetch(path, { headers })).text();
  await expect.poll(transcript, { timeout: 10_000 }).toContain("Follow-up complete");

  await abortAllDurableObjects();
  await runDurableObjectAlarm(objectFor(id));
  const body = await transcript();
  expect(body.match(/Run the scheduled follow-up/g)).toHaveLength(1);
  expect(body.match(/Follow-up complete/g)).toHaveLength(1);
  expect(await (await SELF.fetch(`${path}/scheduled`, { headers })).json()).toMatchObject({
    scheduled: [],
  });
}, 30_000);

it("routes a web-started session's page work through its own object", async () => {
  await switchWeb(true);

  const id = started(await start({ workspace: { repository: "octo/app" } }));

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

  for (const path of ["", "/history?through=999999", "/prompts?through=999999"])
    expect((await SELF.fetch(`https://worker/api/sessions/${id}${path}`, { headers })).status).toBe(
      200,
    );

  const stream = await SELF.fetch(`https://worker/api/sessions/${id}/events`, {
    headers: { ...headers, Upgrade: "websocket", Origin: "https://worker" },
  });

  expect(stream.status).toBe(101);

  const frames: string[] = [];

  stream.webSocket!.addEventListener("message", (event) => frames.push(String(event.data)));
  stream.webSocket!.accept();

  await expect.poll(() => frames.length).toBeGreaterThan(0);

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

  await expect
    .poll(() => owner().remoteFact(first), { timeout: 20_000, interval: 100 })
    .toBeDefined();
  await new Promise((resolve) => setTimeout(resolve, 1_000));

  const prewarm = vi.spyOn(Agent.prototype, "prewarmWorkspace");
  const spies = await countStorage();
  const repeated = await start(body);

  expect(started(repeated)).toBe(first);

  expect(prewarm).not.toHaveBeenCalled();

  expect(repeated.body).toEqual(answered.body);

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

  vi.spyOn(Agent.prototype, "adopt").mockRejectedValueOnce(new Error("the object never answered"));

  const died = await start(body);

  expect(died.status).toBeGreaterThanOrEqual(500);
  expect((await keysOf("owner")).filter((key) => key.startsWith("home:"))).toHaveLength(1);

  const retried = await start(body);
  const id = started(retried);
  const workspaceId = createdSession(retried).workspaceId;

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

  const joined = started(await start({ workspaceId }));

  expect(await workspaceOf(sessionObjectNameOf(joined))).toMatchObject({
    config: { repository: "octo/app" },
  });
}, 90_000);

it("a creation finished by owner's own repair leaves a workspace a later session joins", async () => {
  await switchWeb(true);

  const requestId = crypto.randomUUID();
  const body = { requestId, workspace: { repository: "octo/app" } };

  vi.spyOn(Agent.prototype, "adopt").mockRejectedValueOnce(new Error("the object never answered"));

  expect((await start(body)).status).toBeGreaterThanOrEqual(500);

  const claim = await stored<{ publicId: string; workspaceId: string }>(
    "owner",
    `create:${requestId}`,
  );

  if (claim === undefined) throw new Error("the claim put wrote no claim");

  expect(await owner().remoteFact(claim.publicId)).toBeUndefined();
  expect((await keysOf("owner")).filter((key) => key.startsWith("workspace-source:"))).toEqual([
    `workspace-source:${claim.workspaceId}`,
  ]);

  await runInDurableObject(owner(), (agent) => agent["repairWebCreations"]());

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

  await owner().hasHomes();

  const spies = await countStorage();

  const answered = await start({ orchestrator: true });
  const id = started(answered);
  const conversation = await conversationOf("owner", id);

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

  expect((await keysOf("owner")).filter((key) => key.startsWith("create:"))).toEqual([]);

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
  await owner().setSessionObjects(false, undefined, { orchestrator: true });

  const requestId = crypto.randomUUID();

  const answered = await start({
    requestId,
    orchestrator: true,
    workspace: { repository: "octo/app" },

    workerModel: MODEL,
    workerThinkingLevel: "high",
  });

  const id = started(answered);
  const home = sessionObjectNameOf(id);
  const workspaceId = createdSession(answered).workspaceId;

  expect(id).toHaveLength(16);
  expect(Object.keys(answered.body).sort()).toEqual(
    [...START_FIELDS, "workerModel", "workerThinkingLevel"].sort(),
  );

  const conversation = await adoptedConversation(home);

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

  expect(await stored<SessionMetadata>(home, metaKey(conversation))).toEqual({
    createdAt: expect.any(Number),
    workspaceId,
    speed: "standard",
    autoFallback: true,
    orchestrator: true,
    scopeDescription: "",
    workerModel: MODEL,
    workerThinkingLevel: "high",
  });

  const keys = await keysOf("owner");

  expect(keys).not.toContain(`session:${id}`);
  expect(keys).not.toContain(`session-meta:${conversation}`);
  expect(keys).not.toContain(`session-alias:${conversation}`);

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

  expect(started(await start({}))).toHaveLength(12);

  const repeated = await start({
    requestId,
    orchestrator: true,
    workerModel: MODEL,
    workerThinkingLevel: "high",
  });

  expect(started(repeated)).toBe(id);
  expect(repeated.body).toEqual(answered.body);
}, 90_000);

it("briefs an orchestrator in its own object, and lists it by its explicit scope", async () => {
  await owner().setSessionObjects(false, undefined, { orchestrator: true });

  const bodies: string[] = [];

  mockFetch(async (input, init) => {
    bodies.push(new TextDecoder().decode(await new Response(init?.body).arrayBuffer()));

    return scripted([{ say: "Ready" }])(input, init);
  });

  const id = started(
    await start({ orchestrator: true, scopeDescription: "Own the public API in api/" }),
  );

  const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      content: "Review the first open change",
      requestId: crypto.randomUUID(),
    }),
  });

  expect(sent.status).toBe(202);
  await expect.poll(() => bodies.length, { timeout: 30_000, interval: 100 }).toBeGreaterThan(0);

  expect(bodies[0]).toContain("You are an orchestrator");
  expect(bodies[0]).toContain("Coordinate, don't investigate.");

  await expect
    .poll(
      async () => {
        const row = (await owner().sessions()).find((candidate) => candidate.id === id);

        return row === undefined
          ? "no row"
          : JSON.stringify([row.orchestrator, row.scopeDescription]);
      },
      { timeout: 20_000, interval: 200 },
    )
    .toBe(JSON.stringify([true, "Own the public API in api/"]));

  const reader = started(await start({}));
  const readerConversation = conversationId(await conversationOf("owner", reader));

  expect(reader).toHaveLength(12);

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
            scopeDescription: Schema.optional(Schema.String),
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
  const lead = listed.sessions?.find((session) => session.id === id);

  expect(lead).toMatchObject({
    orchestrator: true,
    scopeDescription: "Own the public API in api/",
  });
  expect(lead?.area).toBeUndefined();
  expect(listed.sessions?.some((session) => session.id === reader)).toBe(false);
}, 90_000);

it("replays a worker claim without identical writes, while repairing begin", async () => {
  await switchWeb(true);
  const parentPublicId = started(await start());
  const requestId = crypto.randomUUID();

  const retry = () =>
    owner().createChildForSessionObject({
      requestId,
      spawnKey: requestId,
      parentPublicId,
      model: MODEL,
      prompt: "Check the ACME API",
      contentDigest: "same-content",
      mode: "ask",
      depth: 0,
      workspace: { checkout: { kind: "none" }, keepsAskOwner: false, start: {}, title: "ACME" },
    });

  mockFetch(scripted([{ say: "Worker repaired" }]));
  vi.spyOn(Agent.prototype, "sessionFacts").mockResolvedValue({ stored: false });

  const begin = vi
    .spyOn(Agent.prototype, "begin")
    .mockResolvedValueOnce({ error: "begin interrupted" });

  const adopt = vi.spyOn(Agent.prototype, "adopt");
  const initial = await countStorage();
  await expect(retry()).resolves.toEqual({ error: "begin interrupted" });
  const first = adopt.mock.calls[0]?.[0];

  if (first?.spawnInstructionGrant === undefined) throw new Error("No worker grant at creation");
  expect(writesOf(initial)).toEqual([
    [
      `child-branch:${first.publicId}`,
      remoteParentKey(first.publicId),
      homeKey(first.publicId),
      `spawn:${parentPublicId}:${requestId}`,
    ],
  ]);
  await abortAllDurableObjects();
  const spies = await countStorage();
  const answered = await retry();

  expect(answered).toMatchObject({ publicId: expect.any(String) });
  expect(begin).toHaveBeenCalledTimes(2);
  expect(
    writesOf(spies)
      .flat()
      .filter((key) => /^(spawn:|home:|child-parent:|child-branch:)/.test(key)),
  ).toEqual([]);

  if (!("publicId" in answered)) throw new Error("Worker replay did not return its public ID");

  const key = homeKey(answered.publicId);
  await runInDurableObject(owner(), (_, state) => state.storage.put(key, "incorrect-home"));
  spies.put.mockClear();

  expect(await retry()).toEqual(answered);
  expect(await stored("owner", key)).toBe(sessionObjectNameOf(answered.publicId));
  expect(
    writesOf(spies)
      .flat()
      .filter((key) => /^(spawn:|home:|child-parent:|child-branch:)/.test(key)),
  ).toEqual([key]);
});

it("spawns a worker into an object of its own and keeps ask_owner", async () => {
  await owner().setSessionObjects(false, undefined, { orchestrator: true });

  const orchestrator = scripted([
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
  ]);

  const worker = scripted([{ say: "Read the billing module" }]);

  mockFetch(async (input, init) => {
    const body = await new Response(init?.body).text();

    return (body.includes("You are an orchestrator") ? orchestrator : worker)(input, init);
  });

  const before = new Set(await keysOf("owner"));
  const id = started(await start({ orchestrator: true }));

  const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content: "Own the API", requestId: crypto.randomUUID() }),
  });

  expect(sent.status).toBe(202);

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

  expect(adopted).toMatchObject({ publicId: child, kind: "worker", parentPublicId: id });
  expect(await stored("owner", `session:${child}`)).toBeUndefined();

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

  const woken: string[] = [];

  mockFetch(async (input, init) => {
    const body = new TextDecoder().decode(
      new Uint8Array(await new Response(init?.body).arrayBuffer()),
    );

    if (!body.includes("You are an orchestrator")) {
      await new Promise((resolve) => setTimeout(resolve, 3_000));

      return scripted([{ say: "Worker done" }])(input, init);
    }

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

    if (body.includes("Last assistant message (tail):")) {
      woken.push(body.includes("Worker done") ? "woken with the worker's end" : "woken without it");

      return scripted([{ say: "Woken" }])(input, init);
    }

    return scripted([{ say: "Waiting" }])(input, init);
  });

  const id = started(await start({ orchestrator: true }));

  const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content: "Own the API", requestId: crypto.randomUUID() }),
  });

  expect(sent.status).toBe(202);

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

  await expect
    .poll(() => woken, { timeout: 30_000, interval: 100 })
    .toContain("woken with the worker's end");
  await expect.poll(async () => (await results()).length, { timeout: 30_000 }).toBe(2);
}, 120_000);

it("starts the worker it spawns on the orchestrator's worker model, not its own", async () => {
  await owner().setSessionObjects(false, undefined, { orchestrator: true });

  const workerModel = "gpt-6-sol";
  const askedLead: string[] = [];
  const askedWorker: string[] = [];

  mockFetch(async (input, init) => {
    const body = new TextDecoder().decode(
      new Uint8Array(await new Response(init?.body).arrayBuffer()),
    );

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

  await expect
    .poll(() => askedWorker.length, { timeout: 30_000, interval: 100 })
    .toBeGreaterThan(0);

  expect(askedWorker).toEqual([workerModel]);
  expect(askedLead[0]).toBe(MODEL);
}, 120_000);

it("creates the chief of staff in owner with the web switch on", async () => {
  await switchWeb(true);

  const chief = await runInDurableObject(owner(), (agent) => agent["ensureChief"]());

  expect(chief).toBeDefined();

  const record = await stored<ChiefRecord>("owner", CHIEF_KEY);

  expect(record).toEqual(chief);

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

  expect(id).toHaveLength(16);
}, 60_000);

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
