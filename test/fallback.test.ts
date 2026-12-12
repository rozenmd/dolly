import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { headers, signIn } from "./session";
import { TEST_TITLE, mockFetch } from "./titles";
import { Live, Snapshot } from "../src/transcript";
import { fallbackEffort, modelError, resetAt } from "../src/model-capabilities";
import { FALLBACK_ENTRY, MODEL_NOTICE_ENTRY, type SessionMetadata } from "../src/model-defaults";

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
  (
    await (await call("/sessions")).json<{ id: string; model: string; thinkingLevel?: string }[]>()
  ).find((session) => session.id === id);

const Note = Schema.Struct({
  from: Schema.optional(Schema.String),
  to: Schema.optional(Schema.String),
  model: Schema.optional(Schema.String),
  reason: Schema.optional(Schema.String),
  thinkingLevel: Schema.optional(Schema.String),
  returned: Schema.optional(Schema.Boolean),
  text: Schema.optional(Schema.String),
});

const entriesOf = async (id: string, kind: string) =>
  (await read(id)).entries
    .filter((entry) => entry.kind === kind)
    .map((entry) => Schema.decodeUnknownSync(Note)(entry.data));

const runFailed = async (id: string) =>
  Schema.decodeUnknownSync(Live)((await read(id)).docs["pi.live"]).runFailure?.reason;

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

const overloaded = () =>
  Response.json(
    {
      error: {
        type: "server_error",
        message: "The inference service is overloaded. Please try again later.",
      },
    },
    { status: 429 },
  );

const claudeLimit = () =>
  Response.json(
    {
      type: "error",
      error: {
        type: "invalid_request_error",
        message: "You've hit your session limit · resets 12:50pm (UTC)",
      },
    },
    { status: 400 },
  );

async function connectClaude() {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: "test-claude-key" });
  });
}

async function connectGo() {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:opencode-go", { type: "api_key", key: "test-go-key" });
    await state.storage.put("opencode-go:models", {
      ids: ["deepseek-v4.1"],
      fetchedAt: Date.now(),
    });
  });
}

const setReturnAt = (id: string, returnAt: number) =>
  runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const conversation = await state.storage.get<string>(`session:${id}`);
    const key = `session-meta:${conversation}`;
    const metadata = await state.storage.get<SessionMetadata>(key);
    const fallback = metadata?.fallback;

    if (fallback)
      await state.storage.put(key, { ...metadata, fallback: { ...fallback, returnAt } });
  });

async function send(id: string, content = "hi") {
  expect(
    (await call(`/sessions/${id}/messages`, "POST", { content, requestId: crypto.randomUUID() }))
      .status,
  ).toBe(202);
}

const answered = async (id: string, text: string) =>
  expect.poll(async () => JSON.stringify(await read(id)), { timeout: 20_000 }).toContain(text);

beforeEach(async () => {
  await reset();
  await signIn();
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("ends a run on a usage limit with a notice when no fallback is set, and does not switch", async () => {
  await connectClaude();
  const hosts: string[] = [];

  mockFetch(async (url) => {
    hosts.push(new URL(String(url)).hostname);

    return hosts.at(-1) === "api.openai.com" ? usageLimit() : claudeReply("Should not run");
  });

  const { id } = await (
    await call("/sessions", "POST", { model: "gpt-6-luna" })
  ).json<{ id: string }>();

  await send(id);

  await expect.poll(() => runFailed(id), { timeout: 20_000 }).toBe("model_error");

  expect(hosts).toEqual(["api.openai.com"]);
  expect(await listed(id)).toMatchObject({ model: "gpt-6-luna" });
  expect(await entriesOf(id, FALLBACK_ENTRY)).toEqual([]);

  const [notice] = await entriesOf(id, MODEL_NOTICE_ENTRY);
  expect(notice?.text).toContain("gpt-6-luna");
  expect(notice?.text).toContain("usage limit");
  expect(notice?.text).toContain("Settings > Models");
}, 30_000);

it("switches to exactly the saved fallback, at the effort saved with it, whatever the session's effort", async () => {
  await connectClaude();

  const saved = await call("/settings/model", "PUT", {
    fallbackModel: "claude-opus-5-5",
    fallbackThinkingLevel: "medium",
  });

  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({
    fallback: { model: "claude-opus-5-5", thinkingLevel: "medium", speed: null, usable: true },
  });

  const hosts: string[] = [];

  mockFetch(async (url) => {
    hosts.push(new URL(String(url)).hostname);

    return hosts.at(-1) === "api.openai.com" ? usageLimit() : claudeReply("Finished on Claude");
  });

  const { id } = await (
    await call("/sessions", "POST", { model: "gpt-6-sol", thinkingLevel: "max" })
  ).json<{ id: string }>();

  await send(id);
  await answered(id, "Finished on Claude");

  expect(hosts).toEqual(["api.openai.com", "api.anthropic.com"]);
  const [note] = await entriesOf(id, FALLBACK_ENTRY);
  expect(note).toMatchObject({
    from: "gpt-6-sol",
    to: "claude-opus-5-5",
    thinkingLevel: "medium",
    reason: "usage",
  });
  expect(note?.text).toContain("reached its usage limit");
  expect(await listed(id)).toMatchObject({ model: "claude-opus-5-5", thinkingLevel: "medium" });
}, 30_000);

it("retries an overloaded 429 instead of treating it as a usage limit, then falls back only when the retries run out", async () => {
  await connectClaude();
  await call("/settings/model", "PUT", { fallbackModel: "claude-opus-5-5" });
  const hosts: string[] = [];

  mockFetch(async (url) => {
    hosts.push(new URL(String(url)).hostname);

    return hosts.at(-1) === "api.openai.com" ? overloaded() : claudeReply("Finished on Claude");
  });

  const { id } = await (
    await call("/sessions", "POST", { model: "gpt-6-sol" })
  ).json<{ id: string }>();

  await send(id);
  await answered(id, "Finished on Claude");

  const openai = hosts.filter((host) => host === "api.openai.com").length;
  expect(openai).toBeGreaterThan(1);
  expect(hosts.at(-1)).toBe("api.anthropic.com");

  const [note] = await entriesOf(id, FALLBACK_ENTRY);
  expect(note).toMatchObject({ reason: "unavailable" });
  expect(note?.text).toContain("unavailable after its retries");
}, 60_000);

it("does not switch on an overloaded 429 when no fallback is set: it fails visibly", async () => {
  await connectClaude();
  const hosts: string[] = [];

  mockFetch(async (url) => {
    hosts.push(new URL(String(url)).hostname);

    return overloaded();
  });

  const { id } = await (
    await call("/sessions", "POST", { model: "gpt-6-sol" })
  ).json<{ id: string }>();

  await send(id);
  await expect.poll(() => runFailed(id), { timeout: 50_000 }).toBe("model_error");

  expect(hosts.every((host) => host === "api.openai.com")).toBe(true);
  expect(hosts.length).toBeGreaterThan(1);
  expect(await listed(id)).toMatchObject({ model: "gpt-6-sol" });
  const [notice] = await entriesOf(id, MODEL_NOTICE_ENTRY);
  expect(notice?.text).toContain("unavailable after its retries");
  expect(notice?.text).toContain("Settings > Models");
}, 60_000);

it("never selects a model other than the session's own or the owner's fallback, with every provider connected", async () => {
  await connectClaude();
  await connectGo();
  const hosts: string[] = [];

  mockFetch(async (url) => {
    hosts.push(new URL(String(url)).hostname);

    return hosts.at(-1) === "api.openai.com" ? usageLimit() : claudeReply("Finished on Claude");
  });

  const bare = await (
    await call("/sessions", "POST", { model: "gpt-6-luna", autoFallback: true })
  ).json<{ id: string }>();

  await send(bare.id);
  await expect.poll(() => runFailed(bare.id), { timeout: 20_000 }).toBe("model_error");
  expect(await listed(bare.id)).toMatchObject({ model: "gpt-6-luna" });

  await call("/settings/model", "PUT", { fallbackModel: "claude-opus-5-5" });

  const chosen = await (
    await call("/sessions", "POST", { model: "gpt-6-luna" })
  ).json<{ id: string }>();

  await send(chosen.id);
  await answered(chosen.id, "Finished on Claude");

  const moved = (await entriesOf(chosen.id, FALLBACK_ENTRY)).map((note) => note.to);
  expect(moved).toEqual(["claude-opus-5-5"]);
  expect(await listed(chosen.id)).toMatchObject({ model: "claude-opus-5-5" });

  expect(hosts).not.toContain("opencode.ai");
}, 40_000);

it("refuses a fallback that's switched off by auto-fallback, and names the switch", async () => {
  await connectClaude();
  await call("/settings/model", "PUT", { fallbackModel: "claude-opus-5-5" });
  const hosts: string[] = [];

  mockFetch(async (url) => {
    hosts.push(new URL(String(url)).hostname);

    return usageLimit();
  });

  const { id } = await (
    await call("/sessions", "POST", { model: "gpt-6-sol", autoFallback: false })
  ).json<{ id: string }>();

  await send(id);
  await expect.poll(() => runFailed(id), { timeout: 20_000 }).toBe("model_error");

  expect(hosts).toEqual(["api.openai.com"]);
  expect(await listed(id)).toMatchObject({ model: "gpt-6-sol" });
  const [notice] = await entriesOf(id, MODEL_NOTICE_ENTRY);
  expect(notice?.text).toContain("Auto-fallback is off");
}, 30_000);

it("refuses a start on an unusable model when auto-fallback is off, naming the model, and switches nothing", async () => {
  await connectClaude();
  const hosts: string[] = [];

  mockFetch(async (url) => {
    hosts.push(new URL(String(url)).hostname);

    return claudeReply("Should not run");
  });

  const saved = await call("/settings/model", "PUT", {
    model: "gpt-6-sol",
    fallbackModel: "claude-opus-5-5",
    autoFallback: false,
  });

  expect(saved.status).toBe(200);

  const created = await call("/sessions", "POST", {});
  expect(created.status).toBe(201);
  const { id } = await created.json<{ id: string }>();
  expect(await listed(id)).toMatchObject({ model: "gpt-6-sol" });

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:openai");
  });

  const refused = await call("/sessions", "POST", {});
  expect(refused.status).toBe(409);

  const error = await refused.text();
  expect(error).toContain("gpt-6-sol can't run");
  expect(error).toContain("Auto-fallback is off");

  const message = await call(`/sessions/${id}/messages`, "POST", {
    content: "hi",
    requestId: crypto.randomUUID(),
  });

  expect(message.status).not.toBe(202);

  const messageError = await message.text();

  expect(messageError).toContain("Auto-fallback is off");
  expect(messageError).toContain("gpt-6-sol");
  expect(hosts).toEqual([]);
  expect(await listed(id)).toMatchObject({ model: "gpt-6-sol" });
}, 30_000);

it("names both models and stops when the fallback runs out too: no chain", async () => {
  await connectClaude();
  await call("/settings/model", "PUT", { fallbackModel: "claude-opus-5-5" });
  const hosts: string[] = [];

  mockFetch(async (url) => {
    hosts.push(new URL(String(url)).hostname);

    return hosts.at(-1) === "api.openai.com" ? usageLimit() : claudeLimit();
  });

  const { id } = await (
    await call("/sessions", "POST", { model: "gpt-6-sol" })
  ).json<{ id: string }>();

  await send(id);
  await expect.poll(() => runFailed(id), { timeout: 20_000 }).toBe("model_error");

  expect(hosts).toEqual(["api.openai.com", "api.anthropic.com"]);
  expect(await listed(id)).toMatchObject({ model: "claude-opus-5-5" });
  const [notice] = await entriesOf(id, MODEL_NOTICE_ENTRY);
  expect(notice?.text).toContain("gpt-6-sol");
  expect(notice?.text).toContain("claude-opus-5-5");
  expect(notice?.text).toContain("doesn't fall back twice");
}, 30_000);

it("returns to the configured model once its wait has passed, and falls back again if it runs out again", async () => {
  await connectClaude();
  await call("/settings/model", "PUT", { fallbackModel: "claude-opus-5-5" });
  const hosts: string[] = [];

  mockFetch(async (url) => {
    hosts.push(new URL(String(url)).hostname);

    return hosts.at(-1) === "api.openai.com" ? usageLimit() : claudeReply("Finished on Claude");
  });

  const { id } = await (
    await call("/sessions", "POST", { model: "gpt-6-sol" })
  ).json<{ id: string }>();

  await send(id);
  await answered(id, "Finished on Claude");
  expect(await listed(id)).toMatchObject({ model: "claude-opus-5-5" });

  await setReturnAt(id, Date.now() - 1_000);
  hosts.length = 0;
  await send(id, "again");

  await expect
    .poll(
      async () =>
        (await entriesOf(id, FALLBACK_ENTRY)).filter((note) => note.returned === true).length,
      {
        timeout: 20_000,
      },
    )
    .toBe(1);
  await expect
    .poll(
      async () =>
        (await entriesOf(id, FALLBACK_ENTRY)).filter((note) => note.returned === false).length,
      {
        timeout: 20_000,
      },
    )
    .toBe(2);

  expect(hosts).toEqual(["api.openai.com", "api.anthropic.com"]);
  expect(await listed(id)).toMatchObject({ model: "claude-opus-5-5" });
}, 40_000);

it("keeps the session on its fallback until the wait has passed", async () => {
  await connectClaude();
  await call("/settings/model", "PUT", { fallbackModel: "claude-opus-5-5" });
  const hosts: string[] = [];

  mockFetch(async (url) => {
    hosts.push(new URL(String(url)).hostname);

    return hosts.at(-1) === "api.openai.com" ? usageLimit() : claudeReply("Finished on Claude");
  });

  const { id } = await (
    await call("/sessions", "POST", { model: "gpt-6-sol" })
  ).json<{ id: string }>();

  await send(id);
  await answered(id, "Finished on Claude");

  hosts.length = 0;
  await send(id, "still waiting");
  await answered(id, "Finished on Claude");

  expect(hosts).toEqual(["api.anthropic.com"]);
  expect(await listed(id)).toMatchObject({ model: "claude-opus-5-5" });
}, 40_000);

it("starts a session on its fallback when its own model can't run, and refuses the message while no fallback is set", async () => {
  await connectClaude();
  const hosts: string[] = [];

  mockFetch(async (url) => {
    hosts.push(new URL(String(url)).hostname);

    return claudeReply("Finished on Claude");
  });

  const { id } = await (
    await call("/sessions", "POST", { model: "gpt-6-sol", thinkingLevel: "high" })
  ).json<{ id: string }>();

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:openai");
  });

  const refused = await call(`/sessions/${id}/messages`, "POST", {
    content: "hi",
    requestId: crypto.randomUUID(),
  });

  expect(refused.status).not.toBe(202);
  expect(await refused.text()).toContain("gpt-6-sol can't run");
  expect(hosts).toEqual([]);

  await call("/settings/model", "PUT", {
    fallbackModel: "claude-opus-5-5",
    fallbackThinkingLevel: "low",
  });
  await send(id);
  await answered(id, "Finished on Claude");

  expect(hosts).toEqual(["api.anthropic.com"]);
  expect(await listed(id)).toMatchObject({ model: "claude-opus-5-5", thinkingLevel: "low" });
  const [note] = await entriesOf(id, FALLBACK_ENTRY);
  expect(note).toMatchObject({ from: "gpt-6-sol", to: "claude-opus-5-5", reason: "unavailable" });
}, 40_000);

it("doesn't start a session on its fallback while auto-fallback is off", async () => {
  await connectClaude();
  await call("/settings/model", "PUT", { fallbackModel: "claude-opus-5-5" });
  const hosts: string[] = [];

  mockFetch(async (url) => {
    hosts.push(new URL(String(url)).hostname);

    return claudeReply("Should not run");
  });

  const { id } = await (
    await call("/sessions", "POST", { model: "gpt-6-sol", autoFallback: false })
  ).json<{ id: string }>();

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:openai");
  });

  const refused = await call(`/sessions/${id}/messages`, "POST", {
    content: "hi",
    requestId: crypto.randomUUID(),
  });

  expect(refused.status).not.toBe(202);
  const text = await refused.text();
  expect(text).toContain("gpt-6-sol can't run");
  expect(text).toContain("Auto-fallback is off");
  expect(hosts).toEqual([]);
  expect(await entriesOf(id, FALLBACK_ENTRY)).toEqual([]);
  expect(await listed(id)).toMatchObject({ model: "gpt-6-sol" });
}, 30_000);

it("titles new sessions on the fallback's provider while the saved default can't run", async () => {
  await connectClaude();
  await call("/settings/model", "PUT", { model: "gpt-6-sol", fallbackModel: "claude-opus-5-5" });

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:openai");
  });

  mockFetch(async () => claudeReply("Finished on Claude"));

  const created = await call("/sessions", "POST", {});
  expect(created.status).toBe(201);
  const { id } = await created.json<{ id: string }>();

  await send(id, "Plan the billing migration\nWith a rollback plan");
  await answered(id, "Finished on Claude");

  await expect
    .poll(
      async () =>
        (await (await call("/sessions")).json<{ id: string; title?: string }[]>()).find(
          (session) => session.id === id,
        )?.title,
      { timeout: 10_000 },
    )
    .toBe(TEST_TITLE);
}, 30_000);

it("titles a session on a connected provider when the saved default and its fallback can't run", async () => {
  await connectClaude();

  const created = await call("/sessions", "POST", { model: "claude-opus-5-5" });
  expect(created.status).toBe(201);
  const { id } = await created.json<{ id: string }>();

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:openai");
  });
  expect(
    (
      await call("/settings/model", "PUT", {
        model: "gpt-6-sol",
        fallbackModel: "gpt-6-sol",
        autoFallback: true,
      })
    ).status,
  ).toBe(200);

  mockFetch(async () => claudeReply("Finished on Claude"));

  await send(id, "Plan the billing migration");
  await answered(id, "Finished on Claude");

  await expect
    .poll(
      async () =>
        (await (await call("/sessions")).json<{ id: string; title?: string }[]>()).find(
          (session) => session.id === id,
        )?.title,
      { timeout: 10_000 },
    )
    .toBe(TEST_TITLE);
}, 30_000);

it("refuses a fallback that is not a catalogued model's saved effort, and runs at the default below Medium", async () => {
  expect(fallbackEffort("gpt-6.2-sol", "off")).toBe("medium");
  expect(fallbackEffort("gpt-6.2-sol", "max")).toBe("max");
  expect(fallbackEffort("gpt-6-luna", null)).toBe("medium");
  expect(fallbackEffort("claude-opus-5-5", "xhigh")).toBe("xhigh");
  expect(fallbackEffort("claude-opus-5-5", undefined)).toBe("medium");
});

it("classifies each provider's failures: usage, transient and other", () => {
  const now = Date.UTC(2026, 11, 8, 10, 0, 0);

  const cases: [Parameters<typeof modelError>[0], string, ReturnType<typeof modelError>][] = [
                                                                    
    [
      "openai",
      '{"error":{"type":"usage_limit_reached","message":"The usage limit has been reached","resets_in_seconds":3600}}',
      { kind: "usage", resetsAt: now + 3_600_000 },
    ],
    [
      "openai",
      "subscription_sharing_usage_limit_exceeded: The usage limit has been reached",
      { kind: "usage", resetsAt: undefined },
    ],
    [
      "openai",
      "has reached their Subscription Sharing usage limit",
      { kind: "usage", resetsAt: undefined },
    ],
                                                                                                    
    [
      "openai",
      '{"error":{"type":"usage_limit_reached","message":"The usage limit has been reached. Please try again later.","resets_in_seconds":3600}}',
      { kind: "usage", resetsAt: now + 3_600_000 },
    ],
                                                                            
    [
      "openai",
      '{"error":{"code":"insufficient_quota","message":"You exceeded your current quota, please check your plan and billing details"}}',
      { kind: "usage", resetsAt: undefined },
    ],
                                                                                                  
    [
      "openai",
      'Quota exceeded for quota metric "Generate requests per minute" and limit "Requests per minute" of service "generativelanguage.googleapis.com"',
      { kind: "transient" },
    ],
    [
      "openai",
      '{"error":{"code":"rate_limit_exceeded","message":"Quota exceeded: 20 requests per minute"}}',
      { kind: "transient" },
    ],
                                                                                       
    [
      "openai",
      'Quota exceeded for quota metric "tokens per day" and limit "Tokens per day" of service "generativelanguage.googleapis.com"',
      { kind: "usage", resetsAt: undefined },
    ],
                                                                                        
    ["openai", "Rate limit reached for requests", { kind: "transient" }],
                                                                 
    ["openai", "429", { kind: "transient" }],
                                                             
    [
      "openai",
      '{"error":{"type":"server_error","message":"The inference service is overloaded. Please try again later."}}',
      { kind: "transient" },
    ],
    ["openai", '503 {"error":{"message":"Service unavailable"}}', { kind: "transient" }],
    ["openai", "fetch failed", { kind: "transient" }],
                                                                                                     
    [
      "openai",
      "OpenAI Responses stream ended before a terminal response event",
      { kind: "transient" },
    ],
    [
      "openai",
      '{"error":{"code":"invalid_api_key","message":"Incorrect API key provided"}}',
      { kind: "other" },
    ],
    [
      "openai",
      '{"error":{"type":"invalid_request_error","message":"Unsupported parameter: temperature"}}',
      { kind: "other" },
    ],
                                                                                  
    [
      "anthropic",
      "You've hit your session limit · resets 12:50pm (UTC)",
      { kind: "usage", resetsAt: Date.UTC(2026, 11, 8, 12, 50) },
    ],
    [
      "anthropic",
      "You're out of usage credits. Run /usage-credits to keep using Fable 5.1",
      { kind: "usage", resetsAt: undefined },
    ],
    [
      "anthropic",
      '{"type":"error","error":{"type":"rate_limit_error","message":"Number of requests exceeded"}}',
      { kind: "transient" },
    ],
    [
      "anthropic",
      '{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
      { kind: "transient" },
    ],
    [
      "anthropic",
      '{"type":"error","error":{"type":"api_error","message":"Internal server error"}}',
      { kind: "transient" },
    ],
    [
      "anthropic",
      '{"type":"error","error":{"type":"authentication_error","message":"invalid x-api-key"}}',
      { kind: "other" },
    ],
    [
      "anthropic",
      '{"type":"error","error":{"type":"invalid_request_error","message":"max_tokens: must be positive"}}',
      { kind: "other" },
    ],
                                                                                                                    
    [
      "opencode-go",
      "429 rate-limited: the 5-hour limit is used up",
      { kind: "usage", resetsAt: undefined },
    ],
                                                                                    
    [
      "opencode-go",
      'opencode-go API error (429): {"error":{"type":"GoUsageLimitError","message":"Weekly limit reached. Enable available balance usage to continue."}}',
      { kind: "usage", resetsAt: undefined },
    ],
    ["opencode-go", "429 Too many requests", { kind: "transient" }],
    ["opencode-go", '403 {"error":"EntitlementError: subscription required"}', { kind: "other" }],
    ["opencode-go", "401 Unauthorized", { kind: "other" }],
  ];

  for (const [provider, message, expected] of cases)
    expect([provider, message, modelError(provider, message, now)]).toEqual([
      provider,
      message,
      expected,
    ]);
});

it("reads a reset time only from a payload that gives one", () => {
  const now = Date.UTC(2026, 11, 8, 13, 0, 0);

  expect(resetAt("resets 12:50pm (UTC)", now)).toBe(Date.UTC(2026, 11, 9, 12, 50));
  expect(resetAt('"resets_at": 1796731200', now)).toBe(1796731200_000);
  expect(
    resetAt(
      '{"error":{"type":"usage_limit_reached","message":"The usage limit has been reached","resets_in_seconds":3600}}',
      now,
    ),
  ).toBe(now + 3_600_000);
                                                                          
  expect(resetAt('{"error":{"code":"insufficient_quota"}}', now)).toBeUndefined();
  expect(resetAt("limit reached", now)).toBeUndefined();
});
