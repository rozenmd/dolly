import { env } from "cloudflare:workers";
import {
  SELF,
  abortAllDurableObjects,
  reset,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { sessionObjectNameOf } from "./session-id";
import { GitHubThreads } from "../src/github-inbox";
import { SlackThreads } from "../src/slack-inbox";
import { Agent, type AdoptInput } from "../src/agent";
import type { SelfQueryRequest } from "../src/self-query";

const ACCESS = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const REFRESH = "test-refresh";

const MODEL = "gpt-6-luna";

const REPOSITORY = "example/parity";

const TARGET_LINE = "A line only this parity test delivers";

const owner = () => env.AGENT.getByName("owner");

const object = (publicId: string) => env.AGENT.getByName(sessionObjectNameOf(publicId));

function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

function adoptedConversation(publicId: string) {
  return runInDurableObject(object(publicId), (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${publicId} adopted no conversation`);

    return adopted.conversation;
  });
}

async function transcriptOf(name: string, id: string) {
  return (await env.AGENT.getByName(name).transcript(id)) ?? "";
}

async function occurrences(name: string, id: string, needle: string) {
  return (await transcriptOf(name, id)).split(needle).length - 1;
}

function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_parity",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_parity", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_parity",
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

function model(reply: () => Response = () => answer("Done")) {
  const requests: string[] = [];

  mockFetch(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.origin !== "https://chatgpt.com" && url.origin !== "https://api.openai.com")
      throw new Error(`Unexpected request ${request.method} ${url.href}`);

    requests.push(await request.text());

    return reply();
  });

  return requests;
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const api = (path: string, method = "GET", body?: Json) =>
  SELF.fetch(`https://worker/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

async function connect() {
  await signIn();
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access: ACCESS,
      refresh: REFRESH,
      expires: Date.now() + 30 * 86_400_000,
    });
  });
}

async function create(body: { [key: string]: Json }) {
  const response = await api("/automations", "POST", body);

  expect(response.status).toBe(201);

  return await response.json<{ id: string; name: string; webhookPath?: string }>();
}

async function runByHand(id: string) {
  const response = await api(`/automations/${id}/run`, "POST", {
    requestId: crypto.randomUUID(),
  });

  const body = await response.json<{ sessionId?: string; duplicate?: boolean; error?: string }>();

  return { status: response.status, body };
}

async function runsOf(id: string) {
  const response = await api(`/automations/${id}`);

  expect(response.status).toBe(200);

  const view = await response.json<{
    runs: { status: string; sessionId?: string; trigger?: string; summary?: string }[];
  }>();

  return view.runs;
}

function secretOf(webhookPath: string | undefined) {
  const secret = new URL(`https://ingress${webhookPath ?? ""}`).searchParams.get("secret");

  if (secret === null) throw new Error("the automation has no webhook secret");

  return secret;
}

type StartedRun = {
  automationId: string;
                                                                                              
  id: string;
                                                                               
  conversation: ConversationId;
                                                             
  host: string;
};

async function startRun(
  kind: "hosted" | "own",
  options: { name?: string; readOnly?: boolean } = {},
): Promise<StartedRun> {
  if (kind === "own") await owner().setSessionObjects(false, undefined, { automation: true });
  else await owner().setSessionObjects(false);

  const automation = await create({
    name: options.name ?? (kind === "own" ? "Own parity run" : "Hosted parity run"),
    prompt: options.readOnly === true ? "Read the repository" : "Do the thing",
    ...(options.readOnly === true && {
      readOnly: true,
      workspace: { repository: REPOSITORY },
    }),
  });

  const { status, body } = await runByHand(automation.id);

  expect(status).toBe(202);

  if (body.sessionId === undefined) throw new Error("the run answered no session");

  await expect.poll(async () => (await runsOf(automation.id))[0]?.status).toBe("succeeded");

  if (kind === "own")
    return {
      automationId: automation.id,
      id: body.sessionId,
      conversation: await adoptedConversation(body.sessionId),
      host: sessionObjectNameOf(body.sessionId),
    };

  // SAFETY: `runByHand` answered a run `owner` hosts, whose session id is the conversation id the
  // document was created with (automations.ts's hosted creation); the API shapes it as a decimal.
  return {
    automationId: automation.id,
    id: body.sessionId,
    conversation: Number(body.sessionId) as ConversationId,
    host: "owner",
  };
}

async function hostedWebSession(workspace?: { repository: string }) {
  await owner().setSessionObjects(false);

  const created = await owner().createSession(workspace === undefined ? {} : { workspace });

  if (!("id" in created)) throw new Error(`owner refused the start: ${JSON.stringify(created)}`);

  const conversation = await stored<ConversationId>("owner", `session:${created.id}`);

  if (conversation === undefined) throw new Error(`owner hosts no session ${created.id}`);

  return { publicId: created.id, conversation };
}

async function webSessionInObject() {
  await owner().setSessionObjects(false, undefined, { web: true });

  const created = await owner().createWebSession({ model: MODEL, requestId: crypto.randomUUID() });

  if ("error" in created) throw new Error(`the web creation was refused: ${created.error}`);

  return created.publicId;
}

async function workerInObject(parentPublicId: string) {
  await owner().setSessionObjects(true);

  const spawned = await owner().spawnChild(parentPublicId, {
    content: "Do the worker's thing",
    requestId: crypto.randomUUID(),
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned.id;
}

function sendIn(
  name: string,
  caller: ConversationId,
  input: { id: string; message: string; deliveryId: string },
) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) =>
    Effect.runPromise(agent["coordination"].send(caller, input)),
  );
}

function statusIn(name: string, caller: ConversationId, id: string) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) =>
    Effect.runPromise(agent["coordination"].status(caller, id)),
  );
}

function waitIn(name: string, waiter: ConversationId, id: string) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) =>
    agent["ciWaiter"].waitFor(
      waiter,
      { kind: "session_turn" as const, session_id: id },
      BACKGROUND_CONTEXT,
    ),
  );
}

function readIn(name: string, caller: ConversationId, request: SelfQueryRequest) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) =>
    agent["answerSelfQuery"](request, caller),
  );
}

const notReachable = (id: string) => `\`${id}\` is not a task this session spawned or its parent.`;

const unknownSession = (id: string) => `No task/session with id \`${id}\`.`;

const SESSIONS_DENIED =
  "Session history is only available to sessions started from the Dolly web app (and automatic pull request reviews), not to GitHub or Slack conversations, because their threads can be read by people other than the owner.";

beforeEach(async () => {
  await reset();
  await connect();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("lets a run in its own object read sessions with the dolly tool, as a run owner hosts does", async () => {
  model();

  const hosted = await startRun("hosted", { name: "Reader" });
  const own = await startRun("own", { name: "Reader" });

  const target = await hostedWebSession();
  const objectSender = await webSessionInObject();

  expect(
    await sendIn(sessionObjectNameOf(objectSender), await adoptedConversation(objectSender), {
      id: target.publicId,
      message: TARGET_LINE,
      deliveryId: "tool:parity-read",
    }),
  ).toMatchObject({ ok: true });

  await expect
    .poll(async () => occurrences("owner", String(target.conversation), TARGET_LINE))
    .toBe(1);

  const requests: SelfQueryRequest[] = [
    { action: "read_session", session: target.publicId },
    { action: "list_sessions", kind: "work" },
    { action: "search_sessions", query: TARGET_LINE, session: target.publicId },
  ];

  for (const request of requests) {
    const fromHosted = await readIn(hosted.host, hosted.conversation, request);
    const fromOwn = await readIn(own.host, own.conversation, request);

    expect(fromHosted).toMatchObject({ ok: true });
    expect(fromOwn).toMatchObject({ ok: true });

    expect(fromOwn).toEqual(fromHosted);
  }

  const hostedReadOnly = await startRun("hosted", { name: "Reviewer", readOnly: true });
  const ownReadOnly = await startRun("own", { name: "Reviewer", readOnly: true });

  for (const request of requests) {
    const fromHosted = await readIn(hostedReadOnly.host, hostedReadOnly.conversation, request);
    const fromOwn = await readIn(ownReadOnly.host, ownReadOnly.conversation, request);

    expect(fromHosted).toMatchObject({ ok: true });
    expect(fromOwn).toEqual(fromHosted);
  }
}, 240_000);

it("lets a run in its own object message outside its family, as a run owner hosts does", async () => {
  model();

  const hosted = await startRun("hosted");
  const own = await startRun("own");

  const hostedTarget = await hostedWebSession();
  const ownTarget = await hostedWebSession();

  const hostedReceipt = await sendIn(hosted.host, hosted.conversation, {
    id: hostedTarget.publicId,
    message: "Hosted run says hello",
    deliveryId: "tool:1",
  });

  const ownReceipt = await sendIn(own.host, own.conversation, {
    id: ownTarget.publicId,
    message: "Own-object run says hello",
    deliveryId: "tool:1",
  });

  expect(hostedReceipt).toMatchObject({ ok: true, status: "started" });
  expect(ownReceipt).toEqual(hostedReceipt);

  await expect
    .poll(async () =>
      occurrences("owner", String(hostedTarget.conversation), "Hosted run says hello"),
    )
    .toBe(1);
  await expect
    .poll(async () =>
      occurrences("owner", String(ownTarget.conversation), "Own-object run says hello"),
    )
    .toBe(1);

  const hostedReadOnly = await startRun("hosted", { readOnly: true });
  const ownReadOnly = await startRun("own", { readOnly: true });
  const stranger = await webSessionInObject();
  const other = await webSessionInObject();

  expect(
    await sendIn(hostedReadOnly.host, hostedReadOnly.conversation, {
      id: stranger,
      message: "A read-only run must not reach this",
      deliveryId: "tool:read-only",
    }),
  ).toEqual({ ok: false, error: unknownSession(stranger) });

  expect(
    await sendIn(ownReadOnly.host, ownReadOnly.conversation, {
      id: other,
      message: "A read-only run must not reach this",
      deliveryId: "tool:read-only",
    }),
  ).toEqual({ ok: false, error: unknownSession(other) });
}, 240_000);

it("lets a session outside its family message a run in its own object, as it messages a run owner hosts", async () => {
  model();

  const hosted = await startRun("hosted");
  const own = await startRun("own");

  const hostedSender = await hostedWebSession();

  const toHosted = await sendIn("owner", hostedSender.conversation, {
    id: hosted.id,
    message: `Hosted target: ${TARGET_LINE}`,
    deliveryId: "tool:homed-target",
  });

  const toOwn = await sendIn("owner", hostedSender.conversation, {
    id: own.id,
    message: `Own target: ${TARGET_LINE}`,
    deliveryId: "tool:homed-target",
  });

  expect(toHosted).toMatchObject({ ok: true });
  expect(toOwn).toMatchObject({ ok: true });

  const notice = `[Message from session ${String(hostedSender.conversation)}]`;

  await expect.poll(async () => occurrences("owner", String(hosted.conversation), notice)).toBe(1);
  await expect.poll(async () => occurrences(own.host, own.id, notice)).toBe(1);

  const objectSender = await webSessionInObject();
  const senderConversation = await adoptedConversation(objectSender);

  const fromObjectToHosted = await sendIn(sessionObjectNameOf(objectSender), senderConversation, {
    id: hosted.id,
    message: `Object sender to hosted: ${TARGET_LINE}`,
    deliveryId: "tool:deliver-from",
  });

  const fromObjectToOwn = await sendIn(sessionObjectNameOf(objectSender), senderConversation, {
    id: own.id,
    message: `Object sender to own: ${TARGET_LINE}`,
    deliveryId: "tool:deliver-from",
  });

  expect(fromObjectToHosted).toMatchObject({ ok: true, status: "started" });
  expect(fromObjectToOwn).toEqual(fromObjectToHosted);

  const hostedReadOnly = await startRun("hosted", { readOnly: true });
  const ownReadOnly = await startRun("own", { readOnly: true });

  const toHostedReadOnly = await sendIn(sessionObjectNameOf(objectSender), senderConversation, {
    id: hostedReadOnly.id,
    message: `To hosted read-only: ${TARGET_LINE}`,
    deliveryId: "tool:read-only-target",
  });

  const toOwnReadOnly = await sendIn(sessionObjectNameOf(objectSender), senderConversation, {
    id: ownReadOnly.id,
    message: `To own read-only: ${TARGET_LINE}`,
    deliveryId: "tool:read-only-target",
  });

  expect(toHostedReadOnly).toMatchObject({ ok: true });
  expect(toOwnReadOnly).toEqual(toHostedReadOnly);
}, 300_000);

it("lets a run in its own object read a status and wait outside its family, as a run owner hosts does", async () => {
  model();

  const hosted = await startRun("hosted");
  const own = await startRun("own");
  const target = await webSessionInObject();

  const fromHosted = await statusIn(hosted.host, hosted.conversation, target);
  const fromOwn = await statusIn(own.host, own.conversation, target);

  if (!fromHosted.ok) throw new Error(`the hosted run's status was refused: ${fromHosted.error}`);

  expect(fromHosted.text).toContain(`Task \`${target}\` — *done* (idle)`);
  expect(fromOwn).toEqual(fromHosted);

  const hostedWait = await waitIn(hosted.host, hosted.conversation, target);
  const ownWait = await waitIn(own.host, own.conversation, target);

  if (!("id" in hostedWait))
    throw new Error(`the hosted wait was refused: ${JSON.stringify(hostedWait)}`);

  if (!("id" in ownWait)) throw new Error(`the own wait was refused: ${JSON.stringify(ownWait)}`);

  const alike = (answer: Awaited<ReturnType<typeof waitIn>>) =>
    JSON.stringify({ ...answer, id: "<wait>", timeout: "<timeout>" });

  expect(alike(ownWait)).toEqual(alike(hostedWait));
  expect(hostedWait.waiting_on).toBe(`session ${target}'s turn`);

  const hostedReadOnly = await startRun("hosted", { readOnly: true });
  const ownReadOnly = await startRun("own", { readOnly: true });

  expect(await statusIn(hostedReadOnly.host, hostedReadOnly.conversation, target)).toEqual({
    ok: false,
    error: notReachable(target),
  });
  expect(await statusIn(ownReadOnly.host, ownReadOnly.conversation, target)).toEqual({
    ok: false,
    error: notReachable(target),
  });

  expect(await waitIn(hostedReadOnly.host, hostedReadOnly.conversation, target)).toEqual({
    error: notReachable(target),
  });
  expect(await waitIn(ownReadOnly.host, ownReadOnly.conversation, target)).toEqual({
    error: notReachable(target),
  });
}, 300_000);

async function rootedSessions() {
  model();

  const github = await hostedWebSession({ repository: REPOSITORY });

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      (await tx.doc(GitHubThreads)).threads["octo/app#1"] = {
        id: github.conversation,
        events: {},
      };
    }, BACKGROUND_CONTEXT);
  });

  const slack = await hostedWebSession({ repository: REPOSITORY });

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      (await tx.doc(SlackThreads)).threads["C0123:1700000000.000100"] = {
        id: slack.conversation,
        events: {},
      };
    }, BACKGROUND_CONTEXT);
  });

  const web = await hostedWebSession();
  const githubWorker = await workerInObject(github.publicId);
  const slackWorker = await workerInObject(slack.publicId);
  const webWorker = await workerInObject(web.publicId);

  return { githubWorker, slackWorker, webWorker };
}

async function sendAsWorker(sender: string, id: string) {
  return await sendIn(sessionObjectNameOf(sender), await adoptedConversation(sender), {
    id,
    message: "A rooted worker must not reach this",
    deliveryId: `tool:rooted:${id}`,
  });
}

it("keeps GitHub-, Slack- and worker-origin sessions unchanged for the dolly reads", async () => {
  const { githubWorker, slackWorker, webWorker } = await rootedSessions();

  const request = { action: "list_sessions" } as const;

  expect(await owner().selfQueryFor({ caller: githubWorker, request })).toEqual({
    ok: false,
    error: SESSIONS_DENIED,
  });
  expect(await owner().selfQueryFor({ caller: slackWorker, request })).toEqual({
    ok: false,
    error: SESSIONS_DENIED,
  });

  expect(await owner().selfQueryFor({ caller: webWorker, request })).toMatchObject({ ok: true });
}, 240_000);

it("keeps GitHub-, Slack- and worker-origin sessions unchanged as message senders", async () => {
  const { githubWorker, slackWorker, webWorker } = await rootedSessions();

  const stranger = await webSessionInObject();

  expect(await sendAsWorker(githubWorker, stranger)).toEqual({
    ok: false,
    error: unknownSession(stranger),
  });
  expect(await sendAsWorker(slackWorker, stranger)).toEqual({
    ok: false,
    error: unknownSession(stranger),
  });

  expect(await sendAsWorker(webWorker, stranger)).toMatchObject({ ok: true });
}, 240_000);

it("keeps GitHub-, Slack- and worker-origin sessions unchanged as message targets", async () => {
  const { githubWorker, slackWorker, webWorker } = await rootedSessions();

  const sender = await hostedWebSession();

  const deliver = (target: string) =>
    sendIn("owner", sender.conversation, {
      id: target,
      message: "A stranger must not reach this worker",
      deliveryId: `tool:target:${target}`,
    });

  expect(await deliver(githubWorker)).toEqual({ ok: false, error: unknownSession(githubWorker) });
  expect(await deliver(slackWorker)).toEqual({ ok: false, error: unknownSession(slackWorker) });
  expect(await deliver(webWorker)).toEqual({ ok: false, error: unknownSession(webWorker) });
}, 240_000);

it("keeps GitHub-, Slack- and worker-origin sessions unchanged for a status and a wait", async () => {
  const { githubWorker, slackWorker, webWorker } = await rootedSessions();

  const target = await webSessionInObject();

  for (const caller of [githubWorker, slackWorker])
    expect(
      await statusIn(sessionObjectNameOf(caller), await adoptedConversation(caller), target),
    ).toEqual({ ok: false, error: notReachable(target) });

  expect(
    await statusIn(sessionObjectNameOf(webWorker), await adoptedConversation(webWorker), target),
  ).toMatchObject({ ok: true });

  for (const caller of [githubWorker, slackWorker])
    expect(
      await waitIn(sessionObjectNameOf(caller), await adoptedConversation(caller), target),
    ).toEqual({ error: notReachable(target) });
}, 240_000);

it("starts a run of every kind the same way for permissions: the trigger changes nothing", async () => {
  const requests = model();

  const target = await webSessionInObject();

  await owner().setSessionObjects(false, undefined, { automation: true });

  const start = Date.UTC(2031, 6, 1, 6, 0);

  vi.spyOn(Date, "now").mockImplementation(() => start);

  await connect();

  const scheduled = await create({
    name: "Scheduled parity",
    prompt: "List stale pull requests",
    schedule: "0 9 * * *",
    timeZone: "UTC",
  });

  vi.spyOn(Date, "now").mockImplementation(() => Date.UTC(2031, 6, 1, 9, 0, 30));

  await runDurableObjectAlarm(owner());

  const hooked = await create({ name: "Webhook parity", prompt: "Triage", webhook: true });

  expect(
    await owner().automationWebhook(
      hooked.id,
      secretOf(hooked.webhookPath),
      '{"issue":"Login fails"}',
      "delivery-parity",
    ),
  ).toMatchObject({ status: 202 });

  const manual = await startRun("own", { name: "Manual parity" });

  for (const id of [scheduled.id, hooked.id])
    await expect.poll(async () => (await runsOf(id))[0]?.status).toBe("succeeded");

  const runs = [
    (await runsOf(scheduled.id))[0],
    (await runsOf(hooked.id))[0],
    (await runsOf(manual.automationId))[0],
  ];

  expect(requests).toHaveLength(3);

  for (const run of runs) {
    expect(run?.sessionId).toHaveLength(16);

    const sessionId = run?.sessionId ?? "";

    expect(
      await owner().selfQueryFor({ caller: sessionId, request: { action: "list_sessions" } }),
    ).toMatchObject({ ok: true });
    expect(await owner().statusFrom(sessionId, target, 5)).toMatchObject({
      status: { state: "idle" },
    });
  }

  expect(runs[0]?.trigger).toBe("schedule");
  expect(runs[1]?.trigger).toBe("webhook");
  expect(runs[2]?.trigger).toBe("manual");
}, 300_000);

it("a fall-back hosted webhook run is a main-hosted run: settle, history, permissions", async () => {
  const requests = model(() => answer("Parity fallback"));

  await connect();

  await owner().setSessionObjects(false);

  const hosted = await create({ name: "Hosted parity fallback", prompt: "Triage", webhook: true });

  const hostedAnswer = await owner().automationWebhook(
    hosted.id,
    secretOf(hosted.webhookPath),
    '{"issue":"parity fallback"}',
    "delivery-parity-hosted",
  );

  expect(hostedAnswer.status).toBe(202);

  await expect.poll(async () => (await runsOf(hosted.id))[0]?.status).toBe("succeeded");

  const hostedRun = (await runsOf(hosted.id))[0];

  await owner().setSessionObjects(false, undefined, { automation: true });

  const own = await create({ name: "Object parity fallback", prompt: "Triage", webhook: true });

  const unreachable = vi.spyOn(Agent.prototype, "adopt").mockImplementation(function (
    this: Agent,
    _input: AdoptInput,
  ) {
    throw new Error("the session object is unreachable");
  });

  const fallbackAnswer = await owner().automationWebhook(
    own.id,
    secretOf(own.webhookPath),
    '{"issue":"parity fallback"}',
    "delivery-parity-fallback",
  );

  unreachable.mockRestore();

  expect(fallbackAnswer.status).toBe(202);

  await expect.poll(async () => (await runsOf(own.id))[0]?.status).toBe("succeeded");

  const fallbackRun = (await runsOf(own.id))[0];

  expect(fallbackRun).toMatchObject({
    status: "succeeded",
    trigger: "webhook",
    summary: hostedRun?.summary,
  });
  expect(fallbackRun?.sessionId).toMatch(/^\d+$/);

  expect(await runsOf(hosted.id)).toHaveLength(1);
  expect(await runsOf(own.id)).toHaveLength(1);
  expect(requests).toHaveLength(2);
}, 300_000);

function countStorage() {
  return runInDurableObject(owner(), (agent, state) => {
    const prototype = Object.getPrototypeOf(state.storage);
    const sql = Object.getPrototypeOf(state.storage.sql);
    const harness = Object.getPrototypeOf(agent["harness"]);

    const spies = {
      get: vi.spyOn(prototype, "get"),
      put: vi.spyOn(prototype, "put"),
      delete: vi.spyOn(prototype, "delete"),
      list: vi.spyOn(prototype, "list"),
      transaction: vi.spyOn(prototype, "transaction"),
      exec: vi.spyOn(sql, "exec"),

      snapshot: vi.spyOn(harness, "snapshot"),
      commit: vi.spyOn(harness, "commit"),
    };

    resetCounts(spies);

    return spies;
  });
}

type StorageSpies = Awaited<ReturnType<typeof countStorage>>;

function resetCounts(spies: StorageSpies) {
  for (const spy of Object.values(spies)) spy.mockClear();
}

const ListOptions = Schema.Struct({ prefix: Schema.String });

const KeysArgument = Schema.Union([
  Schema.String,
  Schema.Array(Schema.String),
  ListOptions,
  Schema.Record(Schema.String, Schema.Unknown),
]);

function recordName(key: string): string {
  const split = key.indexOf(":");

  return split === -1 ? key : `${key.slice(0, split)}:*`;
}

function keysOfCall(args: readonly unknown[]): string[] {
  const first = Option.getOrUndefined(Schema.decodeUnknownOption(KeysArgument)(args[0]));

  if (first === undefined) return [];

  if (Schema.is(Schema.String)(first)) return [first];

  if (Schema.is(ListOptions)(first)) return [`list:${first.prefix}`];

  return Array.isArray(first) ? first : Object.keys(first);
}

function counted(spies: StorageSpies) {
  return {
    get: spies.get.mock.calls.length,
    put: spies.put.mock.calls.length,
    delete: spies.delete.mock.calls.length,
    list: spies.list.mock.calls.length,
    transaction: spies.transaction.mock.calls.length,
    exec: spies.exec.mock.calls.length,
    snapshot: spies.snapshot.mock.calls.length,
    commit: spies.commit.mock.calls.length,
    keys: spies.get.mock.calls.flatMap(keysOfCall).map(recordName),
  };
}

function counters(counts: ReturnType<typeof counted>) {
  const { get, put, delete: deleted, list, transaction, exec, snapshot, commit } = counts;

  return { get, put, delete: deleted, list, transaction, exec, snapshot, commit };
}

type MeasuredAnswer = string | number | boolean | null | undefined | object;

async function measure<T>(spies: StorageSpies, action: () => Promise<T>) {
  resetCounts(spies);

  const result = await action();

  return { result, counts: counted(spies) };
}

it("adds no storage operation and no call between objects to a non-run session on a widened path", async () => {
  model();

  const runHosted = await startRun("hosted");
  const runObject = await startRun("own");
  const webObject = await webSessionInObject();
  const target = await webSessionInObject();
  const otherTarget = await webSessionInObject();
  const hostedTarget = await hostedWebSession();

  const calls = {
    selfQueryFor: vi.spyOn(Agent.prototype, "selfQueryFor"),
    statusFrom: vi.spyOn(Agent.prototype, "statusFrom"),
    waitFrom: vi.spyOn(Agent.prototype, "waitFrom"),
    deliverFrom: vi.spyOn(Agent.prototype, "deliverFrom"),
    deliver: vi.spyOn(Agent.prototype, "deliver"),
  };

  const spies = await countStorage();

  const callCounts = () =>
    Object.fromEntries(Object.entries(calls).map(([name, spy]) => [name, spy.mock.calls.length]));

  const resetCalls = () => {
    for (const spy of Object.values(calls)) spy.mockClear();
  };

  const both = async (
    web: () => Promise<MeasuredAnswer>,
    automation: () => Promise<MeasuredAnswer>,
  ) => {
                                                                                               
    await web();
    await automation();
    resetCalls();

    const fromWeb = await measure(spies, web);
    const webCalls = callCounts();
    resetCalls();

    const fromAutomation = await measure(spies, automation);
    const automationCalls = callCounts();

    return { fromWeb, fromAutomation, webCalls, automationCalls };
  };

  const parity = (pair: Awaited<ReturnType<typeof both>>) => {
    expect(counters(pair.fromAutomation.counts)).toEqual(counters(pair.fromWeb.counts));
    expect(pair.webCalls).toEqual(pair.automationCalls);
  };

  const homes = await both(
    () => runInDurableObject(owner(), (agent) => agent["homedTarget"](target)),
    () => runInDurableObject(owner(), (agent) => agent["homedTarget"](runObject.id)),
  );

  expect(homes.fromWeb.result).toBe(target);
  expect(homes.fromAutomation.result).toBe(runObject.id);
  parity(homes);

  expect(homes.fromWeb.counts.keys).toEqual(["home:*", "child-parent:*", "session-origin:*"]);

  expect(counters(homes.fromWeb.counts)).toEqual({
    get: 1,
    put: 0,
    delete: 0,
    list: 0,
    transaction: 0,
    exec: 0,
    snapshot: 0,
    commit: 0,
  });

  const statuses = await both(
    async () => await owner().statusFrom(webObject, target, 5),
    async () => await owner().statusFrom(runObject.id, target, 5),
  );

  expect(statuses.fromWeb.result).toMatchObject({ status: { state: "idle" } });
  expect(statuses.fromAutomation.result).toEqual(statuses.fromWeb.result);
  parity(statuses);

  expect(counters(statuses.fromWeb.counts)).toEqual({
    get: 5,
    put: 0,
    delete: 0,
    list: 0,
    transaction: 0,
    exec: 13,
    snapshot: 1,
    commit: 1,
  });

  const deliver = vi
    .spyOn(Agent.prototype, "deliver")
    .mockImplementation(async () => ({ ok: true, status: "started" }));

  const targets = await both(
    async () =>
      await owner().deliverFrom(webObject, target, {
        requestId: crypto.randomUUID(),
        content: "Hi",
      }),
    async () =>
      await owner().deliverFrom(webObject, runObject.id, {
        requestId: crypto.randomUUID(),
        content: "Hi",
      }),
  );

  expect(targets.fromWeb.result).toMatchObject({ ok: true });
  expect(targets.fromAutomation.result).toMatchObject({ ok: true });
  parity(targets);

  expect(counters(targets.fromWeb.counts)).toEqual({
    get: 5,
    put: 0,
    delete: 0,
    list: 0,
    transaction: 0,
    exec: 1,
    snapshot: 0,
    commit: 0,
  });

  const senders = await both(
    async () =>
      await owner().deliverFrom(webObject, otherTarget, {
        requestId: crypto.randomUUID(),
        content: "Hi",
      }),
    async () =>
      await owner().deliverFrom(runObject.id, otherTarget, {
        requestId: crypto.randomUUID(),
        content: "Hi",
      }),
  );

  expect(senders.fromWeb.result).toMatchObject({ ok: true });
  expect(senders.fromAutomation.result).toMatchObject({ ok: true });
  parity(senders);

  expect(counters(senders.fromWeb.counts)).toEqual({
    get: 5,
    put: 0,
    delete: 0,
    list: 0,
    transaction: 0,
    exec: 1,
    snapshot: 0,
    commit: 0,
  });

  deliver.mockRestore();

  const reads = await both(
    async () =>
      await owner().selfQueryFor({ caller: webObject, request: { action: "list_sessions" } }),
    async () =>
      await owner().selfQueryFor({ caller: runObject.id, request: { action: "list_sessions" } }),
  );

  expect(reads.fromWeb.result).toMatchObject({ ok: true });
  expect(reads.fromAutomation.result).toMatchObject({ ok: true });
  parity(reads);

  expect(counters(reads.fromWeb.counts)).toEqual({
    get: 12,
    put: 0,
    delete: 0,
    list: 1,
    transaction: 0,
    exec: 44,
    snapshot: 15,
    commit: 5,
  });

  const hostedReads = await both(
    async () =>
      await runInDurableObject(owner(), (agent) =>
        agent["answerSelfQuery"]({ action: "list_sessions" }, hostedTarget.conversation),
      ),
    async () =>
      await runInDurableObject(owner(), (agent) =>
        agent["answerSelfQuery"]({ action: "list_sessions" }, runHosted.conversation),
      ),
  );

  expect(hostedReads.fromWeb.result).toMatchObject({ ok: true });
  expect(hostedReads.fromAutomation.result).toMatchObject({ ok: true });
  parity(hostedReads);

  expect(counters(hostedReads.fromWeb.counts)).toEqual({
    get: 10,
    put: 0,
    delete: 0,
    list: 1,
    transaction: 0,
    exec: 46,
    snapshot: 17,
    commit: 6,
  });

  await owner().setSessionObjects(false);

  const deliverOff = vi
    .spyOn(Agent.prototype, "deliver")
    .mockImplementation(async () => ({ ok: true, status: "started" }));

  const off = {
    selfQueryFor: await measure(
      spies,
      async () =>
        await owner().selfQueryFor({ caller: webObject, request: { action: "list_sessions" } }),
    ),
    statusFrom: await measure(spies, async () => await owner().statusFrom(webObject, target, 5)),
    deliverFrom: await measure(
      spies,
      async () =>
        await owner().deliverFrom(webObject, target, {
          requestId: crypto.randomUUID(),
          content: "Hi",
        }),
    ),
  };

  deliverOff.mockRestore();

  expect(counters(off.statusFrom.counts)).toEqual(counters(statuses.fromWeb.counts));
  expect(counters(off.deliverFrom.counts)).toEqual(counters(targets.fromWeb.counts));
  expect(counters(off.selfQueryFor.counts)).toEqual(counters(reads.fromWeb.counts));

  const github = await hostedWebSession({ repository: REPOSITORY });

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      (await tx.doc(GitHubThreads)).threads["octo/app#9"] = {
        id: github.conversation,
        events: {},
      };
    }, BACKGROUND_CONTEXT);
  });

  const githubWorker = await workerInObject(github.publicId);

  resetCounts(spies);
  expect(await owner().statusFrom(githubWorker, target, 5)).toEqual({
    error: notReachable(target),
  });
  const githubCounts = counted(spies);

  expect(counters(githubCounts).get).toBeLessThanOrEqual(counters(statuses.fromWeb.counts).get);
  expect(githubCounts.put + githubCounts.delete).toBe(0);
}, 300_000);
