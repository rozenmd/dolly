import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { OPENCODE_GO_MODELS } from "@earendil-works/pi-ai/providers/opencode-go.models";
import * as Schema from "effect/Schema";
import { headers, signIn } from "./session";
import { isTitleRequest, mockFetch } from "./titles";
import { Live, Snapshot } from "../src/transcript";
import { modelEfforts } from "../src/model-capabilities";
import { opencodeGoCatalogIds } from "../src/models";

const key = `oc_sk_${"k".repeat(40)}`;
const USAGE_URL = "https://opencode.ai/inference/go/v1/usage";
const COMPLETIONS_URL = "https://opencode.ai/inference/go/openai/v1/chat/completions";
const MESSAGES_URL = "https://opencode.ai/inference/go/anthropic/v1/messages";

/** Request bodies these tests send to the Worker API. */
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

/** GET /inference/go/v1/usage, as documented at opencode.ai/docs/console/go#usage. */
const usage = (rolling = 30) =>
  Response.json({
    usage: {
      rolling: { status: "ok", percent: rolling, resetsAt: "2026-12-03T15:00:00.000Z" },
      weekly: { status: "rate-limited", percent: 100, resetsAt: "2026-12-07T00:00:00.000Z" },
      monthly: { status: "ok", percent: 50, resetsAt: "2027-01-01T00:00:00.000Z" },
    },
  });

/** A Chat Completions stream: text, or one tool call. */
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

/** An Anthropic Messages stream answering `text`. */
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

/** The part of a model request body these tests check. */
const SentBody = Schema.Struct({ model: Schema.optional(Schema.String) });

/** One outgoing request, as the Worker sent it. */
type Sent = { url: string; headers: Headers; body: typeof SentBody.Type };

const sent = (input: RequestInfo | URL, init?: RequestInit): Sent => ({
  url: input instanceof Request ? input.url : String(input),
  headers: new Headers(init?.headers),
  body: Schema.decodeUnknownSync(Schema.fromJsonString(SentBody))(
    Schema.is(Schema.String)(init?.body) ? init.body : "{}",
  ),
});

const saveKey = () =>
  runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:opencode-go", { type: "api_key", key });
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

  // Not a key: refused before any request.
  expect((await call("/auth/opencode-go", "PUT", { key: "not a key" })).status).toBe(400);
  expect(fetch).not.toHaveBeenCalled();

  // Go rejects the key: nothing is saved and the key never comes back.
  // Responses are made inside the Agent: one made here couldn't be read there.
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

  // A key without a Go subscription.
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
  const saved = await call("/auth/opencode-go", "PUT", { key: ` ${key}\n` });
  expect(await saved.json()).toEqual({ connected: true });

  const check = sent(fetch.mock.calls[2]![0], fetch.mock.calls[2]![1]);
  expect(check.url).toBe(USAGE_URL);
  expect(check.headers.get("authorization")).toBe(`Bearer ${key}`);
  expect(check.headers.get("user-agent")).toMatch(/^dolly\//);
  expect(fetch).toHaveBeenCalledTimes(3);

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    expect(await state.storage.get("credential:opencode-go")).toEqual({ type: "api_key", key });
  });
  expect(await (await call("/auth/opencode-go")).json()).toEqual({ connected: true });

  // The check's meters are the first report: rolling, weekly and monthly as 5h, 7d and Monthly.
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

  // A refresh reads the usage endpoint again.
  fetch.mockImplementationOnce(async () => usage(64));
  expect((await goReport(true))?.usage?.windows[0]).toMatchObject({ label: "5h", usedPercent: 64 });
  expect(String(fetch.mock.calls[3]![0])).toBe(USAGE_URL);

  // A failed refresh keeps the last numbers and redacts the key from the error.
  fetch.mockImplementationOnce(async () => new Response(`down ${key}`, { status: 502 }));
  const failed = await goReport(true);
  expect(failed?.error).toContain("HTTP 502");
  expect(JSON.stringify(failed)).not.toContain(key);
  expect(failed?.usage?.windows[0]).toMatchObject({ usedPercent: 64 });

  expect(await (await call("/auth/opencode-go", "DELETE")).json()).toEqual({ connected: false });
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    expect(await state.storage.get("credential:opencode-go")).toBeUndefined();
    expect(await state.storage.get("usage:opencode-go")).toBeUndefined();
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

  // OpenCode Go alone: new sessions start on its default model.
  const created = await call("/sessions", "POST", {});
  expect(created.status).toBe(201);
  const session = await created.json<{ id: string; model: string; thinkingLevel: string }>();
  expect(session.model).toBe("opencode-go/kimi-k3.1-pro");
  // Kimi K3.1 Pro has no Medium: the default effort becomes High.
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
    // Go knows the model by its catalog id, without Dolly's prefix.
    expect(request.body.model).toBe("kimi-k3.1-pro");
  }

  // One stable session id for the whole conversation.
  const session0 = requests[0]!.headers.get("x-opencode-session");
  expect(session0).toBeTruthy();
  expect(requests[1]!.headers.get("x-opencode-session")).toBe(session0);

  const snapshot = await read(session.id);
  const text = JSON.stringify(snapshot);
  expect(text).toContain("toolResult");
  expect(text).not.toContain(key);
  expect(Schema.decodeUnknownSync(Live)(snapshot.docs["pi.live"]).runFailure).toBeUndefined();
  // The session keeps Dolly's id for the model.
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

  // Claude stays the built-in default ahead of Go.
  expect(await (await call("/sessions", "POST", {})).json()).toMatchObject({
    model: "claude-sonnet-5-5",
  });
  expect(
    await (await call("/sessions", "POST", { model: "opencode-go/glm-5.3" })).json(),
  ).toMatchObject({ model: "opencode-go/glm-5.3" });

  // Go also serves a model called gpt-6-luna; the bare id is still ChatGPT's.
  const luna = await call("/sessions", "POST", { model: "gpt-6-luna" });
  expect(luna.status).toBe(409);
  expect(await luna.json()).toEqual({ error: "Connect ChatGPT first" });
  // Only the curated Go models are offered.
  expect((await call("/sessions", "POST", { model: "opencode-go/gpt-6-luna" })).status).toBe(400);

  // A Go default applies while Go is connected, and gives way once it isn't.
  expect(
    await (await call("/settings/model", "PUT", { model: "opencode-go/qwen3.8-max" })).json(),
  ).toMatchObject({ model: "opencode-go/qwen3.8-max", effective: "opencode-go/qwen3.8-max" });
  await call("/auth/opencode-go", "DELETE");
  expect(await (await call("/settings/model")).json()).toMatchObject({
    model: "opencode-go/qwen3.8-max",
    effective: "claude-sonnet-5-5",
  });
});

it("moves a Claude session that ran out of usage onto OpenCode Go when only Go is left", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: "test-claude-key" });
  });
  await saveKey();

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
  // Sonnet's tier moves up to Go's strongest Anthropic Messages model, where attached PDFs and
  // images still reach it; Claude was the only other subscription.
  expect(note?.data).toMatchObject({ from: "claude-sonnet-5-5", to: "opencode-go/qwen3.8-max" });
  expect(urls.at(-1)?.startsWith(MESSAGES_URL)).toBe(true);
}, 40_000);

it("drops a usage refresh that finishes after the key was replaced", async () => {
  await saveKey();
  const fetch = vi.spyOn(globalThis, "fetch");
  let release = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));

  // Key A's refresh is held until key B has been saved with its own first report.
  fetch.mockImplementationOnce(async () => {
    await held;

    return usage(96);
  });
  fetch.mockImplementationOnce(async () => usage(3));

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
  for (const id of opencodeGoCatalogIds)
    expect(modelEfforts(`opencode-go/${id}`)).toEqual(
      getSupportedThinkingLevels(OPENCODE_GO_MODELS[id]),
    );
});
