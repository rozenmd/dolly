import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { abortAllDurableObjects, reset, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { mockFetch } from "./titles";
import { asPublicId, sessionObjectNameOf } from "./session-id";
import { sessionMetadataKey, type SessionMetadata } from "../src/model-defaults";
import { sessionOriginKey } from "../src/session-origin";
import { homeKey } from "../src/session-home";
import { remoteFactsKey, type SessionFacts } from "../src/session-facts";
import type { SessionListCounts } from "../src/session-list";
import { mintObjectSessionId, type PublicSessionId } from "../src/session-id";
import { Agent } from "../src/agent";
import { normalizeEffort } from "../src/model-capabilities";
import { Children } from "../src/coordination";
import { headers, signIn } from "./session";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const MODEL = "gpt-6-luna";

const owner = () => env.AGENT.getByName("owner");

function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_parentless",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_parentless", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_parentless",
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

async function spawnFrom(object: DurableObjectStub<Agent>, parent: string, content: string) {
  const spawned = await object.spawnChild(parent, { content, requestId: crypto.randomUUID() });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return asPublicId(spawned.id);
}

function depthOf(name: string) {
  return stored<number>(name, "session-home:depth");
}

function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

function conversationOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) => agent["adopted"]?.conversation);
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

type WebStart = {
  speed?: "standard" | "fast" | "ultrafast";
  autoFallback?: boolean;
  thinkingLevel?: string;

  orchestrator?: boolean;
  scopeDescription?: string;
};

async function createWebSession(extra: WebStart = {}) {
  const answered = await owner().createWebSession({
    model: MODEL,
    workspace: { repository: "octo/app" },
    ...extra,
  });

  if ("error" in answered) throw new Error(`owner refused the web creation: ${answered.error}`);

  // SAFETY: every id this path mints is an object session id (mintObjectSessionId).
  return answered.publicId as PublicSessionId;
}

async function pushed(publicId: PublicSessionId) {
  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 20_000 })
    .toBe(true);

  return await owner().remoteFact(publicId);
}

async function listed(publicId: string) {
  return (await owner().sessions()).find((row) => row.id === publicId);
}

async function routeRow(publicId: string) {
  const response = await SELF.fetch(`https://worker/api/sessions/${publicId}/row`, { headers });

  expect(response.status).toBe(200);

  return await response.json<{ id: string; workspaceId?: string; parentId?: string }>();
}

async function page(scope: string) {
  const response = await SELF.fetch(`https://worker/api/sessions?scope=${scope}`, { headers });

  expect(response.status).toBe(200);

  // SAFETY: the route writes its own counts as JSON in that header (`X-Dolly-Counts`), and its own
  // roll-up is exactly `SessionListCounts`.
  const counts = JSON.parse(response.headers.get("X-Dolly-Counts") ?? "{}") as SessionListCounts;

  return {
    rows: await response.json<{ id: string; pinnedAt?: number; workspaceId?: string }[]>(),
    counts,
    pinned: Number(response.headers.get("X-Dolly-Pinned") ?? "0"),
  };
}

async function seedLocalSession() {
  return await runInDurableObject(owner(), async (agent) => {
    const conversation = await agent["harness"].commit(
      (tx) => tx.createConversation({ ownership: { kind: "ownerless" } }),
      BACKGROUND_CONTEXT,
    );

    await agent["harness"].commit(async (tx) => {
      await tx.appendEntry(conversation.id, {
        kind: "pi.input",
        model: [{ role: "user", content: "Local session", timestamp: 1 }],
      });
    }, BACKGROUND_CONTEXT);

    return String(conversation.id);
  });
}

async function choose(id: string, patch: { pinned: boolean }) {
  const response = await SELF.fetch(`https://worker/api/sessions/${id}`, {
    method: "PUT",
    body: JSON.stringify(patch),
    headers: { ...headers, "Content-Type": "application/json" },
  });

  expect(response.status).toBe(200);

  return await response.json<{ pinned?: boolean; pinnedAt?: number }>();
}

beforeEach(async () => {
  await reset();
  await signIn();
  await connectOpenAI();
  await switchWebOn();

  mockFetch(async () => answer("Noted"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("keeps a parentless web session's own workspace on every row it serves", async () => {
  const publicId = await createWebSession();
  const home = sessionObjectNameOf(publicId);
  const conversation = await conversationOf(home);

  expect(conversation).toBeDefined();

  // SAFETY: a session object's adopted conversation is a Pi conversation id.
  const metadata = await stored<SessionMetadata>(home, sessionMetadataKey(conversation!));

  expect(metadata?.workspaceId).toEqual(expect.any(String));

  const pushedFacts = await pushed(publicId);

  expect(pushedFacts?.row.workspaceId).toBe(metadata?.workspaceId);
  expect(await stored("owner", sessionOriginKey(publicId))).toMatchObject({ kind: "web" });
  expect(pushedFacts?.ownWorkspace).toBe(true);

  const facts = await stored<SessionFacts>("owner", remoteFactsKey(publicId));

  expect(facts?.row.workspaceId).toBe(metadata?.workspaceId);

  const live = await listed(publicId);

  expect(live).toMatchObject({ id: publicId, workspaceId: metadata?.workspaceId });
  expect(live?.parentId).toBeUndefined();

  const active = await page("active");

  expect(active.rows.find((row) => row.id === publicId)?.workspaceId).toBe(metadata?.workspaceId);

  const route = await routeRow(publicId);
  const fromOwner = await owner().remoteSessionRow(publicId);

  const fromObject = await runInDurableObject(env.AGENT.getByName(home), (agent) =>
    agent.sessionRow(publicId),
  );

  expect(route.workspaceId).toBe(metadata?.workspaceId);
  expect(fromOwner?.workspaceId).toBe(metadata?.workspaceId);
  expect(fromObject?.workspaceId).toBe(metadata?.workspaceId);
  expect(fromObject).toEqual(fromOwner);
  expect(route).toEqual(JSON.parse(JSON.stringify(fromOwner)));
}, 40_000);

it("groups a worker of a parentless session in its workspace, and answers its route the same row", async () => {
  const parent = await createWebSession();
  const parentFacts = await pushed(parent);
  const workspace = parentFacts?.row.workspaceId;

  expect(workspace).toEqual(expect.any(String));

  const worker = await spawnFrom(
    env.AGENT.getByName(sessionObjectNameOf(parent)),
    parent,
    "A worker",
  );

  const pushedWorker = await pushed(worker);

  expect(Object.hasOwn(pushedWorker ?? {}, "ownWorkspace")).toBe(false);
  expect(pushedWorker?.row.workspaceId).not.toBe(workspace);

  const live = await listed(worker);

  expect(live).toMatchObject({ id: worker, parentId: parent, workspaceId: workspace });
  expect(live?.workspaceId).not.toBe(pushedWorker?.row.workspaceId);

  const active = await page("active");

  expect(active.rows.find((row) => row.id === worker)).toMatchObject({
    parentId: parent,
    workspaceId: workspace,
  });
  expect(active.rows.find((row) => row.id === parent)?.workspaceId).toBe(workspace);

  const route = await routeRow(worker);
  const fromOwner = await owner().remoteSessionRow(worker);

  expect(route.workspaceId).toBe(workspace);
  expect(route.parentId).toBe(parent);
  expect(fromOwner).toMatchObject({ id: worker, parentId: parent, workspaceId: workspace });
  expect(route).toEqual(JSON.parse(JSON.stringify(fromOwner)));
}, 60_000);

it("spawns a worker from a parentless session, lets it spawn one, and refuses the next", async () => {
  const parent = await createWebSession();

  await pushed(parent);

  expect(await depthOf(sessionObjectNameOf(parent))).toBeUndefined();

  const worker = await spawnFrom(
    env.AGENT.getByName(sessionObjectNameOf(parent)),
    parent,
    "One level down",
  );

  expect(await depthOf(sessionObjectNameOf(worker))).toBe(1);

  const grandchild = await spawnFrom(
    env.AGENT.getByName(sessionObjectNameOf(worker)),
    worker,
    "Two levels down",
  );

  expect(await depthOf(sessionObjectNameOf(grandchild))).toBe(2);

  const refused = await env.AGENT.getByName(sessionObjectNameOf(grandchild)).spawnChild(
    grandchild,
    { content: "One level too far", requestId: crypto.randomUUID() },
  );

  expect(refused).toMatchObject({ error: expect.stringContaining("2 spawn hops") });
}, 60_000);

it("keeps a parentless session out of the worker inheritance its own workers get", async () => {
  const parent = await createWebSession({
    speed: "fast",
    autoFallback: false,
    thinkingLevel: "off",
  });

  await pushed(parent);

  const conversation = await conversationOf(sessionObjectNameOf(parent));

  const parentMeta = await stored<SessionMetadata>(
    sessionObjectNameOf(parent),
    sessionMetadataKey(conversation!),
  );

  expect(parentMeta).toMatchObject({ speed: "fast", autoFallback: false });
  expect(await effortOf(sessionObjectNameOf(parent))).toBe("off");

  const worker = await spawnFrom(
    env.AGENT.getByName(sessionObjectNameOf(parent)),
    parent,
    "At the defaults",
  );

  const workerConversation = await conversationOf(sessionObjectNameOf(worker));

  // SAFETY: a session object's adopted conversation is a Pi conversation id.
  const workerMeta = await stored<SessionMetadata>(
    sessionObjectNameOf(worker),
    sessionMetadataKey(workerConversation!),
  );

  expect(workerMeta?.spawned).toBe(true);
  expect(workerMeta?.speed).toBeUndefined();
  expect(workerMeta?.autoFallback).toBeUndefined();

  expect(await effortOf(sessionObjectNameOf(worker))).toBe(normalizeEffort(MODEL, undefined));
}, 60_000);

it("refuses a root that claims one hop out, and only accepts the depth its records settle", async () => {
  const parent = await createWebSession();

  await pushed(parent);

  const claimed = await owner().createChildForSessionObject({
    spawnKey: crypto.randomUUID(),
    parentPublicId: parent,
    model: `openai/${MODEL}`,
    prompt: "One hop too deep",
    requestId: crypto.randomUUID(),
    workspace: {
      checkout: { kind: "none" as const },
      keepsAskOwner: false,
      start: {},
      title: "One hop too deep",
    },
    mode: "code",
    depth: 1,
  });

  expect(claimed).toMatchObject({
    error: expect.stringContaining("is recorded at 0"),
  });

  expect(
    await runInDurableObject(owner(), async (_, state) => [
      ...(await state.storage.list({ prefix: `spawn:${parent}:` })).keys(),
    ]),
  ).toEqual([]);

  const child = await spawnFrom(
    env.AGENT.getByName(sessionObjectNameOf(parent)),
    parent,
    "At the top",
  );

  expect(await depthOf(sessionObjectNameOf(child))).toBe(1);
}, 60_000);

it("stops answering a parent's id once that parent's own push lands, even if a row was read before it", async () => {
  const parent = await createWebSession();
  const facts = await pushed(parent);
  const workspace = facts?.row.workspaceId;

  expect(workspace).toEqual(expect.any(String));

  const worker = await spawnFrom(
    env.AGENT.getByName(sessionObjectNameOf(parent)),
    parent,
    "Read early",
  );

  await pushed(worker);

  await runInDurableObject(owner(), (_, state) => state.storage.delete(remoteFactsKey(parent)));

  expect((await routeRow(worker)).workspaceId).toBe(parent);

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(remoteFactsKey(parent), facts!),
  );

  expect((await routeRow(worker)).workspaceId).toBe(workspace);
  expect((await listed(worker))?.workspaceId).toBe(workspace);
}, 60_000);

function effortOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${name} hosts no session`);

    const conversation = await agent["harness"].conversation(
      adopted.conversation,
      BACKGROUND_CONTEXT,
    );

    if (!conversation) throw new Error("the adopted conversation is gone");

    return (await conversation.agent(BACKGROUND_CONTEXT)).thinkingLevel;
  });
}

async function ownerCalls(name: string) {
  return await runInDurableObject(owner(), (agent) => {
    // SAFETY: rows-meter.ts keeps `calls` as a Map of counter name to count; this reads it as is.
    const counted = agent["rows"]["calls"] as Map<string, number>;

    return counted.get(name) ?? 0;
  });
}

it("serves a row from an answer with no pending field, as an owner built before this change gives", async () => {
  const parent = await createWebSession();

  await pushed(parent);

  const worker = await spawnFrom(
    env.AGENT.getByName(sessionObjectNameOf(parent)),
    parent,
    "From an older owner",
  );

  await pushed(worker);

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.delete(remoteFactsKey(parent));
    await state.storage.delete(sessionOriginKey(parent));
  });

  const before = await ownerCalls("ownerServices.rowOrigin");

  expect((await routeRow(worker)).workspaceId).toBe(parent);

  expect((await routeRow(worker)).workspaceId).toBe(parent);
  expect(await ownerCalls("ownerServices.rowOrigin")).toBe(before + 1);
}, 60_000);

it("fails a top-of-tree spawn closed when owner is a build that still refuses that depth", async () => {
  const parent = await createWebSession();

  await pushed(parent);

  expect(Object.hasOwn(Agent.prototype, "createChildForSessionObject")).toBe(true);

  vi.spyOn(Agent.prototype, "createChildForSessionObject").mockResolvedValue({
    error: "A session in its own object spawns from at least one hop out.",
  });

  const refused = await env.AGENT.getByName(sessionObjectNameOf(parent)).spawnChild(parent, {
    content: "Too shallow for that owner",
    requestId: crypto.randomUUID(),
  });

  expect(refused).toMatchObject({ error: expect.stringContaining("at least one hop") });

  expect(
    await runInDurableObject(owner(), async (_, state) => [
      ...(await state.storage.list({ prefix: `spawn:${parent}:` })).keys(),
    ]),
  ).toEqual([]);
  expect(
    await runInDurableObject(env.AGENT.getByName(sessionObjectNameOf(parent)), async (agent) => {
      const adopted = agent["adopted"];

      if (adopted === undefined) throw new Error("the parent hosts no session");

      return agent["harness"].snapshot(Children, adopted.conversation, BACKGROUND_CONTEXT);
    }),
  ).toMatchObject({ children: {} });
}, 60_000);

it("ignores a pushed workspace id for a row with no parent and no origin record", async () => {
  const id = mintObjectSessionId();

  const written: SessionFacts = {
    publicId: id,
    seq: 1,
    row: {
      id,
      model: MODEL,
      title: "A row with no records",
      repository: "",
      updatedAt: Date.now(),
      workspaceId: "unused",
    },
    running: false,
    at: Date.now(),
  };

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [remoteFactsKey(id)]: written,

      "homes:any": true,
    }),
  );

  expect(await stored("owner", remoteFactsKey(id))).toEqual(written);
  expect(Object.hasOwn(written, "ownWorkspace")).toBe(false);
  expect(await pushed(id)).toEqual(written);

  expect(await listed(id)).toMatchObject({ id, workspaceId: id });
  expect((await page("all")).rows.find((row) => row.id === id)?.workspaceId).toBe(id);
}, 40_000);

it("pins an object-hosted session exactly as owner-hosted one, and stores the pin in its own object", async () => {
  const publicId = await createWebSession();
  const home = sessionObjectNameOf(publicId);

  await pushed(publicId);

  const local = await seedLocalSession();
  const before = (await page("active")).counts;
  const localBefore = (await page("all")).rows;

  expect(localBefore.find((row) => row.id === local)?.pinnedAt).toBeUndefined();

  const pinned = await choose(publicId, { pinned: true });

  expect(pinned).toMatchObject({ pinned: true });
  expect(pinned.pinnedAt).toBeGreaterThan(0);

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.row.pinnedAt, { timeout: 20_000 })
    .toBe(pinned.pinnedAt);

  const conversation = await conversationOf(home);

  // SAFETY: a session object's adopted conversation is a Pi conversation id.
  const meta = await stored<SessionMetadata>(home, sessionMetadataKey(conversation!));

  expect(meta?.pinnedAt).toBe(pinned.pinnedAt);

  expect(
    (await stored<SessionMetadata>("owner", sessionMetadataKey(conversation!)))?.pinnedAt,
  ).toBeUndefined();

  const after = await page("active");

  expect(after.rows.find((row) => row.id === publicId)?.pinnedAt).toBe(pinned.pinnedAt);
  expect(after.counts).toEqual(before);
  expect(after.pinned).toBe(0);
  expect((await page("pinned")).rows).toEqual([]);

  const localPinned = await choose(local, { pinned: true });

  expect(localPinned.pinnedAt).toBeGreaterThan(0);

  const localPage = await page("active");
  const localRow = localPage.rows.find((row) => row.id === local);

  expect(localRow?.pinnedAt).toBe(localPinned.pinnedAt);
  expect(localPage.pinned).toBe(0);
  expect((await page("pinned")).rows).toEqual([]);

  const unpinned = await choose(publicId, { pinned: false });

  expect(unpinned).toEqual({ pinned: false });

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.row.pinnedAt, { timeout: 20_000 })
    .toBeUndefined();

  const restored = await page("active");

  expect(restored.rows.find((row) => row.id === publicId)?.pinnedAt).toBeUndefined();
  expect(restored.counts).toEqual(before);
  expect(restored.pinned).toBe(0);
}, 60_000);

it("keeps orchestrator and its scope only as owner's own record states them", async () => {
  const plain = await createWebSession();
  const plainFacts = await pushed(plain);

  if (plainFacts === undefined) throw new Error("the session pushed no facts");

  await owner().sessionFacts({
    ...plainFacts,
    seq: plainFacts.seq + 1,
    running: false,
    row: {
      ...plainFacts.row,
      orchestrator: true,
      area: "A forged area",
      scopeDescription: "A forged scope",
    },
  });

  const forged = await stored<SessionFacts>("owner", remoteFactsKey(plain));

  expect(forged?.row.orchestrator).toBeUndefined();
  expect(forged?.row.area).toBeUndefined();
  expect(forged?.row.scopeDescription).toBeUndefined();
  expect((await listed(plain))?.orchestrator).toBeUndefined();

  await owner().setSessionObjects(false, undefined, { orchestrator: true });

  const lead = await createWebSession({
    orchestrator: true,
    scopeDescription: "Own the public API in api/",
  });

  const prompted = await SELF.fetch(`https://worker/api/sessions/${lead}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      content: "Review the first open change",
      requestId: crypto.randomUUID(),
    }),
  });

  expect(prompted.status).toBe(202);
  await expect
    .poll(async () => (await owner().remoteFact(lead))?.row.scopeDescription, {
      timeout: 20_000,
      interval: 100,
    })
    .toBe("Own the public API in api/");

  const leadFacts = await pushed(lead);

  if (leadFacts === undefined) throw new Error("the orchestrator pushed no facts");

  const { orchestrator: _pushed, scopeDescription: _pushedScope, ...older } = leadFacts.row;

  expect(leadFacts.row.orchestrator).toBe(true);
  expect(leadFacts.row.scopeDescription).toBe("Own the public API in api/");
  expect(await stored("owner", sessionOriginKey(lead))).toMatchObject({ orchestrator: true });

  await abortAllDurableObjects();

  await owner().sessionFacts({
    ...leadFacts,
    seq: leadFacts.seq + 1,
    running: false,
    row: { ...older, id: lead },
  });

  const kept = await stored<SessionFacts>("owner", remoteFactsKey(lead));

  expect(kept?.row.orchestrator).toBe(true);
  expect(kept?.row.scopeDescription).toBeUndefined();
  expect((await listed(lead))?.orchestrator).toBe(true);
}, 60_000);

it("clips an over-long pushed area to the bound the object applies to a title", async () => {
  await owner().setSessionObjects(false, undefined, { orchestrator: true });

  const lead = await createWebSession({ orchestrator: true });
  const facts = await pushed(lead);

  if (facts === undefined) throw new Error("the orchestrator pushed no facts");

  await abortAllDurableObjects();

  await owner().sessionFacts({
    ...facts,
    seq: facts.seq + 1,
    running: false,
    row: { ...facts.row, orchestrator: true, area: `${"a".repeat(200)}` },
  });

  const kept = await stored<SessionFacts>("owner", remoteFactsKey(lead));
  const bounded = "a".repeat(80);

  expect(kept?.row.area).toBe(bounded);
  expect((await listed(lead))?.area).toBe(bounded);
}, 60_000);

it("masks a pushed area before clipping it, as the object masks the title it is read from", async () => {
  await owner().setSessionObjects(false, undefined, { orchestrator: true });

  const lead = await createWebSession({ orchestrator: true });
  const facts = await pushed(lead);

  if (facts === undefined) throw new Error("the orchestrator pushed no facts");

  await abortAllDurableObjects();

  const raw = `${"a".repeat(72)}sk-ant-${"b".repeat(40)}`;

  await owner().sessionFacts({
    ...facts,
    seq: facts.seq + 1,
    running: false,
    row: { ...facts.row, orchestrator: true, area: raw },
  });

  const kept = await stored<SessionFacts>("owner", remoteFactsKey(lead));

  expect(kept?.row.area).toBe(`${"a".repeat(72)}[redacted Anthropic token]`.slice(0, 80));
  expect(kept?.row.area).toHaveLength(80);
  expect(kept?.row.area).not.toContain("sk-ant-");
}, 60_000);

it("hands a parentless web root's MCP scope to its grandchild unchanged", async () => {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("mcp:servers", {
      linear: { type: "http", id: "linear-1", url: "https://mcp.linear.example/mcp" },
      posthog: { type: "http", id: "posthog-1", url: "https://mcp.posthog.example/mcp" },
    }),
  );

  const root = await createWebSession();

  await pushed(root);

  const worker = await spawnFrom(
    env.AGENT.getByName(sessionObjectNameOf(root)),
    root,
    "One hop down",
  );

  expect(await stored("owner", homeKey(worker))).toBe(sessionObjectNameOf(worker));

  const grandchild = await spawnFrom(
    env.AGENT.getByName(sessionObjectNameOf(worker)),
    worker,
    "Two hops down",
  );

  expect(await stored("owner", homeKey(grandchild))).toBe(sessionObjectNameOf(grandchild));

  const fromRoot = await owner().ownerMcp(root);

  expect(fromRoot.scope).toEqual({});
  expect(Object.keys(fromRoot.servers).sort()).toEqual(["linear", "posthog"]);

  const fromGrandchild = await owner().ownerMcp(grandchild);

  expect(fromGrandchild.scope).toEqual(fromRoot.scope);
  expect(Object.keys(fromGrandchild.servers).sort()).toEqual(["linear", "posthog"]);

  expect(await runInDurableObject(owner(), (agent) => agent["hostedFrom"](root))).toEqual({
    origin: { kind: "web" },
  });
  expect(await stored("owner", `session:${root}`)).toBeUndefined();
}, 60_000);

it("keeps spawning from a web root once the web switch and then the setting are off", async () => {
  const root = await createWebSession();

  await pushed(root);

  expect(await stored("owner", homeKey(root))).toBe(sessionObjectNameOf(root));

  const spawning = env.AGENT.getByName(sessionObjectNameOf(root));

  expect(await owner().setSessionObjects(true, undefined, { web: false })).toMatchObject({
    enabled: true,
    web: false,
  });

  const first = await spawnFrom(spawning, root, "With the web switch off");

  expect(await stored("owner", homeKey(first))).toBe(sessionObjectNameOf(first));
  expect(await depthOf(sessionObjectNameOf(first))).toBe(1);

  expect(await owner().setSessionObjects(false)).toMatchObject({ enabled: false });

  const second = await spawnFrom(spawning, root, "With the setting off");

  expect(await stored("owner", homeKey(second))).toBe(sessionObjectNameOf(second));
  expect(await depthOf(sessionObjectNameOf(second))).toBe(1);

  expect(await spawning.children(root)).toMatchObject({
    total: 2,
    children: expect.arrayContaining([
      expect.objectContaining({ id: first, title: "With the web switch off" }),
      expect.objectContaining({ id: second, title: "With the setting off" }),
    ]),
  });
}, 60_000);
