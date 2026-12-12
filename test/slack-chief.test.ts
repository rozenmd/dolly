import { Harness } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { env } from "cloudflare:workers";
import { DIRECTORY, Projects, projectObjectName } from "../src/projects";
import {
  SELF,
  abortAllDurableObjects,
  createExecutionContext,
  reset,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AUTOMATION_TOOL_TURN_REFUSAL } from "../src/automation-tool";
import { CHIEF_KEY, type ChiefRecord } from "../src/chief";
import { CONNECTIONS_TOOL_TURN_REFUSAL } from "../src/connections-tool";
import { ingress } from "../src/ingress";
import { MCP_REFUSAL } from "../src/mcp";
import {
  SLACK_THREAD_QUIET_MS,
  SlackChiefThreads,
  slackSenderAllowed,
  type SlackSenderCheck,
} from "../src/slack-chief";
import { markdownToSlack, splitSlackMessage } from "../src/slack-events";
import { slackChiefReply, slackRelay, SlackThreads } from "../src/slack-inbox";
import { SlackIngress } from "../src/slack-ingress";
import { Live, Snapshot } from "../src/transcript";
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

/**
 * Deliver one Slack event through the real ingress Worker and its signature check, and expect the
 * answer `status`: 200 for an acknowledged event, an error for one Slack must retry.
 */
async function slack(event: Fields, envelope: Fields = {}, status = 200) {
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

  expect(response.status).toBe(status);
}

const dm = (ts: string, text: string, extra: Fields = {}, status = 200) =>
  slack(
    {
      type: "message",
      channel_type: "im",
      channel: "D0DM",
      user: "UOWNER",
      team: "THOME",
      text,
      ts,
      ...extra,
    },
    {},
    status,
  );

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
 * Fake Slack and Claude. The chief's model requests take `chief` in order, a worker's take
 * `worker`; either falls back to a plain answer. `failPosts` fails that many chat.postMessage
 * calls whose text starts with the given prefix.
 */
function fake() {
  const posted: Posted[] = [];
  const chiefBodies: string[] = [];
  const workerBodies: string[] = [];
  const chief: Reply[] = [];
  const worker: Reply[] = [];
  const failPosts = new Map<string, number>();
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

      if (method === "chat.postMessage")
        for (const [prefix, left] of failPosts)
          if (left > 0 && String(body.text).startsWith(prefix)) {
            failPosts.set(prefix, left - 1);
            posted.push({ method: "failed", body });

            return Response.json({ ok: false, error: "ratelimited" });
          }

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

      const answered = await reply(body);

      // A provider refusal is the model client's to read: pass it through as the answer it is, so a
      // failed request is a failed turn here exactly as on the wire.
      if (!answered.ok) return answered;

      const stream = await answered.text();
      const id = /"id":"(msg_[^"]+)"/.exec(stream)?.[1];

      if (isWorker && id) workerIds.add(id);

      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    }

    throw new Error(`Unexpected request to ${parsed.hostname}`);
  });

  const replies = () => posted.filter((call) => call.method === "chat.postMessage");

  return { posted, replies, chief, worker, chiefBodies, workerBodies, failPosts };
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

const directory = () => env.PROJECTS.getByName(DIRECTORY);

const projectObject = (code: string) => env.PROJECTS.getByName(projectObjectName(code));

async function trackerOn() {
  await directory().setSettings({ enabled: true });
}

async function newTrackerProject(code: string) {
  await directory().createProject(Date.now(), {
    code,
    title: `${code} work`,
    requestId: crypto.randomUUID(),
  });
}

async function sessionCount() {
  const response = await SELF.fetch("https://worker/api/sessions", { headers });

  return (await response.json<unknown[]>()).length;
}

/** The chief's session snapshot, as the web app reads it. */
async function chiefSnapshot() {
  const record = await chiefRecord();
  const response = await SELF.fetch(`https://worker/api/sessions/${record?.session}`, { headers });

  return Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot))(await response.text());
}

/** The chief's transcript entries, as the web app reads them. */
async function chiefEntries() {
  return (await chiefSnapshot()).entries;
}

/**
 * Wait until the chief's run has ended with `answer` in its transcript, and every task the run
 * left in its background context has finished: the run-end relay and the Slack reply it starts
 * post after the run. A test asserting that nothing was posted must not race the run it is about.
 */
async function chiefAnswered(answer: string) {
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

it("gives a Slack-driven chief the tracker, and the same cost as a web turn", async () => {
  const { chief, chiefBodies, replies } = fake();

  await trackerOn();
  await newTrackerProject("ACME");
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    agent["redaction"]?.invalidate();
  });
  await sessionCount();

  const access = vi.spyOn(Projects.prototype, "issuesAccess");
  const creates = vi.spyOn(Projects.prototype, "createIssue");
  const baseline = { access: access.mock.calls.length, creates: creates.mock.calls.length };

  const sequence = (prefix: string) => [
    tool("issues", { action: "projects" }),
    tool("issues", {
      action: "create",
      title: `${prefix} default`,
      description: `${prefix} ${"x".repeat(190)}${claudeToken}`,
      requestId: crypto.randomUUID(),
    }),
    tool("issues", {
      action: "create",
      project: "ACME",
      title: `${prefix} named`,
      requestId: crypto.randomUUID(),
    }),
    tool("issues", { action: "list", project: "GEN", limit: 10 }),
    text(`${prefix} done`),
  ];

  chief.push(...sequence("slack"));
  await dm("900.1", "tracker");
  await chiefAnswered("slack done");

  const slack = {
    access: access.mock.calls.length - baseline.access,
    creates: creates.mock.calls.length - baseline.creates,
  };

  expect(slack).toEqual({ access: 3, creates: 2 });
  expect(replies().at(-1)?.body.text).toBe("slack done");
  expect(chiefBodies.join("\n")).toContain("descriptionClipped");

  const gen = (await projectObject("GEN").listIssues({})).issues;
  const acme = (await projectObject("ACME").listIssues({})).issues;

  expect(gen.map((issue) => issue.title)).toContain("slack default");
  expect(acme.map((issue) => issue.title)).toEqual(["slack named"]);
  expect(JSON.stringify(gen)).not.toContain(claudeToken);
  expect(JSON.stringify(gen)).toContain("[redacted");

  chief.push(...sequence("web"));
  await webPrompt("tracker");
  await chiefAnswered("web done");

  const web = {
    access: access.mock.calls.length - baseline.access - slack.access,
    creates: creates.mock.calls.length - baseline.creates - slack.creates,
  };

  expect(web).toEqual(slack);

  chief.push(...sequence("slack2"));
  await dm("901.1", "tracker again");
  await chiefAnswered("slack2 done");

  const slackAgain = {
    access: access.mock.calls.length - baseline.access - slack.access - web.access,
    creates: creates.mock.calls.length - baseline.creates - slack.creates - web.creates,
  };

  expect(slackAgain).toEqual(slack);
  expect((await projectObject("GEN").listIssues({})).issues.map((issue) => issue.title)).toEqual(
    expect.arrayContaining(["slack default", "web default", "slack2 default"]),
  );
}, 60_000);

it("keeps a Slack chief's spawned worker out of another project", async () => {
  const { chief, worker, workerBodies } = fake();

  await trackerOn();
  await newTrackerProject("ACME");
  await sessionCount();

  const creates = vi.spyOn(Projects.prototype, "createIssue");

  chief.push(
    tool("spawn_task", { prompt: "File it as a worker", mode: "scratch" }),
    text("Worker started"),
  );
  worker.push(
    tool("issues", {
      action: "create",
      project: "ACME",
      title: "Worker named",
      requestId: crypto.randomUUID(),
    }),
    text("Worker done"),
  );

  await dm("902.1", "spawn a worker");
  await chiefAnswered("Worker started");
  await expect.poll(() => workerBodies.join("\n"), { timeout: 20_000 }).toContain("Only the chief");

  expect(creates).not.toHaveBeenCalled();
  expect((await projectObject("ACME").listIssues({})).issues).toEqual([]);
}, 60_000);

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

it("decides who may drive the chief from Slack under either rule", () => {
  const check = (change: Partial<SlackSenderCheck>): SlackSenderCheck => ({
    user: "UOWNER",
    members: ["UOWNER"],
    sharedChannel: false,
    knownThread: false,
    ...change,
  });

  const cases: [Partial<SlackSenderCheck>, string, string][] = [
    // [check, rule A ("listed"), rule B ("workspace")]
    [{}, "ok", "ok"],
    [{ user: "USTRANGER" }, "not_listed", "not_listed"],
    [{ members: [] }, "no_members", "ok"],
    [{ user: "USTRANGER", knownThread: true }, "not_listed", "ok"],
    [{ sharedChannel: true }, "shared_channel", "ok"],
  ];

  const outcome = (decision: ReturnType<typeof slackSenderAllowed>) =>
    decision.ok ? "ok" : decision.reason;

  for (const [change, listed, workspace] of cases) {
    expect(outcome(slackSenderAllowed("listed", check(change))), JSON.stringify(change)).toBe(
      listed,
    );
    expect(outcome(slackSenderAllowed("workspace", check(change))), JSON.stringify(change)).toBe(
      workspace,
    );
  }
});

it("migrates a Slack reply or relay task stored before its input changed", () => {
  // Reservation calls these for a task created by an older version, so a deploy never resumes one
  // into phases that expect fields its input does not have.
  const replies = slackChiefReply({
    post: () => Effect.void,
    working: () => Effect.void,
    enabled: () => Effect.succeed(true),
  });

  const relays = slackRelay(replies);

  // Version 1 of the reply task carried the answer entry itself, and `messages` was optional.
  expect(
    replies.definition.migrate?.(
      { channel: "D0DM", threadTs: "1.1", answer: "7", messages: ["1.1"] },
      { phase: "start" },
      1,
    ),
  ).toEqual({
    input: { channel: "D0DM", threadTs: "1.1", source: { answer: "7" }, messages: ["1.1"] },
    checkpoint: { phase: "start" },
  });

  // Version 1 of the relay task did not say whether the turn routed work: every message a run
  // ended without text on was carried, which is what `routed: true` keeps doing.
  expect(
    relays.definition.migrate?.(
      {
        answer: "7",
        threads: [{ channel: "C0CHAN", threadTs: "2.2" }],
        direct: [{ channel: "D0DM", threadTs: "1.1", ts: "1.1" }],
      },
      { phase: "relay" },
      1,
    ),
  ).toEqual({
    input: {
      answer: "7",
      threads: [{ channel: "C0CHAN", threadTs: "2.2" }],
      direct: [{ channel: "D0DM", threadTs: "1.1", ts: "1.1", routed: true }],
    },
    checkpoint: { phase: "relay" },
  });
});

it("formats tables and nested lists for Slack and splits long replies at safe boundaries", () => {
  expect(
    markdownToSlack(
      "## Status\n\n| PR | State |\n| --- | :---: |\n| **#12** | merged |\n| #7 | open |\n\n- top\n  - nested\n    - deeper\n\nSee [the docs](https://example.com).",
    ),
  ).toBe(
    [
      "*Status*",
      "",
      "```",
      "PR   State",
      "---  ------",
      "#12  merged",
      "#7   open",
      "```",
      "",
      "• top",
      " • nested",
      "  • deeper",
      "",
      "See <https://example.com|the docs>.",
    ].join("\n"),
  );

  // Paragraphs are packed while they fit; nothing is dropped or truncated.
  const paragraphs = ["a".repeat(60), "b".repeat(60), "c".repeat(60)].join("\n\n");
  expect(splitSlackMessage(paragraphs, 130)).toEqual([
    `${"a".repeat(60)}\n\n${"b".repeat(60)}`,
    "c".repeat(60),
  ]);

  // A code block too long for one message is closed and reopened, never cut inside the fence.
  const code = `\`\`\`ts\n${Array.from({ length: 6 }, (_, line) => `line ${line} ${"x".repeat(20)}`).join("\n")}\n\`\`\``;
  const chunks = splitSlackMessage(code, 80);
  expect(chunks.length).toBeGreaterThan(1);

  for (const chunk of chunks) {
    expect(chunk.length).toBeLessThanOrEqual(80);
    expect(chunk.startsWith("```ts\n")).toBe(true);
    expect(chunk.endsWith("\n```")).toBe(true);
  }

  expect(chunks.join("\n").match(/line \d/g)).toHaveLength(6);

  // Content written straight after the backticks is no language tag: the long first line goes
  // into the body and every chunk still fits, so splitting always finishes.
  const opener = `\`\`\`${"{".repeat(200)}\nend\n\`\`\``;
  const split = splitSlackMessage(opener, 80);

  for (const chunk of split) expect(chunk.length).toBeLessThanOrEqual(80);

  expect(split.join("").replaceAll(/[^{]/g, "")).toHaveLength(200);
  expect(split.at(-1)).toContain("end");
});

it("delivers a DM into the chief, not a new session, and answers in its thread", async () => {
  const { posted, replies, chiefBodies } = fake();
  // Listing sessions creates the chief, as the web app does on first use.
  const before = await sessionCount();
  expect(await chiefRecord()).toBeDefined();

  await dm("100.1", "<@UBOT> what is **this**?");
  // Slack's retry of the same message is admitted once.
  await dm("100.1", "<@UBOT> what is **this**?");

  await expect.poll(() => replies(), { timeout: 15_000 }).toHaveLength(1);
  await expect.poll(() => posted.at(-1)?.method, { timeout: 5_000 }).toBe("reactions.remove");

  expect(posted.map((call) => [call.method, call.body.name ?? call.body.text])).toEqual([
    ["reactions.add", "eyes"],
    ["chat.postMessage", "Done"],
    ["reactions.remove", "eyes"],
  ]);
  expect(replies()[0]?.body).toMatchObject({ channel: "D0DM", thread_ts: "100.1" });

  // No Slack session was started or mapped.
  expect(await sessionCount()).toBe(before);

  const mapped = await runInDurableObject(env.AGENT.getByName("owner"), async () =>
    harnesses.at(-1)!.snapshot(SlackThreads, BACKGROUND_CONTEXT),
  );

  expect(Object.keys(mapped?.threads ?? {})).toEqual([]);

  // The model reads a one-line header, then the message.
  expect(chiefBodies).toHaveLength(1);
  expect(chiefBodies[0]).toContain(
    JSON.stringify("[Slack message from Ada Owner (<@UOWNER>) in a DM]\n\nwhat is **this**?").slice(
      1,
      -1,
    ),
  );
  expect(chiefBodies[0]).not.toContain("Other people in this channel");

  // The transcript keeps where it came from for the web app's label.
  const entries = await chiefEntries();
  expect(entries.find((entry) => entry.kind === "app.slack")?.data).toEqual({
    channel: "D0DM",
    threadTs: "100.1",
    ts: "100.1",
    userId: "UOWNER",
    name: "Ada Owner",
    place: "DM",
  });
}, 30_000);

it("tells the chief when a channel can read the reply, and names files it can't attach", async () => {
  const { replies, chiefBodies } = fake();

  await mention("110.1", "look at this", {
    files: [
      {
        id: "F1",
        name: "notes.txt",
        mimetype: "text/plain",
        url_private: "https://files.slack.com/notes.txt",
      },
    ],
  });

  await expect.poll(() => replies(), { timeout: 15_000 }).toHaveLength(1);
  expect(replies()[0]?.body).toMatchObject({ channel: "C0CHAN", thread_ts: "110.1" });
  expect(chiefBodies[0]).toContain(
    JSON.stringify(
      "[Slack message from Ada Owner (<@UOWNER>) in #eng]\nOther people in this channel can read your reply.\n\nlook at this\n\nNot attached (only images are supported): notes.txt",
    ).slice(1, -1),
  );
}, 30_000);

it("admits only listed members under the default rule, and never partners or shared channels", async () => {
  const { posted, replies, chiefBodies } = fake();

  await dm("200.1", "first");
  await expect.poll(() => replies(), { timeout: 15_000 }).toHaveLength(1);

  // Unlisted, even replying in a thread the chief has taken; another team; a shared channel.
  await dm("201.1", "hi", { user: "USTRANGER" });
  await dm("202.1", "more", { user: "USTRANGER", thread_ts: "200.1" });
  await dm("203.1", "hi", { team: "TOTHER" });
  await slack(
    {
      type: "app_mention",
      channel: "C0SHARED",
      user: "UOWNER",
      team: "THOME",
      text: "hi",
      ts: "205.1",
    },
    { is_ext_shared_channel: true },
  );
  // A listed teammate may.
  await dm("206.1", "from a teammate", { user: "UPARTNER" });

  await expect.poll(() => replies(), { timeout: 15_000 }).toHaveLength(2);
  const reached = chiefBodies.join("\n");
  expect(reached).toContain("from a teammate");
  expect(reached).not.toContain("USTRANGER");
  expect(posted.some((call) => call.body.channel === "C0SHARED")).toBe(false);

  // An empty members list admits nobody.
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("slack:profile", { ...profile, members: [] });
  });
  const count = posted.length;
  await dm("207.1", "anyone?");
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(posted.length).toBe(count);
}, 30_000);

it("refuses a Slack message when the chief's record names no conversation", async () => {
  const { replies, posted } = fake();

  // What the agent logs while the webhook is answered: the intake's refusal must be its own, typed
  // and logged, and not a throw from inside task creation (`Tx.createTask() requires …`).
  const logged: string[] = [];

  const capture = (...args: unknown[]) => {
    logged.push(
      args
        .map((arg) => {
          if (Schema.is(Schema.String)(arg)) return arg;

          try {
            return JSON.stringify(arg);
          } catch {
            return String(arg);
          }
        })
        .join(" "),
    );
  };

  for (const method of ["log", "error", "warn", "info"] as const)
    vi.spyOn(console, method).mockImplementation(capture);

  // A record naming no conversation and no home `owner` minted for it: a chief in an object of its
  // own whose object this `owner` has no record of (chief.ts). One with a home is delivered to that
  // object instead (test/slack-chief-remote.test.ts).
  const session = "AbCdEfGhIjKlMnOp";

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put(CHIEF_KEY, { session } satisfies ChiefRecord);
  });

  const before = await sessionCount();

  // The intake refuses, so the webhook answers an error and Slack retries the message rather than
  // it being lost in a task created against no conversation at all.
  await dm("500.1", "hello", {}, 503);

  // Nothing was admitted, nothing was rewritten, and no chief was created beside the record.
  expect(await chiefRecord()).toEqual({ session });
  expect(await sessionCount()).toBe(before);
  // No :eyes: on the message and no reply in its thread: it never reached a session.
  expect(posted.map((call) => call.method)).not.toContain("reactions.add");
  expect(replies()).toHaveLength(0);
  // The logged refusal is the intake's own, with the record it could not deliver to: no
  // conversation here, and no object of its own that `owner` recorded a home for either.
  expect(logged.join("\n")).toContain("chief-record-without-home");
  expect(logged.join("\n")).not.toContain("requires options.conversationId");
});

it("posts a failed model request in the thread, and clears :eyes:", async () => {
  const { posted, replies, chief } = fake();

  await SELF.fetch("https://worker/api/sessions", { headers });
  await chiefRecord();

  // A model request the provider refuses: the turn ends failed, as a provider outage makes it.
  chief.push(() => Response.json({ error: { message: "Model unavailable" } }, { status: 400 }));

  await dm("900.1", "hello");

  await expect.poll(() => replies(), { timeout: 30_000 }).toHaveLength(1);

  const [post] = replies();

  expect(post?.body).toMatchObject({ channel: "D0DM", thread_ts: "900.1" });
  expect(String(post?.body.text)).toContain("Run failed");

  // :eyes: came off, exactly as after an answer.
  expect(
    posted
      .filter((call) => call.method === "reactions.add" || call.method === "reactions.remove")
      .map((call) => `${call.method}:${call.body.name}`),
  ).toEqual(["reactions.add:eyes", "reactions.remove:eyes"]);
}, 90_000);

it("leaves a stopped turn as it is: no reply, and :eyes: still on (main's behaviour)", async () => {
  // MEASURED, and pinned so the two homes cannot drift: when a Slack-started turn is stopped from
  // the web app, today's chief posts nothing in the thread and leaves the :eyes: reaction on — the
  // delivery task is gone, and the run-end relay only runs for a turn that answered. A chief in its
  // own object does the same (test/slack-chief-remote.test.ts asserts the same two things). Fixing
  // it here would change the chief `owner` hosts, so it is not this PR's to change.
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));

  const { posted, replies, chief, chiefBodies } = fake();

  chief.push(async () => {
    await opened;

    return claude({ text: "Late answer" });
  });

  await SELF.fetch("https://worker/api/sessions", { headers });

  const record = await chiefRecord();
  const id = String(record?.session);

  await dm("901.1", "hello");
  await expect.poll(() => chiefBodies.length, { timeout: 20_000 }).toBe(1);

  // Stopped from the web app, as the stop button does: the stop waits for the turn it stops, so it
  // is sent while the answer is still held and the answer is released as it goes.
  const stopping = SELF.fetch(`https://worker/api/sessions/${id}/abort`, {
    method: "POST",
    headers,
  });

  open();

  expect((await stopping).status).toBeLessThan(300);

  // Give the delivery everything it could do after the stop, then look.
  await new Promise((resolve) => setTimeout(resolve, 5000));

  expect(replies()).toEqual([]);
  expect(
    posted
      .filter((call) => call.method === "reactions.add" || call.method === "reactions.remove")
      .map((call) => `${call.method}:${call.body.name}`),
  ).toEqual(["reactions.add:eyes"]);
}, 90_000);

it("costs the chief owner hosts exactly what it did: one counted Slack event, no new state", async () => {
  const { replies, chief } = fake();

  await SELF.fetch("https://worker/api/sessions", { headers });

  // A first event, so everything an instance reads once is read before this measurement.
  await dm("902.1", "warm up");
  await expect.poll(() => replies(), { timeout: 30_000 }).toHaveLength(1);

  const owner = env.AGENT.getByName("owner");

  const ops = await runInDurableObject(owner, (_, state) => {
    const spies = {
      get: vi.spyOn(state.storage, "get"),
      put: vi.spyOn(state.storage, "put"),
      list: vi.spyOn(state.storage, "list"),
      delete: vi.spyOn(state.storage, "delete"),
    };

    for (const spy of Object.values(spies)) spy.mockClear();

    return spies;
  });

  const harness = harnesses.at(-1)!;
  const snapshot = vi.spyOn(harness, "snapshot");
  const commit = vi.spyOn(harness, "commit");

  await dm("903.1", "hello again");

  await expect.poll(() => replies(), { timeout: 30_000 }).toHaveLength(2);

  // Drain the run-end tasks too (the relay), so the counts cover the whole event.
  await expect
    .poll(
      () =>
        runInDurableObject(
          env.AGENT.getByName("owner"),
          async () => (await harnesses.at(-1)!.inspect(BACKGROUND_CONTEXT)).tasks.length,
        ),
      { timeout: 20_000 },
    )
    .toBe(0);

  // The counts main's chief pays for one delivered message, pinned: the profile (twice: the intake
  // and the host's own call), the chief record and the sender's thread state on the intake side, the
  // credential and model reads `ensureChief` makes, and the delivery's own writes. Nothing here is
  // this PR's to change — a chief in an object of its own pays these in its own object instead — so
  // any movement here is a regression on the existing chief and fails this test.
  // MEASURED on this head and pinned: the profile (intake, then each host call), the account's
  // connections and models, `chief:session`, the chief's name and metadata, the thread snapshots the
  // intake and the delivery make, and the delivery's own writes. Nothing of this PR moves them — the
  // chief in an object of its own pays the same work in its own object — so a change here is a
  // regression on the existing chief and fails this test.
  expect({
    get: ops.get.mock.calls.length,
    put: ops.put.mock.calls.length,
    list: ops.list.mock.calls.length,
    delete: ops.delete.mock.calls.length,
    snapshot: snapshot.mock.calls.length,
    commit: commit.mock.calls.length,
  }).toEqual({ get: 22, put: 3, list: 0, delete: 1, snapshot: 19, commit: 1 });

  // Nothing of the session-object path is touched for it: no home, no open marker, no switch write.
  // SAFETY: a storage `get` spy records either one key or the array of keys it batched.
  const keys = ops.get.mock.calls.map((call) =>
    Array.isArray(call[0]) ? (call[0] as unknown[]).map(String) : String(call[0]),
  );

  expect(
    keys.flat().filter((key) => key.startsWith("home:") || key.startsWith("create-open:")),
  ).toEqual([]);
  // SAFETY: a storage `put` spy records the value object it wrote.
  expect(ops.put.mock.calls.flatMap((call) => Object.keys(call[0] as object))).not.toContain(
    "settings:session-objects",
  );

  expect(chief).toBeDefined();
}, 90_000);

it("says in the thread when no model is connected", async () => {
  const { replies } = fake();
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:anthropic");
  });

  await dm("300.1", "hello");

  expect(replies()).toHaveLength(1);
  expect(replies()[0]?.body.text).toContain("No model is connected");
  expect(await chiefRecord()).toBeUndefined();
});

it("folds Slack and web messages into a running turn and answers each Slack thread once", async () => {
  const { replies, chief, chiefBodies, posted } = fake();
  const hold = gate();

  // The first turn hands work on, then calls a tool and is held there while more messages arrive.
  chief.push(tool("spawn_task", { prompt: "Look into the flaky test", mode: "scratch" }));
  chief.push(async () => {
    await hold.opened;

    return claude({ tool: "dolly", input: { action: "usage" } });
  });
  chief.push(text("Answer to all four"), text("Web only answer"));

  await dm("400.1", "thread A");
  await expect.poll(() => chiefBodies.length, { timeout: 15_000 }).toBe(2);
  await webPrompt("from the web app");
  await mention("401.1", "thread B");
  // Thread A asks again, so the folded turn answers the thread the silent run was answering.
  await dm("400.2", "thread A again", { thread_ts: "400.1" });
  hold.open();

  await expect.poll(() => replies(), { timeout: 15_000 }).toHaveLength(2);
  // The steers cut the silent first request short; the next request reads all four.
  expect(chiefBodies[2]).toContain("thread A");
  expect(chiefBodies[2]).toContain("from the web app");
  expect(chiefBodies[2]).toContain("thread B");
  expect(chiefBodies[2]).toContain("thread A again");
  // Thread A keeps its :eyes: until its answer is posted, then both of its messages lose it.
  await expect
    .poll(
      () =>
        posted
          .filter((call) => call.method === "reactions.remove" && call.body.channel === "D0DM")
          .map((call) => call.body.timestamp)
          .sort(),
      { timeout: 5_000 },
    )
    .toEqual(["400.1", "400.2"]);
  expect(
    posted.findIndex((call) => call.method === "reactions.remove" && call.body.channel === "D0DM"),
  ).toBeGreaterThan(
    posted.findIndex((call) => call.method === "chat.postMessage" && call.body.channel === "D0DM"),
  );
  expect(
    replies()
      .map((call) => [call.body.channel, call.body.thread_ts, call.body.text])
      .sort(),
  ).toEqual([
    ["C0CHAN", "401.1", "Answer to all four"],
    ["D0DM", "400.1", "Answer to all four"],
  ]);
  expect((await chiefThreads())?.carried).toEqual({});

  // A turn with no Slack message in it is never posted to Slack.
  await webPrompt("just the web");
  await chiefAnswered("Web only answer");
  expect(replies()).toHaveLength(2);
}, 30_000);

it("posts the chief's answer to a spawned task's report in the thread that asked", async () => {
  const { replies, chief, worker, chiefBodies } = fake();
  const hold = gate();

  chief.push(tool("spawn_task", { prompt: "Look into the flaky test", mode: "scratch" }));
  chief.push(text("A worker is on it."), text("The worker found the cause."));

  // The worker reports back once the chief has answered Slack.
  let parent = "";
  worker.push(async () => {
    await hold.opened;

    return claude({
      tool: "send_to_session",
      input: { id: parent, message: "Cause: a race in setup." },
    });
  });
  worker.push(text("Reported."));

  await dm("500.1", "why is the test flaky?");
  await expect.poll(() => replies(), { timeout: 15_000 }).toHaveLength(1);
  expect(replies()[0]?.body.text).toBe("A worker is on it.");
  parent = String((await chiefRecord())?.session);
  hold.open();

  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(2);
  expect(chiefBodies.at(-1)).toContain("Cause: a race in setup.");
  expect(replies()[1]?.body).toMatchObject({
    channel: "D0DM",
    thread_ts: "500.1",
    text: "The worker found the cause.",
  });
}, 40_000);

/** The chief's conversation id, with the chief created (as the web app does on first use). */
async function chiefSession() {
  await sessionCount();

  return String((await chiefRecord())?.session);
}

/** The id a spawn result names, from the transcript a model request carries. */
const spawnedId = (body: string) => /Spawned task `([^`]+)`/.exec(body)?.[1];

/** Every id a spawn result names, in the order the request's transcript carries them. */
const spawnedIds = (body: string) =>
  [...body.matchAll(/Spawned task `([^`]+)`/g)].flatMap((match) => match[1] ?? []);

it("posts nothing when a check-back the chief scheduled during a Slack turn runs", async () => {
  const { replies, chief } = fake();

  chief.push(tool("schedule_prompt", { in_minutes: 5, prompt: "Check the deploy" }));
  chief.push(text("I'll check in five minutes."), text("The deploy finished."));

  await mention("600.1", "check the deploy in 5 minutes");
  await expect.poll(() => replies(), { timeout: 15_000 }).toHaveLength(1);

  await abortAllDurableObjects();
  await advance(6 * 60_000);
  // The check-back did run in the chief; only its answer stays out of Slack.
  await chiefAnswered("The deploy finished.");
  expect(replies()).toHaveLength(1);
}, 30_000);

it("posts nothing after a Slack turn that spawns a child and ends", async () => {
  const { replies, chief, worker } = fake();

  // The Slack turn spawns a child and answers; it arms no wait, so the child's turn end does
  // not wake the chief. Nothing the turn started may reach the thread after its run ends.
  chief.push(tool("spawn_task", { prompt: "Child job", mode: "scratch" }));
  chief.push(text("Watching it."));
  worker.push(text("Child finished"));

  await dm("1200.1", "watch the child");
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(1);
  // The Slack turn is over; the child finishing may answer the chief, in the web app only.
  await chiefAnswered("Watching it.");
  expect(replies()).toHaveLength(1);
}, 40_000);

it("posts no web-chat answer to a thread that had a Slack message earlier", async () => {
  const { replies, chief } = fake();

  chief.push(text("Hello."), text("Web only."));

  await dm("1100.1", "hello");
  await expect.poll(() => replies(), { timeout: 15_000 }).toHaveLength(1);

  await webPrompt("just the web");
  await chiefAnswered("Web only.");
  expect(replies()).toHaveLength(1);
}, 30_000);

it("posts a routed session's result once, and nothing from its later reports", async () => {
  const { replies, chief, worker, chiefBodies } = fake();
  const parent = await chiefSession();

  worker.push(
    () => claude({ tool: "send_to_session", input: { id: parent, message: "First finding" } }),
    text("Reported."),
    () => claude({ tool: "send_to_session", input: { id: parent, message: "Second finding" } }),
    text("Reported."),
  );

  chief.push(tool("spawn_task", { prompt: "Look into the flaky test", mode: "scratch" }));
  chief.push(
    text("A worker is on it."),
    text("The worker found the cause."),
    text("It also found a second thing."),
  );

  await dm("500.1", "why is the test flaky?");
  // The message's own reply, then the one result of the work it routed.
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(2);
  expect(replies().map((call) => [call.body.thread_ts, call.body.text])).toEqual([
    ["500.1", "A worker is on it."],
    ["500.1", "The worker found the cause."],
  ]);

  // The same session reports again in a later turn. The chief answers it in the web app only.
  const child = spawnedId(chiefBodies.join("\n"));

  if (!child) throw new Error("The chief's turn did not spawn a task");

  const again = await SELF.fetch(`https://worker/api/sessions/${child}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content: "anything else?", requestId: crypto.randomUUID() }),
  });

  expect(again.status).toBeLessThan(300);

  await chiefAnswered("It also found a second thing.");
  expect(replies()).toHaveLength(2);
}, 40_000);

it("answers a Slack message once when its work is routed twice to one session", async () => {
  const { replies, chief, worker, chiefBodies } = fake();
  const parent = await chiefSession();

  // The spawned session reports when it is asked to; its other turns say nothing worth posting.
  const report = (body: string) => {
    if (body.includes("report the first result"))
      return claude({ tool: "send_to_session", input: { id: parent, message: "First finding" } });

    if (body.includes("report the second result"))
      return claude({ tool: "send_to_session", input: { id: parent, message: "Second finding" } });

    return claude({ text: "Ready" });
  };

  worker.push(...Array.from({ length: 8 }, () => report));

  // One turn of the chief routes the same Slack message's work to the same session twice.
  chief.push(tool("spawn_task", { prompt: "Look into the flaky test", mode: "scratch" }));
  chief.push((body) =>
    claude({
      tool: "send_to_session",
      input: { id: spawnedId(body) ?? "missing", message: "Also check CI" },
    }),
  );
  chief.push(
    text("A worker is on it."),
    text("The worker found the cause."),
    text("Nothing to add."),
  );

  await dm("1500.1", "why is the test flaky?");
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(1);
  expect(replies()[0]?.body).toMatchObject({ channel: "D0DM", thread_ts: "1500.1" });

  // Handed over twice in one turn, the message is queued for that session once.
  expect(Object.values((await chiefThreads())?.origins ?? {})).toEqual([
    [
      {
        channel: "D0DM",
        threadTs: "1500.1",
        message: "1500.1",
        at: expect.any(Number),
        child: true,
      },
    ],
  ]);

  const child = spawnedId(chiefBodies.join("\n"));

  if (!child) throw new Error("The chief's turn did not spawn a task");

  const ask = (content: string) =>
    SELF.fetch(`https://worker/api/sessions/${child}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
    });

  // The first report is the message's one routed answer.
  expect((await ask("report the first result")).status).toBeLessThan(300);
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(2);
  expect(replies()[1]?.body).toMatchObject({
    channel: "D0DM",
    thread_ts: "1500.1",
    text: "The worker found the cause.",
  });

  // Its second report has no link left to use: nothing more is posted in the thread.
  expect((await ask("report the second result")).status).toBeLessThan(300);
  await expect.poll(() => chiefBodies.join("\n"), { timeout: 20_000 }).toContain("Second finding");
  await chiefAnswered("Nothing to add.");
  expect(replies()).toHaveLength(2);
}, 40_000);

it("posts nothing for work handed on while answering a routed report", async () => {
  const { replies, chief, worker } = fake();
  const parent = await chiefSession();
  const direct = gate();
  const routed = gate();
  const unrelated = gate();

  // Only the child the Slack turn spawned may answer the thread. While answering its report the
  // chief hands work to another child; that child's report is not the Slack message's result.
  const report = async (body: string) => {
    if (body.includes("B: a private update")) return claude({ text: "Reported." });

    if (body.includes("Child B")) {
      await unrelated.opened;

      return claude({
        tool: "send_to_session",
        input: { id: parent, message: "B: a private update" },
      });
    }

    if (body.includes("A: the cause is a race")) return claude({ text: "Reported." });

    await direct.opened;

    return claude({
      tool: "send_to_session",
      input: { id: parent, message: "A: the cause is a race" },
    });
  };

  // The child reports once, then again: only the first report is the Slack message's result.
  worker.push(report, report, report, report);

  chief.push(tool("spawn_task", { prompt: "Child A", mode: "scratch" }));
  chief.push(text("A worker is on it."));
  chief.push(
    tool("spawn_task", { prompt: "Child B", mode: "scratch" }),
    text("A found the cause."),
  );
  chief.push(text("B is done too."));

  await dm("1300.1", "why is the test flaky?");
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(1);
  direct.open();
  // A's report is the Slack message's one result.
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(2);
  routed.open();
  unrelated.open();

  // B's report, handed on while answering A, is answered in the chief and does not reach Slack.
  await chiefAnswered("B is done too.");
  expect(replies()).toHaveLength(2);
}, 40_000);

it("posts one later answer when a Slack turn routes work to two sessions", async () => {
  const { replies, chief, worker } = fake();
  const parent = await chiefSession();
  const firstDone = gate();
  const secondDone = gate();

  // The turn spawns two tasks. The first to report is the message's one later answer.
  const report = async (body: string) => {
    if (body.includes("First child is done")) return claude({ text: "Reported." });

    if (body.includes("Second child is done")) return claude({ text: "Reported." });

    if (body.includes("First child")) {
      await firstDone.opened;

      return claude({
        tool: "send_to_session",
        input: { id: parent, message: "First child is done" },
      });
    }

    await secondDone.opened;

    return claude({
      tool: "send_to_session",
      input: { id: parent, message: "Second child is done" },
    });
  };

  worker.push(report, report, report, report);

  chief.push(tool("spawn_task", { prompt: "First child", mode: "scratch" }));
  chief.push(tool("spawn_task", { prompt: "Second child", mode: "scratch" }));
  chief.push(text("Two workers are on it."), text("One is done."), text("The other is done too."));

  await dm("1400.1", "check both");
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(1);

  // Each session holds one link to the one message: whichever reports first uses it up.
  const link = {
    channel: "D0DM",
    threadTs: "1400.1",
    message: "1400.1",
    at: expect.any(Number),
    child: true,
  };

  expect(Object.values((await chiefThreads())?.origins ?? {})).toEqual([[link], [link]]);

  firstDone.open();
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(2);
  expect(replies().map((call) => call.body.text)).toEqual([
    "Two workers are on it.",
    "One is done.",
  ]);

  // The first report took the message's one later answer: neither session is owed another.
  expect(Object.values((await chiefThreads())?.origins ?? {})).toEqual([]);

  secondDone.open();
  await chiefAnswered("The other is done too.");
  expect(replies()).toHaveLength(2);
}, 40_000);

it("answers each Slack message that routed work to one session, oldest first, once", async () => {
  const { replies, chief, worker, chiefBodies, workerBodies } = fake();
  const parent = await chiefSession();
  const routed = gate();

  // The child is idle after its first turn, then reports twice: once while the second Slack
  // message is still waiting, and once after the first message's answer used up its own link.
  worker.push(
    text("Ready"),
    async () => {
      await routed.opened;

      return claude({ tool: "send_to_session", input: { id: parent, message: "A: first" } });
    },
    text("Reported."),
    () => claude({ tool: "send_to_session", input: { id: parent, message: "A: second" } }),
    text("Reported."),
  );

  chief.push(tool("spawn_task", { prompt: "Check the deploy", mode: "scratch" }));
  chief.push(text("A worker is on it."));

  await mention("2001.1", "check the deploy");
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(1);

  // A second Slack message in another thread hands more work to the same session.
  const child = spawnedId(chiefBodies.join("\n"));

  if (!child) throw new Error("The chief's turn did not spawn a task");

  chief.push(() =>
    claude({ tool: "send_to_session", input: { id: child, message: "Also check CI" } }),
  );
  chief.push(text("Asked them to check CI too."));
  chief.push(text("The first is done."), text("The second is done."));

  await dm("2000.1", "also check CI");
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(2);

  // The first report answers the message asked first; the second message keeps its own link.
  routed.open();
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(3);
  // Once the child's turn has finished, a new message starts a turn of its own rather than
  // steering the one that reported.
  await expect.poll(() => workerBodies.length, { timeout: 20_000 }).toBeGreaterThanOrEqual(3);

  const again = await SELF.fetch(`https://worker/api/sessions/${child}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content: "anything else?", requestId: crypto.randomUUID() }),
  });

  expect(again.status).toBeLessThan(300);
  await expect
    .poll(() => replies().map((call) => [call.body.channel, call.body.thread_ts, call.body.text]), {
      timeout: 20_000,
    })
    .toEqual([
      ["C0CHAN", "2001.1", "A worker is on it."],
      ["D0DM", "2000.1", "Asked them to check CI too."],
      ["C0CHAN", "2001.1", "The first is done."],
      ["D0DM", "2000.1", "The second is done."],
    ]);
  await chiefAnswered("The second is done.");
  expect(replies()).toHaveLength(4);
}, 40_000);

it("posts no second answer when a message routed to two sessions waits behind another", async () => {
  const { replies, chief, worker, chiefBodies } = fake();
  const parent = await chiefSession();
  const yReport = gate();
  const xFirst = gate();
  const xAgain = gate();

  // Both sessions report when they are asked to; their other turns say nothing worth posting.
  const report = async (body: string) => {
    if (body.includes("report Y")) {
      await yReport.opened;

      return claude({
        tool: "send_to_session",
        input: { id: parent, message: "Y: the second finding" },
      });
    }

    if (body.includes("report X first")) {
      await xFirst.opened;

      return claude({
        tool: "send_to_session",
        input: { id: parent, message: "X: the first finding" },
      });
    }

    if (body.includes("report X again")) {
      await xAgain.opened;

      return claude({
        tool: "send_to_session",
        input: { id: parent, message: "X: a later finding" },
      });
    }

    return claude({ text: "Ready" });
  };

  worker.push(...Array.from({ length: 12 }, () => report));

  // The first message's work goes to session X.
  chief.push(tool("spawn_task", { prompt: "Child X", mode: "scratch" }));
  chief.push(text("A worker is on it."));

  await mention("2301.1", "check the deploy");
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(1);

  const x = spawnedId(chiefBodies.join("\n"));

  if (!x) throw new Error("The chief's turn did not spawn a task");

  // The second message's work goes to X, which still owes the first, and to a new session Y.
  chief.push(tool("send_to_session", { id: x, message: "Also check CI" }));
  chief.push(tool("spawn_task", { prompt: "Child Y", mode: "scratch" }));
  chief.push(
    text("Two workers are on it."),
    text("Y found the second thing."),
    text("X found the first thing."),
    text("X answered the second message again."),
  );

  await dm("2300.1", "also check CI");
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(2);

  const y = spawnedIds(chiefBodies.join("\n")).at(-1);

  if (!y) throw new Error("The chief's turn did not spawn the second task");

  const ask = (id: string, content: string) =>
    SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
    });

  // Y reports first: the second message gets its one routed answer there, so its link goes from
  // every session's queue, including X's, where it waits behind the first message.
  expect((await ask(y, "report Y")).status).toBeLessThan(300);
  yReport.open();
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(3);
  expect(replies()[2]?.body).toMatchObject({
    channel: "D0DM",
    thread_ts: "2300.1",
    text: "Y found the second thing.",
  });
  expect(Object.values((await chiefThreads())?.origins ?? {})).toEqual([
    [
      {
        channel: "C0CHAN",
        threadTs: "2301.1",
        message: "2301.1",
        at: expect.any(Number),
        child: true,
      },
    ],
  ]);

  // X's first report answers the message it owes first.
  expect((await ask(x, "report X first")).status).toBeLessThan(300);
  xFirst.open();
  await expect
    .poll(() => replies().map((call) => [call.body.channel, call.body.thread_ts, call.body.text]), {
      timeout: 20_000,
    })
    .toEqual([
      ["C0CHAN", "2301.1", "A worker is on it."],
      ["D0DM", "2300.1", "Two workers are on it."],
      ["D0DM", "2300.1", "Y found the second thing."],
      ["C0CHAN", "2301.1", "X found the first thing."],
    ]);
  expect(Object.values((await chiefThreads())?.origins ?? {})).toEqual([]);

  // Its next report has no link to the second message either: nothing more goes to that thread.
  expect((await ask(x, "report X again")).status).toBeLessThan(300);
  xAgain.open();
  await expect
    .poll(() => chiefBodies.join("\n"), { timeout: 20_000 })
    .toContain("X: a later finding");
  await chiefAnswered("X answered the second message again.");
  expect(replies().map((call) => [call.body.channel, call.body.thread_ts, call.body.text])).toEqual(
    [
      ["C0CHAN", "2301.1", "A worker is on it."],
      ["D0DM", "2300.1", "Two workers are on it."],
      ["D0DM", "2300.1", "Y found the second thing."],
      ["C0CHAN", "2301.1", "X found the first thing."],
    ],
  );
}, 40_000);

it("keeps the chief's session reads and MCP on a Slack turn, but not owner-only tools", async () => {
  const { replies, chief, chiefBodies } = fake();

  chief.push(
    tool("dolly", { action: "list_sessions" }),
    tool("mcp", { code: "return 1 + 1" }),
    tool("automations", { action: "list" }),
    tool("connections", { action: "list" }),
    text("Checked."),
  );

  await dm("700.1", "what's running?");
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(1);

  // Each request carries only the newest messages (the provider keeps the thread), so read all.
  const last = chiefBodies.join("\n");
  // list_sessions answered: the chief is a web-app session, so it may read others.
  expect(last).toContain(String.raw`\"chief\":true`);
  expect(last).not.toContain(MCP_REFUSAL.slice(0, 40));
  expect(last).toContain(AUTOMATION_TOOL_TURN_REFUSAL.slice(0, 60));
  expect(last).toContain(CONNECTIONS_TOOL_TURN_REFUSAL.slice(0, 60));
  expect(chiefBodies[0]).not.toContain("MCP servers are not available in this session");
}, 30_000);

it("posts a long reply in order and resumes after a failed chunk without repeating one", async () => {
  const { replies, chief, failPosts, posted } = fake();
  const paragraph = (letter: string) => letter.repeat(3_000);

  chief.push(text([paragraph("a"), paragraph("b"), paragraph("c")].join("\n\n")));
  failPosts.set("b", 1);

  await dm("800.1", "write a lot");
  await expect
    .poll(() => posted.some((call) => call.method === "failed"), { timeout: 15_000 })
    .toBe(true);

  await advance(10_000);
  await expect.poll(() => replies(), { timeout: 15_000 }).toHaveLength(3);
  expect(replies().map((call) => call.body.text)).toEqual([
    paragraph("a"),
    paragraph("b"),
    paragraph("c"),
  ]);
  await expect.poll(() => posted.at(-1)?.method, { timeout: 5_000 }).toBe("reactions.remove");
}, 30_000);

/** The chief's Slack state, read from the live harness. */
async function chiefThreads() {
  return runInDurableObject(env.AGENT.getByName("owner"), async () =>
    harnesses.at(-1)!.snapshot(SlackChiefThreads, BACKGROUND_CONTEXT),
  );
}

it("records an origin only for a delivered message, and a follow-up keeps a child a child", async () => {
  const { replies, chief, chiefBodies } = fake();
  const other = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
  const otherId = (await other.json<{ id: string }>()).id;

  chief.push(tool("spawn_task", { prompt: "Look into the flaky test", mode: "scratch" }));
  // Follow up with the child it just spawned, by the id the spawn result named.
  chief.push((body) =>
    claude({
      tool: "send_to_session",
      input: { id: spawnedId(body) ?? "missing", message: "Also check CI" },
    }),
  );
  // Refused: nothing to send. It must not subscribe the thread to that session's reports.
  chief.push(tool("send_to_session", { id: otherId, message: "   " }), text("On it."));

  await dm("900.1", "why is the test flaky?");
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(1);

  // The message was handed over twice in that turn, and is queued for the session once.
  expect(Object.values((await chiefThreads())?.origins ?? {})).toEqual([
    [
      {
        channel: "D0DM",
        threadTs: "900.1",
        message: "900.1",
        at: expect.any(Number),
        child: true,
      },
    ],
  ]);

  // A later message in that thread hands the same child more work: it is queued behind the
  // first, and a follow-up to a task the chief spawned keeps it a child.
  const child = spawnedId(chiefBodies.join("\n"));

  if (!child) throw new Error("The chief's turn did not spawn a task");

  chief.push(tool("send_to_session", { id: child, message: "Check the CI log too" }));
  chief.push(text("Asked them to check the CI log."));

  await dm("900.2", "also check the CI log", { thread_ts: "900.1" });
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(2);
  expect(Object.values((await chiefThreads())?.origins ?? {})).toEqual([
    [
      {
        channel: "D0DM",
        threadTs: "900.1",
        message: "900.1",
        at: expect.any(Number),
        child: true,
      },
      {
        channel: "D0DM",
        threadTs: "900.1",
        message: "900.2",
        at: expect.any(Number),
        child: true,
      },
    ],
  ]);
}, 40_000);

it("drops a Slack link when a later turn hands the session work that Slack did not ask for", async () => {
  const { replies, chief, worker, chiefBodies } = fake();
  const parent = await chiefSession();
  const rerouted = gate();

  // The child is idle, then takes the web turn's follow-up and reports on that work only.
  worker.push(
    text("Ready"),
    async () => {
      await rerouted.opened;

      return claude({
        tool: "send_to_session",
        input: { id: parent, message: "X: web work done" },
      });
    },
    text("Reported."),
  );

  chief.push(tool("spawn_task", { prompt: "Slack job", mode: "scratch" }));
  chief.push(text("A worker is on it."));

  await dm("1600.1", "check the deploy");
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(1);

  const child = spawnedId(chiefBodies.join("\n"));

  if (!child) throw new Error("The chief's turn did not spawn a task");

  chief.push(() =>
    claude({ tool: "send_to_session", input: { id: child, message: "Here is more work" } }),
  );
  chief.push(text("Sent it to the worker."), text("Good."));

  const requests = chiefBodies.length;

  await webPrompt("something else entirely");
  await expect.poll(() => chiefBodies.length, { timeout: 20_000 }).toBeGreaterThan(requests);

  // The report answers the web turn's work, so the Slack message is owed nothing.
  rerouted.open();
  await expect
    .poll(() => chiefBodies.join("\n"), { timeout: 20_000 })
    .toContain("X: web work done");
  await chiefAnswered("Good.");
  expect(replies()).toHaveLength(1);
}, 40_000);

it("tells two messages with the same ts in different channels apart", async () => {
  const { replies, chief, worker } = fake();
  const parent = await chiefSession();
  const firstDone = gate();
  const secondDone = gate();

  // Both Slack messages carry ts 2100.1, in different channels: the links must not be confused.
  const report = async (body: string) => {
    if (body.includes("A: done")) return claude({ text: "Reported." });

    if (body.includes("B: done")) return claude({ text: "Reported." });

    if (body.includes("Child B")) {
      await secondDone.opened;

      return claude({ tool: "send_to_session", input: { id: parent, message: "B: done" } });
    }

    await firstDone.opened;

    return claude({ tool: "send_to_session", input: { id: parent, message: "A: done" } });
  };

  worker.push(report, report, report, report);

  chief.push(tool("spawn_task", { prompt: "Child A", mode: "scratch" }));
  chief.push(text("A worker is on it."));
  chief.push(tool("spawn_task", { prompt: "Child B", mode: "scratch" }));
  chief.push(text("Another worker is on it."), text("A is done."), text("B is done."));

  await mention("2100.1", "check the deploy");
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(1);
  await dm("2100.1", "also check CI");
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(2);

  firstDone.open();
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(3);
  secondDone.open();
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(4);
  expect(replies().map((call) => [call.body.channel, call.body.thread_ts])).toEqual([
    ["C0CHAN", "2100.1"],
    ["D0DM", "2100.1"],
    ["C0CHAN", "2100.1"],
    ["D0DM", "2100.1"],
  ]);
}, 40_000);

it("never posts to a thread carried past the quiet window, and takes its :eyes: off", async () => {
  const { replies, chiefBodies, posted } = fake();

  await dm("950.1", "hello");
  await expect.poll(() => replies(), { timeout: 15_000 }).toHaveLength(1);

  // A channel thread carried from an empty run more than seven days ago, never answered since.
  await runInDurableObject(env.AGENT.getByName("owner"), async () =>
    harnesses.at(-1)!.commit(async (tx) => {
      const state = await tx.doc(SlackChiefThreads);
      state.carried["C0OLD:1.1"] = {
        channel: "C0OLD",
        threadTs: "1.1",
        messages: ["1.1"],
        at: Date.now() - SLACK_THREAD_QUIET_MS - 60_000,
      };
    }, BACKGROUND_CONTEXT),
  );

  await webPrompt("a private question");
  await expect.poll(() => chiefBodies.length, { timeout: 15_000 }).toBe(2);
  await expect.poll(async () => (await chiefThreads())?.carried, { timeout: 5_000 }).toEqual({});
  // Nothing is posted there: the :eyes: that said Dolly was still on it comes off instead.
  await expect
    .poll(
      () =>
        posted
          .filter((call) => call.method === "reactions.remove" && call.body.channel === "C0OLD")
          .map((call) => call.body.timestamp),
      { timeout: 5_000 },
    )
    .toEqual(["1.1"]);
  expect(
    posted.some((call) => call.method === "chat.postMessage" && call.body.channel === "C0OLD"),
  ).toBe(false);
  expect(replies()).toHaveLength(1);
}, 30_000);

it("takes the :eyes: off a carried thread that went quiet before the next Slack message", async () => {
  const { replies, posted } = fake();

  await dm("960.1", "hello");
  await expect.poll(() => replies(), { timeout: 15_000 }).toHaveLength(1);

  // A carry nobody wrote in again, older than the quiet window: admitting the next Slack message
  // drops it, and its :eyes: with it, without posting anything there.
  await runInDurableObject(env.AGENT.getByName("owner"), async () =>
    harnesses.at(-1)!.commit(async (tx) => {
      const state = await tx.doc(SlackChiefThreads);
      state.carried["C0OLD:1.1"] = {
        channel: "C0OLD",
        threadTs: "1.1",
        messages: ["1.1", "1.2"],
        at: Date.now() - SLACK_THREAD_QUIET_MS - 60_000,
      };
    }, BACKGROUND_CONTEXT),
  );

  await dm("960.2", "again");
  await expect.poll(() => replies(), { timeout: 15_000 }).toHaveLength(2);
  await expect.poll(async () => (await chiefThreads())?.carried, { timeout: 5_000 }).toEqual({});
  await expect
    .poll(
      () =>
        posted
          .filter((call) => call.method === "reactions.remove" && call.body.channel === "C0OLD")
          .map((call) => call.body.timestamp)
          .sort(),
      { timeout: 5_000 },
    )
    .toEqual(["1.1", "1.2"]);
  expect(
    posted.some((call) => call.method === "chat.postMessage" && call.body.channel === "C0OLD"),
  ).toBe(false);
}, 30_000);
