import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { headers, signIn } from "./session";

const token = `sk-ant-oat01-${"u".repeat(64)}`;
const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-usage" }, exp: 9_999_999_999 }))}.signature`;

function claudeReply(extra: Record<string, string>) {
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_usage",
        type: "message",
        role: "assistant",
        model: "claude-haiku-5-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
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
    { headers: { "content-type": "text/event-stream", ...extra } },
  );
}

/** Request bodies these tests send to the Worker API. */
type RequestBody = { token?: string; model?: string; content?: string; requestId?: string };

const call = (path: string, method = "GET", body?: RequestBody) =>
  SELF.fetch(`https://worker/api${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

type Report = {
  providerId: string;
  connected: boolean;
  usage: {
    windows: { label: string; usedPercent: number; resetsAt: number | null }[];
    source: string;
  } | null;
  error?: string;
};

const usage = async (refresh = false) => {
  const response = await call(refresh ? "/usage?refresh=1" : "/usage");
  expect(response.status).toBe(200);
  const { providers } = await response.json<{ providers: Report[] }>();

  return Object.fromEntries(providers.map((report) => [report.providerId, report]));
};

beforeEach(async () => {
  await reset();
  await signIn();
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:anthropic");
    await state.storage.delete("credential:openai");
  });
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("requires sign-in and reports nothing for providers that are not connected", async () => {
  expect((await SELF.fetch("https://worker/api/usage")).status).toBe(401);
  const fetch = vi.spyOn(globalThis, "fetch");
  const reports = await usage(true);
  expect(reports["anthropic"]).toEqual({ providerId: "anthropic", connected: false, usage: null });
  expect(reports["openai"]).toMatchObject({ connected: false, usage: null });
  expect(fetch).not.toHaveBeenCalled();
});

it("records Claude limits from inference headers and keeps them when the usage endpoint refuses a setup token", async () => {
  await call("/auth/anthropic", "PUT", { token });
  const reset5h = Math.floor(Date.now() / 1000) + 4 * 3600;
  const reset7d = Math.floor(Date.now() / 1000) + 2 * 86400;

  vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
    if (String(url).includes("/api/oauth/usage"))
      return Response.json({ error: { message: `scope missing for ${token}` } }, { status: 403 });

    return claudeReply({
      "anthropic-ratelimit-unified-5h-utilization": "0.01",
      "anthropic-ratelimit-unified-5h-reset": String(reset5h),
      "anthropic-ratelimit-unified-7d-utilization": "0.12",
      "anthropic-ratelimit-unified-7d-reset": String(reset7d),
    });
  });

  const session = await (
    await call("/sessions", "POST", { model: "claude-haiku-5-5" })
  ).json<{ id: string }>();

  await call(`/sessions/${session.id}/messages`, "POST", {
    content: "hi",
    requestId: crypto.randomUUID(),
  });

  await expect
    .poll(async () => (await usage())["anthropic"]?.usage?.windows.length, { timeout: 4000 })
    .toBe(2);

  const refreshed = (await usage(true))["anthropic"];
  expect(refreshed?.usage).toMatchObject({
    source: "headers",
    windows: [
      { label: "5h", usedPercent: 1, resetsAt: reset5h * 1000 },
      { label: "7d", usedPercent: 12, resetsAt: reset7d * 1000 },
    ],
  });
  expect(refreshed?.error).toBe("Anthropic usage returned HTTP 403");
  expect(JSON.stringify(refreshed)).not.toContain(token);

  await call("/auth/anthropic", "DELETE");
  expect((await usage())["anthropic"]).toMatchObject({ connected: false, usage: null });
});

it("reads live Claude usage including model-scoped weekly limits", async () => {
  await call("/auth/anthropic", "PUT", { token });

  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    expect(String(url)).toBe("https://api.anthropic.com/api/oauth/usage");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${token}`);
    expect(new Headers(init?.headers).get("anthropic-beta")).toBe("oauth-2025-04-20");

    return Response.json({
      seven_day_fable: { utilization: 0, resets_at: "2030-01-03T00:00:00Z" },
      seven_day: { utilization: 12, resets_at: "2030-01-03T00:00:00Z" },
      five_hour: { utilization: 1, resets_at: "2030-01-01T04:00:00Z" },
      seven_day_opus: null,
      extra_usage: { is_enabled: false },
    });
  });

  expect((await usage(true))["anthropic"]?.usage).toMatchObject({
    source: "live",
    windows: [
      { label: "5h", usedPercent: 1, resetsAt: Date.parse("2030-01-01T04:00:00Z") },
      { label: "7d", usedPercent: 12 },
      { label: "Fable", usedPercent: 0 },
    ],
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  // Without refresh the stored snapshot is served with no upstream request.
  expect((await usage())["anthropic"]?.usage?.source).toBe("live");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("reports ChatGPT as connected without contacting OpenAI, since connected apps get no usage data", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
      clientId: "app_dolly_registered",
    });
  });

  const fetch = vi.spyOn(globalThis, "fetch");
  expect((await usage(true))["openai"]).toEqual({
    providerId: "openai",
    connected: true,
    usage: null,
  });
  expect(fetch).not.toHaveBeenCalled();

  await call("/auth/chatgpt", "DELETE");
  expect((await usage())["openai"]).toMatchObject({ connected: false, usage: null });
});

/** A Codex SSE stream answering `text` with the plan's limit headers on the response. */
function codexReply(text: string, headers: Record<string, string>) {
  const message = {
    type: "message",
    id: "msg_usage",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    { type: "response.created", response: { id: "resp_usage", status: "in_progress", output: [] } },
    {
      type: "response.output_text.delta",
      output_index: 0,
      content_index: 0,
      item_id: "msg_usage",
      delta: text,
    },
    {
      type: "response.completed",
      response: {
        id: "resp_usage",
        status: "completed",
        output: [message],
        usage: {
          input_tokens: 1,
          output_tokens: 1,
          total_tokens: 2,
          input_tokens_details: { cached_tokens: 0 },
        },
      },
    },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream", ...headers } },
  );
}

it("reports the Codex sign-in's limits from its response headers, then live from its usage endpoint", async () => {
  const codexAccess = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-codex" }, exp: 9_999_999_999 }))}.signature`;

  // The Codex credential and the owner's choice, as a completed sign-in would leave them.
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai-codex", {
      type: "oauth",
      access: codexAccess,
      refresh: "codex-refresh",
      expires: Date.now() + 3_600_000,
      signIn: "codex",
      accountId: "acct-codex",
    });
    await state.storage.put("chatgpt:sign-in", "codex");
  });
  // A fresh instance reads the saved sign-in (an owner signs in through the API, which does this).
  await abortAllDurableObjects();

  const reset5h = Math.floor(Date.now() / 1000) + 2 * 3600;

  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).endsWith("/wham/usage")) {
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${codexAccess}`);
      expect(new Headers(init?.headers).get("chatgpt-account-id")).toBe("acct-codex");

      return Response.json({
        rate_limit: {
          primary_window: {
            used_percent: 55,
            limit_window_seconds: 18_000,
            reset_at: reset5h,
          },
          secondary_window: {
            used_percent: 10,
            limit_window_seconds: 604_800,
            reset_after_seconds: 86_400,
          },
        },
      });
    }

    expect(String(url)).toBe("https://chatgpt.com/backend-api/codex/responses");

    return codexReply("hello", {
      "x-codex-primary-used-percent": "40",
      "x-codex-primary-window-minutes": "300",
      "x-codex-primary-reset-at": String(reset5h - 1800),
    });
  });

  const session = await (
    await call("/sessions", "POST", { model: "gpt-6-luna" })
  ).json<{ id: string }>();

  await call(`/sessions/${session.id}/messages`, "POST", {
    content: "hi",
    requestId: crypto.randomUUID(),
  });

  await expect
    .poll(async () => (await usage())["openai-codex"]?.usage?.windows.length, { timeout: 4000 })
    .toBe(1);

  const seen = (await usage())["openai-codex"];
  expect(seen).toMatchObject({
    connected: true,
    usage: {
      source: "headers",
      windows: [{ label: "5h", usedPercent: 40, resetsAt: (reset5h - 1800) * 1000 }],
    },
  });
  // The connected app keeps its own row, and has nothing to report.
  expect((await usage())["openai"]).toMatchObject({ connected: false, usage: null });

  const live = (await usage(true))["openai-codex"];
  expect(fetch).toHaveBeenCalled();
  expect(live?.usage).toMatchObject({
    source: "live",
    windows: [
      { label: "5h", usedPercent: 55, resetsAt: reset5h * 1000 },
      { label: "7d", usedPercent: 10 },
    ],
  });
  expect(JSON.stringify(live)).not.toContain(codexAccess);

  await call("/auth/codex", "DELETE");
  // Signed out, the row is gone: an account that never connected it sees the report it saw before.
  expect(await usage()).not.toHaveProperty("openai-codex");
});
