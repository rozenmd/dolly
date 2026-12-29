import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { headers, signIn } from "./session";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { PUBLIC_WRITE_RULE } from "../src/repository-privacy";
import { Coordination } from "../src/coordination";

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

  const empty = tools.filter((tool) => Object.keys(tool.input_schema.properties).length === 0);
  expect(empty.map((tool) => tool.name)).toEqual([
    "list_children",
    "list_scheduled_prompts",
    "wait_status",
    "cancel_wait",
  ]);

  expect(byName.github?.description).toContain(
    "message, the commit message, is at most 200 characters",
  );
  expect(byName.workspace?.description).toContain(
    "commit requires message (at most 1,000 characters",
  );

  expect(byName.workspace?.description).toContain("git fetch origin refs/pull/<N>/head");
  expect(byName.workspace?.description).toContain("git worktree add --detach <path> <sha>");
  expect(byName.workspace?.description).toContain("never symlink or copy node_modules");

  for (const tool of [byName.github, byName.workspace]) {
    expect(tool?.description).toContain(PUBLIC_WRITE_RULE);
    expect(tool?.description).toContain("names_private_repository");
  }

  expect(byName.github?.description).toContain("not ready for a person to review or merge");
  expect(byName.github?.description).toContain("checks have passed on the latest head");
  expect(byName.github?.description).toContain(
    "no review thread from a trusted author is unresolved",
  );
  expect(byName.github?.description).toContain("convert_pull_request_to_draft");
  expect(byName.github?.description).toContain("close_pull_request");
  expect(byName.github?.description).toContain("list_workflow_runs");

  expect(byName.preview?.description).toContain(
    "Script-set Secure cookies are dropped on the preview's HTTP origin; set them with Set-Cookie or use a plain dev cookie.",
  );
  expect(byName.shell?.description).toContain(
    "connect to ws://browser.workspace/devtools/browser?port=PORT and browse http://sandbox.workspace (no port in the URL)",
  );

  const waitDescription = requests[0]?.tools?.find((tool) => tool.name === "wait_for")?.description;
  expect(waitDescription).toMatch(/(?:full|40)[^.!?]{0,35}sha/i);
  expect(waitDescription).toContain(
    "Branch or tag names only find runs created from 15 minutes before registration onward.",
  );
  expect(waitDescription).toContain(
    "If workflow + ref finds a completed run, its result is checked at once instead of after the first poll interval.",
  );
  expect(waitDescription).not.toContain("wakes at once");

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

  expect(byName.connections?.input_schema).toMatchObject({
    required: ["action"],
    properties: {
      action: { enum: expect.arrayContaining(["list", "add", "propose"]) },
      name: expect.anything(),
      url: expect.anything(),
    },
  });
  expect(byName.connections?.input_schema.properties).toHaveProperty(
    "action.enum",
    expect.not.arrayContaining(["apply"]),
  );
  expect(byName.connections?.input_schema.properties).toHaveProperty(
    "action.enum",
    expect.not.arrayContaining(["dismiss"]),
  );
  expect(byName.connections?.description).toMatch(/\bpropose\b/i);
  expect(byName.connections?.description).toMatch(/\bApply\b/);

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
      action: { enum: ["usage", "list_sessions", "read_session", "search_sessions", "scope"] },
      scope: {
        anyOf: expect.arrayContaining([
          expect.objectContaining({
            properties: {
              operation: { enum: ["read"], type: "string" },
              kind: {
                anyOf: [{ enum: ["scope", "instructions"], type: "string" }, { type: "null" }],
              },
            },
            required: ["operation"],
          }),
          expect.objectContaining({
            properties: {
              operation: { enum: ["update"], type: "string" },
              kind: {
                anyOf: [{ enum: ["scope", "instructions"], type: "string" }, { type: "null" }],
              },
              mode: { enum: ["replace", "append"], type: "string" },
              text: { type: "string" },
            },
            required: ["operation", "mode", "text"],
          }),
        ]),
      },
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

const ObjectSchema = Schema.Struct({
  type: Schema.Literal("object"),
  properties: Schema.Record(Schema.String, Schema.Unknown),
});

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

  await abortAllDurableObjects();

  expect((await send("Second")).status).toBe(202);
  await expect.poll(() => turns().length).toBe(2);

  const tools = turns()[1] ?? [];
  const retitles = tools.filter((tool) => tool.name === "retitle_session");

  expect(retitles.length).toBeGreaterThan(0);

  const invalid = tools.filter((tool) => !Schema.is(ObjectSchema)(tool.parameters));

  expect(invalid.map((tool) => [tool.name, tool.parameters])).toEqual([]);
});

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

  await abortAllDurableObjects();

  expect((await send("Second")).status).toBe(202);
  await expect.poll(() => turns().length).toBe(2);

  const next = turns()[1];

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
            properties: {
              prompt: { type: "string" },
              speed: { type: "string" },
            },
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

  expect(Object.keys(redefined[0]?.input_schema.properties ?? {}).sort()).toEqual([
    "branch",
    "isolatedWorktree",
    "issue",
    "mode",
    "model",
    "prompt",
    "repo",
  ]);
  expect(redefined[0]?.input_schema.required).not.toContain("model");

  const description = redefined[0]?.description ?? "";
  expect(description).toMatch(/optional.*model|model.*optional/i);
  expect(description).toMatch(/owner.*(?:ask|request|name|specif)/i);
  expect(description).toMatch(/exact.*(?:model|id)/i);
  expect(description).toMatch(/unknown|invalid|unavailable/i);
  expect(description).toMatch(/(?:accepted|available|valid|supported).*id|list.*(?:model|id)/i);

  for (const choice of [/effort/i, /speed/i, /auto[- ]?fallback/i])
    expect(description).toMatch(choice);

  expect(redefined[0]?.description).toBe(current?.description);
  expect(redefined[0]?.input_schema.properties).toEqual(parameters?.properties);
  expect(redefined[0]?.input_schema.required).toEqual(parameters?.required);
});
