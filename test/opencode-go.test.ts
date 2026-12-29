import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import * as Schema from "effect/Schema";
import { headers, signIn } from "./session";
import { isTitleRequest, mockFetch } from "./titles";
import { Live, Snapshot } from "../src/transcript";
import { modelEfforts } from "../src/model-capabilities";
import { titleModel } from "../src/model-defaults";
import { GO_CATALOG } from "../src/opencode-go-catalog";

const key = `oc_sk_${"k".repeat(40)}`;
const USAGE_URL = "https://opencode.ai/inference/go/v1/usage";
const MODELS_URL = "https://opencode.ai/inference/go/v1/models";
const COMPLETIONS_URL = "https://opencode.ai/inference/go/openai/v1/chat/completions";
const MESSAGES_URL = "https://opencode.ai/inference/go/anthropic/v1/messages";

type Body = Record<string, string | boolean | null>;

const call = (path: string, method = "GET", body?: Body) =>
  SELF.fetch(`https://worker/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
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

const goReport = async (refresh = false) =>
  (
    await (await call(refresh ? "/usage?refresh=1" : "/usage")).json<{ providers: Report[] }>()
  ).providers.find((report) => report.providerId === "opencode-go");

const read = async (id: string) =>
  Schema.decodeUnknownSync(Snapshot)(await (await call(`/sessions/${id}`)).json());

const usage = (rolling = 30) =>
  Response.json({
    usage: {
      rolling: { status: "ok", percent: rolling, resetsAt: "2026-12-03T15:00:00.000Z" },
      weekly: { status: "rate-limited", percent: 100, resetsAt: "2026-12-07T00:00:00.000Z" },
      monthly: { status: "ok", percent: 50, resetsAt: "2027-01-01T00:00:00.000Z" },
    },
  });

const LISTED = ["kimi-k3.1-pro", "glm-5.3", "qwen3.8-max", "minimax-m3", "qwen3.8-flash"];

const modelList = (ids: readonly string[]) =>
  Response.json({
    object: "list",
    data: ids.map((id) => ({ id, object: "model", created: 1, owned_by: "opencode" })),
  });

const GoStatus = Schema.Struct({
  connected: Schema.Boolean,
  models: Schema.optional(Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.String }))),
  source: Schema.optional(Schema.String),
  fetchedAt: Schema.optional(Schema.NullOr(Schema.Number)),
  error: Schema.optional(Schema.NullOr(Schema.String)),
  hidden: Schema.optional(Schema.Array(Schema.String)),
});

const goStatus = async (path = "/auth/opencode-go", method = "GET") =>
  Schema.decodeUnknownSync(GoStatus)(await (await call(path, method)).json());

const ids = (status: typeof GoStatus.Type) => status.models?.map((model) => model.id);

function completion(reply: { text: string } | { tool: string; args: object }) {
  const base = {
    id: "chatcmpl-go",
    object: "chat.completion.chunk",
    created: 1,
    model: "kimi-k3.1-pro",
  };

  const delta =
    "text" in reply
      ? { role: "assistant", content: reply.text }
      : {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: "call_go",
              type: "function",
              function: { name: reply.tool, arguments: JSON.stringify(reply.args) },
            },
          ],
        };

  const chunks = [
    { ...base, choices: [{ index: 0, delta, finish_reason: null }] },
    {
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: "text" in reply ? "stop" : "tool_calls" }],
      usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
    },
  ];

  return new Response(
    `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } },
  );
}

function messages(text: string) {
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_go",
        type: "message",
        role: "assistant",
        model: "qwen3.8-flash",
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
      usage: { output_tokens: 4 },
    },
    { type: "message_stop" },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

const SentBody = Schema.Struct({
  model: Schema.optional(Schema.String),
  tools: Schema.optional(Schema.Json),
});

const CompletionsTools = Schema.Array(
  Schema.Struct({
    type: Schema.Literal("function"),
    function: Schema.Struct({ name: Schema.String, parameters: Schema.JsonObject }),
  }),
);

type Sent = { url: string; headers: Headers; body: typeof SentBody.Type };

const sent = (input: RequestInfo | URL, init?: RequestInit): Sent => ({
  url: input instanceof Request ? input.url : String(input),
  headers: new Headers(init?.headers),
  body: Schema.decodeUnknownSync(Schema.fromJsonString(SentBody))(
    Schema.is(Schema.String)(init?.body) ? init.body : "{}",
  ),
});

const saveKey = (listed: readonly string[] | null = [...LISTED, "not-in-pi-yet"]) =>
  runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:opencode-go", { type: "api_key", key });

    if (listed)
      await state.storage.put("opencode-go:models", { ids: listed, fetchedAt: Date.now() });
  });

beforeEach(async () => {
  await reset();
  await signIn();
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    for (const name of ["openai", "anthropic", "opencode-go"]) {
      await state.storage.delete(`credential:${name}`);
      await state.storage.delete(`usage:${name}`);
    }

    await state.storage.delete("settings:default-model");
    await state.storage.delete("opencode-go:models");
  });
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("checks an OpenCode Go key with the usage endpoint before saving it, and forgets it on disconnect", async () => {
  expect((await SELF.fetch("https://worker/api/auth/opencode-go")).status).toBe(401);
  expect(await (await call("/auth/opencode-go")).json()).toEqual({ connected: false });

  const fetch = vi.spyOn(globalThis, "fetch");

  expect((await call("/auth/opencode-go", "PUT", { key: "not a key" })).status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();

  fetch.mockImplementationOnce(async () =>
    Response.json(
      { type: "error", error: { type: "AuthError", message: `Bad key ${key}` } },
      {
        status: 401,
      },
    ),
  );
  const rejected = await call("/auth/opencode-go", "PUT", { key });
  expect(rejected.status).toBe(400);
  const rejectedText = await rejected.text();
  expect(rejectedText).toContain("OpenCode rejected this key");
  expect(rejectedText).not.toContain(key);

  fetch.mockImplementationOnce(async () =>
    Response.json(
      {
        type: "error",
        error: { type: "EntitlementError", message: "OpenCode Go subscription required." },
      },
      { status: 403 },
    ),
  );
  const uncovered = await call("/auth/opencode-go", "PUT", { key });
  expect(uncovered.status).toBe(400);
  expect(await uncovered.text()).toContain("OpenCode Go subscription required.");
  expect(await (await call("/auth/opencode-go")).json()).toEqual({ connected: false });

  fetch.mockImplementationOnce(async () => usage());
  fetch.mockImplementationOnce(async () => modelList(LISTED));
  const saved = await call("/auth/opencode-go", "PUT", { key: ` ${key}\n` });
  expect(await saved.json()).toEqual({ connected: true });

  const check = sent(fetch.mock.calls[2]![0], fetch.mock.calls[2]![1]);
  expect(check.url).toBe(USAGE_URL);
  expect(check.headers.get("authorization")).toBe(`Bearer ${key}`);
  expect(check.headers.get("user-agent")).toMatch(/^dolly\//);
  const list = sent(fetch.mock.calls[3]![0], fetch.mock.calls[3]![1]);
  expect(list.url).toBe(MODELS_URL);
  expect(list.headers.get("authorization")).toBe(`Bearer ${key}`);
  expect(list.headers.get("user-agent")).toMatch(/^dolly\//);
  expect(fetch).toHaveBeenCalledTimes(4);

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    expect(await state.storage.get("credential:opencode-go")).toEqual({ type: "api_key", key });
  });
  expect(await goStatus()).toMatchObject({
    connected: true,
    source: "live",
    error: null,
    models: LISTED.map((id) => ({ id: `opencode-go/${id}` })),
  });

  expect(await goReport()).toMatchObject({
    connected: true,
    usage: {
      source: "live",
      windows: [
        { label: "5h", usedPercent: 30, resetsAt: Date.parse("2026-12-03T15:00:00.000Z") },
        { label: "7d", usedPercent: 100, resetsAt: Date.parse("2026-12-07T00:00:00.000Z") },
        { label: "Monthly", usedPercent: 50, resetsAt: Date.parse("2027-01-01T00:00:00.000Z") },
      ],
    },
  });

  fetch.mockImplementationOnce(async () => usage(64));
  expect((await goReport(true))?.usage?.windows[0]).toMatchObject({ label: "5h", usedPercent: 64 });
  expect(String(fetch.mock.calls[4]![0])).toBe(USAGE_URL);

  fetch.mockImplementationOnce(async () => new Response(`down ${key}`, { status: 502 }));
  const failed = await goReport(true);
  expect(failed?.error).toContain("HTTP 502");
  expect(JSON.stringify(failed)).not.toContain(key);
  expect(failed?.usage?.windows[0]).toMatchObject({ usedPercent: 64 });

  expect(await (await call("/auth/opencode-go", "DELETE")).json()).toEqual({ connected: false });
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    expect(await state.storage.get("credential:opencode-go")).toBeUndefined();
    expect(await state.storage.get("usage:opencode-go")).toBeUndefined();
    expect(await state.storage.get("opencode-go:models")).toBeUndefined();
  });
  expect(await goReport()).toEqual({ providerId: "opencode-go", connected: false, usage: null });
});

it("runs a turn on a Go model with Dolly's identity and session header, executes its tool call and redacts the key", async () => {
  await saveKey();
  const requests: Sent[] = [];

  mockFetch(async (input, init) => {
    const request = sent(input, init);
    requests.push(request);

    return requests.length === 1
      ? completion({ tool: "workspace", args: { action: "repositories" } })
      : completion({ text: `No repositories enrolled. Key was ${key}` });
  });

  const created = await call("/sessions", "POST", {});
  expect(created.status).toBe(201);
  const session = await created.json<{ id: string; model: string; thinkingLevel: string }>();
  expect(session.model).toBe("opencode-go/kimi-k3.1-pro");

  expect(session.thinkingLevel).toBe("high");

  await call(`/sessions/${session.id}/messages`, "POST", {
    content: "List workspace repositories",
    requestId: crypto.randomUUID(),
  });

  await expect
    .poll(async () => JSON.stringify(await read(session.id)), { timeout: 6000 })
    .toContain("No repositories enrolled.");

  expect(requests).toHaveLength(2);

  for (const request of requests) {
    expect(request.url).toBe(COMPLETIONS_URL);
    expect(request.headers.get("authorization")).toBe(`Bearer ${key}`);
    expect(request.headers.get("user-agent")).toMatch(/^dolly\//);
    expect(request.headers.get("x-opencode-client")).toBe("dolly");

    expect(request.body.model).toBe("kimi-k3.1-pro");
  }

  const tools = Schema.decodeUnknownSync(CompletionsTools)(requests[0]!.body.tools);
  const github = tools.find((tool) => tool.function.name === "github");

  expect(github).toBeDefined();
  expect(JSON.stringify(github?.function.parameters)).not.toContain("\\p{");

  const session0 = requests[0]!.headers.get("x-opencode-session");
  expect(session0).toBeTruthy();
  expect(requests[1]!.headers.get("x-opencode-session")).toBe(session0);

  const snapshot = await read(session.id);
  const text = JSON.stringify(snapshot);
  expect(text).toContain("toolResult");
  expect(text).not.toContain(key);
  expect(Schema.decodeUnknownSync(Live)(snapshot.docs["pi.live"]).runFailure).toBeUndefined();

  expect(
    (await (await call("/sessions")).json<{ id: string; model: string }[]>()).find(
      (listed) => listed.id === session.id,
    )?.model,
  ).toBe("opencode-go/kimi-k3.1-pro");
});

it("names a session on OpenCode Go's cheapest model when Go is the only subscription", async () => {
  await saveKey();
  const titles: Sent[] = [];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (await isTitleRequest(input, init)) {
      titles.push(sent(input, init));

      return messages("Plan the Go migration");
    }

    return completion({ text: "On it." });
  });

  const { id } = await (await call("/sessions", "POST", {})).json<{ id: string }>();

  await call(`/sessions/${id}/messages`, "POST", {
    content: "Work out how to move to Go",
    requestId: crypto.randomUUID(),
  });

  await expect
    .poll(
      async () =>
        (await (await call("/sessions")).json<{ id: string; title?: string }[]>()).find(
          (session) => session.id === id,
        )?.title,
      { timeout: 6000 },
    )
    .toBe("Plan the Go migration");

  expect(titles).toHaveLength(1);
  const [title] = titles;
  expect(title?.url.startsWith(MESSAGES_URL)).toBe(true);
  expect(title?.body.model).toBe("qwen3.8-flash");
  expect(title?.headers.get("x-api-key")).toBe(key);
  expect(title?.headers.get("user-agent")).toMatch(/^dolly\//);
  expect(title?.headers.get("x-opencode-session")).toBeTruthy();
});

it("routes prefixed ids to OpenCode Go and keeps existing ids on their own subscriptions", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: "test-claude-key" });
  });

  const refused = await call("/sessions", "POST", { model: "opencode-go/glm-5.3" });
  expect(refused.status).toBe(409);
  expect(await refused.json()).toEqual({ error: "Connect OpenCode Go first" });
  expect((await call("/sessions", "POST", { model: "claude-haiku-5-5" })).status).toBe(201);

  await saveKey();

  expect(await (await call("/sessions", "POST", {})).json()).toMatchObject({
    model: "claude-sonnet-5-5",
  });
  expect(
    await (await call("/sessions", "POST", { model: "opencode-go/glm-5.3" })).json(),
  ).toMatchObject({ model: "opencode-go/glm-5.3" });

  const luna = await call("/sessions", "POST", { model: "gpt-6-luna" });
  expect(luna.status).toBe(409);
  expect(await luna.json()).toEqual({ error: "Connect ChatGPT first" });

  const unlisted = await call("/sessions", "POST", { model: "opencode-go/gpt-6-luna" });
  expect(unlisted.status).toBe(409);
  expect(await unlisted.text()).toContain("isn't in your OpenCode Go models");

  expect((await call("/sessions", "POST", { model: "opencode-go/not-in-pi-yet" })).status).toBe(
    400,
  );
  expect((await call("/sessions", "POST", { model: "opencode-go/gemini-4-argon" })).status).toBe(
    400,
  );

  expect(
    await (await call("/settings/model", "PUT", { model: "opencode-go/qwen3.8-max" })).json(),
  ).toMatchObject({ model: "opencode-go/qwen3.8-max", effective: "opencode-go/qwen3.8-max" });
  await call("/auth/opencode-go", "DELETE");

  expect(await (await call("/settings/model")).json()).toMatchObject({
    model: "opencode-go/qwen3.8-max",
    effective: "opencode-go/qwen3.8-max",
    usable: false,
  });
});

it("moves a Claude session that ran out of usage onto the OpenCode Go model the owner chose", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: "test-claude-key" });
  });
  await saveKey();
  await call("/settings/model", "PUT", { fallbackModel: "opencode-go/qwen3.8-max" });

  const urls: string[] = [];

  mockFetch(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    urls.push(url);

    return url.startsWith("https://api.anthropic.com")
      ? Response.json(
          {
            type: "error",
            error: { type: "rate_limit_error", message: "You've hit your session limit" },
          },
          { status: 429 },
        )
      : messages("Finished on Go");
  });

  const { id } = await (
    await call("/sessions", "POST", { model: "claude-sonnet-5-5" })
  ).json<{ id: string }>();

  await call(`/sessions/${id}/messages`, "POST", {
    content: "hi",
    requestId: crypto.randomUUID(),
  });

  await expect
    .poll(async () => JSON.stringify(await read(id)), { timeout: 20_000 })
    .toContain("Finished on Go");

  const note = (await read(id)).entries.find((entry) => entry.kind === "dolly.fallback");

  expect(note?.data).toMatchObject({ from: "claude-sonnet-5-5", to: "opencode-go/qwen3.8-max" });
  expect(urls.at(-1)?.startsWith(MESSAGES_URL)).toBe(true);
}, 40_000);

it("drops a usage refresh that finishes after the key was replaced", async () => {
  await saveKey();
  const fetch = vi.spyOn(globalThis, "fetch");
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));

  fetch.mockImplementationOnce(async () => {
    await held;

    return usage(96);
  });
  fetch.mockImplementationOnce(async () => usage(3));
  fetch.mockImplementationOnce(async () => modelList(LISTED));

  const refresh = goReport(true);
  await expect.poll(() => fetch.mock.calls.length).toBe(1);
  const other = `oc_sk_${"b".repeat(40)}`;
  expect(await (await call("/auth/opencode-go", "PUT", { key: other })).json()).toEqual({
    connected: true,
  });
  release();

  expect((await refresh)?.usage?.windows[0]).toMatchObject({ label: "5h", usedPercent: 3 });
  expect((await goReport())?.usage?.windows[0]).toMatchObject({ label: "5h", usedPercent: 3 });
});

it("offers each Go model the efforts Pi's catalog gives it", () => {
  for (const [id, model] of GO_CATALOG)
    expect(modelEfforts(`opencode-go/${id}`)).toEqual(getSupportedThinkingLevels(model));

  expect(GO_CATALOG.has("gemini-4-argon")).toBe(false);
});

it("titles on the account's cheapest Go model, unless another subscription's is cheaper", () => {
  const prices = new Map([
    ["claude-haiku-5-5", 0.6],
    ["gpt-6-luna", 0.6],
    ["opencode-go/deepseek-v4.1-flash", 0.75],
    ["opencode-go/qwen3.8-flash", 0.62],
    ["opencode-go/kimi-k3.1-pro", 12],
  ]);

  const cost = (id: string) => prices.get(id);
  const only = { openai: false, anthropic: false, "opencode-go": true };
  const withClaude = { ...only, anthropic: true };

  expect(
    titleModel(
      "opencode-go",
      only,
      ["opencode-go/kimi-k3.1-pro", "opencode-go/qwen3.8-flash"],
      cost,
    ),
  ).toBe("opencode-go/qwen3.8-flash");

  expect(titleModel("opencode-go", only, ["opencode-go/deepseek-v4.1-flash"], cost)).toBe(
    "opencode-go/deepseek-v4.1-flash",
  );

  expect(titleModel("opencode-go", withClaude, ["opencode-go/deepseek-v4.1-flash"], cost)).toBe(
    "claude-haiku-5-5",
  );
  expect(titleModel("anthropic", withClaude, [], cost)).toBe("claude-haiku-5-5");
});

it("offers DeepSeek alone until the account's list has been read, and says why", async () => {
  const fetch = vi.spyOn(globalThis, "fetch");
  fetch.mockImplementationOnce(async () => usage());
  fetch.mockImplementationOnce(async () => new Response(`upstream down ${key}`, { status: 502 }));

  const saved = await (
    await call("/auth/opencode-go", "PUT", { key })
  ).json<{
    connected: boolean;
    modelsError?: string;
  }>();

  expect(saved.connected).toBe(true);
  expect(saved.modelsError).toContain("HTTP 502");
  expect(saved.modelsError).not.toContain(key);

  const status = await goStatus();
  expect(status).toMatchObject({ connected: true, source: "fallback", fetchedAt: null });
  expect(ids(status)).toEqual(["opencode-go/deepseek-v4.1-flash"]);
  expect(status.error).toContain("HTTP 502");

  expect(await (await call("/sessions", "POST", {})).json()).toMatchObject({
    model: "opencode-go/deepseek-v4.1-flash",
  });
  expect((await call("/sessions", "POST", { model: "opencode-go/glm-5.3" })).status).toBe(409);

  fetch.mockImplementationOnce(async () =>
    modelList(["glm-5.3", "gemini-4-argon", "not-in-pi-yet", "glm-5.3"]),
  );
  const refreshed = await goStatus("/auth/opencode-go/models", "POST");
  expect(refreshed).toMatchObject({ source: "live", error: null });
  expect(ids(refreshed)).toEqual(["opencode-go/glm-5.3"]);
  expect(refreshed.hidden).toEqual(["gemini-4-argon", "not-in-pi-yet"]);
});

it("keeps the last list that worked when a refresh fails", async () => {
  await saveKey(["glm-5.3", "qwen3.8-flash"]);
  const fetch = vi.spyOn(globalThis, "fetch");
  fetch.mockImplementationOnce(async () => Response.json({ error: "nope" }, { status: 500 }));

  const failed = await goStatus("/auth/opencode-go/models", "POST");
  expect(failed).toMatchObject({ source: "live" });
  expect(ids(failed)).toEqual(["opencode-go/glm-5.3", "opencode-go/qwen3.8-flash"]);
  expect(failed.error).toContain("HTTP 500");

  fetch.mockImplementationOnce(async () => Response.json({ models: ["glm-5.3"] }));
  const unreadable = await goStatus("/auth/opencode-go/models", "POST");
  expect(ids(unreadable)).toEqual(["opencode-go/glm-5.3", "opencode-go/qwen3.8-flash"]);
  expect(unreadable.error).toContain("can't read");
});

it("reads a day-old list again in the background without holding up the request", async () => {
  await saveKey(["glm-5.3"]);
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("opencode-go:models", {
      ids: ["glm-5.3"],
      fetchedAt: Date.now() - 2 * 24 * 60 * 60 * 1000,
    });
  });

  const fetch = vi.spyOn(globalThis, "fetch");
  fetch.mockImplementationOnce(async () => modelList(["glm-5.3", "minimax-m3"]));

  expect(ids(await goStatus())).toEqual(["opencode-go/glm-5.3"]);
  await expect
    .poll(async () => ids(await goStatus()))
    .toEqual(["opencode-go/glm-5.3", "opencode-go/minimax-m3"]);
  expect(String(fetch.mock.calls[0]![0])).toBe(MODELS_URL);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("falls back from a saved Go model the account's list no longer allows", async () => {
  await saveKey(["glm-5.3", "qwen3.8-max", "qwen3.8-flash"]);

  expect(
    await (await call("/settings/model", "PUT", { model: "opencode-go/glm-5.3" })).json(),
  ).toMatchObject({ effective: "opencode-go/glm-5.3" });
  const { id } = await (await call("/sessions", "POST", {})).json<{ id: string }>();

  const fetch = vi.spyOn(globalThis, "fetch");
  fetch.mockImplementationOnce(async () => modelList(["qwen3.8-max", "qwen3.8-flash"]));
  await goStatus("/auth/opencode-go/models", "POST");

  expect(await (await call("/settings/model")).json()).toMatchObject({
    model: "opencode-go/glm-5.3",
    effective: "opencode-go/glm-5.3",
    usable: false,
  });

  const newSession = await call("/sessions", "POST", {});
  expect(newSession.status).toBe(409);
  expect(await newSession.text()).toContain("opencode-go/glm-5.3 can't run");

  const sent = await call(`/sessions/${id}/messages`, "POST", {
    content: "hi",
    requestId: crypto.randomUUID(),
  });

  expect(sent.status).toBe(409);
  expect(await sent.text()).toContain("isn't in your OpenCode Go models");
  expect(fetch).toHaveBeenCalledTimes(1);

  expect(
    (await call(`/sessions/${id}/settings`, "PUT", { model: "opencode-go/qwen3.8-flash" })).status,
  ).toBe(200);
});

it("accepts a Go worker model only while the account's list allows it", async () => {
  await saveKey(["glm-5.3", "qwen3.8-max"]);
  mockFetch(async () => completion({ text: "Done." }));

  const { id } = await (
    await call("/sessions", "POST", { model: "opencode-go/qwen3.8-max" })
  ).json<{ id: string }>();

  const configure = (workerModel: string | null) =>
    call(`/sessions/${id}/settings`, "PUT", { workerModel });

  const unlisted = await configure("opencode-go/gpt-6-luna");
  expect(unlisted.status).toBe(409);
  expect(await unlisted.text()).toContain("isn't in your OpenCode Go models");
  expect((await configure("opencode-go/glm-5.3")).status).toBe(200);

  const spawn = async () => {
    const response = await call(`/sessions/${id}/children`, "POST", {
      content: "Worker job",
      requestId: crypto.randomUUID(),
    });

    expect(response.status).toBe(202);

    return (await response.json<{ model: string }>()).model;
  };

  expect(await spawn()).toBe("opencode-go/glm-5.3");

  await saveKey(["qwen3.8-max"]);

  const refused = await call(`/sessions/${id}/children`, "POST", {
    content: "Worker job",
    requestId: crypto.randomUUID(),
  });

  expect(refused.status).not.toBe(202);
  expect(await refused.text()).toContain("opencode-go/glm-5.3 can't run");

  expect(
    (
      await call(`/sessions/${id}/settings`, "PUT", {
        workerFallbackModel: "opencode-go/qwen3.8-max",
      })
    ).status,
  ).toBe(200);
  expect(await spawn()).toBe("opencode-go/qwen3.8-max");

  expect(
    (await call("/sessions", "POST", { orchestrator: true, workerModel: "opencode-go/glm-5.3" }))
      .status,
  ).toBe(409);
}, 20_000);

it.each([false, true])(
  "limits per-task model selection to the account's Go list (listed=%s)",
  async (listed) => {
    await saveKey(["kimi-k3.1-pro", "qwen3.8-max", ...(listed ? ["glm-5.3"] : [])]);
    const parentBodies: string[] = [];
    let childBody = "";

    mockFetch(async (_, init) => {
      const body = Schema.is(Schema.String)(init?.body) ? init.body : "";

      if (!body.includes("Delegate to GLM")) {
        if (body.includes("Worker job")) childBody = body;

        return completion({ text: "Worker complete." });
      }

      parentBodies.push(body);

      return parentBodies.length === 1
        ? completion({
            tool: "spawn_task",
            args: { prompt: "Worker job", model: "opencode-go/glm-5.3" },
          })
        : completion({ text: "Parent complete." });
    });

    const { id } = await (
      await call("/sessions", "POST", { model: "opencode-go/kimi-k3.1-pro" })
    ).json<{ id: string }>();

    expect(
      (
        await call(`/sessions/${id}/messages`, "POST", {
          content: "Delegate to GLM",
          requestId: crypto.randomUUID(),
        })
      ).status,
    ).toBe(202);

    await expect
      .poll(async () => JSON.stringify(await read(id)), { timeout: 6000 })
      .toContain("Parent complete.");

    const children = await (await call(`/sessions/${id}/children`)).json<{ total: number }>();

    if (listed) {
      expect(parentBodies[1]).toContain("Spawned task");
      expect(children.total).toBe(1);
      await expect.poll(() => childBody).toMatch(/"model"\s*:\s*"glm-5\.3"/);
    } else {
      expect(parentBodies[1]).toContain("spawn_task refused");
      expect(parentBodies[1]).not.toContain("Spawned task");
      expect(parentBodies[1]).toContain("opencode-go/kimi-k3.1-pro");
      expect(parentBodies[1]).toContain("opencode-go/qwen3.8-max");
      expect(parentBodies[1]).not.toContain("opencode-go/qwen3.8-flash");
      expect(children.total).toBe(0);
    }
  },
);

it("refuses a send_to_session follow-up to a child on a Go model the list no longer allows", async () => {
  await saveKey(["kimi-k3.1-pro", "glm-5.3"]);
  const bodies: string[] = [];
  let child = "";

  mockFetch(async (_, init) => {
    const body = Schema.is(Schema.String)(init?.body) ? init.body : "";
    bodies.push(body);

    if (body.includes("Follow up with the worker"))
      return body.includes("tool_call_id") || body.includes('"role":"tool"')
        ? completion({ text: "Follow-up done." })
        : completion({ tool: "send_to_session", args: { id: child, message: "More work" } });

    return completion({ text: "Done." });
  });

  const { id } = await (
    await call("/sessions", "POST", { model: "opencode-go/kimi-k3.1-pro" })
  ).json<{ id: string }>();

  const spawned = await call(`/sessions/${id}/children`, "POST", {
    content: "Worker job",
    requestId: crypto.randomUUID(),
    model: "opencode-go/glm-5.3",
  });

  expect(spawned.status).toBe(202);
  child = (await spawned.json<{ id: string }>()).id;

  await saveKey(["kimi-k3.1-pro"]);
  const before = bodies.length;

  await call(`/sessions/${id}/messages`, "POST", {
    content: "Follow up with the worker",
    requestId: crypto.randomUUID(),
  });

  await expect
    .poll(async () => JSON.stringify(await read(id)), { timeout: 8000 })
    .toContain("Follow-up done.");

  const sent = bodies.slice(before).join("\n");
  expect(sent).toContain("isn't in your OpenCode Go models");

  expect(
    bodies.some((body) => body.includes('"model":"glm-5.3"') && body.includes("More work")),
  ).toBe(false);
}, 20_000);

it("checks a follow-up to a child against the model it's on now, not the one it was spawned on", async () => {
  await saveKey(["kimi-k3.1-pro", "glm-5.3"]);
  mockFetch(async () => completion({ text: "Done." }));

  const { id } = await (
    await call("/sessions", "POST", { model: "opencode-go/kimi-k3.1-pro" })
  ).json<{ id: string }>();

  const spawned = await call(`/sessions/${id}/children`, "POST", {
    content: "Worker job",
    requestId: crypto.randomUUID(),
    model: "opencode-go/glm-5.3",
  });

  expect(spawned.status).toBe(202);
  const child = (await spawned.json<{ id: string }>()).id;

  expect(
    (await call(`/sessions/${child}/settings`, "PUT", { model: "opencode-go/kimi-k3.1-pro" }))
      .status,
  ).toBe(200);
  await saveKey(["kimi-k3.1-pro"]);

  const followUp = () =>
    call(`/sessions/${id}/children/${child}/messages`, "POST", {
      content: "More work",
      requestId: crypto.randomUUID(),
    });

  expect((await followUp()).status).toBe(202);

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("opencode-go:models", {
      ids: ["kimi-k3.1-pro", "glm-5.3"],
      fetchedAt: Date.now(),
    });
  });
  await expect
    .poll(async () => JSON.stringify(await read(child)), { timeout: 6000 })
    .toContain("More work");
  expect(
    (await call(`/sessions/${child}/settings`, "PUT", { model: "opencode-go/glm-5.3" })).status,
  ).toBe(200);
  await saveKey(["kimi-k3.1-pro"]);

  const due = Date.now() + 15_000;
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.setAlarm(due);
  });

  const refused = await followUp();
  expect(refused.status).toBe(409);
  expect(await refused.text()).toContain("isn't in your OpenCode Go models");
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    expect(await state.storage.getAlarm()).toBe(due);
  });
}, 20_000);
