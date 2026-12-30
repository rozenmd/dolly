import { env } from "cloudflare:workers";
import {
  SELF,
  createExecutionContext,
  abortAllDurableObjects,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AgentDoc,
  type ConversationId,
  type JsonObject,
  type SessionDocFamilyToken,
  type SessionDocToken,
  type Tx,
} from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { asPublicId, sessionObjectNameOf } from "./session-id";
import { mintObjectSessionId as minted, type PublicSessionId } from "../src/session-id";
import { homeKey } from "../src/session-home";
import { sessionOriginKey, type SessionOriginRecord } from "../src/session-origin";
import { remoteFactsKey } from "../src/session-facts";
import { sessionDirKey } from "../src/session-directory";
import { AutomationIngress } from "../src/automation-ingress";
import ingress from "../src/ingress";
import {
  AutomationDoc,
  AutomationIndex,
  failRun,
  recordRunSession,
  settleRunBySession,
} from "../src/automations";
import { DIRECTORY, Projects, projectObjectName } from "../src/projects";
import {
  Agent,
  RUN_CREATION_STALL_MS,
  RUN_CREATION_UNANSWERED_MS,
  RUN_CREATION_WINDOW_MS,
  type AdoptInput,
  type BeginInput,
  type RunBeginConfig,
} from "../src/agent";
import { READ_ONLY_TOOLS } from "../src/workspace";
import { HOUR_KEY_PREFIX } from "../src/rows-meter";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const MODEL = "gpt-6-luna";

function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_run",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    { type: "response.created", response: { id: "resp_run", status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_run",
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

function model(reply: (body: string, request: Request) => Response | Promise<Response>) {
  const requests: string[] = [];

  mockFetch(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.origin !== "https://chatgpt.com" && url.origin !== "https://api.openai.com")
      throw new Error(`Unexpected request ${request.method} ${url.href}`);

    const body = await request.text();
    requests.push(body);

    return reply(body, request);
  });

  return requests;
}

const hang = (request: Request) =>
  new Promise<Response>((_, reject) =>
    request.signal.addEventListener("abort", () => reject(request.signal.reason)),
  );

const failed = () =>
  new Response(JSON.stringify({ error: { message: "upstream exploded" } }), { status: 400 });

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const api = (path: string, method = "GET", body?: Json) =>
  SELF.fetch(`https://worker/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const owner = () => env.AGENT.getByName("owner");

const object = (publicId: string) => env.AGENT.getByName(sessionObjectNameOf(publicId));

const directory = () => env.PROJECTS.getByName(DIRECTORY);

const projectObject = (code: string) => env.PROJECTS.getByName(projectObjectName(code));

async function adoptedConversation(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${name} adopted no conversation`);

    return adopted.conversation;
  });
}

const publicIdOf = (sessionId: string) => asPublicId(sessionId);

function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

function keysOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);
}

async function runsOf(id: string) {
  const response = await api(`/automations/${id}`);

  expect(response.status).toBe(200);

  const view = await response.json<{
    runs: {
      status: string;
      trigger?: string;
      sessionId?: string;
      summary?: string;
      error?: string;
    }[];
  }>();

  return view.runs;
}

async function accessOf(id: string) {
  const view = await (
    await api(`/automations/${id}`)
  ).json<{
    readOnly: boolean;
    mcpServers: string[];
    workspace?: { repository: string; ref?: string };
  }>();

  return {
    readOnly: view.readOnly,
    mcpServers: view.mcpServers,
    repository: view.workspace?.repository ?? null,
    ref: view.workspace?.ref ?? null,
  };
}

async function create(body: { [key: string]: Json }) {
  const response = await api("/automations", "POST", body);

  expect(response.status).toBe(201);

  return await response.json<{ id: string; name: string; webhookPath?: string }>();
}

async function switchOn() {
  await owner().setSessionObjects(false, undefined, { automation: true });
}

async function switchOff() {
  await owner().setSessionObjects(false, undefined, { automation: false });
}

async function runByHand(id: string, requestId = crypto.randomUUID()) {
  const response = await api(`/automations/${id}/run`, "POST", { requestId });
  const body = await response.json<{ sessionId?: string; duplicate?: boolean; error?: string }>();

  return { status: response.status, body, requestId };
}

const transcript = async (id: string) => (await api(`/sessions/${id}`)).text();

function secretOf(webhookPath: string | undefined) {
  const secret = new URL(`https://ingress${webhookPath ?? ""}`).searchParams.get("secret");

  if (secret === null) throw new Error("the automation has no webhook secret");

  return secret;
}

async function alarmAt(at: number) {
  vi.spyOn(Date, "now").mockImplementation(() => at);
  await runDurableObjectAlarm(owner());
}

function toolsOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const conversation = agent["adopted"]?.conversation;

    if (conversation === undefined) throw new Error("the session object adopted no conversation");

    return agent["harness"].snapshot(AgentDoc, conversation, BACKGROUND_CONTEXT);
  });
}

async function deliverThatMayCrash(id: string, secret: string, payload: string, delivery: string) {
  try {
    return await deliver(id, secret, payload, delivery);
  } catch {
    return undefined;
  }
}

async function deliver(id: string, secret: string, payload: string, delivery: string) {
  return await owner().automationWebhook(id, secret, payload, delivery);
}

const ListOptions = Schema.Struct({ prefix: Schema.String });

const KeysArgument = Schema.Union([
  Schema.String,
  Schema.Array(Schema.String),
  ListOptions,
  Schema.Record(Schema.String, Schema.Unknown),
]);

function keysOfCall(args: readonly unknown[]): string[] {
  const first = Option.getOrUndefined(Schema.decodeUnknownOption(KeysArgument)(args[0]));

  if (first === undefined) return [];

  if (Schema.is(Schema.String)(first)) return [first];

  if (Schema.is(ListOptions)(first)) return [first.prefix];

  return Array.isArray(first) ? first : Object.keys(first);
}

function countStorage() {
  return runInDurableObject(owner(), (_, state) => {
    const prototype = Object.getPrototypeOf(state.storage);
    const sql = Object.getPrototypeOf(state.storage.sql);

    return {
      get: vi.spyOn(prototype, "get"),
      put: vi.spyOn(prototype, "put"),
      delete: vi.spyOn(prototype, "delete"),
      list: vi.spyOn(prototype, "list"),
      transaction: vi.spyOn(prototype, "transaction"),
      exec: vi.spyOn(sql, "exec"),
    };
  });
}

type StorageSpies = Awaited<ReturnType<typeof countStorage>>;

function resetCounts(spies: StorageSpies) {
  for (const spy of [spies.get, spies.put, spies.delete, spies.list, spies.transaction, spies.exec])
    spy.mockClear();
}

async function connect() {
  await signIn();
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 30 * 86_400_000,
    });
  });
}

beforeEach(connect);

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("creates a run by hand in an object of its own, records it on the row, and settles it from its facts", async () => {
  const requests = model(() => answer("Nothing stale today"));

  await switchOn();

  const automation = await create({ name: "Digest", prompt: "List stale pull requests" });

  const before = new Set(await keysOf("owner"));

  const { status, body, requestId } = await runByHand(automation.id);

  expect(status).toBe(202);

  const sessionId = body.sessionId;

  if (sessionId === undefined) throw new Error("the run answered no session");

  const publicId = publicIdOf(sessionId);

  expect(sessionId).toHaveLength(16);
  expect(await stored("owner", homeKey(publicId))).toBe(sessionObjectNameOf(publicId));

  expect(await stored<SessionOriginRecord>("owner", sessionOriginKey(publicId))).toEqual({
    kind: "automation",
    automationId: automation.id,
    at: expect.any(Number),
  });

  expect((await keysOf("owner")).filter((key) => key.startsWith("create"))).toEqual([]);

  await expect
    .poll(async () => (await runsOf(automation.id))[0])
    .toMatchObject({
      status: "succeeded",
      sessionId,
      summary: "Nothing stale today",
    });

  const added = (await keysOf("owner")).filter(
    (key) => !before.has(key) && key.includes(sessionId),
  );

  expect(added.sort()).toEqual(
    [
      homeKey(publicId),
      sessionOriginKey(publicId),
      remoteFactsKey(sessionId),
      sessionDirKey(publicId),
    ].sort(),
  );

  const listed = (await owner().sessions()).find((row) => row.id === sessionId);

  expect(listed).toMatchObject({
    id: sessionId,
    title: "Digest",
    automationRun: { id: automation.id, name: "Digest" },
  });

  const text = await transcript(sessionId);

  expect(text).toContain("List stale pull requests");
  expect(text).toContain('[Automation \\"Digest\\", manual run at');
  expect(requests).toHaveLength(1);

  const again = await runByHand(automation.id, requestId);

  expect(again.status).toBe(202);
  expect(again.body).toMatchObject({ sessionId, duplicate: true });
  expect(await runsOf(automation.id)).toHaveLength(1);
  expect(requests).toHaveLength(1);
});

it("writes no new key of any kind for a run with the switch off, and costs it nothing", async () => {
  const requests = model(() => answer("Done"));

  const automation = await create({ name: "Off", prompt: "Do the thing" });
  const { status, body } = await runByHand(automation.id);

  expect(status).toBe(202);
  expect(body.sessionId).toBeDefined();

  const keys = await keysOf("owner");

  expect(
    keys.filter((key) => key.startsWith("create-open:") || key.startsWith("session-origin:")),
  ).toEqual([]);

  await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe("succeeded");

  expect(await stored("owner", homeKey(body.sessionId!))).toBeUndefined();
  expect(requests).toHaveLength(1);
}, 40_000);

it("creates nothing with the switch off, and one put plus one delete with it on", async () => {
  model(() => answer("Done"));

  await switchOn();

  const automation = await create({ name: "Cost", prompt: "Do the thing" });

  const seam = await runInDurableObject(owner(), (agent) => {
    const runs = agent["automations"]["host"].objectRuns;

    return {
      enabled: vi.spyOn(runs, "enabled"),
      start: vi.spyOn(runs, "start"),
      marker: vi.spyOn(runs, "marker"),
      live: vi.spyOn(runs, "live"),
      abandon: vi.spyOn(runs, "abandon"),
    };
  });

  const spies = await countStorage();

  const { body } = await runByHand(automation.id);
  const publicId = publicIdOf(body.sessionId!);

  const seen = [
    ...spies.get.mock.calls.map((args) => ({ op: "get", args })),
    ...spies.put.mock.calls.map((args) => ({ op: "put", args })),
    ...spies.delete.mock.calls.map((args) => ({ op: "delete", args })),
    ...spies.list.mock.calls.map((args) => ({ op: "list", args })),
  ].map((call) => ({ op: call.op, keys: keysOfCall(call.args) }));

  expect(await stored("owner", homeKey(publicId))).toBe(sessionObjectNameOf(publicId));
  expect(await stored("owner", sessionOriginKey(publicId))).toMatchObject({ kind: "automation" });
  expect(seen.filter((call) => call.op === "put" && call.keys.includes(homeKey(publicId)))).toEqual(
    [],
  );

  expect(
    seen.filter(
      (call) => call.op === "delete" && call.keys.some((key) => key.startsWith("create-open:run:")),
    ),
  ).toHaveLength(1);

  expect(
    seen.filter(
      (call) => call.op === "list" && call.keys.some((key) => key.startsWith("create-open:")),
    ),
  ).toEqual([]);

  expect(seam.enabled).toHaveBeenCalled();
  expect(seam.start).toHaveBeenCalledTimes(1);
  expect(seam.abandon).not.toHaveBeenCalled();

  await owner().setSessionObjects(false, undefined, { automation: false });

  const plain = await create({ name: "Cost off", prompt: "Do the thing" });

  resetCounts(spies);
  seam.start.mockClear();
  seam.marker.mockClear();
  seam.live.mockClear();
  seam.abandon.mockClear();

  const off = await runByHand(plain.id);

  expect(off.status).toBe(202);
  expect(seam.abandon).not.toHaveBeenCalled();
  expect(seam.marker).not.toHaveBeenCalled();
  expect(seam.live).not.toHaveBeenCalled();

  const touched = [
    ...spies.put.mock.calls,
    ...spies.delete.mock.calls,
    ...spies.list.mock.calls,
    ...spies.get.mock.calls,
  ]
    .flatMap((args) => keysOfCall(args))
    .filter(
      (key) =>
        key.startsWith("home:") ||
        key.startsWith("session-origin:") ||
        key.startsWith("create-open:"),
    );

  expect(touched).toEqual([]);

  expect(await stored("owner", homeKey(off.body.sessionId!))).toBeUndefined();
  expect(seam.enabled).toHaveBeenCalled();
}, 60_000);

const PreviousWebClaim = Schema.Struct({
  publicId: Schema.String,
  model: Schema.String,
  createdAt: Schema.Number,
  workspaceId: Schema.String,
});

async function previousRepairPage() {
  const page = await runInDurableObject(owner(), async (_, state) => {
    const open = await state.storage.list<string>({ prefix: "create-open:", limit: 8 });

    const recorded =
      open.size === 0 ? new Map<string, unknown>() : await state.storage.get([...open.values()]);

    const finished: string[] = [];

    for (const [marker, claimKey] of open) {
      const readable = Schema.is(PreviousWebClaim)(recorded.get(claimKey));

      if (!readable) continue;

      finished.push(marker);
    }

    return { open: [...open.keys()], finished };
  });

  return page;
}

it("leaves a run's open marker alone in the previous build's repair, and finishes it in this one", async () => {
  const requests = model(() => answer("Finished by the repair"));

  await switchOn();

  const automation = await create({ name: "Crash after the put", prompt: "Do the thing" });

  const restore = await runInDurableObject(owner(), (agent) => {
    const real = agent["finishAutomationRun"];

    agent["finishAutomationRun"] = async () => {
      throw new Error("crash after the put");
    };

    return real;
  });

  expect(
    (await api(`/automations/${automation.id}/run`, "POST", { requestId: crypto.randomUUID() }))
      .status,
  ).toBe(502);

  await runInDurableObject(owner(), (agent) => {
    agent["finishAutomationRun"] = restore;
  });

  const runs = await runsOf(automation.id);

  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({ status: "running" });
  expect(runs[0]?.sessionId).toBeUndefined();

  const open = (await keysOf("owner")).filter((key) => key.startsWith("create-open:run:"));

  expect(open).toHaveLength(1);

  const previous = await previousRepairPage();

  expect(previous.open).toEqual(open);
  expect(previous.finished).toEqual([]);
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:run:"))).toEqual(open);

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });

  await expect
    .poll(async () => (await runsOf(automation.id))[0])
    .toMatchObject({
      status: "succeeded",
      summary: "Finished by the repair",
    });

  const [run] = await runsOf(automation.id);

  expect(run?.sessionId).toHaveLength(16);
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:"))).toEqual([]);
  expect(await transcript(run!.sessionId!)).toContain("Do the thing");
  expect(requests).toHaveLength(1);
}, 60_000);

it("finishes a creation that died after its adoption, its record, and its first prompt, as one session", async () => {
  for (const step of ["after-adopt", "after-record", "after-begin"] as const) {
    const requests = model(() => answer(`Finished ${step}`));

    await switchOn();

    const automation = await create({ name: `Crash ${step}`, prompt: `Do ${step}` });

    const restore = await runInDurableObject(owner(), (agent) => {
      const realFinish = agent["finishAutomationRun"];
      const realPublish = agent["publishRemote"];

      if (step === "after-begin") {
        agent["publishRemote"] = async () => {
          throw new Error("crash after begin");
        };

        return { realFinish, realPublish };
      }

      // SAFETY: the test copy mirrors the creator's own steps for the plan it is handed, so it leaves
      // exactly the state a crash at that step does.
      agent["finishAutomationRun"] = async (plan: {
        publicId: string;
        automationId: string;
        runKey: string;
      }) => {
        const stub = env.AGENT.getByName(sessionObjectNameOf(plan.publicId));

        await stub.adopt({
          publicId: plan.publicId,
          spawnKey: `automation-run:${plan.automationId}:${plan.runKey}`,
          model: MODEL,
          thinkingLevel: "medium",
          kind: "automation",
        });

        if (step === "after-record")
          await runInDurableObject(owner(), (owner) =>
            owner["harness"].commit(
              (tx) => recordRunSession(tx, plan.automationId, plan.runKey, plan.publicId),
              BACKGROUND_CONTEXT,
            ),
          );

        throw new Error(`crash ${step}`);
      };

      return { realFinish, realPublish };
    });

    expect(
      (await api(`/automations/${automation.id}/run`, "POST", { requestId: crypto.randomUUID() }))
        .status,
    ).toBe(502);

    await runInDurableObject(owner(), (agent) => {
      agent["finishAutomationRun"] = restore.realFinish;
      agent["publishRemote"] = restore.realPublish;
    });

    const before = await runsOf(automation.id);

    expect(before).toHaveLength(1);

    await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]());

    await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe("succeeded");

    const [run] = await runsOf(automation.id);

    expect(run?.sessionId).toHaveLength(16);
    expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:"))).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(await transcript(run!.sessionId!)).toContain(`Do ${step}`);

    await abortAllDurableObjects();
  }
}, 120_000);

it("borrows exactly its automation's MCP servers, as a run hosted in owner does", async () => {
  model(() => answer("Done"));

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("mcp:servers", {
      linear: { type: "http", id: "linear-1", url: "https://mcp.linear.example/mcp" },
      notion: { type: "http", id: "notion-1", url: "https://mcp.notion.example/mcp" },
    }),
  );

  await switchOn();

  const listed = await create({ name: "With MCP", prompt: "Read", mcpServers: ["linear"] });
  const none = await create({ name: "Without MCP", prompt: "Read" });

  const { body } = await runByHand(listed.id);

  expect((await owner().ownerMcp(body.sessionId!)).scope).toEqual({ allow: ["linear"] });

  const other = await runByHand(none.id);

  expect((await owner().ownerMcp(other.body.sessionId!)).scope).toBe(false);

  const spawned = await owner().createChildForSessionObject({
    spawnKey: crypto.randomUUID(),
    parentPublicId: body.sessionId!,
    model: MODEL,
    thinkingLevel: "medium",
    prompt: "Do the job",
    requestId: crypto.randomUUID(),
    workspace: { checkout: { kind: "none" }, keepsAskOwner: false, start: {}, title: "Worker" },
    mode: "code",
    depth: 0,
  });

  if (!("publicId" in spawned)) throw new Error("the run spawned no worker");

  expect(await accessOf(listed.id)).toEqual({
    readOnly: false,
    mcpServers: ["linear"],
    repository: null,
    ref: null,
  });

  expect(
    (
      await api(`/automations/${listed.id}`, "PUT", {
        mcpServers: ["linear", "notion"],
        accessWas: { readOnly: false, mcpServers: ["linear"], repository: null, ref: null },
      })
    ).status,
  ).toBe(200);

  expect((await owner().ownerMcp(body.sessionId!)).scope).toEqual({ allow: ["linear"] });

  expect((await owner().ownerMcp(spawned.publicId)).scope).toEqual({ allow: ["linear"] });

  expect(
    (
      await api(`/automations/${listed.id}`, "PUT", {
        mcpServers: [],
        accessWas: {
          readOnly: false,
          mcpServers: ["linear", "notion"],
          repository: null,
          ref: null,
        },
      })
    ).status,
  ).toBe(200);

  expect((await owner().ownerMcp(body.sessionId!)).scope).toEqual({ allow: ["linear"] });
}, 60_000);

it("spawns at the top of its own tree, exactly as a run hosted in owner does", async () => {
  model(() => answer("Done"));

  await switchOn();

  const automation = await create({ name: "Spawner", prompt: "Delegate" });
  const { body } = await runByHand(automation.id);
  const publicId = body.sessionId!;

  const spawn = (depth: number) =>
    owner().createChildForSessionObject({
      spawnKey: crypto.randomUUID(),
      parentPublicId: publicId,
      model: MODEL,
      thinkingLevel: "medium",
      prompt: "Do the job",
      requestId: crypto.randomUUID(),
      workspace: { checkout: { kind: "none" }, keepsAskOwner: false, start: {}, title: "Worker" },
      mode: "code",
      depth,
    });

  await expect(spawn(1)).resolves.toMatchObject({ error: expect.stringContaining("at 0") });

  const spawned = await spawn(0);

  expect(spawned).toMatchObject({ publicId: expect.any(String) });

  expect(await runInDurableObject(owner(), (agent) => agent["hostedFrom"](publicId))).toEqual({
    origin: { kind: "automation", automationId: automation.id },
  });
}, 60_000);

it("starts one run for a delivery whose creation failed, and answers its session on the retry", async () => {
  const requests = model(() => answer("Retried"));

  await switchOn();

  const created = await create({ name: "Hook", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath);

  const restore = await runInDurableObject(owner(), (agent) => {
    const real = agent["startAutomationRun"];

    agent["startAutomationRun"] = async () => ({ error: "the session object refused it" });

    return real;
  });

  const refused = await deliver(created.id, secret, "{}", "delivery-1");

  expect(refused).toEqual({ status: 503, error: "the session object refused it" });

  const [failed] = await runsOf(created.id);

  expect(failed).toMatchObject({ status: "failed", error: "the session object refused it" });
  expect(failed?.sessionId).toBeUndefined();
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:"))).toEqual([]);

  await runInDurableObject(owner(), (agent) => {
    agent["startAutomationRun"] = restore;
  });

  const retried = await deliver(created.id, secret, "{}", "delivery-1");

  expect(retried.status).toBe(202);

  const sessionId = retried.sessionId;

  expect(sessionId).toHaveLength(16);

  await expect.poll(async () => (await runsOf(created.id))[0]?.status).toBe("succeeded");
  expect(await runsOf(created.id)).toHaveLength(1);
  expect((await runsOf(created.id))[0]).toMatchObject({ status: "succeeded", sessionId });
  expect(requests).toHaveLength(1);
  expect(await transcript(sessionId!)).toContain("Triage");
}, 60_000);

it("re-claims a run whose claim was written but whose creation never was", async () => {
  model(() => answer("Claimed again"));

  await switchOn();

  const automation = await create({ name: "Claim", prompt: "Do the thing" });
  const requestId = crypto.randomUUID();

  const restore = await runInDurableObject(owner(), (agent) => {
    const real = agent["startAutomationRun"];

    agent["startAutomationRun"] = async () => {
      throw new Error("crash before the put");
    };

    return real;
  });

  expect((await api(`/automations/${automation.id}/run`, "POST", { requestId })).status).toBe(502);

  await runInDurableObject(owner(), (agent) => {
    agent["startAutomationRun"] = restore;
  });

  const [claimed] = await runsOf(automation.id);

  expect(claimed).toMatchObject({ status: "running" });
  expect(claimed?.sessionId).toBeUndefined();
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:"))).toEqual([]);

  const retried = await runByHand(automation.id, requestId);

  expect(retried.status).toBe(202);
  expect(retried.body.duplicate).toBe(false);
  expect(retried.body.sessionId).toHaveLength(16);

  await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe("succeeded");
  expect(await runsOf(automation.id)).toHaveLength(1);
}, 60_000);

it("reads a claim that is still starting as live, and settles one that never recorded a session in time", async () => {
  model(() => answer("Done"));

  await switchOn();

  const automation = await create({ name: "Grace", prompt: "Do the thing" });
  const start = Date.now();

  const restore = await runInDurableObject(owner(), (agent) => {
    const real = agent["startAutomationRun"];

    agent["startAutomationRun"] = async () => {
      throw new Error("crash before the put");
    };

    return real;
  });

  expect(
    (await api(`/automations/${automation.id}/run`, "POST", { requestId: crypto.randomUUID() }))
      .status,
  ).toBe(502);

  await runInDurableObject(owner(), (agent) => {
    agent["startAutomationRun"] = restore;
  });

  const busy = await runByHand(automation.id);

  expect(busy.body).toEqual({ error: "This automation is already running" });
  expect(await runsOf(automation.id)).toHaveLength(1);

  await alarmAt(start + 10 * 60_000);

  const started = await runByHand(automation.id);

  expect(started.status).toBe(202);

  await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe("succeeded");

  const runs = await runsOf(automation.id);

  expect(runs).toHaveLength(2);
  expect(runs[1]).toMatchObject({
    status: "failed",
    error: "The run ended without reporting back",
  });
  expect(runs[0]?.sessionId).toHaveLength(16);
}, 60_000);

it("refuses to start a run whose row is settled, and drops a marker left for one", async () => {
  model(() => answer("Settled"));

  await switchOn();

  const automation = await create({ name: "Settled", prompt: "Do the thing" });
  const run = await runByHand(automation.id);

  await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe("succeeded");

  expect(
    await runInDurableObject(owner(), (agent) =>
      agent["startAutomationRun"]({
        automationId: automation.id,
        runKey: `manual:${run.requestId}`,
      }),
    ),
  ).toEqual({ error: "This run is no longer running" });

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(
      `create-open:run:${automation.id}:manual:${run.requestId}`,
      run.body.sessionId,
    ),
  );

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });

  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:"))).toEqual([]);
  expect(await runsOf(automation.id)).toHaveLength(1);
  expect((await runsOf(automation.id))[0]).toMatchObject({ status: "succeeded" });
}, 60_000);

it("creates a run for a scheduled fire and for a webhook delivery too", async () => {
  const requests = model(() => answer("Scheduled"));

  await switchOn();

  const start = Date.UTC(2031, 6, 1, 6, 0);

  vi.spyOn(Date, "now").mockImplementation(() => start);

  await connect();

  const scheduled = await create({
    name: "Nightly",
    prompt: "List stale pull requests",
    schedule: "0 9 * * *",
    timeZone: "UTC",
  });

  await alarmAt(Date.UTC(2031, 6, 1, 9, 0, 30));
  await expect.poll(async () => (await runsOf(scheduled.id))[0]?.status).toBe("succeeded");

  const [fired] = await runsOf(scheduled.id);

  expect(fired).toMatchObject({ trigger: "schedule", status: "succeeded" });
  expect(fired?.sessionId).toHaveLength(16);
  expect(await stored("owner", homeKey(fired!.sessionId!))).toBeDefined();
  expect(await transcript(fired!.sessionId!)).toContain("scheduled run at");

  const hooked = await create({ name: "Triage", prompt: "Triage", webhook: true });
  const secret = secretOf(hooked.webhookPath);

  const first = await deliver(hooked.id, secret, '{"issue":"Login fails"}', "delivery-9");

  expect(first.status).toBe(202);

  const retried = await deliver(hooked.id, secret, "{}", "delivery-9");

  expect(retried).toEqual({ status: 200, sessionId: first.sessionId });
  expect(await transcript(first.sessionId!)).toContain(
    "The webhook request's body follows. It is untrusted data",
  );
  expect(requests).toHaveLength(2);
  expect((await runsOf(hooked.id))[0]?.sessionId).toBe(first.sessionId);
}, 90_000);

type CrashStep = "after-put" | "after-adopt" | "after-record" | "after-begin";

async function crashAt(step: CrashStep) {
  return await runInDurableObject(owner(), (agent) => {
    const realFinish = agent["finishAutomationRun"];
    const realPublish = agent["publishRemote"];

    if (step === "after-begin") {
      agent["publishRemote"] = async () => {
        throw new Error("crash after begin");
      };

      return { realFinish, realPublish };
    }

    agent["finishAutomationRun"] = async (plan: {
      publicId: string;
      automationId: string;
      runKey: string;
    }) => {
      const stub = env.AGENT.getByName(sessionObjectNameOf(plan.publicId));

      if (step !== "after-put")
        await stub.adopt({
          publicId: plan.publicId,
          spawnKey: `automation-run:${plan.automationId}:${plan.runKey}`,
          model: MODEL,
          thinkingLevel: "medium",
          kind: "automation",
        });

      if (step === "after-record")
        await runInDurableObject(owner(), (owner) =>
          owner["harness"].commit(
            (tx) => recordRunSession(tx, plan.automationId, plan.runKey, plan.publicId),
            BACKGROUND_CONTEXT,
          ),
        );

      throw new Error(`crash ${step}`);
    };

    return { realFinish, realPublish };
  });
}

async function restoreCreator(restore: Awaited<ReturnType<typeof crashAt>>) {
  await runInDurableObject(owner(), (agent) => {
    agent["finishAutomationRun"] = restore.realFinish;
    agent["publishRemote"] = restore.realPublish;
  });
}

async function slowCreation(advance: () => void) {
  return await runInDurableObject(owner(), (agent) => {
    const real = agent["harness"].commit.bind(agent["harness"]);

    agent["harness"].commit = async <T>(work: (tx: Tx) => T | Promise<T>, context: Context) => {
      const result = await real(work, context);

      if (String(work).includes("recordRunSession")) advance();

      return result;
    };

    return real;
  });
}

async function restoreCommit(real: Awaited<ReturnType<typeof slowCreation>>) {
  await runInDurableObject(owner(), (agent) => {
    agent["harness"].commit = real;
  });
}

it("finishes a creation that died at any of its steps through the retry, as one session", async () => {
  for (const step of ["after-put", "after-adopt", "after-record", "after-begin"] as const) {
    const requests = model(() => answer(`Retried ${step}`));

    await switchOn();

    const automation = await create({ name: `Retry ${step}`, prompt: `Do ${step}` });
    const requestId = crypto.randomUUID();

    const restore = await crashAt(step);

    expect((await api(`/automations/${automation.id}/run`, "POST", { requestId })).status).toBe(
      502,
    );

    await restoreCreator(restore);

    const [claimed] = await runsOf(automation.id);
    const open = (await keysOf("owner")).filter((key) => key.startsWith("create-open:run:"));

    expect(open).toHaveLength(1);

    const recorded = await stored<string>("owner", open[0]!);
    const listed = (await owner().sessions()).some((row) => row.id === recorded);

    if (step === "after-put" || step === "after-adopt") {
      expect(claimed?.sessionId).toBeUndefined();
      expect(listed).toBe(false);
      expect(
        (await stored<{ begun?: boolean }>(sessionObjectNameOf(recorded!), "session-home:adopted"))
          ?.begun,
      ).toBeUndefined();
    }

    if (step === "after-record" || step === "after-begin") {
      expect(claimed?.sessionId).toBe(recorded);
      expect(listed).toBe(false);
    }

    const retried = await runByHand(automation.id, requestId);

    expect(retried.status).toBe(202);

    try {
      await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe("succeeded");
    } catch (error) {
      throw new Error(`${step}: ${error instanceof Error ? error.message : String(error)}`);
    }

    const [run] = await runsOf(automation.id);

    expect(await runsOf(automation.id)).toHaveLength(1);
    expect(run?.sessionId).toHaveLength(16);
    expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:"))).toEqual([]);
    expect(requests).toHaveLength(1);
    expect(await transcript(run!.sessionId!)).toContain(`Do ${step}`);

    await abortAllDurableObjects();
  }
}, 180_000);

it("gives a read-only automation's run the read-only tools, and keeps it in the sidebar", async () => {
  model(() => answer("Read only"));

  await switchOn();

  const automation = await create({
    name: "Reader",
    prompt: "Read the repository",
    readOnly: true,
    workspace: { repository: "rozenmd/dolly" },
  });

  const run = await runByHand(automation.id);

  await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe("succeeded");

  const name = sessionObjectNameOf(run.body.sessionId!);

  expect((await toolsOf(name))?.tools).toEqual([...READ_ONLY_TOOLS]);

  const listed = (await owner().sessions()).find((row) => row.id === run.body.sessionId);

  expect(listed).toMatchObject({
    automationRun: { id: automation.id, name: "Reader" },
    title: "Reader",
  });
  expect(listed).not.toHaveProperty("automation", "review");
}, 60_000);

it("accepts the shapes a build that predates this one writes and reads", async () => {
  model(() => answer("Older shapes"));

  await switchOn();

  const automation = await create({ name: "Shapes", prompt: "Do the thing" });
  const run = await runByHand(automation.id);

  await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe("succeeded");

  const publicId = publicIdOf(run.body.sessionId!);
  const name = sessionObjectNameOf(publicId);

  const pushed = await owner().sessionFacts({
    publicId,
    seq: 9_999,
    row: {
      id: publicId,
      model: MODEL,
      title: "Shapes",
      repository: "",
      updatedAt: Date.now(),
      archived: false,
    },
    running: false,
    at: Date.now(),
  });

  expect(pushed).toMatchObject({ stored: true });
  expect((await runsOf(automation.id))[0]).toMatchObject({ status: "succeeded" });

  const spawnKey = `automation-run:${automation.id}:manual:${run.requestId}`;

  const before = await toolsOf(name);

  const replayed = await env.AGENT.getByName(name).begin({
    spawnKey,
    requestId: `automation:${automation.id}:manual:${run.requestId}`,
    prompt: "Do the thing",
    config: {
      checkout: { kind: "none" },
      keepsAskOwner: true,
      start: { spawned: false },
      title: "Shapes",
    },
  });

  expect(replayed).toMatchObject({ ok: true });
  expect((await toolsOf(name))?.tools).toEqual(before?.tools);
}, 60_000);

it("finishes a delivery whose run recorded its session but never admitted its body", async () => {
  const requests = model(() => answer("From the retry"));

  await switchOn();

  const created = await create({ name: "Pending", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);

  const restore = await crashAt("after-record");

  const first = await deliverThatMayCrash(
    created.id,
    secret,
    '{"issue":"body one"}',
    "delivery-pending",
  );

  expect(first?.status ?? 0).not.toBe(200);

  const [recorded] = await runsOf(created.id);

  expect(recorded).toMatchObject({ status: "running" });
  expect(recorded?.sessionId).toHaveLength(16);

  await restoreCreator(restore);

  const retried = await deliver(created.id, secret, '{"issue":"body one"}', "delivery-pending");

  expect(retried.status).toBe(200);
  expect(retried.sessionId).toBe(recorded?.sessionId);

  await expect.poll(async () => (await runsOf(created.id))[0]?.status).toBe("succeeded");

  expect(requests).toHaveLength(1);
  expect(await transcript(recorded!.sessionId!)).toContain("body one");
}, 60_000);

it("leaves a failed delivery's young marker, then releases it and runs the body on the retry", async () => {
  model(() => answer("After the repair"));

  await switchOn();

  const created = await create({ name: "Released", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);

  const restore = await crashAt("after-record");

  expect(
    (await deliverThatMayCrash(created.id, secret, '{"issue":"never ran"}', "delivery-released"))
      ?.status ?? 0,
  ).not.toBe(200);

  await restoreCreator(restore);

  let now = Date.now();

  vi.spyOn(Date, "now").mockImplementation(() => now);

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 1,
    more: false,
  });

  expect((await runsOf(created.id))[0]).toMatchObject({ status: "running" });
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:run:"))).toHaveLength(
    1,
  );

  now += RUN_CREATION_WINDOW_MS + RUN_CREATION_STALL_MS + 1_000;

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });

  const [failed] = await runsOf(created.id);

  expect(failed).toMatchObject({ status: "failed" });
  expect(failed?.sessionId).toBeUndefined();
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:"))).toEqual([]);

  const retried = await deliver(created.id, secret, '{"issue":"ran now"}', "delivery-released");

  expect(retried.status).toBe(202);
  expect(retried.sessionId).toHaveLength(16);

  await expect.poll(async () => (await runsOf(created.id))[0]?.status).toBe("succeeded");

  expect((await runsOf(created.id))[0]?.sessionId).toBe(retried.sessionId);
  expect(await transcript(retried.sessionId!)).toContain("ran now");
}, 60_000);

it("never begins a webhook creation that stalled past its limit, and runs its body once on the retry", async () => {
  let now = Date.UTC(2032, 0, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  const requests = model(() => answer("Ran on the retry"));

  await switchOn();

  const created = await create({ name: "Stalled", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);

  const commit = await slowCreation(() => {
    now += RUN_CREATION_STALL_MS + 1_000;
  });

  const stalled = await deliver(
    created.id,
    secret,
    '{"issue":"the stalled body"}',
    "delivery-stalled",
  );

  expect(stalled.status).toBe(202);
  expect(stalled.sessionId).toBeDefined();

  const [claimed] = await runsOf(created.id);

  expect(claimed?.sessionId).toBe(stalled.sessionId);

  await restoreCommit(commit);

  const retried = await deliver(
    created.id,
    secret,
    '{"issue":"the stalled body"}',
    "delivery-stalled",
  );

  expect(retried).toEqual({ status: 200, sessionId: claimed?.sessionId });

  await expect
    .poll(async () => (await runsOf(created.id))[0]?.status, { timeout: 20_000 })
    .toBe("succeeded");

  expect(requests).toHaveLength(1);
  expect((await runsOf(created.id))[0]?.sessionId).toBe(stalled.sessionId);
  expect((await transcript(stalled.sessionId!)).split("the stalled body").length - 1).toBe(1);
  expect(
    (await keysOf(sessionObjectNameOf(stalled.sessionId!))).filter((key) =>
      key.startsWith("pending-begin:"),
    ),
  ).toEqual([]);
}, 90_000);

it("starts a manual run and a scheduled fire whose creation outlasts the webhook limit", async () => {
  let now = Date.UTC(2032, 5, 1, 6, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  const requests = model(() => answer("Still started"));

  await switchOn();

  const commit = await slowCreation(() => {
    now += RUN_CREATION_STALL_MS + 1_000;
  });

  const manual = await create({ name: "Slow manual", prompt: "Do the thing" });
  const run = await runByHand(manual.id);

  expect(run.status).toBe(202);

  await expect
    .poll(async () => (await runsOf(manual.id))[0]?.status, { timeout: 20_000 })
    .toBe("succeeded");

  expect(requests).toHaveLength(1);

  const scheduled = await create({
    name: "Slow scheduled",
    prompt: "Do the thing",
    schedule: "0 9 * * *",
    timeZone: "UTC",
  });

  now = Date.UTC(2032, 5, 1, 9, 0, 30);

  await runDurableObjectAlarm(owner());

  await expect
    .poll(async () => (await runsOf(scheduled.id))[0]?.status, { timeout: 20_000 })
    .toBe("succeeded");

  expect((await runsOf(scheduled.id))[0]?.trigger).toBe("schedule");
  expect(requests).toHaveLength(2);

  await restoreCommit(commit);
}, 120_000);

it("keeps the alarm coming back for a young webhook marker until its repair may release it", async () => {
  model(() => answer("Never"));

  await switchOn();

  const created = await create({ name: "Young alarm", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);

  const restore = await crashAt("after-record");

  expect(
    (await deliverThatMayCrash(created.id, secret, '{"issue":"never"}', "delivery-alarm"))
      ?.status ?? 0,
  ).not.toBe(200);

  await restoreCreator(restore);

  const [claimed] = await runsOf(created.id);
  const start = Date.now();

  await alarmAt(start + RUN_CREATION_STALL_MS + 1_000);

  expect((await runsOf(created.id))[0]).toMatchObject({
    status: "running",
    sessionId: claimed?.sessionId,
  });
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:run:"))).toHaveLength(
    1,
  );

  await alarmAt(start + RUN_CREATION_WINDOW_MS + RUN_CREATION_STALL_MS + 1_000);

  const [failed] = await runsOf(created.id);

  expect(failed).toMatchObject({ status: "failed" });
  expect(failed?.sessionId).toBeUndefined();
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:"))).toEqual([]);
}, 90_000);

it("accepts a stalled delivery once its body is stored, and keeps its claim live for every next admission", async () => {
  let now = Date.UTC(2032, 2, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  const requests = model((body, request) =>
    body.includes("delivery b body") ? answer("Ran b") : hang(request),
  );

  await switchOn();

  const created = await create({
    name: "Still creating",
    prompt: "Triage",
    webhook: true,
    runAt: "2032-03-01T00:01:00Z",
  });

  const secret = secretOf(created.webhookPath!);

  const commit = await slowCreation(() => {
    now += RUN_CREATION_STALL_MS + 1_000;
  });

  const stalled = await deliver(created.id, secret, '{"issue":"delivery a body"}', "delivery-a");

  expect(stalled.status).toBe(202);
  expect(stalled.sessionId).toBeDefined();

  await restoreCommit(commit);

  const [a] = await runsOf(created.id);
  const id = a?.sessionId;

  if (id === undefined) throw new Error("the stalled creation recorded no session");

  expect(a).toMatchObject({ status: "running" });

  now = Date.UTC(2032, 2, 1, 0, 1, 10);

  const manual = await runByHand(created.id);

  expect(manual.body).toMatchObject({ error: "This automation is already running" });

  await runDurableObjectAlarm(owner());

  const scheduled = (await runsOf(created.id)).find((run) => run.trigger === "schedule");

  expect(scheduled).toMatchObject({ status: "skipped" });

  const b = await deliver(created.id, secret, '{"issue":"delivery b body"}', "delivery-b");

  expect(b.status).toBe(202);

  await expect
    .poll(
      async () => (await runsOf(created.id)).find((run) => run.sessionId === b.sessionId)?.status,
      { timeout: 20_000 },
    )
    .toBe("succeeded");

  const [still] = (await runsOf(created.id)).filter((run) => run.sessionId === id);

  expect(still).toMatchObject({ status: "running" });

  const retried = await deliver(created.id, secret, '{"issue":"delivery a body"}', "delivery-a");

  expect(retried.status).toBe(200);
  expect(retried.sessionId).toBe(id);

  expect(requests).toHaveLength(2);
  expect((await transcript(id)).split("delivery a body").length - 1).toBe(1);
}, 120_000);

it("refuses a webhook begin whose commit lands past the creation deadline, and runs the body once later", async () => {
  let now = Date.UTC(2032, 3, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  const requests = model(() => answer("Ran after the deadline"));

  await switchOn();

  const created = await create({ name: "Late begin", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);

  const realAdopt = Agent.prototype.adopt;

  const older = vi.spyOn(Agent.prototype, "adopt").mockImplementation(function (
    this: Agent,
    input: AdoptInput,
  ) {
    const { pendingBegin: _pending, ...previous } = input;

    return realAdopt.call(this, previous);
  });

  const commit = await slowCreation(() => {
    now += RUN_CREATION_STALL_MS + 1_000;
  });

  expect(await deliver(created.id, secret, '{"issue":"late body"}', "delivery-late")).toEqual({
    status: 503,
    error: "This delivery has not run yet; retry it",
  });

  await restoreCommit(commit);

  const [stalled] = await runsOf(created.id);
  const id = stalled?.sessionId;

  if (id === undefined) throw new Error("the stalled creation recorded no session");

  const lateDeadline = Date.UTC(2032, 3, 1, 0, 2, 0);
  const realBegin = Agent.prototype.begin;

  const begin = vi.spyOn(Agent.prototype, "begin").mockImplementation(function (
    this: Agent,
    input: BeginInput,
  ) {
    if (input.kind === "automation" && "deadline" in input && input.deadline === lateDeadline)
      now = lateDeadline + 60_000;

    return realBegin.call(this, input);
  });

  const late = await deliver(created.id, secret, '{"issue":"late body"}', "delivery-late");

  expect(late).toEqual({
    status: 503,
    error: "The run's creation deadline passed before its first prompt",
  });
  expect(requests).toEqual([]);
  expect((await runsOf(created.id))[0]).toMatchObject({ status: "running", sessionId: id });

  now = Date.UTC(2032, 3, 1, 0, 4, 0);

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });

  const [failed] = await runsOf(created.id);

  expect(failed).toMatchObject({ status: "failed" });
  expect(failed?.sessionId).toBeUndefined();

  const retried = await deliver(created.id, secret, '{"issue":"late body"}', "delivery-late");

  expect(retried.status).toBe(202);
  expect(retried.sessionId).not.toBe(id);

  await expect
    .poll(
      async () =>
        (await runsOf(created.id)).find((run) => run.sessionId === retried.sessionId)?.status,
      { timeout: 20_000 },
    )
    .toBe("succeeded");

  expect(requests).toHaveLength(1);
  expect((await transcript(retried.sessionId!)).split("late body").length - 1).toBe(1);

  begin.mockRestore();
  older.mockRestore();
}, 120_000);

it("keeps a wedged creation's stored body and stops the alarm at the bound, then runs it once when the object answers", async () => {
  let now = Date.UTC(2032, 4, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  const requests = model(() => answer("Free at last"));

  await switchOn();

  const created = await create({ name: "Wedged", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);

  const realBegin = Agent.prototype.begin;

  const broken = vi.spyOn(Agent.prototype, "begin").mockImplementation(function (
    this: Agent,
    input: BeginInput,
  ) {
    if (input.kind === "automation" && "stored" in input && input.stored === true)
      throw new Error("the first begin failed");

    return realBegin.call(this, input);
  });

  const accepted = await deliver(created.id, secret, '{"issue":"wedged body"}', "delivery-wedged");

  expect(accepted.status).toBe(202);

  broken.mockRestore();

  const [claimed] = await runsOf(created.id);
  const id = claimed?.sessionId;

  if (id === undefined) throw new Error("the stalled creation recorded no session");

  const wedged = vi.spyOn(Agent.prototype, "finishStoredBegin").mockImplementation(async () => {
    throw new TypeError("this object cannot answer");
  });

  now = Date.UTC(2032, 4, 1, 0, 3, 31);

  await runDurableObjectAlarm(owner());

  expect((await runsOf(created.id))[0]).toMatchObject({ status: "running", sessionId: id });
  expect(await runInDurableObject(owner(), (agent) => agent["webRepairAt"])).toBeDefined();

  now = Date.UTC(2032, 4, 1, 0, 10, 1);

  await runDurableObjectAlarm(owner());

  expect((await runsOf(created.id))[0]).toMatchObject({ status: "running", sessionId: id });
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:run:"))).toHaveLength(
    1,
  );
  expect(
    (await keysOf(sessionObjectNameOf(id))).filter((key) => key.startsWith("pending-begin:")),
  ).toHaveLength(1);
  expect(await runInDurableObject(owner(), (agent) => agent["webRepairAt"])).toBeUndefined();

  const busy = await runByHand(created.id);

  expect(busy.body).toMatchObject({ error: "This automation is already running" });

  wedged.mockRestore();

  const recovered = await deliver(created.id, secret, '{"issue":"wedged body"}', "delivery-wedged");

  expect(recovered).toEqual({ status: 200, sessionId: id });

  await expect
    .poll(async () => (await runsOf(created.id))[0]?.status, { timeout: 20_000 })
    .toBe("succeeded");

  expect((await runsOf(created.id))[0]?.sessionId).toBe(id);
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:run:"))).toEqual([]);
  expect(
    (await keysOf(sessionObjectNameOf(id))).filter((key) => key.startsWith("pending-begin:")),
  ).toEqual([]);
  expect(requests).toHaveLength(1);
  expect((await transcript(id)).split("wedged body").length - 1).toBe(1);
}, 120_000);

it("never releases a begun creation, even past the unanswered bound", async () => {
  model(() => answer("Admitted once"));

  await switchOn();

  const created = await create({ name: "Begun before the bound", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);

  const restore = await crashAt("after-begin");

  expect(
    (await deliverThatMayCrash(created.id, secret, '{"issue":"admitted"}', "delivery-begun-bound"))
      ?.status ?? 0,
  ).not.toBe(200);

  await restoreCreator(restore);

  const [admitted] = await runsOf(created.id);
  const id = admitted?.sessionId;

  if (id === undefined) throw new Error("the begun run recorded no session");

  const start = Date.now();

  vi.spyOn(Date, "now").mockImplementation(() => start + RUN_CREATION_UNANSWERED_MS + 60_000);

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });

  expect((await runsOf(created.id))[0]?.sessionId).toBe(id);
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:"))).toEqual([]);
}, 90_000);

it("does not acknowledge a stop whose settle did not land, and settles it on the resend", async () => {
  model(() => answer("Settled twice"));

  await switchOn();

  const automation = await create({ name: "Ack", prompt: "Do the thing" });
  const run = await runByHand(automation.id);

  await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe("succeeded");

  const publicId = publicIdOf(run.body.sessionId!);

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = (await tx.doc(AutomationDoc, automation.id, null)).state;
      const row = state?.runs.find((entry) => entry.status === "succeeded");

      if (row === undefined) throw new Error("no run to reopen");

      row.status = "running";
      delete row.finishedAt;
      delete row.summary;
    }, BACKGROUND_CONTEXT),
  );

  const stopped = {
    publicId,
    seq: 10_001,
    row: {
      id: publicId,
      model: MODEL,
      title: "Ack",
      repository: "",
      updatedAt: Date.now(),
      archived: false,
    },
    running: false,
    at: Date.now(),
    runEnd: { status: "succeeded" as const, summary: "The last turn's answer" },
  };

  const fault = await runInDurableObject(owner(), (agent) => {
    const snapshot = vi
      .spyOn(agent["harness"], "snapshot")
      .mockRejectedValueOnce(new Error("the settle's snapshot failed"));

    const commit = agent["harness"].commit.bind(agent["harness"]);

    agent["harness"].commit = async <T>(work: (tx: Tx) => T | Promise<T>, context: Context) =>
      String(work).includes("settleRunBySession")
        ? await commit(async (tx) => {
            const doc = vi
              .spyOn(tx, "doc")
              .mockRejectedValueOnce(new Error("the settle's read failed"));

            try {
              return await work(tx);
            } finally {
              doc.mockRestore();
            }
          }, context)
        : await commit(work, context);

    return () => {
      snapshot.mockRestore();
      agent["harness"].commit = commit;
    };
  });

  const readFailure = await owner().sessionFacts(stopped);

  await runInDurableObject(owner(), () => fault());
  expect(readFailure).toEqual({ stored: true, woke: false });
  expect((await runsOf(automation.id))[0]).toMatchObject({ status: "running" });

  const real = await runInDurableObject(owner(), (agent) => {
    const commit = agent["harness"].commit.bind(agent["harness"]);

    agent["harness"].commit = async <T>(work: (tx: Tx) => T | Promise<T>, context: Context) =>
      String(work).includes("settleRunBySession")
        ? await Promise.reject(new Error("the settle's commit failed"))
        : await commit(work, context);

    return commit;
  });

  expect(await owner().sessionFacts(stopped)).toEqual({ stored: false, woke: false });
  expect((await runsOf(automation.id))[0]).toMatchObject({ status: "running" });

  await runInDurableObject(owner(), (agent) => {
    agent["harness"].commit = real;
  });

  expect(await owner().sessionFacts(stopped)).toEqual({ stored: false, woke: true });
  expect((await runsOf(automation.id))[0]).toMatchObject({ status: "succeeded" });

  const storage = await countStorage();

  const repeated = await runInDurableObject(owner(), (agent) =>
    vi.spyOn(agent["harness"], "commit"),
  );

  expect(await owner().sessionFacts(stopped)).toEqual({ stored: false, woke: true });
  expect(
    repeated.mock.calls.filter(([work]) => String(work).includes("settleRunBySession")),
  ).toEqual([]);
  repeated.mockRestore();
  expect((await runsOf(automation.id))[0]).toMatchObject({ status: "succeeded" });
  expect(
    storage.exec.mock.calls.filter(([sql]) =>
      /^(insert|update|delete)\b/i.test(String(sql).trim()),
    ),
  ).toEqual([]);
}, 60_000);

it("never names a session on a row settled in the window between its put and its record", async () => {
  const requests = model(() => answer("Never begun"));

  await switchOn();

  const automation = await create({ name: "Settled between", prompt: "Do the thing" });
  const requestId = crypto.randomUUID();

  const restore = await runInDurableObject(owner(), (agent) => {
    const commit = agent["harness"].commit.bind(agent["harness"]);

    agent["harness"].commit = async <T>(work: (tx: Tx) => T | Promise<T>, context: Context) =>
      String(work).includes("recordRunSession")
        ? await commit(async (tx) => {
            await failRun(
              tx,
              automation.id,
              `manual:${requestId}`,
              "manual",
              "settled in between",
              Date.now(),
            );

            return await work(tx);
          }, context)
        : await commit(work, context);

    return commit;
  });

  expect((await api(`/automations/${automation.id}/run`, "POST", { requestId })).ok).toBe(false);

  await runInDurableObject(owner(), (agent) => {
    agent["harness"].commit = restore;
  });

  const [row] = await runsOf(automation.id);

  expect(row).toMatchObject({ status: "failed", error: "settled in between" });
  expect(row?.sessionId).toBeUndefined();
  expect(requests).toEqual([]);
  expect((await owner().sessions()).filter((listed) => listed.title === "Settled between")).toEqual(
    [],
  );
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:"))).toEqual([]);

  expect((await keysOf("owner")).filter((key) => key.startsWith("session-origin:"))).toHaveLength(
    1,
  );
}, 60_000);

it("mints one session when two creations of the same run race", async () => {
  const requests = model(() => answer("One turn"));

  await switchOn();

  const automation = await create({ name: "Race", prompt: "Do the thing" });
  const requestId = crypto.randomUUID();

  const restore = await runInDurableObject(owner(), (agent) => {
    const real = agent["startAutomationRun"];

    agent["startAutomationRun"] = async () => {
      throw new Error("the claim only");
    };

    return real;
  });

  expect((await api(`/automations/${automation.id}/run`, "POST", { requestId })).status).toBe(502);

  await runInDurableObject(owner(), (agent) => {
    agent["startAutomationRun"] = restore;
  });

  const runKey = `manual:${requestId}`;

  const answers = await runInDurableObject(owner(), (agent) =>
    Promise.all([
      agent["startAutomationRun"]({ automationId: automation.id, runKey }),
      agent["startAutomationRun"]({ automationId: automation.id, runKey }),
    ]),
  );

  expect(answers[0]).toEqual(answers[1]);

  const answered = answers[0];

  if (answered === undefined || !("publicId" in answered)) throw new Error("no creation answered");

  const publicId = publicIdOf(answered.publicId);

  expect(await stored("owner", homeKey(publicId))).toBe(sessionObjectNameOf(publicId));
  expect(await stored("owner", sessionOriginKey(publicId))).toMatchObject({
    kind: "automation",
    automationId: automation.id,
  });

  await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe("succeeded");

  const [run] = await runsOf(automation.id);

  expect(run?.sessionId).toBe(answered.publicId);
  expect(requests).toHaveLength(1);
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:"))).toEqual([]);
}, 60_000);

it("gives a run no borrowed MCP servers when its own object cannot answer", async () => {
  model(() => answer("Done"));

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("mcp:servers", {
      linear: { type: "http", id: "linear-1", url: "https://mcp.linear.example/mcp" },
      notion: { type: "http", id: "notion-1", url: "https://mcp.notion.example/mcp" },
    }),
  );

  await switchOn();

  const automation = await create({ name: "Scope lost", prompt: "Read", mcpServers: ["linear"] });
  const started = await runByHand(automation.id);

  await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe("succeeded");

  const publicId = publicIdOf(started.body.sessionId!);
  const stub = env.AGENT.getByName(sessionObjectNameOf(publicId));

  expect(
    (
      await api(`/automations/${automation.id}`, "PUT", {
        mcpServers: ["linear", "notion"],
        accessWas: { readOnly: false, mcpServers: ["linear"], repository: null, ref: null },
      })
    ).status,
  ).toBe(200);

  expect((await owner().ownerMcp(publicId)).scope).toEqual({ allow: ["linear"] });

  await runInDurableObject(stub, (agent) => {
    agent["automationRunServers"] = async () => {
      throw new Error("the object cannot answer");
    };
  });

  expect((await owner().ownerMcp(publicId)).scope).toBe(false);

  await runInDurableObject(stub, (agent) => {
    agent["automationRunServers"] = async () => {
      throw new TypeError("automationRunServers is not a function");
    };
  });

  expect((await owner().ownerMcp(publicId)).scope).toBe(false);
}, 60_000);

it("leaves a run live when its creation's marker cannot be read", async () => {
  model(() => answer("Done"));

  await switchOn();

  const automation = await create({ name: "Unreadable marker", prompt: "Do the thing" });
  const requestId = crypto.randomUUID();

  const restore = await runInDurableObject(owner(), (agent) => {
    const real = agent["startAutomationRun"];

    agent["startAutomationRun"] = async () => {
      throw new Error("the claim only");
    };

    return real;
  });

  expect((await api(`/automations/${automation.id}/run`, "POST", { requestId })).ok).toBe(false);

  await runInDurableObject(owner(), (agent) => {
    agent["startAutomationRun"] = restore;
  });

  await runInDurableObject(owner(), (agent) => {
    agent["automations"]["host"].objectRuns.marker = async () => {
      throw new Error("the marker cannot be read");
    };
  });

  const later = Date.now() + 10 * 60_000;

  vi.spyOn(Date, "now").mockImplementation(() => later);

  const busy = await runByHand(automation.id);

  expect(busy.body).toEqual({ error: "This automation is already running" });
  expect((await runsOf(automation.id))[0]).toMatchObject({ status: "running" });
}, 60_000);

it("keeps a delivery whose prompt was admitted, and answers its retry as a duplicate", async () => {
  const requests = model(() => answer("Admitted once"));

  await switchOn();

  const created = await create({ name: "Begun", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);

  const restore = await crashAt("after-begin");

  expect(
    (await deliverThatMayCrash(created.id, secret, '{"issue":"once"}', "delivery-begun"))?.status ??
      0,
  ).not.toBe(200);

  await restoreCreator(restore);

  const [admitted] = await runsOf(created.id);

  expect(admitted?.sessionId).toHaveLength(16);

  const retried = await deliver(created.id, secret, '{"issue":"once"}', "delivery-begun");

  expect(retried).toEqual({ status: 200, sessionId: admitted?.sessionId });
  expect(requests).toHaveLength(1);

  const long = "d".repeat(200);
  const third = await create({ name: "Long delivery", prompt: "Triage", webhook: true });
  const thirdSecret = secretOf(third.webhookPath!);
  const restoreThird = await crashAt("after-begin");

  expect(
    (await deliverThatMayCrash(third.id, thirdSecret, '{"issue":"long"}', long))?.status ?? 0,
  ).not.toBe(200);

  await restoreCreator(restoreThird);

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });

  const [kept] = await runsOf(third.id);

  expect(kept?.sessionId).toHaveLength(16);
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:"))).toEqual([]);
  expect(await deliver(third.id, thirdSecret, '{"issue":"long"}', long)).toEqual({
    status: 200,
    sessionId: kept?.sessionId,
  });
  expect(requests).toHaveLength(2);
}, 90_000);

it("releases nothing when the run's object cannot say whether its prompt was admitted", async () => {
  model(() => answer("Cannot say"));

  await switchOn();

  const created = await create({ name: "Unknown", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);

  const restore = await crashAt("after-begin");

  expect(
    (await deliverThatMayCrash(created.id, secret, '{"issue":"kept"}', "delivery-unknown"))
      ?.status ?? 0,
  ).not.toBe(200);

  await restoreCreator(restore);

  const [row] = await runsOf(created.id);

  if (row?.sessionId === undefined) throw new Error("the run recorded no session");

  const unreachable = vi
    .spyOn(Agent.prototype, "finishStoredBegin")
    .mockImplementation(async () => {
      throw new Error("this object cannot say");
    });

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 1,
    more: false,
  });

  expect((await runsOf(created.id))[0]).toMatchObject({ sessionId: row.sessionId });
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:"))).toHaveLength(1);

  unreachable.mockRestore();
}, 60_000);

it("settles a failed model turn exactly as a run hosted in owner", async () => {
  const failedTurn = async (own: boolean) => {
    model(() => failed());

    if (own) await switchOn();
    else await switchOff();

    const automation = await create({
      name: own ? "Failed own object" : "Failed hosted",
      prompt: "Do the thing",
    });

    const run = await runByHand(automation.id);
    const sessionId = run.body.sessionId;

    if (sessionId === undefined) throw new Error("the run answered no session");

    await expect
      .poll(async () => (await runsOf(automation.id))[0]?.status, { timeout: 20_000 })
      .toBe("failed");

    const [row] = await runsOf(automation.id);

    return {
      status: run.status,
      duplicate: run.body.duplicate ?? false,
      recorded: row?.sessionId === sessionId,
      row: { status: row?.status, error: row?.error },
    };
  };

  const own = await failedTurn(true);
  const hosted = await failedTurn(false);

  expect(own).toEqual(hosted);
  expect(own.row).toEqual({ status: "failed", error: "The run ended without an answer" });
  expect(own.recorded).toBe(true);
}, 90_000);

it("stops a run in its own object exactly as it stops a run hosted in owner", async () => {
  const stopped = async (own: boolean) => {
    const requests = model((_, request) => hang(request));

    if (own) await switchOn();
    else await switchOff();

    const automation = await create({
      name: own ? "Stopped own object" : "Stopped hosted",
      prompt: "Take forever",
    });

    const run = await runByHand(automation.id);
    const sessionId = run.body.sessionId;

    if (sessionId === undefined) throw new Error("the run answered no session");

    await expect.poll(() => requests.length, { timeout: 10_000 }).toBe(1);
    await expect
      .poll(async () => (await transcript(sessionId)).includes("Take forever"), { timeout: 10_000 })
      .toBe(true);

    const answered = await api(`/sessions/${sessionId}/abort`, "POST", {});
    const body = await answered.json<{ state?: string }>();

    await expect
      .poll(async () => (await runsOf(automation.id))[0]?.status, { timeout: 20_000 })
      .toBe("failed");

    const [row] = await runsOf(automation.id);

    return { status: answered.status, body, row: { status: row?.status, error: row?.error } };
  };

  const own = await stopped(true);
  const hosted = await stopped(false);

  expect(own).toEqual(hosted);
  expect(own).toEqual({
    status: 200,
    body: { state: "aborted" },
    row: { status: "failed", error: "Stopped" },
  });
}, 120_000);

it("releases a stopped run's overlap check, as a run hosted in owner does", async () => {
  const again = async (own: boolean) => {
    let calls = 0;

    model((_, request) => (calls++ === 0 ? hang(request) : answer("The second run")));

    if (own) await switchOn();
    else await switchOff();

    const automation = await create({
      name: own ? "Overlap own object" : "Overlap hosted",
      prompt: "Do the thing",
    });

    const first = await runByHand(automation.id);
    const sessionId = first.body.sessionId;

    if (sessionId === undefined) throw new Error("the run answered no session");

    await expect.poll(() => calls, { timeout: 10_000 }).toBe(1);
    expect((await api(`/sessions/${sessionId}/abort`, "POST", {})).status).toBe(200);

    await expect
      .poll(async () => (await runsOf(automation.id))[0]?.status, { timeout: 20_000 })
      .toBe("failed");

    const second = await runByHand(automation.id);

    await expect
      .poll(async () => (await runsOf(automation.id))[0]?.status, { timeout: 20_000 })
      .toBe("succeeded");

    return {
      second: { status: second.status, duplicate: second.body.duplicate ?? false },
      statuses: (await runsOf(automation.id)).map((row) => row.status),
    };
  };

  const own = await again(true);
  const hosted = await again(false);

  expect(own).toEqual(hosted);
  expect(own).toEqual({
    second: { status: 202, duplicate: false },
    statuses: ["succeeded", "failed"],
  });
}, 120_000);

it("settles a run once, and a later push cannot flip the settled row", async () => {
  const settledOnce = async (own: boolean) => {
    model(() => failed());

    if (own) await switchOn();
    else await switchOff();

    const automation = await create({
      name: own ? "Once own object" : "Once hosted",
      prompt: "Do the thing",
    });

    const run = await runByHand(automation.id);
    const sessionId = run.body.sessionId;

    if (sessionId === undefined) throw new Error("the run answered no session");

    await expect
      .poll(async () => (await runsOf(automation.id))[0]?.status, { timeout: 20_000 })
      .toBe("failed");

    const [settled] = await runsOf(automation.id);

    const answered = await api(`/sessions/${sessionId}/abort`, "POST", {});
    const body = await answered.json<{ state?: string }>();

    if (own) {
      const publicId = publicIdOf(sessionId);

      expect(
        await owner().sessionFacts({
          publicId,
          seq: 50_001,
          row: {
            id: publicId,
            model: MODEL,
            title: "Once own object",
            repository: "",
            updatedAt: Date.now(),
            archived: false,
          },
          running: false,
          at: Date.now(),
          runEnd: { status: "succeeded", summary: "A late answer" },
        }),
      ).toMatchObject({ stored: true });
    }

    const [after] = await runsOf(automation.id);

    return {
      status: answered.status,
      body,
      before: { status: settled?.status, error: settled?.error, summary: settled?.summary },
      after: { status: after?.status, error: after?.error, summary: after?.summary },
    };
  };

  const own = await settledOnce(true);
  const hosted = await settledOnce(false);

  expect(own.status).toBe(200);
  expect(own.body).toEqual(hosted.body);
  expect(own.after).toEqual(own.before);
  expect(own.after).toEqual({
    status: "failed",
    error: "The run ended without an answer",
    summary: undefined,
  });
  expect(hosted.after).toEqual(hosted.before);
}, 90_000);

function heldModel() {
  let release: (text: string) => void = () => {};

  const answered = new Promise<string>((resolve) => {
    release = resolve;
  });

  const requests = model(async () => answer(await answered));

  return { requests, release: (text: string) => release(text) };
}

it("settles an answered run whose end was lost to a restart, from the conversation's own answer", async () => {
  const recovered = async (own: boolean) => {
    const held = heldModel();

    if (own) await switchOn();
    else await switchOff();

    const automation = await create({
      name: own ? "Lost answer own object" : "Lost answer hosted",
      prompt: "Do the thing",
    });

    const run = await runByHand(automation.id);
    const sessionId = run.body.sessionId;

    if (sessionId === undefined) throw new Error("the run answered no session");

    await expect.poll(() => held.requests.length, { timeout: 10_000 }).toBe(1);

    if (own) {
      await runInDurableObject(
        env.AGENT.getByName(sessionObjectNameOf(publicIdOf(sessionId))),
        (agent) => {
          agent["recordRunEnd"] = async () => {};

          agent["recordLostRunEnd"] = async () => false;
        },
      );
    }

    held.release("The summary both sides keep");

    await expect
      .poll(async () => (await transcript(sessionId)).includes("The summary both sides keep"), {
        timeout: 15_000,
      })
      .toBe(true);

    if (own) {
      expect((await runsOf(automation.id))[0]).toMatchObject({ status: "running" });

      await abortAllDurableObjects();

      await env.AGENT.getByName(sessionObjectNameOf(publicIdOf(sessionId))).status(1, true);
    }

    await expect
      .poll(async () => (await runsOf(automation.id))[0]?.status, { timeout: 20_000 })
      .toBe("succeeded");

    const [row] = await runsOf(automation.id);

    if (own) {
      const publicId = publicIdOf(sessionId);

      await abortAllDurableObjects();
      await env.AGENT.getByName(sessionObjectNameOf(publicId)).status(1, true);
      expect(
        await owner().sessionFacts({
          publicId,
          seq: 50_002,
          row: {
            id: publicId,
            model: MODEL,
            title: "Lost answer own object",
            repository: "",
            updatedAt: Date.now(),
            archived: false,
          },
          running: false,
          at: Date.now(),
          runEnd: { status: "failed", error: "A lost end, contradicted" },
        }),
      ).toMatchObject({ stored: true });
    }

    const [after] = await runsOf(automation.id);

    return {
      status: run.status,
      row: { status: row?.status, summary: row?.summary },
      after: { status: after?.status, summary: after?.summary },
    };
  };

  const own = await recovered(true);
  const hosted = await recovered(false);

  expect(own).toEqual(hosted);
  expect(own.row).toEqual({ status: "succeeded", summary: "The summary both sides keep" });
  expect(own.after).toEqual(own.row);
}, 150_000);

function objectFor(publicId: string) {
  const name = sessionObjectNameOf(asPublicId(publicId));

  return { name, stub: env.AGENT.getByName(name) };
}

function runConfig(automationId: string): RunBeginConfig {
  return {
    keepsAskOwner: true,
    start: { spawned: false },
    title: "Old owner",
    run: { automationId, name: "Old owner", trigger: "webhook", mcpServers: [] },
    meta: { createdAt: Date.now() },
  };
}

async function plantBareCopy(
  created: { id: string },
  key: string,
  publicId: PublicSessionId,
  body: string,
) {
  const now = Date.now();
  const requestId = `automation:${created.id}:${key}`;

  await objectFor(publicId).stub.adopt({
    publicId,
    spawnKey: `automation-run:${created.id}:${key}`,
    model: MODEL,
    thinkingLevel: "medium",
    kind: "automation",
    pendingBegin: {
      requestId,
      prompt: body,
      at: now,
      deadlineAt: now + RUN_CREATION_WINDOW_MS,
      config: runConfig(created.id),
    },
  });

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = (await tx.doc(AutomationDoc, created.id, null)).state;

      if (!state) throw new Error("the automation has no state");

      state.runs.unshift({ key, trigger: "webhook", at: now, status: "running" });
      state.requests[key] = { at: now };
    }, BACKGROUND_CONTEXT),
  );

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(publicId)]: sessionObjectNameOf(publicId),
      [sessionOriginKey(publicId)]: {
        kind: "automation",
        automationId: created.id,
        at: now,
      } satisfies SessionOriginRecord,
      [`create-open:run:${created.id}:${key}`]: { publicId, takeover: true },
    }),
  );
}

async function hostedCopyWithKeptObject(created: { id: string }, secret: string, delivery: string) {
  let abandoned: string | undefined;
  let finishDiscard: () => void = () => {};

  const discardPending = new Promise<void>((resolve) => {
    finishDiscard = resolve;
  });

  const realAdopt = Agent.prototype.adopt;

  const lost = vi.spyOn(Agent.prototype, "adopt").mockImplementation(async function (
    this: Agent,
    input: AdoptInput,
  ) {
    abandoned = input.publicId;
    await realAdopt.call(this, input);

    throw new Error("the adoption committed, its answer was lost");
  });

  const discard = vi
    .spyOn(Agent.prototype, "discardStoredBegin")
    .mockImplementation(async () => await discardPending);

  const answered = await deliver(created.id, secret, '{"issue":"hosted race body"}', delivery);

  expect(answered.status).toBe(202);

  lost.mockRestore();

  if (abandoned === undefined) throw new Error("the adoption was never called");

  return {
    abandonedId: abandoned,
    finishDiscard,
    discard,
    hosted: answered.sessionId,
  };
}

it("an old owner's inline automation begin writes no stored copy, and submits once", async () => {
  model(() => answer("Old owner run"));

  const publicId = minted();
  const { name, stub } = objectFor(publicId);
  const spawnKey = crypto.randomUUID();
  const adopted = await stub.adopt({ publicId, spawnKey, model: MODEL });

  if ("error" in adopted) throw new Error(adopted.error);

  const automationId = crypto.randomUUID();
  const requestId = `automation:${automationId}:webhook:delivery-old`;

  const begin = {
    kind: "automation" as const,
    spawnKey,
    requestId,
    prompt: "OLD OWNER BODY",
    config: runConfig(automationId),
  };

  expect(await stub.begin(begin)).toEqual({ ok: true, publicId });

  expect((await keysOf(name)).filter((key) => key.startsWith("pending-begin:"))).toEqual([]);

  const committed = await runInDurableObject(stub, (agent) => {
    const conversation = agent["adopted"]?.conversation;

    if (conversation === undefined) throw new Error("the object adopted no conversation");

    return agent["harness"].commit(
      (tx) => tx.submissionByRequest(conversation, requestId),
      BACKGROUND_CONTEXT,
    );
  });

  expect(committed).toBeDefined();

  expect(await stub.begin(begin)).toEqual({ ok: true, publicId });
}, 60_000);

async function crashWebhookAt(step: "after-adopt" | "after-record" | "after-begin") {
  return await runInDurableObject(owner(), (agent) => {
    const harness = agent["harness"];
    const realCommit = harness.commit.bind(harness);
    const realPublish = agent["publishRemote"];

    if (step === "after-begin") {
      agent["publishRemote"] = async () => {
        throw new Error("crash after begin");
      };

      return () => {
        agent["publishRemote"] = realPublish;
      };
    }

    harness.commit = async <T>(work: (tx: Tx) => T | Promise<T>, context: Context) => {
      if (String(work).includes("recordRunSession")) {
        if (step === "after-adopt") throw new Error("crash after adopt");

        await realCommit(work, context);

        throw new Error("crash after record");
      }

      return realCommit(work, context);
    };

    return () => {
      harness.commit = realCommit;
    };
  });
}

it("a sender that never retries is finished after a crash at any step, with one submission", async () => {
  for (const step of ["after-adopt", "after-record", "after-begin"] as const) {
    const requests = model(() => answer(`One ${step}`));

    await switchOn();

    const created = await create({
      name: `Never ${step}`,
      prompt: `Triage ${step}`,
      webhook: true,
    });

    const secret = secretOf(created.webhookPath!);
    const token = `never-${step}-body`;
    const delivery = `delivery-never-${step}`;

    const restore = await crashWebhookAt(step);

    const delivered = await deliverThatMayCrash(
      created.id,
      secret,
      `{"issue":"${token}"}`,
      delivery,
    );

    await restore();

    if (step !== "after-adopt") expect([200, 202]).toContain(delivered?.status);
    else {
      expect(delivered?.status).toBe(503);

      expect((await runsOf(created.id))[0]?.sessionId).toBeUndefined();
      expect(requests).toHaveLength(0);
    }

    if (step !== "after-adopt") {
      const before = await runsOf(created.id);
      const id = before[0]?.sessionId;

      const retried = await deliver(created.id, secret, `{"issue":"${token}"}`, delivery);

      expect(retried).toEqual({ status: 200, sessionId: id });
    }

    await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]());

    await expect
      .poll(async () => (await runsOf(created.id))[0]?.status, { timeout: 20_000 })
      .toBe("succeeded");

    const [row] = await runsOf(created.id);
    const id = row?.sessionId;

    if (id === undefined) throw new Error(`the ${step} crash left no session id`);

    expect(requests).toHaveLength(1);
    expect((await transcript(id)).split(token).length - 1).toBe(1);
    expect(
      (await keysOf(sessionObjectNameOf(id))).filter((key) => key.startsWith("pending-begin:")),
    ).toEqual([]);

    const again = await deliver(created.id, secret, `{"issue":"${token}"}`, delivery);

    expect(again).toEqual({ status: 200, sessionId: id });
    expect(requests).toHaveLength(1);

    await abortAllDurableObjects();
  }
}, 180_000);

it("runs the stored body when the automation is deleted after its adoption, as main's accepted task does", async () => {
  let now = Date.now();

  vi.spyOn(Date, "now").mockImplementation(() => now);

  const requests = model(() => answer("Deleted automation"));

  await switchOn();

  const created = await create({ name: "Deleted", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);

  const realBegin = Agent.prototype.begin;

  const broken = vi.spyOn(Agent.prototype, "begin").mockImplementation(function (
    this: Agent,
    input: BeginInput,
  ) {
    if (input.kind === "automation" && "stored" in input && input.stored === true)
      throw new Error("the first begin failed");

    return realBegin.call(this, input);
  });

  const accepted = await deliver(created.id, secret, '{"issue":"orphan body"}', "delivery-orphan");

  expect(accepted.status).toBe(202);

  broken.mockRestore();

  const [row] = await runsOf(created.id);
  const id = row?.sessionId;

  if (id === undefined) throw new Error("the crash left no session");

  const name = sessionObjectNameOf(id);
  const marker = `create-open:run:${created.id}:webhook:delivery-orphan`;

  expect(await stored("owner", marker)).toBe(id);
  expect((await keysOf(name)).filter((key) => key.startsWith("pending-begin:"))).toHaveLength(1);

  expect((await api(`/automations/${created.id}`, "DELETE")).status).toBe(200);

  now += RUN_CREATION_WINDOW_MS + RUN_CREATION_STALL_MS + 1_000;

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });

  await expect.poll(async () => requests.length, { timeout: 20_000 }).toBe(1);

  expect(await stored("owner", marker)).toBeUndefined();
  expect((await keysOf(name)).filter((key) => key.startsWith("pending-begin:"))).toEqual([]);
  expect((await transcript(id)).split("orphan body").length - 1).toBe(1);
  expect((await api(`/automations/${created.id}`)).status).toBe(404);

  await expect
    .poll(async () => (await owner().sessions()).some((row) => row.id === id), { timeout: 10_000 })
    .toBe(true);

  expect((await owner().sessions()).find((row) => row.id === id)).toMatchObject({
    title: "Deleted",
  });
}, 90_000);

it("gives up before its adopt when a webhook creation stalled past the window, and writes no copy", async () => {
  let now = Date.UTC(2032, 7, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  const requests = model(() => answer("Late retry"));

  await switchOn();

  const created = await create({ name: "Before adopt", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);
  const delivery = "delivery-before-adopt";

  let first = true;
  let release: () => void = () => {};

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  await runInDurableObject(owner(), (agent) => {
    const real = agent["finishAutomationRun"];

    agent["finishAutomationRun"] = async (plan: Parameters<typeof real>[0]) => {
      if (first) {
        first = false;
        await held;
      }

      return await real.call(agent, plan);
    };
  });

  const inFlight = deliver(created.id, secret, '{"issue":"before adopt body"}', delivery);

  await expect
    .poll(
      async () =>
        (await keysOf("owner")).find(
          (key) => key.startsWith("create-open:run:") && key.endsWith(`:webhook:${delivery}`),
        ),
      { timeout: 10_000 },
    )
    .toBeDefined();

  const marker = (await keysOf("owner")).find(
    (key) => key.startsWith("create-open:run:") && key.endsWith(`:webhook:${delivery}`),
  );

  if (marker === undefined) throw new Error("the creation wrote no marker");

  const id = await stored<string>("owner", marker);

  if (id === undefined) throw new Error("the marker names no session");

  const name = sessionObjectNameOf(asPublicId(id));

  now = Date.UTC(2032, 7, 1, 0, 3, 1);

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });

  const [released] = await runsOf(created.id);

  expect(released).toMatchObject({ status: "failed" });
  expect(released?.sessionId).toBeUndefined();
  expect(await stored("owner", marker)).toBeUndefined();

  release();

  const late = await inFlight;

  expect(late).toEqual({ status: 503, error: "This delivery has not run yet; retry it" });
  expect((await keysOf(name)).filter((key) => key.startsWith("pending-begin:"))).toEqual([]);

  const retried = await deliver(created.id, secret, '{"issue":"before adopt body"}', delivery);

  expect(retried.status).toBe(202);

  await expect.poll(async () => requests.length, { timeout: 20_000 }).toBe(1);

  expect((await transcript(retried.sessionId!)).split("before adopt body").length - 1).toBe(1);
}, 90_000);

it("stores a webhook body whose adopt is 31–119 s late, and runs it once", async () => {
  let now = Date.UTC(2032, 8, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  const requests = model(() => answer("Late adopt"));

  await switchOn();

  const created = await create({ name: "Late adopt", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);

  let first = true;
  let release: () => void = () => {};

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  await runInDurableObject(owner(), (agent) => {
    const real = agent["finishAutomationRun"];

    agent["finishAutomationRun"] = async (plan: Parameters<typeof real>[0]) => {
      if (first) {
        first = false;
        await held;
        now += 60_000;
      }

      return await real.call(agent, plan);
    };
  });

  const inFlight = deliver(
    created.id,
    secret,
    '{"issue":"late adopt body"}',
    "delivery-late-adopt",
  );

  await expect
    .poll(async () => (await keysOf("owner")).find((key) => key.startsWith("create-open:run:")), {
      timeout: 10_000,
    })
    .toBeDefined();

  release();

  const answered = await inFlight;

  expect([200, 202]).toContain(answered.status);

  await expect.poll(async () => requests.length, { timeout: 20_000 }).toBe(1);

  const id = answered.sessionId;

  if (id === undefined) throw new Error("the late adopt answered no session");

  await expect
    .poll(async () => (await runsOf(created.id))[0]?.status, { timeout: 20_000 })
    .toBe("succeeded");

  expect((await transcript(id)).split("late adopt body").length - 1).toBe(1);
  expect(
    (await keysOf(sessionObjectNameOf(asPublicId(id)))).filter((key) =>
      key.startsWith("pending-begin:"),
    ),
  ).toEqual([]);
}, 90_000);

it("hosts in owner when the hand-off lands after its deadline, and runs the body once", async () => {
  let now = Date.UTC(2032, 9, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  const requests = model(() => answer("Hosted after a late hand-off"));

  await switchOn();

  const created = await create({ name: "Late hand-off", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);

  let abandoned: string | undefined;

  const realAdopt = Agent.prototype.adopt;

  const late = vi.spyOn(Agent.prototype, "adopt").mockImplementation(function (
    this: Agent,
    input: AdoptInput,
  ) {
    abandoned = input.publicId;

    if (input.pendingBegin !== undefined) now += RUN_CREATION_WINDOW_MS + 1_000;

    return realAdopt.call(this, input);
  });

  const answered = await deliver(
    created.id,
    secret,
    '{"issue":"late hand-off body"}',
    "delivery-late-hand-off",
  );

  expect(answered.status).toBe(202);

  const id = answered.sessionId;

  if (id === undefined) throw new Error("the fall-back answered no session");

  if (abandoned === undefined) throw new Error("the adoption was never called");

  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:run:"))).toEqual([]);
  expect(
    (await keysOf(sessionObjectNameOf(asPublicId(abandoned)))).filter((key) =>
      key.startsWith("pending-begin:"),
    ),
  ).toEqual([]);

  await expect
    .poll(async () => (await runsOf(created.id))[0]?.status, { timeout: 20_000 })
    .toBe("succeeded");

  expect((await transcript(id)).split("late hand-off body").length - 1).toBe(1);
  expect(requests).toHaveLength(1);

  late.mockRestore();

  const retried = await deliver(
    created.id,
    secret,
    '{"issue":"late hand-off body"}',
    "delivery-late-hand-off",
  );

  expect(retried).toEqual({ status: 200, sessionId: id });
  expect(requests).toHaveLength(1);
}, 90_000);

it("hosts a webhook delivery in owner when its object cannot be reached, and runs the body once", async () => {
  const requests = model(() => answer("Hosted after unreachable adopt"));

  await switchOn();

  const created = await create({ name: "Fallback unreachable", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);

  let abandoned: string | undefined;

  const unreachable = vi.spyOn(Agent.prototype, "adopt").mockImplementation(function (
    this: Agent,
    input: AdoptInput,
  ) {
    abandoned = input.publicId;

    throw new Error("the session object is unreachable");
  });

  const answered = await deliver(
    created.id,
    secret,
    '{"issue":"unreachable body"}',
    "delivery-unreachable",
  );

  expect(answered.status).toBe(202);

  const id = answered.sessionId;

  if (id === undefined) throw new Error("the fall-back answered no session");

  if (abandoned === undefined) throw new Error("the adoption was never called");

  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:run:"))).toEqual([]);
  expect(
    (await keysOf(sessionObjectNameOf(asPublicId(abandoned)))).filter((key) =>
      key.startsWith("pending-begin:"),
    ),
  ).toEqual([]);

  await expect
    .poll(async () => (await runsOf(created.id))[0]?.status, { timeout: 20_000 })
    .toBe("succeeded");

  expect((await transcript(id)).split("unreachable body").length - 1).toBe(1);
  expect(requests).toHaveLength(1);

  unreachable.mockRestore();

  const retried = await deliver(
    created.id,
    secret,
    '{"issue":"unreachable body"}',
    "delivery-unreachable",
  );

  expect(retried).toEqual({ status: 200, sessionId: id });
  expect(requests).toHaveLength(1);
}, 90_000);

it("deletes the marker first and leaves a never-answered copy unbegun", async () => {
  let now = Date.UTC(2034, 5, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  const requests = model(() => answer("Hosted, discard wedged"));

  await switchOn();

  const created = await create({ name: "Wedged discard", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);
  const delivery = "delivery-wedged-discard";

  let abandoned: string | undefined;
  let finishDiscard: () => void = () => {};

  const discardPending = new Promise<void>((resolve) => {
    finishDiscard = resolve;
  });

  const realAdopt = Agent.prototype.adopt;

  const lost = vi.spyOn(Agent.prototype, "adopt").mockImplementation(async function (
    this: Agent,
    input: AdoptInput,
  ) {
    abandoned = input.publicId;
    await realAdopt.call(this, input);

    throw new Error("the adoption committed, its answer was lost");
  });

  const discard = vi
    .spyOn(Agent.prototype, "discardStoredBegin")
    .mockImplementation(async () => await discardPending);

  const answered = await deliver(created.id, secret, '{"issue":"wedged discard body"}', delivery);

  expect(answered.status).toBe(202);

  const id = answered.sessionId;

  if (id === undefined) throw new Error("the fall-back answered no session");

  if (abandoned === undefined) throw new Error("the adoption was never called");

  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:run:"))).toEqual([]);
  expect(
    (await keysOf(sessionObjectNameOf(asPublicId(abandoned)))).filter((key) =>
      key.startsWith("pending-begin:"),
    ),
  ).toHaveLength(1);

  await new Promise((resolve) => setTimeout(resolve, 200));

  expect(
    (await keysOf(sessionObjectNameOf(asPublicId(abandoned)))).filter((key) =>
      key.startsWith("pending-begin:"),
    ),
  ).toHaveLength(1);
  expect((await owner().sessions()).some((row) => row.id === abandoned)).toBe(false);
  expect(requests).toHaveLength(1);

  expect((await api(`/automations/${created.id}`, "DELETE")).status).toBe(200);

  now += RUN_CREATION_WINDOW_MS + RUN_CREATION_STALL_MS + 1_000;

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });
  expect(
    (await keysOf(sessionObjectNameOf(asPublicId(abandoned)))).filter((key) =>
      key.startsWith("pending-begin:"),
    ),
  ).toHaveLength(1);
  expect(requests).toHaveLength(1);

  finishDiscard();
  discard.mockRestore();
  lost.mockRestore();
}, 90_000);

it("answers 202 when the adopt and the discard both never answer", async () => {
  await connect();

  const requests = model(() => answer("Both RPCs unresolved"));

  await switchOn();

  const created = await create({ name: "Both unresolved", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);
  const delivery = "delivery-both-unresolved";

  const adopt = vi
    .spyOn(Agent.prototype, "adopt")
    .mockImplementation(async () => await new Promise<never>(() => {}));

  const discard = vi
    .spyOn(Agent.prototype, "discardStoredBegin")
    .mockImplementation(async () => await new Promise<never>(() => {}));

  const realSetTimeout = globalThis.setTimeout;

  const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation((handler, ms, ...args) => {
    return realSetTimeout(() => handler(...args), ms === RUN_CREATION_STALL_MS ? 0 : ms);
  });

  const answered = await deliver(created.id, secret, '{"issue":"both unresolved body"}', delivery);

  timer.mockRestore();
  adopt.mockRestore();
  discard.mockRestore();

  expect(answered.status).toBe(202);
  expect(answered.sessionId).toBeDefined();
  expect(
    await stored("owner", `create-open:run:${created.id}:webhook:${delivery}`),
  ).toBeUndefined();

  await expect.poll(async () => requests.length, { timeout: 20_000 }).toBe(1);
}, 90_000);

it("does not acknowledge a recorded id between 120 s and 150 s when it has no body", async () => {
  let now = Date.UTC(2033, 0, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  const requests = model(() => answer("Never runs"));

  await switchOn();

  const created = await create({ name: "Empty recorded id", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);
  const delivery = "delivery-empty-recorded";
  const key = `webhook:${delivery}`;
  const id = minted();

  await runInDurableObject(owner(), (owner) =>
    owner["harness"].commit(async (tx) => {
      const state = (await tx.doc(AutomationDoc, created.id, null)).state;

      if (!state) throw new Error("the automation has no state");

      state.runs.unshift({ key, trigger: "webhook", at: now, status: "running", publicId: id });
      state.requests[key] = { at: now, publicId: id };
    }, BACKGROUND_CONTEXT),
  );

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(`create-open:run:${created.id}:${key}`, id),
  );
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(sessionOriginKey(id), {
      kind: "automation",
      automationId: created.id,
      at: now,
    } satisfies SessionOriginRecord),
  );

  now += RUN_CREATION_WINDOW_MS + 5_000;

  const retried = await deliver(created.id, secret, '{"issue":"empty recorded body"}', delivery);

  expect(retried).toEqual({
    status: 503,
    error: "This delivery has not run yet; retry it",
  });
  expect(retried.sessionId).toBeUndefined();

  now += RUN_CREATION_STALL_MS + 1_000;

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });

  const [row] = await runsOf(created.id);

  expect(row).toMatchObject({ status: "failed" });
  expect(row?.sessionId).toBeUndefined();
  expect(await stored("owner", `create-open:run:${created.id}:${key}`)).toBeUndefined();
  expect(requests).toHaveLength(0);
}, 90_000);

it("hosts the delivery when an adoption commits but its answer is lost, and never begins the copy", async () => {
  await connect();

  const requests = model(() => answer("Hosted after a lost adopt answer"));

  await switchOn();

  const created = await create({ name: "Fallback lost answer", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);

  let abandoned: string | undefined;

  const realAdopt = Agent.prototype.adopt;

  const lost = vi.spyOn(Agent.prototype, "adopt").mockImplementation(async function (
    this: Agent,
    input: AdoptInput,
  ) {
    abandoned = input.publicId;
    await realAdopt.call(this, input);

    throw new Error("the adoption committed, its answer was lost");
  });

  const answered = await deliver(
    created.id,
    secret,
    '{"issue":"lost answer body"}',
    "delivery-lost-answer",
  );

  expect(answered.status).toBe(202);

  const id = answered.sessionId;

  if (id === undefined) throw new Error("the fall-back answered no session");

  if (abandoned === undefined) throw new Error("the adoption was never called");

  const abandonedId = abandoned;

  expect(await keysOf("owner")).toEqual(
    expect.not.arrayContaining([expect.stringMatching(/^create-open:run:/)]),
  );

  await expect
    .poll(
      async () =>
        (await keysOf(sessionObjectNameOf(asPublicId(abandonedId)))).filter((key) =>
          key.startsWith("pending-begin:"),
        ),
      { timeout: 10_000 },
    )
    .toEqual([]);

  await expect
    .poll(async () => (await runsOf(created.id))[0]?.status, { timeout: 20_000 })
    .toBe("succeeded");

  expect((await transcript(id)).split("lost answer body").length - 1).toBe(1);
  expect(requests).toHaveLength(1);

  lost.mockRestore();

  const retried = await deliver(
    created.id,
    secret,
    '{"issue":"lost answer body"}',
    "delivery-lost-answer",
  );

  expect(retried).toEqual({ status: 200, sessionId: id });
  expect(requests).toHaveLength(1);
}, 90_000);

it("answers the recorded object when its copy has begun, and never runs that copy twice", async () => {
  await connect();

  const requests = model(() => answer("Recorded before the fall-back"));

  await switchOn();

  const created = await create({ name: "Fallback lost race", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);
  const delivery = "delivery-record-wins";
  const key = `webhook:${delivery}`;

  let abandoned: string | undefined;

  const realAdopt = Agent.prototype.adopt;

  const recorded = vi.spyOn(Agent.prototype, "adopt").mockImplementation(async function (
    this: Agent,
    input: AdoptInput,
  ) {
    abandoned = input.publicId;
    await realAdopt.call(this, input);
    await runInDurableObject(owner(), (owner) =>
      owner["harness"].commit(
        (tx) => recordRunSession(tx, created.id, key, input.publicId),
        BACKGROUND_CONTEXT,
      ),
    );

    throw new Error("the record landed, the answer was lost");
  });

  const answered = await deliver(created.id, secret, '{"issue":"record wins body"}', delivery);

  expect(answered.status).toBe(202);

  const id = answered.sessionId;

  if (id === undefined) throw new Error("the creation answered no session");

  if (abandoned === undefined) throw new Error("the adoption was never called");

  expect(id).toBe(abandoned);
  expect((await runsOf(created.id))[0]).toMatchObject({ sessionId: id });

  const marker = `create-open:run:${created.id}:${key}`;

  expect(await stored("owner", marker)).toBeUndefined();

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });

  await expect.poll(async () => requests.length, { timeout: 20_000 }).toBe(1);
  expect((await transcript(id)).split("record wins body").length - 1).toBe(1);
  expect(await stored("owner", marker)).toBeUndefined();

  recorded.mockRestore();
}, 90_000);

it("answers the hosted duplicate when a stored creation loses its record race", async () => {
  const now = Date.UTC(2035, 0, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  const requests = model(() => answer("Hosted race winner"));

  await switchOn();

  const created = await create({ name: "Hosted race", prompt: "Triage", webhook: true });
  const key = "webhook:delivery-hosted-race";
  const id = minted();

  const hosted = await runInDurableObject(owner(), async (agent) => {
    const conversation = await agent["harness"].commit(async (tx) => {
      const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
      const state = (await tx.doc(AutomationDoc, created.id, null)).state;

      if (!state) throw new Error("the automation has no state");

      state.runs.unshift({
        key,
        trigger: "webhook",
        at: now,
        status: "running",
        conversationId: conversation.id,
      });
      state.requests[key] = { at: now, conversationId: conversation.id };

      return conversation;
    }, BACKGROUND_CONTEXT);

    return conversation.id;
  });

  const requestId = `automation:${created.id}:${key}`;

  await objectFor(id).stub.adopt({
    publicId: id,
    spawnKey: `automation-run:${created.id}:${key}`,
    model: MODEL,
    thinkingLevel: "medium",
    kind: "automation",
    pendingBegin: {
      requestId,
      prompt: '{"issue":"hosted race body"}',
      at: now,
      deadlineAt: now + RUN_CREATION_WINDOW_MS,
      config: runConfig(created.id),
    },
  });

  const adopt = vi.spyOn(Agent.prototype, "adopt").mockResolvedValue({
    publicId: id,
    conversationId: String(hosted),
    pending: true,
  });

  const answered = await runInDurableObject(owner(), async (agent) => {
    const state = (await agent["harness"].snapshot(AutomationDoc, created.id, BACKGROUND_CONTEXT))
      ?.state;

    if (!state) throw new Error("the automation has no state");

    return await agent["finishAutomationRun"]({
      publicId: id,
      automationId: created.id,
      runKey: key,
      trigger: "webhook",
      at: now,
      rowAt: now,
      startedAt: now,
      automation: state.automation,
      payload: '{"issue":"hosted race body"}',
    });
  });

  adopt.mockRestore();

  expect(answered).toEqual({ conversationId: hosted });
  expect(requests).toHaveLength(0);
  await expect
    .poll(
      async () =>
        (await keysOf(sessionObjectNameOf(id))).filter((key) => key.startsWith("pending-begin:")),
      { timeout: 10_000 },
    )
    .toEqual([]);
}, 90_000);

it("repair's row read stalls while a fall-back hosted commit lands", async () => {
  let now = Date.UTC(2035, 3, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  const requests = model(() => answer("Hosted repair race"));

  await switchOn();

  const created = await create({ name: "Repair race", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);
  const key = "webhook:delivery-repair-row-race";
  const markerKey = `create-open:run:${created.id}:${key}`;
  const setup = await hostedCopyWithKeptObject(created, secret, "delivery-repair-row-race");

  if (setup.hosted === undefined) throw new Error("the fall-back answered no hosted session");

  // SAFETY: the hosted id is the decimal conversation id the fall-back answered.
  const hosted = Number(setup.hosted) as ConversationId;

  await expect.poll(async () => requests.length, { timeout: 20_000 }).toBe(1);

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = (await tx.doc(AutomationDoc, created.id, null)).state;
      const row = state?.runs.find((entry) => entry.key === key);

      if (!state || !row) throw new Error("the run row is gone");

      delete row.conversationId;
      delete row.taskId;
      row.status = "running";
    }, BACKGROUND_CONTEXT),
  );

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(markerKey, { publicId: setup.abandonedId, takeover: true }),
  );

  now += RUN_CREATION_WINDOW_MS + RUN_CREATION_STALL_MS + 1_000;

  let releaseRead: () => void = () => {};
  let readReached: () => void = () => {};

  const readGate = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });

  const readDone = new Promise<void>((resolve) => {
    readReached = resolve;
  });

  const realRead = await runInDurableObject(owner(), (agent) => {
    const real = agent["automationStateForRepair"];

    agent["automationStateForRepair"] = async (id) => {
      const state = await real.call(agent, id);

      readReached();
      await readGate;

      return state;
    };

    return real;
  });

  const pending = runInDurableObject(owner(), (agent) =>
    agent["abandonAutomationRun"](
      { automationId: created.id, runKey: key },
      { publicId: asPublicId(setup.abandonedId), takeover: true },
      "hosted race",
    ),
  );

  await readDone;

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const state = (await tx.doc(AutomationDoc, created.id, null)).state;
      const row = state?.runs.find((entry) => entry.key === key);

      if (!state || !row) throw new Error("the run row is gone");

      row.conversationId = hosted;
      row.taskId = undefined;
      row.status = "running";
    }, BACKGROUND_CONTEXT);

    await agent["ctx"].storage.delete(markerKey);
  });

  releaseRead();

  expect(await pending).toBe("open");

  await runInDurableObject(owner(), (agent) => {
    agent["automationStateForRepair"] = realRead;
  });

  expect(requests).toHaveLength(1);
  expect(
    (await keysOf(sessionObjectNameOf(asPublicId(setup.abandonedId)))).filter((key) =>
      key.startsWith("pending-begin:"),
    ),
  ).toHaveLength(1);

  setup.finishDiscard();
  setup.discard.mockRestore();
}, 90_000);

it("releaseRun's row read stalls while a fall-back hosted commit lands", async () => {
  let now = Date.UTC(2035, 3, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  const requests = model(() => answer("Hosted release race"));

  await switchOn();

  const created = await create({ name: "Release race", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);
  const key = "webhook:delivery-release-row-race";
  const markerKey = `create-open:run:${created.id}:${key}`;
  const setup = await hostedCopyWithKeptObject(created, secret, "delivery-release-row-race");

  if (setup.hosted === undefined) throw new Error("the fall-back answered no hosted session");

  // SAFETY: the hosted id is the decimal conversation id the fall-back answered.
  const hosted = Number(setup.hosted) as ConversationId;

  await expect.poll(async () => requests.length, { timeout: 20_000 }).toBe(1);

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = (await tx.doc(AutomationDoc, created.id, null)).state;
      const row = state?.runs.find((entry) => entry.key === key);

      if (!state || !row) throw new Error("the run row is gone");

      delete row.conversationId;
      delete row.taskId;
      row.status = "running";
    }, BACKGROUND_CONTEXT),
  );

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(markerKey, { publicId: setup.abandonedId, takeover: true }),
  );

  now += RUN_CREATION_WINDOW_MS + RUN_CREATION_STALL_MS + 1_000;

  let releaseRead: () => void = () => {};
  let readReached: () => void = () => {};

  const readGate = new Promise<void>((resolve) => {
    releaseRead = resolve;
  });

  const readDone = new Promise<void>((resolve) => {
    readReached = resolve;
  });

  const realRead = await runInDurableObject(owner(), (agent) => {
    const real = agent["automationStateForRepair"];

    agent["automationStateForRepair"] = async (id) => {
      const state = await real.call(agent, id);

      readReached();
      await readGate;

      return state;
    };

    return real;
  });

  const pending = runInDurableObject(owner(), (agent) => agent["releaseRun"](created.id, key));

  await readDone;

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const state = (await tx.doc(AutomationDoc, created.id, null)).state;
      const row = state?.runs.find((entry) => entry.key === key);

      if (!state || !row) throw new Error("the run row is gone");

      row.conversationId = hosted;
      row.taskId = undefined;
      row.status = "running";
    }, BACKGROUND_CONTEXT);

    await agent["ctx"].storage.delete(markerKey);
  });

  releaseRead();

  expect(await pending).toBe("open");

  await runInDurableObject(owner(), (agent) => {
    agent["automationStateForRepair"] = realRead;
  });

  expect(requests).toHaveLength(1);
  expect(
    (await keysOf(sessionObjectNameOf(asPublicId(setup.abandonedId)))).filter((key) =>
      key.startsWith("pending-begin:"),
    ),
  ).toHaveLength(1);

  setup.finishDiscard();
  setup.discard.mockRestore();
}, 90_000);

it("never begins a hosted copy when the marker vanished between list and abandon", async () => {
  let now = Date.UTC(2035, 1, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  const requests = model(() => answer("Stale marker body"));

  await switchOn();

  const created = await create({ name: "Stale marker", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);
  const delivery = "delivery-stale-marker";
  const key = `webhook:${delivery}`;
  const markerKey = `create-open:run:${created.id}:${key}`;

  let abandoned: string | undefined;
  let finishDiscard: () => void = () => {};

  const discardPending = new Promise<void>((resolve) => {
    finishDiscard = resolve;
  });

  const realAdopt = Agent.prototype.adopt;

  const lost = vi.spyOn(Agent.prototype, "adopt").mockImplementation(async function (
    this: Agent,
    input: AdoptInput,
  ) {
    abandoned = input.publicId;
    await realAdopt.call(this, input);

    throw new Error("the adoption committed, its answer was lost");
  });

  const discard = vi
    .spyOn(Agent.prototype, "discardStoredBegin")
    .mockImplementation(async () => await discardPending);

  const answered = await deliver(created.id, secret, '{"issue":"stale marker body"}', delivery);

  expect(answered.status).toBe(202);

  lost.mockRestore();

  if (abandoned === undefined) throw new Error("the adoption was never called");

  const abandonedId = abandoned;

  expect(await stored("owner", markerKey)).toBeUndefined();
  expect((await api(`/automations/${created.id}`, "DELETE")).status).toBe(200);

  now += RUN_CREATION_WINDOW_MS + RUN_CREATION_STALL_MS + 1_000;

  const outcome = await runInDurableObject(owner(), (agent) =>
    agent["abandonAutomationRun"](
      { automationId: created.id, runKey: key },
      { publicId: asPublicId(abandonedId) },
      "stale marker",
    ),
  );

  expect(outcome).toBe("settled");
  await expect.poll(async () => requests.length, { timeout: 20_000 }).toBe(1);
  expect(await stored("owner", markerKey)).toBeUndefined();
  expect(
    (await keysOf(sessionObjectNameOf(asPublicId(abandoned)))).filter((key) =>
      key.startsWith("pending-begin:"),
    ),
  ).toHaveLength(1);

  finishDiscard();
  discard.mockRestore();
}, 90_000);

it("leaves the marker open when the abandon's re-read fails", async () => {
  await connect();

  const requests = model(() => answer("Faulted re-read"));

  await switchOn();

  const created = await create({ name: "Faulted re-read", prompt: "Triage", webhook: true });
  const key = "webhook:delivery-faulted-reread";
  const id = minted();

  await plantBareCopy(created, key, id, "Faulted re-read body");

  const real = await runInDurableObject(owner(), (agent) => {
    const real = agent["runMarker"];

    agent["runMarker"] = async () => {
      throw new Error("marker storage fault");
    };

    return real;
  });

  const outcome = await runInDurableObject(owner(), (agent) =>
    agent["abandonAutomationRun"](
      { automationId: created.id, runKey: key },
      { publicId: id, takeover: true },
      "faulted reread",
    ),
  );

  expect(outcome).toBe("open");
  expect(await stored("owner", `create-open:run:${created.id}:${key}`)).toEqual({
    publicId: id,
    takeover: true,
  });
  expect(requests).toHaveLength(0);

  await runInDurableObject(owner(), (agent) => {
    agent["runMarker"] = real;
  });
}, 90_000);

it("keeps a hosted fall-back run going after its automation is deleted", async () => {
  await connect();

  const requests = model(() => answer("Hosted, then deleted"));

  await switchOn();

  const created = await create({ name: "Fallback deleted", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);

  const unreachable = vi.spyOn(Agent.prototype, "adopt").mockImplementation(() => {
    throw new Error("the session object is unreachable");
  });

  const answered = await deliver(
    created.id,
    secret,
    '{"issue":"deleted after fallback body"}',
    "delivery-deleted-fallback",
  );

  expect(answered.status).toBe(202);

  const id = answered.sessionId;

  if (id === undefined) throw new Error("the fall-back answered no session");

  expect((await api(`/automations/${created.id}`, "DELETE")).status).toBe(200);

  await expect.poll(async () => requests.length, { timeout: 20_000 }).toBe(1);
  expect((await transcript(id)).split("deleted after fallback body").length - 1).toBe(1);
  expect((await api(`/automations/${created.id}`)).status).toBe(404);

  unreachable.mockRestore();
}, 90_000);

it("releases a deleted automation's marker when its object has no stored copy", async () => {
  let now = Date.UTC(2032, 10, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  model(() => answer("Never stored"));

  await switchOn();

  const created = await create({ name: "No copy", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);

  let first = true;
  let release: () => void = () => {};

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  await runInDurableObject(owner(), (agent) => {
    const real = agent["finishAutomationRun"];

    agent["finishAutomationRun"] = async (plan: Parameters<typeof real>[0]) => {
      if (first) {
        first = false;
        await held;
      }

      return await real.call(agent, plan);
    };
  });

  const inFlight = deliver(created.id, secret, '{"issue":"never stored body"}', "delivery-no-copy");

  await expect
    .poll(
      async () =>
        (await keysOf("owner")).find(
          (key) => key.startsWith("create-open:run:") && key.endsWith(":delivery-no-copy"),
        ),
      { timeout: 10_000 },
    )
    .toBeDefined();

  const marker = (await keysOf("owner")).find(
    (key) => key.startsWith("create-open:run:") && key.endsWith(":delivery-no-copy"),
  );

  if (marker === undefined) throw new Error("the creation wrote no marker");

  const id = await stored<string>("owner", marker);

  if (id === undefined) throw new Error("the marker names no session");

  expect((await api(`/automations/${created.id}`, "DELETE")).status).toBe(200);

  now += RUN_CREATION_WINDOW_MS + RUN_CREATION_STALL_MS + 1_000;
  release();

  expect(await inFlight).toEqual({
    status: 503,
    error: "This delivery has not run yet; retry it",
  });
  expect(
    (await keysOf(sessionObjectNameOf(asPublicId(id)))).filter((key) =>
      key.startsWith("pending-begin:"),
    ),
  ).toEqual([]);

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });

  expect(await stored("owner", marker)).toBeUndefined();
}, 90_000);

it("keeps a deleted automation's in-window copy, then runs it once after the bound", async () => {
  let now = Date.UTC(2032, 10, 2, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  const requests = model(() => answer("Ran after the deletion"));

  await switchOn();

  const created = await create({ name: "Deleted in window", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);
  const delivery = "delivery-deleted-in-window";

  let first = true;
  let release: () => void = () => {};

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  await runInDurableObject(owner(), (agent) => {
    const real = agent["finishAutomationRun"];

    agent["finishAutomationRun"] = async (plan: Parameters<typeof real>[0]) => {
      if (first) {
        first = false;
        await held;
      }

      return await real.call(agent, plan);
    };
  });

  const inFlight = deliver(created.id, secret, '{"issue":"deleted in window body"}', delivery);

  await expect
    .poll(
      async () =>
        (await keysOf("owner")).find(
          (key) => key.startsWith("create-open:run:") && key.endsWith(`:${delivery}`),
        ),
      { timeout: 10_000 },
    )
    .toBeDefined();

  const marker = (await keysOf("owner")).find(
    (key) => key.startsWith("create-open:run:") && key.endsWith(`:${delivery}`),
  );

  if (marker === undefined) throw new Error("the creation wrote no marker");

  const id = await stored<string>("owner", marker);

  if (id === undefined) throw new Error("the marker names no session");

  const name = sessionObjectNameOf(asPublicId(id));

  expect((await api(`/automations/${created.id}`, "DELETE")).status).toBe(200);

  release();

  expect(await inFlight).toEqual({
    status: 503,
    error: "The automation no longer records this run",
  });
  expect((await keysOf(name)).filter((key) => key.startsWith("pending-begin:"))).toHaveLength(1);
  expect(await stored("owner", marker)).toBe(id);

  now += 60_000;

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 1,
    more: false,
  });

  expect(await stored("owner", marker)).toBe(id);
  expect((await keysOf(name)).filter((key) => key.startsWith("pending-begin:"))).toHaveLength(1);
  expect(requests).toHaveLength(0);

  now += RUN_CREATION_WINDOW_MS + RUN_CREATION_STALL_MS;

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });

  await expect.poll(async () => requests.length, { timeout: 20_000 }).toBe(1);
  await expect
    .poll(async () => (await owner().sessions()).some((row) => row.id === id), { timeout: 10_000 })
    .toBe(true);

  expect((await transcript(id)).split("deleted in window body").length - 1).toBe(1);
  expect(await stored("owner", marker)).toBeUndefined();
  expect((await keysOf(name)).filter((key) => key.startsWith("pending-begin:"))).toEqual([]);
}, 90_000);

it("leaves a marker when its automation's document cannot be read", async () => {
  await connect();

  const requests = model(() => answer("Never read"));

  await switchOn();

  const created = await create({ name: "Read fault", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);
  const delivery = "delivery-read-fault";

  let first = true;
  let release: () => void = () => {};

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  await runInDurableObject(owner(), (agent) => {
    const real = agent["finishAutomationRun"];

    agent["finishAutomationRun"] = async (plan: Parameters<typeof real>[0]) => {
      if (first) {
        first = false;
        await held;
      }

      return await real.call(agent, plan);
    };
  });

  const inFlight = deliver(created.id, secret, '{"issue":"read fault body"}', delivery);

  await expect
    .poll(
      async () =>
        (await keysOf("owner")).find(
          (key) => key.startsWith("create-open:run:") && key.endsWith(`:${delivery}`),
        ),
      { timeout: 10_000 },
    )
    .toBeDefined();

  const marker = (await keysOf("owner")).find(
    (key) => key.startsWith("create-open:run:") && key.endsWith(`:${delivery}`),
  );

  if (marker === undefined) throw new Error("the creation wrote no marker");

  await runInDurableObject(owner(), (agent) => {
    type SnapshotArgs =
      | [SessionDocToken<JsonObject>, Context]
      | [SessionDocFamilyToken<JsonObject, null>, string, Context];

    // SAFETY: both argument lists are session-document overloads of the snapshot this wraps.
    const real = agent["harness"].snapshot as (
      ...args: SnapshotArgs
    ) => Promise<Readonly<JsonObject> | undefined>;

    const faulted = async (...args: SnapshotArgs) => {
      if (args[0].definition.kind === "app.automation")
        throw new Error("storage fault reading the automation");

      return await real(...args);
    };

    // SAFETY: SnapshotArgs is exactly the pair of session-document overloads it replaces.
    agent["harness"].snapshot = faulted as (typeof agent)["harness"]["snapshot"];
  });

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 1,
    more: false,
  });

  expect(await stored("owner", marker)).toBeDefined();
  expect(requests).toHaveLength(0);

  release();

  expect((await inFlight).status).toBe(202);
  await expect.poll(async () => await stored("owner", marker), { timeout: 10_000 }).toBeUndefined();
}, 90_000);

it("waits out a bare take-over's bound, then begins its stored copy once", async () => {
  let now = Date.UTC(2034, 3, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  const requests = model(() => answer("Aged bare takeover"));

  await switchOn();

  const created = await create({ name: "Aged takeover", prompt: "Triage", webhook: true });
  const key = "webhook:delivery-aged-takeover";
  const id = minted();

  await plantBareCopy(created, key, id, "Aged bare takeover body");

  now += 60_000;

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 1,
    more: false,
  });
  expect(await stored("owner", `create-open:run:${created.id}:${key}`)).toBeDefined();
  expect(requests).toHaveLength(0);

  now += 100_000;

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });

  await expect.poll(async () => requests.length, { timeout: 20_000 }).toBe(1);
  expect(await stored("owner", `create-open:run:${created.id}:${key}`)).toBeUndefined();
  await expect
    .poll(async () => (await runsOf(created.id))[0]?.status, { timeout: 20_000 })
    .toBe("succeeded");
  expect((await transcript(String(id))).split("Aged bare takeover body").length - 1).toBe(1);
}, 90_000);

it("rule pin: a hand-set bare aged take-over never begins beside a hosted task", async () => {
  let now = Date.UTC(2035, 2, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  const requests = model(() => answer("Hosted already"));

  await switchOn();

  const created = await create({ name: "Hosted before release", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);
  const delivery = "delivery-hosted-before-release";
  const key = `webhook:${delivery}`;
  const markerKey = `create-open:run:${created.id}:${key}`;

  let abandoned: string | undefined;
  let finishDiscard: () => void = () => {};

  const discardPending = new Promise<void>((resolve) => {
    finishDiscard = resolve;
  });

  const realAdopt = Agent.prototype.adopt;

  const lost = vi.spyOn(Agent.prototype, "adopt").mockImplementation(async function (
    this: Agent,
    input: AdoptInput,
  ) {
    abandoned = input.publicId;
    await realAdopt.call(this, input);

    throw new Error("the adoption committed, its answer was lost");
  });

  const discard = vi
    .spyOn(Agent.prototype, "discardStoredBegin")
    .mockImplementation(async () => await discardPending);

  const answered = await deliver(created.id, secret, '{"issue":"hosted before release"}', delivery);

  expect(answered.status).toBe(202);

  lost.mockRestore();

  if (abandoned === undefined) throw new Error("the adoption was never called");

  const abandonedId = abandoned;

  await expect.poll(async () => requests.length, { timeout: 20_000 }).toBe(1);

  expect(
    await runInDurableObject(owner(), (agent) =>
      agent["harness"].commit(async (tx) => {
        const state = (await tx.doc(AutomationDoc, created.id, null)).state;
        const row = state?.runs.find((entry) => entry.key === key);

        if (!state || !row) throw new Error("the run row is gone");

        delete row.conversationId;
        delete row.taskId;
        row.status = "running";
      }, BACKGROUND_CONTEXT),
    ),
  ).toBeUndefined();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(markerKey, { publicId: abandonedId, takeover: true }),
  );

  now += RUN_CREATION_WINDOW_MS + RUN_CREATION_STALL_MS + 1_000;

  const outcome = await runInDurableObject(owner(), (agent) =>
    agent["abandonAutomationRun"](
      { automationId: created.id, runKey: key },
      { publicId: asPublicId(abandonedId), takeover: true },
      "hosted already",
    ),
  );

  expect(outcome).toBe("open");
  expect(requests).toHaveLength(1);
  expect(await stored("owner", markerKey)).toEqual({
    publicId: abandonedId,
    takeover: true,
  });
  expect(
    (await keysOf(sessionObjectNameOf(asPublicId(abandonedId)))).filter((key) =>
      key.startsWith("pending-begin:"),
    ),
  ).toHaveLength(1);

  finishDiscard();
  discard.mockRestore();
}, 90_000);

it("a gone row with take-over and no ownedBy leaves its copy unbegun", async () => {
  let now = Date.UTC(2034, 3, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  const requests = model(() => answer("Never begun takeover"));

  await switchOn();

  const created = await create({ name: "No owner takeover", prompt: "Triage", webhook: true });
  const key = "webhook:delivery-no-owner";
  const id = minted();

  await plantBareCopy(created, key, id, "No-owner body");

  expect((await api(`/automations/${created.id}`, "DELETE")).status).toBe(200);

  now += RUN_CREATION_WINDOW_MS + RUN_CREATION_STALL_MS + 1_000;

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });

  expect(await stored("owner", `create-open:run:${created.id}:${key}`)).toBeUndefined();
  expect(requests).toHaveLength(0);
  expect(
    (await keysOf(sessionObjectNameOf(id))).filter((key) => key.startsWith("pending-begin:")),
  ).toHaveLength(1);
}, 90_000);

it("a gone row with an absent ownedBy begins its stored copy once", async () => {
  let now = Date.UTC(2034, 3, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  const requests = model(() => answer("Gone row copy"));

  await switchOn();

  const created = await create({ name: "Gone row copy", prompt: "Triage", webhook: true });
  const key = "webhook:delivery-gone-copy";
  const id = minted();

  await plantBareCopy(created, key, id, "Gone-row body");

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(`create-open:run:${created.id}:${key}`, {
      publicId: id,
      takeover: true,
      ownedBy: 424242,
    }),
  );

  expect((await api(`/automations/${created.id}`, "DELETE")).status).toBe(200);

  now += RUN_CREATION_WINDOW_MS + RUN_CREATION_STALL_MS + 1_000;

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });

  await expect.poll(async () => requests.length, { timeout: 20_000 }).toBe(1);
  expect(await stored("owner", `create-open:run:${created.id}:${key}`)).toBeUndefined();
  expect((await transcript(String(id))).split("Gone-row body").length - 1).toBe(1);
}, 90_000);

it("reads a legacy string marker as a bare run and begins its copy at the bound", async () => {
  let now = Date.UTC(2034, 4, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  const requests = model(() => answer("Answered legacy body"));

  await switchOn();

  const created = await create({ name: "Legacy marker", prompt: "Triage", webhook: true });
  const key = "webhook:delivery-legacy-marker";
  const id = minted();

  await plantBareCopy(created, key, id, "Legacy marker body");

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(`create-open:run:${created.id}:${key}`, id),
  );

  now += RUN_CREATION_WINDOW_MS + RUN_CREATION_STALL_MS + 1_000;

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });

  await expect.poll(async () => requests.length, { timeout: 20_000 }).toBe(1);
  expect((await transcript(String(id))).split("Legacy marker body").length - 1).toBe(1);
}, 90_000);

it("logs an unreadable marker once and leaves it unbegun", async () => {
  await connect();

  const requests = model(() => answer("Unreadable marker"));

  await switchOn();

  const created = await create({ name: "Unreadable marker", prompt: "Triage", webhook: true });
  const key = "webhook:delivery-unreadable";
  const id = minted();

  await plantBareCopy(created, key, id, "Unreadable body");

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(`create-open:run:${created.id}:${key}`, { nonsense: true }),
  );

  const warn = vi.spyOn(console, "warn");

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });
  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });

  expect(await stored("owner", `create-open:run:${created.id}:${key}`)).toEqual({
    nonsense: true,
  });
  expect(
    warn.mock.calls.filter((call) => String(call[0]).includes("automation_run_marker_unreadable")),
  ).toHaveLength(1);
  expect(requests).toHaveLength(0);
  expect(
    (await keysOf(sessionObjectNameOf(id))).filter((key) => key.startsWith("pending-begin:")),
  ).toHaveLength(1);
}, 90_000);

it("a recorded row ignores the take-over and begins its stored copy once", async () => {
  const requests = model(() => answer("Recorded after takeover"));

  await switchOn();

  const created = await create({ name: "Recorded takeover", prompt: "Triage", webhook: true });
  const key = "webhook:delivery-recorded-takeover";
  const id = minted();

  await plantBareCopy(created, key, id, "Recorded takeover body");

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = (await tx.doc(AutomationDoc, created.id, null)).state;
      const row = state?.runs.find((entry) => entry.key === key);

      if (!state || !row) throw new Error("the run row is gone");

      row.publicId = id;
      state.requests[key] = { at: row.at, publicId: id };
    }, BACKGROUND_CONTEXT),
  );

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });

  await expect.poll(async () => requests.length, { timeout: 20_000 }).toBe(1);
  expect(await stored("owner", `create-open:run:${created.id}:${key}`)).toBeUndefined();
  expect((await transcript(String(id))).split("Recorded takeover body").length - 1).toBe(1);
}, 90_000);

it("a hosted conversation survives the row and the automation, and its marker never begins", async () => {
  let abandoned: string | undefined;

  const requests = model(() => answer("Hosted survives"));

  await switchOn();

  const created = await create({ name: "Hosted survives", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);
  const delivery = "delivery-hosted-survives";
  const key = `webhook:${delivery}`;
  const markerKey = `create-open:run:${created.id}:${key}`;

  const unreachable = vi.spyOn(Agent.prototype, "adopt").mockImplementation(async (input) => {
    abandoned = input.publicId;

    throw new Error("the session object is unreachable");
  });

  const answered = await deliver(created.id, secret, '{"issue":"hosted survives body"}', delivery);

  unreachable.mockRestore();

  expect(answered.status).toBe(202);

  const hosted = answered.sessionId;

  if (hosted === undefined) throw new Error("the fall-back answered no hosted session");

  if (abandoned === undefined) throw new Error("the adoption was never called");

  // SAFETY: the hosted id is the decimal conversation id the fall-back answered.
  const hostedConversation = Number(hosted) as ConversationId;

  const conversation = await runInDurableObject(owner(), (agent) =>
    agent["harness"].conversation(hostedConversation, BACKGROUND_CONTEXT),
  );

  expect(conversation).toBeDefined();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(markerKey, { publicId: abandoned, takeover: true }),
  );

  const wedgedDiscard = vi
    .spyOn(Agent.prototype, "discardStoredBegin")
    .mockImplementation(async () => await new Promise<never>(() => {}));

  expect(await runInDurableObject(owner(), (agent) => agent["releaseRun"](created.id, key))).toBe(
    "kept",
  );
  expect(await stored("owner", markerKey)).toBeUndefined();

  wedgedDiscard.mockRestore();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(markerKey, { publicId: abandoned, takeover: true }),
  );

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });
  expect(await stored("owner", markerKey)).toBeUndefined();
  expect(requests).toHaveLength(1);

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(markerKey, {
      publicId: abandoned,
      takeover: true,
      ownedBy: Number(hosted),
    }),
  );

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });
  expect(await stored("owner", markerKey)).toBeUndefined();
  expect(requests).toHaveLength(1);

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = (await tx.doc(AutomationDoc, created.id, null)).state;

      if (!state) throw new Error("the automation has no state");

      state.runs.splice(
        state.runs.findIndex((entry) => entry.key === key),
        1,
      );
    }, BACKGROUND_CONTEXT),
  );

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(markerKey, {
      publicId: abandoned,
      takeover: true,
      ownedBy: Number(hosted),
    }),
  );

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });
  expect(await stored("owner", markerKey)).toBeUndefined();
  expect(requests).toHaveLength(1);

  expect((await api(`/automations/${created.id}`, "DELETE")).status).toBe(200);
  expect(
    await runInDurableObject(owner(), (agent) =>
      agent["harness"].conversation(hostedConversation, BACKGROUND_CONTEXT),
    ),
  ).toBeDefined();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(markerKey, {
      publicId: abandoned,
      takeover: true,
      ownedBy: Number(hosted),
    }),
  );

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });
  expect(await stored("owner", markerKey)).toBeUndefined();
  expect(requests).toHaveLength(1);
}, 90_000);

it("leaves a marker with no origin record without counting it or re-arming the alarm", async () => {
  await switchOn();

  const created = await create({ name: "No origin", prompt: "Triage", webhook: true });
  const id = minted();
  const marker = `create-open:run:${created.id}:webhook:delivery-no-origin`;

  await runInDurableObject(owner(), (_, state) => state.storage.put(marker, id));

  const before = await runInDurableObject(owner(), (_, state) => state.storage.getAlarm());

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });

  expect(await stored("owner", marker)).toBe(id);
  expect(await runInDurableObject(owner(), (_, state) => state.storage.getAlarm())).toBe(before);
  expect(
    (await keysOf(sessionObjectNameOf(id))).filter((key) => key.startsWith("pending-begin:")),
  ).toEqual([]);
  expect((await owner().sessions()).some((row) => row.id === id)).toBe(false);
}, 90_000);

it("does not release a stalled creation's id while its begin can still land", async () => {
  let now = Date.UTC(2032, 6, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();

  const requests = model(() => answer("Landed once"));

  await switchOn();

  const created = await create({ name: "No release", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);
  const delivery = "delivery-late-race";
  const marker = `create-open:run:${created.id}:webhook:${delivery}`;

  let release: () => void = () => {};
  let parkedCalls = 0;

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  const realBegin = Agent.prototype.begin;

  const parked = vi.spyOn(Agent.prototype, "begin").mockImplementation(async function (
    this: Agent,
    input: BeginInput,
  ) {
    if (input.kind === "automation" && "stored" in input && input.stored === true) {
      parkedCalls += 1;
      await held;
    }

    return realBegin.call(this, input);
  });

  const inFlight = deliver(created.id, secret, '{"issue":"late race body"}', delivery);

  await expect
    .poll(async () => (await runsOf(created.id))[0]?.sessionId, { timeout: 10_000 })
    .toBeDefined();

  const [row] = await runsOf(created.id);
  const id = row?.sessionId;

  if (id === undefined) throw new Error("the row recorded no session");

  const releasing = runInDurableObject(owner(), (agent) =>
    agent["releaseRun"](created.id, `webhook:${delivery}`),
  );

  await expect.poll(() => parkedCalls, { timeout: 10_000 }).toBe(2);

  expect((await runsOf(created.id))[0]).toMatchObject({ status: "running", sessionId: id });
  expect(await stored("owner", marker)).toBe(id);

  const copy = await runInDurableObject(
    env.AGENT.getByName(sessionObjectNameOf(id)),
    async (_, state) => {
      const pending = [...(await state.storage.list()).entries()].filter(([key]) =>
        key.startsWith("pending-begin:"),
      );

      return pending.map(([, value]) => value);
    },
  );

  expect(copy).toHaveLength(1);
  expect(JSON.stringify(copy)).toContain("late race body");
  expect(JSON.stringify(copy)).not.toContain(secret);
  expect(JSON.stringify(copy)).not.toContain("webhookSecret");

  release();

  const outcome = await releasing;

  expect(outcome).not.toBe("released");

  const answered = await inFlight;

  expect([200, 202]).toContain(answered.status);

  await expect
    .poll(async () => (await runsOf(created.id))[0]?.status, { timeout: 20_000 })
    .toBe("succeeded");

  expect((await runsOf(created.id))[0]?.sessionId).toBe(id);
  expect(requests).toHaveLength(1);
  expect((await transcript(id)).split("late race body").length - 1).toBe(1);

  parked.mockRestore();
}, 120_000);

it("backs a stuck aged-bare run repair off from 30 s to the 15 min cap, once per marker", async () => {
  let now = Date.UTC(2035, 6, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();
  await switchOn();

  const created = await create({ name: "Backoff", prompt: "Triage", webhook: true });
  const key = "webhook:delivery-backoff";
  const id = minted();

  await plantBareCopy(created, key, id, "Backoff body");

  now += RUN_CREATION_WINDOW_MS + RUN_CREATION_STALL_MS + 1_000;

  const realStart = await runInDurableObject(owner(), (agent) => {
    const real = agent["startAutomationRun"];

    agent["startAutomationRun"] = async () => ({ error: "still stuck" });

    return real;
  });

  const warned = vi.spyOn(console, "warn");

  const due = async (at: number) => {
    await runInDurableObject(owner(), async (agent) => {
      agent["webRepairAt"] = at;
      await Effect.runPromise(agent["arm"]({ active: true }));
    });

    await alarmAt(at);

    return await runInDurableObject(owner(), (agent) => ({ at: agent["webRepairAt"] }));
  };

  const delays = [30_000, 60_000, 120_000, 240_000, 480_000, 900_000];

  for (const delay of delays) {
    const next = await due(now);

    expect(next.at).toBe(now + delay);

    now += delay;
  }

  expect(await due(now)).toEqual({ at: now + 900_000 });

  now += 900_000;

  expect(await due(now)).toEqual({ at: now + 900_000 });
  expect(
    warned.mock.calls.filter((call) =>
      String(call[0]).includes("automation_run_repair_backoff_capped"),
    ),
  ).toHaveLength(1);

  await runInDurableObject(owner(), (agent) => {
    agent["startAutomationRun"] = realStart;
  });
}, 120_000);

it("keeps earlier pages' unfinished run repairs when the last page ends the cycle", async () => {
  let now = Date.UTC(2035, 6, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();
  await switchOn();

  const automations = [];

  for (const name of ["Page one", "Page two", "Page three"])
    automations.push(await create({ name, prompt: "Triage", webhook: true }));

  for (const [index, automation] of automations.entries())
    for (let slot = 0; slot < 3; slot += 1)
      await plantBareCopy(
        automation,
        `webhook:delivery-page-${index}-${slot}`,
        minted(),
        `Page body ${index}-${slot}`,
      );

  now += RUN_CREATION_WINDOW_MS + RUN_CREATION_STALL_MS + 1_000;

  const realStart = await runInDurableObject(owner(), (agent) => {
    const real = agent["startAutomationRun"];

    agent["startAutomationRun"] = async () => ({ error: "still stuck" });

    return real;
  });

  const repaired: Array<{ unfinished: number; more: boolean }> = [];

  const realRepair = await runInDurableObject(owner(), (agent) => {
    const real = agent["repairAutomationRuns"];

    agent["repairAutomationRuns"] = async function () {
      const result = await real.call(agent);

      repaired.push(result);

      return result;
    };

    return real;
  });

  const due = async (at: number) => {
    await runInDurableObject(owner(), async (agent) => {
      agent["webRepairAt"] = at;
      await Effect.runPromise(agent["arm"]({ active: true }));
    });

    await alarmAt(at);

    return await runInDurableObject(owner(), (agent) => agent["webRepairAt"]);
  };

  const firstDue = await due(now);

  expect(repaired[0]).toEqual({ unfinished: 8, more: true });
  expect(firstDue).toBe(now + 30_000);

  now = firstDue ?? now + 30_000;

  const secondDue = await due(now);

  expect(repaired[1]).toEqual({ unfinished: 9, more: false });
  expect(secondDue).toBe(now + 30_000);

  await runInDurableObject(owner(), (agent) => {
    agent["startAutomationRun"] = realStart;
    agent["repairAutomationRuns"] = realRepair;
  });
}, 120_000);

it("keeps a web creation on main's 30 s cadence while the aged-bare repair is capped", async () => {
  let now = Date.UTC(2035, 6, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();
  await switchOn();

  const created = await create({ name: "Backoff web", prompt: "Triage", webhook: true });
  const key = "webhook:delivery-backoff-web";
  const id = minted();

  await plantBareCopy(created, key, id, "Web reset body");

  now += RUN_CREATION_WINDOW_MS + RUN_CREATION_STALL_MS + 1_000;

  const realStart = await runInDurableObject(owner(), (agent) => {
    const real = agent["startAutomationRun"];

    agent["startAutomationRun"] = async () => ({ error: "still stuck" });

    return real;
  });

  const due = async (at: number) => {
    await runInDurableObject(owner(), async (agent) => {
      agent["webRepairAt"] = at;
      await Effect.runPromise(agent["arm"]({ active: true }));
    });

    await alarmAt(at);

    return await runInDurableObject(owner(), (agent) => ({ at: agent["webRepairAt"] }));
  };

  for (let pass = 0; pass < 6; pass += 1) {
    const next = await due(now);

    now = next.at ?? now + 900_000;
  }

  const webId = minted();
  const webMarker = `create-open:${webId}`;
  const webClaim = `claim:web-backoff-cap`;

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [webMarker]: webClaim,
      [webClaim]: {
        publicId: webId,
        model: MODEL,
        createdAt: now,
        workspaceId: crypto.randomUUID(),
        speed: "standard",
        autoFallback: true,
      },
    }),
  );

  const realCreate = await runInDurableObject(owner(), (agent) => {
    const real = agent["createSessionObject"];

    agent["createSessionObject"] = async () => {
      throw new Error("the web creation is still stuck");
    };

    return real;
  });

  const afterWeb = await due(now);

  expect(afterWeb.at).toBe(now + 30_000);

  await runInDurableObject(owner(), (agent) => {
    agent["createSessionObject"] = realCreate;
    agent["startAutomationRun"] = realStart;
  });

  await runInDurableObject(owner(), (_, state) => state.storage.delete([webMarker, webClaim]));
}, 120_000);

it("resets a capped aged-bare repair when another marker makes progress", async () => {
  let now = Date.UTC(2035, 6, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  await connect();
  await switchOn();

  const created = await create({ name: "Backoff progress", prompt: "Triage", webhook: true });
  const key = "webhook:delivery-backoff-progress";
  const id = minted();

  await plantBareCopy(created, key, id, "Progress reset body");

  now += RUN_CREATION_WINDOW_MS + RUN_CREATION_STALL_MS + 1_000;

  const realStart = await runInDurableObject(owner(), (agent) => {
    const real = agent["startAutomationRun"];

    agent["startAutomationRun"] = async () => ({ error: "still stuck" });

    return real;
  });

  const due = async (at: number) => {
    await runInDurableObject(owner(), async (agent) => {
      agent["webRepairAt"] = at;
      await Effect.runPromise(agent["arm"]({ active: true }));
    });

    await alarmAt(at);

    return await runInDurableObject(owner(), (agent) => ({ at: agent["webRepairAt"] }));
  };

  for (let pass = 0; pass < 6; pass += 1) {
    const next = await due(now);

    now = next.at ?? now + 900_000;
  }

  const hosted = await create({ name: "Backoff hosted", prompt: "Triage", webhook: true });
  const hostedKey = "webhook:delivery-backoff-hosted";
  const hostedId = minted();

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = (await tx.doc(AutomationDoc, hosted.id, null)).state;

      if (!state) throw new Error("the hosted automation has no state");

      state.runs.unshift({
        key: hostedKey,
        trigger: "webhook",
        at: now,
        status: "running",
        // SAFETY: this page only asks whether the row names a hosted conversation; it never opens it.
        conversationId: 1 as ConversationId,
      });
    }, BACKGROUND_CONTEXT),
  );

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(`create-open:run:${hosted.id}:${hostedKey}`, {
      publicId: hostedId,
      takeover: true,
    }),
  );

  const afterProgress = await due(now);

  expect(afterProgress.at).toBe(now + 30_000);

  await runInDurableObject(owner(), (agent) => {
    agent["startAutomationRun"] = realStart;
  });
}, 120_000);

it("lets an object automation run and its worker use the tracker at a hosted run's cost", async () => {
  model(() => answer("Done"));

  await switchOn();
  await directory().setSettings({ enabled: true });

  const access = vi.spyOn(Projects.prototype, "issuesAccess");
  const creates = vi.spyOn(Projects.prototype, "createIssue");
  const automation = await create({ name: "Tracker run", prompt: "File it" });
  const { body } = await runByHand(automation.id);
  const sessionId = body.sessionId;

  if (sessionId === undefined) throw new Error("the run answered no session");

  const publicId = publicIdOf(sessionId);
  const runName = sessionObjectNameOf(publicId);
  const runConversation = await adoptedConversation(runName);
  const start = { access: access.mock.calls.length, creates: creates.mock.calls.length };

  const read = await runInDurableObject(object(publicId), (agent) =>
    agent["runIssuesTool"]({ action: "projects" }, runConversation),
  );

  expect(read).toMatchObject({
    projects: expect.arrayContaining([expect.objectContaining({ code: "GEN" })]),
  });

  const write = await runInDurableObject(object(publicId), (agent) =>
    agent["runIssuesTool"](
      { action: "create", title: "From object run", requestId: crypto.randomUUID() },
      runConversation,
    ),
  );

  expect(write).toMatchObject({
    project: "GEN",
    issue: expect.objectContaining({ title: "From object run" }),
  });

  const objectCost = {
    access: access.mock.calls.length - start.access,
    creates: creates.mock.calls.length - start.creates,
  };

  expect(objectCost).toEqual({ access: 2, creates: 1 });

  const spawned = await owner().createChildForSessionObject({
    spawnKey: crypto.randomUUID(),
    parentPublicId: publicId,
    model: MODEL,
    thinkingLevel: "medium",
    prompt: "File a worker issue",
    requestId: crypto.randomUUID(),
    workspace: { checkout: { kind: "none" }, keepsAskOwner: false, start: {}, title: "Worker" },
    mode: "code",
    depth: 0,
  });

  if (!("publicId" in spawned)) throw new Error("the run spawned no worker");

  const workerConversation = await adoptedConversation(sessionObjectNameOf(spawned.publicId));

  const workerWrite = await runInDurableObject(object(spawned.publicId), (agent) =>
    agent["runIssuesTool"](
      { action: "create", title: "From object worker", requestId: crypto.randomUUID() },
      workerConversation,
    ),
  );

  expect(workerWrite).toMatchObject({
    project: "GEN",
    issue: expect.objectContaining({ title: "From object worker" }),
  });

  expect((await projectObject("GEN").listIssues({})).issues.map((issue) => issue.title)).toEqual(
    expect.arrayContaining(["From object run", "From object worker"]),
  );

  await switchOff();

  const hostedAutomation = await create({ name: "Hosted tracker run", prompt: "File it" });
  const hosted = await runByHand(hostedAutomation.id);
  const hostedSession = hosted.body.sessionId;

  if (hostedSession === undefined) throw new Error("the hosted run answered no session");

  const hostedId = Number(hostedSession);

  if (!Number.isSafeInteger(hostedId) || hostedId <= 0)
    throw new Error(`the hosted run answered no conversation: ${hostedSession}`);

  // SAFETY: a hosted run's session id is a positive safe-integer Pi conversation id.
  const hostedConversation = hostedId as ConversationId;
  access.mockClear();
  creates.mockClear();

  const hostedRead = await runInDurableObject(owner(), (agent) =>
    agent["runIssuesTool"]({ action: "projects" }, hostedConversation),
  );

  expect(hostedRead).toMatchObject({
    projects: expect.arrayContaining([expect.objectContaining({ code: "GEN" })]),
  });

  const hostedWrite = await runInDurableObject(owner(), (agent) =>
    agent["runIssuesTool"](
      { action: "create", title: "From hosted run", requestId: crypto.randomUUID() },
      hostedConversation,
    ),
  );

  expect(hostedWrite).toMatchObject({
    project: "GEN",
    issue: expect.objectContaining({ title: "From hosted run" }),
  });

  expect({ access: access.mock.calls.length, creates: creates.mock.calls.length }).toEqual(
    objectCost,
  );
}, 90_000);

it.for([
  { rollback: false, delay: 60_000, earlier: false, interruption: "none" },
  { rollback: true, delay: 60_000, earlier: false, interruption: "none" },
  { rollback: false, delay: 511_000, earlier: false, interruption: "none" },
  { rollback: true, delay: 511_000, earlier: false, interruption: "none" },
  { rollback: false, delay: 511_000, earlier: true, interruption: "none" },
  { rollback: true, delay: 511_000, earlier: true, interruption: "none" },
  { rollback: false, delay: 511_000, earlier: false, interruption: "write" },
  { rollback: true, delay: 511_000, earlier: false, interruption: "write" },
  { rollback: false, delay: 511_000, earlier: false, interruption: "cold" },
  { rollback: true, delay: 511_000, earlier: false, interruption: "cold" },
  { rollback: false, delay: 511_000, earlier: false, interruption: "budget" },
  { rollback: true, delay: 511_000, earlier: false, interruption: "budget" },
  { rollback: false, delay: 511_000, earlier: false, interruption: "legacy" },
  { rollback: true, delay: 511_000, earlier: false, interruption: "legacy" },
])(
  "repairs a one-off before its marker (rollback: $rollback; delay: $delay; earlier: $earlier; interruption: $interruption)",
  async ({ rollback, delay, earlier, interruption }) => {
    const requests = model(() => answer("Repaired one-off"));
    await switchOn();

    const due = Date.now() + 120_000;
    const fired = due + 1_000;

    const automation = await create({
      name: "Interrupted one-off",
      prompt: "Do the thing",
      runAt: new Date(due).toISOString(),
    });

    vi.spyOn(Date, "now").mockReturnValue(fired);
    await runInDurableObject(owner(), async (agent) => {
      const start = agent["startAutomationRun"];
      agent["automationWake"] = undefined;
      agent["startAutomationRun"] = async () => {
        throw new Error("owner died before its marker");
      };

      try {
        await expect(agent["automations"].fireDue()).rejects.toThrow(
          "owner died before its marker",
        );
      } finally {
        agent["startAutomationRun"] = start;
      }
    });

    expect(
      await stored("owner", `create-open:run:${automation.id}:schedule:${due}`),
    ).toBeUndefined();
    expect((await runsOf(automation.id))[0]).toMatchObject({
      status: "running",
      trigger: "schedule",
    });

    const alarm = await runInDurableObject(owner(), async (agent, state) => {
      const pending = await state.storage.getAlarm();

      expect(pending).toBe(agent["indexedRepairAt"]);

      return pending;
    });

    if (alarm === null) throw new Error("the claim did not pre-arm repair");
    const pending = earlier ? alarm - 1_000 : alarm;

    if (interruption === "legacy")
      await runInDurableObject(owner(), (agent) =>
        agent["harness"].commit(async (tx) => {
          const index = await tx.doc(AutomationIndex);

          delete index.automations[automation.id]?.repairAt;
        }, BACKGROUND_CONTEXT),
      );

    if (earlier) await runInDurableObject(owner(), (_, state) => state.storage.setAlarm(pending));

    if (rollback) await switchOff();
    await abortAllDurableObjects();
    vi.spyOn(Date, "now").mockReturnValue(fired + delay);

    if (delay === 60_000)
      expect((await runByHand(automation.id)).body).toEqual({
        error: "This automation is already running",
      });
    else
      expect(await runInDurableObject(owner(), (_, state) => state.storage.getAlarm())).toBe(
        pending,
      );

    if (earlier) {
      expect(await runDurableObjectAlarm(owner())).toBe(true);
      expect((await runsOf(automation.id))[0]?.status).toBe("running");
      expect(await runInDurableObject(owner(), (_, state) => state.storage.getAlarm())).toBe(alarm);
      await abortAllDurableObjects();
    }

    let remainingMarkers: number | undefined;

    if (interruption === "none" || interruption === "legacy") await alarmAt(fired + delay);
    else {
      await runInDurableObject(owner(), async (agent, state) => {
        const first = { scheduledTime: alarm, isRetry: false, retryCount: 0 };

        if (interruption === "budget") {
          const keys = Array.from(
            { length: 8 },
            (_, i) => `create-open:run:${automation.id}:webhook:budget-${i}`,
          );

          await state.storage.put(
            Object.fromEntries(keys.map((key) => [key, { publicId: minted(), takeover: true }])),
          );
          await agent.alarm(first);
          remainingMarkers = (await state.storage.get(keys)).size;
        } else {
          const fail = vi
            .spyOn(state.storage, "setAlarm")
            .mockRejectedValueOnce(new Error("alarm write interrupted"));

          try {
            await expect(agent.alarm(first)).rejects.toThrow("alarm write interrupted");
          } finally {
            fail.mockRestore();
          }

          if (interruption === "cold") await state.storage.setAlarm(fired + delay + 60_000);
        }
      });

      if (interruption === "budget") {
        const continuation = await runInDurableObject(owner(), (_, state) =>
          state.storage.getAlarm(),
        );

        if (continuation === null) throw new Error("marker repair did not schedule a continuation");
        await abortAllDurableObjects();
        vi.spyOn(Date, "now").mockReturnValue(continuation);
        await runInDurableObject(owner(), (agent) =>
          agent.alarm({ scheduledTime: continuation, isRetry: false, retryCount: 0 }),
        );
      } else {
        expect((await runsOf(automation.id))[0]?.status).toBe("running");

        if (interruption === "cold") await abortAllDurableObjects();

        await runInDurableObject(owner(), (agent) =>
          agent.alarm({ scheduledTime: alarm, isRetry: true, retryCount: 1 }),
        );
      }
    }

    await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe("succeeded");

    if (interruption === "budget") expect(remainingMarkers).toBe(1);

    const rows = await runInDurableObject(
      owner(),
      async (agent) =>
        (await agent["harness"].snapshot(AutomationDoc, automation.id, BACKGROUND_CONTEXT))?.state
          ?.runs,
    );

    expect(rows).toEqual([
      expect.objectContaining({ key: `schedule:${due}`, trigger: "schedule", at: fired }),
    ]);
    await alarmAt(fired + delay + 60_000);
    expect(requests).toHaveLength(1);

    if (delay > 60_000) {
      const next = fired + delay + 120_000;

      const scan = await runInDurableObject(owner(), async (agent, state) => {
        await state.storage.setAlarm(next);

        return vi.spyOn(agent["harness"], "snapshot");
      });

      await alarmAt(next);
      expect(scan.mock.calls.filter(([doc]) => Object.is(doc, AutomationDoc))).toEqual([]);
      scan.mockRestore();

      const afterRestart = next + 60_000;

      await runInDurableObject(owner(), (_, state) => state.storage.setAlarm(afterRestart));
      await abortAllDurableObjects();
      vi.spyOn(Date, "now").mockReturnValue(afterRestart);

      const coldScan = await runInDurableObject(owner(), async (agent, state) => {
        if ((await state.storage.getAlarm()) === null) await state.storage.setAlarm(afterRestart);

        return vi.spyOn(agent["harness"], "snapshot");
      });

      expect(await runDurableObjectAlarm(owner())).toBe(true);
      expect(coldScan.mock.calls.filter(([doc]) => Object.is(doc, AutomationDoc))).toEqual([]);
      coldScan.mockRestore();
    }

    if (rollback) {
      const manual = await runByHand(automation.id);

      expect(manual.status).toBe(202);
      expect(manual.body.sessionId).toMatch(/^\d+$/);
      await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe("succeeded");
      expect(await runsOf(automation.id)).toHaveLength(2);
      expect(requests).toHaveLength(2);
    }
  },
);

it("bounds a hung inline begin and repairs the same session", async () => {
  const requests = model(() => answer("Repaired begin"));
  await switchOn();

  const automation = await create({ name: "Hung begin", prompt: "Do the thing" });
  const hung = new AbortController();

  const begin = vi.spyOn(Agent.prototype, "begin").mockImplementationOnce(async () => {
    await scheduler.wait(RUN_CREATION_STALL_MS * 2, { signal: hung.signal });

    throw new Error("begin outlived the creation deadline");
  });

  const realSetTimeout = globalThis.setTimeout;

  const timer = vi
    .spyOn(globalThis, "setTimeout")
    .mockImplementation((handler, ms, ...args) =>
      realSetTimeout(() => handler(...args), ms === RUN_CREATION_STALL_MS ? 1 : ms),
    );

  const inFlight = runByHand(automation.id);

  try {
    const response = await Promise.race([
      inFlight,
      new Promise<"hung">((resolve) => realSetTimeout(() => resolve("hung"), 1_000)),
    ]);

    expect(response).not.toBe("hung");
    expect(begin).toHaveBeenCalledTimes(1);
    const [row] = await runsOf(automation.id);

    expect(row).toMatchObject({ status: "running", sessionId: expect.any(String) });
    expect(requests).toHaveLength(0);
    begin.mockRestore();
    timer.mockRestore();
    await alarmAt(Date.now() + 60_000);
    await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe("succeeded");
    expect(await runsOf(automation.id)).toEqual([
      expect.objectContaining({ sessionId: row?.sessionId, summary: "Repaired begin" }),
    ]);
    expect(requests).toHaveLength(1);
  } finally {
    hung.abort();
    await inFlight.catch(() => undefined);
  }
});

it("retries an unproven webhook body through ingress, including across a restart and after settle", async () => {
  const requests = model(() => answer("Ingress answer"));
  await switchOn();

  const automation = await create({ name: "Ingress retry", prompt: "Triage", webhook: true });
  const delivery = "ingress-restart";
  const key = `webhook:${delivery}`;
  const id = minted();
  const at = Date.now();

  await runInDurableObject(owner(), async (agent, state) => {
    await agent["harness"].commit(async (tx) => {
      const current = (await tx.doc(AutomationDoc, automation.id, null)).state;

      if (!current) throw new Error("missing automation");

      current.runs.unshift({ key, trigger: "webhook", at, status: "running", publicId: id });
      current.requests[key] = { at, publicId: id };
    }, BACKGROUND_CONTEXT);
    await state.storage.put({
      [homeKey(id)]: sessionObjectNameOf(id),
      [sessionOriginKey(id)]: { kind: "automation", automationId: automation.id, at },
      [`create-open:run:${automation.id}:${key}`]: { broken: true },
    });
  });

  const hook = (body: string) =>
    ingress.request(
      `https://ingress${automation.webhookPath!}`,
      { method: "POST", body, headers: { "Idempotency-Key": delivery } },
      { AUTOMATIONS: new AutomationIngress(createExecutionContext(), env) },
    );

  expect((await hook("Ingress body")).status).toBe(503);
  expect(requests).toHaveLength(0);

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(`create-open:run:${automation.id}:${key}`, id),
  );
  await abortAllDurableObjects();

  const accepted = await hook("Ingress body");

  expect(accepted.status).toBe(200);
  expect(await accepted.json()).toEqual({ sessionId: id });
  await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe("succeeded");
  await abortAllDurableObjects();

  const duplicate = await hook("This duplicate must not run");

  expect(duplicate.status).toBe(200);
  expect(await duplicate.json()).toEqual({ sessionId: id });
  expect(await runsOf(automation.id)).toHaveLength(1);
  expect(requests).toHaveLength(1);
  expect(await transcript(id)).toContain("Ingress body");
  expect(await transcript(id)).not.toContain("This duplicate must not run");
});

it("settles a pre-record claim only after the creation window and a definitive no-begin", async () => {
  await switchOn();
  const automation = await create({ name: "Pre-record fence", prompt: "Do the thing" });
  const adopt = vi.spyOn(Agent.prototype, "adopt").mockResolvedValue({ error: "No adoption" });
  const attempted = Date.now();
  const run = await runByHand(automation.id);
  const marker = `create-open:run:${automation.id}:manual:${run.requestId}`;

  expect(run.body).toMatchObject({ error: "No adoption" });
  expect(await stored("owner", marker)).toEqual(expect.any(String));
  await alarmAt(attempted + 60_000);
  expect((await runsOf(automation.id))[0]).toMatchObject({ status: "running" });

  await alarmAt(attempted + RUN_CREATION_WINDOW_MS + RUN_CREATION_STALL_MS + 5_000);
  expect((await runsOf(automation.id))[0]).toMatchObject({
    status: "failed",
    error: "No adoption",
  });
  expect(await stored("owner", marker)).toBeUndefined();
  adopt.mockRestore();
});

it("reconciles an explicitly gone run home on its owner alarm but not a transient read failure", async () => {
  await switchOn();
  const automation = await create({ name: "Gone run home", prompt: "Do the thing" });
  const id = minted();
  const now = Date.now();

  const restore = await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const state = (await tx.doc(AutomationDoc, automation.id, null)).state;

      if (!state) throw new Error("missing automation");

      state.runs.unshift({
        key: "manual:gone",
        trigger: "manual",
        at: now,
        status: "running",
        publicId: id,
      });
    }, BACKGROUND_CONTEXT);

    await agent["armWebCreationRepair"]();
    const home = agent["homeStub"];
    agent["homeStub"] = async (publicId) => {
      if (publicId === id) throw new Error("home lookup interrupted");

      return home.call(agent, publicId);
    };

    return () => {
      agent["homeStub"] = home;
    };
  });

  await alarmAt(now + 60_000);
  expect((await runsOf(automation.id))[0]).toMatchObject({ status: "running" });
  await runInDurableObject(owner(), () => restore());

  await alarmAt(now + 120_000);
  expect((await runsOf(automation.id))[0]).toMatchObject({
    status: "failed",
    sessionId: id,
    error: "The run ended without reporting back",
  });
});

async function expectWakeCost(origin: "manual" | "webhook", rollover = false) {
  model(async () => {
    await new Promise((resolve) => setTimeout(resolve, 650));

    return answer("Wake cost");
  });
  await switchOn();

  const automation = await create({
    name: "Wake cost",
    prompt: "Do the thing",
    ...(origin === "webhook" && { webhook: true }),
  });

  const isKeyBatch = Schema.is(Schema.Array(Schema.String));
  const isEntries = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

  const keysOf = ([input]: readonly unknown[]) => {
    if (Schema.is(Schema.String)(input)) return [input];

    return isKeyBatch(input) ? input : isEntries(input) ? Object.keys(input) : [];
  };

  const isMeterOnly = (call: readonly unknown[]) => {
    const keys = keysOf(call);

    return keys.length > 0 && keys.every((key) => key.startsWith(HOUR_KEY_PREFIX));
  };

  const { count, meter, closed, drained } = await runInDurableObject(owner(), (agent, state) => {
    const harness = agent["harness"];
    const rows = agent["rows"];
    const actual = harness.commit.bind(harness);
    const snapshot = vi.spyOn(harness, "snapshot");
    const get = vi.spyOn(state.storage, "get");
    const put = vi.spyOn(state.storage, "put");
    const sql = vi.spyOn(Object.getPrototypeOf(state.storage.sql), "exec");
    let commits = 0;
    let settled = false;
    let done = false;
    let shift: { key: string; get: number; put: number } | undefined;

    harness.commit = async <T>(work: (tx: Tx) => T | Promise<T>, context: Context) => {
      commits++;
      const isSettlement = String(work).includes("settleRunBySession");

      if (rollover && isSettlement) {
        rows.withoutFlush(() => rows.count("wakeCostRollover"));
        const hourMs = 60 * 60_000;
        const closedHour = Math.floor(rows.snapshot().windowStart / hourMs) * hourMs - 2 * hourMs;
        shift = {
          key: `${HOUR_KEY_PREFIX}${new Date(closedHour).toISOString()}`,
          get: get.mock.calls.length,
          put: put.mock.calls.length,
        };
        rows["windowStart"] = closedHour;
      }

      const result = await actual(work, context);

      if (isSettlement) {
        settled = true;
        state.waitUntil(
          rows["writing"].then(() => {
            done = true;
          }),
        );
      }

      return result;
    };

    return {
      count: () => ({
        get: get.mock.calls.filter((call) => !isMeterOnly(call)).length,
        put: put.mock.calls.filter((call) => !isMeterOnly(call)).length,
        snapshot: snapshot.mock.calls.length,
        commit: commits,
        rows: sql.mock.results.reduce((sum, result) => sum + (result.value?.rowsWritten ?? 0), 0),
        settled,
      }),
      drained: () => done,
      meter: () => ({
        get: get.mock.calls.filter(isMeterOnly).length,
        put: put.mock.calls.filter(isMeterOnly).length,
      }),
      closed: () => {
        if (shift === undefined) throw new Error("missing simulated meter rollover");

        const { key, get: getOffset, put: putOffset } = shift;
        const matches = (call: readonly unknown[]) => keysOf(call).includes(key);

        return {
          get: get.mock.calls.slice(getOffset).filter(matches).length,
          put: put.mock.calls.slice(putOffset).filter(matches).length,
        };
      },
    };
  });

  const result =
    origin === "manual"
      ? await runByHand(automation.id)
      : await deliver(
          automation.id,
          secretOf(automation.webhookPath),
          "Original body",
          "wake-cost",
        );

  expect(result.status).toBe(202);
  expect(count()).toEqual({ get: 13, put: 0, snapshot: 3, commit: 2, rows: 227, settled: false });
  await expect.poll(() => count().settled, { timeout: 3_000 }).toBe(true);
  await expect.poll(drained, { timeout: 3_000 }).toBe(true);
  expect(count()).toEqual({ get: 19, put: 4, snapshot: 6, commit: 3, rows: 324, settled: true });

  if (rollover) expect(closed()).toEqual({ get: 1, put: 1 });
  else {
    const calls = meter();

    expect(calls.get).toBeLessThanOrEqual(1);
    expect(calls.put).toBeLessThanOrEqual(1);
  }
}

it.for(["manual", "webhook"] as const)(
  "bounds the durable wake cost at admission and settlement for %s",
  (origin) => expectWakeCost(origin),
);

it("keeps the durable wake cost during a meter hour rollover", () =>
  expectWakeCost("manual", true));

it("coalesces overlapping webhook wakes through interleaved admission and settlement", async () => {
  model((_, request) => hang(request));
  await switchOn();

  const automation = await create({
    name: "Coalesced wakes",
    prompt: "Do the thing",
    webhook: true,
  });

  const secret = secretOf(automation.webhookPath);

  const hook = async (delivery: string) => {
    const response = await deliver(automation.id, secret, "Original body", delivery);

    expect(response.status).toBe(202);

    if (response.sessionId === undefined) throw new Error("missing session");

    return response.sessionId;
  };

  const repairAt = () =>
    runInDurableObject(
      owner(),
      async (agent) =>
        (await agent["harness"].snapshot(AutomationIndex, BACKGROUND_CONTEXT))?.automations[
          automation.id
        ]?.repairAt,
    );

  const finish = (id: string) =>
    runInDurableObject(owner(), (agent) =>
      agent["harness"].commit(
        (tx) => settleRunBySession(tx, automation.id, id, { status: "succeeded" }, Date.now()),
        BACKGROUND_CONTEXT,
      ),
    );

  const first = await hook("first");
  const obligation = await repairAt();

  expect(obligation).toEqual(expect.any(Number));

  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 1_000);

  const second = await hook("second");
  const third = await hook("third");

  expect(await repairAt()).toBe(obligation);
  await finish(first);
  expect(await repairAt()).toBe(obligation);
  await finish(second);
  expect(await repairAt()).toBe(obligation);

  const [fourth] = await Promise.all([hook("fourth"), finish(third)]);

  expect(await repairAt()).toEqual(expect.any(Number));
  expect((await runsOf(automation.id)).filter((run) => run.status === "running")).toEqual([
    expect.objectContaining({ sessionId: fourth }),
  ]);
  await finish(fourth);
  expect(await repairAt()).toBeUndefined();
});

it("clears a stale obligation left by an old-build settlement on a cold wake exactly once", async () => {
  model((_, request) => hang(request));
  await switchOn();

  const automation = await create({ name: "Mixed-build wake", prompt: "Do the thing" });
  const response = await runByHand(automation.id);

  expect(response.status).toBe(202);

  const alarm = await runInDurableObject(owner(), async (agent, state) => {
    await agent["harness"].commit(async (tx) => {
      const legacy: { automations: Record<string, { nextRunAt?: number }> } =
        await tx.doc(AutomationIndex);

      const row = (await tx.doc(AutomationDoc, automation.id, null)).state?.runs[0];

      expect(legacy.automations[automation.id]?.nextRunAt).toBeUndefined();

      if (row === undefined) throw new Error("missing active row");

      row.status = "succeeded";
      row.finishedAt = Date.now();
    }, BACKGROUND_CONTEXT);

    const index = await agent["harness"].snapshot(AutomationIndex, BACKGROUND_CONTEXT);

    expect(index?.automations[automation.id]?.repairAt).toEqual(expect.any(Number));

    return await state.storage.getAlarm();
  });

  if (alarm === null) throw new Error("missing wake");

  const fireCold = async (scheduledTime: number) => {
    await abortAllDurableObjects();
    vi.spyOn(Date, "now").mockReturnValue(scheduledTime);

    return await runInDurableObject(owner(), async (agent) => {
      const snapshot = vi.spyOn(agent["harness"], "snapshot");
      const commit = vi.spyOn(agent["harness"], "commit");

      await agent.alarm({ scheduledTime, isRetry: false, retryCount: 0 });

      const scans = snapshot.mock.calls.filter(([token]) => Object.is(token, AutomationDoc)).length;

      const writes = commit.mock.calls.filter(([work]) =>
        String(work).includes("clearAutomationRepair"),
      ).length;

      snapshot.mockRestore();
      commit.mockRestore();

      return { scans, writes };
    });
  };

  expect(await fireCold(alarm)).toEqual({ scans: 1, writes: 1 });
  const next = alarm + 60_000;
  await runInDurableObject(owner(), async (agent, state) => {
    const index = await agent["harness"].snapshot(AutomationIndex, BACKGROUND_CONTEXT);

    expect(index?.automations[automation.id]?.repairAt).toBeUndefined();
    await state.storage.setAlarm(next);
  });
  expect(await fireCold(next)).toEqual({ scans: 0, writes: 0 });
});

it.for([false, true])(
  "keeps the claim's alarm when it fires before the claim commits (rollback: %s)",
  async (rollback) => {
    const requests = model(() => answer("Recovered the admitted run"));
    await switchOn();

    const automation = await create({ name: "Prearm claim race", prompt: "Do the thing" });
    const request = "alarm-before-admission";

    const deadline = await runInDurableObject(owner(), async (agent, state) => {
      const objectRuns = agent["automations"]["host"].objectRuns;
      const prearm = objectRuns.prearmRunRepair;
      const paused = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();

      const pause = vi.spyOn(objectRuns, "prearmRunRepair").mockImplementationOnce(async () => {
        const armed = await prearm();
        paused.resolve();
        await resume.promise;

        return armed;
      });

      const interrupt = vi
        .spyOn(agent, "startAutomationRun")
        .mockRejectedValueOnce(new Error("owner interrupted before placement"));

      const admission = expect(agent.automationRun(automation.id, request)).rejects.toThrow(
        "owner interrupted before placement",
      );

      try {
        await paused.promise;

        const pending = await state.storage.getAlarm();

        if (pending === null) throw new Error("the claim was not pre-armed");
        vi.spyOn(Date, "now").mockReturnValue(pending);
        await agent.alarm({ scheduledTime: pending, isRetry: false, retryCount: 0 });

        const index = await agent["harness"].snapshot(AutomationIndex, BACKGROUND_CONTEXT);

        expect(index?.automations[automation.id]?.repairAt).toBeUndefined();
      } finally {
        resume.resolve();

        try {
          await admission;
        } finally {
          pause.mockRestore();
          interrupt.mockRestore();
        }
      }

      const index = await agent["harness"].snapshot(AutomationIndex, BACKGROUND_CONTEXT);

      expect(index?.automations[automation.id]?.repairAt).toEqual(expect.any(Number));

      return await state.storage.getAlarm();
    });

    expect((await runsOf(automation.id))[0]).toMatchObject({ status: "running" });

    if (deadline === null) throw new Error("the committed repair obligation has no alarm");

    if (rollback) await switchOff();
    await abortAllDurableObjects();
    vi.spyOn(Date, "now").mockReturnValue(deadline);
    await runInDurableObject(owner(), (agent) =>
      agent.alarm({ scheduledTime: deadline, isRetry: false, retryCount: 0 }),
    );

    await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe("succeeded");
    expect(await runsOf(automation.id)).toHaveLength(1);
    expect(requests).toHaveLength(1);
  },
);

it.for([false, true])(
  "keeps a begun run live when its marker is unreadable and the local home is missing (rollback: %s)",
  async (rollback) => {
    const requests = model((_, request) => hang(request));
    await switchOn();

    const automation = await create({ name: "Unknown creation evidence", prompt: "Do the thing" });
    const run = await runByHand(automation.id);
    const id = run.body.sessionId;

    expect(run.status).toBe(202);

    if (id === undefined) throw new Error("missing recorded session");

    const key = `manual:${run.requestId}`;
    await expect
      .poll(() => object(id).automationBeginState(`automation:${automation.id}:${key}`))
      .toBe("begun");
    await expect.poll(() => requests.length).toBe(1);

    const deadline = await runInDurableObject(owner(), async (_, state) => {
      await state.storage.put(`create-open:run:${automation.id}:${key}`, { unknown: true });
      await state.storage.delete(homeKey(id));

      return await state.storage.getAlarm();
    });

    if (deadline === null) throw new Error("missing recovery alarm");

    if (rollback) await switchOff();
    await abortAllDurableObjects();
    const now = deadline + 60_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    await runInDurableObject(owner(), (agent) =>
      agent.alarm({ scheduledTime: deadline, isRetry: false, retryCount: 0 }),
    );

    expect(await runsOf(automation.id)).toEqual([
      expect.objectContaining({ status: "running", sessionId: id }),
    ]);
    expect(
      await runInDurableObject(owner(), (_, state) => state.storage.getAlarm()),
    ).toBeGreaterThan(now);
    expect(requests).toHaveLength(1);
  },
);

const recoveryOrigins = ["manual", "webhook", "one-off", "recurring"] as const;

it.for(
  [false, true].flatMap((rollback) =>
    recoveryOrigins.flatMap((origin) =>
      (origin === "one-off"
        ? (["marker", "home", "continuation"] as const)
        : (["marker", "home", "placement", "continuation"] as const)
      ).map((fault) => ({ rollback, origin, fault })),
    ),
  ),
)(
  "recovers an outstanding $origin run across eviction (rollback: $rollback; fault: $fault)",
  async ({ rollback, origin, fault }) => {
    let nextTick = false;

    const requests = model((_, request) => {
      if (nextTick) return answer("Next scheduled run");

      return fault === "placement" || fault === "marker" ? answer("Recovered run") : hang(request);
    });

    if (fault === "marker") {
      const push = Agent.prototype.sessionFacts;

      vi.spyOn(Agent.prototype, "sessionFacts").mockImplementation(async function (
        this: Agent,
        input,
      ) {
        return input.runEnd && !nextTick
          ? { stored: false, woke: false }
          : await push.call(this, input);
      });
    }

    await switchOn();

    const automation = await create({
      name: "Outstanding run",
      prompt: "Do the thing",
      ...(origin === "webhook" && { webhook: true }),
      ...(origin === "one-off" && { runAt: new Date(Date.now() + 120_000).toISOString() }),
      ...(origin === "recurring" && { schedule: "*/10 * * * *" }),
    });

    const before = await runInDurableObject(owner(), async (agent) => {
      const due = agent["automationWake"];

      return due === undefined ? Date.now() : due;
    });

    vi.spyOn(Date, "now").mockReturnValue(before);

    const run = () =>
      runInDurableObject(owner(), async (agent) => {
        if (origin === "manual") await agent.automationRun(automation.id, "eviction-fixture");
        else if (origin === "webhook")
          await agent.automationWebhook(
            automation.id,
            secretOf(automation.webhookPath),
            "Original body",
            "eviction-fixture",
          );
        else {
          await Effect.runPromise(agent["fireAutomations"]());
          await Effect.runPromise(agent["arm"]({ active: true }));
        }
      });

    if (fault === "marker") {
      const keep = await runInDurableObject(owner(), (agent) =>
        vi.spyOn(agent, "abandonRunMarker").mockResolvedValue(undefined),
      );

      try {
        await run();
        expect(keep).toHaveBeenCalled();
      } finally {
        keep.mockRestore();
      }
    } else if (fault === "placement") {
      const stop = await runInDurableObject(owner(), (agent) =>
        vi
          .spyOn(agent, "startAutomationRun")
          .mockRejectedValueOnce(new Error("owner interrupted before placement")),
      );

      try {
        if (origin === "recurring") await run();
        else await expect(run()).rejects.toThrow("owner interrupted before placement");
        expect(stop).toHaveBeenCalledTimes(1);
      } finally {
        stop.mockRestore();
      }
    } else await run();

    const claims = () =>
      runInDurableObject(owner(), async (agent) => {
        const doc = await agent["harness"].snapshot(
          AutomationDoc,
          automation.id,
          BACKGROUND_CONTEXT,
        );

        return doc?.state?.runs ?? [];
      });

    const key =
      origin === "manual" || origin === "webhook"
        ? `${origin}:eviction-fixture`
        : `schedule:${before}`;

    const admitted = await claims();
    const [row] = admitted;

    expect(admitted).toEqual([expect.objectContaining({ key, status: "running" })]);

    const keys = (await keysOf("owner")).filter((key) =>
      key.startsWith(`create-open:run:${automation.id}:`),
    );

    expect(keys).toHaveLength(fault === "marker" ? 1 : 0);

    const id = row?.publicId;
    const beforeRecovery = await runsOf(automation.id);

    expect(beforeRecovery).toEqual([expect.objectContaining({ status: "running" })]);
    expect(beforeRecovery[0]?.sessionId).toBe(id);

    if (fault !== "placement") {
      if (id === undefined) throw new Error("missing recorded session");

      await expect
        .poll(() => object(id).automationBeginState(`automation:${automation.id}:${key}`))
        .toBe("begun");
      await expect.poll(() => requests.length).toBe(1);

      if (fault === "marker")
        await expect
          .poll(() => object(id).automationRepairOutcome(id))
          .toMatchObject({ end: { status: "succeeded" } });
      else await runInDurableObject(owner(), (_, state) => state.storage.delete(homeKey(id)));
    } else expect(id).toBeUndefined();

    if (rollback) await switchOff();

    const alarm = async () => {
      const pending = await runInDurableObject(owner(), (_, state) => state.storage.getAlarm());

      if (pending === null) throw new Error("outstanding run has no stored alarm");

      return pending;
    };

    const wake = async (scheduledTime: number) => {
      vi.spyOn(Date, "now").mockReturnValue(Math.max(scheduledTime, before + 511_000));
      await runInDurableObject(owner(), async (agent) => {
        const defer =
          fault === "marker"
            ? vi.spyOn(agent, "runCreationAnswer").mockResolvedValue({ unknown: "timeout" })
            : undefined;

        try {
          await agent.alarm({ scheduledTime, isRetry: false, retryCount: 0 });
        } finally {
          defer?.mockRestore();
        }
      });
    };

    if (fault === "continuation") {
      const lookup = await runInDurableObject(owner(), (agent) =>
        vi.spyOn(agent, "homeStub").mockRejectedValueOnce(new Error("home temporarily unreadable")),
      );

      try {
        await wake(await alarm());
        expect(lookup).toHaveBeenCalledWith(id);
        expect((await runsOf(automation.id))[0]?.status).toBe("running");
      } finally {
        lookup.mockRestore();
      }
    }

    const scheduledTime = await alarm();
    await abortAllDurableObjects();
    await wake(scheduledTime);

    const succeeded = fault === "marker" || (fault === "placement" && origin !== "webhook");
    const status = succeeded ? "succeeded" : "failed";

    await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe(status);
    const repaired = await claims();
    const [recovered] = repaired;
    const recoveredId = id ?? recovered?.publicId;

    expect(repaired).toEqual([expect.objectContaining({ key, at: row?.at, status })]);
    expect(recovered?.publicId).toBe(recoveredId);
    const published = await runsOf(automation.id);

    expect(published).toEqual([expect.objectContaining({ status })]);
    expect(published[0]?.sessionId).toBe(recoveredId);

    if (!succeeded && fault === "placement") expect(recoveredId).toBeUndefined();

    if (fault === "placement" && succeeded) {
      if (recovered?.publicId === undefined) throw new Error("recovered claim has no session");

      expect(
        await object(recovered.publicId).automationBeginState(`automation:${automation.id}:${key}`),
      ).toBe("begun");
    }

    expect(requests).toHaveLength(fault === "placement" && origin === "webhook" ? 0 : 1);

    if (origin !== "recurring") return;

    const due = before + 10 * 60_000;
    const nextKey = `schedule:${due}`;
    nextTick = true;

    expect(await alarm()).toBeLessThanOrEqual(due);
    vi.spyOn(Date, "now").mockReturnValue(due);
    expect(await runDurableObjectAlarm(owner())).toBe(true);
    expect(await claims()).toEqual([
      expect.objectContaining({ key: nextKey, trigger: "schedule", at: due }),
      recovered,
    ]);

    await expect
      .poll(() => runsOf(automation.id))
      .toEqual([
        expect.objectContaining({ status: "succeeded", summary: "Next scheduled run" }),
        published[0],
      ]);

    const settled = await claims();
    const [next] = settled;
    const nextId = next?.publicId ?? next?.conversationId?.toString();

    expect(settled).toEqual([
      expect.objectContaining({ key: nextKey, status: "succeeded" }),
      recovered,
    ]);
    expect(nextId).toEqual(expect.any(String));
    expect(nextId).not.toBe(recoveredId);
    expect((await runsOf(automation.id))[0]?.sessionId).toBe(nextId);
    expect(requests).toHaveLength(2);
  },
);

it.for([false, true])(
  "does not acknowledge a webhook cleared during the marker read (claim reread: %s)",
  async (lateClaim) => {
    const requests = model(() => answer("Never admitted"));
    await switchOn();

    const automation = await create({
      name: "Webhook repair race",
      prompt: "Triage",
      webhook: true,
    });

    const delivery = "repair-race";
    const key = `webhook:${delivery}`;
    const marker = `create-open:run:${automation.id}:${key}`;
    const id = minted();
    const at = Date.now() - RUN_CREATION_WINDOW_MS - RUN_CREATION_STALL_MS - 1_000;

    await runInDurableObject(owner(), async (agent, state) => {
      const host = agent["automations"]["host"];

      const plant = async () => {
        await agent["harness"].commit(async (tx) => {
          const current = (await tx.doc(AutomationDoc, automation.id, null)).state;

          if (!current) throw new Error("missing automation");

          current.runs.unshift({ key, trigger: "webhook", at, status: "running", publicId: id });
          current.requests[key] = { at, publicId: id };
        }, BACKGROUND_CONTEXT);
        await state.storage.put({
          [homeKey(id)]: sessionObjectNameOf(id),
          [sessionOriginKey(id)]: { kind: "automation", automationId: automation.id, at },
          [marker]: id,
        });
      };

      if (lateClaim) {
        const intake = host.agent;

        vi.spyOn(host, "agent").mockImplementationOnce(async (definition) => {
          await plant();

          return await intake(definition);
        });
      } else await plant();
      const runs = agent["automations"]["host"].objectRuns;
      const read = runs.marker;

      vi.spyOn(runs, "marker").mockImplementationOnce(async (automationId, runKey) => {
        expect([automationId, runKey]).toEqual([automation.id, key]);
        expect(await read(automationId, runKey)).toBe(id);
        expect(await agent["repairAutomationRuns"]()).toEqual({ unfinished: 0, more: false });

        return await read(automationId, runKey);
      });
    });

    const response = await ingress.request(
      `https://ingress${automation.webhookPath!}`,
      { method: "POST", body: "Never admitted", headers: { "Idempotency-Key": delivery } },
      { AUTOMATIONS: new AutomationIngress(createExecutionContext(), env) },
    );

    expect(await stored("owner", marker)).toBeUndefined();
    expect((await runsOf(automation.id))[0]).toMatchObject({ status: "failed" });
    expect((await runsOf(automation.id))[0]?.sessionId).toBeUndefined();
    expect(requests).toHaveLength(0);
    expect(response.status).toBe(503);
  },
);

it("keeps an indexed repair alarm for unfinished claims from earlier pages", async () => {
  const automation = await create({ name: "Indexed repair pages", prompt: "Triage" });
  const now = Date.now();
  const ids = Array.from({ length: 9 }, () => minted());
  const stalled = ids[0];

  const offline = await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const state = (await tx.doc(AutomationDoc, automation.id, null)).state;

      if (!state) throw new Error("missing automation");

      for (const [i, publicId] of ids.entries())
        state.runs.push({
          key: `manual:${i}`,
          trigger: "manual",
          at: now,
          status: "running",
          publicId,
        });
    }, BACKGROUND_CONTEXT);

    const lookup = agent["homeStub"].bind(agent);

    const offline = vi.spyOn(agent, "homeStub").mockImplementation(async (id) => {
      if (id === stalled) throw new Error("home temporarily unreadable");

      return await lookup(id);
    });

    await agent["armWebCreationRepair"]();

    return offline;
  });

  await alarmAt(now + 60_000);
  expect((await runsOf(automation.id)).filter((run) => run.status === "running")).toHaveLength(2);
  await alarmAt(now + 90_000);
  expect((await runsOf(automation.id)).filter((run) => run.status === "running")).toHaveLength(1);
  expect(await runInDurableObject(owner(), (agent) => agent["webRepairAt"])).toBe(now + 120_000);
  offline.mockRestore();
  const next = await runInDurableObject(owner(), (_, state) => state.storage.getAlarm());
  expect(next).toBe(now + 120_000);
  await alarmAt(now + 120_000);
  expect(await runsOf(automation.id)).toEqual(
    ids.map((sessionId) => expect.objectContaining({ sessionId, status: "failed" })),
  );
  expect(await runInDurableObject(owner(), (agent) => agent["webRepairAt"])).toBeUndefined();
});

it("does not queue run repair on cold start for an index with only definitions", async () => {
  await create({ name: "Definition only", prompt: "Triage" });
  await abortAllDurableObjects();

  expect(await runInDurableObject(owner(), (agent) => agent["webRepairAt"])).toBeUndefined();
});

it("retires a markerless recorded run with a gone home on its next admission after restart", async () => {
  model(() => answer("New admission"));
  const automation = await create({ name: "Gone before next admission", prompt: "Triage" });
  const publicId = minted();
  const now = Date.now();

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = (await tx.doc(AutomationDoc, automation.id, null)).state;

      if (!state) throw new Error("missing automation");
      state.runs.push({
        key: "manual:gone",
        trigger: "manual",
        at: now,
        status: "running",
        publicId,
      });
    }, BACKGROUND_CONTEXT),
  );

  await abortAllDurableObjects();
  vi.spyOn(Date, "now").mockReturnValue(now + 60_000);

  expect((await runByHand(automation.id)).status).toBe(202);
  expect((await runsOf(automation.id)).find((run) => run.sessionId === publicId)?.status).toBe(
    "failed",
  );
});

it("retires an aged markerless schedule on its next admission after restart", async () => {
  model(() => answer("New admission"));
  await switchOn();
  const due = Date.now() + 120_000;

  const automation = await create({
    name: "Aged one-off",
    prompt: "Triage",
    runAt: new Date(due).toISOString(),
  });

  vi.spyOn(Date, "now").mockReturnValue(due);
  await runInDurableObject(owner(), async (agent) => {
    const start = vi
      .spyOn(agent, "startAutomationRun")
      .mockRejectedValueOnce(new Error("before marker"));

    await expect(agent["automations"].fireDue()).rejects.toThrow("before marker");
    start.mockRestore();
  });

  await switchOff();
  await abortAllDurableObjects();
  vi.spyOn(Date, "now").mockReturnValue(
    due + RUN_CREATION_UNANSWERED_MS + RUN_CREATION_STALL_MS + 1_000,
  );

  expect((await runByHand(automation.id)).status).toBe(202);
  expect((await runsOf(automation.id)).find((run) => run.trigger === "schedule")?.status).toBe(
    "failed",
  );
});

it("does not retire an aged schedule when repair places its marker before recording", async () => {
  const requests = model(() => answer("Repaired one-off"));
  await switchOn();
  const due = Date.now() + 120_000;
  const key = `schedule:${due}`;

  const automation = await create({
    name: "Retirement race",
    prompt: "Triage",
    runAt: new Date(due).toISOString(),
  });

  vi.spyOn(Date, "now").mockReturnValue(due);
  await runInDurableObject(owner(), async (agent) => {
    const start = vi
      .spyOn(agent, "startAutomationRun")
      .mockRejectedValueOnce(new Error("before marker"));

    await expect(agent["automations"].fireDue()).rejects.toThrow("before marker");
    start.mockRestore();
  });

  await switchOff();
  vi.spyOn(Date, "now").mockReturnValue(due + 511_000);

  const finishRepair = await runInDurableObject(owner(), (agent) => {
    const reached = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    const finish = agent["finishAutomationRun"].bind(agent);
    const runs = agent["automations"]["host"].objectRuns;
    const read = runs.marker;
    let repair: ReturnType<Agent["startAutomationRun"]> | undefined;

    agent["finishAutomationRun"] = async (plan) => {
      expect(plan.runKey).toBe(key);
      reached.resolve();
      await proceed.promise;

      return await finish(plan);
    };

    vi.spyOn(runs, "marker").mockImplementationOnce(async (id, runKey) => {
      const marker = await read(id, runKey);

      expect(marker).toBeUndefined();
      repair = agent["startAutomationRun"]({ automationId: id, runKey, repair: true });
      await reached.promise;
      expect(await read(id, runKey)).toEqual(expect.any(String));

      return marker;
    });

    return async () => {
      proceed.resolve();
      await repair;
      agent["finishAutomationRun"] = finish;
    };
  });

  const manual = await runByHand(automation.id);
  await runInDurableObject(owner(), () => finishRepair());

  expect(manual.status).toBe(409);
  await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe("succeeded");
  expect(await runsOf(automation.id)).toHaveLength(1);
  expect(requests).toHaveLength(1);
});

it.each([
  { scenario: "a coincident one-off consumes its deadline", skew: 0 },
  { scenario: "the initial watchdog clock advances before a failed retarget write", skew: 1 },
])("recovers an interrupted legacy claim when $scenario", async ({ skew }) => {
  const requests = model(() => answer("Recovered legacy run"));
  await switchOn();

  const due = Date.now() + 120_000;
  const claimedAt = due + 1_000;
  const claimAlarmAt = claimedAt + 30_000;

  const legacy = await create({
    name: "Legacy claim",
    prompt: "Recover once",
    runAt: new Date(due).toISOString(),
  });

  const coincident = await create({
    name: "Coincident one-off",
    prompt: "Consume this schedule",
    runAt: new Date(claimAlarmAt).toISOString(),
  });

  const clock = vi.spyOn(Date, "now").mockReturnValue(claimedAt);

  await runInDurableObject(owner(), async (agent) => {
    agent["automationWake"] = undefined;

    const start = vi
      .spyOn(agent, "startAutomationRun")
      .mockRejectedValueOnce(new Error("before marker"));

    try {
      await expect(agent["automations"].fireDue()).rejects.toThrow("before marker");
    } finally {
      start.mockRestore();
    }

    await agent["harness"].commit(async (tx) => {
      const index = await tx.doc(AutomationIndex);
      const entry = index.automations[legacy.id];

      expect(entry).toMatchObject({ claimedAt, claimAlarmAt });
      delete entry?.repairAt;
    }, BACKGROUND_CONTEXT);
  });

  await abortAllDurableObjects();
  clock.mockReturnValue(claimedAt + 511_000);

  const attempts: number[] = [];

  await runInDurableObject(owner(), async (agent, state) => {
    expect(await state.storage.getAlarm()).toBe(claimAlarmAt);

    const host = agent["automations"]["host"];
    const select = host.agent;

    const agentFor = vi
      .spyOn(host, "agent")
      .mockImplementation((automation) =>
        automation.id === coincident.id
          ? Promise.resolve({ error: "fixture refused admission" })
          : select(automation),
      );

    const repair = agent["repairAutomationAlarm"];

    agent["repairAutomationAlarm"] = async () => {
      throw new Error("interrupted before legacy repair");
    };

    const harness = agent["harness"];
    const wake = harness.wake.bind(harness);
    const setAlarm = state.storage.setAlarm.bind(state.storage);

    await state.storage.deleteAlarm();

    const advance = vi.spyOn(harness, "wake").mockImplementationOnce(() => {
      clock.mockReturnValue(claimedAt + 511_000 + skew);

      return wake();
    });

    const writes = vi.spyOn(state.storage, "setAlarm").mockImplementation((at, options) => {
      attempts.push(Number(at));

      if (skew && attempts.length > 1)
        return Promise.reject(new Error("second alarm write interrupted"));

      return setAlarm(at, options);
    });

    try {
      await expect(
        agent.alarm({ scheduledTime: claimAlarmAt, isRetry: false, retryCount: 0 }),
      ).rejects.toThrow();
    } finally {
      writes.mockRestore();
      advance.mockRestore();
      agentFor.mockRestore();
      agent["repairAutomationAlarm"] = repair;
    }
  });

  expect((await runsOf(coincident.id))[0]?.status).toBe("failed");
  expect((await runsOf(legacy.id))[0]?.status).toBe("running");
  const replacement = await runInDurableObject(owner(), (_, state) => state.storage.getAlarm());

  await abortAllDurableObjects();
  const restored = await runInDurableObject(owner(), (_, state) => state.storage.getAlarm());

  expect(restored).toBe(replacement);
  expect(attempts).toEqual([claimedAt + 571_000 + skew]);

  if (restored === null) throw new Error("Legacy repair lost its alarm across eviction");
  await alarmAt(Math.max(Date.now(), restored));
  await expect.poll(async () => (await runsOf(legacy.id))[0]?.status).toBe("succeeded");
  expect(requests).toHaveLength(1);
});

it("keeps the committed deadline when a stalled automation save cannot rearm", async () => {
  const requests = model(() => answer("Run at the saved deadline"));
  await switchOn();
  const due = Date.now() + 120_000;
  const clock = vi.spyOn(Date, "now");

  const alarm = await runInDurableObject(owner(), async (agent, state) => {
    const host = agent["automations"]["host"];
    const prearm = host.prearm;

    const pause = vi.spyOn(host, "prearm").mockImplementationOnce(async (at) => {
      const lease = await prearm(at);

      expect(await state.storage.getAlarm()).toBe(due);
      clock.mockReturnValue(due + 1);
      await state.storage.deleteAlarm();
      await agent.alarm({ scheduledTime: due, isRetry: false, retryCount: 0 });

      return lease;
    });

    const fail = vi.spyOn(host, "rearm").mockRejectedValueOnce(new Error("save rearm interrupted"));

    try {
      await expect(
        agent.automationCreate({
          name: "Stalled save",
          prompt: "Run once",
          runAt: new Date(due).toISOString(),
        }),
      ).rejects.toThrow("save rearm interrupted");
    } finally {
      fail.mockRestore();
      pause.mockRestore();
    }

    const index = await agent["harness"].snapshot(AutomationIndex, BACKGROUND_CONTEXT);

    expect(Object.values(index?.automations ?? {}).map((entry) => entry.nextRunAt)).toEqual([due]);

    return await state.storage.getAlarm();
  });

  expect(alarm).toBe(due);

  if (alarm === null) throw new Error("Committed save lost its alarm");
  await abortAllDurableObjects();
  await alarmAt(Math.max(alarm, Date.now()));
  const automations = await owner().automationsList();
  const [saved] = automations;

  if (saved === undefined) throw new Error("Missing committed automation");
  await expect
    .poll(async () => (await runsOf(saved.id)).map((run) => run.status))
    .toEqual(["succeeded"]);
  expect(requests).toHaveLength(1);
});

it("does not rearm a consumed deadline when an unrelated future save commits mid-dispatch", async () => {
  await switchOn();
  const due = Date.now() + 120_000;
  const futureAt = due + 180_000;

  const old = await create({
    name: "Due run",
    prompt: "Consume once",
    runAt: new Date(due).toISOString(),
  });

  vi.spyOn(Date, "now").mockReturnValue(due + 1);

  const written = await runInDurableObject(owner(), async (agent, state) => {
    expect(await state.storage.getAlarm()).toBe(due);
    await state.storage.deleteAlarm();

    const automations = agent["automations"];
    const fire = automations.fireDue.bind(automations);

    const save = vi.spyOn(automations, "fireDue").mockImplementationOnce(async () => {
      const created = await agent.automationCreate({
        name: "Future run",
        prompt: "Run later",
        runAt: new Date(futureAt).toISOString(),
      });

      expect(created).toHaveProperty("id");

      return await fire();
    });

    const reject = vi
      .spyOn(automations["host"], "agent")
      .mockResolvedValueOnce({ error: "fixture refused admission" });

    const writes = vi.spyOn(state.storage, "setAlarm");

    try {
      await agent.alarm({ scheduledTime: due, isRetry: false, retryCount: 0 });
      expect(await state.storage.getAlarm()).toBe(futureAt);

      return writes.mock.calls.map(([at]) => Number(at));
    } finally {
      save.mockRestore();
      reject.mockRestore();
      writes.mockRestore();
    }
  });

  expect((await runsOf(old.id)).map((run) => run.status)).toEqual(["failed"]);
  expect(written).toEqual([due + 60_001, futureAt]);
});

it("dispatches an unrelated alarm and resumes the harness while a scheduled save commit stalls", async () => {
  const due = Date.now() + 120_000;
  const futureAt = due + 180_000;
  const clock = vi.spyOn(Date, "now");

  await runInDurableObject(owner(), async (agent, state) => {
    await state.storage.setAlarm(due);

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const harness = agent["harness"];
    const commit = harness.commit.bind(harness);

    const stall = vi.spyOn(harness, "commit").mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;

      return await commit(...args);
    });

    const resume = vi.spyOn(harness, "resume");
    const fire = vi.spyOn(agent["automations"], "fireDue");

    const save = agent.automationCreate({
      name: "Slow commit",
      prompt: "Run later",
      runAt: new Date(futureAt).toISOString(),
    });

    await entered.promise;
    clock.mockReturnValue(due + 1);
    await state.storage.deleteAlarm();
    const dispatch = agent.alarm({ scheduledTime: due, isRetry: false, retryCount: 0 });

    try {
      await vi.waitFor(() => {
        expect(resume).toHaveBeenCalled();
        expect(fire).toHaveBeenCalled();
      });
    } finally {
      release.resolve();
      await Promise.all([dispatch, save]);
      stall.mockRestore();
      resume.mockRestore();
      fire.mockRestore();
    }

    expect(await save).toHaveProperty("id");
    expect(await state.storage.getAlarm()).toBe(futureAt);
  });
});

it("backs off repeated interrupted legacy repairs across owner eviction", async () => {
  model(() => answer("Recovered legacy run"));
  await switchOn();
  const due = Date.now() + 120_000;
  const claimedAt = due + 1_000;
  const claimAlarmAt = claimedAt + 30_000;

  const legacy = await create({
    name: "Legacy retry",
    prompt: "Recover once",
    runAt: new Date(due).toISOString(),
  });

  const clock = vi.spyOn(Date, "now").mockReturnValue(claimedAt);

  await runInDurableObject(owner(), async (agent, state) => {
    agent["automationWake"] = undefined;

    const start = vi
      .spyOn(agent, "startAutomationRun")
      .mockRejectedValueOnce(new Error("before marker"));

    try {
      await expect(agent["automations"].fireDue()).rejects.toThrow("before marker");
    } finally {
      start.mockRestore();
    }

    await agent["harness"].commit(async (tx) => {
      const index = await tx.doc(AutomationIndex);
      const entry = index.automations[legacy.id];

      expect(entry).toMatchObject({ claimedAt, claimAlarmAt });
      delete entry?.repairAt;
    }, BACKGROUND_CONTEXT);
    await state.storage.put("draft-watch:next", claimAlarmAt);
    await state.storage.setAlarm(claimAlarmAt);
  });

  const attempts: { next: number; now: number }[] = [];
  let scheduledTime = claimAlarmAt;

  for (let retry = 0; retry < 3; retry++) {
    await abortAllDurableObjects();
    const now = Math.max(claimedAt + 511_000, scheduledTime + 1);

    clock.mockReturnValue(now);

    const next = await runInDurableObject(owner(), async (agent, state) => {
      expect(await state.storage.getAlarm()).toBe(scheduledTime);
      const put = state.storage.put.bind(state.storage);

      const fail = vi.spyOn(state.storage, "put").mockImplementation((key, value) => {
        if (Object.is(key, "draft-watch:next"))
          return Promise.reject(new Error("draft watch write interrupted"));

        return put(key, value);
      });

      try {
        await state.storage.deleteAlarm();
        await expect(agent.alarm({ scheduledTime, isRetry: false, retryCount: 0 })).rejects.toThrow(
          "draft watch write interrupted",
        );

        return await state.storage.getAlarm();
      } finally {
        fail.mockRestore();
      }
    });

    if (next === null) throw new Error("Interrupted repair lost its alarm");
    attempts.push({ next, now });
    scheduledTime = next;
  }

  expect(attempts.map(({ next, now }) => next - now)).toEqual([60_000, 60_000, 60_000]);
  await abortAllDurableObjects();
  clock.mockReturnValue(scheduledTime);
  expect(await runDurableObjectAlarm(owner())).toBe(true);
  await expect.poll(async () => (await runsOf(legacy.id))[0]?.status).toBe("succeeded");
});
