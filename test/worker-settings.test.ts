import { env } from "cloudflare:workers";
import { SELF, abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { resetStorage } from "./storage";

/**
 * The worker settings beside the worker model: the effort, speed and auto-fallback an
 * orchestrator's new children start with (Coordination.spawn, Agent.workerSettings).
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const Listed = Schema.Struct({
  id: Schema.String,
  model: Schema.String,
  thinkingLevel: Schema.optional(Schema.String),
  speed: Schema.optional(Schema.String),
  autoFallback: Schema.optional(Schema.Boolean),
  workerModel: Schema.optional(Schema.String),
  workerThinkingLevel: Schema.optional(Schema.String),
  workerSpeed: Schema.optional(Schema.String),
  workerAutoFallback: Schema.optional(Schema.Boolean),
});

const RequestBody = Schema.fromJsonString(
  Schema.Struct({ model: Schema.String, service_tier: Schema.optional(Schema.String) }),
);

/** A one-line Claude answer over SSE. */
function claudeReply(text = "Done") {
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
        message: "subscription_sharing_usage_limit_exceeded: The usage limit has been reached",
      },
    },
    { status: 429 },
  );

/** The model requests children made for their task, by the task's text. */
let requests: { task: string; model: string; tier: string | undefined }[] = [];
let roots: string[] = [];

beforeEach(async () => {
  await resetStorage();
  await signIn();
  requests = [];
  roots = [];
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });
  mockFetch(async (_, init) => {
    const text = await new Response(init?.body).text();
    const task = /Worker task \d+/.exec(text)?.[0];

    if (task) {
      const body = Schema.decodeUnknownSync(RequestBody)(text);
      requests.push({ task, model: body.model, tier: body.service_tier });
    }

    // Ends the run without an answer; these tests look at how it started.
    return Response.json({ error: { message: "Model unavailable" } }, { status: 400 });
  });
});

afterEach(async () => {
  for (const id of roots)
    await SELF.fetch(`https://worker/api/sessions/${id}/abort`, { method: "POST", headers });
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

/** A JSON request body: settings, a new session or a child, as the web app sends them. */
type Body = Record<string, string | boolean | number | null>;

function call(path: string, method = "GET", body?: Body) {
  return SELF.fetch(`https://worker/api${path}`, {
    method,
    headers,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}

async function root(body: Record<string, string | boolean>) {
  const response = await call("/sessions", "POST", body);

  expect(response.status).toBe(201);
  const { id } = await response.json<{ id: string }>();
  roots.push(id);

  return id;
}

let tasks = 0;

/** Spawn a child over HTTP, as the composer's API does; returns its id and the task's text. */
async function spawn(parent: string, model?: string) {
  const task = `Worker task ${++tasks}`;

  const response = await call(`/sessions/${parent}/children`, "POST", {
    content: task,
    requestId: crypto.randomUUID(),
    ...(model && { model }),
  });

  expect(response.status).toBe(202);

  const { id, model: childModel } = await response.json<{ id: string; model: string }>();

  return { id, model: childModel, task };
}

async function listed(id: string) {
  const sessions = Schema.decodeUnknownSync(Schema.Array(Listed))(
    await (await call("/sessions")).json(),
  );

  const session = sessions.find((candidate) => candidate.id === id);

  if (!session) throw new Error(`Session ${id} not listed`);

  return session;
}

const configure = (id: string, body: Record<string, string | boolean | null>) =>
  call(`/sessions/${id}/settings`, "PUT", body);

it("leaves children as they were when no worker settings are set", async () => {
  // Today a child starts on the owner's default effort for new sessions, not its parent's, at
  // standard speed and with the owner's auto-fallback default.
  expect((await call("/settings/model", "PUT", { thinkingLevel: "low" })).status).toBe(200);
  const parent = await root({ thinkingLevel: "high", speed: "fast", autoFallback: false });

  const child = await listed((await spawn(parent)).id);

  expect(child).toMatchObject({ model: "gpt-6-luna", thinkingLevel: "low" });
  expect(child.speed).toBeUndefined();
  expect(child.autoFallback).toBeUndefined();
});

it("starts new children with the worker effort, speed and auto-fallback, normalised for each model", async () => {
  const parent = await root({ model: "gpt-6-luna" });

  const set = await configure(parent, {
    workerThinkingLevel: "off",
    workerSpeed: "fast",
    workerAutoFallback: false,
  });

  expect(set.status).toBe(200);
  expect(await set.json()).toEqual({
    workerThinkingLevel: "off",
    workerSpeed: "fast",
    workerAutoFallback: false,
  });
  expect(await listed(parent)).toMatchObject({
    model: "gpt-6-luna",
    workerThinkingLevel: "off",
    workerSpeed: "fast",
    workerAutoFallback: false,
  });

  // No model named: the parent's model, with the worker effort, speed and fallback.
  const first = await spawn(parent);
  expect(await listed(first.id)).toMatchObject({
    model: "gpt-6-luna",
    thinkingLevel: "off",
    speed: "fast",
    autoFallback: false,
  });
  // Its first request already runs at that speed.
  await expect
    .poll(() => requests.find((request) => request.task === first.task), { timeout: 4000 })
    .toEqual({ task: first.task, model: "gpt-6-luna", tier: "priority" });

  // An explicit model wins for the model; the worker effort still applies, normalised for it
  // (GPT-6.2 has no "off", so it becomes High as the composer's normalisation makes it).
  const explicit = await spawn(parent, "gpt-6.2-astra");
  expect(await listed(explicit.id)).toMatchObject({
    model: "gpt-6.2-astra",
    thinkingLevel: "high",
    speed: "fast",
  });

  // Changing the settings affects new spawns only.
  expect(
    (await configure(parent, { workerThinkingLevel: "xhigh", workerSpeed: "standard" })).status,
  ).toBe(200);
  expect(await listed(first.id)).toMatchObject({ thinkingLevel: "off", speed: "fast" });
  expect(await listed((await spawn(parent)).id)).toMatchObject({ thinkingLevel: "xhigh" });

  // Cleared: back to how children started before worker settings.
  const cleared = await configure(parent, {
    workerThinkingLevel: null,
    workerSpeed: null,
    workerAutoFallback: null,
  });

  expect(await cleared.json()).toEqual({
    workerThinkingLevel: null,
    workerSpeed: null,
    workerAutoFallback: null,
  });
  const plain = await listed((await spawn(parent)).id);
  expect(plain.thinkingLevel).toBe("medium");
  expect(plain.speed).toBeUndefined();
  expect(plain.autoFallback).toBeUndefined();
});

it("normalises the worker effort for the worker model when either is chosen", async () => {
  const parent = await root({ model: "gpt-6-luna" });

  expect((await configure(parent, { workerThinkingLevel: "off" })).status).toBe(200);

  // A worker model without "off": the saved effort moves to what it accepts.
  const moved = await configure(parent, { workerModel: "gpt-6.2-sol" });
  expect(await moved.json()).toEqual({ workerModel: "gpt-6.2-sol", workerThinkingLevel: "high" });
  expect(await listed(parent)).toMatchObject({ workerThinkingLevel: "high" });

  // An effort the worker model doesn't accept, picked directly, is normalised too.
  const picked = await configure(parent, { workerThinkingLevel: "off" });
  expect(await picked.json()).toEqual({ workerThinkingLevel: "high" });

  // One it accepts is kept as chosen.
  expect(await (await configure(parent, { workerThinkingLevel: "max" })).json()).toEqual({
    workerThinkingLevel: "max",
  });

  // A new orchestrator's worker effort is normalised for its worker model as it starts.
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: "test-claude-key" });
  });

  const orchestrator = await root({
    orchestrator: true,
    workerModel: "claude-sonnet-5-5",
    workerThinkingLevel: "off",
    workerSpeed: "fast",
  });

  expect(await listed(orchestrator)).toMatchObject({
    workerModel: "claude-sonnet-5-5",
    workerThinkingLevel: "high",
    workerSpeed: "fast",
  });
});

it("refuses worker settings that aren't valid choices", async () => {
  const parent = await root({});

  const invalid: Record<string, string>[] = [
    { workerThinkingLevel: "turbo" },
    { workerSpeed: "warp" },
    { workerAutoFallback: "yes" },
  ];

  for (const body of invalid) expect((await configure(parent, body)).status).toBe(400);

  expect((await call("/sessions", "POST", { workerThinkingLevel: "turbo" })).status).toBe(400);
  expect(await listed(parent)).not.toHaveProperty("workerThinkingLevel");
});

it("records the worker speed and auto-fallback before the first prompt, even if the spawn's write is lost", async () => {
  const parent = await root({ model: "gpt-6-luna" });

  expect((await configure(parent, { workerSpeed: "fast", workerAutoFallback: false })).status).toBe(
    200,
  );

  // As if the object restarted between the spawn's commit and its metadata write.
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    agent["coordination"]["deps"].spawned = async () => {};
  });

  const child = await spawn(parent);

  // The child's first delivery recorded them before its prompt went in: it already runs fast.
  await expect
    .poll(() => requests.find((request) => request.task === child.task), { timeout: 4000 })
    .toEqual({ task: child.task, model: "gpt-6-luna", tier: "priority" });
  expect(await listed(child.id)).toMatchObject({ speed: "fast", autoFallback: false });
});

it("gives a worker the model its parent is configured on, not the fallback the parent is running on", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: "test-claude-key" });
  });

  mockFetch(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    return url.hostname === "api.openai.com" ? usageLimit() : claudeReply();
  });

  expect((await call("/settings/model", "PUT", { fallbackModel: "claude-opus-5-5" })).status).toBe(
    200,
  );

  const parent = await root({ model: "gpt-6-luna" });

  expect(
    (
      await call(`/sessions/${parent}/messages`, "POST", {
        content: "Move onto the fallback",
        requestId: crypto.randomUUID(),
      })
    ).status,
  ).toBe(202);

  await expect
    .poll(() => listed(parent).then((session) => session.model), { timeout: 20_000 })
    .toBe("claude-opus-5-5");

  // No worker model saved: the child starts on the model its parent is configured on, not the
  // fallback the parent is on, so it has a configured model and a return of its own.
  const child = await spawn(parent);

  expect(child.model).toBe("gpt-6-luna");
  expect(await listed(child.id)).toMatchObject({ model: "gpt-6-luna" });
}, 30_000);

it("refuses a worker whose model can't run when auto-fallback is off, instead of using its fallback", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: "test-claude-key" });
  });

  mockFetch(async () => Response.json({ error: { message: "Unavailable" } }, { status: 400 }));

  const parent = await root({ model: "gpt-6-luna" });

  expect(
    (
      await configure(parent, {
        workerModel: "claude-opus-5-5",
        workerFallbackModel: "gpt-6-sol",
      })
    ).status,
  ).toBe(200);

  // Auto-fallback off: the worker fallback may not take the child's run, at the start either.
  expect((await call("/settings/model", "PUT", { autoFallback: false })).status).toBe(200);

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:anthropic");
  });

  const refused = await call(`/sessions/${parent}/children`, "POST", {
    content: "Worker task refused",
    requestId: crypto.randomUUID(),
  });

  expect(refused.status).not.toBe(202);

  const error = await refused.text();
  expect(error).toContain("claude-opus-5-5 can't run");
  expect(error).toContain("Auto-fallback is off");

  // No child was created on the fallback.
  const children = await call(`/sessions/${parent}/children`);
  expect(await children.json()).toMatchObject({ children: [] });
}, 30_000);

it("refuses children when their saved worker model can't run and no worker fallback is set, and uses the worker fallback when there is one", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: "test-claude-key" });
  });

  const parent = await root({ model: "gpt-6-luna" });
  expect(
    (await configure(parent, { workerModel: "claude-opus-5-5", workerThinkingLevel: "off" }))
      .status,
  ).toBe(200);

  // Claude goes away: nothing stands in for the worker model, so the spawn is refused. It is not
  // moved onto the parent's model, and the choice stays saved for when Claude is back.
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:anthropic");
  });

  const refused = await call(`/sessions/${parent}/children`, "POST", {
    content: "Worker task refused",
    requestId: crypto.randomUUID(),
  });

  expect(refused.status).not.toBe(202);
  expect(await refused.text()).toContain("claude-opus-5-5 can't run");
  // Claude has no Off: the saved effort reads as High for it.
  expect(await listed(parent)).toMatchObject({
    workerModel: "claude-opus-5-5",
    workerThinkingLevel: "high",
  });

  // The worker fallback takes its place: children start on it, at the effort saved with it.
  expect(
    (
      await configure(parent, {
        workerFallbackModel: "gpt-6-sol",
        workerFallbackThinkingLevel: "low",
      })
    ).status,
  ).toBe(200);

  expect(await listed((await spawn(parent)).id)).toMatchObject({
    model: "gpt-6-sol",
    thinkingLevel: "low",
  });
});

it("gives a grandchild the worker model its parent is configured on, not the fallback it started on", async () => {
  const credential = { type: "api_key", key: "test-claude-key" };

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", credential);
  });

  const parent = await root({ model: "gpt-6-luna" });
  expect(
    (
      await configure(parent, {
        workerModel: "claude-opus-5-5",
        workerThinkingLevel: "low",
        workerFallbackModel: "gpt-6-sol",
      })
    ).status,
  ).toBe(200);

  // Claude goes away: the child starts on the worker fallback, and is configured on the worker
  // model it returns to, so its own children run on that, not the fallback.
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:anthropic");
  });

  const child = await spawn(parent);

  expect(child.model).toBe("gpt-6-sol");
  // Nothing is pinned onto the child: what its own children start on is its own setting, resolved
  // at each spawn, so the child shows only the model it is running on.
  expect(await listed(child.id)).toMatchObject({ model: "gpt-6-sol" });

  // Claude is back: the grandchild runs on the model the child is configured on.
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", credential);
  });

  const grandchild = await spawn(child.id);

  expect(grandchild.model).toBe("claude-opus-5-5");
  // And at the effort the child returns to ("low", the worker effort it was started with), not the
  // effort it is on while its fallback runs.
  expect(await listed(grandchild.id)).toMatchObject({
    model: "claude-opus-5-5",
    thinkingLevel: "low",
  });
}, 30_000);

/** The fallback record a session holds: the model it returns to, and the one it is on. */
const fallbackOf = (id: string) =>
  runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    // A web session's id is an alias for its conversation; a child's id is the conversation.
    const conversation = (await state.storage.get<string>(`session:${id}`)) ?? id;

    const metadata = await state.storage.get<{
      fallback?: { from: string; to: string; reason: string };
    }>(`session-meta:${conversation}`);

    return metadata?.fallback;
  });

it("refuses a spawn when the model its parent is configured on can't run, and starts the worker on the worker fallback when one is set", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: "test-claude-key" });
  });

  mockFetch(async (input) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    return url.hostname === "api.openai.com" ? usageLimit() : claudeReply();
  });

  expect((await call("/settings/model", "PUT", { fallbackModel: "claude-opus-5-5" })).status).toBe(
    200,
  );

  const parent = await root({ model: "gpt-6-luna" });

  expect(
    (
      await call(`/sessions/${parent}/messages`, "POST", {
        content: "Move onto the fallback",
        requestId: crypto.randomUUID(),
      })
    ).status,
  ).toBe(202);

  await expect
    .poll(() => listed(parent).then((session) => session.model), { timeout: 20_000 })
    .toBe("claude-opus-5-5");

  // ChatGPT goes away: the model the parent is configured on can't run, though the fallback it is
  // on still can. No worker model or worker fallback is saved, so no child may start.
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:openai");
  });

  const refused = await call(`/sessions/${parent}/children`, "POST", {
    content: "Worker task refused",
    requestId: crypto.randomUUID(),
  });

  expect(refused.status).not.toBe(202);
  expect(await refused.text()).toContain("gpt-6-luna can't run");

  // With a worker fallback, the child starts on it and returns to the model its parent is
  // configured on, never to the fallback its parent is on.
  expect((await configure(parent, { workerFallbackModel: "claude-opus-5-5" })).status).toBe(200);

  const child = await spawn(parent);

  expect(child.model).toBe("claude-opus-5-5");
  expect(await listed(child.id)).toMatchObject({ model: "claude-opus-5-5" });
  expect(await fallbackOf(child.id)).toMatchObject({
    from: "gpt-6-luna",
    to: "claude-opus-5-5",
  });
}, 40_000);
