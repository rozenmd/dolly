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
import { CHIEF_KEY, type ChiefRecord } from "../src/chief";
import { ingress } from "../src/ingress";
import { SlackChiefThreads } from "../src/slack-chief";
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

/** Fake Slack and Claude: the chief's model requests take `chief` in order, then a plain answer. */
function fake() {
  const posted: Posted[] = [];
  const chiefBodies: string[] = [];
  const chief: Reply[] = [];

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
      chiefBodies.push(body);

      const stream = await (await (chief.shift() ?? text("Done"))(body)).text();

      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }

    throw new Error(`Unexpected request to ${parsed.hostname}`);
  });

  const replies = () => posted.filter((call) => call.method === "chat.postMessage");

  return { posted, replies, chief, chiefBodies };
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
  const { replies, chief, chiefBodies, posted } = fake();

  await dm("1600.1", "hello");
  await expect.poll(() => replies(), { timeout: 15_000 }).toHaveLength(1);

  // A run that ended without text leaves its thread owed an answer to the next run that
  // answers a message in it, not to whatever run happens next.
  await carry("C0OLD", "1.1");

  const requests = chiefBodies.length;
  chief.push(text("A private answer"));
  await webPrompt("a private question");
  await expect.poll(() => chiefBodies.length, { timeout: 15_000 }).toBeGreaterThan(requests);
  await new Promise((resolve) => setTimeout(resolve, 1_000));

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
  const { replies, chief, chiefBodies, posted } = fake();

  chief.push(tool("schedule_prompt", { in_minutes: 5, prompt: "Check the deploy" }));
  chief.push(text("I'll check in five minutes."), text("The deploy finished."));

  await mention("1700.1", "check the deploy in 5 minutes");
  await expect.poll(() => replies(), { timeout: 15_000 }).toHaveLength(1);
  const requests = chiefBodies.length;

  // Seeded after the Slack turn, so only the check-back's run can post to it.
  await carry("C0OLD", "1.1");

  await abortAllDurableObjects();
  await advance(6 * 60_000);
  await expect.poll(() => chiefBodies.length, { timeout: 15_000 }).toBeGreaterThan(requests);
  await new Promise((resolve) => setTimeout(resolve, 1_000));

  expect(posted.some((call) => call.body.channel === "C0OLD")).toBe(false);
  expect(replies()).toHaveLength(1);
  expect((await chiefThreads())?.carried["C0OLD:1.1"]).toBeDefined();
}, 30_000);

it("answers a carried thread once, and only when the run answers a message in it", async () => {
  const { replies, chief, chiefBodies, posted } = fake();
  const first = gate();
  const second = gate();
  const third = gate();

  // The first request is still thinking when a web prompt steers it short.
  chief.push(async () => {
    await first.opened;

    return claude({ tool: "dolly", input: { action: "usage" } });
  });
  chief.push(async () => {
    await second.opened;

    return claude({ text: "A private answer" });
  });
  chief.push(async () => {
    await third.opened;

    return claude({ text: "One answer for the thread" });
  });

  await dm("1800.1", "first question");
  await expect.poll(() => chiefBodies.length, { timeout: 15_000 }).toBe(1);
  await webPrompt("a private steer");
  first.open();

  // The silent run leaves the thread owed an answer and keeps its :eyes:.
  await expect
    .poll(async () => (await chiefThreads())?.carried["D0DM:1800.1"]?.messages, {
      timeout: 15_000,
    })
    .toEqual(["1800.1"]);

  // The web run answers no Slack message: nothing is posted and the carry stays owed.
  second.open();
  await expect.poll(() => chiefBodies.length, { timeout: 15_000 }).toBe(2);
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  expect(replies()).toHaveLength(0);
  expect((await chiefThreads())?.carried["D0DM:1800.1"]).toBeDefined();

  // The run that answers a message in that thread posts once, and both :eyes: come off.
  await dm("1800.2", "second question", { thread_ts: "1800.1" });
  await expect.poll(() => chiefBodies.length, { timeout: 15_000 }).toBe(3);
  third.open();
  await expect.poll(() => replies(), { timeout: 15_000 }).toHaveLength(1);
  await expect
    .poll(
      () =>
        posted
          .filter((call) => call.method === "reactions.remove")
          .map((call) => call.body.timestamp),
      { timeout: 5_000 },
    )
    .toEqual(expect.arrayContaining(["1800.1", "1800.2"]));

  expect(replies().map((call) => [call.body.channel, call.body.thread_ts, call.body.text])).toEqual(
    [["D0DM", "1800.1", "One answer for the thread"]],
  );
  await expect.poll(async () => (await chiefThreads())?.carried, { timeout: 5_000 }).toEqual({});
}, 40_000);
