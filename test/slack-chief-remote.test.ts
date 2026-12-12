import { Harness } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { env } from "cloudflare:workers";
import { DIRECTORY, Projects, projectObjectName } from "../src/projects";
import type { IssuesToolInput } from "../src/issues-tool";
import {
  SELF,
  abortAllDurableObjects,
  createExecutionContext,
  reset,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Agent } from "../src/agent";
import { CHIEF_KEY, type ChiefRecord } from "../src/chief";
import { ingress } from "../src/ingress";
import { homeKey } from "../src/session-home";
import { SlackChiefThreads } from "../src/slack-chief";
import { MAX_SLACK_FILES } from "../src/slack-inbox";
import { SlackIngress } from "../src/slack-ingress";
import { Live, Snapshot } from "../src/transcript";
import { headers, signIn } from "./session";
import { mintObjectSessionId } from "../src/session-id";
import { sessionOriginKey, sessionOriginRecord } from "../src/session-origin";
import { asPublicId, sessionObjectNameOf } from "./session-id";
import { mockFetch } from "./titles";

/**
 * Slack for a chief in an object of its own: `owner` keeps the token and the Slack settings, the
 * object keeps its receipts and threads, and one RPC carries each admitted event into it.
 *
 * Real Durable Objects, the real ingress Worker and its signature check, and the same signed-event
 * helper test/slack-chief.test.ts uses. Slack and the model are faked at `fetch`.
 */

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** A Slack event's fields. */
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

/** One signed Slack event through the real ingress: `status` is what Slack is answered. */
async function slack(event: Fields, status = 200) {
  const body = JSON.stringify({ type: "event_callback", team_id: "THOME", event });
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
    status,
  );

/** A Claude Messages stream: one text answer. */
function claude(text: string) {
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
    {
      type: "content_block_start",
      index: 0,
      content_block: { type: "text", text: "" },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "text_delta", text },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

type Posted = { method: string; body: Record<string, string> };

/** A Claude Messages stream carrying one tool call. */
function claudeWith(content: { tool: string; input: object }) {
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
    {
      type: "content_block_start",
      index: 0,
      content_block: {
        type: "tool_use",
        id: `toolu_${crypto.randomUUID()}`,
        name: content.tool,
        input: {},
      },
    },
    {
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: JSON.stringify(content.input) },
    },
    { type: "content_block_stop", index: 0 },
    {
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

/** The chief's id, for the worker's report: set once the chief exists. */
let parentId = "";

type Reply = () => Response | Promise<Response>;

const text =
  (value: string): Reply =>
  () =>
    claude(value);

const issuesTool =
  (input: IssuesToolInput): Reply =>
  () =>
    claudeWith({ tool: "issues", input });

const spawnTool =
  (input: { prompt: string; mode?: string }): Reply =>
  () =>
    claudeWith({ tool: "spawn_task", input });

/**
 * Fake Slack and Claude, and every URL either was asked for. The chief's model requests take
 * `answers` in order, and a worker's take `worker`; either falls back to a plain answer.
 */
function fake(answers: Reply[] = [], worker: Reply[] = []) {
  const posted: Posted[] = [];
  const urls: string[] = [];
  const bodies: string[] = [];
  const workerBodies: string[] = [];
  const workerIds = new Set<string>();

  mockFetch(async (url, init) => {
    const parsed = new URL(String(url));

    urls.push(`${parsed.hostname}${parsed.pathname}`);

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

      (isWorker ? workerBodies : bodies).push(body);

      const reply =
        (isWorker ? worker.shift() : answers.shift()) ?? text(isWorker ? "Worker done" : "Done");

      const answered = await reply();

      if (isWorker) {
        const id = /"id":"(msg_[^"]+)"/.exec(await answered.clone().text())?.[1];

        if (id) workerIds.add(id);
      }

      return answered;
    }

    throw new Error(`Unexpected request to ${parsed.hostname}`);
  });

  const replies = () => posted.filter((call) => call.method === "chat.postMessage");

  return { posted, replies, urls, bodies, worker, workerBodies };
}

const open = Harness.open;
let harnesses: Harness[] = [];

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

/** The switch this file is behind: a new chief in an object of its own. */
async function switchChiefOn(also: { web?: boolean } = {}) {
  await env.AGENT.getByName("owner").setSessionObjects(false, undefined, { chief: true, ...also });
}

/** The chief's record, and the object that hosts it. */
async function chief() {
  const record = await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) =>
    state.storage.get<ChiefRecord>(CHIEF_KEY),
  );

  if (record === undefined) throw new Error("no chief was created");

  const id = asPublicId(record.session);

  return { record, id, home: sessionObjectNameOf(id) };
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

async function webPrompt(id: string, content: string) {
  const response = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
  });

  expect(response.status).toBe(202);
}

/** The chief's session snapshot, as the web app reads it. */
async function chiefSnapshot(id: string) {
  const response = await SELF.fetch(`https://worker/api/sessions/${id}`, { headers });

  return Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot))(await response.text());
}

/**
 * Wait until the chief's run has ended with `answer` in its transcript, and every task it left in
 * its object's background context has finished: the run-end relay and the reply it starts post
 * after the run, so a test asserting what was posted must not race them.
 */
async function chiefAnswered(id: string, home: string, answer: string) {
  await expect
    .poll(
      async () => {
        const snapshot = await chiefSnapshot(id);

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

  await expect
    .poll(
      async () =>
        runInDurableObject(env.AGENT.getByName(home), async (agent) => {
          const state = await agent["harness"].inspect(BACKGROUND_CONTEXT);

          return state.tasks.length === 0;
        }),
      { timeout: 20_000 },
    )
    .toBe(true);
}

it("gives a Slack-created chief in its own object the same tracker access as web", async () => {
  await switchChiefOn();
  await trackerOn();
  await newTrackerProject("ACME");
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    agent["redaction"]?.invalidate();
  });

  const answers: Reply[] = [];
  const { bodies, replies } = fake(answers);
  const access = vi.spyOn(Projects.prototype, "issuesAccess");
  const creates = vi.spyOn(Projects.prototype, "createIssue");
  const baseline = { access: access.mock.calls.length, creates: creates.mock.calls.length };

  const sequence = (prefix: string) => [
    issuesTool({ action: "projects" }),
    issuesTool({
      action: "create",
      title: `${prefix} default`,
      description: `${prefix} ${"x".repeat(190)}${claudeToken}`,
      requestId: crypto.randomUUID(),
    }),
    issuesTool({
      action: "create",
      project: "ACME",
      title: `${prefix} named`,
      requestId: crypto.randomUUID(),
    }),
    issuesTool({ action: "list", project: "GEN", limit: 10 }),
    text(`${prefix} done`),
  ];

  answers.push(...sequence("slack"));
  await dm("900.1", "tracker");

  await expect
    .poll(
      () =>
        runInDurableObject(env.AGENT.getByName("owner"), (_, state) =>
          state.storage.get<ChiefRecord>(CHIEF_KEY),
        ),
      { timeout: 20_000 },
    )
    .not.toBeUndefined();

  const { record, id, home } = await chief();

  expect(record.conversation).toBeUndefined();

  await chiefAnswered(id, home, "slack done");

  const slack = {
    access: access.mock.calls.length - baseline.access,
    creates: creates.mock.calls.length - baseline.creates,
  };

  expect(slack).toEqual({ access: 3, creates: 2 });
  expect(replies().at(-1)?.body.text).toBe("slack done");
  expect(bodies.join("\n")).toContain("descriptionClipped");

  const gen = (await projectObject("GEN").listIssues({})).issues;
  const acme = (await projectObject("ACME").listIssues({})).issues;

  expect(gen.map((issue) => issue.title)).toContain("slack default");
  expect(acme.map((issue) => issue.title)).toEqual(["slack named"]);
  expect(JSON.stringify(gen)).not.toContain(claudeToken);
  expect(JSON.stringify(gen)).toContain("[redacted");

  answers.push(...sequence("web"));
  await webPrompt(id, "tracker");
  await chiefAnswered(id, home, "web done");

  const web = {
    access: access.mock.calls.length - baseline.access - slack.access,
    creates: creates.mock.calls.length - baseline.creates - slack.creates,
  };

  expect(web).toEqual(slack);

  answers.push(...sequence("slack2"));
  await dm("901.1", "tracker again");
  await chiefAnswered(id, home, "slack2 done");

  const slackAgain = {
    access: access.mock.calls.length - baseline.access - slack.access - web.access,
    creates: creates.mock.calls.length - baseline.creates - slack.creates - web.creates,
  };

  expect(slackAgain).toEqual(slack);
  expect((await projectObject("GEN").listIssues({})).issues.map((issue) => issue.title)).toEqual(
    expect.arrayContaining(["slack default", "web default", "slack2 default"]),
  );
}, 90_000);

it("keeps a worker spawned by the Slack-created chief out of another project", async () => {
  await switchChiefOn();
  await trackerOn();
  await newTrackerProject("ACME");

  const answers: Reply[] = [];

  const worker: Reply[] = [
    issuesTool({
      action: "create",
      project: "ACME",
      title: "Worker named",
      requestId: crypto.randomUUID(),
    }),
    text("Worker done"),
  ];

  const { workerBodies } = fake(answers, worker);
  const creates = vi.spyOn(Projects.prototype, "createIssue");

  answers.push(
    spawnTool({ prompt: "File it as a worker", mode: "scratch" }),
    text("Worker started"),
  );
  await dm("902.1", "spawn a worker");

  await expect
    .poll(
      () =>
        runInDurableObject(env.AGENT.getByName("owner"), (_, state) =>
          state.storage.get<ChiefRecord>(CHIEF_KEY),
        ),
      { timeout: 20_000 },
    )
    .not.toBeUndefined();

  const { id, home } = await chief();

  await chiefAnswered(id, home, "Worker started");
  await expect.poll(() => workerBodies.join("\n"), { timeout: 20_000 }).toContain("Only the chief");

  expect(creates).not.toHaveBeenCalled();
  expect((await projectObject("ACME").listIssues({})).issues).toEqual([]);
}, 90_000);

/** Run `owner`'s repair pass now, as the deadline a create armed would (`chief.test.ts`). */
async function repairNow() {
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    agent["webRepairAt"] = Date.now() - 1;

    await agent.alarm();
  });
}

/** The chief's own thread state, in its own object. */
function threadState(home: string) {
  return runInDurableObject(env.AGENT.getByName(home), async (agent) =>
    agent["harness"].snapshot(SlackChiefThreads, BACKGROUND_CONTEXT),
  );
}

/** Every value the chief's object stores, as text, for the secret scan. */
async function storedValues(home: string) {
  return runInDurableObject(env.AGENT.getByName(home), async (_, state) => [
    ...(await state.storage.list()).entries(),
  ]);
}

/**
 * Every value the chief's object stores in its SQLite rows — the tasks and the documents — as text,
 * for the same scan: the key-value list above cannot see them.
 */
async function sqliteValues(home: string) {
  return runInDurableObject(env.AGENT.getByName(home), async (_, state) => {
    // The runtime's own metadata tables refuse reads (SQLITE_AUTH): this is about what the object's
    // tasks and documents store, which is every table the runtime did not make.
    const tables = [
      ...state.storage.sql.exec<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%'",
      ),
    ].map((row) => row.name);

    return tables.flatMap((table) => {
      const rows = [
        ...state.storage.sql.exec<{ [column: string]: string | number | null }>(
          `SELECT * FROM "${table}"`,
        ),
      ];

      return rows.map((row) =>
        Object.values(row)
          .map((value) => (value === null || value === undefined ? "" : String(value)))
          .join(" "),
      );
    });
  });
}

const turnCount = (bodies: readonly string[]) => bodies.length;

it("delivers a Slack DM to a chief in its own object, and posts its answer there", async () => {
  await switchChiefOn();

  const { urls, posted, replies, bodies } = fake([text("On it.")]);

  // The list creates the chief, as it does for the sidebar.
  const listed = await SELF.fetch("https://worker/api/sessions", { headers });
  expect(listed.status).toBe(200);

  const { record, id, home } = await chief();

  expect(record.conversation).toBeUndefined();

  await dm("1.1", "hello");

  await chiefAnswered(id, home, "On it.");

  // One turn, in the object.
  expect(turnCount(bodies)).toBe(1);

  // :eyes: on the message and off again, and the answer in its thread: the same Slack calls main's
  // chief makes, made by `owner` on the object's behalf.
  const reactions = posted
    .filter((call) => call.method === "reactions.add" || call.method === "reactions.remove")
    .map((call) => `${call.method}:${call.body.name}`);

  expect(reactions).toEqual(["reactions.add:eyes", "reactions.remove:eyes"]);

  const posts = replies().filter((call) => call.method === "chat.postMessage");

  expect(posts).toHaveLength(1);
  expect(posts[0]?.body).toMatchObject({ channel: "D0DM", thread_ts: "1.1", text: "On it." });

  // The receipt and the thread are the chief's own object's: `owner` holds the settings and nothing
  // of the delivery.
  expect(await threadState(home)).toMatchObject({
    events: { "D0DM:1.1": expect.any(Number) },
    threads: { "D0DM:1.1": { channel: "D0DM", threadTs: "1.1" } },
  });
  expect(
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => [
      ...(await state.storage.list({ prefix: "slack:" })).keys(),
    ]),
  ).toEqual(["slack:profile"]);

  // No token in the object: not in its key-value records, not in its SQLite rows (the tasks and the
  // documents — where a stored delivery task would carry it), not in a URL it asked for.
  const stored = JSON.stringify(await storedValues(home));
  const rows = JSON.stringify(await sqliteValues(home));

  expect(rows.length).toBeGreaterThan(0);
  expect(stored).not.toContain(botToken);
  expect(rows).not.toContain(botToken);
  expect(stored).not.toContain(signingSecret);
  expect(rows).not.toContain(signingSecret);
  expect(urls.every((url) => !url.includes(botToken))).toBe(true);
}, 90_000);

it("answers a Slack retry, and a second identical delivery, with one turn", async () => {
  await switchChiefOn();

  const { bodies } = fake([text("Once.")]);
  await env.AGENT.getByName("owner").sessions();
  const { id, home } = await chief();

  await dm("2.2", "hello");
  await chiefAnswered(id, home, "Once.");

  // Slack retries the same event: the receipt the object wrote with the task answers it.
  await dm("2.2", "hello");

  const delivery = {
    event: {
      kind: "direct_message" as const,
      channel: "D0DM",
      ts: "3.3",
      threadTs: "3.3",
      user: "UOWNER",
      text: "again",
      reply: false,
      files: [],
    },
    sender: { listed: true, noMembers: false, sharedChannel: false },
  };

  // Two deliveries straight at the object, at once: the commit is the guard, so one is accepted
  // and the other is the duplicate the first wrote.
  const answers = await Promise.all([
    env.AGENT.getByName(home).slackDeliver(delivery),
    env.AGENT.getByName(home).slackDeliver(delivery),
  ]);

  expect(answers.map((answer) => answer.status).sort()).toEqual(["accepted", "duplicate"]);

  await chiefAnswered(id, home, "Once.");

  // One turn for the first message: the retry and the duplicate started nothing. (The direct
  // delivery's own turn is the second.)
  expect(turnCount(bodies)).toBe(2);
}, 90_000);

it("refuses a sender the rule refuses, and posts nothing", async () => {
  await switchChiefOn();

  const { replies, bodies } = fake();
  await env.AGENT.getByName("owner").sessions();
  const { home } = await chief();

  // A stranger, whose message starts a new thread: the workspace rule refuses them.
  await slack({
    type: "message",
    channel_type: "im",
    channel: "D0DM",
    user: "USTRANGER",
    team: "THOME",
    text: "hello",
    ts: "4.4",
  });

  expect(turnCount(bodies)).toBe(0);
  expect(replies()).toEqual([]);
  expect(await threadState(home)).toBeUndefined();

  // What a refused sender costs `owner`: the profile read (the rule's own facts) and the thread
  // snapshot it decides with — no record of the chief, no home, no call to its object. MEASURED: the
  // sender is refused before anything about the chief is read.
  const ops = await runInDurableObject(env.AGENT.getByName("owner"), (_, state) =>
    vi.spyOn(state.storage, "get"),
  );

  await slack({
    type: "message",
    channel_type: "im",
    channel: "D0DM",
    user: "USTRANGER",
    team: "THOME",
    text: "hello again",
    ts: "4.5",
  });

  expect(ops.mock.calls.map((call) => String(call[0]))).toEqual(["slack:profile"]);
}, 60_000);

it("refuses every Slack call from a session that is not the chief, without a request", async () => {
  // A web session in an object of its own, beside the chief: a caller that knows an id but is not
  // the chief.
  await switchChiefOn({ web: true });

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai", { type: "oauth", access: "openai-access" });
  });

  const web = await env.AGENT.getByName("owner").createWebSession({ model: "gpt-6-luna" });

  if ("error" in web) throw new Error(web.error);

  await env.AGENT.getByName("owner").sessions();

  const { id, home } = await chief();
  const other = web.publicId;

  expect(other).not.toBe(id);

  const { posted, urls } = fake();
  const owner = env.AGENT.getByName("owner");

  const answers = await Promise.all([
    owner.ownerSlackReply(other, { channel: "D0DM", threadTs: "5.5", text: "hi" }),
    owner.ownerSlackWorking(other, { channel: "D0DM", ts: "5.5", on: true }),
    owner.ownerSlackPrepare(other, {
      kind: "direct_message",
      channel: "D0DM",
      ts: "5.5",
      threadTs: "5.5",
      user: "UOWNER",
      text: "hi",
      reply: false,
      files: [],
    }),
    owner.ownerSlackEnabled(other),
  ]);

  for (const answer of answers) expect(answer).toEqual({ error: expect.any(String) });

  // Nothing was posted, no reaction was set and no Slack request was made at all.
  expect(posted).toEqual([]);
  expect(urls).toEqual([]);

  // The chief itself is granted: the same calls answer with a result for its id.
  const enabled = await owner.ownerSlackEnabled(id);

  expect(enabled).toEqual({ enabled: true });
  expect(home).toBe(sessionObjectNameOf(id));
}, 90_000);

it("answers 503 while the chief's object has not begun, and delivers exactly once after the repair", async () => {
  await switchChiefOn();

  // The state a create leaves when it dies between its claim and its publish: the record, the home
  // and the open marker, and an object that has never adopted anything.
  const id = mintObjectSessionId();

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put({
      [CHIEF_KEY]: { session: id } satisfies ChiefRecord,
      [homeKey(id)]: sessionObjectNameOf(id),
      // The origin record the creation's one put writes: publication reads it to accept the session.
      [sessionOriginKey(id)]: sessionOriginRecord({ kind: "web", at: Date.now() }),
      [`create-open:${id}`]: CHIEF_KEY,
    });
  });

  const { bodies } = fake([text("Repaired.")]);

  // Slack is told to retry: the message is not consumed by an object that cannot hold it yet.
  await dm("13.1", "hello", {}, 503);

  const home = sessionObjectNameOf(id);

  expect(await threadState(home)).toBeUndefined();

  await repairNow();
  // The same event, retried: now it is delivered, and exactly one turn answers it.
  await dm("13.1", "hello");

  const { id: repaired, home: repairedHome } = await chief();

  expect(repaired).toBe(id);
  await chiefAnswered(repaired, repairedHome, "Repaired.");
  expect(bodies.length).toBe(1);
  expect(
    await runInDurableObject(env.AGENT.getByName("owner"), (_, state) =>
      state.storage.get(`create-open:${id}`),
    ),
  ).toBeUndefined();
}, 90_000);

it("answers the DM that triggered a failed chief creation with 503, and delivers it once repaired", async () => {
  await switchChiefOn();

  // The DM itself triggers the creation, and the session object refuses to record the flag this
  // build needs (the first minutes after a deploy): the claim is written, the creation refuses, and
  // `owner`'s repair finishes it later.
  const older = vi.spyOn(Agent.prototype, "begin").mockImplementationOnce(async function (
    this: Agent,
  ) {
    const adopted = this["adopted"];

    return { ok: true as const, publicId: adopted?.publicId ?? "" };
  });

  const { bodies } = fake([text("Repaired after the DM.")]);

  await dm("17.1", "hello", {}, 503);

  older.mockRestore();

  // The record exists and is open, and the message was not admitted.
  const { id, home } = await chief();

  expect(await threadState(home)).toBeUndefined();
  expect(bodies).toEqual([]);

  await repairNow();

  // Slack's retry of the same message now delivers it, exactly once.
  await dm("17.1", "hello");

  await chiefAnswered(id, home, "Repaired after the DM.");

  expect(bodies).toHaveLength(1);
}, 90_000);

it("never sends the Slack token to a host a message names", async () => {
  await switchChiefOn();

  const { urls } = fake();
  await env.AGENT.getByName("owner").sessions();

  const { id } = await chief();
  const owner = env.AGENT.getByName("owner");

  // A file the object names, on a host that is not Slack: the check main applies refuses it before
  // a request is made, so nothing is fetched and the token never leaves `owner`.
  const prepared = await owner.ownerSlackPrepare(id, {
    kind: "direct_message",
    channel: "D0DM",
    ts: "6.6",
    threadTs: "6.6",
    user: "UOWNER",
    text: "look",
    reply: false,
    files: [
      { id: "F1", name: "cat.png", mimetype: "image/png", size: 10, url: "https://evil.example/x" },
    ],
  });

  expect("prepared" in prepared).toBe(true);
  expect(urls).toEqual(["slack.com/api/users.info"]);
}, 60_000);

it("answers Slack 503 when the object cannot be reached, and the retry is a duplicate", async () => {
  await switchChiefOn();

  const { replies, bodies } = fake([text("Late.")]);
  await env.AGENT.getByName("owner").sessions();
  const { id, home } = await chief();

  // The object commits the delivery and the answer never reaches `owner`: the state a call cut off
  // between the two leaves.
  const lost = vi.spyOn(Agent.prototype, "slackDeliver").mockImplementationOnce(async function (
    this: Agent,
    input,
  ) {
    await Agent.prototype.slackDeliver.call(this, input);

    throw new Error("the connection to owner was lost");
  });

  await dm("7.7", "hello", {}, 503);

  lost.mockRestore();

  // Slack retries: the object finds the receipt it wrote and answers duplicate, so one turn ran.
  await dm("7.7", "hello");

  await chiefAnswered(id, home, "Late.");

  expect(turnCount(bodies)).toBe(1);
  expect(replies().filter((call) => call.method === "chat.postMessage")).toHaveLength(1);
}, 90_000);

it("posts a failed model request in the thread, and clears :eyes:, as the chief owner hosts does", async () => {
  await switchChiefOn();

  const { posted, bodies } = fake([
    () => Response.json({ error: { message: "Model unavailable" } }, { status: 400 }),
  ]);

  await SELF.fetch("https://worker/api/sessions", { headers });

  const { home } = await chief();

  await dm("10.1", "hello");

  // The one line a thread gets when the turn failed to answer: the same words main's chief posts
  // (test/slack-chief.test.ts asserts them for the chief in `owner`).
  await expect
    .poll(() => posted.filter((call) => call.method === "chat.postMessage"), { timeout: 20_000 })
    .toHaveLength(1);

  const [post] = posted.filter((call) => call.method === "chat.postMessage");

  expect(post?.body).toMatchObject({ channel: "D0DM", thread_ts: "10.1" });
  expect(String(post?.body.text)).toContain("Run failed");

  // :eyes: came off, exactly as after an answer.
  expect(
    posted
      .filter((call) => call.method === "reactions.add" || call.method === "reactions.remove")
      .map((call) => `${call.method}:${call.body.name}`),
  ).toEqual(["reactions.add:eyes", "reactions.remove:eyes"]);

  // The receipt stays: a Slack retry of the same message is the duplicate, not a second turn.
  expect(await threadState(home)).toMatchObject({ events: { "D0DM:10.1": expect.any(Number) } });

  expect(bodies.length).toBe(1);
}, 90_000);

it("leaves a stopped turn as main's chief does: no reply, and :eyes: still on", async () => {
  // MEASURED on the chief `owner` hosts (test/slack-chief.test.ts pins the same two things there):
  // stopping a Slack-started turn from the web posts nothing and leaves the :eyes: on. This asserts
  // the object does exactly that — no reply the other home does not send, and none missed either.
  await switchChiefOn();

  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));

  const { posted, bodies } = fake([
    async () => {
      await opened;

      return claude("Late answer");
    },
  ]);

  await SELF.fetch("https://worker/api/sessions", { headers });

  const { record, id } = await chief();

  // The chief this test stops is the one in its own object, never the one `owner` hosts.
  expect(record.conversation).toBeUndefined();

  await dm("11.1", "hello");
  await expect.poll(() => bodies.length, { timeout: 20_000 }).toBe(1);

  // The stop request goes out while the model's answer is still held (a stop waits for the turn it
  // stops), and the answer is released as it goes.
  const stopping = SELF.fetch(`https://worker/api/sessions/${id}/abort`, {
    method: "POST",
    headers,
  });

  open();

  expect((await stopping).status).toBeLessThan(300);

  await new Promise((resolve) => setTimeout(resolve, 5000));

  expect(posted.filter((call) => call.method === "chat.postMessage")).toEqual([]);
  expect(
    posted
      .filter((call) => call.method === "reactions.add" || call.method === "reactions.remove")
      .map((call) => `${call.method}:${call.body.name}`),
  ).toEqual(["reactions.add:eyes"]);

  // The receipt (admission's own, asserted by the round-trip and duplicate tests) is what makes
  // Slack's retry of a stopped message a duplicate rather than a second turn.
}, 90_000);

it("posts the chief's answer to a spawned task's report in the thread that asked", async () => {
  await switchChiefOn();

  // A turn that hands work to a worker, then answers; the worker's report is answered later, and
  // that answer is what must reach the thread (the run-end relay, decided in the object).
  let open = () => {};
  const opened = new Promise<void>((resolve) => (open = resolve));

  const { replies, worker } = fake(
    [
      () =>
        claudeWith({
          tool: "spawn_task",
          input: { prompt: "Look into the flaky test", mode: "scratch" },
        }),
      text("A worker is on it."),
      text("The worker found the cause."),
    ],
    [
      async () => {
        await opened;

        return claudeWith({
          tool: "send_to_session",
          input: { id: parentId, message: "Cause: a race in setup." },
        });
      },
      text("Reported."),
    ],
  );

  await SELF.fetch("https://worker/api/sessions", { headers });

  const { id } = await chief();

  await dm("12.1", "why is the test flaky?");
  await expect.poll(() => replies(), { timeout: 20_000 }).toHaveLength(1);
  expect(replies()[0]?.body.text).toBe("A worker is on it.");

  parentId = id;
  open();

  await expect.poll(() => replies(), { timeout: 30_000 }).toHaveLength(2);

  expect(replies()[1]?.body).toMatchObject({
    channel: "D0DM",
    thread_ts: "12.1",
    text: "The worker found the cause.",
  });
  expect(worker.length).toBe(0);
}, 90_000);

it("refuses a Slack call whose shapes or bounds are not what main's chief can post", async () => {
  await switchChiefOn();

  const { urls } = fake();
  await SELF.fetch("https://worker/api/sessions", { headers });

  const { id } = await chief();
  const owner = env.AGENT.getByName("owner");

  const message = {
    kind: "direct_message" as const,
    channel: "D0DM",
    ts: "14.1",
    threadTs: "14.1",
    user: "UOWNER",
    text: "hello",
    reply: false,
    files: [],
  };

  const cases: [string, () => Promise<{ error: string } | object>][] = [
    // A reply must address a channel and a thread as Slack writes them, and carry one message.
    [
      "channel",
      () => owner.ownerSlackReply(id, { channel: "not a channel!", threadTs: "14.1", text: "hi" }),
    ],
    ["thread", () => owner.ownerSlackReply(id, { channel: "D0DM", threadTs: "nope", text: "hi" })],
    [
      "long text",
      () =>
        owner.ownerSlackReply(id, { channel: "D0DM", threadTs: "14.1", text: "x".repeat(3_901) }),
    ],
    // A reaction is main's one reaction, on a message that exists.
    ["reaction", () => owner.ownerSlackWorking(id, { channel: "D0DM", ts: "nope", on: true })],
    // A message's files are the entries a Slack event carries: bounded only by what a 1 MiB body can
    // hold, so a count an admitted event could never reach is refused.
    [
      "files",
      () =>
        owner.ownerSlackPrepare(id, {
          ...message,
          files: Array.from({ length: MAX_SLACK_FILES + 1 }, (_, index) => ({
            id: `F${index}`,
            name: "cat.png",
            mimetype: "image/png",
            size: 10,
            url: "https://files.slack.com/files-pri/T1-F1/cat.png",
          })),
        }),
    ],
    [
      "file name",
      () =>
        owner.ownerSlackPrepare(id, {
          ...message,
          files: [
            {
              id: "F1",
              name: "x".repeat(300),
              mimetype: "image/png",
              size: 10,
              url: "https://files.slack.com/files-pri/T1-F1/cat.png",
            },
          ],
        }),
    ],
    ["text", () => owner.ownerSlackPrepare(id, { ...message, text: "x".repeat(16_385) })],
  ];

  for (const [name, call] of cases)
    expect(await call(), name).toEqual({ error: expect.any(String) });

  // Not one of them reached Slack, and none of them wrote anything in `owner`.
  expect(urls).toEqual([]);
}, 90_000);

it("answers 503 when the object is too old to know slackDeliver", async () => {
  await switchChiefOn();

  const { bodies } = fake();
  await SELF.fetch("https://worker/api/sessions", { headers });

  const { id, home } = await chief();

  // An object deployed before this call existed: the method is not there, so the RPC rejects.
  const older = vi.spyOn(Agent.prototype, "slackDeliver").mockImplementation(async () => {
    throw new TypeError("slackDeliver is not a function");
  });

  await dm("15.1", "hello", {}, 503);

  older.mockRestore();

  // Nothing was written for the event, and no turn ran: the retry is the first delivery.
  expect(await threadState(home)).toBeUndefined();
  expect(
    await runInDurableObject(
      env.AGENT.getByName(home),
      async (agent) => (await agent["harness"].inspect(BACKGROUND_CONTEXT)).tasks.length,
    ),
  ).toBe(0);
  expect(bodies).toEqual([]);

  // The same event after the deploy is delivered once.
  await dm("15.1", "hello");
  await chiefAnswered(id, home, "Done");
  expect(bodies.length).toBe(1);
}, 90_000);

it("delivers an event past the intake's bounds once, cut to the text slice and naming every file", async () => {
  await switchChiefOn();

  const { bodies } = fake([text("Cut.")]);
  await SELF.fetch("https://worker/api/sessions", { headers });

  const { id, home } = await chief();

  // More than `owner`'s own slice and more files than a client uploads at once: a caller that skipped
  // the intake's cut still cannot make the object hold more text, and every file is named.
  const answer = await env.AGENT.getByName(home).slackDeliver({
    event: {
      kind: "direct_message",
      channel: "D0DM",
      ts: "16.1",
      threadTs: "16.1",
      user: "UOWNER",
      text: "a".repeat(17_000),
      reply: false,
      files: Array.from({ length: 21 }, (_, index) => ({
        id: `F${index}`,
        name: `file-${String(index).padStart(2, "0")}.txt`,
        mimetype: "text/plain",
        size: 10,
        url: `https://files.slack.com/files-pri/T1-F1/file-${index}.txt`,
      })),
    },
    sender: { listed: true, noMembers: false, sharedChannel: false },
  });

  expect(answer).toEqual({ status: "accepted" });

  await chiefAnswered(id, home, "Cut.");

  // One turn, and the text it read is exactly the slice `owner` takes: 16,384 characters, never one
  // more.
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toContain("a".repeat(16_384));
  expect(bodies[0]).not.toContain("a".repeat(16_385));

  // Every file is named, as main's intake names every file of a message: the count bound the
  // delivery carries cannot be reached by an admitted event (1 MiB cannot hold 20,000 entries), so
  // this message with 21 files is delivered whole.
  expect(bodies[0]).toContain("file-19.txt");
  expect(bodies[0]).toContain("file-20.txt");

  // The receipt is the one the event made, so Slack's retry of the same message is the duplicate.
  expect(Object.keys((await threadState(home))?.events ?? {})).toEqual(["D0DM:16.1"]);
}, 90_000);

it("costs owner a handful of reads per Slack event, and writes nothing for it", async () => {
  await switchChiefOn();

  fake([text("Costed.")]);
  await env.AGENT.getByName("owner").sessions();

  const { id, home } = await chief();

  // A first event, so everything an instance reads once (the switch, the model defaults) is read
  // before this measurement.
  await dm("8.8", "warm up");
  await chiefAnswered(id, home, "Costed.");

  const ops = await runInDurableObject(env.AGENT.getByName("owner"), (_, state) => {
    const spies = {
      get: vi.spyOn(state.storage, "get"),
      put: vi.spyOn(state.storage, "put"),
      list: vi.spyOn(state.storage, "list"),
      delete: vi.spyOn(state.storage, "delete"),
    };

    for (const spy of Object.values(spies)) spy.mockClear();

    return spies;
  });

  await dm("9.9", "hello again");
  await chiefAnswered(id, home, "Costed.");

  // Nothing of the delivery is written in `owner`: the receipt and the task are the object's. What
  // `owner` writes is the chief's own facts push after its run, and the list version that follows it
  // — the two writes any session in an object of its own makes for a run, Slack or not.
  // SAFETY: every `put` a Durable Object storage spy records is called with a value object.
  const written = ops.put.mock.calls.flatMap((call) => Object.keys(call[0] as object));

  expect(written.filter((key) => key.startsWith("slack") || key.startsWith("home:"))).toEqual([]);
  expect(ops.delete.mock.calls).toEqual([]);

  // Reads, pinned: what the event itself needs is fixed, and the only reads that vary are the ones
  // `owner` caches per instance (the account's credentials and models) or only makes when the chief's
  // row changed (the object's facts push).
  const identity = JSON.stringify([homeKey(id), CHIEF_KEY]);

  // SAFETY: a storage `get` spy records either one key or the array of keys it batched.
  const keys = ops.get.mock.calls.map((call) =>
    Array.isArray(call[0]) ? JSON.stringify((call[0] as unknown[]).map(String)) : String(call[0]),
  );

  const count = (key: string) => keys.filter((one) => one === key).length;

  // Five profile reads: main's intake reads it once, and each Slack call the object makes reads it
  // for the token (`makeSlackHost` reads it per call on main too: prepare, :eyes: on, the post,
  // :eyes: off).
  expect(count("slack:profile")).toBe(5);
  // One home read for the delivery, one chief-record read for `ensureChief`, and one batched
  // `home:` + `chief:session` read per Slack call (the identity check, four of them).
  expect(count(homeKey(id))).toBe(1);
  expect(count(CHIEF_KEY)).toBe(1);
  expect(count(identity)).toBe(4);
  // Everything else is the account's credentials and models, cached for the instance, and the
  // object's own facts push. Nothing about the message's size.
  expect(keys.length - 11).toBeGreaterThanOrEqual(0);
  expect(keys.length - 11).toBeLessThanOrEqual(6);

  expect(
    await runInDurableObject(env.AGENT.getByName("owner"), (_, state) =>
      state.storage.get(homeKey(id)),
    ),
  ).toBe(home);
}, 90_000);
