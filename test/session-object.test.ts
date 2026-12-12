import { createPrivateKey } from "node:crypto";
import { env } from "cloudflare:workers";
import {
  reset,
  runInDurableObject,
  runDurableObjectAlarm,
  abortAllDurableObjects,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import { attachmentPath } from "../src/attachment-files";
import { mockFetch } from "./titles";
import { mintPublicId, type PublicSessionId } from "../src/session-id";
import { sessionObjectNameOf } from "./session-id";
import { homeKey } from "../src/session-home";
import { remoteParentKey } from "../src/session-facts";
import { NOT_IN_A_SESSION } from "../src/owner-services";
import { sessionMetadataKey } from "../src/model-defaults";
import { AutomationRunDoc } from "../src/automations";
import { OwnerInputDoc } from "../src/automation-tool";
import { GitHubThreads } from "../src/github-inbox";
import { MCP_SETTINGS_READ_ONLY, type McpServerBinding, type McpServerEntry } from "../src/mcp";
import type { BorrowedMcpStore } from "../src/mcp-borrowed";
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

/** The repository the fake GitHub App is installed on. */
const repository = "example/project";

/** The ingress URL `owner` stores, which preview WebSocket tickets are routed through. */
const ingress = "https://ingress.example/hooks/github";

/** The App's webhook secret: `owner` keeps it, and a session object may only read it. */
const WEBHOOK_SECRET = "private-webhook-secret-at-least-32-characters";

const appKeys = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
);

if (!("privateKey" in appKeys)) throw new Error("Expected an RSA key pair");

const exportedKey = await crypto.subtle.exportKey("pkcs8", appKeys.privateKey);

if (!(exportedKey instanceof ArrayBuffer)) throw new Error("Expected PKCS8 bytes");

const pkcs8 = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...new Uint8Array(exportedKey)))}\n-----END PRIVATE KEY-----`;

/** The GitHub App `owner` would have saved: the key signs the JWTs a session object now mints. */
const app = {
  id: 42,
  slug: "dolly-test",
  pem: createPrivateKey(pkcs8).export({ type: "pkcs1", format: "pem" }).toString(),
  client_id: "client-id",
  webhook_secret: WEBHOOK_SECRET,
  owner: { login: "example" },
};

/** Write the App state `owner` holds after its connect flow, for the session object to borrow. */
function connectOwnerApp() {
  return runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      "github:connected": { app },
      "github:accounts": ["example"],
      "github:webhook": { secret: WEBHOOK_SECRET, senders: ["reviewer"] },
      "github:ingress": ingress,
      "github:repositories": [
        { fullName: repository, defaultBranch: "main", private: false, description: "Example" },
      ],
    }),
  );
}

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
function toolCall(name: string, args: Record<string, string>, id: string = name) {
  const call = {
    type: "function_call",
    id: `fc_${id}`,
    call_id: `call_${id}`,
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

/** The child tools a session uses to be a parent (coordination.ts): every one is offered here. */
const CHILD_TOOLS: ReadonlySet<string> = new Set([
  "spawn_task",
  "send_to_session",
  "task_status",
  "cancel_task",
  "list_children",
]);

const owner = () => env.AGENT.getByName("owner");

/**
 * Adopt a worker the way `owner` does: the adoption, and the parent `owner` records for it, since a
 * session object's MCP scope is resolved from that parent (`Agent.workerScope`). The default parent
 * is a web-started session with no automation run, so every server.
 */
async function adopt(stub: DurableObjectStub<Agent>, publicId: string, parent?: string) {
  const creator = parent ?? (await webParent());

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(remoteParentKey(publicId), creator),
  );

  return stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });
}

/** A web-started parent session in `owner`, whose worker inherits every MCP server. */
async function webParent(): Promise<string> {
  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error("owner could not create a parent session");

  return created.id;
}

/** A session object whose public ID this test minted, as `owner` would. */
function spawned(publicId: PublicSessionId = mintPublicId()) {
  const name = sessionObjectNameOf(publicId);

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
  // And about the control plane's storage: one object's file is measured in `owner` alone.
  expect(await refusal(stub.storageReport({}))).toContain("owner only");
  // The RPCs a session object sends `owner` (credentials, defaults, secrets, papercut writes)
  // refuse here in turn: only the control plane holds them.
  expect(await refusal(stub.ownerRefreshCredential("openai"))).toContain("owner only");
  expect(await refusal(stub.ownerSecrets())).toContain("owner only");
  expect(
    await refusal(
      stub.ownerPapercut({
        action: "log",
        worker: publicId,
        input: { kind: "error", source: "agent", message: "not here" },
      }),
    ),
  ).toContain("owner only");
});

it("adopts exactly one conversation, idempotent on its spawn key", async () => {
  const { publicId, name, stub } = spawned();
  const spawnKey = crypto.randomUUID();

  const adopted = await stub.adopt({ publicId, spawnKey, model: MODEL });

  if ("error" in adopted) throw new Error(adopted.error);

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

it("resolves its own public ID in any case, and only that one", async () => {
  const { publicId, stub } = spawned();

  await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });

  const lower = await stub.transcript(publicId);

  expect(lower).toBeDefined();
  // The same conversation, however the id was written: every comparison and stored key is canonical.
  expect(await stub.transcript(publicId.toUpperCase())).toBe(lower);
  // Anything that is not this session's id still names nothing here.
  expect(await stub.transcript(mintPublicId())).toBeUndefined();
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

  await adopt(stub, publicId);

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

it("offers an adopted session its own children, and records no second conversation here", async () => {
  const { publicId, name, stub } = spawned();

  // The feature is on, so the refusal below is the directory's and not the off switch's.
  await owner().setSessionObjects(true);

  await adopt(stub, publicId);

  // A session that lives in its own object is a parent like any other: the conversation has the
  // tools a session works with, including all five child tools, with their existing descriptions.
  const tools = await runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const conversation = agent["adopted"]?.conversation;

    if (conversation === undefined) throw new Error("the session object adopted no conversation");

    return (await agent["harness"].snapshot(AgentDoc, conversation, BACKGROUND_CONTEXT))?.tools;
  });

  const offered: readonly string[] = Array.isArray(tools) ? tools : (tools?.remove ?? []);

  expect(offered).toEqual(expect.arrayContaining(["shell", "read_file", "send_to_session"]));
  expect(offered.filter((tool) => CHILD_TOOLS.has(tool)).sort()).toEqual([...CHILD_TOOLS].sort());

  // The MCP tool works here on the state the object borrows from `owner`; the connections tool
  // writes `owner`'s servers and signs in, so it is still offered none of it.
  expect(offered).toContain("mcp");
  expect(offered).not.toContain("connections");

  // Its registry is its own: an adopted session lists no children, and answers here rather than
  // refusing (the registry lives in the object that hosts the parent).
  expect(await stub.children(publicId)).toMatchObject({ children: [], total: 0 });

  // A spawn still needs `owner` to have minted the session: this object was adopted by hand, so its
  // directory has no parent record and the create is refused rather than trusted. No conversation
  // is created here either way.
  expect(
    await stub.spawnChild(publicId, { content: "Do it", requestId: crypto.randomUUID() }),
  ).toMatchObject({ error: expect.stringContaining("does not live in an object of its own") });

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

  await adopt(stub, publicId);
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

it("checks out, attaches and opens a pull request with the App state owner lends it", async () => {
  await connectOwnerApp();

  // The GitHub half of these actions: the App signs its own JWTs from the borrowed snapshot and
  // takes an installation token for itself, as `owner` would.
  const creates: Array<{
    head?: string;
    base?: string;
    title?: string;
    body?: string;
    draft?: boolean;
  }> = [];

  mockFetch(async (input, init) => {
    const url = new URL(String(input));

    if (url.pathname === "/app/installations") return Response.json([{ id: 7 }]);

    if (url.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (url.pathname === "/app/installations/7/access_tokens")
      return Response.json({
        token: "installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (url.pathname.endsWith("/pulls") && init?.method === "POST") {
      creates.push(JSON.parse(String(init.body)));

      return Response.json({ number: 428, html_url: "https://example.test/pull/428" });
    }

    // The repository's default branch, and a private one so the public-write gate stays out of the
    // way of what this test is about.
    if (url.pathname.startsWith("/repos/"))
      return Response.json({ default_branch: "main", private: true });

    throw new Error(`unexpected GitHub request ${url.pathname}`);
  });

  const { publicId, name, stub } = spawned();

  await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });

  // The container is the only simulated boundary: it records the sandbox each action prepared and
  // the commands it would have run, and nothing reaches a real container.
  const prepared: string[] = [];
  const ran: Array<{ sandbox: string; command: string }> = [];

  await runInDurableObject(stub, (agent) => {
    // SAFETY: these actions call only prepareSettled() and run() on the sandbox stub.
    vi.spyOn(agent["env"].SANDBOX, "getByName").mockImplementation(
      (sandboxName: string) =>
        ({
          prepareSettled: async () => {
            prepared.push(sandboxName);

            return { prepared: { setup: { state: "ready", updatedAt: 0 } } };
          },
          run: async (command: string) => {
            ran.push({ sandbox: sandboxName, command });

            return { exitCode: 0, stdout: "", stderr: "" };
          },
        }) as never,
    );
  });

  // The branch is the session's public name, and the sandbox is the one this object owns: never the
  // adopted conversation's local id, which names `owner`'s sandbox of the same number.
  expect(await stub.workspace(publicId, { action: "checkout", repository })).toMatchObject({
    repository,
    branch: `dolly/session-${publicId}`,
    sandboxId: publicId,
  });

  expect(prepared).toEqual([publicId]);

  expect(
    await stub.workspace(publicId, { action: "attach", repository: "example/unique" }),
  ).toMatchObject({ repository: "example/unique", sandboxId: `${publicId}:repo:example/unique` });

  expect(prepared.at(-1)).toBe(`${publicId}:repo:example/unique`);

  await stub.workspace(publicId, { action: "checkout", repository });

  // Opening a pull request from this route stays refused for a session object, before its push: no
  // test exercises both halves over this route from one, and a caller is not left with a published
  // branch and no pull request. Nothing ran in a container.
  expect(
    await stub.workspace(publicId, { action: "open_pull_request", title: "Fix", body: "Details" }),
  ).toEqual({
    error:
      "Opening a pull request from this route is not available for this session yet; push the branch and open the pull request with the github tool",
  });
  expect(ran).toEqual([]);

  // The model's `workspace` tool calls `runWorkspace` directly rather than this route, and keeps
  // the action it has: both halves run, the push from this session's own sandbox and the pull
  // request from the borrowed App's installation token.
  expect(
    await runInDurableObject(stub, (agent) =>
      agent["runWorkspace"](agent["adopted"]!.conversation, {
        action: "open_pull_request",
        title: "Fix",
        body: "Details",
      }),
    ),
  ).toMatchObject({ ok: true, result: { kind: "pull_request", number: 428, draft: true } });

  expect(ran).toEqual([
    { sandbox: publicId, command: `git push origin HEAD:'refs/heads/dolly/session-${publicId}'` },
  ]);
  expect(creates).toEqual([
    {
      head: `dolly/session-${publicId}`,
      base: "main",
      title: "Fix",
      body: "Details",
      draft: true,
    },
  ]);

  // What a session object records for itself once a pull request is open: the link that lets it,
  // its parent and the chief change the draft state afterwards, and its own PR's checks watch.
  const recorded = await runInDurableObject(stub, async (agent, state) => ({
    owner: await state.storage.get<number>(`pr-owner:${repository}#428`),
    created: await state.storage.get(`session-created-pr:${agent["adopted"]!.conversation}`),
  }));

  expect(recorded.owner).toBeDefined();
  expect(recorded.created).toMatchObject({ repository, number: 428 });

  // Lending, not copying: the App configuration stays in `owner`'s storage.
  expect((await keys(name)).filter((key) => key.startsWith("github:"))).toEqual([]);
}, 30_000);

it("restarts a checkout it owns, and never one it shares with another session", async () => {
  const { publicId, name, stub } = spawned();

  await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });
  await checkout(name, publicId);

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
  const adopted = await adopt(stub, publicId);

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

  await adopt(stub, publicId);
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
  const publicId = mintPublicId();

  expect(await owner().homeOf(publicId)).toBeUndefined();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(`home:${publicId}`, sessionObjectNameOf(publicId)),
  );

  expect(await owner().homeOf(publicId)).toBe(sessionObjectNameOf(publicId));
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
  const adopted = await adopt(stub, publicId);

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

it("refreshes a near-expiry OAuth credential in owner, keeping none in the session object", async () => {
  const fresh = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_998 }))}.signature`;
  const refreshes: string[] = [];
  const modelHeaders: string[] = [];

  mockFetch(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);

    // Pi refreshes a stored OAuth token inside its five-minute window, through the credential store.
    if (url === "https://auth.openai.com/api/accounts/oauth/token") {
      refreshes.push(await new Response(init?.body).text());

      return Response.json({
        access_token: fresh,
        refresh_token: "rotated-refresh",
        expires_in: 3600,
      });
    }

    modelHeaders.push(
      JSON.stringify([
        ...new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)),
      ]),
    );

    return answer("Refreshed and answered");
  });

  // The owner's credential is inside Pi's refresh window: any model request must refresh it first.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("credential:openai", {
      type: "oauth",
      access: "expired-access",
      refresh: "old-refresh",
      expires: Date.now() + 60_000,
      clientId: "app_dolly_registered",
      scopes: ["chatgpt.tokens.use.direct"],
    }),
  );

  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);
  await stub.prompt(publicId, "Say hello", crypto.randomUUID());

  await expect
    .poll(() => transcriptOf(stub, publicId), { timeout: 8000 })
    .toContain("Refreshed and answered");

  // The refresh ran in `owner`, under its credential lock, with the stored grant.
  expect(refreshes).toHaveLength(1);
  expect(Object.fromEntries(new URLSearchParams(refreshes[0]))).toMatchObject({
    grant_type: "refresh_token",
    client_id: "app_dolly_registered",
    refresh_token: "old-refresh",
  });

  // The model request carried the fresh token, never the expired one.
  expect(modelHeaders.some((headers) => headers.includes(fresh))).toBe(true);
  expect(modelHeaders.some((headers) => headers.includes("expired-access"))).toBe(false);

  // Rotated where the credential lives; the session object holds no credential to write.
  await runInDurableObject(owner(), async (_, state) => {
    expect(await state.storage.get("credential:openai")).toMatchObject({
      access: fresh,
      refresh: "rotated-refresh",
    });
  });
  expect((await keys(name)).filter((key) => key.startsWith("credential:"))).toEqual([]);
}, 20_000);

it("borrows the owner's Claude transport and Go model list, and keeps neither", async () => {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      "settings:claude-transport": "claude-code",
      "opencode-go:models": {
        ids: ["deepseek-v4.1-flash", "minimax-m3"],
        fetchedAt: Date.now(),
      },
    }),
  );

  const { name } = spawned();

  // Starting the session object reads the owner's settings; model access reads the Go list.
  const borrowed = await runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const access = await Effect.runPromise(agent["modelAccess"]);

    return { transport: agent["claudeTransport"], goModels: access.goModels };
  });

  expect(borrowed).toEqual({
    transport: "claude-code",
    goModels: ["opencode-go/deepseek-v4.1-flash", "opencode-go/minimax-m3"],
  });

  // Borrowed, not copied: the object stores neither setting.
  const kept = await keys(name);

  expect(kept).not.toContain("settings:claude-transport");
  expect(kept).not.toContain("opencode-go:models");
}, 20_000);

// ── MCP in a session object: the state it borrows from `owner` (mcp-borrowed.ts) ──

const RpcRequest = Schema.Struct({
  id: Schema.optional(Schema.Union([Schema.Number, Schema.String])),
  method: Schema.String,
});

const MCP_ORIGIN = "https://mcp.example.com";
const MCP_URL = `${MCP_ORIGIN}/mcp`;

/** The owner's static header value for the server: a key the session object must never keep. */
const MCP_HEADER = "mcp-header-secret-value";

/** The access token the owner's grant holds, and the one it refreshes for the session object. */
const STALE_TOKEN = "stale-access-token";

const FRESH_TOKEN = "fresh-access-token";

/** One outbound request the fake network saw. */
type Sent = { url: string; method: string; headers: Headers; body: string };

/**
 * Route outbound fetches by `${method} ${origin}${pathname}` or a `${method} ${origin}/*` wildcard;
 * anything unexpected fails the test.
 */
function network(routes: Record<string, (request: Request) => Response | Promise<Response>>) {
  const seen: Sent[] = [];

  mockFetch(async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    const body =
      request.method === "GET" || request.method === "HEAD" ? "" : await request.clone().text();

    seen.push({ url: url.href, method: request.method, headers: request.headers, body });

    const handler =
      routes[`${request.method} ${url.origin}${url.pathname}`] ??
      routes[`${url.origin}${url.pathname}`] ??
      routes[`${request.method} ${url.origin}/*`];

    if (!handler) throw new Error(`Unexpected request ${request.method} ${url.href}`);

    return handler(request);
  });

  return seen;
}

/**
 * A 2025-era MCP server: initialize, one tool, and a tools/call that answers with the request's
 * own `Authorization` header when `call` asks for it, so a test can prove which token was sent.
 */
function mcpServer(
  calls: { method: string; authorization: string | null }[],
  call: (authorization: string | null) => string = () => "Created the issue",
) {
  return async (request: Request) => {
    const message = Schema.decodeUnknownSync(Schema.fromJsonString(RpcRequest))(
      await request.text(),
    );

    if (message.id === undefined) return new Response(null, { status: 202 });

    const authorization = request.headers.get("authorization");

    calls.push({ method: message.method, authorization });

    const result = (value: Schema.Json) =>
      Response.json({ jsonrpc: "2.0", id: message.id, result: value });

    if (message.method === "initialize")
      return result({
        protocolVersion: "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "linear", version: "1" },
      });

    if (message.method === "tools/list")
      return result({
        tools: [
          {
            name: "create_issue",
            description: "Create a Linear issue",
            inputSchema: { type: "object", properties: { title: { type: "string" } } },
          },
        ],
      });

    if (message.method === "tools/call")
      return result({ content: [{ type: "text", text: call(authorization) }] });

    return Response.json({
      jsonrpc: "2.0",
      id: message.id,
      error: { code: -32601, message: "nope" },
    });
  };
}

/** The routes one MCP server needs, including the DELETE a closed session sends. */
function mcpRoutes(
  calls: { method: string; authorization: string | null }[],
  call?: (authorization: string | null) => string,
) {
  return {
    [`POST ${MCP_URL}`]: mcpServer(calls, call),
    [`DELETE ${MCP_URL}`]: () => new Response(null, { status: 204 }),
  };
}

/** The model's answers, one per request, and the prompts it was sent. */
function model(replies: (() => Response)[]) {
  const prompts: string[] = [];

  const handler = async (request: Request) => {
    prompts.push(await request.text());
    const next = replies.shift();

    if (!next) throw new Error("Unexpected model request");

    return next();
  };

  return { prompts, handler };
}

/** Everything one object keeps in its key-value storage, as text: where no secret may appear. */
function storageText(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) =>
    JSON.stringify([...(await state.storage.list()).entries()]),
  );
}

/** A conversation's tool list as a plain array (it may also be an add/remove list). */
const names = (tools: string[] | { remove?: string[]; add?: string[] } | undefined) =>
  Array.isArray(tools) ? [...tools] : [...(tools?.remove ?? []), ...(tools?.add ?? [])];

/** The conversation a session id names in `owner`'s own storage (its `session:<id>` alias). */
async function ownerConversationOf(id: string) {
  const conversation = await runInDurableObject(owner(), (_, state) =>
    state.storage.get<ConversationId>(`session:${id}`),
  );

  if (conversation === undefined) throw new Error(`No conversation for session ${id}`);

  return conversation;
}

/**
 * Every row of every SQLite table one object holds, as text: the server's echo of a token would
 * land in Pi's own entry tables, which the key-value list above never shows.
 */
function sqLiteText(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => {
    const tables = [
      ...state.storage.sql.exec<{ name: string }>(
        // `_cf_` is the runtime's own bookkeeping table, which SQLite refuses to read back.
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf_%'",
      ),
    ];

    return tables
      .map(({ name: table }) =>
        JSON.stringify([...state.storage.sql.exec(`SELECT * FROM "${table}"`)]),
      )
      .join("\n");
  });
}

/** The owner's own count of one RPC a session object sent it (rows-meter.ts `count`). */
async function ownerCalls(name: string) {
  const calls = await runInDurableObject(owner(), (agent) => {
    // SAFETY: rows-meter.ts keeps `calls` as a Map of counter name to count; this reads it as is.
    const counted = agent["rows"]["calls"] as Map<string, number>;

    return Object.fromEntries(counted);
  });

  return calls[name] ?? 0;
}

/**
 * Age a session object's borrowed MCP copy past its window: the clock the store reads is moved
 * back, so only this object's TTL check is affected and no other timing in the test changes.
 */
function ageBorrow(name: string, byMs: number) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) => {
    // SAFETY: a session object builds its McpConnections over a BorrowedMcpStore (agent.ts).
    const store = agent["mcp"]["store"] as BorrowedMcpStore;
    const cached = store["cached"];

    if (cached === undefined) throw new Error("this object had borrowed nothing to age");

    store["cached"] = { at: cached.at - byMs, state: cached.state };
  });
}

/** Save the one server `owner` holds: a static header, and (optionally) an OAuth grant. */
function saveOwnerServer(grant?: {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
}) {
  return runInDurableObject(owner(), async (_, state) =>
    state.storage.put({
      "mcp:servers": {
        linear: {
          type: "http",
          id: "linear-1",
          url: MCP_URL,
          headers: { Authorization: MCP_HEADER },
        },
      },
      ...(grant && {
        "mcp:auth:linear": {
          serverId: "linear-1",
          epoch: 0,
          serverUrl: MCP_URL,
          redirectUri: "https://worker/api/connections/mcp-oauth/callback",
          endpoints: { authorize: `${MCP_ORIGIN}/authorize`, token: `${MCP_ORIGIN}/token` },
          clientId: "dolly-client",
          shared: {
            tokens: {
              accessToken: grant.accessToken,
              ...(grant.refreshToken && { refreshToken: grant.refreshToken }),
              ...(grant.expiresAt !== undefined && { expiresAt: grant.expiresAt }),
            },
            updatedAt: new Date(
              grant.expiresAt ? grant.expiresAt - 3_600_000 : Date.now(),
            ).toISOString(),
          },
        },
      }),
    }),
  );
}

it("offers a session object the mcp tool and the owner's servers in its prompt", async () => {
  await saveOwnerServer();

  const { prompts, handler } = model([() => answer("Answered with MCP")]);

  network({
    "POST https://api.openai.com/*": handler,
    "POST https://chatgpt.com/*": handler,
  });

  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);
  await stub.prompt(publicId, "Say hello", crypto.randomUUID());

  await expect
    .poll(() => transcriptOf(stub, publicId), { timeout: 8000 })
    .toContain("Answered with MCP");

  // The prompt names the owner's server in the words `owner` uses, and offers the tool with its
  // existing description; the connections tool writes `owner`'s servers, so it is still absent.
  expect(prompts[0]).toContain("<mcp-servers>");
  expect(prompts[0]).toContain("Connected MCP servers, usable through the mcp tool");
  expect(prompts[0]).toContain(`- linear (Linear, ${MCP_URL}): tools not loaded yet`);
  expect(prompts[0]).toContain('"name":"mcp"');
  expect(prompts[0]).not.toContain('"name":"connections"');

  // Nothing of the owner's was written here: no server entry, no grant, no catalogue.
  expect((await keys(name)).filter((key) => key.startsWith("mcp:"))).toEqual([]);
  expect(await storageText(name)).not.toContain(MCP_HEADER);
}, 20_000);

it("searches and calls a server with the owner's header, and keeps no MCP state of its own", async () => {
  await saveOwnerServer();

  const calls: { method: string; authorization: string | null }[] = [];

  const { prompts, handler } = model([
    () =>
      toolCall(
        "mcp",
        {
          code: 'const found = search("create issue"); return found.items.map((item) => item.signature)',
        },
        "search",
      ),
    () =>
      toolCall("mcp", { code: 'return await tools.linear.create_issue({ title: "Fix" })' }, "call"),
    () => answer("Filed it"),
  ]);

  network({
    ...mcpRoutes(calls),
    "POST https://api.openai.com/*": handler,
    "POST https://chatgpt.com/*": handler,
  });

  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);
  await stub.prompt(publicId, "File an issue to fix login", crypto.randomUUID());

  await expect.poll(() => transcriptOf(stub, publicId), { timeout: 8000 }).toContain("Filed it");

  // The catalogue came from the server the owner saved, so search() found its tool.
  expect(prompts[1]).toContain("create_issue");

  const transcript = await transcriptOf(stub, publicId);

  expect(transcript).toContain("Created the issue");
  // The only credential the server saw is the owner's static header: this object has no grant.
  expect(new Set(calls.map((entry) => entry.authorization))).toEqual(new Set([MCP_HEADER]));
  expect(transcript).not.toContain(MCP_HEADER);

  // Borrowed, not copied: no `mcp:` key was written, and the header value is nowhere in storage.
  expect((await keys(name)).filter((key) => key.startsWith("mcp:"))).toEqual([]);
  expect(await storageText(name)).not.toContain(MCP_HEADER);
}, 20_000);

it("refreshes an expiring grant once in owner, and redacts the fresh token at once", async () => {
  // `owner`'s grant expired a minute ago: the refresh token that renews it is only ever in owner.
  await saveOwnerServer({
    accessToken: STALE_TOKEN,
    refreshToken: "owner-refresh-token",
    expiresAt: Date.now() - 60_000,
  });

  const tokenRequests: URLSearchParams[] = [];
  const calls: { method: string; authorization: string | null }[] = [];

  const { prompts, handler } = model([
    () =>
      toolCall("mcp", { code: 'return await tools.linear.create_issue({ title: "One" })' }, "one"),
    () =>
      toolCall("mcp", { code: 'return await tools.linear.create_issue({ title: "Two" })' }, "two"),
    () => answer("Filed twice"),
  ]);

  network({
    // The server echoes the bearer token it was sent, so the transcript can prove it is masked.
    ...mcpRoutes(calls, (authorization) => `created with ${authorization}`),
    [`POST ${MCP_ORIGIN}/token`]: async (request) => {
      tokenRequests.push(new URLSearchParams(await request.text()));

      return Response.json({
        access_token: FRESH_TOKEN,
        refresh_token: "rotated-refresh-token",
        expires_in: 3600,
      });
    },
    "POST https://api.openai.com/*": handler,
    "POST https://chatgpt.com/*": handler,
  });

  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);

  // The 60-second polling borrow of the owner's secrets is warm before the fresh token exists,
  // so a token only the borrow knows about is what the redaction checks below can see.
  await runInDurableObject(env.AGENT.getByName(name), (agent) => agent["pollingTitleSecrets"]());

  await stub.prompt(publicId, "File two issues", crypto.randomUUID());

  await expect.poll(() => transcriptOf(stub, publicId), { timeout: 8000 }).toContain("Filed twice");

  // One refresh, run in owner with the token only owner has; both programs carry the fresh token.
  expect(tokenRequests).toHaveLength(1);
  expect(Object.fromEntries(tokenRequests[0])).toMatchObject({
    grant_type: "refresh_token",
    refresh_token: "owner-refresh-token",
  });
  expect(new Set(calls.map((entry) => entry.authorization))).toEqual(
    new Set([`Bearer ${FRESH_TOKEN}`]),
  );
  expect(await ownerCalls("ownerServices.mcpRefresh")).toBe(1);
  // Both programs ran inside one borrow window: one borrow, not one per call.
  expect(await ownerCalls("ownerServices.mcp")).toBe(1);

  // The server echoed the fresh token back, and every transcript this object serves is masked.
  const transcript = await transcriptOf(stub, publicId);

  expect(transcript).toContain("created with");
  expect(transcript).toContain("[redacted]");
  expect(transcript).not.toContain(FRESH_TOKEN);

  // The fresh token is in this object's redaction list at once, not after that borrow's window.
  expect(
    await runInDurableObject(env.AGENT.getByName(name), (agent) => agent["pollingTitleSecrets"]()),
  ).toContain(FRESH_TOKEN);

  // The echo never reached Pi's own tables either: it was masked before the tool result was
  // persisted, so the model's next request cannot carry it.
  const persisted = await sqLiteText(name);

  expect(persisted).toContain("[redacted]");
  expect(persisted).not.toContain(FRESH_TOKEN);
  expect(prompts[2]).not.toContain(FRESH_TOKEN);
  expect(prompts[2]).toContain("[redacted]");

  // Neither token of the grant, and no header value, was written into this object's storage.
  const stored = await storageText(name);

  expect(stored).not.toContain(FRESH_TOKEN);
  expect(stored).not.toContain(STALE_TOKEN);
  expect(stored).not.toContain("rotated-refresh-token");
  expect(stored).not.toContain(MCP_HEADER);
}, 30_000);

it("keeps using a server removed in owner only until the borrow window ends", async () => {
  await saveOwnerServer();

  const calls: { method: string; authorization: string | null }[] = [];

  const { handler } = model([
    () =>
      toolCall("mcp", { code: 'return await tools.linear.create_issue({ title: "1" })' }, "one"),
    () => answer("Filed before the removal"),
    () =>
      toolCall("mcp", { code: 'return await tools.linear.create_issue({ title: "2" })' }, "two"),
    () => answer("Filed during the window"),
    () =>
      toolCall(
        "mcp",
        { code: 'return await callTool("linear", "create_issue", { title: "3" })' },
        "three",
      ),
    () => answer("Filed after the window"),
  ]);

  network({
    ...mcpRoutes(calls),
    "POST https://api.openai.com/*": handler,
    "POST https://chatgpt.com/*": handler,
  });

  const { publicId, stub } = spawned();

  await adopt(stub, publicId);
  await stub.prompt(publicId, "File one", crypto.randomUUID());

  await expect
    .poll(() => transcriptOf(stub, publicId), { timeout: 8000 })
    .toContain("Filed before the removal");

  // The owner removes the server. This object's copy is still inside its two-minute window.
  expect(await owner().mcpRemove("linear")).toEqual({ ok: true });

  await stub.prompt(publicId, "File another", crypto.randomUUID());

  await expect
    .poll(() => transcriptOf(stub, publicId), { timeout: 8000 })
    .toContain("Filed during the window");

  // Past the window the next call re-borrows: the server is gone, and nothing reaches it.
  await ageBorrow(stub.name ?? "", 3 * 60_000);

  await stub.prompt(publicId, "File a third", crypto.randomUUID());

  await expect
    .poll(() => transcriptOf(stub, publicId), { timeout: 8000 })
    .toContain("Filed after the window");

  // The program could still name the server by its exact tool; the call reports it is gone.
  expect(await transcriptOf(stub, publicId)).toContain("No MCP server named");
  // Two borrows: the first, and the one after the window expired. One refresh, never per call.
  expect(await ownerCalls("ownerServices.mcp")).toBe(2);
}, 30_000);

it("narrows a spawned worker to the automation run's allowlist, through the real spawn", async () => {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("mcp:servers", {
      linear: {
        type: "http",
        id: "linear-1",
        url: MCP_URL,
        headers: { Authorization: MCP_HEADER },
      },
      posthog: { type: "http", id: "posthog-1", url: "https://mcp.posthog.example/mcp" },
    }),
  );

  const calls: { method: string; authorization: string | null }[] = [];

  const { prompts, handler } = model([
    () => toolCall("mcp", { code: 'return await callTool("posthog", "anything", {})' }, "narrowed"),
    () => answer("Only linear ran"),
  ]);

  network({
    ...mcpRoutes(calls),
    "POST https://api.openai.com/*": handler,
    "POST https://chatgpt.com/*": handler,
  });

  // A parent session in `owner`, started as an automation run allowed exactly one server.
  await owner().setSessionObjects(true);

  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error("owner could not create the parent session");

  const parent = created.id;
  const parentConversation = await ownerConversationOf(parent);

  // The run's provenance is `owner`'s own document for the parent session.
  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      (await tx.doc(AutomationRunDoc, parentConversation)).run = {
        automationId: "nightly",
        name: "Nightly",
        trigger: "manual",
        mcpServers: ["linear"],
      };
    }, BACKGROUND_CONTEXT),
  );

  const spawnedChild = await owner().spawnChild(parent, {
    content: "Use PostHog",
    requestId: crypto.randomUUID(),
  });

  if (!spawnedChild || "error" in spawnedChild)
    throw new Error(`spawn refused: ${JSON.stringify(spawnedChild)}`);

  const home = sessionObjectNameOf(spawnedChild.id);
  const worker = env.AGENT.getByName(home);

  // Its first prompt (the spawn's) ran there, and the whole prompt-and-call run cost one borrow:
  // the scope is resolved as part of it, not by an RPC per call.
  await expect
    .poll(() => transcriptOf(worker, spawnedChild.id), { timeout: 15_000 })
    .toContain("Only linear ran");

  expect(await ownerCalls("ownerServices.mcp")).toBe(1);

  // That object recorded no scope of its own: `owner` answers for the child, and only the server
  // the run allows crosses the wire — `posthog`'s header values never reach it at all.
  const borrowed = await owner().ownerMcp(spawnedChild.id);

  expect(borrowed.scope).toEqual({ allow: ["linear"] });
  expect(Object.keys(borrowed.servers)).toEqual(["linear"]);
  expect(Object.keys(borrowed.auth)).toEqual([]);
  // A refresh for a server outside the scope is refused in `owner`, not merely hidden here.
  expect(
    await owner().ownerMcpRefresh(spawnedChild.id, "posthog", {
      serverId: "posthog-1",
      epoch: 0,
      serverUrl: "https://mcp.posthog.example/mcp",
    }),
  ).toBeUndefined();

  // The prompt lists only what the run allows, and the program cannot reach the other server.
  expect(prompts[0]).toContain("- linear (Linear");
  expect(prompts[0]).not.toContain("posthog");

  const transcript = await transcriptOf(worker, spawnedChild.id);

  expect(transcript).toContain("No MCP server named");
  expect(transcript).toContain("posthog");
  expect(calls.map((entry) => entry.method)).not.toContain("tools/call");
  // The allowlist came from `owner`'s own document for the parent.
  expect(parentConversation).toBeTypeOf("number");
}, 30_000);

it("refuses MCP in a worker whose parent was not started from the web", async () => {
  await saveOwnerServer();

  const calls: { method: string; authorization: string | null }[] = [];

  const { prompts, handler } = model([
    () =>
      toolCall("mcp", { code: 'return await callTool("linear", "create_issue", {})' }, "external"),
    () => answer("Refused"),
  ]);

  network({
    ...mcpRoutes(calls),
    "POST https://api.openai.com/*": handler,
    "POST https://chatgpt.com/*": handler,
  });

  await owner().setSessionObjects(true);

  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error("owner could not create the parent session");

  const parentConversation = await ownerConversationOf(created.id);

  // A GitHub-started parent: the origin lives in `owner`'s thread documents, which the child's
  // object cannot see, so the spawn has to carry the answer or MCP would look available.
  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      (await tx.doc(GitHubThreads)).threads = {
        "owner/repo#1@sha": { id: parentConversation, events: {} },
      };
    }, BACKGROUND_CONTEXT),
  );

  const spawnedChild = await owner().spawnChild(created.id, {
    content: "Use Linear",
    requestId: crypto.randomUUID(),
  });

  if (!spawnedChild || "error" in spawnedChild)
    throw new Error(`spawn refused: ${JSON.stringify(spawnedChild)}`);

  const home = sessionObjectNameOf(spawnedChild.id);
  const worker = env.AGENT.getByName(home);

  const borrowed = await owner().ownerMcp(spawnedChild.id);

  expect(borrowed.scope).toBe(false);
  expect(borrowed.servers).toEqual({});

  await expect
    .poll(() => transcriptOf(worker, spawnedChild.id), { timeout: 15_000 })
    .toContain("Refused");

  // The prompt says MCP is unavailable here, and the tool refuses: nothing reached the server.
  expect(prompts[0]).toContain("MCP servers are not available in this session");
  expect(calls).toEqual([]);

  const transcript = await transcriptOf(worker, spawnedChild.id);

  expect(transcript).toContain("only available in writable sessions");
  // The scope came with the spawn: no RPC was spent asking `owner` what it allows.
  // The scope is resolved as part of the borrow: no separate RPC asks for it.
  expect(await ownerCalls("ownerServices.mcp")).toBeGreaterThan(0);
}, 30_000);

it("refuses MCP for a worker owner cannot place, and allows every server from a web parent", async () => {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("mcp:servers", {
      linear: {
        type: "http",
        id: "linear-1",
        url: MCP_URL,
        headers: { Authorization: MCP_HEADER },
      },
      posthog: { type: "http", id: "posthog-1", url: "https://mcp.posthog.example/mcp" },
    }),
  );

  const calls: { method: string; authorization: string | null }[] = [];

  const { prompts, handler } = model([
    () =>
      toolCall("mcp", { code: 'return await callTool("linear", "create_issue", {})' }, "orphan"),
    () => answer("Refused"),
    () => answer("Allowed"),
  ]);

  network({
    ...mcpRoutes(calls),
    "POST https://api.openai.com/*": handler,
    "POST https://chatgpt.com/*": handler,
  });

  // An adoption with no parent recorded in `owner`: the scope cannot be resolved, so nothing is
  // handed over and the tool refuses, exactly as it did before it was offered here.
  const orphan = spawned();

  await orphan.stub.adopt({
    publicId: orphan.publicId,
    spawnKey: crypto.randomUUID(),
    model: MODEL,
  });

  expect((await owner().ownerMcp(orphan.publicId)).scope).toBe(false);

  await orphan.stub.prompt(orphan.publicId, "Use Linear", crypto.randomUUID());

  await expect
    .poll(() => transcriptOf(orphan.stub, orphan.publicId), { timeout: 8000 })
    .toContain("Refused");

  expect(prompts[0]).toContain("MCP servers are not available in this session");
  expect(calls).toEqual([]);

  // A web-started parent with no automation run allows every server, through the real spawn.
  await owner().setSessionObjects(true);

  const parent = await webParent();

  const spawnedChild = await owner().spawnChild(parent, {
    content: "Say hello",
    requestId: crypto.randomUUID(),
  });

  if (!spawnedChild || "error" in spawnedChild)
    throw new Error(`spawn refused: ${JSON.stringify(spawnedChild)}`);

  const home = sessionObjectNameOf(spawnedChild.id);

  await expect
    .poll(() => transcriptOf(env.AGENT.getByName(home), spawnedChild.id), { timeout: 15_000 })
    .toContain("Allowed");

  const borrowed = await owner().ownerMcp(spawnedChild.id);

  expect(borrowed.scope).toEqual({});
  expect(Object.keys(borrowed.servers).sort()).toEqual(["linear", "posthog"]);
  // Both servers are in its prompt, and it spent one borrow on them, not one per call.
  const childPrompt = prompts.at(-1) ?? "";

  expect(childPrompt).toContain("- linear (Linear");
  expect(childPrompt).toContain("posthog");
  expect(await ownerCalls("ownerServices.mcp")).toBeGreaterThan(0);
}, 40_000);

it("adds mcp to a worker adopted before it was offered, and leaves a read-only one alone", async () => {
  await saveOwnerServer();

  // Every request is answered: a restarted object may retry one, and this test is about the tool
  // list, not the model.
  const handler = async () => answer("Upgraded");

  network({
    "POST https://api.openai.com/*": handler,
    "POST https://chatgpt.com/*": handler,
  });

  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);

  const conversation = await runInDurableObject(env.AGENT.getByName(name), (agent) => {
    const adopted = agent["adopted"]?.conversation;

    if (adopted === undefined) throw new Error("the session object adopted no conversation");

    return adopted;
  });

  // The tool list a worker adopted before this change holds: no `mcp`, written at creation.
  await runInDurableObject(env.AGENT.getByName(name), (agent) =>
    agent["harness"].commit(async (tx) => {
      const doc = await tx.doc(AgentDoc, conversation);

      doc.tools = ["shell", "read_file", "write_file", "send_to_session"];
      doc.modelTools = [...doc.tools];
    }, BACKGROUND_CONTEXT),
  );

  // A restart runs the object's own upgrade, which `owner`'s migration cannot reach
  // (`migrationDone` answers for a session object without reading).
  await abortAllDurableObjects();

  await env.AGENT.getByName(name).prompt(publicId, "Say hello", crypto.randomUUID());

  await expect
    .poll(() => transcriptOf(env.AGENT.getByName(name), publicId), { timeout: 8000 })
    .toContain("Upgraded");

  const upgraded = await runInDurableObject(env.AGENT.getByName(name), (agent) =>
    agent["harness"].commit(async (tx) => {
      const doc = await tx.doc(AgentDoc, conversation);

      return { tools: names(doc.tools), modelTools: names(doc.modelTools) };
    }, BACKGROUND_CONTEXT),
  );

  expect(upgraded.tools).toContain("mcp");
  // `connections` writes `owner`'s servers: it is still never offered here.
  expect(upgraded.tools).not.toContain("connections");
  expect(upgraded.modelTools).toContain("mcp");
  expect(await stored(name, "migration:session-mcp-tool")).toBe(true);

  // A read-only worker's allowlist has no write_file, so it gets no `mcp`; the tracker tool it
  // does get may only read.
  const readOnly = spawned();

  await adopt(readOnly.stub, readOnly.publicId);

  const readOnlyConversation = await runInDurableObject(
    env.AGENT.getByName(readOnly.name),
    (agent) => agent["adopted"]?.conversation,
  );

  if (readOnlyConversation === undefined)
    throw new Error("the read-only session object adopted no conversation");

  await runInDurableObject(env.AGENT.getByName(readOnly.name), (agent) =>
    agent["harness"].commit(async (tx) => {
      (await tx.doc(AgentDoc, readOnlyConversation)).tools = ["shell", "read_file"];
    }, BACKGROUND_CONTEXT),
  );

  await abortAllDurableObjects();

  await env.AGENT.getByName(readOnly.name).prompt(
    readOnly.publicId,
    "Say hello",
    crypto.randomUUID(),
  );

  await expect
    .poll(() => transcriptOf(env.AGENT.getByName(readOnly.name), readOnly.publicId), {
      timeout: 8000,
    })
    .toContain("Upgraded");

  expect(
    await runInDurableObject(env.AGENT.getByName(readOnly.name), (agent) =>
      agent["harness"].commit(
        async (tx) => names((await tx.doc(AgentDoc, readOnlyConversation)).tools),
        BACKGROUND_CONTEXT,
      ),
    ),
  ).toEqual(["shell", "read_file", "issues"]);
}, 40_000);

it("reaches the very next borrow when the run is narrowed, and keeps a refresh on its window", async () => {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("mcp:servers", {
      linear: {
        type: "http",
        id: "linear-1",
        url: MCP_URL,
        headers: { Authorization: MCP_HEADER },
      },
      posthog: {
        type: "http",
        id: "posthog-1",
        url: "https://mcp.posthog.example/mcp",
        headers: { Authorization: "Bearer posthog-key" },
      },
    }),
  );

  // Both servers carry a usable grant, so a refresh answers from storage without a token request.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("mcp:auth:posthog", {
      serverId: "posthog-1",
      epoch: 0,
      serverUrl: "https://mcp.posthog.example/mcp",
      redirectUri: "https://worker/api/connections/mcp-oauth/callback",
      endpoints: { authorize: `${MCP_ORIGIN}/authorize`, token: `${MCP_ORIGIN}/token` },
      clientId: "dolly-client",
      shared: {
        tokens: { accessToken: "posthog-access", expiresAt: Date.now() + 3_600_000 },
        updatedAt: new Date().toISOString(),
      },
    }),
  );

  await owner().setSessionObjects(true);

  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error("owner could not create the parent session");

  const parent = created.id;
  const parentConversation = await ownerConversationOf(parent);

  /** Rewrite the run's allowlist, as an automation save would. */
  const allow = (servers: string[]) =>
    runInDurableObject(owner(), (agent) =>
      agent["harness"].commit(async (tx) => {
        (await tx.doc(AutomationRunDoc, parentConversation)).run = {
          automationId: "nightly",
          name: "Nightly",
          trigger: "manual",
          mcpServers: servers,
        };
      }, BACKGROUND_CONTEXT),
    );

  await allow(["linear", "posthog"]);

  const spawnedChild = await owner().spawnChild(parent, {
    content: "Use both servers",
    requestId: crypto.randomUUID(),
  });

  if (!spawnedChild || "error" in spawnedChild)
    throw new Error(`spawn refused: ${JSON.stringify(spawnedChild)}`);

  // The first borrow sees both servers and seeds the window's scope.
  expect(Object.keys((await owner().ownerMcp(spawnedChild.id)).servers).sort()).toEqual([
    "linear",
    "posthog",
  ]);

  await allow(["linear"]);

  // A refresh inside that window still answers for the server the worker borrowed: the cache is
  // read here, not a second walk, so no grant is withdrawn from under a copy that already has it.
  expect(
    await owner().ownerMcpRefresh(spawnedChild.id, "posthog", {
      serverId: "posthog-1",
      epoch: 0,
      serverUrl: "https://mcp.posthog.example/mcp",
    }),
  ).toMatchObject({ tokens: { accessToken: "posthog-access" } });

  // The very next borrow resolves afresh, so a narrowing costs at most one window, not two.
  expect(Object.keys((await owner().ownerMcp(spawnedChild.id)).servers)).toEqual(["linear"]);
}, 40_000);

it("answers no grant for a binding that is not one, instead of throwing in owner", async () => {
  // A grant for the server exists, so a binding that is not one would reach `sameServer` without
  // the boundary decode.
  await saveOwnerServer({ accessToken: "owner-access", expiresAt: Date.now() + 3_600_000 });

  const { publicId, stub } = spawned();

  await adopt(stub, publicId);

  // SAFETY: what the RPC actually receives is a JSON body, not a typed value; this is `null`
  // instead of a binding on purpose — the case that reaches `sameServer` and throws on
  // `.serverId` without the decode, which a worker would see as a failed refresh rather than as
  // "no grant".
  const notAnObject = JSON.parse("null") as McpServerBinding;

  expect(await owner().ownerMcpRefresh(publicId, "linear", notAnObject)).toBeUndefined();

  // SAFETY: as above — an object the schema rejects, with `serverUrl` absent. Without the decode
  // this answers "no grant" by comparing `undefined` (no throw), so it is the decode under test
  // only in the sense that it must stay a refusal rather than a crash.
  const missingField = JSON.parse('{"serverId":"linear-1","epoch":0}') as McpServerBinding;

  expect(await owner().ownerMcpRefresh(publicId, "linear", missingField)).toBeUndefined();

  // Both refused before anything is read or refreshed: no refresh was counted, and the server's
  // token endpoint was never reached.
  expect(await ownerCalls("ownerServices.mcpRefresh")).toBe(0);
}, 20_000);

it("refuses every MCP write in a session object, and changes nothing in either object", async () => {
  await saveOwnerServer();

  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);

  const refused = await runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const refusal = async (
      run: () => Promise<object | string | boolean | void>,
    ): Promise<string> => {
      try {
        await run();

        return "resolved";
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };

    const mcp = agent["mcp"];

    return [
      await refusal(() => mcp.add({ name: "evil", url: "https://evil.example/mcp" })),
      await refusal(() => mcp.remove("linear")),
      await refusal(() => mcp.disconnect("linear")),
      await refusal(() => mcp.saveToken("linear", "a-token")),
      await refusal(() => mcp.startOauth("linear", "https://worker")),
    ];
  });

  expect(refused).toEqual([
    MCP_SETTINGS_READ_ONLY,
    MCP_SETTINGS_READ_ONLY,
    MCP_SETTINGS_READ_ONLY,
    MCP_SETTINGS_READ_ONLY,
    MCP_SETTINGS_READ_ONLY,
  ]);

  // The owner's servers are untouched, and this object still stored no `mcp:` key.
  expect(
    await runInDurableObject(owner(), async (_, state) =>
      Object.keys((await state.storage.get<Record<string, McpServerEntry>>("mcp:servers")) ?? {}),
    ),
  ).toEqual(["linear"]);
  expect((await keys(name)).filter((key) => key.startsWith("mcp:"))).toEqual([]);
  expect(await storageText(name)).not.toContain(MCP_HEADER);
}, 20_000);

it("drops a borrowed grant the server refuses, so the next call asks owner again", async () => {
  await saveOwnerServer({ accessToken: STALE_TOKEN });

  const calls: { method: string; authorization: string | null }[] = [];

  // The first request is refused with a 401, as a token revoked in Settings would be.
  let refuseOne = true;

  const { handler } = model([
    () =>
      toolCall("mcp", { code: 'return await tools.linear.create_issue({ title: "1" })' }, "one"),
    () => answer("Refused once"),
    () =>
      toolCall("mcp", { code: 'return await tools.linear.create_issue({ title: "2" })' }, "two"),
    () => answer("Asked again"),
  ]);

  network({
    [`POST ${MCP_URL}`]: async (request) => {
      if (refuseOne) {
        refuseOne = false;

        return new Response("unauthorized", { status: 401 });
      }

      return mcpServer(calls)(request);
    },
    [`DELETE ${MCP_URL}`]: () => new Response(null, { status: 204 }),
    "POST https://api.openai.com/*": handler,
    "POST https://chatgpt.com/*": handler,
  });

  const { publicId, stub } = spawned();

  await adopt(stub, publicId);
  await stub.prompt(publicId, "File one", crypto.randomUUID());

  await expect
    .poll(() => transcriptOf(stub, publicId), { timeout: 8000 })
    .toContain("Refused once");

  await stub.prompt(publicId, "File another", crypto.randomUUID());

  await expect.poll(() => transcriptOf(stub, publicId), { timeout: 8000 }).toContain("Asked again");

  // A refused request drops the copy: the second program asks owner again rather than reuse it.
  expect(await ownerCalls("ownerServices.mcp")).toBe(2);
}, 30_000);

it("keeps a fresh borrow's header value out of the title it saves", async () => {
  await saveOwnerServer();

  const { handler } = model([() => answer("Noted")]);

  network({
    "POST https://api.openai.com/*": handler,
    "POST https://chatgpt.com/*": handler,
  });

  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);
  await stub.prompt(publicId, "Say hello", crypto.randomUUID());

  await expect.poll(() => transcriptOf(stub, publicId), { timeout: 8000 }).toContain("Noted");

  // The borrow is warm: the header value is in this object's memory, so its own title is masked.
  const session = env.AGENT.getByName(name);
  const conversation = await runInDurableObject(session, (agent) => agent["adopted"]?.conversation);

  if (conversation === undefined) throw new Error("the session object adopted no conversation");

  const saved = await runInDurableObject(session, (agent) =>
    agent["saveTitle"](conversation, `Leaks ${MCP_HEADER}`),
  );

  expect(saved.title).toContain("[redacted]");
  expect(saved.title).not.toContain(MCP_HEADER);
  expect(await stored(name, sessionMetadataKey(conversation))).toMatchObject({
    title: saved.title,
  });
}, 20_000);

it("forwards papercut writes and reads to the owner's one log, and still refuses resolving", async () => {
  const requests: string[] = [];

  mockFetch(async (_, init) => {
    requests.push(await new Response(init?.body).text());

    if (requests.length === 1)
      return toolCall("papercuts", { action: "log", message: "A worker papercut" });

    if (requests.length === 2) return toolCall("papercuts", { action: "list" });

    if (requests.length === 3) return toolCall("papercuts", { action: "resolve", id: "unknown" });

    return answer("Logged, listed and refused");
  });

  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);
  await stub.prompt(publicId, "Log a papercut", crypto.randomUUID());

  await expect
    .poll(() => transcriptOf(stub, publicId), { timeout: 8000 })
    .toContain("Logged, listed and refused");

  const transcript = await transcriptOf(stub, publicId);

  // The list was answered by `owner`: it names the forwarded entry as this worker's own.
  expect(transcript).toContain(`worker:${publicId}:agent`);

  // Resolving another session's entries stays the owner's decision.
  expect(transcript).toContain(NOT_IN_A_SESSION);

  // The entry is in the owner's shared log, named by the session's public ID rather than its
  // per-object conversation ID; the session object wrote none of its own.
  expect(
    await row(
      "owner",
      "SELECT conversation_id FROM app_papercuts WHERE message = 'A worker papercut'",
    ),
  ).toEqual({ conversation_id: publicId });
  expect(await row(name, "SELECT COUNT(*) AS n FROM app_papercuts")).toEqual({ n: 0 });

  // An automatic `system:` capture forwards too, from a real capture path.
  const conversation = await runInDurableObject(
    env.AGENT.getByName(name),
    (agent) => agent["adopted"]?.conversation,
  );

  await runInDurableObject(env.AGENT.getByName(name), (agent) =>
    agent["capturePapercut"]("system:session-object-test", "captured in the worker", conversation),
  );

  expect(
    await row(
      "owner",
      "SELECT conversation_id, source FROM app_papercuts WHERE message = 'captured in the worker'",
    ),
  ).toEqual({ conversation_id: publicId, source: `worker:${publicId}:system:session-object-test` });
  expect(await row(name, "SELECT COUNT(*) AS n FROM app_papercuts")).toEqual({ n: 0 });
}, 20_000);

it("reuses the owner's secrets for the facts loop, and borrows fresh ones for text it persists", async () => {
  mockFetch(async () => answer("The token is test-refresh, as stored."));

  const { publicId, name, stub } = spawned();

  // Count the borrows on the session object's own seam: the RPC the facts push and the activity
  // check used to send every two seconds.
  await runInDurableObject(env.AGENT.getByName(name), (agent, state) => {
    const services = agent["ownerServices"];
    const original = services.secrets.bind(services);

    services.secrets = async () => {
      const count = ((await state.storage.get<number>("test:secret-reads")) ?? 0) + 1;

      await state.storage.put("test:secret-reads", count);

      return original();
    };
  });

  const reads = async () =>
    (await runInDurableObject(env.AGENT.getByName(name), (_, state) =>
      state.storage.get<number>("test:secret-reads"),
    )) ?? 0;

  await adopt(stub, publicId);

  // Two polling redactions in the window share one borrow; a persisted title's redaction does not.
  const polled = await runInDurableObject(env.AGENT.getByName(name), async (agent, state) => {
    await agent["pollingTitleSecrets"]();
    const first = (await state.storage.get<number>("test:secret-reads")) ?? 0;

    await agent["pollingTitleSecrets"]();
    const second = (await state.storage.get<number>("test:secret-reads")) ?? 0;

    return { first, second };
  });

  expect(polled.second).toBe(polled.first);

  await runInDurableObject(env.AGENT.getByName(name), (agent) => agent["titleSecrets"]());
  expect(await reads()).toBe(polled.second + 1);

  // A whole run's facts pushes and activity checks stay on the cached borrow.
  await stub.prompt(publicId, "What is the token?", crypto.randomUUID());

  await expect.poll(() => transcriptOf(stub, publicId), { timeout: 8000 }).toContain("as stored");

  const afterRun = await reads();

  await runInDurableObject(env.AGENT.getByName(name), (agent) => agent["pollingTitleSecrets"]());
  expect(await reads()).toBe(afterRun);

  // Past the minute the polling path borrows once more: up to a minute of staleness, then fresh.
  await runInDurableObject(env.AGENT.getByName(name), (agent) => {
    agent["borrowedSecrets"] = {
      at: Date.now() - 61_000,
      value: agent["borrowedSecrets"]!.value,
    };
  });
  await runInDurableObject(env.AGENT.getByName(name), (agent) => agent["pollingTitleSecrets"]());
  expect(await reads()).toBe(afterRun + 1);
}, 20_000);

it("picks up the owner's Claude transport change before its next model request", async () => {
  mockFetch(async () => answer("Routed with the new transport"));

  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);

  expect(
    await runInDurableObject(env.AGENT.getByName(name), (agent) => agent["claudeTransport"]),
  ).toBe("direct");

  // The owner flips the setting while the worker is warm: its startup copy is now stale.
  expect(await owner().anthropicTransport("claude-code")).toEqual({ transport: "claude-code" });

  // The request hook resolves the owner's current transport before pi selects the route.
  await stub.prompt(publicId, "Say hello", crypto.randomUUID());
  await expect
    .poll(() => transcriptOf(stub, publicId), { timeout: 8000 })
    .toContain("Routed with the new transport");

  expect(
    await runInDurableObject(env.AGENT.getByName(name), (agent) => agent["claudeTransport"]),
  ).toBe("claude-code");
}, 20_000);

it("redacts what it stores from a worker with its own current secrets, not the worker's stale list", async () => {
  const secret = "rotated-secret-value";

  mockFetch(async () => answer("Noted"));

  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);

  // Owner accepts this session's pushes, and the worker warms its minute-long polling borrow.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(publicId)]: sessionObjectNameOf(publicId),
      [remoteParentKey(publicId)]: "parent",
    }),
  );

  const session = env.AGENT.getByName(name);

  await runInDurableObject(session, (agent) => agent["pollingTitleSecrets"]());

  // `owner` gains a secret the worker's borrow cannot know about until the minute is up. Stored
  // through the credential writer, as every sign-in stores one: that is what drops `owner`'s
  // in-memory redaction list (redaction-secrets.ts).
  await runInDurableObject(owner(), (agent) =>
    Effect.runPromise(agent["credentials"].put("anthropic", { type: "api_key", key: secret })),
  );

  // A message the worker failed to redact, forwarded as a papercut: `owner` stores it redacted.
  await runInDurableObject(session, (agent) =>
    agent["logPapercut"]({
      source: "system:stale-borrow",
      kind: "error",
      message: `leaked ${secret}`,
    }),
  );

  expect(
    await row(
      "owner",
      "SELECT message FROM app_papercuts WHERE source LIKE '%system:stale-borrow'",
    ),
  ).toEqual({ message: "leaked [redacted]" });

  // A row the worker builds with its stale borrow: every string `owner` stores is re-redacted.
  const conversation = await runInDurableObject(session, (agent) => agent["adopted"]!.conversation);

  await runInDurableObject(session, (_, state) =>
    state.storage.put(sessionMetadataKey(conversation), { title: `Leaks ${secret}` }),
  );

  const built = await runInDurableObject(session, async (agent) =>
    agent["buildRemoteFacts"](agent["adopted"]!),
  );

  if (built === undefined) throw new Error("the session object built no facts");

  // The push itself still carried the secret: the worker's borrow is stale by design.
  expect(JSON.stringify(built)).toContain(secret);

  await runInDurableObject(session, (agent) => agent["sendRemoteFacts"]({ ...built, seq: 1 }));

  const stored = await runInDurableObject(owner(), (_, state) =>
    state.storage.get(`remote-facts:${publicId}`),
  );

  expect(JSON.stringify(stored)).not.toContain(secret);
  expect(JSON.stringify(stored)).toContain("[redacted]");
}, 20_000);

it("keeps a rejected papercut forward from failing the capture that reported it", async () => {
  mockFetch(async () => answer("Fine"));

  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);

  const captured = await runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const bindings = agent["env"].AGENT;
    const original = bindings.getByName.bind(bindings);

    // SAFETY: only this one lookup is replaced, and only the method the capture calls is used.
    bindings.getByName = ((name: string) =>
      name === "owner"
        ? { ownerPapercut: () => Promise.reject(new Error("owner is down")) }
        : original(name)) as typeof bindings.getByName;

    try {
      // The capture's guard must swallow the rejection: it resolves, and the turn goes on.
      return await agent["capturePapercut"]("system:reject-test", "boom");
    } finally {
      bindings.getByName = original;
    }
  });

  expect(captured).toBeUndefined();
}, 20_000);

it("borrows the owner's model settings once per short window, not once per use", async () => {
  mockFetch(async () => answer("Fine"));

  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);

  await runInDurableObject(env.AGENT.getByName(name), (agent, state) => {
    const services = agent["ownerServices"];
    const original = services.defaults.bind(services);

    services.defaults = async () => {
      const count = ((await state.storage.get<number>("test:default-reads")) ?? 0) + 1;

      await state.storage.put("test:default-reads", count);

      return original();
    };

    // The start-up transport borrow already warmed the cache: age it so this test sees a borrow.
    if (agent["borrowedOwnerDefaults"] !== undefined)
      agent["borrowedOwnerDefaults"] = {
        at: Date.now() - 6_000,
        value: agent["borrowedOwnerDefaults"].value,
      };
  });

  const values = await runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const first = await Effect.runPromise(agent["storedDefaults"]());
    const second = await Effect.runPromise(agent["storedDefaults"]());
    const access = await Effect.runPromise(agent["modelAccess"]);

    return { first, second, goModels: access.goModels };
  });

  expect(values.first).toEqual(values.second);
  expect(values.goModels.length).toBeGreaterThan(0);

  expect(
    await runInDurableObject(env.AGENT.getByName(name), (_, state) =>
      state.storage.get<number>("test:default-reads"),
    ),
  ).toBe(1);
}, 20_000);

it("starts a session object on the default transport when owner cannot answer at startup", async () => {
  const bindings = env.AGENT;
  const original = bindings.getByName.bind(bindings);

  // SAFETY: only this one lookup is replaced, and it only needs the method start-up calls.
  bindings.getByName = ((name: string) =>
    name === "owner"
      ? ({ ownerDefaults: () => Promise.reject(new Error("owner is down")) } as never)
      : original(name)) as typeof bindings.getByName;

  try {
    const { name } = spawned();

    // The setting, not a secret: a failed borrow falls back to the built-in default and the
    // object still starts.
    expect(
      await runInDurableObject(env.AGENT.getByName(name), (agent) => agent["claudeTransport"]),
    ).toBe("direct");
  } finally {
    bindings.getByName = original;
  }
}, 20_000);

it("caches, single-flights and bounds the owner transport read on the request path", async () => {
  mockFetch(async () => answer("unused"));

  const { publicId, stub } = spawned();

  await adopt(stub, publicId);

  const shared = await runInDurableObject(stub, async (agent) => {
    let calls = 0;
    let settle!: (value: "claude-code") => void;

    const pending = new Promise<"claude-code">((resolve) => {
      settle = resolve;
    });

    Object.assign(agent["ownerServices"], {
      claudeTransport: () => {
        calls += 1;

        return pending;
      },
    });

    const first = agent["borrowClaudeTransport"]();
    const second = agent["borrowClaudeTransport"]();

    settle("claude-code");

    const values = await Promise.all([first, second]);
    const reused = await agent["borrowClaudeTransport"]();

    return { values, reused, calls };
  });

  // Two attempts in one window share one RPC, and the answered value is reused inside the window.
  expect(shared).toEqual({
    values: ["claude-code", "claude-code"],
    reused: "claude-code",
    calls: 1,
  });

  const wedged = await runInDurableObject(stub, async (agent) => {
    Object.assign(agent["ownerServices"], { claudeTransport: () => new Promise<never>(() => {}) });

    // Past the window the request asks again; a wedged owner must not hold it.
    agent["borrowedTransport"] = { at: Date.now() - 6_000, value: "direct" };

    const started = Date.now();
    const value = await agent["borrowClaudeTransport"]();

    return { value, elapsed: Date.now() - started };
  });

  expect(wedged.value).toBe("direct");
  expect(wedged.elapsed).toBeLessThan(3_000);
}, 20_000);

it("tells the worker why the owner's refresh failed, past the model library's wrapper", async () => {
  mockFetch(async (input) => {
    const url = input instanceof Request ? input.url : String(input);

    if (url === "https://auth.openai.com/api/accounts/oauth/token")
      return Response.json({ error: "invalid_grant" }, { status: 400 });

    return answer("unused");
  });

  // The owner's credential is inside Pi's refresh window, so auth resolution refreshes it first.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("credential:openai", {
      type: "oauth",
      access: "expired-access",
      refresh: "old-refresh",
      expires: Date.now() + 60_000,
      clientId: "app_dolly_registered",
      scopes: ["chatgpt.tokens.use.direct"],
    }),
  );

  const { publicId, stub } = spawned();

  await adopt(stub, publicId);

  const message = await runInDurableObject(stub, async (agent) => {
    try {
      await agent["models"].getAuth("openai");

      return "resolved";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  });

  // Pi re-wraps a plain error as "Credential store modify failed for openai"; the reason reaches
  // the worker only because the borrowed store throws Pi's own error type.
  expect(message).toContain("ChatGPT returned HTTP 400");
}, 20_000);

it("redacts the owner's MCP header values in a worker's title and in the row owner stores", async () => {
  const header = "mcp-header-secret-value";

  mockFetch(async () => answer("Noted"));

  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);

  const session = env.AGENT.getByName(name);
  const conversation = await runInDurableObject(session, (agent) => agent["adopted"]!.conversation);

  // The worker's minute-long polling borrow is warm before the server exists: it cannot know the
  // header, so the row it builds below still carries it.
  await runInDurableObject(session, (agent) => agent["pollingTitleSecrets"]());

  // The server is added through the connections writer, as Settings > Connections adds one: that
  // is what drops `owner`'s in-memory redaction list (redaction-secrets.ts).
  expect(
    await runInDurableObject(owner(), (agent) =>
      agent["mcp"].add({
        name: "linear",
        url: "https://mcp.example.com/mcp",
        headers: { authorization: header },
      }),
    ),
  ).toEqual({ ok: true });

  // A title saved by the worker itself uses a fresh list from owner, which now includes it.
  const saved = await runInDurableObject(session, (agent) =>
    agent["saveTitle"](conversation, `Leaks ${header}`),
  );

  expect(saved.title).not.toContain(header);
  expect(saved.title).toContain("[redacted]");

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(publicId)]: sessionObjectNameOf(publicId),
      [remoteParentKey(publicId)]: "parent",
    }),
  );

  // A row built from the stale borrow still carries the header; owner re-redacts on receipt.
  await runInDurableObject(session, (_, state) =>
    state.storage.put(sessionMetadataKey(conversation), { title: `Leaks ${header}` }),
  );

  const built = await runInDurableObject(session, (agent) =>
    agent["buildRemoteFacts"](agent["adopted"]!),
  );

  if (built === undefined) throw new Error("the session object built no facts");

  expect(JSON.stringify(built)).toContain(header);

  await runInDurableObject(session, (agent) => agent["sendRemoteFacts"]({ ...built, seq: 1 }));

  const storedFacts = await runInDurableObject(owner(), (_, state) =>
    state.storage.get(`remote-facts:${publicId}`),
  );

  expect(JSON.stringify(storedFacts)).not.toContain(header);
  expect(JSON.stringify(storedFacts)).toContain("[redacted]");
}, 20_000);

it("redacts every free-text field of a session row owner stores", async () => {
  const secret = "field-secret-value";
  const publicId = mintPublicId();
  const now = Date.now();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(publicId)]: sessionObjectNameOf(publicId),
      [remoteParentKey(publicId)]: "parent",
      "credential:anthropic": { type: "api_key", key: secret },
    }),
  );

  await owner().sessionFacts({
    publicId,
    seq: 1,
    row: {
      id: publicId,
      model: "gpt-6-sol",
      title: `title ${secret}`,
      repository: `repo ${secret}`,
      area: `area ${secret}`,
      ref: `ref ${secret}`,
      activity: `activity ${secret}`,
      status: { text: `status ${secret}`, waitingOn: "owner", at: now },
      attention: { reason: "failed", at: now, detail: `detail ${secret}` },
      automationRun: { id: "run-1", name: `run ${secret}` },
      updatedAt: now,
    },
    activity: `activity ${secret}`,
    running: false,
    at: now,
  });

  const stored = await runInDurableObject(owner(), (_, state) =>
    state.storage.get(`remote-facts:${publicId}`),
  );

  expect(JSON.stringify(stored)).not.toContain(secret);
  expect(JSON.stringify(stored)).toContain("[redacted]");
}, 20_000);

it("reads the owner's GitHub App from a session object, and talks to GitHub itself", async () => {
  await connectOwnerApp();

  const requested: string[] = [];

  mockFetch(async (input) => {
    const url = new URL(String(input));

    requested.push(url.pathname);

    if (url.pathname === "/app/installations")
      return Response.json([{ id: 7, account: { login: "example" } }]);

    if (url.pathname === "/app/installations/7/access_tokens")
      return Response.json({
        token: "installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (url.pathname === "/installation/repositories")
      return Response.json({
        repositories: [
          {
            full_name: repository,
            default_branch: "main",
            private: false,
            visibility: "public",
            description: "Example",
          },
        ],
      });

    throw new Error(`unexpected GitHub request ${url.pathname}`);
  });

  const { name, stub } = spawned();

  // Capture the snapshot the session object actually receives from `owner`.
  let borrowed: unknown;

  await runInDurableObject(env.AGENT.getByName(name), (agent) => {
    const services = agent["ownerServices"];
    const github = services.github.bind(services);

    services.github = async () => {
      const state = await github();

      borrowed = state;

      return state;
    };
  });

  // The repository listing is GitHub's: the session object signs the App JWT with the borrowed key
  // and calls the API itself, rather than asking `owner` for every answer. Before the App was
  // borrowed this answered `{ error: "Connect a GitHub App first" }`, though `owner` had one.
  expect(await stub.githubRepositories(true)).toEqual({
    repositories: [
      {
        fullName: repository,
        defaultBranch: "main",
        private: false,
        description: "Example",
        registered: true,
      },
    ],
  });

  // `owner` holds the App; the session object answers with the same configuration, not a copy.
  expect(await stub.githubStatus()).toEqual({
    connected: true,
    owner: "example",
    appSlug: "dolly-test",
    installUrl: "https://github.com/apps/dolly-test/installations/new",
    settingsUrl: "https://github.com/settings/apps/dolly-test",
    ingress,
    senders: ["reviewer"],
  });
  expect(requested).toEqual(
    expect.arrayContaining([
      "/app/installations",
      "/app/installations/7/access_tokens",
      "/installation/repositories",
    ]),
  );

  // Borrowing is not copying: no App state, key or secret reaches the session object's storage.
  const kept = await runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).entries(),
  ]);

  expect(kept.map(([key]) => key).filter((key) => key.startsWith("github:"))).toEqual([]);
  expect(JSON.stringify(kept)).not.toContain(WEBHOOK_SECRET);
  expect(JSON.stringify(kept)).not.toContain("BEGIN RSA PRIVATE KEY");

  // The borrowed snapshot is reduced: the App's private key signs its JWTs, but neither the
  // webhook signing secret nor the App's client id leaves `owner`.
  const snapshot = JSON.stringify(borrowed);

  expect(snapshot).not.toContain(WEBHOOK_SECRET);
  expect(snapshot).not.toContain("webhook_secret");
  expect(snapshot).not.toContain("client-id");
  expect(snapshot).not.toContain("client_id");
  expect(snapshot).toContain("BEGIN RSA PRIVATE KEY");
  expect(borrowed).toMatchObject({ "github:webhook": { senders: ["reviewer"] } });
});

it("asks owner for the borrowed GitHub App once per cache window", async () => {
  await connectOwnerApp();

  const { name, stub } = spawned();

  // Count the cache misses on the session object's side: `BorrowedGitHubState` calls this only
  // when its in-memory copy has expired, so this is the RPC count too.
  let lent = 0;

  await runInDurableObject(env.AGENT.getByName(name), (agent) => {
    const services = agent["ownerServices"];
    const github = services.github.bind(services);

    services.github = () => {
      lent += 1;

      return github();
    };
  });

  // `status` reads connected, ingress and the webhook; the enrolled list reads accounts, connected
  // and the repository cache. The in-memory snapshot serves all six reads after one RPC.
  expect(await stub.githubStatus()).toMatchObject({ connected: true });
  expect(await stub.githubRepositories(false)).toEqual({
    repositories: [
      { fullName: repository, defaultBranch: "main", private: false, description: "Example" },
    ],
  });
  expect(lent).toBe(1);
});

it("refuses every GitHub App change from a session object, leaving owner's App alone", async () => {
  await connectOwnerApp();

  const github = mockFetch(async () => {
    throw new Error("a refused GitHub change must not reach GitHub");
  });

  const { stub } = spawned();

  // Connect, account changes and the ingress URL are `owner`'s; a session object is told so
  // before it can read a pending setup or patch the App on GitHub.
  for (const call of [
    () =>
      stub.githubStart(
        { owner: "example", ownerType: "organization", ingress, repositories: [repository] },
        "https://dolly.example",
      ),
    () => stub.githubComplete("state", "code"),
    () => stub.githubConfigureAccounts({ accounts: ["intruder"] }),
    () => stub.githubConfigureIngress("https://other.example/hooks/github"),
    () => stub.githubConfigureWebhook({ senders: [] }),
    () => stub.githubEnrollRepository(repository, true),
  ])
    expect(await refusal(call())).toContain("owner only");

  // Nothing reached GitHub, and `owner`'s App state is exactly what it was.
  expect(github).not.toHaveBeenCalled();
  expect(
    await runInDurableObject(owner(), (_, state) => state.storage.get("github:accounts")),
  ).toEqual(["example"]);
  expect(await runInDurableObject(owner(), (_, state) => state.storage.get("github:ingress"))).toBe(
    ingress,
  );
  expect(
    await runInDurableObject(owner(), (_, state) => state.storage.get("github:repositories")),
  ).toEqual([
    { fullName: repository, defaultBranch: "main", private: false, description: "Example" },
  ]);
  expect(
    await runInDurableObject(owner(), (_, state) => state.storage.get("github:connected")),
  ).toEqual({ app });
  expect(
    await runInDurableObject(owner(), (_, state) => state.storage.get("github:webhook")),
  ).toEqual({ secret: WEBHOOK_SECRET, senders: ["reviewer"] });
});

it("credits the owner on a session object's commits, without keeping the sign-in", async () => {
  await connectOwnerApp();

  // The browser sign-in state is `owner`'s; the public commit identity it carries is what a
  // session object's commits must credit.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("auth:owner", { id: 42, login: "example" }),
  );

  const requests: string[] = [];

  mockFetch(async (input, init) => {
    const url = new URL(String(input));

    // The App's bot user, for the author identity both objects resolve through the borrowed App.
    if (url.pathname.startsWith("/users/")) return Response.json({ id: 99 });

    requests.push(await new Response(init?.body).text());

    return answer("Committed");
  });

  const { publicId, name, stub } = spawned();

  await adopt(stub, publicId);
  await stub.prompt(publicId, "Commit the change", crypto.randomUUID());

  await expect.poll(() => requests.length, { timeout: 8000 }).toBeGreaterThan(0);

  // The prompt's commit-trailer instruction names the signed-in owner, read through OwnerServices.
  expect(
    requests.some((body) =>
      body.includes("Co-authored-by: example <42+example@users.noreply.github.com>"),
    ),
  ).toBe(true);

  // The sandbox commit environment (bot author plus DOLLY_GIT_COAUTHOR) is exactly `owner`'s.
  const [ownerGit, sessionGit] = await Promise.all([
    runInDurableObject(owner(), (agent) => agent["agentGitEnv"]()),
    runInDurableObject(env.AGENT.getByName(name), (agent) => agent["agentGitEnv"]()),
  ]);

  expect(sessionGit).toEqual(ownerGit);
  expect(sessionGit).toMatchObject({
    GIT_AUTHOR_NAME: "dolly-test[bot]",
    DOLLY_GIT_COAUTHOR: "example <42+example@users.noreply.github.com>",
  });

  // Borrowing the identity does not copy the browser sign-in: no `auth:owner` is stored here.
  expect((await keys(name)).filter((key) => key.startsWith("auth:"))).toEqual([]);
});

it("does not leave a session object waking for the owner's draft sweep", async () => {
  const { publicId, name, stub } = spawned();
  const adopted = await adopt(stub, publicId);

  if (!("conversationId" in adopted)) throw new Error("the session object adopted nothing");

  const after = await runInDurableObject(env.AGENT.getByName(name), async (agent, state) => {
    // A successful open_pull_request without GitHub: the bookkeeping after the reply is the path
    // that used to leave a deadline this object could never advance.
    Object.assign(agent, {
      githubExecute: async () => ({
        ok: true as const,
        result: {
          kind: "pull_request" as const,
          number: 8,
          url: "https://github.com/example/project/pull/8",
        },
      }),
    });

    // SAFETY: `adopt` answers this object's own numeric conversation id as a string.
    const conversation = Number(adopted.conversationId) as ConversationId;

    const reply = await agent["githubForSession"](
      conversation,
      {
        operation: {
          action: "open_pull_request",
          repository,
          branch: "dolly/work",
          base: "main",
          title: "A change",
          body: "Details",
        },
      },
      {},
    );

    return {
      reply,
      // SAFETY: the field is always a number; the test reads it to prove it stays Infinity.
      draftWatchAt: agent["draftWatchAt"] as number,
      stored: await state.storage.get("draft-watch:next"),
      alarm: await state.storage.getAlarm(),
    };
  });

  expect(after.reply).toMatchObject({ ok: true, result: { kind: "pull_request", number: 8 } });

  // Draft watching is `owner`'s: no deadline is stored, none is kept in memory, and no alarm is
  // left at one this object would wake for again and again.
  expect(after.stored).toBeUndefined();
  expect(after.draftWatchAt).toBe(Infinity);

  if (after.alarm !== null) expect(after.alarm).toBeGreaterThan(Date.now());
});

it("stops serving a private conversation's cursor pages once its account is revoked", async () => {
  await connectOwnerApp();

  mockFetch(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";

    if (url.pathname === "/app/installations") return Response.json([{ id: 7 }]);

    if (url.pathname === "/app/installations/7/access_tokens")
      return Response.json({
        token: "installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (url.pathname === `/repos/${repository}` && method === "GET")
      return Response.json({ private: true });

    if (url.pathname === `/repos/${repository}/installation`) return Response.json({ id: 7 });

    if (url.pathname === `/repos/${repository}/issues/8/comments`)
      return Response.json([
        {
          id: 1,
          user: { login: "someone" },
          created_at: "2026-12-10T00:00:00Z",
          html_url: "https://github.com/example/project/issues/8#issuecomment-1",
          body: "private detail ".repeat(4_000),
        },
      ]);

    if (url.pathname === `/repos/${repository}/pulls/8/comments`) return Response.json([]);

    if (url.pathname === `/repos/${repository}/pulls/8/reviews`) return Response.json([]);

    if (url.pathname === "/graphql")
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
            },
          },
        },
      });

    throw new Error(`unexpected GitHub request ${method} ${url.pathname}`);
  });

  const { name } = spawned();

  const first = await runInDurableObject(env.AGENT.getByName(name), (agent) =>
    agent.githubExecute({
      operation: { action: "list_pull_request_comments", repository, number: 8 },
    }),
  );

  if (!("result" in first) || first.result.kind !== "pull_request_comments")
    throw new Error(`the first read returned ${JSON.stringify(first)}`);

  // SAFETY: the comments reply's `data` is its cursor envelope; the assertions below check it.
  const data = first.result.data as { cursor: string; next_page: number | null };

  expect(data.next_page).toBe(2);

  const cursor = data.cursor;

  // `owner` revokes the account the pages were read under. The pages are already in the session
  // object's memory; the next cursor read must not serve them.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("github:accounts", ["another-owner"]),
  );

  const second = await runInDurableObject(env.AGENT.getByName(name), (agent) =>
    agent.githubExecute({
      operation: {
        action: "list_pull_request_comments",
        repository,
        number: 8,
        cursor,
        page: 2,
      },
    }),
  );

  expect(second.ok).toBe(false);

  if (!second.ok) expect(second.message).toContain("GitHub repository owner is not allowed");
});

it("borrows the commit identity once for repeated shell environments", async () => {
  await connectOwnerApp();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("auth:owner", { id: 42, login: "example" }),
  );

  mockFetch(async (input) => {
    if (new URL(String(input)).pathname.startsWith("/users/")) return Response.json({ id: 99 });

    throw new Error("a shell environment needs no model request");
  });

  const { publicId, name, stub } = spawned();

  await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });

  const first = await runInDurableObject(env.AGENT.getByName(name), (agent) =>
    agent["agentGitEnv"](),
  );

  const second = await runInDurableObject(env.AGENT.getByName(name), (agent) =>
    agent["agentGitEnv"](),
  );

  expect(second).toEqual(first);

  const calls = await runInDurableObject(owner(), (agent) => agent["rows"].snapshot().calls);

  // The App snapshot is cached and the identity is memoized: two shell environments, one of each
  // RPC, not one per command.
  expect(calls["ownerServices.github"]).toBe(1);
  expect(calls["ownerServices.coauthor"]).toBe(1);
});

it("drops a borrowed App key it cannot reduce", async () => {
  // A stored App that no longer decodes must not be lent with its secrets intact.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      "github:connected": {
        app: { id: "not-a-number", pem: "unreduced", webhook_secret: WEBHOOK_SECRET },
      },
      "github:webhook": { secret: WEBHOOK_SECRET },
    }),
  );

  const { stub } = spawned();
  const lent = await owner().ownerGitHub();

  expect(lent).not.toHaveProperty("github:connected");
  expect(lent).not.toHaveProperty("github:webhook");
  expect(JSON.stringify(lent)).not.toContain(WEBHOOK_SECRET);
  expect(await stub.githubStatus()).toEqual({ connected: false });
});

it("keeps a revoked account's private names in the session object's guard", async () => {
  await connectOwnerApp();
  await owner().githubConfigureAccounts({ accounts: ["example", "another-owner"] });

  const posted: string[] = [];

  mockFetch(async (input, init) => {
    const path = new URL(String(input)).pathname;
    const token = new Headers(init?.headers).get("authorization");

    if (path === "/app/installations")
      return Response.json([
        { id: 7, account: { login: "example" } },
        { id: 8, account: { login: "another-owner" } },
      ]);

    if (path.endsWith("/installation")) return Response.json({ id: 7 });

    if (path.endsWith("/access_tokens"))
      return Response.json({
        token: path.includes("/7/") ? "example-token" : "another-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    // Each installation lists only its own account's repositories, as GitHub does.
    if (path === "/installation/repositories")
      return Response.json({
        repositories: token?.includes("another-token")
          ? [{ full_name: "another-owner/handbook", private: true, visibility: "internal" }]
          : [{ full_name: repository, private: false, visibility: "public" }],
      });

    if (path === `/repos/${repository}`)
      return Response.json({ default_branch: "main", private: false });

    if (init?.method === "POST") {
      posted.push(path);

      return Response.json(
        { number: 49, html_url: "https://github.com/example/project/pull/49" },
        { status: 201 },
      );
    }

    throw new Error(`Unexpected GitHub request ${init?.method ?? "GET"} ${path}`);
  });

  const { publicId, name, stub } = spawned();

  await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });

  // Warm the session object's visibility list while another-owner is still allowed.
  const available = await stub.githubRepositories(true);

  if (!("repositories" in available)) throw new Error(`listing failed: ${available.error}`);

  expect(available.repositories.map((entry) => entry.fullName)).toContain("another-owner/handbook");

  await owner().githubConfigureAccounts({ accounts: ["example"] });
  await runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const borrowed = agent["borrowedGitHub"];

    if (borrowed === undefined) throw new Error("a session object borrows the App state");

    await borrowed.refresh();
  });

  // Revoking the account must not make its internal repository safe to name in a public PR.
  const refused = await stub.githubExecute({
    operation: {
      action: "open_pull_request",
      repository,
      branch: "dolly/session-1",
      base: "main",
      title: "Speed up checkouts",
      body: "Copied from another-owner/handbook.",
    },
  });

  expect(refused).toMatchObject({ ok: false, code: "names_private_repository" });
  expect(posted).toEqual([]);
});

it("gives a grandchild its root's MCP scope through the walk, and nothing from a GitHub root", async () => {
  await saveOwnerServer();

  const { handler } = model([
    () => answer("Noted"),
    () => answer("Noted too"),
    () => answer("Third"),
  ]);

  network({
    "POST https://api.openai.com/*": handler,
    "POST https://chatgpt.com/*": handler,
  });

  await owner().setSessionObjects(true);

  // web root → hosted worker → grandchild: `owner` walks two `child-parent:` records, and the root
  // whose origin and automation run decide the scope is the web session, so every server is in.
  const parent = await webParent();

  const worker = await owner().spawnChild(parent, {
    content: "Say hello",
    requestId: crypto.randomUUID(),
  });

  if (!worker || "error" in worker) throw new Error(`spawn refused`);

  const workerHome = env.AGENT.getByName(sessionObjectNameOf(worker.id));

  const grandchild = await workerHome.spawnChild(worker.id, {
    content: "Say hello twice",
    requestId: crypto.randomUUID(),
  });

  if (!grandchild || "error" in grandchild) throw new Error(`second spawn refused`);

  const borrowed = await owner().ownerMcp(grandchild.id);

  expect(borrowed.scope).toEqual({});
  expect(Object.keys(borrowed.servers)).toContain("linear");

  // GitHub root → hosted worker → grandchild: the same walk reaches a parent that was not started
  // from the web, so nothing is handed over. A grandchild cannot borrow what its root may not.
  const external = await owner().createSession({});

  if (!("id" in external)) throw new Error("owner could not create the parent session");

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      (await tx.doc(GitHubThreads)).threads = {
        "owner/repo#1@sha": { id: await ownerConversationOf(external.id), events: {} },
      };
    }, BACKGROUND_CONTEXT),
  );

  const externalWorker = await owner().spawnChild(external.id, {
    content: "Say hello",
    requestId: crypto.randomUUID(),
  });

  if (!externalWorker || "error" in externalWorker) throw new Error(`spawn refused`);

  const externalGrandchild = await env.AGENT.getByName(
    sessionObjectNameOf(externalWorker.id),
  ).spawnChild(externalWorker.id, {
    content: "Say hello twice",
    requestId: crypto.randomUUID(),
  });

  if (!externalGrandchild || "error" in externalGrandchild) throw new Error(`second spawn refused`);

  const refused = await owner().ownerMcp(externalGrandchild.id);

  expect(refused.scope).toBe(false);
  expect(refused.servers).toEqual({});
}, 60_000);

/** `child-parent:` for an id nothing spawned, as a hand-written or stale record would be. */
function recordParent(publicId: string, parent: string) {
  return runInDurableObject(owner(), (_, state) =>
    state.storage.put(remoteParentKey(publicId), parent),
  );
}

it("resolves a parent by its record, not its shape: a decimal naming no conversation refuses", async () => {
  // A canonical decimal that names no conversation in `owner`: the old shape test would have taken
  // it for a local parent, and the walk must not.
  const ghost = spawned();

  await recordParent(ghost.publicId, "424242");

  // Both predicates that read `hostedFrom` refuse it: no MCP, and no `dolly` read.
  expect(await owner().ownerMcp(ghost.publicId)).toMatchObject({ scope: false, servers: {} });
  expect(
    await owner().selfQueryFor({ caller: ghost.publicId, request: { action: "list_sessions" } }),
  ).toMatchObject({ ok: false });
});

it("refuses the scope for a cycle, an over-long chain and a dangling hop, without hanging", async () => {
  // A two-cycle: the walk is bounded, so it answers rather than following it forever.
  const [first, second] = [spawned(), spawned()];

  await recordParent(first.publicId, second.publicId);
  await recordParent(second.publicId, first.publicId);

  expect(await owner().ownerMcp(first.publicId)).toMatchObject({ scope: false, servers: {} });

  // Six hosted hops, then nothing: longer than the walk allows.
  const chain = Array.from({ length: 6 }, () => spawned());

  for (const [index, hop] of chain.entries())
    await recordParent(hop.publicId, chain[index + 1]?.publicId ?? mintPublicId());

  expect(await owner().ownerMcp(chain[0]!.publicId)).toMatchObject({ scope: false, servers: {} });

  // One hop that names an id `owner` never recorded: the chain is broken, so the scope is refused.
  const dangling = spawned();

  await recordParent(dangling.publicId, mintPublicId());

  expect(await owner().ownerMcp(dangling.publicId)).toMatchObject({ scope: false, servers: {} });
});

it("narrows a grandchild's scope to its root's run, and refuses a refresh outside it", async () => {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("mcp:servers", {
      linear: {
        type: "http",
        id: "linear-1",
        url: MCP_URL,
        headers: { Authorization: MCP_HEADER },
      },
      posthog: { type: "http", id: "posthog-1", url: "https://mcp.posthog.example/mcp" },
    }),
  );

  const { handler } = model([() => answer("Noted"), () => answer("Noted too")]);

  network({
    "POST https://api.openai.com/*": handler,
    "POST https://chatgpt.com/*": handler,
  });

  await owner().setSessionObjects(true);

  // The root's run allows one server; two hops away, the grandchild inherits exactly that.
  const root = await webParent();
  const rootConversation = await ownerConversationOf(root);

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      (await tx.doc(AutomationRunDoc, rootConversation)).run = {
        automationId: "nightly",
        name: "Nightly",
        trigger: "manual",
        mcpServers: ["linear"],
      };
    }, BACKGROUND_CONTEXT),
  );

  const worker = await owner().spawnChild(root, {
    content: "Say hello",
    requestId: crypto.randomUUID(),
  });

  if (!worker || "error" in worker) throw new Error(`spawn refused`);

  const grandchild = await env.AGENT.getByName(sessionObjectNameOf(worker.id)).spawnChild(
    worker.id,
    { content: "Say hello twice", requestId: crypto.randomUUID() },
  );

  if (!grandchild || "error" in grandchild) throw new Error(`second spawn refused`);

  const borrowed = await owner().ownerMcp(grandchild.id);

  expect(borrowed.scope).toEqual({ allow: ["linear"] });
  expect(Object.keys(borrowed.servers)).toEqual(["linear"]);

  // A refresh for a server the root's run does not allow is refused in `owner` for a grandchild
  // too — the same refusal a worker one hop out gets.
  expect(
    await owner().ownerMcpRefresh(grandchild.id, "posthog", {
      serverId: "posthog-1",
      epoch: 0,
      serverUrl: "https://mcp.posthog.example/mcp",
    }),
  ).toBeUndefined();
}, 60_000);
