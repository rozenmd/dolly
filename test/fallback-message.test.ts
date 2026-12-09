import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { ConversationId } from "@earendil-works/pi-durable";
import * as Schema from "effect/Schema";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { Snapshot } from "../src/transcript";
import { FALLBACK_ENTRY, type SessionMetadata } from "../src/model-defaults";

/**
 * The path a message takes into a session whose current model can't run (Agent.messageStart): a
 * session whose fallback has come due or whose fallback can't run, a start with both models
 * unusable, and the owner's follow-up to a worker. These run through the Worker's routes and Pi's
 * harness; only the providers' HTTP answers are mocked.
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

type Body = Record<string, string | boolean | number | null>;

const call = (path: string, method = "GET", body?: Body) =>
  SELF.fetch(`https://worker/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const read = async (id: string) =>
  Schema.decodeUnknownSync(Snapshot)(await (await call(`/sessions/${id}`)).json());

const listed = async (id: string) =>
  (await (await call("/sessions")).json<{ id: string; model: string }[]>()).find(
    (session) => session.id === id,
  );

const Note = Schema.Struct({
  from: Schema.optional(Schema.String),
  to: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  returned: Schema.optional(Schema.Boolean),
  text: Schema.optional(Schema.String),
});

/** The entries of one kind a session's transcript holds. */
const entriesOf = async (id: string, kind: string) =>
  (await read(id)).entries
    .filter((entry) => entry.kind === kind)
    .map((entry) => Schema.decodeUnknownSync(Note)(entry.data));

/** The session's stored model record: the fallback it is on, and when it returns. */
const metadataOf = (id: string) =>
  runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const conversation = await state.storage.get<string>(`session:${id}`);

    return state.storage.get<SessionMetadata>(`session-meta:${conversation}`);
  });

/** Puts a provider's credential in place, or removes it when no value is given. */
const credentials = (provider: "openai" | "anthropic", value?: Record<string, string | number>) =>
  runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    if (value === undefined) await state.storage.delete(`credential:${provider}`);
    else await state.storage.put(`credential:${provider}`, value);
  });

const connectClaude = () => credentials("anthropic", { type: "api_key", key: "test-claude-key" });

/** Moves a session's stored return time, as if the provider's reset time had passed. */
const setReturnAt = (id: string, returnAt: number) =>
  runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const conversation = await state.storage.get<string>(`session:${id}`);
    const key = `session-meta:${conversation}`;
    const metadata = await state.storage.get<SessionMetadata>(key);
    const fallback = metadata?.fallback;

    if (fallback)
      await state.storage.put(key, { ...metadata, fallback: { ...fallback, returnAt } });
  });

/** A one-line Claude answer over SSE. */
function claudeReply(text: string) {
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_claude",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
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

/** What ChatGPT answers once the subscription's usage limit is reached. */
const usageLimit = () =>
  Response.json(
    {
      error: {
        type: "usage_limit_reached",
        code: "subscription_sharing_usage_limit_exceeded",
        message: "subscription_sharing_usage_limit_exceeded: The usage limit has been reached",
      },
    },
    { status: 429 },
  );

type CodexItem = {
  type: "message";
  id: string;
  role: "assistant";
  status: "completed";
  content: { type: "output_text"; text: string; annotations: never[] }[];
};

/** A one-line Codex answer over SSE. */
function codexReply(text: string) {
  const item: CodexItem = {
    type: "message",
    id: "msg_codex",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    { type: "response.created", response: { id: "resp_test", status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_test",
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

const send = (id: string, content = "hi") =>
  call(`/sessions/${id}/messages`, "POST", { content, requestId: crypto.randomUUID() });

const answered = (id: string, text: string) =>
  expect.poll(async () => JSON.stringify(await read(id)), { timeout: 20_000 }).toContain(text);

/** The child's state as its parent lists it, once its runs have ended. */
const idle = (parent: string, child: string) =>
  expect
    .poll(
      async () => {
        const { children } = await (
          await call(`/sessions/${parent}/children`)
        ).json<{ children: { id: string; state: string }[] }>();

        return children.find((candidate) => candidate.id === child)?.state;
      },
      { timeout: 20_000 },
    )
    .toBe("idle");

const followedUp = (parent: string, child: string, content: string) =>
  call(`/sessions/${parent}/children/${child}/messages`, "POST", {
    content,
    requestId: crypto.randomUUID(),
  });

async function root(model = "gpt-6-luna") {
  const response = await call("/sessions", "POST", { model });
  expect(response.status).toBe(201);

  return (await response.json<{ id: string }>()).id;
}

const configure = (id: string, body: Body) => call(`/sessions/${id}/settings`, "PUT", body);

async function spawn(parent: string) {
  const response = await call(`/sessions/${parent}/children`, "POST", {
    content: "Worker task",
    requestId: crypto.randomUUID(),
  });

  expect(response.status).toBe(202);

  return (await response.json<{ id: string }>()).id;
}

/**
 * A session on gpt-6-sol that has moved onto its Claude fallback through ChatGPT's usage limit.
 * Its fallback's return time is still in the future.
 */
async function fallBackToClaude() {
  await connectClaude();
  expect((await call("/settings/model", "PUT", { fallbackModel: "claude-opus-5-5" })).status).toBe(
    200,
  );

  const hosts: string[] = [];
  let openai = 0;

  mockFetch(async (url) => {
    const host = new URL(String(url)).hostname;
    hosts.push(host);

    if (host === "api.anthropic.com") return claudeReply("Finished on Claude");

    return openai++ === 0 ? usageLimit() : codexReply("Back on OpenAI");
  });

  const { id } = await (
    await call("/sessions", "POST", { model: "gpt-6-sol" })
  ).json<{ id: string }>();

  expect((await send(id)).status).toBe(202);
  await answered(id, "Finished on Claude");

  return { id, hosts };
}

beforeEach(async () => {
  await reset();
  await signIn();
  await credentials("openai", {
    type: "oauth",
    access,
    refresh: "test-refresh",
    expires: Date.now() + 3_600_000,
  });
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("returns to the configured model when the fallback's provider goes away before its return time", async () => {
  const { id, hosts } = await fallBackToClaude();
  expect(await listed(id)).toMatchObject({ model: "claude-opus-5-5" });

  // The return wait passes and Claude goes away: the return configures gpt-6-sol, and the message
  // must run on that fresh model, not on the Claude model read before the return.
  await setReturnAt(id, Date.now() - 1_000);
  await credentials("anthropic");
  hosts.length = 0;

  expect((await send(id, "back")).status).toBe(202);
  await answered(id, "Back on OpenAI");

  expect(hosts).toEqual(["api.openai.com"]);
  expect(await listed(id)).toMatchObject({ model: "gpt-6-sol" });

  const [returned] = (await entriesOf(id, FALLBACK_ENTRY)).filter((note) => note.returned === true);
  expect(returned).toMatchObject({ from: "claude-opus-5-5", to: "gpt-6-sol" });
}, 40_000);

it("goes back to the configured model at once when the fallback it is on can't run", async () => {
  const { id, hosts } = await fallBackToClaude();

  // The return time has not passed, but Claude is gone. The message must not be refused as if
  // Claude were both the model it is on and its own fallback: it returns to gpt-6-sol and runs.
  await credentials("anthropic");
  hosts.length = 0;

  expect((await send(id, "now")).status).toBe(202);
  await answered(id, "Back on OpenAI");

  expect(hosts).toEqual(["api.openai.com"]);
  expect(await listed(id)).toMatchObject({ model: "gpt-6-sol" });
  expect((await metadataOf(id))?.fallback).toBeUndefined();

  const [returned] = (await entriesOf(id, FALLBACK_ENTRY)).filter((note) => note.returned === true);
  expect(returned).toMatchObject({ from: "claude-opus-5-5", to: "gpt-6-sol", returned: true });
  expect(returned?.text).toContain("claude-opus-5-5 can't run");
}, 40_000);

it("stops on its fallback when neither it nor the configured model can run, naming both", async () => {
  const { id, hosts } = await fallBackToClaude();
  await credentials("anthropic");
  await credentials("openai");
  hosts.length = 0;

  const response = await send(id, "anyone?");
  expect(response.status).not.toBe(202);

  const text = await response.text();
  expect(text).toContain("claude-opus-5-5 can't run: Connect your Claude subscription first");
  expect(text).toContain("It is the fallback for gpt-6-sol");
  expect(text).toContain("the run stops here");
  expect(text).toContain("gpt-6-sol can't run either: Connect ChatGPT first");
  expect(text).not.toContain("Its fallback, claude-opus-5-5");

  // The run says when the configured model is next tried: the return wait it just re-armed.
  const metadata = await metadataOf(id);
  expect(metadata?.fallback?.returnAt).toBeDefined();
  expect(text).toContain(new Date(metadata?.fallback?.returnAt ?? 0).toISOString());

  expect(hosts).toEqual([]);
  expect(await listed(id)).toMatchObject({ model: "claude-opus-5-5" });
}, 40_000);

it("doesn't claim the configured model can't run when the return failed for another reason", async () => {
  const { id } = await fallBackToClaude();
  await credentials("anthropic");

  // The return can fail for a reason that isn't a model: here the session's transcript can't be
  // read back. gpt-6-sol is connected and fine, so the refusal must not say it can't run.
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const conversation = await state.storage.get<string>(`session:${id}`);
    const metadata = await state.storage.get<SessionMetadata>(`session-meta:${conversation}`);
    const fallback = metadata?.fallback;

    agent["returnFromFallback"] = async () =>
      fallback === undefined ? { returned: false } : { returned: false, state: fallback };
  });

  const response = await send(id, "anyone?");
  expect(response.status).not.toBe(202);

  const text = await response.text();
  expect(text).toContain("claude-opus-5-5 can't run");
  expect(text).toContain("the session could not be moved back to gpt-6-sol just now");
  expect(text).not.toContain("gpt-6-sol can't run either");
  expect(await listed(id)).toMatchObject({ model: "claude-opus-5-5" });
}, 40_000);

it("refuses a start when the configured model and its fallback can't run, naming both", async () => {
  expect((await call("/settings/model", "PUT", { fallbackModel: "claude-opus-5-5" })).status).toBe(
    200,
  );

  const { id } = await (
    await call("/sessions", "POST", { model: "gpt-6-sol" })
  ).json<{ id: string }>();

  // Neither subscription is connected any more: the session's model and its saved fallback can't
  // run, so the message is refused with both named, not with a model presented as its own fallback.
  await credentials("openai");

  const hosts: string[] = [];

  mockFetch(async (url) => {
    hosts.push(new URL(String(url)).hostname);

    return claudeReply("Should not run");
  });

  const response = await send(id);
  expect(response.status).not.toBe(202);

  const text = await response.text();
  expect(text).toContain("gpt-6-sol can't run: Connect ChatGPT first");
  expect(text).toContain(
    "Its fallback, claude-opus-5-5, can't run either: Connect your Claude subscription first",
  );
  expect(text).toContain("Settings > Models");
  expect(hosts).toEqual([]);
  expect(await listed(id)).toMatchObject({ model: "gpt-6-sol" });
}, 30_000);

it("starts an owner's follow-up on the worker fallback when the worker's model can't run", async () => {
  await connectClaude();

  const hosts: string[] = [];

  mockFetch(async (url) => {
    const host = new URL(String(url)).hostname;
    hosts.push(host);

    return host === "api.anthropic.com" ? claudeReply("Worker done") : codexReply("Worker back");
  });

  const parent = await root();
  expect(
    (
      await configure(parent, {
        workerModel: "claude-opus-5-5",
        workerFallbackModel: "gpt-6-luna",
      })
    ).status,
  ).toBe(200);

  const child = await spawn(parent);
  await answered(child, "Worker done");
  await idle(parent, child);
  expect(await listed(child)).toMatchObject({ model: "claude-opus-5-5" });

  // Claude goes away: the same worker spawned fresh now starts on its worker fallback.
  await credentials("anthropic");
  hosts.length = 0;

  expect((await followedUp(parent, child, "More")).status).toBe(202);
  await answered(child, "Worker back");

  expect(hosts).toEqual(["api.openai.com"]);
  expect(await listed(child)).toMatchObject({ model: "gpt-6-luna" });

  const [note] = (await entriesOf(child, FALLBACK_ENTRY)).filter(
    (entry) => entry.returned === false,
  );

  expect(note).toMatchObject({ from: "claude-opus-5-5", to: "gpt-6-luna", reason: "unavailable" });
}, 40_000);

it("refuses an owner's follow-up while auto-fallback is off, even with a worker fallback saved", async () => {
  await connectClaude();

  mockFetch(async (url) =>
    new URL(String(url)).hostname === "api.anthropic.com"
      ? claudeReply("Worker done")
      : codexReply("Should not run"),
  );

  const parent = await root();
  expect(
    (
      await configure(parent, {
        workerModel: "claude-opus-5-5",
        workerFallbackModel: "gpt-6-luna",
        workerAutoFallback: false,
      })
    ).status,
  ).toBe(200);

  const child = await spawn(parent);
  await answered(child, "Worker done");
  await idle(parent, child);

  await credentials("anthropic");

  const response = await followedUp(parent, child, "More");
  expect(response.status).not.toBe(202);

  const text = await response.text();
  expect(text).toContain("claude-opus-5-5 can't run");
  expect(text).toContain("Auto-fallback is off");
  expect(text).toContain("gpt-6-luna");
  expect(await listed(child)).toMatchObject({ model: "claude-opus-5-5" });
  expect(await entriesOf(child, FALLBACK_ENTRY)).toEqual([]);
}, 40_000);

it("names the parent session's Workers menu when a worker with no fallback can't run", async () => {
  await connectClaude();

  mockFetch(async () => claudeReply("Worker done"));

  const parent = await root();
  expect((await configure(parent, { workerModel: "claude-opus-5-5" })).status).toBe(200);

  const child = await spawn(parent);
  await answered(child, "Worker done");
  await idle(parent, child);

  await credentials("anthropic");

  const response = await followedUp(parent, child, "More");
  expect(response.status).not.toBe(202);

  const text = await response.text();
  expect(text).toContain("claude-opus-5-5 can't run: Connect your Claude subscription first");
  expect(text).toContain("Set a fallback model in its parent session's Workers menu");
  expect(text).not.toContain("Settings > Models");
}, 40_000);

it("points a follow-up at Settings when the session it reaches is not a spawned worker", async () => {
  await connectClaude();

  mockFetch(async () => claudeReply("Worker done"));

  const parent = await root();
  expect((await configure(parent, { workerModel: "claude-opus-5-5" })).status).toBe(200);

  const child = await spawn(parent);
  await answered(child, "Worker done");
  await idle(parent, child);

  // A child from before a worker was marked as spawned: the follow-up still reaches it, but its
  // settings are its own, so the refusal must not send the owner to a parent's Workers menu.
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    // A child's id is its conversation id; only a session's own id has an alias.
    const conversation = (await state.storage.get<string>(`session:${child}`)) ?? child;
    const key = `session-meta:${conversation}`;
    const metadata = await state.storage.get<SessionMetadata>(key);

    await state.storage.put(key, { ...metadata, spawned: undefined });
  });

  await credentials("anthropic");

  const response = await followedUp(parent, child, "More");
  expect(response.status).not.toBe(202);

  const text = await response.text();
  expect(text).toContain("claude-opus-5-5 can't run");
  expect(text).toContain("Set a fallback model in Settings > Models");
  expect(text).not.toContain("Workers menu");
}, 40_000);

it("serialises returns that find the same fallback, writing one entry", async () => {
  const { id } = await fallBackToClaude();

  const results = await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    // SAFETY: the storage key was written by sessionMetadataKey from a ConversationId.
    const conversation = Number(
      (await state.storage.get<string>(`session:${id}`))!,
    ) as ConversationId;

    const now = Date.now();

    // The alarm's return finds the wait still running, and two callers whose fallback can't run
    // join it: they must queue behind one another rather than both start a run when it ends.
    return await Promise.all([
      agent["returnFromFallback"](conversation, now),
      agent["returnFromFallback"](conversation, now, "its provider is gone"),
      agent["returnFromFallback"](conversation, now, "its provider is gone"),
    ]);
  });

  expect(results.map((result) => result.returned)).toEqual([false, true, true]);

  const returned = (await entriesOf(id, FALLBACK_ENTRY)).filter((note) => note.returned === true);

  expect(returned).toHaveLength(1);
  expect(returned[0]).toMatchObject({ from: "claude-opus-5-5", to: "gpt-6-sol" });
  expect((await metadataOf(id))?.fallback).toBeUndefined();
}, 40_000);

it("never names a model as its own fallback", async () => {
  // The owner saves the same model as both the default and its fallback, then ChatGPT goes away.
  expect(
    (
      await call("/settings/model", "PUT", {
        model: "gpt-6-sol",
        fallbackModel: "gpt-6-sol",
      })
    ).status,
  ).toBe(200);

  const { id } = await (
    await call("/sessions", "POST", { model: "gpt-6-sol" })
  ).json<{ id: string }>();

  await credentials("openai");

  const response = await send(id);
  expect(response.status).not.toBe(202);

  const text = await response.text();
  expect(text).toContain("gpt-6-sol can't run: Connect ChatGPT first");
  expect(text).toContain("Its fallback is that same model");
  expect(text).not.toContain("Its fallback, gpt-6-sol");
}, 30_000);
