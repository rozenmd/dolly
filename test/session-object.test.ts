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
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import { attachmentPath } from "../src/attachment-files";
import { mockFetch } from "./titles";
import { sessionObjectName } from "../src/session-home";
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

  await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });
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
  const adopted = await stub.adopt({ publicId, spawnKey: crypto.randomUUID(), model: MODEL });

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
