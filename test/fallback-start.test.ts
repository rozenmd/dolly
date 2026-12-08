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

/**
 * A session or worker that *starts* on its fallback, and sessions stored before the owner chose the
 * fallback (`fellBackTo`). Both say why in the transcript, and a session stored with the old field
 * comes back to the model the owner configured instead of hopping onto the newly saved fallback.
 * These run through the Worker's routes and Pi's harness, as the other fallback tests do.
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** A session's metadata as this branch stores it; `fellBackTo` only in one stored before it. */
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

/** The entries a session's transcript holds of one kind. */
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

/** A session's stored metadata; a child's id is its conversation id, a session's is an alias. */
async function storedMetadata(id: string) {
  return runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const conversation = (await state.storage.get<string>(`session:${id}`)) ?? id;

    return state.storage.get<StoredMetadata>(`session-meta:${conversation}`);
  });
}

/** Send a message and wait until the run has ended, answered or failed. */
async function send(id: string, content = "hi") {
  expect(
    (await call(`/sessions/${id}/messages`, "POST", { content, requestId: crypto.randomUUID() }))
      .status,
  ).toBe(202);
}

const answered = async (id: string, text: string) =>
  expect.poll(async () => JSON.stringify(await read(id)), { timeout: 20_000 }).toContain(text);

/** Moves a session's stored return time, as if its wait had passed. */
const setReturnAt = (id: string, returnAt: number) =>
  runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const conversation = await state.storage.get<string>(`session:${id}`);
    const key = `session-meta:${conversation}`;
    const metadata = await state.storage.get<StoredMetadata>(key);

    if (metadata?.fallback)
      await state.storage.put(key, { ...metadata, fallback: { ...metadata.fallback, returnAt } });
  });

/** A one-line Claude answer over SSE. */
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

/** A one-line ChatGPT answer over SSE. */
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

/** The credential this branch starts every test with. */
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

/** A provider credential as the Agent stores it. */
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

  // ChatGPT is already away when the session is created: it starts on the fallback, not on a model
  // that would refuse the very first run.
  await credential("openai", undefined);

  const hosts: string[] = [];

  mockFetch(async (url) => {
    hosts.push(new URL(String(url)).hostname);

    return chatgptReply("Finished on ChatGPT");
  });

  const created = await call("/sessions", "POST", {});
  expect(created.status).toBe(201);

  const { id } = await created.json<{ id: string }>();

  // It runs on the fallback, at the effort saved with it, and records what it returns to.
  expect(await listed(id)).toMatchObject({ model: "claude-opus-5-5", thinkingLevel: "low" });
  expect(await storedMetadata(id)).toMatchObject({
    fallback: { from: "gpt-6-sol", to: "claude-opus-5-5", reason: "unavailable" },
  });

  // The owner sees why, in the transcript, without having sent it a message.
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

  // ChatGPT is back and the wait has passed: the next message starts on the saved default again.
  await credential("openai", openai);
  await setReturnAt(id, Date.now() - 1_000);

  await send(id);
  await answered(id, "Finished on ChatGPT");

  // The run after the wait goes to the saved default: nothing was sent to the fallback's provider.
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

  // Claude goes away: the child starts on the worker fallback the owner saved for it.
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

  // A spawned worker pins no worker settings of its own: its children inherit the model, effort and
  // speed it runs on at the time, so only the fallback it started on is recorded here.
  expect((await storedMetadata(id))?.workerModel).toBeUndefined();

  // A worker that starts on its fallback says so too, once, however many times its start is recorded.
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

  // Its return is scheduled like a switch's, so an idle worker goes back to the model it is
  // configured on at the return time, without the owner's next message.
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

  // As the old code left it after an automatic fallback: the session runs on Claude, its metadata
  // says only which model it moved to, and the switch in its transcript says where it came from.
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

  // The next read of its metadata turns that into a fallback record that is due now.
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

  // So the next message is the first run after the wait, on the model the owner configured.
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

  // No second hop: the old fallback never became a configured model of its own.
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

  // The old code wrote the metadata before the transcript entry, so a restart could leave exactly
  // this: `fellBackTo` set, and no switch in the transcript to say which model it came from.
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

  // Nothing to return to: the field is dropped and the session keeps the model it runs on.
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

  // ChatGPT is away when the session is created, so it starts on the fallback.
  await credential("openai", undefined);

  const { id } = await (await call("/sessions", "POST", {})).json<{ id: string }>();

  expect(await listed(id)).toMatchObject({ model: "claude-opus-5-5" });
  expect((await storedMetadata(id))?.fallback).toMatchObject({ from: "gpt-6-sol" });

  // ChatGPT comes back and the wait passes. The session has had no message since it started, so
  // only the alarm can return it: without that, it would sit on the fallback until the owner wrote.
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

  // As the old code left it, but with more than one page of later entries: the switch that names
  // the model it came from is no longer in the newest 50.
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

  // Reading its metadata migrates the old field, and the record it makes is the one the older
  // switch names, so the session returns instead of keeping Claude as its configured model.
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

    // The migration reads the transcript, and that read can fail: a legacy session must still take
    // its owner's messages, with the record left for the next read to migrate.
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

  // A usage-limit wait outlives the object: the in-memory return times are gone, and only the
  // stored record and the alarm remain. The return must still happen at its time.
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

  // Two reads: the first scans the transcript and fails, the second answers from the record.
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
  // No session on a fallback: the index is empty, and a start must still read only that prefix.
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

  // As an instance that moved the session onto its fallback before the index existed left it: the
  // record, and no index key. The marker is cleared too, so the next start is the one that backfills.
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

    // The first run wrote the index entry from the record; the second did nothing.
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

  // A session the old code left on Claude, and an instance whose one-time backfill has already run:
  // nothing will scan its record again, so the migration itself has to index it.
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

  // Reading its metadata migrates the old field, and writes the index with the record it makes.
  expect(
    (await call(`/sessions/${id}/settings`, "PUT", { workerThinkingLevel: "high" })).status,
  ).toBe(200);

  const migrated = await storedMetadata(id);

  expect(migrated?.fallback).toMatchObject({ from: "gpt-6-sol", to: "claude-opus-5-5" });

  const indexed = await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) =>
    state.storage.get<number>(`fallback-return:${conversation}`),
  );

  expect(indexed).toBe(migrated?.fallback?.returnAt);

  // No message: the alarm returns it, so a migrated session doesn't sit on the fallback either.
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

  // A key left behind with no record to return: nothing to move, and nothing to keep re-arming.
  const conversation = await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const cid = (await state.storage.get<ConversationId>(`session:${id}`))!;

    await state.storage.put(`fallback-return:${cid}`, Date.now() - 1_000);

    return cid;
  });

  // A fresh object rebuilds the table from the key, as a start after an eviction does.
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
