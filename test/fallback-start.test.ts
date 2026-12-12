import { env } from "cloudflare:workers";
import {
  SELF,
  reset,
  runInDurableObject,
  runDurableObjectAlarm,
  abortAllDurableObjects,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import * as Schema from "effect/Schema";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { Snapshot } from "../src/transcript";
import { FALLBACK_ENTRY, type SessionMetadata } from "../src/model-defaults";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

type StoredMetadata = SessionMetadata & { fellBackTo?: string };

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

async function storedMetadata(id: string) {
  return runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const conversation = (await state.storage.get<string>(`session:${id}`)) ?? id;

    return state.storage.get<StoredMetadata>(`session-meta:${conversation}`);
  });
}

async function send(id: string, content = "hi") {
  expect(
    (await call(`/sessions/${id}/messages`, "POST", { content, requestId: crypto.randomUUID() }))
      .status,
  ).toBe(202);
}

const answered = async (id: string, text: string) =>
  expect.poll(async () => JSON.stringify(await read(id)), { timeout: 20_000 }).toContain(text);

const setReturnAt = (id: string, returnAt: number) =>
  runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const conversation = await state.storage.get<string>(`session:${id}`);
    const key = `session-meta:${conversation}`;
    const metadata = await state.storage.get<StoredMetadata>(key);

    if (metadata?.fallback)
      await state.storage.put(key, { ...metadata, fallback: { ...metadata.fallback, returnAt } });
  });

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

function chatgptReply(text: string) {
  const item = {
    type: "message",
    id: "msg_openai",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_openai", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_openai",
        status: "completed",
        output: [item],
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      },
    },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

const openai = {
  type: "oauth",
  access,
  refresh: "test-refresh",
  expires: Date.now() + 3_600_000,
};

const connectClaude = () =>
  runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: "test-claude-key" });
  });

const credential = (provider: "openai" | "anthropic", value: Credential | undefined) =>
  runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    if (value === undefined) await state.storage.delete(`credential:${provider}`);
    else await state.storage.put(`credential:${provider}`, value);
  });

type Credential = {
  type: string;
  access?: string;
  refresh?: string;
  expires?: number;
  key?: string;
};

beforeEach(async () => {
  await reset();
  await signIn();
  await credential("openai", openai);
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("starts a session on its fallback when the saved default can't run, says so in the transcript, and returns", async () => {
  await connectClaude();

  expect(
    (
      await call("/settings/model", "PUT", {
        model: "gpt-6-sol",
        fallbackModel: "claude-opus-5-5",
        fallbackThinkingLevel: "low",
      })
    ).status,
  ).toBe(200);

  await credential("openai", undefined);

  const hosts: string[] = [];

  mockFetch(async (url) => {
    hosts.push(new URL(String(url)).hostname);

    return chatgptReply("Finished on ChatGPT");
  });

  const created = await call("/sessions", "POST", {});
  expect(created.status).toBe(201);

  const { id } = await created.json<{ id: string }>();

  expect(await listed(id)).toMatchObject({ model: "claude-opus-5-5", thinkingLevel: "low" });
  expect(await storedMetadata(id)).toMatchObject({
    fallback: { from: "gpt-6-sol", to: "claude-opus-5-5", reason: "unavailable" },
  });

  const notes = await entriesOf(id, FALLBACK_ENTRY);
  expect(notes).toHaveLength(1);
  expect(notes[0]).toMatchObject({
    from: "gpt-6-sol",
    to: "claude-opus-5-5",
    thinkingLevel: "low",
    reason: "unavailable",
    returned: false,
  });
  expect(notes[0]?.text).toContain("gpt-6-sol was unavailable after its retries");

  await credential("openai", openai);
  await setReturnAt(id, Date.now() - 1_000);

  await send(id);
  await answered(id, "Finished on ChatGPT");

  expect(hosts).toEqual(["api.openai.com"]);

  const returned = (await entriesOf(id, FALLBACK_ENTRY)).filter((note) => note.returned === true);

  expect(returned).toHaveLength(1);
  expect(returned[0]).toMatchObject({ from: "claude-opus-5-5", to: "gpt-6-sol" });
  expect(await listed(id)).toMatchObject({ model: "gpt-6-sol" });
  expect((await storedMetadata(id))?.fallback).toBeUndefined();
}, 40_000);

it("starts a worker on the worker fallback and says so in its transcript", async () => {
  await connectClaude();

  mockFetch(async (url) =>
    new URL(String(url)).hostname === "api.anthropic.com"
      ? claudeReply("Finished on Claude")
      : chatgptReply("Finished on ChatGPT"),
  );

  const parent = await (
    await call("/sessions", "POST", { model: "gpt-6-luna" })
  ).json<{ id: string }>();

  expect(
    (
      await call(`/sessions/${parent.id}/settings`, "PUT", {
        workerModel: "claude-opus-5-5",
        workerThinkingLevel: "off",
        workerFallbackModel: "gpt-6-sol",
        workerFallbackThinkingLevel: "low",
      })
    ).status,
  ).toBe(200);

  await credential("anthropic", undefined);

  const response = await call(`/sessions/${parent.id}/children`, "POST", {
    content: "Worker task 1",
    requestId: crypto.randomUUID(),
  });

  expect(response.status).toBe(202);
  const { id } = await response.json<{ id: string }>();

  expect(await storedMetadata(id)).toMatchObject({
    fallback: { from: "claude-opus-5-5", to: "gpt-6-sol", reason: "unavailable" },
  });

  expect((await storedMetadata(id))?.workerModel).toBeUndefined();

  await answered(id, "Finished on ChatGPT");
  const notes = await entriesOf(id, FALLBACK_ENTRY);

  expect(notes).toHaveLength(1);
  expect(notes[0]).toMatchObject({
    from: "claude-opus-5-5",
    to: "gpt-6-sol",
    thinkingLevel: "low",
    reason: "unavailable",
  });
  expect(notes[0]?.text).toContain("claude-opus-5-5 was unavailable after its retries");
  expect(await listed(id)).toMatchObject({ model: "gpt-6-sol" });

  await connectClaude();

  const later = Date.now() + 16 * 60_000;
  const now = vi.spyOn(Date, "now").mockImplementation(() => later);

  expect(await runDurableObjectAlarm(env.AGENT.getByName("owner"))).toBe(true);
  now.mockRestore();

  expect(await listed(id)).toMatchObject({ model: "claude-opus-5-5" });
  expect(
    (await entriesOf(id, FALLBACK_ENTRY)).filter((note) => note.returned === true),
  ).toHaveLength(1);
}, 40_000);

it("returns a session stored with the old fellBackTo to the model its switch names", async () => {
  await connectClaude();

  mockFetch(async (url) =>
    new URL(String(url)).hostname === "api.anthropic.com"
      ? claudeReply("Finished on Claude")
      : chatgptReply("Finished on ChatGPT"),
  );

  const { id } = await (
    await call("/sessions", "POST", { model: "gpt-6-sol" })
  ).json<{ id: string }>();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const harness = agent["harness"];
    const conversation = (await state.storage.get<ConversationId>(`session:${id}`))!;
    const key = `session-meta:${conversation}`;
    const metadata = await state.storage.get<StoredMetadata>(key);
    const live = await harness.conversation(conversation, BACKGROUND_CONTEXT);

    await live?.configure(
      { model: { provider: "anthropic", modelId: "claude-opus-5-5" }, thinkingLevel: "medium" },
      BACKGROUND_CONTEXT,
    );
    await harness.commit(async (tx) => {
      await tx.appendEntry(conversation, {
        kind: FALLBACK_ENTRY,
        data: {
          from: "gpt-6-sol",
          to: "claude-opus-5-5",
          reason: "subscription_sharing_usage_limit_exceeded: The usage limit has been reached",
        },
      });
    }, BACKGROUND_CONTEXT);
    await state.storage.put(key, {
      ...metadata,
      fallback: undefined,
      fellBackTo: "claude-opus-5-5",
    });
  });

  expect(await listed(id)).toMatchObject({ model: "claude-opus-5-5" });
  expect((await storedMetadata(id))?.fallback).toBeUndefined();

  expect(
    (await call(`/sessions/${id}/settings`, "PUT", { workerThinkingLevel: "high" })).status,
  ).toBe(200);

  const migrated = await storedMetadata(id);

  expect(migrated?.fellBackTo).toBeUndefined();
  expect(migrated?.fallback).toMatchObject({
    from: "gpt-6-sol",
    to: "claude-opus-5-5",
    reason: "usage",
  });
  expect(migrated?.fallback?.returnAt).toBeLessThanOrEqual(Date.now());

  await send(id);
  await answered(id, "Finished on ChatGPT");

  const returned = (await entriesOf(id, FALLBACK_ENTRY)).filter((note) => note.returned === true);

  expect(returned).toHaveLength(1);
  expect(returned[0]).toMatchObject({
    from: "claude-opus-5-5",
    to: "gpt-6-sol",
    reason: "usage",
    thinkingLevel: "medium",
  });
  expect(await listed(id)).toMatchObject({ model: "gpt-6-sol" });
  expect((await storedMetadata(id))?.fallback).toBeUndefined();

  expect(await entriesOf(id, FALLBACK_ENTRY)).toHaveLength(2);
}, 40_000);

it("keeps the model a session stored with the old fellBackTo runs on when no switch names where it came from", async () => {
  await connectClaude();

  mockFetch(async (url) =>
    new URL(String(url)).hostname === "api.anthropic.com"
      ? claudeReply("Finished on Claude")
      : chatgptReply("Finished on ChatGPT"),
  );

  const { id } = await (
    await call("/sessions", "POST", { model: "claude-opus-5-5" })
  ).json<{ id: string }>();

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const conversation = await state.storage.get<string>(`session:${id}`);
    const key = `session-meta:${conversation}`;
    const metadata = await state.storage.get<StoredMetadata>(key);

    await state.storage.put(key, { ...metadata, fellBackTo: "claude-opus-5-5" });
  });

  expect(
    (await call(`/sessions/${id}/settings`, "PUT", { workerThinkingLevel: "high" })).status,
  ).toBe(200);

  const migrated = await storedMetadata(id);

  expect(migrated?.fellBackTo).toBeUndefined();
  expect(migrated?.fallback).toBeUndefined();

  await send(id);
  await answered(id, "Finished on Claude");

  expect(await listed(id)).toMatchObject({ model: "claude-opus-5-5" });
  expect(await entriesOf(id, FALLBACK_ENTRY)).toEqual([]);
  expect((await storedMetadata(id))?.fallback).toBeUndefined();
}, 40_000);

it("returns an idle session that started on its fallback at the return time, with no message", async () => {
  await connectClaude();
  expect(
    (
      await call("/settings/model", "PUT", {
        model: "gpt-6-sol",
        fallbackModel: "claude-opus-5-5",
        fallbackThinkingLevel: "low",
      })
    ).status,
  ).toBe(200);

  mockFetch(async (url) =>
    new URL(String(url)).hostname === "api.anthropic.com"
      ? claudeReply("Finished on Claude")
      : chatgptReply("Finished on ChatGPT"),
  );

  await credential("openai", undefined);

  const { id } = await (await call("/sessions", "POST", {})).json<{ id: string }>();

  expect(await listed(id)).toMatchObject({ model: "claude-opus-5-5" });
  expect((await storedMetadata(id))?.fallback).toMatchObject({ from: "gpt-6-sol" });

  await credential("openai", openai);

  const later = Date.now() + 16 * 60_000;
  const now = vi.spyOn(Date, "now").mockImplementation(() => later);

  expect(await runDurableObjectAlarm(env.AGENT.getByName("owner"))).toBe(true);
  now.mockRestore();

  expect(await listed(id)).toMatchObject({ model: "gpt-6-sol" });

  const returned = (await entriesOf(id, FALLBACK_ENTRY)).filter((note) => note.returned === true);

  expect(returned).toHaveLength(1);
  expect(returned[0]).toMatchObject({ from: "claude-opus-5-5", to: "gpt-6-sol" });
  expect((await storedMetadata(id))?.fallback).toBeUndefined();
}, 40_000);

it("finds a session's old fellBackTo switch when later entries pushed it off the newest page", async () => {
  await connectClaude();

  mockFetch(async (url) =>
    new URL(String(url)).hostname === "api.anthropic.com"
      ? claudeReply("Finished on Claude")
      : chatgptReply("Finished on ChatGPT"),
  );

  const { id } = await (
    await call("/sessions", "POST", { model: "gpt-6-sol" })
  ).json<{ id: string }>();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const harness = agent["harness"];
    const conversation = (await state.storage.get<ConversationId>(`session:${id}`))!;
    const key = `session-meta:${conversation}`;
    const metadata = await state.storage.get<StoredMetadata>(key);
    const live = await harness.conversation(conversation, BACKGROUND_CONTEXT);

    await live?.configure(
      { model: { provider: "anthropic", modelId: "claude-opus-5-5" }, thinkingLevel: "medium" },
      BACKGROUND_CONTEXT,
    );
    await harness.commit(async (tx) => {
      await tx.appendEntry(conversation, {
        kind: FALLBACK_ENTRY,
        data: { from: "gpt-6-sol", to: "claude-opus-5-5", reason: "unavailable" },
      });

      for (let index = 0; index < 60; index++)
        await tx.appendEntry(conversation, {
          kind: FALLBACK_ENTRY,
          data: { from: "claude-opus-5-5", to: "gpt-6-sol", reason: "usage" },
        });
    }, BACKGROUND_CONTEXT);
    await state.storage.put(key, {
      ...metadata,
      fallback: undefined,
      fellBackTo: "claude-opus-5-5",
    });
  });

  expect(
    (await call(`/sessions/${id}/settings`, "PUT", { workerThinkingLevel: "high" })).status,
  ).toBe(200);

  const migrated = await storedMetadata(id);

  expect(migrated?.fellBackTo).toBeUndefined();
  expect(migrated?.fallback).toMatchObject({ from: "gpt-6-sol", to: "claude-opus-5-5" });

  await send(id);
  await answered(id, "Finished on ChatGPT");

  expect(await listed(id)).toMatchObject({ model: "gpt-6-sol" });
  expect(
    (await entriesOf(id, FALLBACK_ENTRY)).filter((note) => note.returned === true),
  ).toHaveLength(1);
}, 40_000);

it("keeps answering a session stored with the old fellBackTo when its migration fails", async () => {
  await connectClaude();

  mockFetch(async (url) =>
    new URL(String(url)).hostname === "api.anthropic.com"
      ? claudeReply("Finished on Claude")
      : chatgptReply("Finished on ChatGPT"),
  );

  const { id } = await (
    await call("/sessions", "POST", { model: "claude-opus-5-5" })
  ).json<{ id: string }>();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const conversation = await state.storage.get<string>(`session:${id}`);
    const key = `session-meta:${conversation}`;
    const metadata = await state.storage.get<StoredMetadata>(key);

    await state.storage.put(key, { ...metadata, fellBackTo: "claude-opus-5-5" });

    agent["legacyFallback"] = async () => {
      throw new Error("transcript unavailable");
    };
  });

  await send(id);
  await answered(id, "Finished on Claude");

  expect(await listed(id)).toMatchObject({ model: "claude-opus-5-5" });
  expect((await storedMetadata(id))?.fellBackTo).toBe("claude-opus-5-5");
}, 40_000);

it("returns an idle session on its fallback after the object was evicted and lost its in-memory returns", async () => {
  await connectClaude();
  expect(
    (
      await call("/settings/model", "PUT", {
        model: "gpt-6-sol",
        fallbackModel: "claude-opus-5-5",
        fallbackThinkingLevel: "low",
      })
    ).status,
  ).toBe(200);

  mockFetch(async (url) =>
    new URL(String(url)).hostname === "api.anthropic.com"
      ? claudeReply("Finished on Claude")
      : chatgptReply("Finished on ChatGPT"),
  );

  await credential("openai", undefined);

  const { id } = await (await call("/sessions", "POST", {})).json<{ id: string }>();

  expect(await listed(id)).toMatchObject({ model: "claude-opus-5-5" });

  await abortAllDurableObjects();
  await credential("openai", openai);

  const later = Date.now() + 16 * 60_000;
  const now = vi.spyOn(Date, "now").mockImplementation(() => later);

  expect(await runDurableObjectAlarm(env.AGENT.getByName("owner"))).toBe(true);
  now.mockRestore();

  expect(await listed(id)).toMatchObject({ model: "gpt-6-sol" });

  const returned = (await entriesOf(id, FALLBACK_ENTRY)).filter((note) => note.returned === true);

  expect(returned).toHaveLength(1);
  expect(returned[0]).toMatchObject({ from: "claude-opus-5-5", to: "gpt-6-sol" });
  expect((await storedMetadata(id))?.fallback).toBeUndefined();
}, 40_000);

it("scans a session's transcript once when its migration keeps failing", async () => {
  await connectClaude();

  mockFetch(async (url) =>
    new URL(String(url)).hostname === "api.anthropic.com"
      ? claudeReply("Finished on Claude")
      : chatgptReply("Finished on ChatGPT"),
  );

  const { id } = await (
    await call("/sessions", "POST", { model: "claude-opus-5-5" })
  ).json<{ id: string }>();

  let scans = 0;

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const conversation = await state.storage.get<string>(`session:${id}`);
    const key = `session-meta:${conversation}`;
    const metadata = await state.storage.get<StoredMetadata>(key);

    await state.storage.put(key, { ...metadata, fellBackTo: "claude-opus-5-5" });

    agent["legacyFallback"] = async () => {
      scans += 1;
      throw new Error("transcript unavailable");
    };
  });

  expect(
    (await call(`/sessions/${id}/settings`, "PUT", { workerThinkingLevel: "high" })).status,
  ).toBe(200);
  expect(
    (await call(`/sessions/${id}/settings`, "PUT", { workerThinkingLevel: "low" })).status,
  ).toBe(200);

  expect(scans).toBe(1);
  expect((await storedMetadata(id))?.fellBackTo).toBe("claude-opus-5-5");
}, 40_000);

it("reads only the return index at start, never every session's metadata", async () => {
                                                                                                
  await (await call("/sessions", "POST", {})).json<{ id: string }>();

  const prefixes: string[] = [];

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const storage = agent["ctx"].storage;
    const list = storage.list.bind(storage);

    // SAFETY: the stub keeps `list`'s signature and forwards to the real one.
    storage.list = (async (options?: { prefix?: string }) => {
      prefixes.push(options?.prefix ?? "");

      return list(options);
    }) as typeof storage.list;

    await Effect.runPromise(agent["initialize"]());
  });

  expect(prefixes).toContain("fallback-return:");
  expect(prefixes).not.toContain("session-meta:");
}, 40_000);

it("backfills the return index from the stored sessions once, then leaves it alone", async () => {
  await connectClaude();
  expect(
    (
      await call("/settings/model", "PUT", {
        model: "gpt-6-sol",
        fallbackModel: "claude-opus-5-5",
      })
    ).status,
  ).toBe(200);

  mockFetch(async () => claudeReply("Finished on Claude"));

  await credential("openai", undefined);

  const { id } = await (await call("/sessions", "POST", {})).json<{ id: string }>();

  expect(await listed(id)).toMatchObject({ model: "claude-opus-5-5" });

  const conversation = await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const cid = (await state.storage.get<ConversationId>(`session:${id}`))!;
    const key = `session-meta:${cid}`;
    const metadata = await state.storage.get<StoredMetadata>(key);
    const fallback = metadata?.fallback;

    await state.storage.delete(`fallback-return:${cid}`);
    await state.storage.delete("fallback-returns:backfilled");
    await state.storage.put(key, { ...metadata, fallback: { ...fallback!, returnAt: 1_000 } });

    return cid;
  });

  const scans: string[] = [];

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const storage = agent["ctx"].storage;
    const list = storage.list.bind(storage);

    // SAFETY: the stub keeps `list`'s signature and forwards to the real one.
    storage.list = (async (options?: { prefix?: string }) => {
      if ((options?.prefix ?? "").startsWith("session-meta:")) scans.push(options?.prefix ?? "");

      return list(options);
    }) as typeof storage.list;

    await Effect.runPromise(agent["backfillFallbackReturns"]());
    await Effect.runPromise(agent["backfillFallbackReturns"]());

    expect(await state.storage.get(`fallback-return:${conversation}`)).toBe(1_000);
    expect(await state.storage.get("fallback-returns:backfilled")).toBe(true);
  });

  expect(scans).toHaveLength(1);
}, 40_000);

it("indexes a session migrated after the backfill ran, so it returns on its own", async () => {
  await connectClaude();

  mockFetch(async (url) =>
    new URL(String(url)).hostname === "api.anthropic.com"
      ? claudeReply("Finished on Claude")
      : chatgptReply("Finished on ChatGPT"),
  );

  const { id } = await (
    await call("/sessions", "POST", { model: "gpt-6-sol" })
  ).json<{ id: string }>();

  const conversation = await runInDurableObject(
    env.AGENT.getByName("owner"),
    async (agent, state) => {
      const harness = agent["harness"];
      const cid = (await state.storage.get<ConversationId>(`session:${id}`))!;
      const key = `session-meta:${cid}`;
      const metadata = await state.storage.get<StoredMetadata>(key);
      const live = await harness.conversation(cid, BACKGROUND_CONTEXT);

      await live?.configure(
        { model: { provider: "anthropic", modelId: "claude-opus-5-5" }, thinkingLevel: "medium" },
        BACKGROUND_CONTEXT,
      );
      await harness.commit(async (tx) => {
        await tx.appendEntry(cid, {
          kind: FALLBACK_ENTRY,
          data: { from: "gpt-6-sol", to: "claude-opus-5-5", reason: "unavailable" },
        });
      }, BACKGROUND_CONTEXT);
      await state.storage.put(key, {
        ...metadata,
        fallback: undefined,
        fellBackTo: "claude-opus-5-5",
      });
      await state.storage.put("fallback-returns:backfilled", true);
      await state.storage.delete(`fallback-return:${cid}`);

      return cid;
    },
  );

  expect(
    (await call(`/sessions/${id}/settings`, "PUT", { workerThinkingLevel: "high" })).status,
  ).toBe(200);

  const migrated = await storedMetadata(id);

  expect(migrated?.fallback).toMatchObject({ from: "gpt-6-sol", to: "claude-opus-5-5" });

  const indexed = await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) =>
    state.storage.get<number>(`fallback-return:${conversation}`),
  );

  expect(indexed).toBe(migrated?.fallback?.returnAt);

  const later = Date.now() + 16 * 60_000;
  const now = vi.spyOn(Date, "now").mockImplementation(() => later);

  expect(await runDurableObjectAlarm(env.AGENT.getByName("owner"))).toBe(true);
  now.mockRestore();

  expect(await listed(id)).toMatchObject({ model: "gpt-6-sol" });
  expect(
    (await entriesOf(id, FALLBACK_ENTRY)).filter((note) => note.returned === true),
  ).toHaveLength(1);
}, 40_000);

it("drops a return index key whose session has no fallback record when the alarm runs", async () => {
  await connectClaude();

  mockFetch(async () => claudeReply("Finished on Claude"));

  const { id } = await (
    await call("/sessions", "POST", { model: "claude-opus-5-5" })
  ).json<{ id: string }>();

  const conversation = await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const cid = (await state.storage.get<ConversationId>(`session:${id}`))!;

    await state.storage.put(`fallback-return:${cid}`, Date.now() - 1_000);

    return cid;
  });

  await abortAllDurableObjects();

  const later = Date.now() + 60_000;
  const now = vi.spyOn(Date, "now").mockImplementation(() => later);

  expect(await runDurableObjectAlarm(env.AGENT.getByName("owner"))).toBe(true);
  now.mockRestore();

  expect(
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) =>
      state.storage.get(`fallback-return:${conversation}`),
    ),
  ).toBeUndefined();
  expect(await entriesOf(id, FALLBACK_ENTRY)).toEqual([]);
}, 40_000);
