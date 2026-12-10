import { env } from "cloudflare:workers";
import {
  reset,
  runInDurableObject,
  runDurableObjectAlarm,
  abortAllDurableObjects,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import { attachmentPath } from "../src/attachment-files";
import { mockFetch } from "./titles";
import { sessionObjectName } from "../src/session-home";
import { OwnerInputDoc } from "../src/automation-tool";
import { ConversationWorkspace, workspaceConfig } from "../src/workspace";
import type { Agent } from "../src/agent";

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
    {
      type: "response.created",
      response: { id: "resp_session", status: "in_progress", output: [] },
    },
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

/** A Codex Responses SSE stream calling `name` with `args`, as the fake provider answers. */
function toolCall(name: string, args: Record<string, string>) {
  const call = {
    type: "function_call",
    id: `fc_${name}`,
    call_id: `call_${name}`,
    name,
    arguments: JSON.stringify(args),
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_session", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item: call },
    {
      type: "response.completed",
      response: {
        id: "resp_session",
        status: "completed",
        output: [call],
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      },
    },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

/** A sandbox error, as Sandbox Files raises it. */
function fileError(code: string, operation: string, path: string) {
  return Object.assign(new Error(`${code}: ${path}`), {
    name: "SandboxFileError",
    code,
    operation,
    path,
    detail: code,
  });
}

/**
 * The container filesystem of one sandbox, in memory (as test/files.test.ts and
 * test/file-tools.test.ts do): the Sandbox Durable Object is real, only the container is simulated.
 */
function memoryFiles() {
  const files = new Map<string, Uint8Array>();
  const directories = new Set(["/", "/workspace"]);
  const parent = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

  return {
    files,
    stat: async (path: string) => {
      const file = files.get(path);

      if (file) return { type: "file", size: BigInt(file.byteLength) };

      if (directories.has(path)) return { type: "directory", size: 4096n };

      throw fileError("ENOENT", "stat", path);
    },
    readFile: async (path: string) => {
      const file = files.get(path);

      if (!file) throw fileError("ENOENT", "readFile", path);

      return new Response(file);
    },
    writeFile: async (path: string, content: string | ReadableStream<Uint8Array>) => {
      if (!directories.has(parent(path))) throw fileError("ENOENT", "writeFile", path);

      files.set(path, new Uint8Array(await new Response(content).arrayBuffer()));
    },
    mkdir: async (path: string) => {
      directories.add(path);
    },
    readdir: async (path: string) => {
      const names = new Set<string>();

      for (const file of files.keys())
        if (parent(file) === path) names.add(file.slice(path === "/" ? 1 : path.length + 1));

      return { entries: [...names].map((name) => ({ name, type: "file" as const })) };
    },
    exists: async (path: string) => files.has(path) || directories.has(path),
    rm: async (path: string) => {
      files.delete(path);
    },
  };
}

/** The sandbox an object uses, with its container filesystem replaced by `filesystem`. */
async function sandboxFiles(name: string, filesystem: ReturnType<typeof memoryFiles>) {
  await runInDurableObject(env.SANDBOX.getByName(name), async (instance) => {
    Object.assign(instance, { files: () => Effect.succeed(filesystem) });
  });
}

/** The SHA-256 hex digest of a file's bytes, as attachments name their directory. */
async function digest(data: Uint8Array) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", data))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** The child-session tools an adopted conversation must not be offered (agent.ts CHILD_TOOLS). */
const CHILD_TOOLS: ReadonlySet<string> = new Set([
  "spawn_task",
  "send_to_session",
  "task_status",
  "cancel_task",
  "list_children",
]);

const owner = () => env.AGENT.getByName("owner");

/** A session object whose public ID this test minted, as `owner` would. */
function spawned(publicId: string = crypto.randomUUID()) {
  const name = sessionObjectName(publicId);

  return { publicId, name, stub: env.AGENT.getByName(name) };
}

/**
 * Queue an input in the session object's own conversation, as a scheduled prompt, a report or an
 * older web app does: a follow-up for the next turn, or a steer for the next step boundary.
 */
function queueHere(name: string, content: string, ownerInput = false) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error("the session object adopted no conversation");

    const conversation = await agent["harness"].conversation(
      adopted.conversation,
      BACKGROUND_CONTEXT,
    );

    if (conversation === undefined) throw new Error("the adopted conversation is gone");

    return await conversation.commit(async (tx) => {
      const submission = await conversation.submit(tx, {
        type: "input",
        content,
        requestId: crypto.randomUUID(),
        whenBusy: "followUp",
      });

      if (ownerInput)
        (await tx.doc(OwnerInputDoc, adopted.conversation)).submissions.push(submission);

      return submission;
    }, BACKGROUND_CONTEXT);
  });
}

/**
 * Record a checkout in the object's own conversation, as `begin` does for a spawn. `sharedWith` is
 * the session whose sandbox it lives in: what a worker spawned without isolation gets.
 */
function checkout(name: string, publicId: string, sharedWith?: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error("the session object adopted no conversation");

    await agent["harness"].commit(async (tx) => {
      const state = await tx.doc(ConversationWorkspace, adopted.conversation);

      state.config = workspaceConfig({ repository: "octocat/project" }, publicId);

      if (sharedWith !== undefined) state.sharedWith = sharedWith;
    }, BACKGROUND_CONTEXT);
  });
}

/** The conversations one object's own Pi storage holds. */
function conversations(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const page = await agent["harness"].commit(
      (tx) => tx.scanConversations({}, 10),
      BACKGROUND_CONTEXT,
    );

    return page.items.map((record) => String(record.id));
  });
}

/** The conversations one object's storage holds, in SQL, through the same store Pi reads. */
function stored(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get(key));
}

/** This object's key-value storage: settings, metadata, migration flags and its adoption record. */
function keys(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);
}

/** One row of a query against this object's SQLite, for the list tables `owner` maintains. */
function row(name: string, query: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => ({
    ...state.storage.sql.exec(query).one(),
  }));
}

/**
 * The message a refused call gives, or undefined when it resolved. `expect(...).rejects` leaves an
 * unhandled rejection behind for a Durable Object RPC, which fails the whole run.
 */
async function refusal(call: Promise<unknown>) {
  try {
    await call;

    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** This object's own view of a session's transcript, as text. */
async function transcriptOf(stub: DurableObjectStub<Agent>, id: string) {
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
  const { publicId, name, stub } = spawned();

  // Initialising it at all is the first proof: `Harness.open` on a named object with no storage of
  // its own works, and it hosts no conversation until it adopts one.
  expect(
    await runInDurableObject(env.AGENT.getByName(name), async (agent, state) => ({
      harness: agent["harness"] !== undefined,
      adopted: agent["adopted"] ?? null,
      alarm: await state.storage.getAlarm(),
    })),
  ).toEqual({ harness: true, adopted: null, alarm: null });
  expect(await conversations(name)).toEqual([]);

  // Nothing global ran: no migration flag, no chief, no settings, no draft-watch mark, no home.
  // The rows meter (`rows-meter.ts`) is in every object, whatever its role, but it writes only
  // when it flushes — from a statement a minute after the window opened, or from an alarm — so an
  // idle object writes nothing at all and leaves its key-value storage empty.
  expect(await keys(name)).toEqual([]);

  // No list rows and no fill state: the tables exist, but nothing filled or marked them.
  expect(await row(name, "SELECT COUNT(*) AS n FROM session_list")).toEqual({ n: 0 });
  expect(await row(name, "SELECT COUNT(*) AS n FROM session_list_dirty")).toEqual({ n: 0 });
  expect(await row(name, "SELECT COUNT(*) AS n FROM session_list_meta")).toEqual({ n: 0 });

  // The review automation is `owner`'s: a session object has no automations to migrate or list.
  expect(await refusal(stub.automationsList())).toContain("owner only");
  expect(await keys(name)).not.toContain("migration:review-automation");

  // Global entry points fail loudly rather than half-serving an object that hosts no list.
  expect(await refusal(stub.createSession({}))).toContain("owner only");
  expect(await refusal(stub.sessions())).toContain("owner only");
  expect(await refusal(stub.homeOf(publicId))).toContain("owner only");
  // The debug route asks `owner` about the control plane's rows; a session object is not it.
  expect(await refusal(stub.rowsReport(1))).toContain("owner only");
});

it("adopts exactly one conversation, idempotent on its spawn key", async () => {
  const { publicId, name, stub } = spawned();
  const spawnKey = crypto.randomUUID();

  const adopted = await stub.adopt({ publicId, spawnKey, model: MODEL });

  expect(adopted).toEqual({ publicId, conversationId: expect.any(String) });
  expect(await conversations(name)).toHaveLength(1);

  // The completed record, and only that: the intent written before the conversation is gone.
  expect(await stored(name, "session-home:adopted")).toEqual({
    publicId,
    spawnKey,
    conversation: Number(adopted.conversationId),
  });
  expect(await stored(name, "session-home:adopting")).toBeUndefined();

  // The control plane retried the spawn: the same answer, and still one conversation.
  expect(await stub.adopt({ publicId, spawnKey, model: MODEL })).toEqual(adopted);
  expect(await conversations(name)).toHaveLength(1);

  // Another spawn never fits in the same object.
  expect(await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL })).toEqual({
    error: `This object already hosts ${publicId}`,
  });
  expect(await conversations(name)).toHaveLength(1);

  // Two concurrent spawns in a fresh object are serialised: one creates the conversation, the
  // other finds the record and is refused, so the object still holds exactly one.
  const other = spawned();

  const [first, second] = await Promise.all([
    other.stub.adopt({ publicId: other.publicId, spawnKey: crypto.randomUUID(), model: MODEL }),
    other.stub.adopt({ publicId: other.publicId, spawnKey: crypto.randomUUID(), model: MODEL }),
  ]);

  expect([first, second].filter((result) => "conversationId" in result)).toHaveLength(1);
  expect([first, second].filter((result) => "error" in result)).toHaveLength(1);
  expect(await conversations(other.name)).toHaveLength(1);

  // Evicted and restarted, it still knows which conversation is its own: the record is durable.
  await abortAllDurableObjects();

  const restarted = env.AGENT.getByName(name);

  expect(await runInDurableObject(restarted, (agent) => agent["adopted"])).toEqual({
    publicId,
    spawnKey,
    conversation: Number(adopted.conversationId),
  });
  expect(await restarted.adopt({ publicId, spawnKey, model: MODEL })).toEqual(adopted);
  expect(await conversations(name)).toHaveLength(1);

  // Only a session object adopts: `owner` hosts no adopted session.
  expect(
    await refusal(owner().adopt({ publicId: crypto.randomUUID(), spawnKey, model: MODEL })),
  ).toContain("session object only");
}, 20_000);

it("runs a prompt to a final answer on the owner's credential, keeping no secret of its own", async () => {
  const sent: string[] = [];

  const model = mockFetch(async (input, init) => {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );

    sent.push(JSON.stringify([...headers]));

    return answer("Hello from the session object");
  });

  const { publicId, name, stub } = spawned();

  await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });

  expect(await stub.prompt(publicId, "Say hello", crypto.randomUUID())).toMatchObject({
    submissionId: expect.any(Number),
  });

  // The credential the fake provider was handed is the owner's, read through OwnerServices.
  await expect
    .poll(() => sent.some((headers) => headers.includes(access)), { timeout: 8000 })
    .toBe(true);
  expect(model).toHaveBeenCalled();

  // The run reaches a final answer, and the session object serves its own transcript.
  await expect
    .poll(() => transcriptOf(stub, publicId), { timeout: 8000 })
    .toContain("Hello from the session object");

  // The list is `owner`'s: an adoption and a prompt write no row, dirty mark or fill state, while
  // the conversation metadata a session object keeps for itself is there.
  expect(await row(name, "SELECT COUNT(*) AS n FROM session_list")).toEqual({ n: 0 });
  expect(await row(name, "SELECT COUNT(*) AS n FROM session_list_dirty")).toEqual({ n: 0 });
  expect(await row(name, "SELECT COUNT(*) AS n FROM session_list_meta")).toEqual({ n: 0 });
  expect((await keys(name)).some((key) => key.startsWith("session-meta:"))).toBe(true);

  // Lending is not copying: the object holds its adoption record and no credential.
  const kept = await keys(name);

  expect(kept).toEqual(expect.arrayContaining(["session-home:adopted"]));
  expect(kept.filter((key) => key.startsWith("credential:"))).toEqual([]);
  expect(
    (
      await runInDurableObject(env.AGENT.getByName(name), (_, state) =>
        state.storage.list({ prefix: "credential:" }),
      )
    ).size,
  ).toBe(0);
}, 20_000);

it("offers an adopted session only the report tool, and refuses the child registry", async () => {
  const { publicId, name, stub } = spawned();

  await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });

  // The conversation still has the tools a session works with. Of the child tools it keeps exactly
  // one: send_to_session, which reports to the parent that spawned it. Spawning or addressing any
  // other session would create a second conversation here and link it by a local ID.
  const tools = await runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const conversation = agent["adopted"]?.conversation;

    if (conversation === undefined) throw new Error("the session object adopted no conversation");

    return (await agent["harness"].snapshot(AgentDoc, conversation, BACKGROUND_CONTEXT))?.tools;
  });

  const offered: readonly string[] = Array.isArray(tools) ? tools : (tools?.remove ?? []);

  expect(offered).toEqual(expect.arrayContaining(["shell", "read_file", "send_to_session"]));
  expect(offered.filter((tool) => CHILD_TOOLS.has(tool))).toEqual(["send_to_session"]);

  // The RPC boundary refuses too, so no route or retry can open the child registry here.
  expect(
    await refusal(stub.spawnChild(publicId, { content: "Do it", requestId: crypto.randomUUID() })),
  ).toContain("owner only");
  expect(await refusal(stub.children(publicId))).toContain("owner only");

  // And the shared spawn boundary itself refuses, so a replayed or checkpointed tool call cannot
  // create a second conversation in this object either.
  const refused = await runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error("the session object adopted no conversation");

    return Effect.runPromise(
      agent["coordination"].spawn(adopted.conversation, {
        prompt: "Do it",
        requestId: crypto.randomUUID(),
      }),
    );
  });

  expect(refused).toMatchObject({ ok: false, error: expect.stringContaining("cannot spawn") });
  expect(await conversations(name)).toHaveLength(1);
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

  const { publicId, name, stub } = spawned();

  await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });
  await stub.prompt(publicId, "Say hello", crypto.randomUUID());

  // A request is in flight and the object has armed its own harness wake.
  await expect.poll(() => model.mock.calls.length, { timeout: 8000 }).toBeGreaterThan(0);
  expect(
    await runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.getAlarm()),
  ).toBeTypeOf("number");

  // Evicted with the request in flight: the wake survives in the alarm, and firing it resumes the
  // task in this object — no `owner` is involved in either.
  await abortAllDurableObjects();
  release();

  const restarted = env.AGENT.getByName(name);

  await runDurableObjectAlarm(restarted);

  await expect
    .poll(() => transcriptOf(restarted, publicId), { timeout: 8000 })
    .toContain("Answered after the restart");
}, 20_000);

it("serves the queue, the scheduler, the wait and the workspace from its own conversation", async () => {
  // A turn is held open, so what is queued below waits in this object's own inbox rather than
  // starting turns of its own.
  let release!: () => void;

  const held = new Promise<void>((resolve) => {
    release = resolve;
  });

  const model = mockFetch(async () => {
    await held;

    return answer("Done");
  });

  const { publicId, name, stub } = spawned();

  await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });
  await stub.prompt(publicId, "Start the turn", crypto.randomUUID());
  await expect.poll(() => model.mock.calls.length, { timeout: 8000 }).toBeGreaterThan(0);

  // The queue: the inbox of this object's own conversation, changed through its own handlers.
  // Nothing here names a conversation in `owner`.
  const followUp = await queueHere(name, "A queued follow-up");
  const typed = await queueHere(name, "Typed by the owner", true);
  const dropped = await queueHere(name, "Dropped by the owner", true);
  const steered = await queueHere(name, "A steer");

  // Only what the owner typed can be taken back into the composer, and taking it back withdraws
  // it from the queue.
  expect(await stub.editQueued(publicId, followUp)).toEqual({
    error: "Only text you typed can be edited; delete it instead",
  });
  expect(await stub.editQueued(publicId, typed)).toEqual({ content: "Typed by the owner" });
  expect(await stub.withdrawQueued(publicId, typed)).toEqual({
    error: "This message is no longer queued",
  });
  expect(await stub.withdrawQueued(publicId, dropped)).toEqual({ state: "withdrawn" });

  // Every queued follow-up, each exactly once.
  expect(await stub.reorderQueue(publicId, [steered, followUp])).toEqual({ state: "reordered" });
  expect(await stub.reorderQueue(publicId, [999])).toEqual({
    error: "The queue changed. Try again.",
  });

  // Steered last: the message leaves the follow-up slots, so the queue it names is now just one.
  expect(await stub.steerQueued(publicId, steered)).toEqual({ state: "steering" });
  expect(await stub.reorderQueue(publicId, [followUp])).toEqual({ state: "reordered" });

  // The held turn ends and delivers them, which leaves the object idle for the rest of the test.
  release();
  await expect.poll(() => transcriptOf(stub, publicId), { timeout: 8000 }).toContain("Done");

  // The scheduler: the object's own pending doc, and its own alarm to wake for it.
  expect(await stub.scheduledPrompts(publicId)).toEqual({ now: expect.any(String), scheduled: [] });

  const at = new Date(Date.now() + 90 * 60_000).toISOString();

  const created = await stub.schedulePrompt(publicId, {
    content: "Send this later",
    at,
    requestId: crypto.randomUUID(),
  });

  const scheduleId = created !== undefined && "id" in created ? created.id : undefined;

  if (scheduleId === undefined)
    throw new Error(`scheduling was refused: ${JSON.stringify(created)}`);

  expect(await stub.scheduledPrompts(publicId)).toMatchObject({
    scheduled: [{ id: scheduleId, prompt: "Send this later", source: "owner" }],
  });
  expect(await stub.cancelScheduledPrompt(publicId, scheduleId)).toEqual({
    id: scheduleId,
    state: "cancelled",
  });
  expect(await stub.scheduledPrompts(publicId)).toMatchObject({ scheduled: [] });

  // The CI wait: this session's own registration (none yet), and its own cancel.
  expect(await stub.ciWait(publicId)).toEqual({ wait: null });
  expect(await stub.cancelCiWait(publicId)).toEqual({
    error: "No background wait is registered for this session.",
  });

  // The workspace: the object's own checkout doc and its own sandbox.
  expect(await stub.workspace(publicId, { action: "status" })).toEqual({
    error: "Select a repository using workspace checkout first",
  });

  const conversation = await runInDurableObject(stub, (agent) =>
    String(agent["adopted"]?.conversation),
  );

  // Two objects' conversation ids collide, their sandboxes must not: the public id names this
  // session's sandbox, so the action reads the setup recorded there and never the local id's.
  await runInDurableObject(env.SANDBOX.getByName(publicId), (_, state) =>
    state.storage.put("workspace:setup", { sandbox: "public" }),
  );
  await runInDurableObject(env.SANDBOX.getByName(conversation), (_, state) =>
    state.storage.put("workspace:setup", { sandbox: "local" }),
  );
  await checkout(name, publicId);

  expect(await stub.workspace(publicId, { action: "diagnostics" })).toMatchObject({
    setup: { sandbox: "public" },
  });

  // The repository enrolment is `owner`'s GitHub App data, not this session's: the object holds no
  // App record and asks the control plane, which answers from its own. A local read would answer
  // "Connect a GitHub App first" instead of the (empty) enrolment it has.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("github:connected", {
      app: { id: 1, slug: "dolly-test", pem: "pem", owner: { login: "octocat" } },
    }),
  );

  expect(await stub.workspace(publicId, { action: "repositories" })).toEqual({
    repositories: [],
    primary: "octocat/project",
    active: "octocat/project",
    attached: [],
  });
  expect((await keys(name)).filter((key) => key.startsWith("github:"))).toEqual([]);

  // Any other id is not found: a session object answers for the one conversation it adopted (its
  // public id or that id), never for a conversation of `owner`'s that shares a number with it.
  const other = crypto.randomUUID();

  expect(await stub.steerQueued(other, followUp)).toBeUndefined();
  expect(await stub.withdrawQueued(other, followUp)).toBeUndefined();
  expect(await stub.editQueued(other, followUp)).toBeUndefined();
  expect(await stub.reorderQueue(other, [])).toBeUndefined();
  expect(await stub.scheduledPrompts(other)).toBeUndefined();
  expect(
    await stub.schedulePrompt(other, {
      content: "Never",
      at,
      requestId: crypto.randomUUID(),
    }),
  ).toBeUndefined();
  expect(await stub.cancelScheduledPrompt(other, scheduleId)).toBeUndefined();
  expect(await stub.ciWait(other)).toBeUndefined();
  expect(await stub.cancelCiWait(other)).toBeUndefined();
  expect(await stub.workspace(other, { action: "status" })).toEqual({ error: "Session not found" });
}, 30_000);

it("refuses the workspace actions a session object cannot do, before any sandbox work", async () => {
  const { publicId, name, stub } = spawned();

  await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });
  await checkout(name, publicId);

  // The GitHub App these read is `owner`'s and this object holds none of it: each answers plainly
  // rather than failing inside a repository lookup, or after a push for a pull request that could
  // not then be opened (so no branch is published here either).
  for (const input of [
    { action: "checkout", repository: "octocat/other" },
    { action: "attach", repository: "octocat/other" },
    { action: "open_pull_request", title: "Move the fixtures", body: "A body" },
  ] as const)
    expect(await stub.workspace(publicId, input), input.action).toEqual({
      error:
        "Changing the repository or opening a pull request is not available for this session yet",
    });

  // A checkout of its own is its sandbox to reset.
  expect(
    await stub.workspace(publicId, { action: "restart", discardUncheckpointed: true }),
  ).toMatchObject({ restarted: true });

  // A checkout it shares with another session lives in that session's sandbox (`sandboxFor`): a
  // restart here would destroy a container, and discard unsaved work, of a session that did not
  // ask. That session is the one to target.
  const parent = crypto.randomUUID();

  await checkout(name, publicId, parent);

  expect(
    await stub.workspace(publicId, { action: "restart", discardUncheckpointed: true }),
  ).toEqual({
    error:
      "This session works in another session's checkout; restart that session's workspace instead",
  });

  // Reading the shared checkout stays available: only resetting another session's sandbox does not.
  expect(await stub.workspace(publicId, { action: "diagnostics" })).toMatchObject({
    running: false,
  });
}, 30_000);

it("commits with the owner's git identity, not the checkout's default", async () => {
  // The App's bot user is resolved through GitHub's API; answer it with an id.
  mockFetch(async () => Response.json({ id: 7 }));

  const { publicId, name, stub } = spawned();

  await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });

  // The identity is `owner`'s to compute: a session object holds no App record, so it cannot answer
  // for itself.
  expect(await refusal(stub.gitIdentityEnv())).toContain("owner only");

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("github:connected", {
      app: { id: 1, slug: "dolly-test", pem: "pem", owner: { login: "octocat" } },
    }),
  );

  // A commit made here is authored and committed by the installed App's bot, as one made in
  // `owner` is, rather than falling back to the checkout's `Dolly <dolly@users.noreply.github.com>`.
  // This is the environment a sandbox command in this object is handed.
  expect(await runInDurableObject(stub, (agent) => agent["agentGitEnv"]())).toMatchObject({
    GIT_AUTHOR_NAME: "dolly-test[bot]",
    GIT_AUTHOR_EMAIL: "7+dolly-test[bot]@users.noreply.github.com",
    GIT_COMMITTER_NAME: "dolly-test[bot]",
    GIT_COMMITTER_EMAIL: "7+dolly-test[bot]@users.noreply.github.com",
  });

  // Lending, not copying: the App configuration stays in `owner`'s storage.
  expect((await keys(name)).filter((key) => key.startsWith("github:"))).toEqual([]);
}, 30_000);

it("stages and reads an attachment in the session's own sandbox, not one named by the local ID", async () => {
  // A session in `owner` shares the adopted conversation's local ID: both objects count from the
  // same reserved root, so the sandbox name has to be the public ID, not that integer.
  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error("owner could not create a session");

  const ownerConversation = await runInDurableObject(owner(), (_, state) =>
    state.storage.get<ConversationId>(`session:${created.id}`),
  );

  if (ownerConversation === undefined) throw new Error("owner's session has no conversation");

  const { publicId, name, stub } = spawned();
  const adopted = await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });

  if (!("conversationId" in adopted)) throw new Error("the session object adopted nothing");

  expect(adopted.conversationId).toBe(String(ownerConversation));

  // Each sandbox gets its own in-memory container filesystem, so a file can only be in one of them.
  const ownerFiles = memoryFiles();
  const sessionFiles = memoryFiles();

  await sandboxFiles(String(ownerConversation), ownerFiles);
  await sandboxFiles(publicId, sessionFiles);

  const csv = new TextEncoder().encode("region,revenue\nemea,42\napac,17\n");
  const path = attachmentPath(await digest(csv), "usage.csv");
  const requests: string[] = [];

  mockFetch(async (_, init) => {
    requests.push(await new Response(init?.body).text());

    // The turn's first tool reads the attachment at the path the prompt's note gave it.
    return requests.length === 1 ? toolCall("read_file", { path }) : answer("Read the files");
  });

  await stub.prompt(
    publicId,
    "Which region grew most?",
    crypto.randomUUID(),
    [],
    [],
    [{ name: "usage.csv", data: btoa(String.fromCharCode(...csv)) }],
  );

  // The read found the file the prompt staged: staging and the file tools agree on one sandbox.
  await expect.poll(() => transcriptOf(stub, publicId), { timeout: 10_000 }).toContain("emea,42");
  expect(sessionFiles.files.get(path)).toEqual(csv);

  // `owner`'s session of the same local ID never saw it.
  expect(ownerFiles.files.size).toBe(0);
  expect(await refusal(env.SANDBOX.getByName(String(ownerConversation)).readFile(path))).toContain(
    "ENOENT",
  );

  // The prompt's note names the attachment, and the model never receives its bytes.
  expect(requests[0]).toContain(`usage.csv (${csv.length} bytes): ${path}`);
  expect(requests[0]).not.toContain("emea,42");
  expect(await conversations(name)).toHaveLength(1);
}, 20_000);

it("redacts a transcript it serves against the owner's secrets", async () => {
  // The owner's stored refresh token: `redact()` masks it only when the secret list reaches the
  // serializer, and a session object holds no credential of its own.
  mockFetch(async () => answer("The token is test-refresh, as stored."));

  const { publicId, stub } = spawned();

  await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });
  await stub.prompt(publicId, "What is the token?", crypto.randomUUID());

  // Both conditions on the same served text: a transcript carrying the marker *and* the raw token
  // must fail, which a polled matcher result would not catch.
  await vi.waitFor(
    async () => {
      const served = await transcriptOf(stub, publicId);

      expect(served).toContain("[redacted]");
      expect(served).not.toContain("test-refresh");
    },
    { timeout: 8000 },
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
  const model = mockFetch(async () => answer("Noted"));

  // `owner`'s first session and a session object's adopted session both start at conversation 1:
  // the library's ids are per-storage integers, so one object's local ID names a different
  // conversation in the other.
  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error("owner could not create a session");

  const ownerConversation = await runInDurableObject(owner(), (_, state) =>
    state.storage.get<ConversationId>(`session:${created.id}`),
  );

  if (ownerConversation === undefined) throw new Error("owner's session has no conversation");

  const { publicId, name, stub } = spawned();
  const adopted = await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });

  expect(String(ownerConversation)).toBe("conversationId" in adopted ? adopted.conversationId : "");

  // Asked about that ID, `owner` answers about its own conversation. The run in the session object
  // is not a task here, and its idle wait says nothing about the other object: reading, waiting on
  // and stopping a session across objects needs explicit plumbing.
  await stub.prompt(publicId, "Start a run", crypto.randomUUID());
  await expect.poll(() => model.mock.calls.length, { timeout: 8000 }).toBeGreaterThan(0);

  expect(
    await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
      const harness = agent["harness"];

      const conversation = await harness.conversation(ownerConversation, BACKGROUND_CONTEXT);
      const inspection = await harness.inspect(BACKGROUND_CONTEXT);

      // Resolves at once: `owner`'s own scope is idle, whatever the session object is running.
      await harness.waitForIdle(BACKGROUND_CONTEXT);

      return { conversation: conversation !== undefined, tasks: inspection.tasks.length };
    }),
  ).toEqual({ conversation: true, tasks: 0 });

  // The session object's own view does see the conversation and its prompt.
  expect(await transcriptOf(stub, publicId)).toContain("Start a run");
  expect(await conversations(name)).toHaveLength(1);
});
