import { env } from "cloudflare:workers";
import {
  reset,
  runInDurableObject,
  runDurableObjectAlarm,
  abortAllDurableObjects,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import { mockFetch } from "./titles";
import { sessionObjectName } from "../src/session-home";

/**
 * A session object: one `Agent` Durable Object per session, named `session-<public id>`, hosting one
 * adopted conversation. Nothing is wired up in production yet — no spawn path, route or setting
 * moves a session — so these tests drive the object directly and prove that a second `Agent` can
 * host a session, and that it does none of `owner`'s global work.
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** An OpenAI catalogue model, so the fake provider's Responses request is used. */
const MODEL = "gpt-6-luna";

/** A Codex Responses SSE stream answering `text`, as the fake provider answers. */
function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_session",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    { type: "response.created", response: { id: "resp_session", status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_session",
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

const owner = () => env.AGENT.getByName("owner");

/** A session object whose public ID this test minted, as `owner` would. */
function spawned(publicId: string = crypto.randomUUID()) {
  return { publicId, stub: env.AGENT.getByName(sessionObjectName(publicId)) };
}

/** The conversations one object's own Pi storage holds. */
function conversations(stub: DurableObjectStub) {
  return runInDurableObject(stub, async (agent) => {
    const page = await agent["harness"].commit(
      (tx) => tx.scanConversations({}, 10),
      BACKGROUND_CONTEXT,
    );

    return page.items.map((record) => String(record.id));
  });
}

/** This object's key-value storage: settings, metadata, migration flags and its adoption record. */
function keys(stub: DurableObjectStub) {
  return runInDurableObject(stub, async (_, state) => [...(await state.storage.list()).keys()]);
}

/** One row of a query against this object's SQLite, for the list tables `owner` maintains. */
function row(stub: DurableObjectStub, query: string) {
  return runInDurableObject(stub, (_, state) => ({ ...state.storage.sql.exec(query).one() }));
}

/** The transcript `stub` serves for `id`, as text: the session object's own view of its session. */
async function transcriptOf(stub: DurableObjectStub, id: string) {
  return JSON.stringify(await stub.transcript(id));
}

beforeEach(async () => {
  await reset();

  // The owner is the only object with a credential: a session object reaches it through
  // OwnerServices, never by keeping a copy.
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      // Outlives the test, so no OAuth refresh (which would need a write) is attempted.
      expires: Date.now() + 30 * 86_400_000,
    });
  });
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("starts a session object with none of the control plane's global work", async () => {
  const { publicId, stub } = spawned();

  // Initialising it at all is the first proof: `Harness.open` on a named object with no storage of
  // its own works, and it hosts no conversation until it adopts one.
  expect(
    await runInDurableObject(stub, async (agent, state) => ({
      harness: agent["harness"] !== undefined,
      adopted: agent["adopted"] ?? null,
      alarm: await state.storage.getAlarm(),
    })),
  ).toEqual({ harness: true, adopted: null, alarm: null });
  expect(await conversations(stub)).toEqual([]);

  // Nothing global ran: no migration flag, no chief, no settings, no draft-watch mark, no home.
  expect(await keys(stub)).toEqual([]);

  // No list rows and no fill state: the tables exist, but nothing filled or marked them.
  expect(await row(stub, "SELECT COUNT(*) AS n FROM session_list")).toEqual({ n: 0 });
  expect(await row(stub, "SELECT COUNT(*) AS n FROM session_list_dirty")).toEqual({ n: 0 });
  expect(await row(stub, "SELECT COUNT(*) AS n FROM session_list_meta")).toEqual({ n: 0 });

  // No alarm: an empty object has no harness wake yet, and arms none of `owner`'s sweeps.
  expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBe(null);

  // The review automation is `owner`'s: a session object has no automations to migrate or list.
  await expect(stub.automationsList()).rejects.toThrow("owner only");
  expect(await keys(stub)).not.toContain("migration:review-automation");

  // Global entry points fail loudly rather than half-serving an object that hosts no list.
  await expect(stub.createSession({})).rejects.toThrow("owner only");
  await expect(stub.sessions()).rejects.toThrow("owner only");
  await expect(stub.homeOf(publicId)).rejects.toThrow("owner only");
});

it("adopts exactly one conversation, idempotent on its spawn key", async () => {
  const { publicId, stub } = spawned();
  const spawnKey = crypto.randomUUID();

  const adopted = await stub.adopt({ publicId, spawnKey, model: MODEL });

  expect(adopted).toEqual({ publicId, conversationId: expect.any(String) });
  expect(await conversations(stub)).toHaveLength(1);

  // The completed record, and only that: the intent written before the conversation is gone.
  expect(
    await runInDurableObject(stub, (_, state) => state.storage.get("session-home:adopted")),
  ).toEqual({ publicId, spawnKey, conversation: Number(adopted.conversationId) });
  expect(
    await runInDurableObject(stub, (_, state) => state.storage.get("session-home:adopting")),
  ).toBeUndefined();

  // The control plane retried the spawn: the same answer, and still one conversation.
  expect(await stub.adopt({ publicId, spawnKey, model: MODEL })).toEqual(adopted);
  expect(await conversations(stub)).toHaveLength(1);

  // Another spawn never fits in the same object.
  expect(await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL })).toEqual({
    error: `This object already hosts ${publicId}`,
  });
  expect(await conversations(stub)).toHaveLength(1);

  // Evicted and restarted, it still knows which conversation is its own.
  await abortAllDurableObjects();

  expect(await runInDurableObject(stub, (agent) => agent["adopted"])).toEqual({
    publicId,
    spawnKey,
    conversation: Number(adopted.conversationId),
  });
  expect(await stub.adopt({ publicId, spawnKey, model: MODEL })).toEqual(adopted);
  expect(await conversations(stub)).toHaveLength(1);

  // Only a session object adopts: `owner` hosts no adopted session.
  await expect(
    owner().adopt({ publicId: crypto.randomUUID(), spawnKey, model: MODEL }),
  ).rejects.toThrow("session object only");
});

it("runs a prompt to a final answer on the owner's credential, keeping no secret of its own", async () => {
  const sent: string[] = [];
  const model = mockFetch(async (input, init) => {
    const headers = init?.headers ?? (input instanceof Request ? input.headers : new Headers());

    sent.push(JSON.stringify(headers));

    return answer("Hello from the session object");
  });

  const { publicId, stub } = spawned();

  await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });

  expect(await stub.prompt(publicId, "Say hello", crypto.randomUUID())).toMatchObject({
    submissionId: expect.any(Number),
  });

  // The credential the fake provider was handed is the owner's, read through OwnerServices.
  await expect.poll(() => sent.some((headers) => headers.includes(access)), { timeout: 8000 }).toBe(true);

  // The run reaches a final answer, and the session object serves its own transcript.
  await expect.poll(() => transcriptOf(stub, publicId), { timeout: 8000 }).toContain(
    "Hello from the session object",
  );

  // Lending is not copying: the object holds its adoption record and no credential.
  const stored = await keys(stub);

  expect(stored).toEqual(expect.arrayContaining(["session-home:adopted"]));
  expect(stored.filter((key) => key.startsWith("credential:"))).toEqual([]);
  expect(
    (
      await runInDurableObject(stub, (_, state) => state.storage.list({ prefix: "credential:" }))
    ).size,
  ).toBe(0);
});

it("resumes its harness from its own alarm after an eviction mid-run", async () => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });

  let answered = false;
  const model = mockFetch(async () => {
    // The first request hangs until the object is evicted; the request after the restart answers.
    if (!answered) {
      await blocked;
      answered = true;
    }

    return answer("Answered after the restart");
  });

  const { publicId, stub } = spawned();

  await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });
  await stub.prompt(publicId, "Say hello", crypto.randomUUID());

  // A request is in flight and the object has armed its own harness wake.
  await expect.poll(() => model.mock.calls.length, { timeout: 8000 }).toBeGreaterThan(0);
  expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBeTypeOf(
    "number",
  );

  // Evicted with the request in flight: the wake survives in the alarm, and firing it resumes the
  // task in this object — no `owner` is involved in either.
  await abortAllDurableObjects();
  release();
  await runDurableObjectAlarm(stub);

  await expect.poll(() => transcriptOf(stub, publicId), { timeout: 8000 }).toContain(
    "Answered after the restart",
  );
});

it("answers which object hosts a public session ID, and nothing else", async () => {
  const publicId = crypto.randomUUID();

  expect(await owner().homeOf(publicId)).toBeUndefined();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(`home:${publicId}`, sessionObjectName(publicId)),
  );

  expect(await owner().homeOf(publicId)).toBe(sessionObjectName(publicId));
  expect(await owner().homeOf(crypto.randomUUID())).toBeUndefined();
});

it("gives two objects colliding conversation IDs, so only the public ID names a session", async () => {
  const model = mockFetch(() => answer("Noted"));

  // `owner`'s first session and a session object's adopted session both start at conversation 1:
  // the library's ids are per-storage integers, so one object's local ID names a different
  // conversation in the other.
  const created = await owner().createSession({});
  const ownerConversation = await runInDurableObject(owner(), (_, state) =>
    state.storage.get<ConversationId>(`session:${"id" in created ? created.id : ""}`),
  );

  const { publicId, stub } = spawned();

  await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });

  const adoptedConversation = await runInDurableObject(stub, (agent) =>
    String(agent["adopted"]?.conversation),
  );

  expect(String(ownerConversation)).toBe(adoptedConversation);

  // Asked about that ID, `owner` answers about its own conversation. The run in the session object
  // is not a task here, and its idle wait says nothing about the other object: reading, waiting on
  // and stopping a session across objects needs explicit plumbing.
  await stub.prompt(publicId, "Start a run", crypto.randomUUID());
  await expect.poll(() => model.mock.calls.length, { timeout: 8000 }).toBeGreaterThan(0);

  expect(
    await runInDurableObject(owner(), async (agent) => {
      const harness = agent["harness"];
      const conversation = await harness.conversation(
        ownerConversation as ConversationId,
        BACKGROUND_CONTEXT,
      );
      const task = await harness.getTask(1 as TaskId, BACKGROUND_CONTEXT);

      // Resolves at once: `owner` has no run of its own to wait for.
      await harness.waitForIdle(BACKGROUND_CONTEXT);

      return { conversation: conversation !== undefined, task: task === undefined };
    }),
  ).toEqual({ conversation: true, task: true });

  // The session object's own view does see the conversation and its prompt.
  expect(await transcriptOf(stub, publicId)).toContain("Start a run");
});
