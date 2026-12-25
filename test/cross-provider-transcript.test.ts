import type { Message } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { chatgptProvider } from "../src/chatgpt-login";
import { opencodeGoProvider } from "../src/opencode-go";

const usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const ids = [
  "call_alpha|fc_foreign_item",
  "toolu_foreign",
  "foreign.id/with+punctuation",
  `${"x".repeat(70)}a`,
  `${"x".repeat(70)}b`,
];

const realisticIds = ["call_abc123|fc_def456", "toolu_01AbC234Def567GhJ890", "call_chat123456"];

function transcript(toolIds = ids): Message[] {
  const messages: Message[] = [{ role: "user", content: "Please use the tool.", timestamp: 1 }];

  const sources = [
    { api: "openai-responses", provider: "openai" },
    { api: "anthropic-messages", provider: "anthropic" },
    { api: "openai-completions", provider: "opencode-go" },
  ] as const;

  for (const [index, id] of toolIds.entries()) {
    messages.push({
      role: "assistant",
      ...sources[index % sources.length]!,
      model: "foreign-model",
      responseId: `foreign_response_${index}`,
      content: [
        {
          type: "thinking",
          thinking: "foreign secret thought",
          thinkingSignature: "foreign_signature",
        },
        { type: "text", text: `Doing work ${index}`, textSignature: `foreign_item_${index}` },
        { type: "toolCall", id, name: "lookup", arguments: { index } },
      ],
      usage,
      stopReason: "toolUse",
      timestamp: 2 + index * 2,
    });
    messages.push({
      role: "toolResult",
      toolCallId: id,
      toolName: "lookup",
      content: [{ type: "text", text: `result ${index}` }],
      isError: false,
      timestamp: 3 + index * 2,
    });
  }

  messages.push({ role: "user", content: "Summarize.", timestamp: 20 });

  return messages;
}

const WireBlock = Schema.Struct({
  type: Schema.optional(Schema.String),
  role: Schema.optional(Schema.String),
  id: Schema.optional(Schema.String),
  call_id: Schema.optional(Schema.String),
  tool_call_id: Schema.optional(Schema.String),
  tool_use_id: Schema.optional(Schema.String),
});

const WireItem = Schema.Struct({
  ...WireBlock.fields,
  content: Schema.optional(Schema.Union([Schema.String, Schema.Array(WireBlock), Schema.Null])),
  tool_calls: Schema.optional(Schema.Array(WireBlock)),
});

const WireBody = Schema.Struct({
  input: Schema.optional(Schema.Array(WireItem)),
  messages: Schema.optional(Schema.Array(WireItem)),
});

type Body = typeof WireBody.Type;

async function capture(destination: "responses" | "anthropic" | "go", toolIds = ids) {
  const providers = {
    responses: chatgptProvider,
    anthropic: anthropicProvider,
    go: opencodeGoProvider,
  };

  const apis = {
    responses: "openai-responses",
    anthropic: "anthropic-messages",
    go: "openai-completions",
  };

  const provider = providers[destination]();
  const api = apis[destination];
  const model = provider.getModels().find((candidate) => candidate.api === api);

  if (!model) throw new Error(`Missing ${destination} model`);
  let body = "";

  const result = await provider
    .streamSimple(model, normalizeContext({ messages: transcript(toolIds) }), {
      apiKey: "test-key",
      maxRetries: 0,
      fetch: async (_input, init) => {
        body = String(init?.body);

        return new Response(JSON.stringify({ error: { message: "test capture" } }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      },
    })
    .result();

  expect(body, result.errorMessage).not.toBe("");

  return { parsed: Schema.decodeUnknownSync(Schema.fromJsonString(WireBody))(body), raw: body };
}

function wireEvents(body: Body): { kind: "call" | "result"; id: string }[] {
  const events: { kind: "call" | "result"; id: string }[] = [];

  for (const item of body.input ?? body.messages ?? []) {
    if (item.type === "function_call" && item.call_id)
      events.push({ kind: "call", id: item.call_id });

    if (item.type === "function_call_output" && item.call_id)
      events.push({ kind: "result", id: item.call_id });

    for (const call of item.tool_calls ?? [])
      if (call.id) events.push({ kind: "call", id: call.id });

    if (item.role === "tool" && item.tool_call_id)
      events.push({ kind: "result", id: item.tool_call_id });

    if (Array.isArray(item.content))
      for (const block of item.content) {
        if (block.type === "tool_use" && block.id) events.push({ kind: "call", id: block.id });

        if (block.type === "tool_result" && block.tool_use_id)
          events.push({ kind: "result", id: block.tool_use_id });
      }
  }

  return events;
}

for (const destination of ["responses", "anthropic", "go"] as const) {
  it(`${destination} accepts realistic provider tool ids`, async () => {
    const captured = await capture(destination, realisticIds);
    const events = wireEvents(captured.parsed);
    expect(events).toHaveLength(realisticIds.length * 2);
    const calls = events.filter((event) => event.kind === "call");
    expect(new Set(calls.map((call) => call.id)).size).toBe(realisticIds.length);

    for (let i = 0; i < events.length; i += 2) {
      const call = events[i]!;
      expect(call.kind).toBe("call");
      expect(events[i + 1]).toEqual({ kind: "result", id: call.id });
      expect(call.id).toMatch(
        destination === "go" ? /^[a-zA-Z0-9_-]{1,40}$/ : /^[a-zA-Z0-9_-]{1,64}$/,
      );
    }
  });
  it(`${destination} drops foreign thinking and response/item metadata`, async () => {
    const body = (await capture(destination)).raw;
    expect(body).not.toContain("foreign secret thought");
    expect(body).not.toContain("foreign_signature");
    expect(body).not.toContain("foreign_response_");
    expect(body).not.toContain("foreign_item_");
  });
  it(`${destination} keeps every result after its matching call`, async () => {
    const events = wireEvents((await capture(destination)).parsed);
    expect(events).toHaveLength(ids.length * 2);

    for (let i = 0; i < events.length; i += 2) {
      const call = events[i]!;
      expect(call.kind).toBe("call");
      expect(events[i + 1]).toEqual({ kind: "result", id: call.id });
    }
  });
  it(`${destination} uses valid destination tool ids`, async () => {
    const events = wireEvents((await capture(destination, realisticIds)).parsed);
    expect(events).toHaveLength(realisticIds.length * 2);

    for (const event of events) {
      expect(event.id).toMatch(
        destination === "go" ? /^[a-zA-Z0-9_-]{1,40}$/ : /^[a-zA-Z0-9_-]{1,64}$/,
      );
    }
  });
}

for (const destination of ["responses", "anthropic"] as const) {
  it(`${destination} known limit (upstream): truncation to 64 chars collides shared-prefix ids; fix requires collision-resistant paired normalization`, async () => {
    const longIds = [`${"x".repeat(70)}a`, `${"x".repeat(70)}b`];
    const events = wireEvents((await capture(destination, longIds)).parsed);
    const calls = events.filter((event) => event.kind === "call");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.id).toHaveLength(64);
    expect(calls[1]!.id).toBe(calls[0]!.id);
  });
}

it("go known limit (upstream): punctuated non-pipe ids pass through; fix requires paired normalization", async () => {
  const foreignId = "foreign.id/with+punctuation";
  const events = wireEvents((await capture("go", [foreignId])).parsed);
  expect(events).toEqual([
    { kind: "call", id: foreignId },
    { kind: "result", id: foreignId },
  ]);
});
