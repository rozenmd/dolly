import { Harness } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { env } from "cloudflare:workers";
import {
  SELF,
  abortAllDurableObjects,
  createExecutionContext,
  reset,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { CHIEF_KEY, type ChiefRecord } from "../src/chief";
import { ingress } from "../src/ingress";
import { SlackChiefThreads } from "../src/slack-chief";
import { SLACK_NO_ANSWER_TEXT } from "../src/slack-inbox";
import { Live, Snapshot } from "../src/transcript";
import { SlackIngress } from "../src/slack-ingress";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** A Slack event's or a tool call's fields. */
type Fields = Record<string, Json>;

const signingSecret = "0123456789abcdef0123456789abcdef";
const botToken = "xoxb-1111-2222-abcdefghijkl";
const claudeToken = `sk-ant-oat01-${"a".repeat(64)}`;
const slackEntry = new SlackIngress(createExecutionContext(), env);
const githubEntry = { fetch: async () => new Response(null, { status: 404 }) };

const profile = {
  enabled: true,
  botToken,
  signingSecret,
  members: [
    { slackId: "UOWNER", github: "octocat" },
    { slackId: "UPARTNER", github: null },
  ],
  defaultRepository: null,
  teamId: "THOME",
  teamName: "Home",
  botUserId: "UBOT",
};

async function sign(body: string, timestamp: number) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(signingSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signed = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(`v0:${timestamp}:${body}`),
  );

  return `v0=${Array.from(new Uint8Array(signed), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/** Deliver one Slack event through the real ingress Worker and its signature check. */
async function slack(event: Fields, envelope: Fields = {}) {
  const body = JSON.stringify({ type: "event_callback", team_id: "THOME", ...envelope, event });
  const timestamp = Math.floor(Date.now() / 1000);

  const response = await ingress.request(
    "https://ingress/slack/events",
    {
      method: "POST",
      headers: {
        "X-Slack-Request-Timestamp": String(timestamp),
        "X-Slack-Signature": await sign(body, timestamp),
      },
      body,
    },
    { INGRESS: githubEntry, SLACK: slackEntry },
  );

  expect(response.status).toBe(200);
}

const dm = (ts: string, text: string, extra: Fields = {}) =>
  slack({
    type: "message",
    channel_type: "im",
    channel: "D0DM",
    user: "UOWNER",
    team: "THOME",
    text,
    ts,
    ...extra,
  });

const mention = (ts: string, text: string, extra: Fields = {}) =>
  slack({
    type: "app_mention",
    channel: "C0CHAN",
    user: "UOWNER",
    team: "THOME",
    text: `<@UBOT> ${text}`,
    ts,
    ...extra,
  });

/** A Claude Messages stream: text, or one tool call. */
function claude(content: { text: string } | { tool: string; input: Fields }) {
  const block =
    "text" in content
      ? { type: "text", text: "" }
      : { type: "tool_use", id: `toolu_${crypto.randomUUID()}`, name: content.tool, input: {} };

  const delta =
    "text" in content
      ? { type: "text_delta", text: content.text }
      : { type: "input_json_delta", partial_json: JSON.stringify(content.input) };

  const events = [
    {
      type: "message_start",
      message: {
        id: `msg_${crypto.randomUUID()}`,
        type: "message",
        role: "assistant",
        model: "claude-sonnet-5-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: block },
    { type: "content_block_delta", index: 0, delta },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "text" in content ? "end_turn" : "tool_use", stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

const text = (value: string) => () => claude({ text: value });

const tool =
  (name: string, input: Fields = {}) =>
  () =>
    claude({ tool: name, input });

type Reply = (body: string) => Response | Promise<Response>;

type Posted = { method: string; body: Record<string, string> };

/**
 * Fake Slack and Claude: the chief's model requests take `chief` in order, a worker's take
 * `worker`; either falls back to a plain answer.
 */
function fake() {
  const posted: Posted[] = [];
  const chiefBodies: string[] = [];
  const workerBodies: string[] = [];
  const chief: Reply[] = [];
  const worker: Reply[] = [];
  const workerIds = new Set<string>();

  mockFetch(async (url, init) => {
    const parsed = new URL(String(url));

    if (parsed.hostname === "slack.com") {
      const method = parsed.pathname.slice(5);
      const body = JSON.parse(String(init?.body ?? "{}"));

      if (method === "users.info")
        return Response.json({ ok: true, user: { profile: { display_name: "Ada Owner" } } });

      if (method === "conversations.info")
        return Response.json({ ok: true, channel: { name: "eng" } });

      posted.push({ method, body });

      return Response.json({ ok: true, ts: "9.9" });
    }

    if (parsed.hostname === "api.anthropic.com") {
      const body = String(init?.body);

      const previous = /"previous_message_id":"([^"]+)"/.exec(body)?.[1];

      // A continued thread sends only the new messages: whose it is follows from its last id.
      const isWorker =
        body.includes("You are a worker session delegated") ||
        (previous !== undefined && workerIds.has(previous));

      (isWorker ? workerBodies : chiefBodies).push(body);

      const reply = isWorker
        ? (worker.shift() ?? text("Worker done"))
        : (chief.shift() ?? text("Done"));

      const stream = await (await reply(body)).text();
      const id = /"id":"(msg_[^"]+)"/.exec(stream)?.[1];

      if (isWorker && id) workerIds.add(id);

      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }

    throw new Error(`Unexpected request to ${parsed.hostname}`);
  });

  const replies = () => posted.filter((call) => call.method === "chat.postMessage");

  return { posted, replies, chief, worker, chiefBodies, workerBodies };
}

const open = Harness.open;
let harnesses: Harness[] = [];
const realNow = Date.now.bind(Date);

beforeEach(async () => {
  harnesses = [];
  vi.spyOn(Harness, "open").mockImplementation(async (...args) => {
    const harness = await open(...args);
    harnesses.push(harness);

    return harness;
  });
  await reset();
  await signIn();
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("slack:profile", profile);
    await state.storage.put("credential:anthropic", { type: "api_key", key: claudeToken });
    await state.storage.delete("credential:openai");
    await state.storage.delete("settings:default-model");
    await state.storage.delete(CHIEF_KEY);
  });
});

afterEach(async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async () => {
    await harnesses.at(-1)?.close(BACKGROUND_CONTEXT);
  });
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

async function chiefRecord() {
  return runInDurableObject(env.AGENT.getByName("owner"), async (_, state) =>
    state.storage.get<ChiefRecord>(CHIEF_KEY),
  );
}

/** The chief's session snapshot, as the web app reads it. */
async function chiefSnapshot() {
  const record = await chiefRecord();
  const response = await SELF.fetch(`https://worker/api/sessions/${record?.session}`, { headers });

  return Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot))(await response.text());
}

/**
 * Wait until the chief's run has ended with `answer` in its transcript. Its background tasks, such
 * as a spawned worker still working, may run on: only the run and its answer are waited for.
 */
async function chiefRunEnded(answer: string) {
  await expect
    .poll(
      async () => {
        const snapshot = await chiefSnapshot();

        const live = Option.getOrUndefined(
          Schema.decodeUnknownOption(Live)(snapshot.docs["pi.live"]),
        );

        return (
          live !== undefined &&
          live.run === undefined &&
          snapshot.entries.some((entry) =>
            (entry.model ?? []).some((message) => JSON.stringify(message.content).includes(answer)),
          )
        );
      },
      { timeout: 20_000 },
    )
    .toBe(true);
}

/**
 * As `chiefRunEnded`, and then every task the run left in its background context has finished: the
 * run-end relay and the Slack reply it starts post after the run. A test asserting that nothing was
 * posted must not race the run it is about.
 */
async function chiefAnswered(answer: string) {
  await chiefRunEnded(answer);

  // The run-end relay and the reply it starts run after the run itself: wait until the chief's
  // background context has no live task left, so a post that is still coming has happened.
  await expect
    .poll(
      () =>
        runInDurableObject(
          env.AGENT.getByName("owner"),
          async () => (await harnesses.at(-1)!.inspect(BACKGROUND_CONTEXT)).tasks.length === 0,
        ),
      { timeout: 20_000 },
    )
    .toBe(true);
}

/** The chief's Slack state, read from the live harness. */
async function chiefThreads() {
  return runInDurableObject(env.AGENT.getByName("owner"), async () =>
    harnesses.at(-1)!.snapshot(SlackChiefThreads, BACKGROUND_CONTEXT),
  );
}

/** Send the chief a message in the web app, as the owner. */
async function webPrompt(content: string) {
  const record = await chiefRecord();

  const response = await SELF.fetch(`https://worker/api/sessions/${record?.session}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
  });

  expect(response.status).toBeLessThan(300);
}

/** Move the clock `ms` past real time and fire the Agent's alarm. */
async function advance(ms: number) {
  const now = realNow();
  vi.spyOn(Date, "now").mockImplementation(() => now + ms);
  await runDurableObjectAlarm(env.AGENT.getByName("owner"));
}

const gate = () => {
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));

  return { open, opened };
};

/** Every id a spawn result names, in the order the request's transcript carries them. */
const spawnedIds = (body: string) =>
  [...body.matchAll(/Spawned task `([^`]+)`/g)].flatMap((match) => match[1] ?? []);

/** A thread whose run ended with nothing to say, still owed an answer and its :eyes:. */
async function carry(channel: string, threadTs: string, ts = threadTs) {
  await runInDurableObject(env.AGENT.getByName("owner"), async () =>
    harnesses.at(-1)!.commit(async (tx) => {
      const state = await tx.doc(SlackChiefThreads);

      state.carried[`${channel}:${threadTs}`] = {
        channel,
        threadTs,
        messages: [ts],
        at: Date.now(),
      };
    }, BACKGROUND_CONTEXT),
  );
}

it("never posts a web-chat answer to a carried thread", async () => {
  const { replies, chief, posted } = fake();

  await dm("1600.1", "hello");
  await expect.poll(() => replies(), { timeout: 15_000 }).toHaveLength(1);

  // A run that ended without text leaves its thread owed an answer to the next run that
  // answers a message in it, not to whatever run happens next.
  await carry("C0OLD", "1.1");

  chief.push(text("A private answer"));
  await webPrompt("a private question");
  await chiefAnswered("A private answer");

  // A web turn answers no Slack message, so nothing goes to the thread and the carry stays owed.
  expect(posted.some((call) => call.body.channel === "C0OLD")).toBe(false);
  expect(replies()).toHaveLength(1);
  expect((await chiefThreads())?.carried["C0OLD:1.1"]).toMatchObject({
    channel: "C0OLD",
    threadTs: "1.1",
    messages: ["1.1"],
  });
}, 30_000);

it("never posts a scheduled check-back's answer to a carried thread", async () => {
  const { replies, chief, posted } = fake();

  chief.push(tool("schedule_prompt", { in_minutes: 5, prompt: "Check the deploy" }));
  chief.push(text("I'll check in five minutes."), text("The deploy finished."));

  await mention("1700.1", "check the deploy in 5 minutes");
  await expect.poll(() => replies(), { timeout: 15_000 }).toHaveLength(1);

  // Seeded after the Slack turn, so only the check-back's run can post to it.
  await carry("C0OLD", "1.1");

  await abortAllDurableObjects();
  await advance(6 * 60_000);
  await chiefAnswered("The deploy finished.");

  expect(posted.some((call) => call.body.channel === "C0OLD")).toBe(false);
  expect(replies()).toHaveLength(1);
  expect((await chiefThreads())?.carried["C0OLD:1.1"]).toBeDefined();
}, 30_000);

it("answers a message a web prompt cut short with one fixed line, and posts no private answer", async () => {
  const { replies, chief, chiefBodies, posted } = fake();
  const first = gate();
  const second = gate();

  // The first request is still thinking when a web prompt steers it short.
  chief.push(async () => {
    await first.opened;

    return claude({ tool: "dolly", input: { action: "usage" } });
  });
  chief.push(async () => {
    await second.opened;

    return claude({ text: "A private answer" });
  });

  await dm("1800.1", "first question");
  await expect.poll(() => chiefBodies.length, { timeout: 15_000 }).toBe(1);
  await webPrompt("a private steer");
  first.open();

  // Nothing was routed from the message, so nothing is coming: it gets one line of Dolly's own,
  // and no carry is left to go quiet with its :eyes: still on.
  await expect.poll(() => replies(), { timeout: 15_000 }).toHaveLength(1);
  expect(replies()[0]?.body).toMatchObject({
    channel: "D0DM",
    thread_ts: "1800.1",
    text: SLACK_NO_ANSWER_TEXT,
  });
  await expect
    .poll(
      () =>
        posted
          .filter((call) => call.method === "reactions.remove")
          .map((call) => call.body.timestamp),
      { timeout: 5_000 },
    )
    .toEqual(["1800.1"]);
  expect((await chiefThreads())?.carried).toEqual({});

  // The web prompt's answer stays in the web app.
  second.open();
  await chiefAnswered("A private answer");
  expect(replies()).toHaveLength(1);
}, 40_000);

it("answers a message whose run ended with an empty model answer with the same one line", async () => {
  const { replies, chief, posted } = fake();

  // No steer here: the model's own answer has no text and no tool call, so there is nothing to
  // post and nothing was routed. The line stays neutral about why the turn ended that way.
  chief.push(text(""));

  await dm("1850.1", "status?");
  await expect.poll(() => replies(), { timeout: 15_000 }).toHaveLength(1);
  expect(replies()[0]?.body).toMatchObject({
    channel: "D0DM",
    thread_ts: "1850.1",
    text: SLACK_NO_ANSWER_TEXT,
  });
  await expect
    .poll(
      () =>
        posted
          .filter((call) => call.method === "reactions.remove")
          .map((call) => call.body.timestamp),
      { timeout: 5_000 },
    )
    .toEqual(["1850.1"]);
  expect((await chiefThreads())?.carried).toEqual({});
}, 30_000);

it("carries the thread when the cut-short turn routed work, and the report answers it once", async () => {
  const { replies, chief, worker, chiefBodies, posted } = fake();
  const hold = gate();
  const report = gate();

  // The turn hands work on, then a web prompt cuts its next response short.
  chief.push(tool("spawn_task", { prompt: "Look into the flaky test", mode: "scratch" }));
  chief.push(async () => {
    await hold.opened;

    return claude({ tool: "dolly", input: { action: "usage" } });
  });
  chief.push(text("A private answer"));
  chief.push(text("The worker found the cause."));

  let parent = "";

  // The worker reports once the chief has answered the web prompt.
  worker.push(async () => {
    await report.opened;

    return claude({
      tool: "send_to_session",
      input: { id: parent, message: "Cause: a race in setup." },
    });
  });
  worker.push(text("Reported."));

  await dm("1900.1", "why is the test flaky?");
  await expect.poll(() => chiefBodies.length, { timeout: 15_000 }).toBe(2);
  parent = String((await chiefRecord())?.session);
  await webPrompt("a private steer");
  hold.open();

  // Work was routed from the message, so its thread is owed that report, not a line saying the
  // turn was cut short: the thread is carried, and keeps its :eyes:.
  await expect
    .poll(async () => (await chiefThreads())?.carried["D0DM:1900.1"]?.messages, {
      timeout: 15_000,
    })
    .toEqual(["1900.1"]);

  // The web prompt's answer stays in the web app: no Slack message was in that run.
  await chiefRunEnded("A private answer");
  expect(replies()).toHaveLength(0);

  // The report is the thread's one answer: it closes the carry and takes the :eyes: off with it.
  report.open();
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(1);
  expect(replies()[0]?.body).toMatchObject({
    channel: "D0DM",
    thread_ts: "1900.1",
    text: "The worker found the cause.",
  });
  await expect.poll(async () => (await chiefThreads())?.carried, { timeout: 5_000 }).toEqual({});
  await expect
    .poll(
      () =>
        posted
          .filter((call) => call.method === "reactions.remove")
          .map((call) => call.body.timestamp),
      { timeout: 5_000 },
    )
    .toEqual(["1900.1"]);

  // A later message in the thread gets its own answer, and only that.
  chief.push(text("One answer for the thread"));
  await dm("1900.2", "second question", { thread_ts: "1900.1" });
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(2);
  expect(replies()[1]?.body).toMatchObject({
    channel: "D0DM",
    thread_ts: "1900.1",
    text: "One answer for the thread",
  });
  await expect
    .poll(
      () =>
        posted
          .filter((call) => call.method === "reactions.remove")
          .map((call) => call.body.timestamp),
      { timeout: 5_000 },
    )
    .toEqual(["1900.1", "1900.2"]);
}, 60_000);

it("joins a message a silent run answered to the carry its thread already has", async () => {
  const { replies, chief, worker, chiefBodies, posted } = fake();
  const hold = gate();
  const report = gate();

  // A thread's first message routes work and its run is cut short, so the thread waits for the
  // report. A later message in it is then answered by a silent run that routes nothing: it must
  // join that carry, not be told no answer is coming while the report is still on its way.
  chief.push(tool("spawn_task", { prompt: "Look into the flaky test", mode: "scratch" }));
  chief.push(async () => {
    await hold.opened;

    return claude({ tool: "dolly", input: { action: "usage" } });
  });
  chief.push(text("A private answer"));
  chief.push(text(""));
  chief.push(text("The worker found the cause."));

  let parent = "";

  worker.push(async () => {
    await report.opened;

    return claude({
      tool: "send_to_session",
      input: { id: parent, message: "Cause: a race in setup." },
    });
  });
  worker.push(text("Reported."));

  await dm("1970.1", "first question");
  await expect.poll(() => chiefBodies.length, { timeout: 15_000 }).toBe(2);
  parent = String((await chiefRecord())?.session);
  await webPrompt("a private steer");
  hold.open();

  await expect
    .poll(async () => (await chiefThreads())?.carried["D0DM:1970.1"]?.messages, {
      timeout: 15_000,
    })
    .toEqual(["1970.1"]);

  // The next message in the thread is answered by a run with nothing to post, and no work routed.
  await chiefRunEnded("A private answer");
  await dm("1970.2", "second question", { thread_ts: "1970.1" });

  await expect
    .poll(async () => (await chiefThreads())?.carried["D0DM:1970.1"]?.messages, {
      timeout: 15_000,
    })
    .toEqual(["1970.1", "1970.2"]);
  expect(replies()).toHaveLength(0);

  // The report is the thread's one answer, and takes both :eyes: off with it.
  report.open();
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(1);
  expect(replies()[0]?.body).toMatchObject({
    channel: "D0DM",
    thread_ts: "1970.1",
    text: "The worker found the cause.",
  });
  await expect.poll(async () => (await chiefThreads())?.carried, { timeout: 5_000 }).toEqual({});
  await expect
    .poll(
      () =>
        posted
          .filter((call) => call.method === "reactions.remove")
          .map((call) => call.body.timestamp)
          .sort(),
      { timeout: 5_000 },
    )
    .toEqual(["1970.1", "1970.2"]);
}, 60_000);

it("carries a thread one silent run answered two of its messages, since it routed work", async () => {
  const { replies, chief, worker, chiefBodies, posted } = fake();
  const hold = gate();
  const cut = gate();
  const report = gate();

  // A web prompt starts a run, held while two messages in one thread arrive: the next run answers
  // both of them, and the routing it does is recorded against the newest of them only.
  chief.push(async () => {
    await hold.opened;

    return claude({ tool: "dolly", input: { action: "usage" } });
  });
  // That run hands work on, then another input steers it short before it answers.
  chief.push(tool("spawn_task", { prompt: "Look into the flaky test", mode: "scratch" }));
  chief.push(async () => {
    await cut.opened;

    return claude({ tool: "dolly", input: { action: "usage" } });
  });
  // The steer's own run answers in the web app, then the worker's report starts the last one.
  chief.push(text("A private answer"));
  chief.push(text("The worker found the cause."));

  let parent = "";

  worker.push(async () => {
    await report.opened;

    return claude({
      tool: "send_to_session",
      input: { id: parent, message: "Cause: a race in setup." },
    });
  });
  worker.push(text("Reported."));

  // Listing sessions creates the chief, as the web app does on first use.
  expect((await SELF.fetch("https://worker/api/sessions", { headers })).status).toBeLessThan(300);

  await webPrompt("start");
  await expect.poll(() => chiefBodies.length, { timeout: 15_000 }).toBe(1);
  await dm("1950.1", "first question");
  await dm("1950.2", "second question", { thread_ts: "1950.1" });
  parent = String((await chiefRecord())?.session);
  hold.open();

  await expect.poll(() => chiefBodies.length, { timeout: 20_000 }).toBe(3);
  await webPrompt("a private steer");
  cut.open();

  // Both messages of the thread are carried to the report the turn routed: neither gets the line
  // saying no answer is coming, and both keep their :eyes:.
  await expect
    .poll(async () => (await chiefThreads())?.carried["D0DM:1950.1"]?.messages, {
      timeout: 15_000,
    })
    .toEqual(["1950.1", "1950.2"]);
  expect(replies()).toHaveLength(0);

  // The report is the thread's one answer, and takes both :eyes: off with it.
  report.open();
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(1);
  expect(replies()[0]?.body).toMatchObject({
    channel: "D0DM",
    thread_ts: "1950.1",
    text: "The worker found the cause.",
  });
  await expect.poll(async () => (await chiefThreads())?.carried, { timeout: 5_000 }).toEqual({});
  await expect
    .poll(
      () =>
        posted
          .filter((call) => call.method === "reactions.remove")
          .map((call) => call.body.timestamp)
          .sort(),
      { timeout: 5_000 },
    )
    .toEqual(["1950.1", "1950.2"]);
}, 60_000);

it("carries a thread whose one turn routes its message twice, and answers it once", async () => {
  const { replies, chief, worker, chiefBodies, posted } = fake();

  // One turn hands the same Slack message to one session twice (a spawn, then a message to it),
  // and to a second session too. The second link to the first session is a no-op, so the message
  // is queued for it once; the turn then ends with no text at all, so the thread is owed the
  // report of the work it routed rather than Dolly's own line.
  chief.push(tool("spawn_task", { prompt: "Look into the flaky test", mode: "scratch" }));
  chief.push((body) =>
    claude({
      tool: "send_to_session",
      input: { id: spawnedIds(body).at(-1) ?? "missing", message: "Also check CI" },
    }),
  );
  chief.push(tool("spawn_task", { prompt: "Check the CI log", mode: "scratch" }));
  chief.push(text(""));
  chief.push(text("Y found the cause."));
  chief.push(text("X found something too."));

  let parent = "";

  const report = (body: string) => {
    if (body.includes("report the result"))
      return claude({
        tool: "send_to_session",
        input: { id: parent, message: "Cause: a race in setup." },
      });

    return claude({ text: "Ready" });
  };

  worker.push(...Array.from({ length: 8 }, () => report));

  await dm("1990.1", "why is the test flaky?");
  await expect.poll(() => chiefBodies.length, { timeout: 20_000 }).toBe(4);

  parent = String((await chiefRecord())?.session);

  const [x, y] = spawnedIds(chiefBodies.join("\n"));

  if (!x || !y) throw new Error("The chief's turn did not spawn two tasks");

  // The duplicate routing left one link per session, and the silent turn is still judged to have
  // routed work for its thread: it is carried, and nothing says no answer is coming.
  const link = {
    channel: "D0DM",
    threadTs: "1990.1",
    message: "1990.1",
    at: expect.any(Number),
    child: true,
  };

  await expect
    .poll(async () => (await chiefThreads())?.carried["D0DM:1990.1"]?.messages, { timeout: 15_000 })
    .toEqual(["1990.1"]);
  expect(Object.values((await chiefThreads())?.origins ?? {})).toEqual([[link], [link]]);
  expect(replies()).toHaveLength(0);

  const ask = (id: string) =>
    SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: "report the result", requestId: crypto.randomUUID() }),
    });

  // The second session reports first: that report is the thread's one answer, and it uses up the
  // message's link in the first session's queue too, wherever it waits there.
  expect((await ask(y)).status).toBeLessThan(300);
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(1);
  expect(replies()[0]?.body).toMatchObject({
    channel: "D0DM",
    thread_ts: "1990.1",
    text: "Y found the cause.",
  });
  await expect.poll(async () => (await chiefThreads())?.carried, { timeout: 5_000 }).toEqual({});
  await expect
    .poll(async () => Object.values((await chiefThreads())?.origins ?? {}), { timeout: 5_000 })
    .toEqual([]);

  // The first session's report has no link left to use, so the thread is not answered twice.
  expect((await ask(x)).status).toBeLessThan(300);
  await chiefAnswered("X found something too.");
  expect(replies()).toHaveLength(1);
  await expect
    .poll(
      () =>
        posted
          .filter((call) => call.method === "reactions.remove")
          .map((call) => call.body.timestamp),
      { timeout: 5_000 },
    )
    .toEqual(["1990.1"]);
}, 60_000);
