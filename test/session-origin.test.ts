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

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const MODEL = "gpt-6-luna";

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

function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

function recordOf(publicId: PublicSessionId) {
  return stored<SessionDirRecord>("owner", sessionDirKey(publicId));
}

async function refusal(call: Promise<unknown>) {
  try {
    await call;

    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function createSession() {
  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error(`owner could not create a session: ${created.error}`);

  return created.id;
}

async function spawnChild(parent: string, content: string) {
  const spawned = await owner().spawnChild(parent, { content, requestId: crypto.randomUUID() });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned;
}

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

async function webSessionInObject() {
  await owner().setSessionObjects(false, undefined, { web: true });

  const created = await owner().createWebSession({ model: MODEL });

  if ("error" in created) throw new Error(`the web creation was refused: ${created.error}`);

  return created.publicId;
}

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

beforeEach(async () => {
  await reset();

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

it("accepts a parentless session's first push on owner's own origin record", async () => {
  const id = mintObjectSessionId();

  const origin = await recordOrigin(id, true);

  const spies = await countStorage();

  expect(await push(id, 1, "worker")).toEqual({ stored: true, woke: true });

  const gets = spies.get.mock.calls.map(getKeys);
  const writes = spies.put.mock.calls.map(putKeys);

  const counted = {
    get: spies.get.mock.calls.length,
    put: spies.put.mock.calls.length,
    list: spies.list.mock.calls.length,
  };

  const record = await recordOf(id);

  expect(record).toEqual({
    home: sessionObjectNameOf(id),
    kind: "web",
    orchestrator: true,

    createdAt: origin.at,
  });
  expect(Object.keys(record ?? {}).sort()).toEqual(["createdAt", "home", "kind", "orchestrator"]);

  expect(writes.filter((keys) => keys.includes(sessionDirKey(id)))).toEqual([
    [`remote-facts:${id}`, sessionDirKey(id)],
  ]);
  expect(gets.filter((keys) => keys.includes(sessionDirKey(id)))).toEqual([]);

  expect(gets.filter((keys) => keys.includes(homeKey(id)))).toEqual([
    [expect.any(String), homeKey(id), sessionOriginKey(id), expect.any(String)],
  ]);
  expect(counted).toEqual({ get: 3, put: 2, list: 1 });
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

  const listed = (await owner().sessions()).find((row) => row.id === id);

  expect(listed).toMatchObject({ id, title: "push 1" });
  expect(listed?.parentId).toBeUndefined();
  expect(await owner().remoteSessionRow(id)).toMatchObject({ id, title: "push 1" });

  const marker = { home: sessionObjectNameOf(id), kind: "worker", createdAt: 0 };

  await runInDurableObject(owner(), (_, state) => state.storage.put(sessionDirKey(id), marker));

  expect(await push(id, 2, "web")).toEqual({ stored: true, woke: true });
  expect(await push(id, 2)).toEqual({ stored: false, woke: true });
  expect(await recordOf(id)).toEqual(marker);
});

it("still refuses a push for an id with a home but neither a parent nor an origin record", async () => {
  const id = mintObjectSessionId();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({ [homeKey(id)]: sessionObjectNameOf(id), "homes:any": true }),
  );

  expect(await push(id, 1)).toEqual({ stored: false });
  expect(await stored<SessionFacts>("owner", remoteFactsKey(id))).toBeUndefined();
  expect(await stored("owner", sessionDirKey(id))).toBeUndefined();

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

  const adopted = await env.AGENT.getByName(home).adopt({
    publicId: id,
    spawnKey: crypto.randomUUID(),
    model: MODEL,
  });

  if ("error" in adopted) throw new Error(`the object refused the adoption: ${adopted.error}`);

  expect(await stored<{ begun?: boolean }>(home, "session-home:adopted")).not.toHaveProperty(
    "begun",
  );

  await expect(owner().publishRemote(id)).resolves.toBeUndefined();

  expect(await stored<{ begun?: boolean }>(home, "session-home:adopted")).toMatchObject({
    begun: true,
  });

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

  expect(await runInDurableObject(owner(), (agent) => agent["hostedFrom"](id))).toEqual({
    origin: { kind: "web" },
  });

  expect(await runInDurableObject(owner(), (agent) => agent["hostedFrom"]("zzzzzzzzzzzz"))).toBe(
    undefined,
  );

  const borrowed = await owner().ownerMcp(id);

  expect(borrowed.scope).toEqual({});
  expect(Object.keys(borrowed.servers)).toEqual(["linear"]);

  expect(
    await owner().selfQueryFor({ caller: id, request: { action: "list_sessions" } }),
  ).toMatchObject({ ok: true });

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

  const unknown = mintObjectSessionId();

  expect(await runInDurableObject(owner(), (agent) => agent["hostedFrom"](unknown))).toBe(
    undefined,
  );
  expect((await owner().ownerMcp(unknown)).scope).toBe(false);
}, 60_000);

it("stores a push's kind only when owner's own records agree with it", async () => {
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

  const parentless = mintObjectSessionId();

  await recordOrigin(parentless);

  expect(await push(parentless, 1, "worker")).toEqual({ stored: true, woke: true });
  expect(await stored<SessionFacts>("owner", remoteFactsKey(parentless))).not.toHaveProperty(
    "kind",
  );
  expect(await recordOf(parentless)).toMatchObject({ kind: "web" });

  const agreeing = mintObjectSessionId();

  await recordOrigin(agreeing);

  expect(await push(agreeing, 1, "web")).toEqual({ stored: true, woke: true });
  expect(await stored<SessionFacts>("owner", remoteFactsKey(agreeing))).toMatchObject({
    kind: "web",
  });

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

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(worker)]: sessionObjectNameOf(worker),
      [remoteParentKey(worker)]: parentless,
      "homes:any": true,
    }),
  );

  expect(await runInDurableObject(owner(), (agent) => agent["hostedFrom"](worker))).toEqual({
    origin: { kind: "web" },

    root: parentless,
  });

  expect((await owner().ownerMcp(worker)).scope).toEqual({});
  expect(
    await owner().selfQueryFor({ caller: worker, request: { action: "list_sessions" } }),
  ).toMatchObject({ ok: true });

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

  await recordOrigin(id);

  const records = await runInDurableObject(owner(), (_, state) =>
    state.storage.list({ prefix: SESSION_DIR_PREFIX }),
  );

  expect([...records.keys()]).toEqual([]);
  expect(await recordOf(id)).toBeUndefined();
  expect(await stored("owner", homeKey(id))).toBe(sessionObjectNameOf(id));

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

  await owner().setSessionObjects(true, undefined, { web: true });

  const created = await owner().createWebSession({
    model: MODEL,
    workspace: { repository: "octo/app" },
  });

  if ("error" in created) throw new Error(`owner refused the web creation: ${created.error}`);

  const id = created.publicId;

  expect(await stored("owner", homeKey(id))).toBe(sessionObjectNameOf(id));
  expect(await stored("owner", sessionOriginKey(id))).toMatchObject({ kind: "web" });
  expect(await stored("owner", remoteParentKey(id))).toBeUndefined();
  expect(await stored("owner", `session:${id}`)).toBeUndefined();

  const borrowed = await owner().ownerMcp(id);

  expect(borrowed.scope).toEqual({});
  expect(borrowed.servers).toEqual({
    linear: { type: "http", id: "linear-1", url: "https://mcp.linear.example/mcp" },
    posthog: { type: "http", id: "posthog-1", url: "https://mcp.posthog.example/mcp" },
  });

  expect(await runInDurableObject(owner(), (agent) => agent["hostedFrom"](id))).toEqual({
    origin: { kind: "web" },
  });
  expect(
    await owner().selfQueryFor({ caller: id, request: { action: "list_sessions" } }),
  ).toMatchObject({ ok: true });
}, 60_000);

it("answers where a run of an automation came from, at no cost (hostedFrom)", async () => {
  const id = mintObjectSessionId();
  const origin = await recordAutomationOrigin(id);
  const unknown = mintObjectSessionId();

  expect(await stored("owner", sessionOriginKey(id))).toEqual(origin);
  expect(origin).toMatchObject({ kind: "automation", automationId: expect.any(String) });

  const spies = await countStorage();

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

  expect(
    await runInDurableObject(owner(), (agent) => agent["hostedFrom"](unknown)),
  ).toBeUndefined();

  const unknownCounted = {
    get: spies.get.mock.calls.length - counted.get,
    put: spies.put.mock.calls.length - counted.put,
    list: spies.list.mock.calls.length - counted.list,
  };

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

  const borrowed = await owner().ownerMcp(id);
  const unknown = await owner().ownerMcp(mintObjectSessionId());

  expect(borrowed).toEqual(unknown);
  expect(borrowed.scope).toBe(false);
  expect(borrowed.servers).toEqual({});
});

it("treats an automation origin record as a home a message can reach (homedTarget)", async () => {
  const id = mintObjectSessionId();

  await recordAutomationOrigin(id);

  await push(id, 1);

  expect(await runInDurableObject(owner(), (agent) => agent["homedTarget"](id))).toBe(id);

  const web = mintObjectSessionId();

  await recordOrigin(web);

  expect(await runInDurableObject(owner(), (agent) => agent["homedTarget"](web))).toBe(web);
});

it("delivers to an automation origin record as it does to a web one (deliverFrom)", async () => {
  const sender = await webSessionInObject();
  const webTarget = await webSessionInObject();
  const automation = mintObjectSessionId();

  await recordAutomationOrigin(automation);

  const adopted = await env.AGENT.getByName(sessionObjectNameOf(automation)).adopt({
    publicId: automation,
    spawnKey: crypto.randomUUID(),
    model: MODEL,
  });

  if ("error" in adopted) throw new Error(`the object refused the adoption: ${adopted.error}`);

  mockFetch(async () => answer("Noted"));

  const message = () => ({ requestId: crypto.randomUUID(), content: "Hello from the session" });

  expect(await owner().deliverFrom(sender, automation, message())).toMatchObject({ ok: true });

  expect(await owner().deliverFrom(sender, webTarget, message())).toMatchObject({ ok: true });
}, 60_000);

it("accepts an automation origin record by presence where the answer is not a permission (rowOrigin, createChildForSessionObject)", async () => {
  const id = mintObjectSessionId();
  const automationId = crypto.randomUUID();

  await recordAutomationOrigin(id, automationId);

  expect(await runInDurableObject(owner(), (agent) => agent["rowOrigin"](id))).toEqual({
    chiefChild: false,
    ownWorkspace: true,
  });

  const web = mintObjectSessionId();

  await recordOrigin(web);

  expect(await runInDurableObject(owner(), (agent) => agent["rowOrigin"](web))).toEqual(
    await runInDurableObject(owner(), (agent) => agent["rowOrigin"](id)),
  );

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

  expect(
    await owner().selfQueryFor({ caller: id, request: { action: "list_sessions" } }),
  ).toMatchObject({ ok: true });

  const web = mintObjectSessionId();

  await recordOrigin(web);

  expect(
    await owner().selfQueryFor({ caller: web, request: { action: "list_sessions" } }),
  ).toMatchObject({ ok: true });
});

it("refuses an automation origin record where the record is decoded on its own (ownerAutomations)", async () => {
  const id = mintObjectSessionId();

  await recordAutomationOrigin(id);

  expect(await owner().ownerAutomations(id, { action: "list" })).toMatchObject({
    refused: expect.any(String),
  });
});

it("lets an automation origin record read a status outside its own family, as a run owner hosts does (statusFrom)", async () => {
  const target = await webSessionInObject();
  const automation = mintObjectSessionId();

  await recordAutomationOrigin(automation);

  expect(await owner().statusFrom(automation, target, 5)).toMatchObject({
    status: { state: "idle" },
  });

  const web = mintObjectSessionId();

  await recordOrigin(web);

  expect(await owner().statusFrom(web, target, 5)).toMatchObject({ status: { state: "idle" } });
});

it("knows the automation kind a later creation will write, and still creates nothing with it", async () => {
  const id = mintObjectSessionId();
  const automationId = crypto.randomUUID();

  await recordAutomationOrigin(id, automationId);

  expect(await push(id, 1, "automation")).toEqual({ stored: true, woke: true });
  expect(await stored<SessionFacts>("owner", remoteFactsKey(id))).toMatchObject({
    kind: "automation",
  });
  expect(await recordOf(id)).toEqual({
    home: sessionObjectNameOf(id),
    kind: "automation",
    createdAt: expect.any(Number),
  });

  const other = mintObjectSessionId();

  await recordAutomationOrigin(other);

  expect(await push(other, 1, "worker")).toEqual({ stored: true, woke: true });
  expect(await stored<SessionFacts>("owner", remoteFactsKey(other))).not.toHaveProperty("kind");
  expect(await recordOf(other)).toMatchObject({ kind: "automation" });
});

it("accepts a github session's first push on its origin record and records the github kind", async () => {
  const review = mintObjectSessionId();
  const thread = mintObjectSessionId();

  const recorded = await recordGitHubOrigin(review, true);

  expect(recorded).toEqual({ kind: "github", review: true, at: expect.any(Number) });

  expect(await push(review, 1, "github")).toEqual({ stored: true, woke: true });
  expect(await stored<SessionFacts>("owner", remoteFactsKey(review))).toMatchObject({
    kind: "github",
  });
  expect(await recordOf(review)).toEqual({
    home: sessionObjectNameOf(review),
    kind: "github",
    createdAt: recorded.at,
  });
  expect((await owner().sessions()).find((row) => row.id === review)?.parentId).toBeUndefined();

  await recordGitHubOrigin(thread, false);
  expect(await push(thread, 1, "github")).toEqual({ stored: true, woke: true });
  expect(await recordOf(thread)).toMatchObject({ kind: "github" });
});

it("answers a github session where it came from, with the flag its thread has (hostedFrom)", async () => {
  const review = mintObjectSessionId();
  const thread = mintObjectSessionId();

  await recordGitHubOrigin(review, true);
  await recordGitHubOrigin(thread, false);

  expect(await runInDurableObject(owner(), (agent) => agent["hostedFrom"](review))).toEqual({
    origin: { kind: "github", review: true },
  });
  expect(await runInDurableObject(owner(), (agent) => agent["hostedFrom"](thread))).toEqual({
    origin: { kind: "github", review: false },
  });

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("mcp:servers", {
      linear: { type: "http", id: "linear-1", url: "https://mcp.linear.example/mcp" },
    }),
  );

  const borrowed = await owner().ownerMcp(review);

  expect(borrowed.scope).toBe(false);
  expect(borrowed.servers).toEqual({});

  expect(
    await owner().selfQueryFor({ caller: review, request: { action: "list_sessions" } }),
  ).toMatchObject({ ok: false });
  expect(
    await owner().selfQueryFor({ caller: thread, request: { action: "list_sessions" } }),
  ).toMatchObject({ ok: false });
});

it("lets a web-rooted session message a github session in its own object (homedTarget, deliverFrom)", async () => {
  const sender = await webSessionInObject();
  const review = mintObjectSessionId();

  await recordGitHubOrigin(review, true);

  const adopted = await env.AGENT.getByName(sessionObjectNameOf(review)).adopt({
    publicId: review,
    spawnKey: crypto.randomUUID(),
    model: MODEL,
    kind: "github",
  });

  if ("error" in adopted) throw new Error(`the object refused the adoption: ${adopted.error}`);

  await push(review, 1, "github");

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

  expect(await owner().ownerAutomations(review, { action: "list" })).toMatchObject({
    refused: expect.any(String),
  });

  expect(await owner().statusFrom(review, target, 5)).toEqual({
    error: `\`${target}\` is not a task this session spawned or its parent.`,
  });
});

it("accepts a github origin record by presence where the answer is not a permission (rowOrigin, depth, publish)", async () => {
  const review = mintObjectSessionId();

  await recordGitHubOrigin(review, true);

  expect(await runInDurableObject(owner(), (agent) => agent["rowOrigin"](review))).toEqual({
    chiefChild: false,
    ownWorkspace: true,
  });

  expect(await owner().createChildForSessionObject(childCreate(review, 1))).toEqual({
    error: `A session in its own object spawns from at least one hop out, and one \`owner\` created itself with no parent spawns from the top. \`${review}\` is recorded at 0, so a create cannot claim 1.`,
  });

  await env.AGENT.getByName(sessionObjectNameOf(review)).adopt({
    publicId: review,
    spawnKey: crypto.randomUUID(),
    model: MODEL,
    kind: "github",
  });

  await expect(owner().publishRemote(review)).resolves.toBeUndefined();
});

const OlderStoredOrigin = Schema.Struct({ kind: Schema.Literal("web") });

it("reads a github record as an unknown origin on a build one deploy behind (version skew)", async () => {
  const review = mintObjectSessionId();
  const record = await recordGitHubOrigin(review, true);

  expect(record).toEqual({ kind: "github", review: true, at: expect.any(Number) });
  expect(Option.isNone(Schema.decodeUnknownOption(OlderStoredOrigin)(record))).toBe(true);
  expect(Option.isSome(Schema.decodeUnknownOption(OlderStoredOrigin)({ kind: "web", at: 1 }))).toBe(
    true,
  );

  await push(review, 1, "github");

  expect(await runInDurableObject(owner(), (agent) => agent["homedTarget"](review))).toBe(review);
  expect(await owner().ownerAutomations(review, { action: "list" })).toMatchObject({
    refused: expect.any(String),
  });
});
