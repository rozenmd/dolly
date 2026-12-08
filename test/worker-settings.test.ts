import { env } from "cloudflare:workers";
import { SELF, abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { resetStorage } from "./storage";
import type { SessionMetadata } from "../src/model-defaults";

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

  return { id: (await response.json<{ id: string }>()).id, task };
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

it("starts children on the parent's configured model, not the fallback the parent is on", async () => {
  const parent = await root({ model: "gpt-6-luna" });

  // The parent was configured for gpt-6-sol and is on its fallback, gpt-6-luna, until it returns.
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const conversation = await state.storage.get<string>(`session:${parent}`);
    const key = `session-meta:${conversation}`;
    const metadata = await state.storage.get<SessionMetadata>(key);
    const now = Date.now();

    await state.storage.put(key, {
      ...metadata,
      fallback: {
        from: "gpt-6-sol",
        to: "gpt-6-luna",
        reason: "usage",
        at: now,
        returnAt: now + 3_600_000,
        returnThinkingLevel: "medium",
        speed: "standard",
      },
    });
  });

  const child = await spawn(parent);

  await expect
    .poll(() => requests.find((request) => request.task === child.task)?.model, { timeout: 4000 })
    .toBe("gpt-6-sol");
  expect(await listed(child.id)).toMatchObject({ model: "gpt-6-sol" });
});
