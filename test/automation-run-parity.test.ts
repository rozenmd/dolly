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

/**
 * What a run of an automation in an object of its own may do, against what a run `owner` hosts may
 * do on main.
 *
 * On main a run `owner` hosts is an ownerless conversation with no GitHub or Slack thread, so
 * `sessionOrigin` answers `{kind:"web"}` for it, and that one fact decides all four permissions:
 *
 * | action                                      | writable run | read-only run                   |
 * | ------------------------------------------- | ------------ | ------------------------------- |
 * | `dolly` reads (`list/read/search_sessions`) | allowed      | allowed (`dolly` is read-only)  |
 * | `send_to_session` outside its family        | allowed      | refused (family only)           |
 * | being messaged by a non-family session      | allowed      | allowed (the target's own flag) |
 * | `task_status` / `wait_for` outside family   | allowed      | refused (family only)           |
 *
 * This file drives each of the four twice: from a run `owner` hosts, through the path a hosted run
 * really uses (`answerSelfQuery`, `Coordination.send`, `Coordination.status`, `ciWaiter.waitFor`),
 * and from a run in an object of its own, through the path its object really uses (`selfQueryFor`,
 * `deliverFrom`, `statusFrom`, `waitFrom`, `homedTarget`). Every test asserts the positive outcome —
 * the listed session, the delivered message, the status text — so a refusal on either side fails it,
 * and the two answers' text is compared rather than two refusals.
 *
 * The start kind (by hand, schedule, webhook) is not a permission input: every trigger records the
 * same run and leaves the readers the same records. One test starts one of each and asserts the same
 * answer, so that stays true.
 *
 * Real Durable Objects, real storage and real RPC throughout; the model is the fake provider, and
 * nothing here contacts a provider, a container or GitHub.
 */

/** What every seeded credential carries: a JWT with an account id and a far-future expiry. */
const ACCESS = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** The refresh token the seeded credential carries; no test here needs a refresh. */
const REFRESH = "test-refresh";

/** An OpenAI catalogue model, so a run's own model calls go through the fake provider. */
const MODEL = "gpt-6-luna";

/** The repository a read-only automation reads: a made-up name, never resolved by a run here. */
const REPOSITORY = "example/parity";

/** A distinctive line a delivered message carries into the target's transcript. */
const TARGET_LINE = "A line only this parity test delivers";

const owner = () => env.AGENT.getByName("owner");

/** The object that hosts a session: its home, named by the public id `owner` minted. */
const object = (publicId: string) => env.AGENT.getByName(sessionObjectNameOf(publicId));

/** One value in one object's key-value storage. */
function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

/** The conversation a session object adopted: the id its own transcripts are keyed by. */
function adoptedConversation(publicId: string) {
  return runInDurableObject(object(publicId), (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${publicId} adopted no conversation`);

    return adopted.conversation;
  });
}

/** One session's transcript as the object hosting it serves it, or the empty string for none. */
async function transcriptOf(name: string, id: string) {
  return (await env.AGENT.getByName(name).transcript(id)) ?? "";
}

/** How many times `needle` appears in `id`'s transcript, read through a fresh stub each time. */
async function occurrences(name: string, id: string, needle: string) {
  return (await transcriptOf(name, id)).split(needle).length - 1;
}

/** A Codex Responses SSE stream answering `text`, as the fake provider answers. */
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

/** The model: every request is answered by `reply`, and the requests are recorded. */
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

/** Sign in and connect ChatGPT, valid for a month from the (possibly simulated) clock. */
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

/** Create an automation through the API, as Settings > Automations does. */
async function create(body: { [key: string]: Json }) {
  const response = await api("/automations", "POST", body);

  expect(response.status).toBe(201);

  return await response.json<{ id: string; name: string; webhookPath?: string }>();
}

/** Run an automation by hand, as Settings > Automations does. */
async function runByHand(id: string) {
  const response = await api(`/automations/${id}/run`, "POST", {
    requestId: crypto.randomUUID(),
  });

  const body = await response.json<{ sessionId?: string; duplicate?: boolean; error?: string }>();

  return { status: response.status, body };
}

/** The run history one automation reports, as the API shapes it. */
async function runsOf(id: string) {
  const response = await api(`/automations/${id}`);

  expect(response.status).toBe(200);

  const view = await response.json<{
    runs: { status: string; sessionId?: string; trigger?: string; summary?: string }[];
  }>();

  return view.runs;
}

/** The secret of an automation's webhook URL, as the ingress Worker calls it. */
function secretOf(webhookPath: string | undefined) {
  const secret = new URL(`https://ingress${webhookPath ?? ""}`).searchParams.get("secret");

  if (secret === null) throw new Error("the automation has no webhook secret");

  return secret;
}

/** One run of an automation, started through the path its kind of run uses in production. */
type StartedRun = {
  automationId: string;
  /** The run's public id: the 16-character one in its own object, the conversation's here. */
  id: string;
  /** The conversation its object hosts, or `owner` hosts for a run on main. */
  conversation: ConversationId;
  /** The object that hosts it: `owner` or `session-<id>`. */
  host: string;
};

/**
 * Start one run: `owner`-hosted (the switches off, main's own path) or in an object of its own (the
 * `automation` switch on), and wait for its first turn to end, so it reads idle.
 */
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

  // A run `owner` hosts is a conversation here: its public id is that conversation's id.
  // SAFETY: `runByHand` answered a run `owner` hosts, whose session id is the conversation id the
  // document was created with (automations.ts's hosted creation); the API shapes it as a decimal.
  return {
    automationId: automation.id,
    id: body.sessionId,
    conversation: Number(body.sessionId) as ConversationId,
    host: "owner",
  };
}

/** A session the web app starts while the `web` switch is off: `owner` hosts it, as on main. */
async function hostedWebSession(workspace?: { repository: string }) {
  await owner().setSessionObjects(false);

  const created = await owner().createSession(workspace === undefined ? {} : { workspace });

  if (!("id" in created)) throw new Error(`owner refused the start: ${JSON.stringify(created)}`);

  const conversation = await stored<ConversationId>("owner", `session:${created.id}`);

  if (conversation === undefined) throw new Error(`owner hosts no session ${created.id}`);

  return { publicId: created.id, conversation };
}

/** A web session `owner` creates in an object of its own, through the one web creation path. */
async function webSessionInObject() {
  await owner().setSessionObjects(false, undefined, { web: true });

  const created = await owner().createWebSession({ model: MODEL, requestId: crypto.randomUUID() });

  if ("error" in created) throw new Error(`the web creation was refused: ${created.error}`);

  return created.publicId;
}

/** A worker `owner` spawned into its own object from `parentPublicId`, behind the setting. */
async function workerInObject(parentPublicId: string) {
  await owner().setSessionObjects(true);

  const spawned = await owner().spawnChild(parentPublicId, {
    content: "Do the worker's thing",
    requestId: crypto.randomUUID(),
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned.id;
}

/** The exact call `send_to_session`'s execute makes, inside the object hosting `caller`. */
function sendIn(
  name: string,
  caller: ConversationId,
  input: { id: string; message: string; deliveryId: string },
) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) =>
    Effect.runPromise(agent["coordination"].send(caller, input)),
  );
}

/** `Coordination.status`, the call `task_status`'s execute makes, in the object hosting `caller`. */
function statusIn(name: string, caller: ConversationId, id: string) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) =>
    Effect.runPromise(agent["coordination"].status(caller, id)),
  );
}

/** `ciWaiter.waitFor`, the call `wait_for`'s execute makes, in the object hosting `waiter`. */
function waitIn(name: string, waiter: ConversationId, id: string) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) =>
    agent["ciWaiter"].waitFor(
      waiter,
      { kind: "session_turn" as const, session_id: id },
      BACKGROUND_CONTEXT,
    ),
  );
}

/** The `dolly` tool's answer for `caller`, through the path a session in `name` really uses. */
function readIn(name: string, caller: ConversationId, request: SelfQueryRequest) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) =>
    agent["answerSelfQuery"](request, caller),
  );
}

/** Main's refusal for a session that exists but this caller may not read. */
const notReachable = (id: string) => `\`${id}\` is not a task this session spawned or its parent.`;

/** Main's refusal for a name nothing places. */
const unknownSession = (id: string) => `No task/session with id \`${id}\`.`;

/** The `dolly` tool's refusal to a session whose origin may not read history (self-query.ts). */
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

  // A session to read, with a transcript that arrived through the real delivery path.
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

    // The positive outcome first: a refusal on either side fails here, whatever the other answers.
    expect(fromHosted).toMatchObject({ ok: true });
    expect(fromOwn).toMatchObject({ ok: true });

    // And the same answer, text and all: both are runs, and on main both read as web-started.
    expect(fromOwn).toEqual(fromHosted);
  }

  // The same for a read-only run: main's `mayReadSessions` has no read-only leg and `dolly` is one
  // of READ_ONLY_TOOLS, so a read-only run reads too.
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

  // One target each, both idle, so the two receipts carry the same status and words.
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

  // The messages arrived: the outcome, not only the receipt.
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

  // A read-only run keeps main's reach: its family only, refused outside it in the target's words,
  // and nothing delivered. Both targets are sessions in their own objects — the shape whose refusal
  // text is the same from either side.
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

  // 1. A session `owner` hosts: `reach` finds the hosted run as a conversation, and `homedTarget`
  //    decides the one in its own object. Both are names a web-started session may message on main.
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

  // The notice that arrives is the same text, named by the same sender's address.
  const notice = `[Message from session ${String(hostedSender.conversation)}]`;

  await expect.poll(async () => occurrences("owner", String(hosted.conversation), notice)).toBe(1);
  await expect.poll(async () => occurrences(own.host, own.id, notice)).toBe(1);

  // 2. A session in its own object: `deliverFrom`'s target leg decides both, and both receipts are
  //    the delivery's own status in the target's words — the same text.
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

  // 3. A read-only run is a target like any other: main reads the SENDER's workspace, never the
  //    target's, so the same message reaches it.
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

  // The positive outcome: the target's state, title and transcript, never a refusal.
  if (!fromHosted.ok) throw new Error(`the hosted run's status was refused: ${fromHosted.error}`);

  expect(fromHosted.text).toContain(`Task \`${target}\` — *done* (idle)`);
  expect(fromOwn).toEqual(fromHosted);

  // `wait_for` makes the same decision; an idle target wakes the wait at once on both sides.
  const hostedWait = await waitIn(hosted.host, hosted.conversation, target);
  const ownWait = await waitIn(own.host, own.conversation, target);

  if (!("id" in hostedWait))
    throw new Error(`the hosted wait was refused: ${JSON.stringify(hostedWait)}`);

  if (!("id" in ownWait)) throw new Error(`the own wait was refused: ${JSON.stringify(ownWait)}`);

  // The wait's own task id and deadline differ by construction; the decision and its words do not.
  const alike = (answer: Awaited<ReturnType<typeof waitIn>>) =>
    JSON.stringify({ ...answer, id: "<wait>", timeout: "<timeout>" });

  expect(alike(ownWait)).toEqual(alike(hostedWait));
  expect(hostedWait.waiting_on).toBe(`session ${target}'s turn`);

  // A read-only run keeps main's rule: family only, refused in the target's words, for a read and a
  // wait alike.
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

/**
 * The origins the widening must leave alone. A session in its own object whose root is a GitHub
 * thread, a Slack thread, or a spawned worker keeps exactly the answer it had before: GitHub and
 * Slack roots may not read, message outside the family, be messaged by a stranger, or read a status
 * outside the family; a web-rooted worker keeps the web answer. (A worker under a run of an
 * automation reads as its run, exactly as a worker under a run `owner` hosts does on main.)
 */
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

/** The exact call `send_to_session`'s execute makes from the worker `sender`'s own object. */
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

  // A spawned worker whose root is the web app is web-rooted, exactly as before this change.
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

  // A worker under the web app keeps the reach it had: it may message a stranger.
  expect(await sendAsWorker(webWorker, stranger)).toMatchObject({ ok: true });
}, 240_000);

it("keeps GitHub-, Slack- and worker-origin sessions unchanged as message targets", async () => {
  const { githubWorker, slackWorker, webWorker } = await rootedSessions();

  const sender = await hostedWebSession();

  // Main reaches any conversation from a web-rooted sender, but a session another session spawned
  // is reached through its family in this build, and this change does not move that: only a session
  // `owner` created itself (web or automation) is a home a stranger's message reaches.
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

  // The target first: creating it rewrites the switches with only `web` on.
  const target = await webSessionInObject();

  // `webSessionInObject` writes the setting the web kind needs, so the automation switch it
  // replaced is turned back on before any run is created: otherwise the scheduled and webhook runs
  // start in `owner`, and this test compares a conversation against an object.
  await owner().setSessionObjects(false, undefined, { automation: true });

  // Signed in at the simulated time, so the browser session and the login outlive the schedule.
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

  // Every trigger started its own session and its own turn.
  expect(requests).toHaveLength(3);

  // Every trigger's run is the same session to the readers: it reads and it reads a status, with the
  // same positive answer a run started by hand gets.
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

  // The trigger is recorded on the row, and only there: nothing a reader sees names it.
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

  // Same row shape, trigger and settle as a run main hosts: a conversation id, not a public id.
  expect(fallbackRun).toMatchObject({
    status: "succeeded",
    trigger: "webhook",
    summary: hostedRun?.summary,
  });
  expect(fallbackRun?.sessionId).toMatch(/^\d+$/);

  // One run each: the fall-back did not leave a second row or a second body.
  expect(await runsOf(hosted.id)).toHaveLength(1);
  expect(await runsOf(own.id)).toHaveLength(1);
  expect(requests).toHaveLength(2);
}, 300_000);

/**
 * `owner`'s storage operations, counted from here on: key-value calls and SQL statements. Everything
 * a commit reads or writes is one of these — the durable documents are SQLite — so an equal total
 * for a web session and a run on one path is what shows the widening costs a non-run session
 * nothing, and that it reads only the record the path always read.
 */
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
      // The durable documents: a read is a `snapshot`, a read-modify-write is a `commit`, and both
      // are what a widening would add if it read one more record.
      snapshot: vi.spyOn(harness, "snapshot"),
      commit: vi.spyOn(harness, "commit"),
    };

    resetCounts(spies);

    return spies;
  });
}

type StorageSpies = Awaited<ReturnType<typeof countStorage>>;

/** Start the spies from zero, so one call's cost is what is measured. */
function resetCounts(spies: StorageSpies) {
  for (const spy of Object.values(spies)) spy.mockClear();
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

/** The record a key names, with the session's own id put aside, so two sessions' reads compare. */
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

/** What those spies recorded since they were last reset: the numbers, and the records `get` named. */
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

/**
 * The numeric cost alone. Key literals end in the fixture's own session ids — two sessions' records
 * of one kind cost the same get with different keys — so parity compares these numbers.
 */
function counters(counts: ReturnType<typeof counted>) {
  const { get, put, delete: deleted, list, transaction, exec, snapshot, commit } = counts;

  return { get, put, delete: deleted, list, transaction, exec, snapshot, commit };
}

/**
 * What one measured call answered, as the assertions below read it: the checks that matter here are
 * equality of two answers and their fields, so the value is compared, not parsed here.
 */
type MeasuredAnswer = string | number | boolean | null | undefined | object;

/** One call's owner-side cost, measured on freshly installed spies. */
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

  // The calls between objects: a widening must not add one either.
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

  /**
   * One path, measured for a web session and for a run of an automation: the same storage counters
   * and the same calls between objects, whichever record says `owner` created the session. The web
   * session is the non-run one, so its numbers are the numbers main pays on the path: the widenings
   * are pinned against them below.
   */
  const both = async (
    web: () => Promise<MeasuredAnswer>,
    automation: () => Promise<MeasuredAnswer>,
  ) => {
    // Warm both once: a first-ever call may load an in-memory cache the second one finds warm.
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

  /** The path's cost for a non-run session and for a run alike: numerics equal, calls equal. */
  const parity = (pair: Awaited<ReturnType<typeof both>>) => {
    expect(counters(pair.fromAutomation.counts)).toEqual(counters(pair.fromWeb.counts));
    expect(pair.webCalls).toEqual(pair.automationCalls);
  };

  // 1. The target leg of a message: `homedTarget` reads one batched get — the home, the parent and
  //    the origin — whichever kind of record says `owner` created the session.
  const homes = await both(
    () => runInDurableObject(owner(), (agent) => agent["homedTarget"](target)),
    () => runInDurableObject(owner(), (agent) => agent["homedTarget"](runObject.id)),
  );

  expect(homes.fromWeb.result).toBe(target);
  expect(homes.fromAutomation.result).toBe(runObject.id);
  parity(homes);

  // What main's `homedTarget` reads for a non-run session: exactly these three keys, in one get, and
  // nothing else — no put, no delete, no list, no document statement.
  expect(homes.fromWeb.counts.keys).toEqual(["home:*", "child-parent:*", "session-origin:*"]);

  // What main's `homedTarget` reads for a non-run session: one get and nothing else — no put, no
  // delete, no list, no document read or write.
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

  // 2. A status read: the same records and the same answer, so the same cost.
  const statuses = await both(
    async () => await owner().statusFrom(webObject, target, 5),
    async () => await owner().statusFrom(runObject.id, target, 5),
  );

  expect(statuses.fromWeb.result).toMatchObject({ status: { state: "idle" } });
  expect(statuses.fromAutomation.result).toEqual(statuses.fromWeb.result);
  parity(statuses);

  // A non-run session's status read, as main pays it: the target's records, the walk to the
  // caller's origin, the target's own object, and the meter's one document read and commit.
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

  // 3. A message's target leg through `deliverFrom`: the target's own record is read in the same one
  //    batched get, and delivered to in the same one call. The target object's `deliver` is stubbed:
  //    a real one starts the target's turn, and that turn's own reads of `owner` (credentials,
  //    defaults) would be counted as if they were the permission path's.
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

  // 4. A message's sender leg through `deliverFrom`: the sender's own origin record is the one the
  //    walk already read, so a run's send costs a web session's exactly.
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

  // 5. The `dolly` reads, from a session in an object of its own and from one `owner` hosts.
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

  // 6. The switch plays no part in any of it: the same web session, on the same path, with the
  //    session-objects switch turned off after the records were written, pays the same counters.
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

  // 7. And a session of another origin is not made to pay for any of it: a GitHub-rooted worker is
  //    refused after reading its own records, writes nothing, and reads no more than the web caller.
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
