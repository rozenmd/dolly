import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { headers, signIn } from "./session";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { PUBLIC_WRITE_RULE } from "../src/repository-privacy";

/**
 * Pi's Anthropic adapter keeps only a tool schema's root properties/required, because Anthropic
 * rejects a root anyOf. A tool whose parameters were a root union therefore reached Claude as
 * `{"properties": {}}`, so its first call always failed validation. Check the request Claude
 * actually receives.
 */

const token = `sk-ant-oat01-${"a".repeat(64)}`;

type AnthropicTool = {
  name: string;
  description?: string;
  defer_loading?: boolean;
  input_schema: { type: string; properties: object; required: string[] };
};

function endTurn() {
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_tools",
        type: "message",
        role: "assistant",
        model: "claude-haiku-5-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 0 },
      },
    },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done" } },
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

it("sends Claude every tool's arguments as root properties", async () => {
  const requests: { tools?: AnthropicTool[] }[] = [];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);

    if (request.url.includes("/v1/messages")) requests.push(await request.json());

    return endTurn();
  });

  const saved = await SELF.fetch("https://worker/api/auth/anthropic", {
    method: "PUT",
    headers,
    body: JSON.stringify({ token }),
  });

  expect(saved.status).toBe(200);

  const created = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ model: "claude-haiku-5-5" }),
  });

  const { id } = await created.json<{ id: string }>();

  const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content: "Log a papercut", requestId: crypto.randomUUID() }),
  });

  expect(sent.status).toBe(202);
  await expect.poll(() => requests.length).toBeGreaterThan(0);

  const tools = (requests[0]?.tools ?? []).filter((tool) => !tool.defer_loading);
  const byName = Object.fromEntries(tools.map((tool) => [tool.name.toLowerCase(), tool]));

  expect(Object.keys(byName)).toEqual(
    expect.arrayContaining(["papercuts", "dolly", "workspace", "github"]),
  );

  // Only genuinely argument-less tools may arrive empty; a new root-union tool would show up here.
  const empty = tools.filter((tool) => Object.keys(tool.input_schema.properties).length === 0);
  expect(empty.map((tool) => tool.name)).toEqual([
    "retitle_session",
    "list_children",
    "list_scheduled_prompts",
    "wait_status",
    "cancel_wait",
  ]);

  // Length limits the model can't see in a schema it reads loosely are stated in the descriptions.
  expect(byName.github?.description).toContain(
    "message, the commit message, is at most 200 characters",
  );
  expect(byName.workspace?.description).toContain(
    "commit requires message (at most 1,000 characters",
  );

  // Both tools that write to GitHub carry the rule for public repositories.
  for (const tool of [byName.github, byName.workspace]) {
    expect(tool?.description).toContain(PUBLIC_WRITE_RULE);
    expect(tool?.description).toContain("names_private_repository");
  }

  expect(byName.papercuts?.input_schema).toMatchObject({
    required: ["action"],
    properties: {
      action: { enum: ["log", "list", "read", "resolve", "resolve_stale"] },
      message: expect.anything(),
      repository: expect.anything(),
      status: expect.anything(),
      signature: expect.anything(),
      group: expect.anything(),
      limit: expect.anything(),
      cursor: expect.anything(),
      id: expect.anything(),
      ids: expect.anything(),
      before: expect.anything(),
      reason: expect.anything(),
      note: expect.anything(),
      olderThanDays: expect.anything(),
    },
  });

  // Effect's Schema.Number exports as anyOf [number, string enum "Infinity"/"-Infinity"/"NaN"].
  // With a string branch in the union, a Claude session's numeric argument (papercuts limit: 200)
  // reached the tool as the string "200" and failed validation. Number arguments must offer the
  // model numbers only, in every tool, deferred ones included.
  const nonFinite = (requests[0]?.tools ?? []).filter((tool) =>
    JSON.stringify(tool.input_schema).includes('"NaN"'),
  );

  expect(nonFinite.map((tool) => tool.name)).toEqual([]);

  for (const field of ["limit", "olderThanDays"])
    expect(byName.papercuts?.input_schema.properties).toHaveProperty(field, {
      anyOf: [{ type: "number" }, { type: "null" }],
    });

  expect(byName.dolly?.input_schema).toMatchObject({
    required: ["action"],
    properties: {
      action: { enum: ["usage", "list_sessions", "read_session"] },
      refresh: expect.anything(),
      query: expect.anything(),
      session: expect.anything(),
      limit: expect.anything(),
    },
  });
});

/** A Responses request: tools sit in `tools` or in an `additional_tools` input item. */
const OpenAIRequest = Schema.Struct({
  tools: Schema.optional(Schema.Array(Schema.Unknown)),
  input: Schema.optional(Schema.Array(Schema.Unknown)),
});

const ToolsItem = Schema.Struct({ tools: Schema.Array(Schema.Unknown) });

const FunctionTool = Schema.Struct({
  type: Schema.Literal("function"),
  name: Schema.String,
  parameters: Schema.Unknown,
});

/** What OpenAI accepts as a function's parameters: an object schema that names its properties. */
const ObjectSchema = Schema.Struct({
  type: Schema.Literal("object"),
  properties: Schema.Record(Schema.String, Schema.Unknown),
});

/** Every function tool a request offers the model. */
function functionTools(request: typeof OpenAIRequest.Type) {
  const items = (request.input ?? []).flatMap((item) =>
    Option.match(Schema.decodeUnknownOption(ToolsItem)(item), {
      onNone: () => [],
      onSome: ({ tools }) => tools,
    }),
  );

  return [...(request.tools ?? []), ...items].flatMap((tool) =>
    Option.toArray(Schema.decodeUnknownOption(FunctionTool)(tool)),
  );
}

/**
 * OpenAI rejects the whole request when any tool's parameters are not an object schema, so one
 * argument-less tool whose empty `Schema.Struct({})` exported as `{"not": {"type": "null"}}`
 * (retitle_session) made every ChatGPT session fail before answering. Check every tool in the
 * request a ChatGPT session actually sends.
 */
it("sends OpenAI an object schema with properties for every tool", async () => {
  const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });

  const requests: (typeof OpenAIRequest.Type)[] = [];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const request = new Request(input, init);

    if (request.url.includes("/responses"))
      requests.push(Schema.decodeUnknownSync(OpenAIRequest)(await request.json()));

    return Response.json({}, { status: 500 });
  });

  const created = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
  const { id } = await created.json<{ id: string }>();

  const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content: "Rename this session", requestId: crypto.randomUUID() }),
  });

  expect(sent.status).toBe(202);

  // The turn's own request carries the tools; a title request has none.
  const turn = () => requests.map(functionTools).find((tools) => tools.length > 0);

  await expect.poll(turn).toBeDefined();

  const tools = turn() ?? [];
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));

  expect(Object.keys(byName)).toEqual(
    expect.arrayContaining(["retitle_session", "github", "workspace", "dolly", "mcp"]),
  );

  const invalid = tools.filter((tool) => !Schema.is(ObjectSchema)(tool.parameters));

  expect(invalid.map((tool) => [tool.name, tool.parameters])).toEqual([]);

  expect(byName.retitle_session?.parameters).toEqual({
    type: "object",
    properties: {},
    additionalProperties: false,
  });
});
