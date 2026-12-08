import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { headers, signIn } from "./session";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { PUBLIC_WRITE_RULE } from "../src/repository-privacy";
import { Coordination } from "../src/coordination";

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

  // Opening and finishing a pull request: it opens as a draft, and only what the tool enforces is
  // stated (the reviewer's findings are guidance the gate can't check, so they stay out).
  expect(byName.github?.description).toContain("not ready for a person to review or merge");
  expect(byName.github?.description).toContain("checks have passed on the latest head");
  expect(byName.github?.description).toContain(
    "no review thread from a trusted author is unresolved",
  );
  expect(byName.github?.description).toContain("convert_pull_request_to_draft");
  // The workspace tool opens the draft and points at the github operation for the rest.
  expect(byName.workspace?.description).toContain("opens the pull request as a draft");
  expect(byName.workspace?.description).toContain(
    "see github mark_pull_request_ready for when it is ready",
  );

  for (const tool of [byName.github, byName.workspace]) {
    expect(tool?.description).not.toContain("findings are applied");
  }

  expect(byName.papercuts?.input_schema).toMatchObject({
    required: ["action"],
    properties: {
      action: { enum: ["log", "list", "read", "resolve", "resolve_stale", "tool_failures"] },
      message: expect.anything(),
      area: expect.anything(),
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
      action: { enum: ["usage", "list_sessions", "read_session", "search_sessions"] },
      refresh: expect.anything(),
      query: expect.anything(),
      session: expect.anything(),
      limit: expect.anything(),
      roles: expect.anything(),
      around: expect.anything(),
      offset: expect.anything(),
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

type Json = typeof Schema.Json.Type;

const JsonObject = Schema.Record(Schema.String, Schema.Json);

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

  expect(byName.retitle_session?.parameters).toMatchObject({
    type: "object",
    properties: { title: { anyOf: expect.arrayContaining([{ type: "string" }]) } },
  });
});

/** A Codex Responses stream answering `text`. */
function codexAnswer(text: string) {
  const item = {
    type: "message",
    id: "msg_answer",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_answer", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_answer",
        status: "completed",
        output: [item],
        usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
      },
    },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

/**
 * Pi replays every tool declaration saved in the transcript on each request, so a session that
 * declared retitle_session before the fix kept sending `{"not": {"type": "null"}}` to OpenAI next
 * to the corrected declaration, and kept failing. Rewrite the saved declaration to that old shape
 * and check the next request sends only valid schemas.
 */
it("repairs a tool schema an existing session declared before the fix", async () => {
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

    if (!request.url.includes("/responses")) return Response.json({}, { status: 404 });

    requests.push(Schema.decodeUnknownSync(OpenAIRequest)(await request.json()));

    return codexAnswer("Done");
  });

  const created = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
  const { id } = await created.json<{ id: string }>();

  const send = (content: string) =>
    SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
    });

  const turns = () =>
    requests.flatMap((request) => {
      const tools = functionTools(request);

      return tools.length > 0 ? [tools] : [];
    });

  expect((await send("First")).status).toBe(202);
  await expect.poll(() => turns().length).toBe(1);

  // The declaration as a session saved it before the fix.
  const legacy = (value: Json): Json => {
    if (Array.isArray(value)) return value.map(legacy);

    if (!Schema.is(JsonObject)(value)) return value;

    const entries = Object.entries(value);

    if (value.name === "retitle_session" && "parameters" in value)
      return Object.fromEntries([...entries, ["parameters", { not: { type: "null" } }]]);

    return Object.fromEntries(entries.map(([key, item]) => [key, legacy(item)]));
  };

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const rows = state.storage.sql
      .exec<{ id: number; record: string }>(
        "SELECT id, record FROM entries WHERE record LIKE '%retitle_session%'",
      )
      .toArray();

    expect(rows.length).toBeGreaterThan(0);

    for (const row of rows)
      state.storage.sql.exec(
        "UPDATE entries SET record = ? WHERE id = ?",
        JSON.stringify(legacy(Schema.decodeUnknownSync(Schema.Json)(JSON.parse(row.record)))),
        row.id,
      );
  });

  // Drop the Durable Object's cached transcript so the next turn reads the rewritten entry.
  await abortAllDurableObjects();

  expect((await send("Second")).status).toBe(202);
  await expect.poll(() => turns().length).toBe(2);

  const tools = turns()[1] ?? [];
  const retitles = tools.filter((tool) => tool.name === "retitle_session");

  // The old declaration is still replayed (the transcript is unchanged), but repaired.
  expect(retitles.length).toBeGreaterThan(0);

  const invalid = tools.filter((tool) => !Schema.is(ObjectSchema)(tool.parameters));

  expect(invalid.map((tool) => [tool.name, tool.parameters])).toEqual([]);
});

/** A system message as Pi sends Anthropic a tool change: blocks that add or redefine tools. */
const ToolChangeMessage = Schema.Struct({
  role: Schema.Literal("system"),
  content: Schema.Array(
    Schema.Struct({
      type: Schema.String,
      tool: Schema.optional(
        Schema.Struct({
          definition: Schema.Struct({
            name: Schema.String,
            description: Schema.String,
            input_schema: Schema.Struct({
              properties: Schema.Record(Schema.String, Schema.Unknown),
              required: Schema.optional(Schema.Array(Schema.String)),
            }),
          }),
        }),
      ),
    }),
  ),
});

/**
 * A session keeps the tool declarations its transcript saved, and a deploy that changes a tool
 * (retitle_session gaining `title`) must reach that session's next turn. Rewrite the saved
 * declaration to the version before the deploy and check what Claude is offered next.
 */
it("offers an existing Claude session the deployed tool definitions on its next turn", async () => {
  const requests: { tools?: AnthropicTool[]; messages: unknown[] }[] = [];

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

  const send = (content: string) =>
    SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
    });

  const turns = () => requests.filter((request) => (request.tools?.length ?? 0) > 0);

  expect((await send("First")).status).toBe(202);
  await expect.poll(() => turns().length).toBe(1);

  const old = "Regenerate this session's title (old build).";

  // The declaration as the build before the deploy saved it: no arguments, the old description.
  const previous = (value: Json): Json => {
    if (Array.isArray(value)) return value.map(previous);

    if (!Schema.is(JsonObject)(value)) return value;

    const entries = Object.entries(value);

    if (value.name === "retitle_session" && "parameters" in value)
      return Object.fromEntries([
        ...entries,
        ["description", old],
        ["parameters", { type: "object", properties: {}, additionalProperties: false }],
      ]);

    return Object.fromEntries(entries.map(([key, item]) => [key, previous(item)]));
  };

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const rows = state.storage.sql
      .exec<{ id: number; record: string }>(
        "SELECT id, record FROM entries WHERE record LIKE '%retitle_session%'",
      )
      .toArray();

    expect(rows.length).toBeGreaterThan(0);

    for (const row of rows)
      state.storage.sql.exec(
        "UPDATE entries SET record = ? WHERE id = ?",
        JSON.stringify(previous(Schema.decodeUnknownSync(Schema.Json)(JSON.parse(row.record)))),
        row.id,
      );
  });

  // A deploy restarts the Durable Object.
  await abortAllDurableObjects();

  expect((await send("Second")).status).toBe(202);
  await expect.poll(() => turns().length).toBe(2);

  const next = turns()[1];

  // The request-level tool list stays as the session first declared it, so its cached prefix
  // survives; the deployed definition follows as an inline redefinition, which supersedes it.
  expect(next?.tools?.filter((tool) => tool.name === "retitle_session")).toMatchObject([
    { description: old },
  ]);

  const redefined = (next?.messages ?? []).flatMap((message) =>
    Option.match(Schema.decodeUnknownOption(ToolChangeMessage)(message), {
      onNone: () => [],
      onSome: ({ content }) =>
        content.flatMap((block) =>
          block.tool?.definition.name === "retitle_session" ? [block.tool.definition] : [],
        ),
    }),
  );

  expect(redefined).toHaveLength(1);
  expect(redefined[0]?.description).toContain("pass it as title");
  expect(Object.keys(redefined[0]?.input_schema.properties ?? {})).toEqual(["title"]);
});

/**
 * spawn_task no longer takes a model: the owner sets a worker's model, and a call that names one is
 * refused. A session keeps the declaration its transcript saved, so a deploy reaches an existing
 * Claude session's next turn as an inline redefinition. Rewrite the saved declaration to the
 * version before the deploy, then check that what Claude is offered is the current declaration: the
 * test fails if the redefinition stops being sent at all, not only if it is stale.
 */
it("re-sends spawn_task's current declaration to an existing Claude session after a deploy", async () => {
  const requests: { tools?: AnthropicTool[]; messages: unknown[] }[] = [];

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

  const send = (content: string) =>
    SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
    });

  const turns = () => requests.filter((request) => (request.tools?.length ?? 0) > 0);

  expect((await send("First")).status).toBe(202);
  await expect.poll(() => turns().length).toBe(1);

  // The declaration as the build before this change saved it: spawn_task took a model.
  const before = (value: Json): Json => {
    if (Array.isArray(value)) return value.map(before);

    if (!Schema.is(JsonObject)(value)) return value;

    const entries = Object.entries(value);

    if (value.name === "spawn_task" && "parameters" in value)
      return Object.fromEntries([
        ...entries,
        [
          "parameters",
          {
            type: "object",
            properties: { prompt: { type: "string" }, model: { type: "string" } },
            required: ["prompt"],
            additionalProperties: false,
          },
        ],
      ]);

    return Object.fromEntries(entries.map(([key, item]) => [key, before(item)]));
  };

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const rows = state.storage.sql
      .exec<{ id: number; record: string }>(
        "SELECT id, record FROM entries WHERE record LIKE '%spawn_task%'",
      )
      .toArray();

    expect(rows.length).toBeGreaterThan(0);

    for (const row of rows)
      state.storage.sql.exec(
        "UPDATE entries SET record = ? WHERE id = ?",
        JSON.stringify(before(Schema.decodeUnknownSync(Schema.Json)(JSON.parse(row.record)))),
        row.id,
      );
  });

  // A deploy restarts the Durable Object.
  await abortAllDurableObjects();

  expect((await send("Second")).status).toBe(202);
  await expect.poll(() => turns().length).toBe(2);

  const next = turns()[1];

  const redefined = (next?.messages ?? []).flatMap((message) =>
    Option.match(Schema.decodeUnknownOption(ToolChangeMessage)(message), {
      onNone: () => [],
      onSome: ({ content }) =>
        content.flatMap((block) =>
          block.tool?.definition.name === "spawn_task" ? [block.tool.definition] : [],
        ),
    }),
  );

  expect(redefined).toHaveLength(1);

  // The declaration this build registers, so the redefinition must carry exactly this: its fields,
  // its required ones and its description. It fails if no redefinition is sent, and if the one
  // sent is a stale declaration.
  const current = new Coordination(() => {
    throw new Error("spawn_task's declaration needs no harness");
  })
    .tools()
    .find((tool) => tool.name === "spawn_task");

  expect(current).toBeDefined();

  // SAFETY: the tool registers pi-schema's obj(), a JSON Schema object; its annotation is `object`.
  const parameters = current?.parameters as
    | { properties: unknown; required?: readonly string[] }
    | undefined;

  expect(Object.keys(redefined[0]?.input_schema.properties ?? {})).not.toContain("model");
  expect(redefined[0]?.description).toBe(current?.description);
  expect(redefined[0]?.input_schema.properties).toEqual(parameters?.properties);
  expect(redefined[0]?.input_schema.required).toEqual(parameters?.required);
});
