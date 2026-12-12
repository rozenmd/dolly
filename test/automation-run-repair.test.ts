import { env } from "cloudflare:workers";
import {
  SELF,
  abortAllDurableObjects,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
  Agent,
  RUN_CREATION_STALL_MS,
  RUN_CREATION_UNANSWERED_MS,
  RUN_CREATION_WINDOW_MS,
} from "../src/agent";
import { homeKey } from "../src/session-home";
import { sessionOriginKey, type SessionOriginRecord } from "../src/session-origin";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { asPublicId, sessionObjectNameOf } from "./session-id";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const MODEL = "gpt-6-luna";

const WEBHOOK_BODY = '{"issue":"the-one-webhook-body"}';
const WEBHOOK_TOKEN = "the-one-webhook-body";

function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_repair",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_repair", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_repair",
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

const hang = (request: Request) =>
  new Promise<Response>((_, reject) =>
    request.signal.addEventListener("abort", () => reject(request.signal.reason)),
  );

const failedModel = () =>
  new Response(JSON.stringify({ error: { message: "upstream exploded" } }), { status: 400 });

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

const heldReleases: (() => void)[] = [];

function heldModel() {
  let release: (text: string) => void = () => {};

  const answered = new Promise<string>((resolve) => {
    release = resolve;
  });

  const requests = model(async () => answer(await answered));

  heldReleases.push(() => release("Released by the harness"));

  return {
    requests,
    release: (text: string) => release(text),
  };
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const api = (path: string, method = "GET", body?: Json) =>
  SELF.fetch(`https://worker/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const owner = () => env.AGENT.getByName("owner");

const publicIdOf = (sessionId: string) => asPublicId(sessionId);

function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

function keysOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);
}

async function openMarkers() {
  return (await keysOf("owner")).filter((key) => key.startsWith("create-open:"));
}

async function runsOf(id: string) {
  const response = await api(`/automations/${id}`);

  expect(response.status).toBe(200);

  const view = await response.json<{
    runs: {
      status: string;
      sessionId?: string;
      summary?: string;
      error?: string;
      trigger: string;
    }[];
  }>();

  return view.runs;
}

const runOf = async (id: string) => (await runsOf(id))[0];

async function listedSessions(title: string) {
  return (await owner().sessions()).filter((row) => row.title === title);
}

async function published(title: string) {
  await expect.poll(async () => (await listedSessions(title)).length, { timeout: 10_000 }).toBe(1);

  return await listedSessions(title);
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

async function deliver(id: string, secret: string, payload: string, delivery: string) {
  return await owner().automationWebhook(id, secret, payload, delivery);
}

async function deliverThatMayCrash(id: string, secret: string, payload: string, delivery: string) {
  try {
    return await deliver(id, secret, payload, delivery);
  } catch {
    return undefined;
  }
}

const markerOf = (automationId: string, runKey: string) =>
  `create-open:run:${automationId}:${runKey}`;

const repair = () => runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]());

const NOTHING_REPAIRED = { unfinished: 0, more: false };

async function stubBegun(automationId: string, publicId: string, runKey: string) {
  return await env.AGENT.getByName(sessionObjectNameOf(publicId)).sessionBegun(
    `automation:${automationId}:${runKey}`,
  );
}

async function rejectedWith(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error;
  }

  throw new Error("the call was expected to reject");
}

function crashAfterBegin() {
  return vi.spyOn(Agent.prototype, "publishRemote").mockImplementation(async () => {
    throw new Error("crash after begin");
  });
}

function crashAtBegin() {
  return vi.spyOn(Agent.prototype, "begin").mockImplementation(async () => {
    throw new Error("crash at begin");
  });
}

async function crashAfterAdopt() {
  return await runInDurableObject(owner(), (agent) => {
    const real = agent["finishAutomationRun"];

    // SAFETY: the test copy mirrors the creator's own first step for the plan it is handed, so it
    // leaves exactly the state a crash after that step does.
    agent["finishAutomationRun"] = async (plan: {
      publicId: string;
      automationId: string;
      runKey: string;
    }) => {
      await env.AGENT.getByName(sessionObjectNameOf(plan.publicId)).adopt({
        publicId: plan.publicId,
        spawnKey: `automation-run:${plan.automationId}:${plan.runKey}`,
        model: MODEL,
        thinkingLevel: "medium",
        kind: "automation",
      });

      throw new Error("crash after adopt");
    };

    return real;
  });
}

async function restoreCreator(real: Awaited<ReturnType<typeof crashAfterAdopt>>) {
  await runInDurableObject(owner(), (agent) => {
    agent["finishAutomationRun"] = real;
  });
}

async function crashedWebhookRun(name: string, delivery: string) {
  const model = heldModel();

  await switchOn();

  const created = await create({ name, prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath);

  const crash = crashAfterBegin();

  expect(
    (await deliverThatMayCrash(created.id, secret, WEBHOOK_BODY, delivery))?.status ?? 0,
  ).not.toBe(200);

  crash.mockRestore();

  const [row] = await runsOf(created.id);

  if (row?.sessionId === undefined) throw new Error("the crash left the row no session");

  return {
    created,
    secret,
    runKey: `webhook:${delivery}`,
    publicId: publicIdOf(row.sessionId),
    model,
  };
}

beforeEach(connect);

afterEach(async () => {
  for (const release of heldReleases.splice(0)) release();

  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("finishes a webhook run the repair alone finds, keeping its row, its id and its one turn", async () => {
  const { created, runKey, publicId, model } = await crashedWebhookRun(
    "Repair alone",
    "delivery-alone",
  );

  const marker = markerOf(created.id, runKey);

  expect(await runOf(created.id)).toMatchObject({ status: "running", sessionId: publicId });
  expect(await stored("owner", marker)).toBe(publicId);
  expect(await stored("owner", homeKey(publicId))).toBe(sessionObjectNameOf(publicId));
  expect(await listedSessions("Repair alone")).toEqual([]);
  expect(model.requests).toHaveLength(1);

  expect(await repair()).toEqual(NOTHING_REPAIRED);

  expect(await runOf(created.id)).toMatchObject({ status: "running", sessionId: publicId });

  expect(await stored("owner", marker)).toBeUndefined();
  expect(await openMarkers()).toEqual([]);

  const listed = await published("Repair alone");

  expect(listed[0]).toMatchObject({
    id: publicId,
    title: "Repair alone",
    automationRun: { id: created.id, name: "Repair alone" },
  });

  expect(await stubBegun(created.id, publicId, runKey)).toBe(true);
  expect(model.requests).toHaveLength(1);
  expect((await transcript(publicId)).split(WEBHOOK_TOKEN).length - 1).toBe(1);

  model.release("Finished by the repair");

  await expect
    .poll(async () => (await runOf(created.id))?.status, { timeout: 10_000 })
    .toBe("succeeded");

  expect(await runOf(created.id)).toMatchObject({
    status: "succeeded",
    summary: "Finished by the repair",
    sessionId: publicId,
  });
  expect(await runsOf(created.id)).toHaveLength(1);
  expect(model.requests).toHaveLength(1);
}, 60_000);

it("answers a crashed webhook delivery's retry as a duplicate, before the repair and after it", async () => {
  for (const when of ["before", "after"] as const) {
    const name = `Retry ${when}`;

    const { created, secret, runKey, publicId, model } = await crashedWebhookRun(
      name,
      "delivery-retry",
    );

    if (when === "after") expect(await repair()).toEqual(NOTHING_REPAIRED);

    const retried = await deliver(created.id, secret, WEBHOOK_BODY, "delivery-retry");

    expect(retried).toEqual({ status: 200, sessionId: publicId });
    expect(model.requests).toHaveLength(1);
    expect(await runsOf(created.id)).toHaveLength(1);
    expect(await runOf(created.id)).toMatchObject({ sessionId: publicId });

    model.release("Answered once");

    await expect
      .poll(async () => (await runOf(created.id))?.status, { timeout: 10_000 })
      .toBe("succeeded");

    expect(await runOf(created.id)).toMatchObject({ status: "succeeded", sessionId: publicId });
    expect(await published(name)).toHaveLength(1);
    expect(await stubBegun(created.id, publicId, runKey)).toBe(true);
    expect(model.requests).toHaveLength(1);
    expect((await transcript(publicId)).split(WEBHOOK_TOKEN).length - 1).toBe(1);

    await abortAllDurableObjects();
  }
}, 120_000);

it("releases nothing while the run's object cannot answer, and finishes it on a later pass", async () => {
  const { created, runKey, publicId, model } = await crashedWebhookRun(
    "Cannot answer",
    "delivery-unreachable",
  );

  const marker = markerOf(created.id, runKey);
  const crashed = await runOf(created.id);
  const home = await stored("owner", homeKey(publicId));
  const origin = await stored<SessionOriginRecord>("owner", sessionOriginKey(publicId));

  if (crashed === undefined) throw new Error("the crash left no row");

  expect(await stored("owner", marker)).toBe(publicId);
  expect(origin).toMatchObject({ kind: "automation", automationId: created.id });

  const unreachable = vi
    .spyOn(Agent.prototype, "finishStoredBegin")
    .mockImplementation(async () => {
      throw new Error("this object cannot answer");
    });

  expect(await repair()).toEqual({ unfinished: 1, more: false });

  expect(await runOf(created.id)).toMatchObject(crashed);
  expect(await stored("owner", marker)).toBe(publicId);
  expect(await stored("owner", homeKey(publicId))).toBe(home);
  expect(await stored("owner", sessionOriginKey(publicId))).toEqual(origin);
  expect(await openMarkers()).toEqual([marker]);
  expect(await listedSessions("Cannot answer")).toEqual([]);
  expect(model.requests).toHaveLength(1);

  const start = Date.now();

  vi.spyOn(Date, "now").mockImplementation(() => start + RUN_CREATION_UNANSWERED_MS + 1_000);

  expect(await repair()).toEqual({ unfinished: 0, more: false });
  expect(await runOf(created.id)).toMatchObject(crashed);
  expect(await stored("owner", marker)).toBe(publicId);
  expect(await stored("owner", homeKey(publicId))).toBe(home);
  expect(await stored("owner", sessionOriginKey(publicId))).toEqual(origin);
  expect(await openMarkers()).toEqual([marker]);
  expect(await listedSessions("Cannot answer")).toEqual([]);
  expect(model.requests).toHaveLength(1);

  unreachable.mockRestore();

  expect(await repair()).toEqual(NOTHING_REPAIRED);

  expect(await stored("owner", marker)).toBeUndefined();
  expect(await runOf(created.id)).toMatchObject({ status: "running", sessionId: publicId });
  expect(await stored("owner", homeKey(publicId))).toBe(home);
  expect(await stored("owner", sessionOriginKey(publicId))).toEqual(origin);

  const listed = await published("Cannot answer");

  expect(listed[0]).toMatchObject({ id: publicId });

  expect(await stubBegun(created.id, publicId, runKey)).toBe(true);
  expect(model.requests).toHaveLength(1);
  expect((await transcript(publicId)).split(WEBHOOK_TOKEN).length - 1).toBe(1);

  model.release("Finished later");

  await expect
    .poll(async () => (await runOf(created.id))?.status, { timeout: 10_000 })
    .toBe("succeeded");

  expect(await runOf(created.id)).toMatchObject({ status: "succeeded", sessionId: publicId });
  expect(await runsOf(created.id)).toHaveLength(1);
}, 60_000);

it("releases nothing when the run's object predates sessionBegun and the call is a TypeError", async () => {
  const { created, runKey, publicId, model } = await crashedWebhookRun(
    "Older build",
    "delivery-older",
  );

  const marker = markerOf(created.id, runKey);
  const requestId = `automation:${created.id}:${runKey}`;
  const home = await stored("owner", homeKey(publicId));
  const origin = await stored<SessionOriginRecord>("owner", sessionOriginKey(publicId));

  expect(await stored("owner", marker)).toBe(publicId);

  const older = vi.spyOn(Agent.prototype, "finishStoredBegin").mockImplementation(async () => {
    throw new TypeError('The RPC receiver does not implement the method "finishStoredBegin".');
  });

  const olderBegun = vi.spyOn(Agent.prototype, "sessionBegun").mockImplementation(async () => {
    throw new TypeError('The RPC receiver does not implement the method "sessionBegun".');
  });

  const stub = env.AGENT.getByName(sessionObjectNameOf(publicId));

  try {
    expect(await rejectedWith(stub.sessionBegun(requestId))).toBeInstanceOf(TypeError);

    expect(await repair()).toEqual({ unfinished: 0, more: false });

    expect(await runOf(created.id)).toMatchObject({ status: "running", sessionId: publicId });
    expect(await stored("owner", marker)).toBe(publicId);
    expect(await stored("owner", homeKey(publicId))).toBe(home);
    expect(await stored("owner", sessionOriginKey(publicId))).toEqual(origin);
    expect(await listedSessions("Older build")).toEqual([]);
    expect(model.requests).toHaveLength(1);

    older.mockImplementation(async () => {
      throw new TypeError('The RPC receiver does not implement "finishStoredBegin".');
    });
    olderBegun.mockImplementation(async () => {
      throw new TypeError('The RPC receiver does not implement "sessionBegun".');
    });

    expect(await rejectedWith(stub.sessionBegun(requestId))).toBeInstanceOf(TypeError);
    expect(await repair()).toEqual({ unfinished: 0, more: false });
    expect(await runOf(created.id)).toMatchObject({ status: "running", sessionId: publicId });
    expect(await stored("owner", marker)).toBe(publicId);

    const start = Date.now();

    vi.spyOn(Date, "now").mockImplementation(() => start + RUN_CREATION_UNANSWERED_MS + 1_000);

    expect(await repair()).toEqual({ unfinished: 0, more: false });
    expect(await runOf(created.id)).toMatchObject({ status: "running", sessionId: publicId });
    expect(await stored("owner", marker)).toBe(publicId);
  } finally {
    older.mockRestore();
  }

  expect(await repair()).toEqual(NOTHING_REPAIRED);
  expect(await stored("owner", marker)).toBeUndefined();

  const listed = await published("Older build");

  expect(listed[0]).toMatchObject({ id: publicId });

  model.release("Finished after an upgrade");

  await expect
    .poll(async () => (await runOf(created.id))?.status, { timeout: 10_000 })
    .toBe("succeeded");

  expect(await runOf(created.id)).toMatchObject({ status: "succeeded", sessionId: publicId });
  expect(model.requests).toHaveLength(1);
}, 60_000);

it("settles a webhook run that died before its begin, and its retry runs the body once", async () => {
  const requests = model(() => answer("Ran on the retry"));

  await switchOn();

  const created = await create({ name: "Died before begin", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath);
  const delivery = "delivery-early";
  const marker = markerOf(created.id, `webhook:${delivery}`);

  const real = await crashAfterAdopt();

  expect(
    (await deliverThatMayCrash(created.id, secret, WEBHOOK_BODY, delivery))?.status ?? 0,
  ).not.toBe(200);

  await restoreCreator(real);

  const minted = await stored<string>("owner", marker);

  expect(minted).toHaveLength(16);
  expect(await runOf(created.id)).toMatchObject({ status: "running" });
  expect((await runOf(created.id))?.sessionId).toBeUndefined();
  expect(await listedSessions("Died before begin")).toEqual([]);
  expect(requests).toEqual([]);

  expect(await repair()).toEqual({ unfinished: 1, more: false });
  expect(await runOf(created.id)).toMatchObject({ status: "running" });
  expect(await stored("owner", marker)).toBe(minted);
  expect(await openMarkers()).toEqual([marker]);

  const now = Date.now();

  vi.spyOn(Date, "now").mockImplementation(
    () => now + RUN_CREATION_WINDOW_MS + RUN_CREATION_STALL_MS + 1_000,
  );

  expect(await repair()).toEqual(NOTHING_REPAIRED);

  expect(await runOf(created.id)).toMatchObject({
    status: "failed",
    error: "A webhook run's creation cannot be finished without its body",
  });
  expect((await runOf(created.id))?.sessionId).toBeUndefined();
  expect(await stored("owner", marker)).toBeUndefined();
  expect(await openMarkers()).toEqual([]);
  expect(await listedSessions("Died before begin")).toEqual([]);
  expect(requests).toEqual([]);

  const retried = await deliver(created.id, secret, WEBHOOK_BODY, delivery);

  expect(retried.status).toBe(202);

  const sessionId = retried.sessionId;

  expect(sessionId).toHaveLength(16);
  expect(sessionId).not.toBe(minted);

  await expect
    .poll(async () => (await runOf(created.id))?.status, { timeout: 10_000 })
    .toBe("succeeded");

  expect(await runOf(created.id)).toMatchObject({ status: "succeeded", sessionId });
  expect(requests).toHaveLength(1);
  expect((await transcript(sessionId!)).split(WEBHOOK_TOKEN).length - 1).toBe(1);

  const listed = await published("Died before begin");

  expect(listed[0]).toMatchObject({ id: sessionId });
}, 60_000);

it("finishes a manual run and a scheduled fire whose creation died after its begin", async () => {
  for (const trigger of ["manual", "schedule"] as const) {
    const model = heldModel();
    const name = `Repair ${trigger}`;
    const start = Date.UTC(2031, 6, 1, 6, 0);
    const due = Date.UTC(2031, 6, 1, 9, 0);

    if (trigger === "schedule") {
                                                                                                  
      vi.spyOn(Date, "now").mockImplementation(() => start);
      await connect();
    }

    await switchOn();

    const created =
      trigger === "manual"
        ? await create({ name, prompt: "Do the thing" })
        : await create({ name, prompt: "Do the thing", schedule: "0 9 * * *", timeZone: "UTC" });

    const crash = crashAfterBegin();

    if (trigger === "manual") expect((await runByHand(created.id)).status).toBe(502);
    else await alarmAt(due + 30_000);

    crash.mockRestore();

    const crashed = await runOf(created.id);

    if (crashed === undefined) throw new Error("the crash left no row");

    expect(crashed).toMatchObject({ status: "running", trigger });

    const publicId = publicIdOf(crashed.sessionId ?? "");
    const open = await openMarkers();

    expect(open).toHaveLength(1);
    expect(await stored("owner", open[0]!)).toBe(publicId);
    expect(await listedSessions(name)).toEqual([]);
    expect(model.requests).toHaveLength(1);

    expect(await repair()).toEqual(NOTHING_REPAIRED);

    expect(await openMarkers()).toEqual([]);
    expect(await runOf(created.id)).toMatchObject({ status: "running", sessionId: publicId });

    const listed = await published(name);

    expect(listed[0]).toMatchObject({ id: publicId, title: name });

    model.release("Done by the repair");

    await expect
      .poll(async () => (await runOf(created.id))?.status, { timeout: 10_000 })
      .toBe("succeeded");

    expect(await runOf(created.id)).toMatchObject({ status: "succeeded", sessionId: publicId });
    expect(await runsOf(created.id)).toHaveLength(1);
    expect(model.requests).toHaveLength(1);

    await abortAllDurableObjects();
  }
}, 120_000);

it("stops a run in its own object exactly as it stops a run hosted in owner", async () => {
  const stopped = async (own: boolean) => {
                                                                          
    const requests = model((_, request) => hang(request));

    if (own) await switchOn();
    else await switchOff();

    const name = own ? "Stopped own object" : "Stopped hosted";
    const automation = await create({ name, prompt: "Take forever" });
    const run = await runByHand(automation.id);
    const sessionId = run.body.sessionId;

    if (sessionId === undefined) throw new Error("the run answered no session");

    await expect.poll(() => requests.length, { timeout: 10_000 }).toBe(1);
    await expect
      .poll(async () => (await transcript(sessionId)).includes("Take forever"), {
        timeout: 10_000,
      })
      .toBe(true);

    const answered = await api(`/sessions/${sessionId}/abort`, "POST", {});
    const body = await answered.json<{ state?: string }>();

    await expect
      .poll(async () => (await runOf(automation.id))?.status, { timeout: 20_000 })
      .toBe("failed");

    const row = await runOf(automation.id);

    return {
      status: answered.status,
      body,
      row: { status: row?.status, error: row?.error },
      requests: requests.length,
    };
  };

  const own = await stopped(true);
  const hosted = await stopped(false);

  expect(own).toEqual(hosted);
  expect(own).toEqual({
    status: 200,
    body: { state: "aborted" },
    row: { status: "failed", error: "Stopped" },
    requests: 1,
  });
}, 90_000);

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

    return {
      get: vi.spyOn(prototype, "get"),
      put: vi.spyOn(prototype, "put"),
      delete: vi.spyOn(prototype, "delete"),
      list: vi.spyOn(prototype, "list"),
    };
  });
}

type StorageSpies = Awaited<ReturnType<typeof countStorage>>;

function resetCounts(spies: StorageSpies) {
  for (const spy of [spies.get, spies.put, spies.delete, spies.list]) spy.mockClear();
}

function ownObjectKeys(spies: StorageSpies) {
  return [spies.get, spies.put, spies.delete, spies.list]
    .flatMap((spy) => spy.mock.calls)
    .flatMap((args) => keysOfCall(args))
    .filter(
      (key) =>
        key.startsWith("create-open:run:") ||
        key.startsWith("home:") ||
        key.startsWith("session-origin:"),
    );
}

it("asks nothing and writes none of an own-object run's keys with the automation switch off", async () => {
  model(() => answer("Done"));

  await switchOff();

  const begun = vi.spyOn(Agent.prototype, "finishStoredBegin");
  const spies = await countStorage();

  const automation = await create({ name: "Switch off", prompt: "Do the thing" });

  resetCounts(spies);

  const run = await runByHand(automation.id);

  expect(run.status).toBe(202);

  await expect
    .poll(async () => (await runOf(automation.id))?.status, { timeout: 10_000 })
    .toBe("succeeded");

  expect(begun).not.toHaveBeenCalled();
  expect(ownObjectKeys(spies)).toEqual([]);

  expect(
    (await keysOf("owner")).filter(
      (key) =>
        key.startsWith("create-open:run:") ||
        key.startsWith("home:") ||
        key.startsWith("session-origin:"),
    ),
  ).toEqual([]);

  begun.mockClear();

  await switchOn();

  const hooked = await create({ name: "Switched on", prompt: "Triage", webhook: true });
  const secret = secretOf(hooked.webhookPath);
  const crash = crashAtBegin();

  expect(
    (await deliverThatMayCrash(hooked.id, secret, WEBHOOK_BODY, "delivery-control"))?.status ?? 0,
  ).not.toBe(200);

  crash.mockRestore();

  expect(await repair()).toEqual({ unfinished: 0, more: false });
  expect(begun).toHaveBeenCalled();
}, 60_000);

it("settles a failed model turn exactly as a run hosted in owner", async () => {
  const failedTurn = async (own: boolean) => {
    model(() => failedModel());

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
      .poll(async () => (await runOf(automation.id))?.status, { timeout: 20_000 })
      .toBe("failed");

    const row = await runOf(automation.id);

    expect(row?.sessionId).toBe(sessionId);

    return {
      status: run.status,
      duplicate: run.body.duplicate ?? false,
      row: { status: row?.status, error: row?.error },
    };
  };

  const own = await failedTurn(true);
  const hosted = await failedTurn(false);

  expect(own).toEqual(hosted);
  expect(own).toMatchObject({ status: 202, duplicate: false, row: { status: "failed" } });
  expect(own.row.error).toEqual(expect.any(String));
  expect(own.row.error?.length ?? 0).toBeGreaterThan(0);
}, 90_000);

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
    const firstId = first.body.sessionId;

    if (firstId === undefined) throw new Error("the run answered no session");

    await expect.poll(() => calls, { timeout: 10_000 }).toBe(1);
    expect((await api(`/sessions/${firstId}/abort`, "POST", {})).status).toBe(200);

    await expect
      .poll(async () => (await runOf(automation.id))?.status, { timeout: 20_000 })
      .toBe("failed");

    const second = await runByHand(automation.id);
    const secondId = second.body.sessionId;

    if (secondId === undefined) throw new Error("the second run answered no session");

    await expect
      .poll(async () => (await runOf(automation.id))?.status, { timeout: 20_000 })
      .toBe("succeeded");

    return {
      second: {
        status: second.status,
        duplicate: second.body.duplicate ?? false,
        fresh: secondId !== firstId,
      },
      statuses: (await runsOf(automation.id)).map((row) => row.status),
      answered: (await transcript(secondId)).includes("The second run"),
    };
  };

  const own = await again(true);
  const hosted = await again(false);

  expect(own).toEqual(hosted);
  expect(own).toEqual({
    second: { status: 202, duplicate: false, fresh: true },
    statuses: ["succeeded", "failed"],
    answered: true,
  });
}, 120_000);
