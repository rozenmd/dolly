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

/**
 * The repair of an automation run's creation in an object of its own: what `owner`'s alarm pass does
 * with a `create-open:run:` marker whose creation died, and what the run's own object is asked
 * (`sessionBegun`) before anything is settled or released (agent.ts's `repairAutomationRuns`,
 * `abandonAutomationRun`, `releaseRun` and `sessionBegun`).
 *
 * Everything runs through the production paths — the real API, `owner` and the session objects, the
 * real alarm, Pi's durable documents — with only the model's HTTP answer faked and the one crash a
 * test needs put in place. The scenarios are the acceptance criteria of asking the run's object
 * before releasing its id:
 *
 * - a creation that died after its `begin` is finished by the repair alone: one session, published,
 *   its row and `publicId` kept, one model turn and one admitted body;
 * - a sender's retry before or after that repair is a duplicate of the same session;
 * - an object that cannot answer — a fault, or a build without the method — releases nothing and is
 *   asked again on the next pass;
 * - a creation that died before its `begin` is settled failed, and the sender's retry then runs its
 *   body exactly once;
 * - a manual run and a scheduled fire whose crash is the same are finished by the repair, because
 *   their prompt never depended on a sender;
 * - a run stopped from the web, and a run whose model request fails, settle exactly as a run `owner`
 *   hosts does, and a stopped run releases its automation's overlap check the same way;
 * - with the `automation` switch off, a run asks nothing and writes none of these keys.
 *
 * The patches are on prototypes (the objects share this isolate, vitest.config.ts's `isolate: false`)
 * and every one is restored, so nothing this file does can be seen by the file after it.
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** An OpenAI catalogue model, so a run's own model calls go through the fake provider. */
const MODEL = "gpt-6-luna";

/** The body a crashed delivery carries: one token in it, so the transcript counts submissions. */
const WEBHOOK_BODY = '{"issue":"the-one-webhook-body"}';
const WEBHOOK_TOKEN = "the-one-webhook-body";

/** A Codex Responses SSE stream answering `text`, as the fake provider answers. */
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

/** A model response that never arrives, but ends when its request is aborted. */
const hang = (request: Request) =>
  new Promise<Response>((_, reject) =>
    request.signal.addEventListener("abort", () => reject(request.signal.reason)),
  );

/** What a model answers when it fails: a request no retry or fallback fixes. */
const failedModel = () =>
  new Response(JSON.stringify({ error: { message: "upstream exploded" } }), { status: 400 });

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

/** Answers held past the end of a test by its own failure, released when it is over. */
const heldReleases: (() => void)[] = [];

/**
 * A model whose answer the test gives: the first turn stays in flight, exactly as a run that is
 * working does, until `release`. A second turn would be a second request, so one request is one turn.
 */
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

/** The open markers of every creation `owner` has in flight, `create-open:run:` ones included. */
async function openMarkers() {
  return (await keysOf("owner")).filter((key) => key.startsWith("create-open:"));
}

/** The run history one automation reports, as the API shapes it. */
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

/** The newest row of one run: every test here runs an automation once, or twice, newest first. */
const runOf = async (id: string) => (await runsOf(id))[0];

/** The sessions a sidebar lists under a run's title. */
async function listedSessions(title: string) {
  return (await owner().sessions()).filter((row) => row.title === title);
}

/**
 * The row of the one session a run's publication listed, once the object's own push has landed: the
 * push is asynchronous, so this waits for it rather than reading the list once.
 */
async function published(title: string) {
  await expect.poll(async () => (await listedSessions(title)).length, { timeout: 10_000 }).toBe(1);

  return await listedSessions(title);
}

async function create(body: { [key: string]: Json }) {
  const response = await api("/automations", "POST", body);

  expect(response.status).toBe(201);

  return await response.json<{ id: string; name: string; webhookPath?: string }>();
}

/** The `automation` switch of `settings:session-objects`, and nothing else. */
async function switchOn() {
  await owner().setSessionObjects(false, undefined, { automation: true });
}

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

/** One webhook delivery, exactly as the ingress Worker makes it. */
async function deliver(id: string, secret: string, payload: string, delivery: string) {
  return await owner().automationWebhook(id, secret, payload, delivery);
}

/** A delivery whose creation may crash before it answers: what it answered, or nothing if it threw. */
async function deliverThatMayCrash(id: string, secret: string, payload: string, delivery: string) {
  try {
    return await deliver(id, secret, payload, delivery);
  } catch {
    return undefined;
  }
}

const markerOf = (automationId: string, runKey: string) =>
  `create-open:run:${automationId}:${runKey}`;

/** `owner`'s alarm repair, one pass, as the alarm runs it. */
const repair = () => runInDurableObject(owner(), (agent) => agent["repairAutomationRuns"]());

/** A pass that repaired nothing it could act on: what an object that cannot answer leaves. */
const NOTHING_REPAIRED = { unfinished: 0, more: false };

/** Whether the run's own object holds the committed submission of its first prompt. */
async function stubBegun(automationId: string, publicId: string, runKey: string) {
  return await env.AGENT.getByName(sessionObjectNameOf(publicId)).sessionBegun(
    `automation:${automationId}:${runKey}`,
  );
}

/** What one call rejected with, so a test can name the error instead of expecting a throw. */
async function rejectedWith(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error;
  }

  throw new Error("the call was expected to reject");
}

/**
 * A creation that dies right after its first prompt was admitted, before its publication: the marker
 * stays, the row names its session, and the body is in the run's conversation.
 */
function crashAfterBegin() {
  return vi.spyOn(Agent.prototype, "publishRemote").mockImplementation(async () => {
    throw new Error("crash after begin");
  });
}

/** A creation that dies at its `begin`: the adoption and the row's own record happened. */
function crashAtBegin() {
  return vi.spyOn(Agent.prototype, "begin").mockImplementation(async () => {
    throw new Error("crash at begin");
  });
}

/**
 * The creator's own first step, for the one crash a prototype spy cannot leave behind: a creation
 * that died after its adoption and before its row recorded the session.
 */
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

/** Put the creator back. */
async function restoreCreator(real: Awaited<ReturnType<typeof crashAfterAdopt>>) {
  await runInDurableObject(owner(), (agent) => {
    agent["finishAutomationRun"] = real;
  });
}

/**
 * One webhook run whose creation dies after its begin, with the model held: the crash's own state,
 * as the tests below then leave it to the repair, a retry, or both.
 */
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

/**
 * A. The repair alone finishes a webhook run whose creation died after its begin: the run keeps its
 * row and its id, the session becomes visible under the run's title, the marker goes, and the one
 * admitted body runs exactly once.
 */
it("finishes a webhook run the repair alone finds, keeping its row, its id and its one turn", async () => {
  const { created, runKey, publicId, model } = await crashedWebhookRun(
    "Repair alone",
    "delivery-alone",
  );

  const marker = markerOf(created.id, runKey);

  // The crash left exactly what this change is about: the body is admitted, the row names the
  // session, the marker is open, and nothing is listed yet.
  expect(await runOf(created.id)).toMatchObject({ status: "running", sessionId: publicId });
  expect(await stored("owner", marker)).toBe(publicId);
  expect(await stored("owner", homeKey(publicId))).toBe(sessionObjectNameOf(publicId));
  expect(await listedSessions("Repair alone")).toEqual([]);
  expect(model.requests).toHaveLength(1);

  // The repair alone, with no retry from the sender.
  expect(await repair()).toEqual(NOTHING_REPAIRED);

  // The id is kept, not released: the row still names the same session, which is still working.
  expect(await runOf(created.id)).toMatchObject({ status: "running", sessionId: publicId });

  // The marker goes and the session is published: it is listed under the run's title.
  expect(await stored("owner", marker)).toBeUndefined();
  expect(await openMarkers()).toEqual([]);

  const listed = await published("Repair alone");

  expect(listed[0]).toMatchObject({
    id: publicId,
    title: "Repair alone",
    automationRun: { id: created.id, name: "Repair alone" },
  });

  // One model turn, and the one admitted body is in the conversation once.
  expect(await stubBegun(created.id, publicId, runKey)).toBe(true);
  expect(model.requests).toHaveLength(1);
  expect((await transcript(publicId)).split(WEBHOOK_TOKEN).length - 1).toBe(1);

  // The run then ends as any run whose turn ends does: its own facts settle the row it kept.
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

/**
 * B. The sender's retry, whether it arrives before the repair or after it, is answered as a duplicate
 * of the same session: the body was admitted once, so it runs once.
 */
it("answers a crashed webhook delivery's retry as a duplicate, before the repair and after it", async () => {
  for (const when of ["before", "after"] as const) {
    const name = `Retry ${when}`;

    const { created, secret, runKey, publicId, model } = await crashedWebhookRun(
      name,
      "delivery-retry",
    );

    if (when === "after") expect(await repair()).toEqual(NOTHING_REPAIRED);

    const retried = await deliver(created.id, secret, WEBHOOK_BODY, "delivery-retry");

    // The same session, and no new run: the retry did not begin a second turn.
    expect(retried).toEqual({ status: 200, sessionId: publicId });
    expect(model.requests).toHaveLength(1);
    expect(await runsOf(created.id)).toHaveLength(1);
    expect(await runOf(created.id)).toMatchObject({ sessionId: publicId });

    model.release("Answered once");

    await expect
      .poll(async () => (await runOf(created.id))?.status, { timeout: 10_000 })
      .toBe("succeeded");

    // One session for one run, listed once, and the body submitted once.
    expect(await runOf(created.id)).toMatchObject({ status: "succeeded", sessionId: publicId });
    expect(await published(name)).toHaveLength(1);
    expect(await stubBegun(created.id, publicId, runKey)).toBe(true);
    expect(model.requests).toHaveLength(1);
    expect((await transcript(publicId)).split(WEBHOOK_TOKEN).length - 1).toBe(1);

    await abortAllDurableObjects();
  }
}, 120_000);

/**
 * C. The run's object cannot answer when the repair asks (`sessionBegun` throws): nothing is settled
 * or released — row, id, marker, home and origin are exactly as the crash left them — and a later
 * pass, with the object answering, finishes it as A does.
 */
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

  // An object that cannot say whether the prompt was admitted: an RPC fault, or one still on a build
  // that cannot answer. Nothing may be released on an unknown — and the pass reports the marker as
  // unfinished, so the alarm comes back to ask again.
  const unreachable = vi
    .spyOn(Agent.prototype, "finishStoredBegin")
    .mockImplementation(async () => {
      throw new Error("this object cannot answer");
    });

  expect(await repair()).toEqual({ unfinished: 1, more: false });

  // Nothing settled, nothing released, nothing published: every record is what the crash left.
  expect(await runOf(created.id)).toMatchObject(crashed);
  expect(await stored("owner", marker)).toBe(publicId);
  expect(await stored("owner", homeKey(publicId))).toBe(home);
  expect(await stored("owner", sessionOriginKey(publicId))).toEqual(origin);
  expect(await openMarkers()).toEqual([marker]);
  expect(await listedSessions("Cannot answer")).toEqual([]);
  expect(model.requests).toHaveLength(1);

  // Past the unanswered bound, with the object still rejecting: the prompt may already be committed
  // (it is, in this crash), so the claim is never released. The pass stops counting the marker, so
  // the alarm stops asking, and every record stays exactly as the crash left it.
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

  // The next pass, with the object answering, finishes the same creation: one session, published,
  // its row and its id kept.
  expect(await repair()).toEqual(NOTHING_REPAIRED);

  expect(await stored("owner", marker)).toBeUndefined();
  expect(await runOf(created.id)).toMatchObject({ status: "running", sessionId: publicId });
  expect(await stored("owner", homeKey(publicId))).toBe(home);
  expect(await stored("owner", sessionOriginKey(publicId))).toEqual(origin);

  const listed = await published("Cannot answer");

  expect(listed[0]).toMatchObject({ id: publicId });

  // The repair asked again and was told the prompt is in the conversation, so it submitted nothing
  // more: the run has one turn, and the body once.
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

/**
 * D. The run's object is an older build, with no `sessionBegun` at all: the call rejects with a
 * TypeError, which `owner` must read as "cannot say" — nothing is released, and the outcome is the
 * same as C's while the method is missing.
 */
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

  // An object built before the method existed answers the call with a TypeError, because there is
  // nothing there to call. Removing the method from the prototype makes the runtime's own RPC shim
  // reject a promise nobody awaits (`getDurableObjectRPCProperty`), which is a test artefact and not
  // what a previous build's object answers, so the missing call is modelled the way the runtime
  // answers one: the call itself rejects, with a TypeError.
  const older = vi.spyOn(Agent.prototype, "finishStoredBegin").mockImplementation(async () => {
    throw new TypeError('The RPC receiver does not implement the method "finishStoredBegin".');
  });

  const olderBegun = vi.spyOn(Agent.prototype, "sessionBegun").mockImplementation(async () => {
    throw new TypeError('The RPC receiver does not implement the method "sessionBegun".');
  });

  const stub = env.AGENT.getByName(sessionObjectNameOf(publicId));

  try {
    expect(await rejectedWith(stub.sessionBegun(requestId))).toBeInstanceOf(TypeError);

    // `owner` reads that as an object that cannot answer: the repair settles nothing and releases
    // nothing. A method the object does not have cannot answer until it is upgraded, so the marker is
    // left at once and counted for nobody — the alarm stops, and a later creation's probe looks
    // again.
    expect(await repair()).toEqual({ unfinished: 0, more: false });

    expect(await runOf(created.id)).toMatchObject({ status: "running", sessionId: publicId });
    expect(await stored("owner", marker)).toBe(publicId);
    expect(await stored("owner", homeKey(publicId))).toBe(home);
    expect(await stored("owner", sessionOriginKey(publicId))).toEqual(origin);
    expect(await listedSessions("Older build")).toEqual([]);
    expect(model.requests).toHaveLength(1);

    // The current runtime's wording too, without "the method": the same rejection, read the same way.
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

    // Past the unanswered bound an object without the method is still never released: it is a build
    // without the begin deadline, so its prompt may already be committed. The row stays stuck until
    // the object answers — but the pass stops counting the marker, so the alarm stops asking.
    const start = Date.now();

    vi.spyOn(Date, "now").mockImplementation(() => start + RUN_CREATION_UNANSWERED_MS + 1_000);

    expect(await repair()).toEqual({ unfinished: 0, more: false });
    expect(await runOf(created.id)).toMatchObject({ status: "running", sessionId: publicId });
    expect(await stored("owner", marker)).toBe(publicId);
  } finally {
    older.mockRestore();
  }

  // With the method back, the next pass finishes the creation it left: the same row and id, one turn.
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

/**
 * E. A webhook run whose creation died after its adoption, before its begin: nothing stores the
 * body, so the repair settles the row failed and releases the id — and the sender's retry, which
 * carries the body, runs it exactly once, leaving no second session listed.
 */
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

  // The crash: the session was adopted and the marker minted an id, but the row names no session and
  // nothing about the run is visible.
  const minted = await stored<string>("owner", marker);

  expect(minted).toHaveLength(16);
  expect(await runOf(created.id)).toMatchObject({ status: "running" });
  expect((await runOf(created.id))?.sessionId).toBeUndefined();
  expect(await listedSessions("Died before begin")).toEqual([]);
  expect(requests).toEqual([]);

  // The repair cannot finish a webhook run whose body is not stored, but this marker is young: the
  // creation may still be between its record and its begin, so this pass releases nothing — and it
  // reports the marker as unfinished, so the owner's alarm comes back for the pass that may.
  expect(await repair()).toEqual({ unfinished: 1, more: false });
  expect(await runOf(created.id)).toMatchObject({ status: "running" });
  expect(await stored("owner", marker)).toBe(minted);
  expect(await openMarkers()).toEqual([marker]);

  // Past the window and one stall, no creation that could still begin is left: the repair settles the
  // row failed and releases the id, so the sender's retry starts the run its body belongs to.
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

  // The sender's retry has the body, so it runs it — once, in a session of its own, and it is the
  // only one listed.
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

/**
 * F. The crash is not a webhook's: a manual run and a scheduled fire carry their prompt in the
 * automation, so the repair finishes either of them without a sender, with one turn.
 */
it("finishes a manual run and a scheduled fire whose creation died after its begin", async () => {
  for (const trigger of ["manual", "schedule"] as const) {
    const model = heldModel();
    const name = `Repair ${trigger}`;
    const start = Date.UTC(2031, 6, 1, 6, 0);
    const due = Date.UTC(2031, 6, 1, 9, 0);

    if (trigger === "schedule") {
      // Signed in at the simulated time, so the browser session and the ChatGPT login outlive it.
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

    // The crash left the run recorded, its first prompt admitted and nothing published.
    const crashed = await runOf(created.id);

    if (crashed === undefined) throw new Error("the crash left no row");

    expect(crashed).toMatchObject({ status: "running", trigger });

    const publicId = publicIdOf(crashed.sessionId ?? "");
    const open = await openMarkers();

    expect(open).toHaveLength(1);
    expect(await stored("owner", open[0]!)).toBe(publicId);
    expect(await listedSessions(name)).toEqual([]);
    expect(model.requests).toHaveLength(1);

    // The repair finishes it from the automation's own prompt: one session, published, row and id kept.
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

/**
 * G. A run in its own object, stopped from the web with the route the app posts to, settles exactly
 * as a run `owner` hosts that is stopped the same way: the turn stops, and the row's status and error
 * and the app's answer are the same for both. Pi's `afterRun` never runs for an abort, so the object
 * records the end itself (`recordStoppedRunEnd`) and `owner` settles the row `failed`/"Stopped".
 */
it("stops a run in its own object exactly as it stops a run hosted in owner", async () => {
  const stopped = async (own: boolean) => {
    // The model never answers: the run is working until the stop arrives.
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

    // The web app's stop: `POST /api/sessions/<id>/abort`, through the Worker route.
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

  // The run in its own object ends the way the one in `owner` does, and the app is told the same.
  expect(own).toEqual(hosted);
  expect(own).toEqual({
    status: 200,
    body: { state: "aborted" },
    row: { status: "failed", error: "Stopped" },
    requests: 1,
  });
}, 90_000);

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

/**
 * The key-value calls every object makes, counted from here on. The storage prototype is shared by
 * every object in this isolate, which is what makes one patch see every call the run makes, wherever
 * it is made.
 */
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

/** Start the spies from zero, so one run's keys are what is measured. */
function resetCounts(spies: StorageSpies) {
  for (const spy of [spies.get, spies.put, spies.delete, spies.list]) spy.mockClear();
}

/** The keys of an own-object run's creation that one call named. */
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

/**
 * H. With the `automation` switch off a run is a conversation in `owner`: it asks no object whether
 * its prompt was admitted, and touches none of the keys a run in its own object writes. The control at
 * the end proves the spies can see those calls, so the zero is the switch, not the measurement.
 */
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

  // No object was asked whether a prompt was admitted: there is no creation to finish.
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

  // The control: a creation that did die asks the run's object, through the same spy, which is what
  // the zero above says the switch-off run never did.
  begun.mockClear();

  await switchOn();

  const hooked = await create({ name: "Switched on", prompt: "Triage", webhook: true });
  const secret = secretOf(hooked.webhookPath);
  const crash = crashAtBegin();

  expect(
    (await deliverThatMayCrash(hooked.id, secret, WEBHOOK_BODY, "delivery-control"))?.status ?? 0,
  ).not.toBe(200);

  crash.mockRestore();

  // The control's crash left its stored body with its marker: the repair asks the object through the
  // same spy and admits it, so the marker is finished rather than left open.
  expect(await repair()).toEqual({ unfinished: 0, more: false });
  expect(begun).toHaveBeenCalled();
}, 60_000);

/**
 * I. A run whose model request fails: Pi's `afterRun` never runs for a turn that did not answer, so
 * the object records the unanswered end `AutomationRunTask`'s deliver phase settles for a run `owner`
 * hosts. The row and its error text are compared, never guessed: the two sides must agree.
 */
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

    // The row that settled is this run's: the session it names is the one the start answered.
    expect(row?.sessionId).toBe(sessionId);

    return {
      status: run.status,
      duplicate: run.body.duplicate ?? false,
      row: { status: row?.status, error: row?.error },
    };
  };

  const own = await failedTurn(true);
  const hosted = await failedTurn(false);

  // The same answer, the same row and the same error text — whatever the model's failure said.
  expect(own).toEqual(hosted);
  expect(own).toMatchObject({ status: 202, duplicate: false, row: { status: "failed" } });
  expect(own.row.error).toEqual(expect.any(String));
  expect(own.row.error?.length ?? 0).toBeGreaterThan(0);
}, 90_000);

/**
 * J. The overlap check a stopped run holds is released: the same automation starts its next run on
 * both sides, in a session of its own, with the stopped row still in the history.
 */
it("releases a stopped run's overlap check, as a run hosted in owner does", async () => {
  const again = async (own: boolean) => {
    let calls = 0;

    // The first turn never answers; the second run does.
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

    // The stopped run no longer holds its automation: the next admission starts a run of its own.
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
