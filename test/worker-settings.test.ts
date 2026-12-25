import { env } from "cloudflare:workers";
import { SELF, abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import type { SessionMetadata } from "../src/model-defaults";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { resetStorage } from "./storage";
import { sessionObjectNameOf } from "./session-id";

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

    return Response.json({ error: { message: "Model unavailable" } }, { status: 400 });
  });
});

afterEach(async () => {
  for (const id of roots)
    await SELF.fetch(`https://worker/api/sessions/${id}/abort`, { method: "POST", headers });
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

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

  const first = await spawn(parent);
  expect(await listed(first.id)).toMatchObject({
    model: "gpt-6-luna",
    thinkingLevel: "off",
    speed: "fast",
    autoFallback: false,
  });

  await expect
    .poll(() => requests.find((request) => request.task === first.task), { timeout: 4000 })
    .toEqual({ task: first.task, model: "gpt-6-luna", tier: "priority" });

  const explicit = await spawn(parent, "gpt-6.2-astra");
  expect(await listed(explicit.id)).toMatchObject({
    model: "gpt-6.2-astra",
    thinkingLevel: "high",
    speed: "fast",
  });

  expect(
    (await configure(parent, { workerThinkingLevel: "xhigh", workerSpeed: "standard" })).status,
  ).toBe(200);
  expect(await listed(first.id)).toMatchObject({ thinkingLevel: "off", speed: "fast" });
  expect(await listed((await spawn(parent)).id)).toMatchObject({ thinkingLevel: "xhigh" });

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

  const moved = await configure(parent, { workerModel: "gpt-6.2-sol" });
  expect(await moved.json()).toEqual({ workerModel: "gpt-6.2-sol", workerThinkingLevel: "high" });
  expect(await listed(parent)).toMatchObject({ workerThinkingLevel: "high" });

  const picked = await configure(parent, { workerThinkingLevel: "off" });
  expect(await picked.json()).toEqual({ workerThinkingLevel: "high" });

  expect(await (await configure(parent, { workerThinkingLevel: "max" })).json()).toEqual({
    workerThinkingLevel: "max",
  });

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

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    agent["coordination"]["deps"].spawned = async () => {};
  });

  const child = await spawn(parent);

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

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:anthropic");
  });

  const refused = await call(`/sessions/${parent}/children`, "POST", {
    content: "Worker task refused",
    requestId: crypto.randomUUID(),
  });

  expect(refused.status).not.toBe(202);
  expect(await refused.text()).toContain("claude-opus-5-5 can't run");

  expect(await listed(parent)).toMatchObject({
    workerModel: "claude-opus-5-5",
    workerThinkingLevel: "high",
  });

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

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:anthropic");
  });

  const child = await spawn(parent);

  expect(child.model).toBe("gpt-6-sol");

  expect(await listed(child.id)).toMatchObject({ model: "gpt-6-sol" });

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", credential);
  });

  const grandchild = await spawn(child.id);

  expect(grandchild.model).toBe("claude-opus-5-5");

  expect(await listed(grandchild.id)).toMatchObject({
    model: "claude-opus-5-5",
    thinkingLevel: "low",
  });
}, 30_000);

const fallbackOf = (id: string) =>
  runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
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

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:openai");
  });

  const refused = await call(`/sessions/${parent}/children`, "POST", {
    content: "Worker task refused",
    requestId: crypto.randomUUID(),
  });

  expect(refused.status).not.toBe(202);
  expect(await refused.text()).toContain("gpt-6-luna can't run");

  expect((await configure(parent, { workerFallbackModel: "claude-opus-5-5" })).status).toBe(200);

  const child = await spawn(parent);

  expect(child.model).toBe("claude-opus-5-5");
  expect(await listed(child.id)).toMatchObject({ model: "claude-opus-5-5" });
  expect(await fallbackOf(child.id)).toMatchObject({
    from: "gpt-6-luna",
    to: "claude-opus-5-5",
  });
}, 40_000);

const workerChoices = {
  workerModel: "gpt-6-luna",
  workerThinkingLevel: "low",
  workerSpeed: "standard",
  workerAutoFallback: true,
};

const changedChoices = {
  workerModel: "gpt-6.2-sol",
  workerThinkingLevel: "high",
  workerSpeed: "fast",
  workerAutoFallback: false,
};

const originalChoices = {
  model: "gpt-6-luna",
  thinkingLevel: "low",
  speed: "standard",
  autoFallback: true,
};

const updatedChoices = {
  model: "gpt-6.2-sol",
  thinkingLevel: "high",
  speed: "fast",
  autoFallback: false,
};

async function idleChild(parent: string, child: string) {
  await expect
    .poll(
      async () => {
        const response = await call(`/sessions/${parent}/children`);
        const { children } = await response.json<{ children: { id: string; state: string }[] }>();

        return children.find((candidate) => candidate.id === child)?.state;
      },
      { timeout: 20_000 },
    )
    .toBe("idle");
}

async function nextTurn(parent: string, child: string) {
  const response = await call(`/sessions/${parent}/children/${child}/messages`, "POST", {
    content: "Continue worker task",
    requestId: crypto.randomUUID(),
  });

  expect(response.status).toBe(202);
  await idleChild(parent, child);
}

it("refreshes all inherited worker choices at the next turn, not when the parent changes", async () => {
  const parent = await root({});
  expect((await configure(parent, workerChoices)).status).toBe(200);
  const child = (await spawn(parent)).id;
  await idleChild(parent, child);
  expect(await listed(child)).toMatchObject(originalChoices);

  expect((await configure(parent, changedChoices)).status).toBe(200);
  expect(await listed(child)).toMatchObject(originalChoices);
  await nextTurn(parent, child);
  expect(await listed(child)).toMatchObject(updatedChoices);
}, 40_000);

it.each([
  ["model", { model: "gpt-6.2-astra" }, { ...originalChoices, model: "gpt-6.2-astra" }],
  ["effort", { thinkingLevel: "medium" }, { ...originalChoices, thinkingLevel: "medium" }],
  ["speed", { speed: "fast" }, { ...originalChoices, speed: "fast" }],
  ["autoFallback", { autoFallback: false }, { ...originalChoices, autoFallback: false }],
])(
  "an explicit %s choice opts the entire worker out of inheritance",
  async (_, choice, expected) => {
    const parent = await root({});
    expect((await configure(parent, workerChoices)).status).toBe(200);
    const child = (await spawn(parent)).id;
    await idleChild(parent, child);
    expect((await configure(child, choice)).status).toBe(200);
    expect(await listed(child)).toMatchObject(expected);
    expect((await configure(parent, changedChoices)).status).toBe(200);
    await nextTurn(parent, child);
    expect(await listed(child)).toMatchObject(expected);
  },
  40_000,
);

it("an explicitly chosen spawn model opts the whole worker out of future inheritance", async () => {
  const parent = await root({});
  expect((await configure(parent, workerChoices)).status).toBe(200);
  const child = (await spawn(parent, "gpt-6.2-astra")).id;
  await idleChild(parent, child);
  const before = await listed(child);
  expect(before.model).toBe("gpt-6.2-astra");
  expect((await configure(parent, changedChoices)).status).toBe(200);
  await nextTurn(parent, child);
  expect(await listed(child)).toMatchObject({
    model: before.model,
    thinkingLevel: before.thinkingLevel,
    speed: before.speed,
    autoFallback: before.autoFallback,
  });
}, 40_000);

it.each([false, true])(
  "a grandchild follows its direct parent, not its grandparent (homed: %s)",
  async (homed) => {
    await env.AGENT.getByName("owner").setSessionObjects(homed);
    const parent = await root({});
    expect((await configure(parent, workerChoices)).status).toBe(200);
    const child = (await spawn(parent)).id;
    await idleChild(parent, child);
    expect((await configure(child, workerChoices)).status).toBe(200);
    const grandchild = (await spawn(child)).id;
    await idleChild(child, grandchild);

    if (homed) await remoteListed(grandchild);
    expect((await configure(parent, changedChoices)).status).toBe(200);
    await nextTurn(child, grandchild);
    await expect.poll(() => listed(grandchild), { timeout: 15_000 }).toMatchObject(originalChoices);
    expect((await configure(child, changedChoices)).status).toBe(200);
    await nextTurn(child, grandchild);
    await expect.poll(() => listed(grandchild), { timeout: 15_000 }).toMatchObject(updatedChoices);
  },
  60_000,
);

it("a legacy worker explicitly changed by the owner stops following even when its model matches the spawn snapshot", async () => {
  const parent = await root({});
  expect((await configure(parent, workerChoices)).status).toBe(200);
  const child = (await spawn(parent)).id;
  await idleChild(parent, child);
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const conversation = (await state.storage.get<string>(`session:${child}`)) ?? child;
    const key = `session-meta:${conversation}`;

    const metadata = await state.storage.get<SessionMetadata & { followsParentSettings?: boolean }>(
      key,
    );

    expect(metadata).toBeDefined();

    if (!metadata) throw new Error("Missing worker metadata");

    delete metadata.followsParentSettings;
    await state.storage.put(key, metadata);
  });
  expect((await configure(child, { speed: "fast" })).status).toBe(200);
  expect((await configure(parent, changedChoices)).status).toBe(200);
  await nextTurn(parent, child);
  expect(await listed(child)).toMatchObject({ ...originalChoices, speed: "fast" });
}, 40_000);

it("refreshes a separately hosted worker from its parent's settings on the next turn", async () => {
  await env.AGENT.getByName("owner").setSessionObjects(true);
  const parent = await root({});
  expect((await configure(parent, workerChoices)).status).toBe(200);
  const child = (await spawn(parent)).id;
  await idleChild(parent, child);
  await expect
    .poll(async () => (await env.AGENT.getByName("owner").remoteFact(child)) !== undefined, {
      timeout: 15_000,
    })
    .toBe(true);
  expect(await listed(child)).toMatchObject(originalChoices);
  expect((await configure(parent, changedChoices)).status).toBe(200);
  expect(await listed(child)).toMatchObject(originalChoices);
  await nextTurn(parent, child);
  await expect.poll(() => listed(child), { timeout: 15_000 }).toMatchObject(updatedChoices);
}, 40_000);

it("follows the settings of an archived parent", async () => {
  const parent = await root({});
  expect((await configure(parent, workerChoices)).status).toBe(200);
  const child = (await spawn(parent)).id;
  await idleChild(parent, child);
  expect((await configure(parent, changedChoices)).status).toBe(200);
  expect((await call(`/sessions/${parent}`, "PUT", { archived: true })).status).toBe(200);
  expect(
    (
      await call(`/sessions/${child}/messages`, "POST", {
        content: "Continue",
        requestId: crypto.randomUUID(),
      })
    ).status,
  ).toBe(202);
  await idleChild(parent, child);
  expect(await listed(child)).toMatchObject(updatedChoices);
}, 40_000);

function codexReply() {
  const item = {
    type: "message",
    id: "msg_worker",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "First turn completed", annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_worker", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_worker",
        status: "completed",
        output: [item],
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      },
    },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

it.each([400, 402])(
  "ends the worker turn and notifies the parent when the newly inherited model returns %s",
  async (status) => {
    const models: string[] = [];

    mockFetch(async (_, init) => {
      const body = Schema.decodeUnknownSync(RequestBody)(await new Response(init?.body).text());

      models.push(body.model);

      if (body.model === "gpt-6.2-sol")
        return Response.json({ error: { message: "Provider rejected this model" } }, { status });

      return codexReply();
    });

    const parent = await root({});

    expect((await configure(parent, { ...workerChoices, workerAutoFallback: false })).status).toBe(
      200,
    );
    const child = (await spawn(parent)).id;

    await idleChild(parent, child);
    expect(await listed(child)).toMatchObject({ model: "gpt-6-luna" });
    expect((await configure(parent, { ...changedChoices, workerAutoFallback: false })).status).toBe(
      200,
    );

    const response = await call(`/sessions/${parent}/children/${child}/messages`, "POST", {
      content: "Try the newly selected model",
      requestId: crypto.randomUUID(),
    });

    expect(response.status).toBe(202);
    await expect.poll(() => models.includes("gpt-6.2-sol"), { timeout: 15_000 }).toBe(true);
    await expect
      .poll(
        async () =>
          (await (await call(`/sessions/${parent}/children/${child}`)).json<{ state: string }>())
            .state,
        { timeout: 15_000 },
      )
      .toBe("error");
    await expect
      .poll(async () => JSON.stringify(await (await call(`/sessions/${parent}`)).json()), {
        timeout: 15_000,
      })
      .toContain(`Worker task \`${child}\` ended in error without reporting back.`);
  },
  40_000,
);

async function remoteListed(id: string) {
  await expect
    .poll(async () => (await env.AGENT.getByName("owner").remoteFact(id)) !== undefined, {
      timeout: 15_000,
    })
    .toBe(true);
}

async function makeLegacy(child: string, homed: boolean) {
  const name = homed ? sessionObjectNameOf(child) : "owner";

  await runInDurableObject(env.AGENT.getByName(name), async (agent, state) => {
    const conversation = homed
      ? agent["adopted"]?.conversation
      : ((await state.storage.get<string>(`session:${child}`)) ?? child);

    if (conversation === undefined) throw new Error("Missing worker conversation");

    const key = `session-meta:${conversation}`;
    const metadata = await state.storage.get<SessionMetadata>(key);

    if (!metadata) throw new Error("Missing worker metadata");

    delete metadata.followsParentSettings;
    await state.storage.put(key, metadata);
  });
}

it.each([false, true])(
  "legacy worker follows two consecutive model and effort changes (homed: %s)",
  async (homed) => {
    await env.AGENT.getByName("owner").setSessionObjects(homed);
    const parent = await root({});
    expect((await configure(parent, workerChoices)).status).toBe(200);
    const child = (await spawn(parent)).id;
    await idleChild(parent, child);

    if (homed) await remoteListed(child);
    await makeLegacy(child, homed);
    expect((await configure(parent, changedChoices)).status).toBe(200);
    await nextTurn(parent, child);
    await expect.poll(() => listed(child), { timeout: 15_000 }).toMatchObject(updatedChoices);
    expect((await configure(parent, workerChoices)).status).toBe(200);
    await nextTurn(parent, child);
    await expect.poll(() => listed(child), { timeout: 15_000 }).toMatchObject(originalChoices);
  },
  60_000,
);

it.each([false, true])(
  "owner override wins over a concurrent worker resume and remains pinned (homed: %s)",
  async (homed) => {
    await env.AGENT.getByName("owner").setSessionObjects(homed);
    const parent = await root({});
    expect((await configure(parent, workerChoices)).status).toBe(200);
    const child = (await spawn(parent)).id;
    await idleChild(parent, child);

    if (homed) await remoteListed(child);
    expect((await configure(parent, changedChoices)).status).toBe(200);

    const [resume, override] = await Promise.all([
      call(`/sessions/${parent}/children/${child}/messages`, "POST", {
        content: "Concurrent resume",
        requestId: crypto.randomUUID(),
      }),
      configure(child, {
        model: "gpt-6.2-astra",
        thinkingLevel: "low",
        speed: "standard",
        autoFallback: true,
      }),
    ]);

    expect(resume.status).toBe(202);
    expect(override.status).toBe(200);
    await idleChild(parent, child);
    await nextTurn(parent, child);
    await expect
      .poll(() => listed(child), { timeout: 15_000 })
      .toMatchObject({
        model: "gpt-6.2-astra",
        thinkingLevel: "low",
        speed: "standard",
        autoFallback: true,
      });
  },
  60_000,
);

it.each([false, true])(
  "normalizes inherited effort when the parent switches the worker model (homed: %s)",
  async (homed) => {
    await env.AGENT.getByName("owner").setSessionObjects(homed);
    const parent = await root({});
    expect(
      (await configure(parent, { workerModel: "gpt-6-luna", workerThinkingLevel: "off" })).status,
    ).toBe(200);
    const child = (await spawn(parent)).id;
    await idleChild(parent, child);

    if (homed) await remoteListed(child);
    expect(await listed(child)).toMatchObject({ model: "gpt-6-luna", thinkingLevel: "off" });
    expect((await configure(parent, { workerModel: "gpt-6.2-sol" })).status).toBe(200);
    await nextTurn(parent, child);
    await expect
      .poll(() => listed(child), { timeout: 15_000 })
      .toMatchObject({
        model: "gpt-6.2-sol",
        thinkingLevel: "high",
      });
  },
  60_000,
);

it.each([false, true])(
  "preserves a worker retitle during a concurrent parent-driven resume (homed: %s)",
  async (homed) => {
    await env.AGENT.getByName("owner").setSessionObjects(homed);
    const parent = await root({});
    expect((await configure(parent, workerChoices)).status).toBe(200);
    const child = (await spawn(parent)).id;
    await idleChild(parent, child);

    if (homed) await remoteListed(child);
    expect((await configure(parent, changedChoices)).status).toBe(200);

    const [resume, changed] = await Promise.all([
      call(`/sessions/${parent}/children/${child}/messages`, "POST", {
        content: "Resume while owner updates worker",
        requestId: crypto.randomUUID(),
      }),
      call(`/sessions/${child}/title`, "PUT", { title: "Owner's worker title" }),
    ]);

    expect(resume.status).toBe(202);
    expect(changed.status).toBe(200);
    await idleChild(parent, child);

    const expected = { title: "Owner's worker title" };

    await expect
      .poll(
        async () => {
          const response = await call("/sessions?scope=all");

          const sessions = await response.json<
            {
              id: string;
              archived?: boolean;
              title?: string;
              model?: string;
              thinkingLevel?: string;
              speed?: string;
              autoFallback?: boolean;
            }[]
          >();

          return sessions.find((session) => session.id === child);
        },
        { timeout: 15_000 },
      )
      .toMatchObject({ ...expected, ...updatedChoices });
  },
  60_000,
);
