import { env } from "cloudflare:workers";
import {
  SELF,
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
import type { PublicSessionId } from "../src/session-id";
import { homeKey } from "../src/session-home";
import { sessionOriginKey, type SessionOriginRecord } from "../src/session-origin";
import { remoteFactsKey } from "../src/session-facts";
import { sessionDirKey } from "../src/session-directory";
import { AutomationDoc, failRun, recordRunSession } from "../src/automations";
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

/**
 * An automation's run in a session object of its own, behind `settings:session-objects`'s
 * `automation` switch (agent.ts's `startAutomationRun`, automations.ts's `admit`).
 *
 * What these prove, through the production paths (the real API, `owner` and the session objects, the
 * real alarm and Pi's durable documents), with only the model's HTTP answer faked:
 *
 * - a run by hand, a scheduled fire and a webhook delivery each become a session in an object of its
 *   own, whose row is recorded before anything is visible and settled from the end-of-turn facts the
 *   object already pushes;
 * - the keys this change adds to `owner` are exactly the ones every own-object session has, the
 *   open marker it keeps while a creation is in flight, and `publicId` on the run's own row;
 * - with the switch off nothing of the kind is written, and the creation's storage operations are
 *   exactly what a run hosted in `owner` always cost;
 * - a creation that dies after any of its steps is finished by a retry or `owner`'s own repair, never
 *   as a second session for one run;
 * - the MCP scope a run borrows is exactly its automation's, and a run spawns at the top of a tree
 *   of its own (depth 0) as a run `owner` hosts does.
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** An OpenAI catalogue model, so a run's own model calls go through the fake provider. */
const MODEL = "gpt-6-luna";

/** A Codex Responses SSE stream answering `text`, as the fake provider answers. */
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

/** The model: every request is recorded and answered by `reply`. */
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

/** A model response that never arrives, but ends when its request is aborted. */
const hang = (request: Request) =>
  new Promise<Response>((_, reject) =>
    request.signal.addEventListener("abort", () => reject(request.signal.reason)),
  );

/** What a model answers when it fails: a request no retry or fallback fixes. */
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

/** The conversation one session object adopted, from its own adoption record. */
async function adoptedConversation(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${name} adopted no conversation`);

    return adopted.conversation;
  });
}

/** The public id a run answered with, proven to be one rather than cast (session-id.ts). */
const publicIdOf = (sessionId: string) => asPublicId(sessionId);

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

/** The run history one automation reports, as the API shapes it. */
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

/** The access an edit is guarded by, as the API reports it (`sameAccess`). */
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

/** The switch this change reads, and nothing else: the worker switch stays off. */
async function switchOn() {
  await owner().setSessionObjects(false, undefined, { automation: true });
}

/** The switch off: a run is a conversation in `owner`, exactly as every run was before this change. */
async function switchOff() {
  await owner().setSessionObjects(false, undefined, { automation: false });
}

/** Run an automation by hand, as Settings > Automations does; a repeat of `requestId` is a retry. */
async function runByHand(id: string, requestId = crypto.randomUUID()) {
  const response = await api(`/automations/${id}/run`, "POST", { requestId });
  const body = await response.json<{ sessionId?: string; duplicate?: boolean; error?: string }>();

  return { status: response.status, body, requestId };
}

const transcript = async (id: string) => (await api(`/sessions/${id}`)).text();

/** The secret of an automation's webhook URL, as the ingress Worker calls it. */
function secretOf(webhookPath: string | undefined) {
  const secret = new URL(`https://ingress${webhookPath ?? ""}`).searchParams.get("secret");

  if (secret === null) throw new Error("the automation has no webhook secret");

  return secret;
}

/** Set the isolate's clock to `at` and fire `owner`'s alarm, as Settings > Automations' schedule does. */
async function alarmAt(at: number) {
  vi.spyOn(Date, "now").mockImplementation(() => at);
  await runDurableObjectAlarm(owner());
}

/** The tools the session object wrote for its own conversation. */
function toolsOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const conversation = agent["adopted"]?.conversation;

    if (conversation === undefined) throw new Error("the session object adopted no conversation");

    return agent["harness"].snapshot(AgentDoc, conversation, BACKGROUND_CONTEXT);
  });
}

/** A delivery whose creation may crash before it answers: what it answered, or nothing if it threw. */
async function deliverThatMayCrash(id: string, secret: string, payload: string, delivery: string) {
  try {
    return await deliver(id, secret, payload, delivery);
  } catch {
    return undefined;
  }
}

/** One webhook delivery, exactly as the ingress Worker makes it. */
async function deliver(id: string, secret: string, payload: string, delivery: string) {
  return await owner().automationWebhook(id, secret, payload, delivery);
}

/** A list's own options, whose prefix is the key prefix the call reads. */
const ListOptions = Schema.Struct({ prefix: Schema.String });

/**
 * The keys one storage call names, from its first argument: a key, a list of keys, a list's prefix,
 * or a record written in one put (whose own keys are the storage keys).
 */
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

/** Every storage operation one section of work made: key-value calls and SQL statements. */

/**
 * The runtime's own storage operations on `owner`: key-value calls and SQL statements, counted from
 * here on. Everything a commit reads or writes is one of these — the durable documents are SQLite —
 * so a total is what a path really costs, not what its key-value calls alone show.
 */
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

/** Start the spies from zero, so one run's cost is what is measured. */
function resetCounts(spies: StorageSpies) {
  for (const spy of [spies.get, spies.put, spies.delete, spies.list, spies.transaction, spies.exec])
    spy.mockClear();
}

/** Sign in and connect ChatGPT, valid for a month from the (possibly simulated) clock. */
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

  // A 16-character own-object id: the one mint every session in its own object is created with.
  expect(sessionId).toHaveLength(16);
  expect(await stored("owner", homeKey(publicId))).toBe(sessionObjectNameOf(publicId));

  // `owner`'s own record of where the session came from names the automation, not a conversation.
  expect(await stored<SessionOriginRecord>("owner", sessionOriginKey(publicId))).toEqual({
    kind: "automation",
    automationId: automation.id,
    at: expect.any(Number),
  });

  // The creation is finished: no open marker, and no `create:` claim of a kind this path does not
  // write (the run's own row is its claim).
  expect((await keysOf("owner")).filter((key) => key.startsWith("create"))).toEqual([]);

  // Nothing is visible before its creator recorded it: the row records the session the moment it
  // exists, before its first prompt is begun.
  await expect
    .poll(async () => (await runsOf(automation.id))[0])
    .toMatchObject({
      status: "succeeded",
      sessionId,
      summary: "Nothing stale today",
    });

  // Every key `owner` holds for this run is a record every own-object session has: the home and the
  // origin the creation writes, and the two the first push writes for any such session. No key of
  // any other kind, and nothing that outlives the session it describes.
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

  // The session is an ordinary session: named after its automation, its own automation run on the
  // row, and the prompt `owner` wrote for it in its transcript.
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

  // A duplicate delivery answers the same session and starts nothing more.
  const again = await runByHand(automation.id, requestId);

  expect(again.status).toBe(202);
  expect(again.body).toMatchObject({ sessionId, duplicate: true });
  expect(await runsOf(automation.id)).toHaveLength(1);
  expect(requests).toHaveLength(1);
});

it("writes no new key of any kind for a run with the switch off, and costs it nothing", async () => {
  const requests = model(() => answer("Done"));

  // Off: the same run as before this change, with no own-object record of any kind.
  const automation = await create({ name: "Off", prompt: "Do the thing" });
  const { status, body } = await runByHand(automation.id);

  expect(status).toBe(202);
  expect(body.sessionId).toBeDefined();

  const keys = await keysOf("owner");

  expect(
    keys.filter((key) => key.startsWith("create-open:") || key.startsWith("session-origin:")),
  ).toEqual([]);

  await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe("succeeded");

  // Its session is a conversation here, exactly as it always was.
  expect(await stored("owner", homeKey(body.sessionId!))).toBeUndefined();
  expect(requests).toHaveLength(1);
}, 40_000);

it("creates nothing with the switch off, and one put plus one delete with it on", async () => {
  model(() => answer("Done"));

  await switchOn();

  const automation = await create({ name: "Cost", prompt: "Do the thing" });

  // The seam this change adds to `Automations`: with the switch off none of its creation calls may
  // happen at all, which is what "no added operation per run" means — measured on the calls
  // themselves rather than on a total that background work also moves.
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

  // The four keys every own-object creation writes, and no bare multi-key put among them: the
  // marker's read and their write happen inside one storage transaction, which is also why no put
  // here carries a `home:` key.
  expect(await stored("owner", homeKey(publicId))).toBe(sessionObjectNameOf(publicId));
  expect(await stored("owner", sessionOriginKey(publicId))).toMatchObject({ kind: "automation" });
  expect(seen.filter((call) => call.op === "put" && call.keys.includes(homeKey(publicId)))).toEqual(
    [],
  );

  // And the marker's one delete, once it is published.
  expect(
    seen.filter(
      (call) => call.op === "delete" && call.keys.some((key) => key.startsWith("create-open:run:")),
    ),
  ).toHaveLength(1);

  // No list anywhere near the creation's keys: the repair's prefix is only ever read by the alarm.
  expect(
    seen.filter(
      (call) => call.op === "list" && call.keys.some((key) => key.startsWith("create-open:")),
    ),
  ).toEqual([]);

  // The switch itself is one cached answer, so its call is the only one a run pays for.
  expect(seam.enabled).toHaveBeenCalled();
  expect(seam.start).toHaveBeenCalledTimes(1);
  expect(seam.abandon).not.toHaveBeenCalled();

  // With the switch off the same run calls none of the creation's own methods, and writes none of
  // its keys: no `home:`, no `session-origin:`, no marker, no delete, no list.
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

  // The switch-off run is a conversation here, exactly as it always was: no home names it.
  expect(await stored("owner", homeKey(off.body.sessionId!))).toBeUndefined();
  expect(seam.enabled).toHaveBeenCalled();
}, 60_000);

/** The claim a web creation stores, as the previous build's repair decodes it before finishing one. */
const PreviousWebClaim = Schema.Struct({
  publicId: Schema.String,
  model: Schema.String,
  createdAt: Schema.Number,
  workspaceId: Schema.String,
});

/**
 * The previous build's repair page, copied: one bounded list of the marker prefix, one batched read
 * of the values as claim keys, and a claim decoded with the shape a web creation stores. Copied
 * rather than imported on purpose — the point is what a build that predates this change does with a
 * marker it cannot read.
 */
async function previousRepairPage() {
  const page = await runInDurableObject(owner(), async (_, state) => {
    const open = await state.storage.list<string>({ prefix: "create-open:", limit: 8 });

    const recorded =
      open.size === 0 ? new Map<string, unknown>() : await state.storage.get([...open.values()]);

    const finished: string[] = [];

    for (const [marker, claimKey] of open) {
      // `claimedWebCreation` in the previous build: a value that is not a stored web claim (its
      // `publicId` and `model` strings, and the rest of the shape) is not a creation it can finish.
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

  // A creation that dies right after the put: `finishAutomationRun` is where adopt, the row's
  // record, the first prompt and the publication happen, so throwing there leaves exactly the state
  // a crash between the put and the adoption does.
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

  // The claim is committed and the session exists; nothing is published, and the row has no id yet.
  const runs = await runsOf(automation.id);

  expect(runs).toHaveLength(1);
  expect(runs[0]).toMatchObject({ status: "running" });
  expect(runs[0]?.sessionId).toBeUndefined();

  const open = (await keysOf("owner")).filter((key) => key.startsWith("create-open:run:"));

  expect(open).toHaveLength(1);

  const previous = await previousRepairPage();

  // The previous build reads the marker, finds no claim under its value, and skips it without
  // writing, deleting or creating anything.
  expect(previous.open).toEqual(open);
  expect(previous.finished).toEqual([]);
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:run:"))).toEqual(open);

  // This build's repair finishes the same creation: one session, begun once and published, its row
  // settled by the facts its own object pushes.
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
        // Everything through the first prompt happens, and the publication is where this dies: the
        // marker stays, `begun` is never set in the object, and nothing pushes a row.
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

    // One session for one run: the id the repair published is the one the adoption made.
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

  // The same answer `mcpScope` gives a run of an automation that lists no server: none at all.
  expect((await owner().ownerMcp(other.body.sessionId!)).scope).toBe(false);

  // A worker the run spawned takes the run's own copy: `hostedFrom` walks to the run, so the scope
  // is read from the run's id, never from the child's object (which keeps no run document).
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

  // An edit to the automation while the run is working cannot widen it: `notion` is added to the
  // definition after this run began, and the run keeps the servers it was admitted with.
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

  // The run's worker is scoped from the run, never from the wider definition.
  expect((await owner().ownerMcp(spawned.publicId)).scope).toEqual({ allow: ["linear"] });

  // Removing one does not take it away either: the copy the run was admitted with decides the run
  // and its workers, and edits decide the next run — exactly as for a run `owner` hosts.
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

  // A run has no parent: it is at the top of a tree of its own, like the web session it is created
  // as, so its own spawn is at depth 0 and anything else is refused.
  await expect(spawn(1)).resolves.toMatchObject({ error: expect.stringContaining("at 0") });

  const spawned = await spawn(0);

  expect(spawned).toMatchObject({ publicId: expect.any(String) });

  // Its own row says where the session came from, so the child's row joins the run's workspace.
  expect(await runInDurableObject(owner(), (agent) => agent["hostedFrom"](publicId))).toEqual({
    origin: { kind: "automation", automationId: automation.id },
  });
}, 60_000);

it("starts one run for a delivery whose creation failed, and answers its session on the retry", async () => {
  const requests = model(() => answer("Retried"));

  await switchOn();

  const created = await create({ name: "Hook", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath);

  // A creation that fails where `startAutomationRun` answers instead of throwing: the caller settles
  // the run's row as failed and drops the open marker of a creation that never finished.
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

  // The same delivery again is not told it already ran: the row carries no session, so it claims the
  // run and starts it — once, answering the session it started.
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

  // A creation that dies between the claim's commit and the put: nothing is written for the session.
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

  // The same request again: there is no session to be a duplicate of, so the run is claimed again
  // and started, and the answer names its session.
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

  // An interleaved admission reads a young claim as live: it does not start a second run beside it.
  const busy = await runByHand(automation.id);

  expect(busy.body).toEqual({ error: "This automation is already running" });
  expect(await runsOf(automation.id)).toHaveLength(1);

  // Past the grace, with no marker and no session id, nothing can finish it: the next admission
  // settles it and starts the run it was asked for.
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

  // The creator refuses a row that is already settled: a creation (or a repair) that ran now would
  // begin and publish a session for a run `owner` has an outcome for.
  expect(
    await runInDurableObject(owner(), (agent) =>
      agent["startAutomationRun"]({
        automationId: automation.id,
        runKey: `manual:${run.requestId}`,
      }),
    ),
  ).toEqual({ error: "This run is no longer running" });

  // A marker left for that settled run is settled's own business: the repair refuses it the same
  // way and removes the marker rather than reviving a run that already ended.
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

  // Signed in at the simulated time, so the browser session and the ChatGPT login outlive it.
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

  // And a webhook delivery: the body reaches the run as untrusted data, and the same delivery again
  // answers the session it started.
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

/** The creator's own steps, so a test can leave exactly the state a crash at one of them does. */
type CrashStep = "after-put" | "after-adopt" | "after-record" | "after-begin";

/** Patch `owner`'s creator to die at `step`; answers what the test restores it with afterwards. */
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

/** Put the creator back, whichever step `crashAt` patched. */
async function restoreCreator(restore: Awaited<ReturnType<typeof crashAt>>) {
  await runInDurableObject(owner(), (agent) => {
    agent["finishAutomationRun"] = restore.realFinish;
    agent["publishRemote"] = restore.realPublish;
  });
}

/**
 * Hold each creation in `owner` at its record commit while `advance` moves the clock: what a stalled
 * creation leaves behind (a recorded row, an open marker, no begin), without a crash.
 */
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

/** Put `owner`'s commit back after `slowCreation`. */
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

    // Nothing is visible before the row records the id: the row names no session, the object has not
    // published the session, and no sidebar lists it — the session itself exists from the put.
    if (step === "after-put" || step === "after-adopt") {
      expect(claimed?.sessionId).toBeUndefined();
      expect(listed).toBe(false);
      expect(
        (await stored<{ begun?: boolean }>(sessionObjectNameOf(recorded!), "session-home:adopted"))
          ?.begun,
      ).toBeUndefined();
    }

    // From the row's own record onwards the id is known — and the session is still invisible until
    // its creator publishes it.
    if (step === "after-record" || step === "after-begin") {
      expect(claimed?.sessionId).toBe(recorded);
      expect(listed).toBe(false);
    }

    // The retry converges on the session the first attempt made: one run, one prompt, its answer.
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

  // A read-only run keeps its row (it is a run, not an automatic review), named by its automation.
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

  // 1. A facts push from an object built before `runEnd` existed: it is accepted, and it settles
  // nothing, because it says nothing about the end of a run.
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

  // 2. A previous build's session object reads a run's begin as a worker's: the same config, with
  // the kind it does not know left out, is accepted and writes nothing new — the prompt is admitted
  // once, under the request id the creation used.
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

  // A creation that died after the row recorded its session, before its begin: the row names a
  // session, the creator's marker is still open, and the body was never submitted.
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

  // The retry is not told the delivery ran: it finishes the creation with its own body in hand, and
  // answers 200 only once that body has been admitted.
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

  // Nothing stores a webhook body, so the repair cannot finish this creation. Its marker is young,
  // though: between the record and the begin the creation may still be in flight, so this pass
  // releases nothing — the row stays the claim, the marker stays open, and the pass reports it as
  // unfinished so the alarm comes back.
  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 1,
    more: false,
  });

  expect((await runsOf(created.id))[0]).toMatchObject({ status: "running" });
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:run:"))).toHaveLength(
    1,
  );

  // Past the window and one stall, no creation that could still begin is left: the repair settles the
  // row failed and drops the marker — and the id the row recorded, which names a session nobody began.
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

  // Signed in at the simulated time, so the login outlives it.
  await connect();

  const requests = model(() => answer("Ran on the retry"));

  await switchOn();

  const created = await create({ name: "Stalled", prompt: "Triage", webhook: true });
  const secret = secretOf(created.webhookPath!);

  // Hold the creation between its record commit and its begin, and move owner's clock past the
  // creation's own limit while it is there: it must give up rather than admit the body.
  const commit = await slowCreation(() => {
    now += RUN_CREATION_STALL_MS + 1_000;
  });

  const stalled = await deliver(
    created.id,
    secret,
    '{"issue":"the stalled body"}',
    "delivery-stalled",
  );

  // The body was stored with the adoption before the slow record commit, so the delivery is
  // accepted; the stored begin ignores the inline limit, because the body is already durable.
  expect(stalled.status).toBe(202);
  expect(stalled.sessionId).toBeDefined();

  const [claimed] = await runsOf(created.id);

  expect(claimed?.sessionId).toBe(stalled.sessionId);

  await restoreCommit(commit);

  // The sender's retry carries the same body: it is the delivery's duplicate, and the body runs once.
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

  // Signed in at the simulated time, so the login outlives the fire.
  await connect();

  const requests = model(() => answer("Still started"));

  await switchOn();

  // A slow creation, past the webhook limit: a manual run and a scheduled fire rebuild their prompt
  // under the same request id, so neither carries a body a retry could run a second time, and both
  // begin exactly as they did before the limit existed.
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

  // The first pass meets a marker too young to release: it reports it as unfinished, so the alarm is
  // armed again for the pass that may release it.
  await alarmAt(start + RUN_CREATION_STALL_MS + 1_000);

  expect((await runsOf(created.id))[0]).toMatchObject({
    status: "running",
    sessionId: claimed?.sessionId,
  });
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:run:"))).toHaveLength(
    1,
  );

  // No direct repair call between the two: only the alarm can release it, and it does, once the
  // marker is past the window and one stall.
  await alarmAt(start + RUN_CREATION_WINDOW_MS + RUN_CREATION_STALL_MS + 1_000);

  const [failed] = await runsOf(created.id);

  expect(failed).toMatchObject({ status: "failed" });
  expect(failed?.sessionId).toBeUndefined();
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:"))).toEqual([]);
}, 90_000);

it("accepts a stalled delivery once its body is stored, and keeps its claim live for every next admission", async () => {
  let now = Date.UTC(2032, 2, 1, 0, 0);

  vi.spyOn(Date, "now").mockImplementation(() => now);

  // Signed in at the simulated time, so the login outlives the fire.
  await connect();

  // The first delivery's run never answers, so its claim is still live while the later admissions
  // look at it; the second delivery's run answers normally.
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

  // The record commit takes the creation past the stall, but the body was stored with the adoption
  // first: the delivery is accepted, not answered with a retry.
  const stalled = await deliver(created.id, secret, '{"issue":"delivery a body"}', "delivery-a");

  expect(stalled.status).toBe(202);
  expect(stalled.sessionId).toBeDefined();

  await restoreCommit(commit);

  const [a] = await runsOf(created.id);
  const id = a?.sessionId;

  if (id === undefined) throw new Error("the stalled creation recorded no session");

  expect(a).toMatchObject({ status: "running" });

  // Past the 60 s grace its adopted session answers idle while its first turn runs; its body was
  // admitted, so a manual run and the runAt fire see it live and do not start beside it.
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

  // The delivery's own retry carries the same body: it is a duplicate of the run already admitted,
  // and submits nothing more.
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

  // An object of the previous build: it ignores the hand-off and answers without `pending`, so this
  // creation keeps the inline begin and the deadline that guards it.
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

  // A begin RPC that reaches its commit after the creation window: the object's own clock is past
  // the deadline owner passed, so it must refuse instead of admitting the body. Only this run's
  // deadline moves the clock; the later run's begin carries its own.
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

  // The repair may release it once the window and one stall have passed; the retry then starts the
  // run its body belongs to, and the body runs once.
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

  // The first begin fails after the body was stored with the adoption: the delivery is accepted,
  // and the copy stays with its marker for the repair to admit.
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

  // The object has the method but never answers it: a plain TypeError from inside it, not the
  // runtime's "does not implement" rejection.
  const wedged = vi.spyOn(Agent.prototype, "finishStoredBegin").mockImplementation(async () => {
    throw new TypeError("this object cannot answer");
  });

  // The first pass past the window keeps asking: the marker is not old enough to leave.
  now = Date.UTC(2032, 4, 1, 0, 3, 31);

  await runDurableObjectAlarm(owner());

  expect((await runsOf(created.id))[0]).toMatchObject({ status: "running", sessionId: id });
  expect(await runInDurableObject(owner(), (agent) => agent["webRepairAt"])).toBeDefined();

  // Four windows on, the object has still not answered: its stored copy and the marker are kept —
  // the body is durable and releasing it would let the delivery's retry run it again. The pass stops
  // counting the marker, so the alarm stops asking.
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

  // The row is still the claim: a manual run does not start beside it.
  const busy = await runByHand(created.id);

  expect(busy.body).toMatchObject({ error: "This automation is already running" });

  // When the object answers at last, a retry of the already recorded delivery recovers the stored
  // body instead of 503: the same session, one turn, and the row settles from its facts.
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

  // The object answers "begun": the id is kept and only the marker goes, whatever the marker's age.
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

  // Back to a run whose object has not reported its end: the row is running and the session's end is
  // still to arrive.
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

  // The facts store, but the settle's commit fails: the stop is not acknowledged, so the object's own
  // resend path keeps the push instead of dropping it.
  const real = await runInDurableObject(owner(), (agent) => {
    const commit = agent["harness"].commit.bind(agent["harness"]);

    agent["harness"].commit = async <T>(work: (tx: Tx) => T | Promise<T>, context: Context) =>
      String(work).includes("settleRunBySession")
        ? await Promise.reject(new Error("the settle's commit failed"))
        : await commit(work, context);

    return commit;
  });

  expect(await owner().sessionFacts(stopped)).toEqual({ stored: true, woke: false });
  expect((await runsOf(automation.id))[0]).toMatchObject({ status: "running" });

  await runInDurableObject(owner(), (agent) => {
    agent["harness"].commit = real;
  });

  // The resend: the facts are already stored, and the settle lands.
  expect(await owner().sessionFacts(stopped)).toEqual({ stored: false, woke: true });
  expect((await runsOf(automation.id))[0]).toMatchObject({ status: "succeeded" });

  // A second identical push finds the row settled, so its settle's pre-read answers before any commit:
  // a commit attempted here would fail the push, and the answer below would say the stop was not
  // acknowledged.
  await runInDurableObject(owner(), (agent) => {
    const commit = agent["harness"].commit.bind(agent["harness"]);

    agent["harness"].commit = async <T>(work: (tx: Tx) => T | Promise<T>, context: Context) =>
      String(work).includes("settleRunBySession")
        ? await Promise.reject(
            new Error("a settled run's repeated push committed its settle again"),
          )
        : await commit(work, context);
  });

  expect(await owner().sessionFacts(stopped)).toEqual({ stored: false, woke: true });
  expect((await runsOf(automation.id))[0]).toMatchObject({ status: "succeeded" });
}, 60_000);

it("never names a session on a row settled in the window between its put and its record", async () => {
  const requests = model(() => answer("Never begun"));

  await switchOn();

  const automation = await create({ name: "Settled between", prompt: "Do the thing" });
  const requestId = crypto.randomUUID();

  // The row is settled inside the very commit that would record the session: the creation passed the
  // "row is running" check, and the row gets its outcome before the id is written.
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

  // The creation is refused, and no session names the run.
  expect((await api(`/automations/${automation.id}/run`, "POST", { requestId })).ok).toBe(false);

  await runInDurableObject(owner(), (agent) => {
    agent["harness"].commit = restore;
  });

  // Nothing began and nothing was published: no model turn, no sidebar row, no marker.
  const [row] = await runsOf(automation.id);

  expect(row).toMatchObject({ status: "failed", error: "settled in between" });
  expect(row?.sessionId).toBeUndefined();
  expect(requests).toEqual([]);
  expect((await owner().sessions()).filter((listed) => listed.title === "Settled between")).toEqual(
    [],
  );
  expect((await keysOf("owner")).filter((key) => key.startsWith("create-open:"))).toEqual([]);

  // What is left is what never naming a session before it exists costs: the `home:`/`session-origin:`
  // records of the id the put minted, which nothing lists. No cleanup record is written for them.
  expect((await keysOf("owner")).filter((key) => key.startsWith("session-origin:"))).toHaveLength(
    1,
  );
}, 60_000);

it("mints one session when two creations of the same run race", async () => {
  const requests = model(() => answer("One turn"));

  await switchOn();

  const automation = await create({ name: "Race", prompt: "Do the thing" });
  const requestId = crypto.randomUUID();

  // The claim, and nothing else: the creator is unavailable, so the row is `running` with no id.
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

  // One minted id: both creations answered it, and the one session it names has its home and its
  // origin record — one each, written by the transaction that minted it.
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

  // The definition gains a server after the run began: the run's scope never widens, and when the
  // object cannot answer at all it answers no server rather than the wider definition.
  expect(
    (
      await api(`/automations/${automation.id}`, "PUT", {
        mcpServers: ["linear", "notion"],
        accessWas: { readOnly: false, mcpServers: ["linear"], repository: null, ref: null },
      })
    ).status,
  ).toBe(200);

  // The run's own copy is what it gets, never the wider definition.
  expect((await owner().ownerMcp(publicId)).scope).toEqual({ allow: ["linear"] });

  await runInDurableObject(stub, (agent) => {
    agent["automationRunServers"] = async () => {
      throw new Error("the object cannot answer");
    };
  });

  expect((await owner().ownerMcp(publicId)).scope).toBe(false);

  // An object built before this method existed: calling it fails the same way.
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

  // The run is past the grace with no id: only its marker could still finish it, and the read of
  // that marker fails. A failed read is not "no marker" — the run stays live, so a second Run Now is
  // refused rather than settling it and starting another.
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

  // The begin admitted the body; the publication did not happen.
  const restore = await crashAt("after-begin");

  expect(
    (await deliverThatMayCrash(created.id, secret, '{"issue":"once"}', "delivery-begun"))?.status ??
      0,
  ).not.toBe(200);

  await restoreCreator(restore);

  const [admitted] = await runsOf(created.id);

  // The turn may already have ended and settled the row from its own facts; what matters is that the
  // id is the same one and the body was admitted once.
  expect(admitted?.sessionId).toHaveLength(16);

  // The sender's retry before the repair: a duplicate, and the body is not submitted again.
  const retried = await deliver(created.id, secret, '{"issue":"once"}', "delivery-begun");

  expect(retried).toEqual({ status: 200, sessionId: admitted?.sessionId });
  expect(requests).toHaveLength(1);

  // A delivery whose key is long enough to make the run's request id longer than 200 characters
  // (`deliveryOf` takes up to 200): `owner` must still find the committed submission, or the repair
  // releases an id whose prompt it admitted and the retry submits the body a second time.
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

  // An object that has the method but does not answer (an RPC fault): the repair releases nothing,
  // settles nothing, leaves the marker — and counts it as unfinished, so the alarm comes back to ask
  // again until the unanswered bound.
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
    // A 400 is a model error no retry or fallback fixes: the turn ends without an answer.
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

  // The app's answer, the status and the error text are the ones a run `owner` hosts leaves.
  expect(own).toEqual(hosted);
  expect(own.row).toEqual({ status: "failed", error: "The run ended without an answer" });
  expect(own.recorded).toBe(true);
}, 90_000);

it("stops a run in its own object exactly as it stops a run hosted in owner", async () => {
  const stopped = async (own: boolean) => {
    // The model never answers: the run is working until the stop arrives.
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

    // The web app's stop: `POST /api/sessions/<id>/abort`, through the Worker route.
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

    // The first turn never answers; every later run does.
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

    // The stopped run no longer holds the automation: the next admission starts its own run.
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

    // The web's Stop after the turn failed settles nothing again, and neither does a push that
    // states a different outcome: the row a run `owner` hosts leaves is the one that stays.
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

/** A model whose answer the test gives: the turn waits until `release`, so a test can lose its end. */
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
      // The crash this covers: the answer is committed and the run ends, but the write that tells
      // `owner` how it ended never lands. Both the hook's write and the task graph's lost-end read
      // are silenced, as they are in the window between them; the restart brings the real ones back.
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
      // Nothing has told `owner`: the row is still running on the end that was never written.
      expect((await runsOf(automation.id))[0]).toMatchObject({ status: "running" });

      await abortAllDurableObjects();

      // Any request starts the object; its start reads the end from what the conversation holds.
      await env.AGENT.getByName(sessionObjectNameOf(publicIdOf(sessionId))).status(1, true);
    }

    await expect
      .poll(async () => (await runsOf(automation.id))[0]?.status, { timeout: 20_000 })
      .toBe("succeeded");

    const [row] = await runsOf(automation.id);

    if (own) {
      // A settled row is not flipped by a later start or a contradictory push.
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

  // The same HTTP answer, status and summary as the run the switch hosts in `owner`.
  expect(own).toEqual(hosted);
  expect(own.row).toEqual({ status: "succeeded", summary: "The summary both sides keep" });
  expect(own.after).toEqual(own.row);
}, 150_000);

/** An object's stub and name for a freshly minted public id, without `owner`'s creation path. */
function objectFor(publicId: string) {
  const name = sessionObjectNameOf(asPublicId(publicId));

  return { name, stub: env.AGENT.getByName(name) };
}

/** A new public id, in the shape the session objects are named with. */
const minted = () => asPublicId(crypto.randomUUID().replaceAll("-", "").slice(0, 16));

/** A run's begin config, for an object called without `owner`'s creation path. */
function runConfig(automationId: string): RunBeginConfig {
  return {
    keepsAskOwner: true,
    start: { spawned: false },
    title: "Old owner",
    run: { automationId, name: "Old owner", trigger: "webhook", mcpServers: [] },
    meta: { createdAt: Date.now() },
  };
}

/** A bare webhook claim with the object's stored copy and a take-over marker, without a creator. */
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

/** A real fall-back hosted run whose object copy is kept because its discard never answers. */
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

  // The object of this build accepted the previous build's shape: no hand-off was written, so no
  // stored copy exists to leak, and the prompt went in through the inline path.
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

  // A repeat of the begin is the same request id: one submission, no second turn.
  expect(await stub.begin(begin)).toEqual({ ok: true, publicId });
}, 60_000);

/** Crash a webhook creation at one step, returning the function that puts the real path back. */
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

    // The delivery is safe once the row records the session: it answers 2xx and a retry still
    // submits nothing. Before that (the adopt step), it answers 503 — but its body is already in the
    // object, and the sender never retrying still leaves the repair able to finish it.
    if (step !== "after-adopt") expect([200, 202]).toContain(delivered?.status);
    else {
      expect(delivered?.status).toBe(503);

      // The row does not name the session yet, so no stored begin may run: the body is admitted only
      // after the normal record-first repair path, never by the failed path.
      expect((await runsOf(created.id))[0]?.sessionId).toBeUndefined();
      expect(requests).toHaveLength(0);
    }

    if (step !== "after-adopt") {
      const before = await runsOf(created.id);
      const id = before[0]?.sessionId;

      const retried = await deliver(created.id, secret, `{"issue":"${token}"}`, delivery);

      expect(retried).toEqual({ status: 200, sessionId: id });
    }

    // No sender retry for the 503 path: the repair alone finishes the creation from the stored copy.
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

  // The stored begin fails after the adoption and record: the body stays in the object with its
  // marker, and no failed path releases it.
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

  // On main an accepted run's task outlives its automation and still submits its prompt; the stored
  // copy is this run's task, so once the release's age bound is past the repair begins it and
  // publishes the session. There is no row left to settle, but the body runs once and the copy and
  // marker are consumed.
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

  // It is published and listed, exactly as the run main's accepted task leaves behind.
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

  // Park the creating path after its marker and before its adopt (finishAutomationRun is called
  // with the plan, before its pre-adopt guard), then let the repair run and release the row.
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

  // The marker exists and the row names no session: the creation is parked before its adopt.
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

  // The repair releases the row: no copy, no submission, past the window and one stall.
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

  // The late creating path gives up before its adopt: the delivery is told to retry, and no copy
  // (and no orphan) is written after the release.
  expect(late).toEqual({ status: 503, error: "This delivery has not run yet; retry it" });
  expect((await keysOf(name)).filter((key) => key.startsWith("pending-begin:"))).toEqual([]);

  // Its retry carries the body and starts the one run it asked for.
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

  // Park the creation after its marker, then let its adopt land 60 s late: still inside the 120 s
  // window, so the copy is stored and the delivery is accepted (the 30 s half is gone).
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

  // The creating path passes its pre-adopt guard inside the window; the object's own adopt then
  // lands past the copy's deadline and refuses the hand-off. The bare row is still owner's to host,
  // exactly as main would, so the delivery is accepted and its body runs here once.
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

  // The hosted row is the run; a retry is the duplicate it is on main, and starts nothing.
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

  // Give the background discard every chance to run; it never answers, and no begin may follow.
  await new Promise((resolve) => setTimeout(resolve, 200));

  expect(
    (await keysOf(sessionObjectNameOf(asPublicId(abandoned)))).filter((key) =>
      key.startsWith("pending-begin:"),
    ),
  ).toHaveLength(1);
  expect((await owner().sessions()).some((row) => row.id === abandoned)).toBe(false);
  expect(requests).toHaveLength(1);

  // The row and automation go away, and a repair runs well past the bound: the marker is already
  // gone, the copy stays unbegun, and the hosted body has still run exactly once.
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

  // SAFETY: the mock has the same signature as the global it replaces.
  const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
    handler: Parameters<typeof setTimeout>[0],
    ms?: number,
    ...args: unknown[]
  ) => {
    return realSetTimeout(handler, ms === RUN_CREATION_STALL_MS ? 0 : ms, ...args);
  }) as typeof setTimeout);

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

  // The recorded id has no copy and no submission: the retry must not be answered as a run.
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

  // The copy the object stored is discarded and its marker is gone: no repair can begin it.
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

  // The recorded id is answered only after its object confirms the copy has begun; the fall-back
  // publishes that session and drops the marker, so the repair has nothing left to begin.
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

  // The row looks like the bare claim the repair is about to read; the hosted task and its body
  // already exist.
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

  // The real fall-back's hosted row and marker cleanup land after the snapshot was read.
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
    const real = agent["automationState"];

    agent["automationState"] = async (id) => {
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
    agent["automationState"] = realRead;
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

  // The fall-back completed and deleted its marker; the copy stays because the discard never
  // answers. The automation (and its row) then goes away.
  expect(await stored("owner", markerKey)).toBeUndefined();
  expect((await api(`/automations/${created.id}`, "DELETE")).status).toBe(200);

  now += RUN_CREATION_WINDOW_MS + RUN_CREATION_STALL_MS + 1_000;

  // The stale snapshot is the bare marker the repair listed before the fall-back. The re-read sees
  // no marker, so the hosted run's copy is never begun.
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

  // The hosted task is main's accepted task: deleting the automation does not stop or rerun it.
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

  // The row is gone with the automation and the object answers "nothing stored, nothing submitted":
  // the marker is released instead of being asked about for ever.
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

  // Park the creation after its marker and before its adopt; the automation is deleted while the
  // delivery is still inside the window, then the creation stores its copy (the deadline is ahead)
  // and the record refuses because the row is gone.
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

  // Inside the window the repair leaves the marker (counted open): the creation's copy must not be
  // released or begun before the bound.
  now += 60_000;

  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 1,
    more: false,
  });

  expect(await stored("owner", marker)).toBe(id);
  expect((await keysOf(name)).filter((key) => key.startsWith("pending-begin:"))).toHaveLength(1);
  expect(requests).toHaveLength(0);

  // Past the window and one stall the repair begins the stored copy and publishes the session, as
  // main runs an accepted task after its automation is deleted.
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

  // A failed document read is not a deletion: the marker stays, counted open, whatever the repair
  // would do with a really gone document.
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

  // Leave the hosted task's conversation and body intact, but make the row look like the bare
  // claim the repair's list saw. The fall-back has already deleted its marker.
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

  // The release path never begins a bare row. The repair's record-first start path is the only
  // caller that may begin the copy, and it would record the row first.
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

  // The hosted-row release also deletes the marker before any object call: a wedged discard cannot
  // delay it.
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

  // Hosted row, crash between (b) and (b2): no `ownedBy` yet; the row is still enough.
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

  // Hosted row with `ownedBy`: delete the marker and never begin the abandoned copy.
  expect(await runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]())).toEqual({
    unfinished: 0,
    more: false,
  });
  expect(await stored("owner", markerKey)).toBeUndefined();
  expect(requests).toHaveLength(1);

  // Row pruned from the history: the hosted conversation remains, so `ownedBy` is still proof.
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

  // The automation deleted: the hosted conversation still exists, so the marker still cannot begin.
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

  // No origin means no age to bound a release: leave it, don't count it, and don't re-arm the
  // alarm for it. Nothing may be released or begun on a marker this build cannot age.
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

  // Hold every stored begin in flight: the row is recorded, the marker is open, and the body's turn
  // has not been submitted yet. A second (the failed path's) call parks too, so the test can look at
  // the row while both are in flight.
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

  // Wait until the row records the session, while the begin is still parked.
  await expect
    .poll(async () => (await runsOf(created.id))[0]?.sessionId, { timeout: 10_000 })
    .toBeDefined();

  const [row] = await runsOf(created.id);
  const id = row?.sessionId;

  if (id === undefined) throw new Error("the row recorded no session");

  // The failed path finds a creation that can still begin: it must not release the id, settle the
  // row, or drop the marker. (On cb5617c this returned "released" and deleted the id.) It parks on
  // the same stored begin, so it is started without awaiting.
  const releasing = runInDurableObject(owner(), (agent) =>
    agent["releaseRun"](created.id, `webhook:${delivery}`),
  );

  await expect.poll(() => parkedCalls, { timeout: 10_000 }).toBe(2);

  expect((await runsOf(created.id))[0]).toMatchObject({ status: "running", sessionId: id });
  expect(await stored("owner", marker)).toBe(id);

  // The stored copy has the rendered prompt (the delivery's body is part of it) and no secret: the
  // automation's webhook secret is never in the run's object.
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

  // The first no-progress pass leaves the 30 s arm; each completed pass doubles it, capped at 15
  // minutes after six completed passes. The fake clock is the code's own alarm time.
  const delays = [30_000, 60_000, 120_000, 240_000, 480_000, 900_000];

  for (const delay of delays) {
    const next = await due(now);

    expect(next.at).toBe(now + delay);

    now += delay;
  }

  // A seventh pass at the cap keeps the cap and logs the marker once, not every pass.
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

  // The first alarm's full page is still unfinished when the short last page runs in the next
  // alarm: the count must survive the web sweep's `more` and the alarm's re-arm.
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

  // Reach the cap on the run marker alone.
  for (let pass = 0; pass < 6; pass += 1) {
    const next = await due(now);

    now = next.at ?? now + 900_000;
  }

  // A web creation is a different open creation: it must be repaired on main's 30 s cadence even
  // while the run marker's sequence is at the 15 min cap, and it resets that sequence.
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

  // A hosted row is progress: its marker is deleted, the stuck marker stays open, and the next arm
  // returns to 30 s with the sequence reset.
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

  // The same two tracker calls, from a run `owner` hosts with the switch off, cost the same.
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
