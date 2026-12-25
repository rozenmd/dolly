import { env } from "cloudflare:workers";
import {
  SELF,
  abortAllDurableObjects,
  runInDurableObject,
  runDurableObjectAlarm,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { resetStorage } from "./storage";
import { sessionObjectNameOf } from "./session-id";
import { Snapshot } from "../src/transcript";
import { FALLBACK_ENTRY, type SessionMetadata } from "../src/model-defaults";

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

let roots: string[] = [];
let release = false;

beforeEach(async () => {
  await resetStorage();
  await signIn();
  roots = [];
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
  release = true;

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

const openai = {
  type: "oauth",
  access,
  refresh: "test-refresh",
  expires: Date.now() + 3_600_000,
};

async function credential(provider: string, value?: Record<string, string | number>) {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    if (value) await state.storage.put(`credential:${provider}`, value);
    else await state.storage.delete(`credential:${provider}`);
  });
}

async function remoteListed(id: string) {
  await expect
    .poll(async () => (await env.AGENT.getByName("owner").remoteFact(id)) !== undefined, {
      timeout: 15_000,
    })
    .toBe(true);
}

async function metadata(id: string, homed: boolean) {
  const name = homed ? sessionObjectNameOf(id) : "owner";

  return runInDurableObject(env.AGENT.getByName(name), async (agent, state) => {
    const conversation = homed
      ? agent["adopted"]?.conversation
      : ((await state.storage.get<string>(`session:${id}`)) ?? id);

    if (!conversation) throw new Error("Missing worker conversation");

    return state.storage.get<{ fallback?: { from: string; to: string; reason: string } }>(
      `session-meta:${conversation}`,
    );
  });
}

async function fallbackKey(id: string, homed: boolean) {
  const name = homed ? sessionObjectNameOf(id) : "owner";
  const stub = env.AGENT.getByName(name);

  const conversation = await runInDurableObject(stub, async (agent, state) => {
    return homed
      ? agent["adopted"]?.conversation
      : ((await state.storage.get<string>(`session:${id}`)) ?? id);
  });

  if (!conversation) throw new Error("Missing conversation");

  return { stub, key: `fallback-return:${conversation}`, conversation };
}

async function busyFallback(homed: boolean) {
  if (homed) await env.AGENT.getByName("owner").setSessionObjects(true);
  await credential("anthropic", { type: "api_key", key: "test-key" });
  release = false;
  let started = false;
  mockFetch(async () => {
    started = true;
    await expect.poll(() => release, { timeout: 30_000 }).toBe(true);

    return claudeReply();
  });
  const parent = await root({ model: "gpt-6-luna" });
  expect(
    (
      await configure(parent, {
        workerModel: "gpt-6-luna",
        workerFallbackModel: "claude-opus-5-5",
      })
    ).status,
  ).toBe(200);
  await credential("openai");
  const child = (await spawn(parent)).id;
  await expect.poll(() => started, { timeout: 20_000 }).toBe(true);

  if (homed) await remoteListed(child);
  const { stub, key } = await fallbackKey(child, homed);

  return { parent, child, stub, key };
}

it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  "retries the deadline after a busy worker ends without another message (homed=%s, reload=%s)",
  async (homed, reload) => {
    const { parent, child, stub: originalStub, key } = await busyFallback(homed);
    let stub = originalStub;
    const initial = await runInDurableObject(stub, (_, state) => state.storage.get<number>(key));
    expect(initial).toBeTypeOf("number");
    await credential("openai", openai);
    const now = (initial ?? 0) + 1;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await listed(child)).toMatchObject({ model: "claude-opus-5-5" });
    const retry = await runInDurableObject(stub, (_, state) => state.storage.get<number>(key));
    expect(retry).toBe(now + 5_000);
    release = true;
    await idleChild(parent, child);

    if (reload) {
      await abortAllDurableObjects();
      stub = env.AGENT.getByName(homed ? sessionObjectNameOf(child) : "owner");
      expect(await runInDurableObject(stub, (_, state) => state.storage.get(key))).toBe(retry);
    }

    clock.mockReturnValue(now + 5_001);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await expect
      .poll(() => listed(child).then((value) => value.model), { timeout: 15_000 })
      .toBe("gpt-6-luna");
    expect((await metadata(child, homed))?.fallback).toBeUndefined();
    expect(await runInDurableObject(stub, (_, state) => state.storage.get(key))).toBeUndefined();
    clock.mockRestore();

    const snapshot = Schema.decodeUnknownSync(Snapshot)(
      await (await call(`/sessions/${child}`)).json(),
    );

    expect(
      snapshot.entries.filter(
        (entry) =>
          entry.kind === FALLBACK_ENTRY && JSON.stringify(entry.data).includes('"returned":true'),
      ),
    ).toHaveLength(1);
  },
  60_000,
);

it.each([false, true])(
  "retries a forced return while fallback stays unavailable, without another message (homed=%s)",
  async (homed) => {
    const { parent, child, stub, key } = await busyFallback(homed);
    await credential("openai", openai);
    await credential("anthropic");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const { conversation } = await fallbackKey(child, homed);

    const result = await runInDurableObject(stub, (agent) =>
      agent["returnFromFallback"](
        // SAFETY: the conversation is the stored numeric ID of the worker.
        Number(conversation) as import("@earendil-works/pi-durable").ConversationId,
        now,
        "provider unavailable",
      ),
    );

    expect(result.returned).toBe(false);
    expect(await runInDurableObject(stub, (_, state) => state.storage.get(key))).toBe(now + 5_000);
    release = true;
    await idleChild(parent, child);
    clock.mockReturnValue(now + 5_001);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await expect
      .poll(() => listed(child).then((value) => value.model), { timeout: 15_000 })
      .toBe("gpt-6-luna");
    expect((await metadata(child, homed))?.fallback).toBeUndefined();
    expect(await runInDurableObject(stub, (_, state) => state.storage.get(key))).toBeUndefined();
  },
  60_000,
);

it.each([false, true])(
  "keeps the original cooldown when a forced fallback return becomes unnecessary (homed=%s)",
  async (homed) => {
    const { parent, child, stub, key } = await busyFallback(homed);
    const initial = await runInDurableObject(stub, (_, state) => state.storage.get<number>(key));
    expect(initial).toBeTypeOf("number");
    await credential("openai", openai);
    await credential("anthropic");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const { conversation } = await fallbackKey(child, homed);

    const result = await runInDurableObject(stub, (agent) =>
      agent["returnFromFallback"](
        // SAFETY: the conversation is the stored numeric ID of the worker.
        Number(conversation) as import("@earendil-works/pi-durable").ConversationId,
        now,
        "temporary outage",
      ),
    );

    expect(result.returned).toBe(false);
    expect(await runInDurableObject(stub, (_, state) => state.storage.get(key))).toBe(now + 5_000);
    await credential("anthropic", { type: "api_key", key: "test-key" });
    release = true;
    await idleChild(parent, child);
    clock.mockReturnValue(now + 5_001);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await listed(child)).toMatchObject({ model: "claude-opus-5-5" });
    expect(await runInDurableObject(stub, (_, state) => state.storage.get(key))).toBe(initial);
    expect((await metadata(child, homed))?.fallback).toBeDefined();
    clock.mockReturnValue((initial ?? 0) + 1);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await expect
      .poll(() => listed(child).then((value) => value.model), { timeout: 15_000 })
      .toBe("gpt-6-luna");
  },
  60_000,
);

it.each([false, true])(
  "drops a retry when fallback state was cleared (homed=%s)",
  async (homed) => {
    const { parent, child, stub, key } = await busyFallback(homed);
    const initial = await runInDurableObject(stub, (_, state) => state.storage.get<number>(key));
    const now = (initial ?? 0) + 1;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await runInDurableObject(stub, (_, state) => state.storage.get(key))).toBe(now + 5_000);
    release = true;
    await idleChild(parent, child);
    const { conversation } = await fallbackKey(child, homed);
    await runInDurableObject(stub, async (_, state) => {
      const metaKey = `session-meta:${conversation}`;
      const meta = await state.storage.get<SessionMetadata>(metaKey);
      expect(meta?.fallback).toBeDefined();
      await state.storage.put(metaKey, { ...meta, fallback: undefined });
    });
    clock.mockReturnValue(now + 5_001);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await runInDurableObject(stub, (_, state) => state.storage.get(key))).toBeUndefined();
    expect(await listed(child)).toMatchObject({ model: "claude-opus-5-5" });
  },
  60_000,
);

it.each([false, true])(
  "drops a pending retry when a model change supersedes fallback (homed=%s)",
  async (homed) => {
    const { parent, child, stub, key } = await busyFallback(homed);
    const initial = await runInDurableObject(stub, (_, state) => state.storage.get<number>(key));
    const now = (initial ?? 0) + 1;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await runInDurableObject(stub, (_, state) => state.storage.get(key))).toBe(now + 5_000);
    release = true;
    await idleChild(parent, child);
    await credential("openai", openai);
    expect((await configure(child, { model: "gpt-6.2-sol" })).status).toBe(200);
    clock.mockReturnValue(now + 5_001);
    await runDurableObjectAlarm(stub);
    expect(await runInDurableObject(stub, (_, state) => state.storage.get(key))).toBeUndefined();
    expect((await metadata(child, homed))?.fallback).toBeUndefined();
    await expect
      .poll(() => listed(child), { timeout: 15_000 })
      .toMatchObject({ model: "gpt-6.2-sol" });
  },
  60_000,
);

function codexItem(
  item:
    | {
        type: "message";
        id: string;
        role: "assistant";
        status: "completed";
        content: { type: "output_text"; text: string; annotations: never[] }[];
      }
    | { type: "function_call"; id: string; call_id: string; name: string; arguments: string },
) {
  const events = [
    { type: "response.created", response: { id: "resp_test", status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_test",
        status: "completed",
        output: [item],
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      },
    },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

it.each([
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])(
  "preserves a pending retry across non-owner input (homed=%s, settings change=%s)",
  async (homed, changeSettings) => {
    const { parent, child, stub, key } = await busyFallback(homed);
    await credential("openai", openai);
    await credential("anthropic");
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const { conversation } = await fallbackKey(child, homed);

    const result = await runInDurableObject(stub, (agent) =>
      agent["returnFromFallback"](
        // SAFETY: the conversation is the stored numeric ID of the worker.
        Number(conversation) as import("@earendil-works/pi-durable").ConversationId,
        now,
        "provider unavailable",
      ),
    );

    expect(result.returned).toBe(false);
    expect(await runInDurableObject(stub, (_, state) => state.storage.get(key))).toBe(now + 5_000);
    release = true;
    await idleChild(parent, child);
    let sent = false;
    let deliveryResult = "";
    mockFetch(async (input, init) => {
      const host = new URL(input instanceof Request ? input.url : String(input)).hostname;

      if (host === "api.anthropic.com") return claudeReply("Worker resumed");
      const body = await new Response(init?.body).text();

      if (body.includes('"function_call_output"')) {
        deliveryResult = body;

        return codexItem({
          type: "message",
          id: "msg_test",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "Sent", annotations: [] }],
        });
      }

      if (!sent) {
        sent = true;

        return codexItem({
          type: "function_call",
          id: "fc_send",
          call_id: "call_send",
          name: "send_to_session",
          arguments: JSON.stringify({ id: child, message: "Continue task" }),
        });
      }

      return codexItem({
        type: "message",
        id: "msg_test",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "Done", annotations: [] }],
      });
    });

    if (changeSettings)
      expect((await configure(parent, { workerThinkingLevel: "high" })).status).toBe(200);
    expect(
      (
        await call(`/sessions/${parent}/messages`, "POST", {
          content: "Send an update to the worker",
          requestId: crypto.randomUUID(),
        })
      ).status,
    ).toBe(202);
    await expect
      .poll(() => deliveryResult, { timeout: 20_000 })
      .toContain(homed ? "Delivery " : "Connect your Claude subscription first");
    expect(await runInDurableObject(stub, (_, state) => state.storage.get(key))).toBe(now + 5_000);
    clock.mockReturnValue(now + 5_001);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await expect
      .poll(() => listed(child).then((value) => value.model), { timeout: 15_000 })
      .toBe("gpt-6-luna");
  },
  60_000,
);
