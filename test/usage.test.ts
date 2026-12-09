import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { Live, Snapshot } from "../src/transcript";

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

/** A connected-app Responses SSE stream answering `text`. */
function chatgptReply(text: string) {
  const message = {
    type: "message",
    id: "msg_chatgpt",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_chatgpt", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item: message },
    {
      type: "response.completed",
      response: {
        id: "resp_chatgpt",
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
    { headers: { "content-type": "text/event-stream" } },
  );
}

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot));

it("uses the connected-app credential for ChatGPT when a leftover Codex credential and choice are stored", async () => {
  const codexAccess = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-codex" }, exp: 9_999_999_999 }))}.signature`;

  // What a reverted Codex sign-in leaves behind: its own OAuth token and the saved choice, next to
  // the connected app's credential. Nothing reads either key now, so both stay in storage.
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "app-refresh",
      expires: Date.now() + 3_600_000,
      clientId: "app_dolly_registered",
    });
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
  // A fresh instance reads storage as it would after a restart.
  await abortAllDurableObjects();

  const model = mockFetch(async () => chatgptReply("Hello from the connected app"));

  const session = await (
    await call("/sessions", "POST", { model: "gpt-6-luna" })
  ).json<{
    id: string;
  }>();

  await call(`/sessions/${session.id}/messages`, "POST", {
    content: "hi",
    requestId: crypto.randomUUID(),
  });

  await expect.poll(() => model.mock.calls.length, { timeout: 4000 }).toBe(1);

  const [input, init] = model.mock.calls[0] ?? [];
  expect(input instanceof Request ? input.url : String(input)).toBe(
    "https://api.openai.com/v1/responses",
  );
  expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${access}`);
  expect(JSON.stringify(model.mock.calls)).not.toContain(codexAccess);

  // The answer lands: the connected-app request runs to a normal end, not an error.
  await expect
    .poll(
      async () => {
        const snapshot = decode(await (await call(`/sessions/${session.id}`)).text());

        const live = Option.getOrUndefined(
          Schema.decodeUnknownOption(Live)(snapshot.docs["pi.live"]),
        );

        return (
          live !== undefined &&
          live.run === undefined &&
          snapshot.entries.some((entry) =>
            entry.model?.some(
              (message) =>
                message.role === "assistant" &&
                JSON.stringify(message.content).includes("Hello from the connected app"),
            ),
          )
        );
      },
      { timeout: 10_000 },
    )
    .toBe(true);

  const snapshot = decode(await (await call(`/sessions/${session.id}`)).text());
  const live = Option.getOrUndefined(Schema.decodeUnknownOption(Live)(snapshot.docs["pi.live"]));
  expect(live?.runFailure).toBeUndefined();
  expect(snapshot.entries.flatMap((entry) => entry.model ?? [])).not.toContainEqual(
    expect.objectContaining({ stopReason: "error" }),
  );

  // One ChatGPT row, reported from the connected app's credential; no Codex row and no error.
  const reports = await usage();
  expect(reports["openai"]).toEqual({ providerId: "openai", connected: true, usage: null });
  expect(reports).not.toHaveProperty("openai-codex");
  expect(Object.values(reports).filter((report) => report.error !== undefined)).toEqual([]);

  // Only the Codex credential left: ChatGPT is simply not connected, and the leftover keys stay in
  // storage unread rather than being cleaned up.
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:openai");
  });
  await abortAllDurableObjects();

  expect(await (await call("/auth/chatgpt")).json()).toEqual({ state: "not_connected" });

  const notConnected = { providerId: "openai", connected: false, usage: null };
  expect((await usage())["openai"]).toEqual(notConnected);
  expect((await usage(true))["openai"]).toEqual(notConnected);
  expect(JSON.stringify(await usage())).not.toContain("openai-codex");

  const leftover = await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => ({
    codex: (await state.storage.get("credential:openai-codex")) !== undefined,
    choice: (await state.storage.get("chatgpt:sign-in")) !== undefined,
  }));

  expect(leftover).toEqual({ codex: true, choice: true });
});
