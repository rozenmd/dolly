import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { mockFetch } from "./titles";
import { sessionObjectNameOf } from "./session-id";
import { mintObjectSessionId, mintPublicId } from "../src/session-id";
import { homeKey } from "../src/session-home";
import { sessionOriginKey } from "../src/session-origin";
import { sessionMetadataKey } from "../src/model-defaults";
import { GitHubThreads } from "../src/github-inbox";
import { Children, SessionIndex } from "../src/coordination";
import { ConversationWorkspace } from "../src/workspace";
import { Agent } from "../src/agent";

const ACCESS = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const REFRESH = "test-refresh";

const MODEL = "gpt-6-luna";

const owner = () => env.AGENT.getByName("owner");

const object = (publicId: string) => env.AGENT.getByName(sessionObjectNameOf(publicId));

function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

function countStorage() {
  return runInDurableObject(owner(), (_, state) => {
    const spies = {
      get: vi.spyOn(state.storage, "get"),
      put: vi.spyOn(state.storage, "put"),
      list: vi.spyOn(state.storage, "list"),
      delete: vi.spyOn(state.storage, "delete"),
    };

    for (const spy of Object.values(spies)) spy.mockClear();

    return spies;
  });
}

function getKeys(call: readonly unknown[]): string[] {
  const [first] = call;

  return Array.isArray(first) ? first.map(String) : [String(first)];
}

function counted(spies: {
  get: { mock: { calls: readonly unknown[][] } };
  put: { mock: { calls: readonly unknown[][] } };
  list: { mock: { calls: readonly unknown[][] } };
  delete: { mock: { calls: readonly unknown[][] } };
}) {
  return {
    get: spies.get.mock.calls.length,
    put: spies.put.mock.calls.length,
    list: spies.list.mock.calls.length,
    delete: spies.delete.mock.calls.length,
  };
}

function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_homed",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_homed", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_homed",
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

async function webSessionInOwner(workspace?: { repository: string }) {
  await owner().setSessionObjects(false);

  const created = await owner().createSession(workspace === undefined ? {} : { workspace });

  if (!("id" in created)) throw new Error(`owner refused the start: ${JSON.stringify(created)}`);

  const conversation = await stored<ConversationId>("owner", `session:${created.id}`);

  if (conversation === undefined) throw new Error(`owner hosts no session ${created.id}`);

  return { publicId: created.id, conversation };
}

async function webSessionInObject(workspace?: { repository: string }) {
  await owner().setSessionObjects(false, undefined, { web: true });

  const input = { model: MODEL, requestId: crypto.randomUUID() };

  const created = await owner().createWebSession(
    workspace === undefined ? input : { ...input, workspace },
  );

  if ("error" in created) throw new Error(`the web creation was refused: ${created.error}`);

  return created.publicId;
}

async function workerInObject(
  parentPublicId: string,
  request: { content?: string; mode?: "ask" | "code" | "scratch" } = {},
) {
  await owner().setSessionObjects(true);

  const spawned = await owner().spawnChild(parentPublicId, {
    content: request.content ?? "Do the worker's thing",
    requestId: crypto.randomUUID(),
    ...(request.mode !== undefined && { mode: request.mode }),
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned.id;
}

function adoptedConversation(publicId: string) {
  return runInDurableObject(object(publicId), (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${publicId} adopted no conversation`);

    return adopted.conversation;
  });
}

function startedFromWeb(agent: Agent, conversation: ConversationId) {
  return agent["startedFromWeb"](conversation);
}

const idle = (publicId: string) =>
  expect
    .poll(
      async () =>
        await object(publicId)
          .status()
          .then((status) => status.state)
          .catch(() => "unreadable"),
      { timeout: 60_000, interval: 100 },
    )
    .toBe("idle");

function statusIn(name: string, caller: ConversationId, id: string) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) =>
    Effect.runPromise(agent["coordination"].status(caller, id)),
  );
}

function cancelIn(name: string, caller: ConversationId, id: string) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) =>
    Effect.runPromise(agent["coordination"].cancel(caller, id)),
  );
}

function waitIn(
  name: string,
  caller: ConversationId,
  input: { session_id?: string; session_ids?: string[]; timeout_minutes?: number },
) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) =>
    agent["ciWaiter"].waitFor(
      caller,
      { kind: "session_turn" as const, ...input },
      BACKGROUND_CONTEXT,
    ),
  );
}

const unknownSession = (id: string) => `No task/session with id \`${id}\`.`;

const notReachable = (id: string) => `\`${id}\` is not a task this session spawned or its parent.`;

async function seedSecret(secret: string, provider = "openai") {
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put(`credential:${provider}`, {
      type: "oauth",
      access: ACCESS,
      refresh: secret,

      expires: Date.now() + 30 * 86_400_000,
    });
  });
}

async function nameSession(conversation: ConversationId, title: string) {
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put(sessionMetadataKey(conversation), { title });
  });
}

async function startHostedTurn(publicId: string, content: string) {
  const started = await owner().prompt(publicId, content, crypto.randomUUID());

  if (!started || "error" in started)
    throw new Error(`owner refused the prompt: ${JSON.stringify(started)}`);
}

async function hostedState(caller: ConversationId, id: string) {
  const read = await statusIn("owner", caller, id);

  return read.ok ? read.state : `refused: ${read.error}`;
}

function blockTurns() {
  let aborted = 0;

  mockFetch(
    async (_, init) =>
      await new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => {
            aborted++;
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      }),
  );

  return () => aborted;
}

function failedTurn(input: {
  prompt: string;
  command: string;
  result: string;
  reply: string;
  error: string;
}): { kind: string; model: Message[] }[] {
  const called: Message = {
    role: "assistant",
    content: [
      { type: "toolCall", id: "call_failed", name: "shell", arguments: { command: input.command } },
    ],
    api: "openai-responses",
    provider: "openai",
    model: MODEL,
    usage: ZERO_USAGE,
    stopReason: "toolUse",
    timestamp: 0,
  };

  const failed: Message = {
    role: "assistant",
    content: [{ type: "text", text: input.reply }],
    api: "openai-responses",
    provider: "openai",
    model: MODEL,
    usage: ZERO_USAGE,
    stopReason: "error",
    errorMessage: input.error,
    timestamp: 1,
  };

  const result: ToolResultMessage = {
    role: "toolResult",
    toolCallId: "call_failed",
    toolName: "shell",
    content: [{ type: "text", text: input.result }],
    isError: true,
    timestamp: 0,
  };

  return [
    { kind: "pi.user", model: [{ role: "user", content: input.prompt, timestamp: 0 }] },
    { kind: "pi.assistant", model: [called] },
    { kind: "pi.tool-result", model: [result] },
    { kind: "pi.assistant", model: [failed] },
  ];
}

const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function shellEntries(
  id: string,
  command: string,
  result: { isError: boolean; text: string },
): { kind: string; model: Message[] }[] {
  return [
    {
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          content: [{ type: "toolCall", id, name: "shell", arguments: { command } }],
          api: "openai-responses",
          provider: "openai",
          model: MODEL,
          usage: ZERO_USAGE,
          stopReason: "toolUse",
          timestamp: 0,
        },
      ],
    },
    {
      kind: "pi.tool-result",
      model: [
        {
          role: "toolResult",
          toolCallId: id,
          toolName: "shell",
          content: [{ type: "text", text: result.text }],
          isError: result.isError,
          timestamp: 0,
        },
      ],
    },
  ];
}

async function seedEntries(
  name: string,
  conversation: ConversationId,
  entries: { kind: string; model: Message[] }[],
) {
  await runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      for (const entry of entries) await tx.appendEntry(conversation, entry);
    }, BACKGROUND_CONTEXT);
  });
}

async function recordSpawnedBy(parentPublicId: string, childPublicId: string) {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(`child-parent:${childPublicId}`, parentPublicId),
  );
}

const cannotCancel = (id: string) =>
  `\`${id}\` was not spawned by this session; cancel_task only cancels tasks this session started with spawn_task.`;

const nothingToCancel = (id: string) =>
  `Nothing to cancel on \`${id}\` (idle, done, or an external run this server doesn't own).`;

beforeEach(async () => {
  await reset();

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access: ACCESS,
      refresh: REFRESH,

      expires: Date.now() + 30 * 86_400_000,
    });
  });

  mockFetch(async () => answer("Noted"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("reads a parentless web session in its own object from a web session owner hosts", async () => {
  const sender = await webSessionInOwner();
  const target = await webSessionInObject();

  expect(
    await runInDurableObject(owner(), (agent) => startedFromWeb(agent, sender.conversation)),
  ).toBe(true);

  const asked = vi.spyOn(Agent.prototype, "statusFrom");
  const read = await statusIn("owner", sender.conversation, target);

  if (!read.ok) throw new Error(`the status was refused: ${read.error}`);

  expect(read.state).toBe("done");
  expect(read.text).toContain(`Task \`${target}\` — *done* (idle)`);
  expect(read.text).toContain("*Recent transcript:*");

  expect(read.text).not.toContain("createdAt=");
  expect(read.text).not.toContain(MODEL);

  expect(asked).not.toHaveBeenCalled();
}, 120_000);

it("reads another session's worker from a web-rooted caller, as main lets it reach any session", async () => {
  const sender = await webSessionInOwner();

  const other = await webSessionInOwner();
  const worker = await workerInObject(other.publicId);

  await idle(worker);

  const read = await statusIn("owner", sender.conversation, worker);

  if (!read.ok) throw new Error(`the status was refused: ${read.error}`);

  expect(read.text).toContain(`Task \`${worker}\` — *done* (idle)`);

  expect(await cancelIn("owner", sender.conversation, worker)).toBe(cannotCancel(worker));
  expect(await cancelIn("owner", sender.conversation, sender.publicId)).toBe(
    cannotCancel(sender.publicId),
  );
}, 120_000);

it("refuses a reader who is not web-rooted, and a read-only one, exactly as main does", async () => {
  const sender = await webSessionInOwner({ repository: "octo/app" });
  const target = await webSessionInObject();

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const threads = await tx.doc(GitHubThreads);

      threads.threads["octo/app#1"] = { id: sender.conversation, events: {} };
    }, BACKGROUND_CONTEXT);
  });

  expect(
    await runInDurableObject(owner(), (agent) => startedFromWeb(agent, sender.conversation)),
  ).toBe(false);

  expect(await statusIn("owner", sender.conversation, target)).toEqual({
    ok: false,
    error: notReachable(target),
  });

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const threads = await tx.doc(GitHubThreads);
      const workspace = await tx.doc(ConversationWorkspace, sender.conversation);

      delete threads.threads["octo/app#1"];

      const config = workspace.config;

      if (config === undefined || config === null)
        throw new Error("the sender has no checkout config to make read-only");

      config.readOnly = true;
    }, BACKGROUND_CONTEXT);
  });

  expect(
    await runInDurableObject(owner(), (agent) => startedFromWeb(agent, sender.conversation)),
  ).toBe(true);

  expect(await statusIn("owner", sender.conversation, target)).toEqual({
    ok: false,
    error: notReachable(target),
  });
}, 120_000);

it("reads and refuses from a session in its own object, through owner's records alone", async () => {
  const sender = await webSessionInObject();
  const target = await webSessionInObject();
  const conversation = await adoptedConversation(sender);

  expect(
    await runInDurableObject(object(sender), (agent) => startedFromWeb(agent, conversation)),
  ).toBe(true);

  const asked = vi.spyOn(Agent.prototype, "statusFrom");

  const read = await statusIn(sessionObjectNameOf(sender), conversation, target);

  if (!read.ok) throw new Error(`the status was refused: ${read.error}`);

  expect(read.text).toContain(`Task \`${target}\` — *done* (idle)`);
  expect(asked).toHaveBeenCalledWith(sender, target, 12, false);

  expect(await cancelIn(sessionObjectNameOf(sender), conversation, target)).toBe(
    cannotCancel(target),
  );
  expect(asked).toHaveBeenCalledTimes(1);
}, 120_000);

it("refuses a session in its own object whose root is not the web app, or which is read-only", async () => {
  const target = await webSessionInObject();

  const rooted = await webSessionInOwner({ repository: "octo/app" });

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const threads = await tx.doc(GitHubThreads);

      threads.threads["octo/app#2"] = { id: rooted.conversation, events: {} };
    }, BACKGROUND_CONTEXT);
  });

  const stranger = await workerInObject(rooted.publicId);

  expect(
    await statusIn(sessionObjectNameOf(stranger), await adoptedConversation(stranger), target),
  ).toEqual({ ok: false, error: notReachable(target) });

  const writable = await webSessionInOwner({ repository: "octo/app" });
  const readonly = await workerInObject(writable.publicId, { mode: "ask" });
  const conversation = await adoptedConversation(readonly);
  const asked = vi.spyOn(Agent.prototype, "statusFrom");

  expect(await statusIn(sessionObjectNameOf(readonly), conversation, target)).toEqual({
    ok: false,
    error: notReachable(target),
  });
  expect(asked).toHaveBeenCalledWith(readonly, target, 12, true);
}, 180_000);

it("lets a read-only worker read its own parent, and refuses it every stranger", async () => {
  const parent = await webSessionInObject({ repository: "octo/app" });

  const spawned = await runInDurableObject(object(parent), (agent) =>
    agent["spawnChild"](parent, {
      content: "Read only, please",
      requestId: crypto.randomUUID(),
      mode: "ask",
    }),
  );

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  const conversation = await adoptedConversation(spawned.id);

  expect(
    await runInDurableObject(object(spawned.id), (agent) => agent["isReadOnly"](conversation)),
  ).toBe(true);

  const read = await statusIn(sessionObjectNameOf(spawned.id), conversation, parent);

  if (!read.ok) throw new Error(`the parent's status was refused: ${read.error}`);

  expect(read.text).toContain(`Task \`${parent}\` — *done* (idle)`);

  const stranger = await webSessionInObject();

  expect(await statusIn(sessionObjectNameOf(spawned.id), conversation, stranger)).toEqual({
    ok: false,
    error: notReachable(stranger),
  });
}, 180_000);

it("reads a session owner hosts from a session in its own object, as an owner-hosted caller does", async () => {
  const SECRET = "the-owner-only-refresh-token";

  await seedSecret(SECRET);

  const target = await webSessionInOwner();

  const hosted = await webSessionInOwner();

  const reply = `${"y".repeat(263)}${SECRET}${"z".repeat(568)}`;

  mockFetch(async () => answer(reply));

  await startHostedTurn(target.publicId, `${"x".repeat(275)}${SECRET}`);

  await expect
    .poll(() => hostedState(hosted.conversation, target.publicId), { timeout: 60_000 })
    .toBe("done");

  await nameSession(target.conversation, `Remember ${SECRET}`);

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const workspace = await tx.doc(ConversationWorkspace, target.conversation);

      workspace.config = {
        repository: `octo/${SECRET}`,
        branch: `dolly/${SECRET}`,
        ref: "HEAD",
        networkHosts: [],
      };
    }, BACKGROUND_CONTEXT);
  });

  await runInDurableObject(owner(), async (agent) => {
    const invoked = (id: string, name: string, args: Record<string, string>): Message => ({
      role: "assistant",
      content: [{ type: "toolCall", id, name, arguments: args }],
      api: "openai-responses",
      provider: "openai",
      model: MODEL,
      usage: ZERO_USAGE,
      stopReason: "toolUse",
      timestamp: 0,
    });

    const result = (
      id: string,
      name: string,
      text: string,
      isError: boolean,
    ): ToolResultMessage => ({
      role: "toolResult",
      toolCallId: id,
      toolName: name,
      content: [{ type: "text", text }],
      isError,
      timestamp: 0,
    });

    await agent["harness"].commit(async (tx) => {
      for (const message of [
        invoked("call_command", "shell", { command: `echo ${"c".repeat(50)}${SECRET}` }),
        result("call_command", "shell", JSON.stringify({ exitCode: 0, stdout: "ok" }), false),

        invoked("call_failed", "shell", { command: `cat ${"d".repeat(192)}${SECRET}` }),
        result("call_failed", "shell", `${"e".repeat(195)}${SECRET}${"f".repeat(500)}`, true),

        invoked("call_commit", "workspace", {
          action: "commit",
          message: `${"g".repeat(70)}${SECRET}`,
        }),
        result("call_commit", "workspace", JSON.stringify({ ok: true }), false),
      ])
        await tx.appendEntry(target.conversation, {
          kind: message.role === "assistant" ? "pi.assistant" : "pi.tool-result",
          model: [message],
        });
    }, BACKGROUND_CONTEXT);
  });

  const caller = await webSessionInObject();
  const conversation = await adoptedConversation(caller);

  const local = await statusIn("owner", hosted.conversation, target.publicId);

  if (!local.ok) throw new Error(`the local read was refused: ${local.error}`);

  const asked = vi.spyOn(Agent.prototype, "statusFrom");

  const read = await statusIn(sessionObjectNameOf(caller), conversation, target.publicId);

  if (!read.ok) throw new Error(`the status was refused: ${read.error}`);

  expect(asked).toHaveBeenCalledWith(caller, target.publicId, 12, false);
  expect(read.state).toBe(local.state);

  expect(read.text).toContain(`Task \`${target.publicId}\` — *done* (idle)`);
  expect(read.text).toContain(`*Remember [redacted]*`);
  expect(read.text).toContain("*Recent transcript:*");
  expect(read.text).toContain(`• user: ${"x".repeat(200)}`);

  expect(read.text).toContain(`evidence for \`${target.publicId}\``);
  expect(read.text).toContain("branch dolly/[redacted] of octo/[redacted]");
  expect(read.text).not.toContain(`evidence for \`${target.conversation}\``);

  expect(read.text).not.toContain(SECRET);
  expect(read.text).not.toContain(SECRET.slice(0, 4));
  expect(read.text).toContain("[redacted]");

  expect(read.text).toContain("commands run: echo ");
  expect(read.text).toContain("✗ shell: cat ");
  expect(read.text).toContain('git: commit "gg');

  expect(read.text).not.toContain(MODEL);
  expect(read.text).not.toContain("child of");
  expect(read.text).not.toContain("createdAt=");
}, 180_000);

it("lets a session in its own object read the session owner hosts that spawned it", async () => {
  const parent = await webSessionInOwner({ repository: "octo/app" });

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      (await tx.doc(GitHubThreads)).threads["octo/app#41"] = {
        id: parent.conversation,
        events: {},
      };
    }, BACKGROUND_CONTEXT);
  });

  const child = await workerInObject(parent.publicId);
  const conversation = await adoptedConversation(child);

  expect(await stored("owner", `child-parent:${child}`)).toBe(String(parent.conversation));

  const read = await statusIn(sessionObjectNameOf(child), conversation, parent.publicId);

  if (!read.ok) throw new Error(`the parent's status was refused: ${read.error}`);

  expect(read.text).toContain(`Task \`${parent.publicId}\` — *done* (idle)`);

  const stranger = await webSessionInOwner();

  expect(await statusIn(sessionObjectNameOf(child), conversation, stranger.publicId)).toEqual({
    ok: false,
    error: notReachable(stranger.publicId),
  });
}, 180_000);

it("refuses a session owner hosts exactly where an owner-hosted caller is refused", async () => {
  const target = await webSessionInOwner();

  const rooted = await webSessionInOwner({ repository: "octo/app" });

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      (await tx.doc(GitHubThreads)).threads["octo/app#42"] = {
        id: rooted.conversation,
        events: {},
      };
    }, BACKGROUND_CONTEXT);
  });

  const stranger = await workerInObject(rooted.publicId);
  const conversation = await adoptedConversation(stranger);

  expect(await statusIn("owner", rooted.conversation, target.publicId)).toEqual({
    ok: false,
    error: notReachable(target.publicId),
  });
  expect(await statusIn(sessionObjectNameOf(stranger), conversation, target.publicId)).toEqual({
    ok: false,
    error: notReachable(target.publicId),
  });

  const writable = await webSessionInOwner({ repository: "octo/app" });
  const readonly = await workerInObject(writable.publicId, { mode: "ask" });
  const readonlyConversation = await adoptedConversation(readonly);

  expect(
    await runInDurableObject(object(readonly), (agent) =>
      agent["isReadOnly"](readonlyConversation),
    ),
  ).toBe(true);

  expect(
    await statusIn(sessionObjectNameOf(readonly), readonlyConversation, target.publicId),
  ).toEqual({ ok: false, error: notReachable(target.publicId) });

  const parent = await statusIn(
    sessionObjectNameOf(readonly),
    readonlyConversation,
    writable.publicId,
  );

  if (!parent.ok) throw new Error(`the parent's status was refused: ${parent.error}`);

  expect(parent.text).toContain(`Task \`${writable.publicId}\` — *done* (idle)`);

  const unknown = mintPublicId();

  expect(await statusIn(sessionObjectNameOf(stranger), conversation, unknown)).toEqual({
    ok: false,
    error: unknownSession(unknown),
  });

  const bare = String(target.conversation);
  const spies = await countStorage();

  expect(
    await runInDurableObject(owner(), (agent) => agent.statusFrom(stranger, bare, 12, false)),
  ).toEqual({ error: unknownSession(bare) });
  expect(counted(spies)).toEqual({ get: 0, put: 0, list: 0, delete: 0 });

  const self = await countStorage();

  expect(
    await runInDurableObject(owner(), (agent) =>
      agent.statusFrom(target.publicId, target.publicId, 12, false),
    ),
  ).toEqual({ error: notReachable(target.publicId) });
  expect(counted(self)).toEqual({ get: 0, put: 0, list: 0, delete: 0 });
}, 180_000);

it("cancels a task owner hosts that this session spawned, and its children with it", async () => {
  const aborted = blockTurns();

  const caller = await webSessionInObject();
  const conversation = await adoptedConversation(caller);

  const target = await webSessionInOwner();

  await recordSpawnedBy(caller, target.publicId);
  await startHostedTurn(target.publicId, "The target's turn");

  await owner().setSessionObjects(false);

  const spawned = await owner().spawnChild(target.publicId, {
    content: "The target's own child",
    requestId: crypto.randomUUID(),
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  const child = spawned.id;

  const state = async () => {
    const read = await statusIn(sessionObjectNameOf(caller), conversation, target.publicId);

    return read.ok ? read.state : `refused: ${read.error}`;
  };

  await expect.poll(state, { timeout: 30_000 }).toBe("running");

  await expect
    .poll(async () => {
      const read = await statusIn("owner", target.conversation, child);

      return read.ok ? read.state : "refused";
    })
    .toBe("running");

  expect(await cancelIn(sessionObjectNameOf(caller), conversation, target.publicId)).toBe(
    `Cancelled task \`${target.publicId}\`.`,
  );

  await expect.poll(state, { timeout: 30_000 }).toBe("done");

  await expect
    .poll(async () => {
      const read = await statusIn("owner", target.conversation, child);

      return read.ok ? read.state : "refused";
    })
    .toBe("done");

  expect(aborted()).toBeGreaterThanOrEqual(2);
}, 180_000);

it("refuses to cancel a task owner hosts that this session did not spawn, as main does", async () => {
  blockTurns();

  const caller = await webSessionInObject();
  const conversation = await adoptedConversation(caller);

  const observer = await webSessionInOwner();
  const target = await webSessionInOwner();

  await startHostedTurn(target.publicId, "A turn nobody may stop");

  await expect
    .poll(() => hostedState(observer.conversation, target.publicId), { timeout: 30_000 })
    .toBe("running");

  expect(await cancelIn(sessionObjectNameOf(caller), conversation, target.publicId)).toBe(
    cannotCancel(target.publicId),
  );

  expect(await hostedState(observer.conversation, target.publicId)).toBe("running");

  expect(await cancelIn(sessionObjectNameOf(caller), conversation, caller)).toBe(
    cannotCancel(caller),
  );

  const unknown = mintPublicId();

  expect(await cancelIn(sessionObjectNameOf(caller), conversation, unknown)).toBe(
    cannotCancel(unknown),
  );

  const bare = String(target.conversation);
  const spies = await countStorage();

  expect(await cancelIn(sessionObjectNameOf(caller), conversation, bare)).toBe(cannotCancel(bare));
  expect(
    await runInDurableObject(owner(), (agent) => agent.cancelFrom(caller, bare)),
  ).toBeUndefined();
  expect(counted(spies)).toEqual({ get: 0, put: 0, list: 0, delete: 0 });

  const self = await countStorage();

  expect(
    await runInDurableObject(owner(), (agent) =>
      agent.cancelFrom(target.publicId, target.publicId),
    ),
  ).toBeUndefined();
  expect(counted(self)).toEqual({ get: 0, put: 0, list: 0, delete: 0 });
}, 180_000);

it("answers a finished task owner hosts as main answers a finished child", async () => {
  mockFetch(async () => answer("Already done"));

  const caller = await webSessionInObject();
  const conversation = await adoptedConversation(caller);
  const target = await webSessionInOwner();

  await recordSpawnedBy(caller, target.publicId);
  await startHostedTurn(target.publicId, "A turn that is over");

  await expect
    .poll(
      async () => {
        const read = await statusIn(sessionObjectNameOf(caller), conversation, target.publicId);

        return read.ok ? read.state : `refused: ${read.error}`;
      },
      { timeout: 30_000 },
    )
    .toBe("done");

  expect(await cancelIn(sessionObjectNameOf(caller), conversation, target.publicId)).toBe(
    nothingToCancel(target.publicId),
  );
}, 120_000);

it("refuses a worker whose publication was never confirmed, and reads it once it is", async () => {
  const sender = await webSessionInObject();

  const parent = await webSessionInObject();

  const spawned = await runInDurableObject(object(parent), (agent) =>
    agent["spawnChild"](parent, { content: "Half a spawn", requestId: crypto.randomUUID() }),
  );

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  const worker = { id: spawned.id };

  await idle(worker.id);

  await runInDurableObject(object(worker.id), async (agent, state) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error("the worker adopted no session");

    agent["adopted"] = { ...adopted, begun: false };
    await state.storage.put("session-home:adopted", { ...adopted, begun: false });
  });

  await runInDurableObject(object(parent), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const children = await tx.doc(Children, (await agent["adopted"])!.conversation);

      delete children.children[Object.keys(children.children)[0] ?? ""];
    }, BACKGROUND_CONTEXT);
  });

  expect(await owner().recordsChild(worker.id)).toBe(false);
  expect(await object(worker.id).status()).toMatchObject({ published: false });

  expect(
    await statusIn(sessionObjectNameOf(sender), await adoptedConversation(sender), worker.id),
  ).toEqual({ ok: false, error: unknownSession(worker.id) });

  const hosted = await webSessionInOwner();

  expect(await statusIn("owner", hosted.conversation, worker.id)).toEqual({
    ok: false,
    error: unknownSession(worker.id),
  });

  await runInDurableObject(object(worker.id), async (agent, state) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error("the worker adopted no session");

    agent["adopted"] = { ...adopted, begun: true };
    await state.storage.put("session-home:adopted", { ...adopted, begun: true });
  });

  const read = await statusIn(
    sessionObjectNameOf(sender),
    await adoptedConversation(sender),
    worker.id,
  );

  if (!read.ok) throw new Error(`the status was refused: ${read.error}`);

  expect(read.text).toContain(`Task \`${worker.id}\` — *done* (idle)`);
}, 180_000);

it("stops its own child in its own object idempotently, and nothing it did not spawn", async () => {
  const sender = await webSessionInObject();
  const conversation = await adoptedConversation(sender);

  const spawned = await runInDurableObject(object(sender), (agent) =>
    agent["spawnChild"](sender, { content: "Do it", requestId: crypto.randomUUID() }),
  );

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  await idle(spawned.id);

  const first = await cancelIn(sessionObjectNameOf(sender), conversation, spawned.id);
  const second = await cancelIn(sessionObjectNameOf(sender), conversation, spawned.id);

  expect(first).toBe(nothingToCancel(spawned.id));
  expect(second).toBe(first);

  const stranger = await webSessionInObject();

  expect(await cancelIn(sessionObjectNameOf(sender), conversation, stranger)).toBe(
    cannotCancel(stranger),
  );
  expect(await cancelIn(sessionObjectNameOf(sender), conversation, sender)).toBe(
    cannotCancel(sender),
  );
}, 180_000);

it("refuses a session in its own object its own id, whatever started it", async () => {
  const web = await webSessionInObject();

  expect(await statusIn(sessionObjectNameOf(web), await adoptedConversation(web), web)).toEqual({
    ok: false,
    error: notReachable(web),
  });

  const rooted = await webSessionInOwner({ repository: "octo/app" });

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const threads = await tx.doc(GitHubThreads);

      threads.threads["octo/app#3"] = { id: rooted.conversation, events: {} };
    }, BACKGROUND_CONTEXT);
  });

  const github = await workerInObject(rooted.publicId);

  expect(
    await statusIn(sessionObjectNameOf(github), await adoptedConversation(github), github),
  ).toEqual({ ok: false, error: notReachable(github) });

  const writable = await webSessionInOwner({ repository: "octo/app" });
  const readonly = await workerInObject(writable.publicId, { mode: "ask" });
  const conversation = await adoptedConversation(readonly);

  expect(
    await runInDurableObject(object(readonly), (agent) => agent["isReadOnly"](conversation)),
  ).toBe(true);

  expect(await statusIn(sessionObjectNameOf(readonly), conversation, readonly)).toEqual({
    ok: false,
    error: notReachable(readonly),
  });
}, 180_000);

it("fails closed on an unknown id, a mismatched record and a create that never finished", async () => {
  const sender = await webSessionInOwner();
  const unknownId = mintObjectSessionId();

  const spies = await countStorage();

  expect(await statusIn("owner", sender.conversation, unknownId)).toEqual({
    ok: false,
    error: unknownSession(unknownId),
  });
  expect(counted(spies)).toMatchObject({ put: 0, list: 0, delete: 0 });
  expect(counted(spies).get).toBeLessThanOrEqual(2);
  expect(spies.get.mock.calls.flatMap(getKeys).length).toBeLessThanOrEqual(2);

  expect(await cancelIn("owner", sender.conversation, unknownId)).toBe(cannotCancel(unknownId));

  const mismatched = mintObjectSessionId();

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put({
      "homes:any": true,
      [homeKey(mismatched)]: sessionObjectNameOf(mintObjectSessionId()),
      [sessionOriginKey(mismatched)]: { kind: "web", at: Date.now() },
    });
  });

  await owner().hasHomes();

  const mismatch = await countStorage();

  expect(await statusIn("owner", sender.conversation, mismatched)).toEqual({
    ok: false,
    error: unknownSession(mismatched),
  });

  expect(counted(mismatch)).toMatchObject({ put: 0, list: 0, delete: 0 });
  expect(counted(mismatch).get).toBeLessThanOrEqual(3);
  expect(mismatch.get.mock.calls.flatMap(getKeys).length).toBeLessThanOrEqual(5);

  const begun = mintObjectSessionId();

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put({
      [homeKey(begun)]: sessionObjectNameOf(begun),
      [sessionOriginKey(begun)]: { kind: "web", at: Date.now() },
    });
  });

  const creating = await countStorage();

  expect(await statusIn("owner", sender.conversation, begun)).toEqual({
    ok: false,
    error: unknownSession(begun),
  });

  const checked = creating.get.mock.calls
    .map(getKeys)
    .filter((keys) => !keys.includes("settings:default-model"));

  expect(checked.length).toBeLessThanOrEqual(4);
  expect(creating.get.mock.calls.flatMap(getKeys).length).toBeLessThanOrEqual(15);
  expect(counted(creating).put).toBe(0);
  expect(counted(creating).delete).toBe(0);
}, 180_000);

it("adds no read and no call on any path when nothing is homed", async () => {
  const sender = await webSessionInOwner();
  const target = mintObjectSessionId();

  expect(await stored("owner", "homes:any")).toBeUndefined();

  const asked = vi.spyOn(Agent.prototype, "statusFrom");
  const spies = await countStorage();

  const documents = await runInDurableObject(owner(), (agent) =>
    vi.spyOn(agent["harness"], "snapshot"),
  );

  expect(await statusIn("owner", sender.conversation, target)).toEqual({
    ok: false,
    error: unknownSession(target),
  });
  expect(await cancelIn("owner", sender.conversation, target)).toBe(cannotCancel(target));

  expect(counted(spies)).toMatchObject({ put: 0, list: 0, delete: 0 });
  expect(counted(spies).get).toBeLessThanOrEqual(4);

  const keys = spies.get.mock.calls.flatMap(getKeys);

  expect(keys.length).toBeLessThanOrEqual(4);
  expect(
    keys.filter((key) => key !== `session:${target}` && key !== `child-parent:${target}`),
  ).toEqual([]);

  expect(documents.mock.calls.map((call) => call[0])).toContain(SessionIndex);
  expect(documents.mock.calls.map((call) => call[0])).not.toContain(ConversationWorkspace);
  expect(asked).not.toHaveBeenCalled();

  const caller = mintObjectSessionId();
  const hostedId = mintPublicId();
  const deadline = { deadlineAt: Date.now() + 60_000, token: crypto.randomUUID() };

  const direct = await countStorage();

  const commits = await runInDurableObject(owner(), (agent) =>
    vi.spyOn(agent["harness"], "commit"),
  );

  const documentsBefore = documents.mock.calls.length;

  expect(
    await runInDurableObject(owner(), (agent) => agent.statusFrom(caller, hostedId, 12, false)),
  ).toEqual({ error: unknownSession(hostedId) });

  expect(
    await runInDurableObject(owner(), (agent) => agent.waitFrom(caller, hostedId, deadline, false)),
  ).toEqual({ error: unknownSession(hostedId) });

  expect(
    await runInDurableObject(owner(), (agent) => agent.cancelFrom(caller, hostedId)),
  ).toBeUndefined();

  expect(counted(direct)).toEqual({ get: 0, put: 0, list: 0, delete: 0 });

  expect(commits).not.toHaveBeenCalled();
  expect(documents.mock.calls.length).toBe(documentsBefore);

  expect(asked.mock.calls).toEqual([[caller, hostedId, 12, false]]);

  const hosted = await webSessionInObject();
  const conversation = await adoptedConversation(hosted);
  const localBefore = asked.mock.calls.length;

  expect(await statusIn(sessionObjectNameOf(hosted), conversation, "not-a-session")).toEqual({
    ok: false,
    error: unknownSession("not-a-session"),
  });
  expect(asked.mock.calls.length).toBe(localBefore);
}, 180_000);

it("masks its own answer before clipping it, as the hosted read does", async () => {
  const SECRET = "the-owner-only-refresh-token";

  await seedSecret(SECRET);

  const target = await webSessionInObject();
  const conversation = await adoptedConversation(target);

  await seedEntries(
    sessionObjectNameOf(target),
    conversation,
    failedTurn({
      prompt: `${"x".repeat(268)}${SECRET}`,
      command: `echo ${"c".repeat(50)}${SECRET}`,
      result: `${"e".repeat(195)}${SECRET}${"f".repeat(500)}`,
      reply: `${"y".repeat(590)}${SECRET}${"z".repeat(582)}`,
      error: `${"g".repeat(295)}${SECRET}`,
    }),
  );

  const read = await runInDurableObject(object(target), (agent) => agent.status(12));

  expect(read).toMatchObject({ state: "error", stopped: "error" });

  if (!("errorMessage" in read)) throw new Error("no error message in the answer");

  expect(read.errorMessage).toContain("[redacted]");

  const answer = JSON.stringify(read);

  expect(answer).not.toContain(SECRET);
  expect(answer).not.toContain(SECRET.slice(0, 4));
  expect(answer).not.toContain(SECRET.slice(-10));
  expect(answer).toContain("[redacted]");
}, 90_000);

it("masks a legacy child's task line before cutting it to a title", async () => {
  const SECRET = "the-owner-only-refresh-token";

  await seedSecret(SECRET);

  const parent = await webSessionInOwner();

  const spawned = await owner().spawnChild(parent.publicId, {
    content: "Legacy task",
    requestId: crypto.randomUUID(),
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  const conversation = await runInDurableObject(owner(), async (agent) => {
    const rewritten = await agent["harness"].commit(async (tx) => {
      const doc = await tx.doc(Children, parent.conversation);

      const record = Object.entries(doc.children).find(
        ([, child]) => String(child.id) === String(spawned.id),
      );

      if (record === undefined) throw new Error("no child record to rewrite");

      const [key, child] = record;
      const { title: _title, ...older } = child;

      doc.children[key] = { ...older, content: `${"t".repeat(76)}${SECRET}` };

      return Schema.is(Schema.Number)(child.id) ? child.id : undefined;
    }, BACKGROUND_CONTEXT);

    return rewritten;
  });

  if (conversation === undefined) throw new Error("the record holds no conversation");

  const title = await runInDurableObject(owner(), (agent) =>
    agent["coordination"].childTitle(conversation),
  );

  expect(title).toContain("t".repeat(76));
  expect(title).not.toContain(SECRET);
  expect(title).not.toContain(SECRET.slice(0, 4));

  expect(title).toContain("[red");
}, 90_000);

it("reports a hosted failed turn as failed, masking both the answer and its error", async () => {
  const SECRET = "the-owner-only-refresh-token";

  await seedSecret(SECRET);

  const target = await webSessionInOwner();

  await seedEntries(
    "owner",
    target.conversation,
    failedTurn({
      prompt: `${"x".repeat(268)}${SECRET}`,
      command: `echo ${"c".repeat(50)}${SECRET}`,
      result: `${"e".repeat(195)}${SECRET}${"f".repeat(500)}`,
      reply: `${"y".repeat(590)}${SECRET}${"z".repeat(582)}`,
      error: `${"g".repeat(295)}${SECRET}`,
    }),
  );

  const answer = await runInDurableObject(owner(), (agent) =>
    Effect.runPromise(agent["coordination"].hostedStatus(target.conversation, target.publicId, 12)),
  );

  expect(answer).toMatchObject({ state: "error", stopped: "error" });

  if (!("errorMessage" in answer)) throw new Error("no error message in the hosted answer");

  expect(answer.errorMessage).toContain("[redacted]");
  expect(JSON.stringify(answer)).not.toContain(SECRET.slice(0, 4));
  expect(JSON.stringify(answer)).not.toContain(SECRET.slice(-10));

  const caller = await webSessionInObject();
  const conversation = await adoptedConversation(caller);

  await recordSpawnedBy(caller, target.publicId);

  const read = await statusIn(sessionObjectNameOf(caller), conversation, target.publicId);

  if (!read.ok) throw new Error(`the read was refused: ${read.error}`);

  expect(read.text).toContain(`Task \`${target.publicId}\` — *error* (error)`);
  expect(read.text).toContain("*Error:* ");
  expect(read.text).not.toContain(SECRET);
  expect(read.text).not.toContain(SECRET.slice(0, 4));
  expect(read.text).not.toContain(SECRET.slice(-10));

  const waited = await waitIn(sessionObjectNameOf(caller), conversation, {
    session_id: target.publicId,
  });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  const transcript = JSON.stringify(await object(caller).transcript(caller));

  expect(transcript).toContain("is failed (the run ended on an error).");
  expect(transcript).toContain("Error: ");
  expect(transcript).not.toContain(SECRET.slice(0, 4));
}, 180_000);

it("keeps redaction out of the matching that says a failure was later got past", async () => {
  const first = "the-first-owner-only-token";
  const second = "the-second-owner-only-token";

  await seedSecret(first);
  await seedSecret(second, "anthropic");

  const target = await webSessionInObject();
  const conversation = await adoptedConversation(target);

  await seedEntries(sessionObjectNameOf(target), conversation, [
    ...shellEntries("call_first", `grep -q ${first} config.env`, {
      isError: true,
      text: "not found",
    }),
    ...shellEntries("call_second", `grep -q ${second} config.env`, {
      isError: false,
      text: JSON.stringify({ exitCode: 0 }),
    }),
  ]);

  const read = await runInDurableObject(object(target), (agent) => agent.status(12));

  if (!("evidence" in read)) throw new Error("no evidence block in the answer");

  expect(read.evidence).toContain("✗ shell: grep -q [redacted] config.env");
  expect(read.evidence).not.toContain("a later attempt got past this");
  expect(read.evidence).not.toContain(first);
  expect(read.evidence).not.toContain(second);
}, 90_000);

it("reads the title list once for a list_children page, and only when a record needs it", async () => {
  const SECRET = "the-owner-only-refresh-token";

  await seedSecret(SECRET);

  const caller = await webSessionInObject();
  const conversation = await adoptedConversation(caller);

  // SAFETY: a conversation id is a small integer in this object's own namespace, and these are the
  // numbers the fixture seeds; nothing resolves them as a public id.
  const record = (id: number, title?: string) => ({
    id: id as ConversationId,
    model: MODEL,
    content: title === undefined ? `${"t".repeat(76)}${SECRET}` : `The task of ${title}`,
    ...(title !== undefined && { title }),
  });

  const write = async (children: ReturnType<typeof record>[]) => {
    await runInDurableObject(object(caller), async (agent) => {
      await agent["harness"].commit(async (tx) => {
        const doc = await tx.doc(Children, conversation);

        doc.children = Object.fromEntries(children.map((child) => [String(child.id), child]));
      }, BACKGROUND_CONTEXT);
    });
  };

  const listed = () =>
    runInDurableObject(object(caller), (agent) =>
      Effect.runPromise(agent["coordination"].list(conversation)),
    );

  const read = vi.spyOn(Agent.prototype, "ownerSecrets");

  await write([record(1), record(2), record(3)]);

  const untitled = await listed();

  expect(read.mock.calls.length).toBe(1);
  expect(untitled.children.map((child) => child.title)).toEqual([
    `${"t".repeat(76)}[red`,
    `${"t".repeat(76)}[red`,
    `${"t".repeat(76)}[red`,
  ]);

  await write([record(4, "first"), record(5, "second")]);

  expect((await listed()).children.map((child) => child.title)).toEqual(["first", "second"]);
  expect(read.mock.calls.length).toBe(1);

  await write([record(6)]);
  read.mockRejectedValueOnce(
    new Error('The RPC receiver does not implement the method "ownerSecrets".'),
  );

  const fallback = await listed();

  expect(fallback.children.map((child) => child.title)).toEqual(["Spawned task"]);
  expect(JSON.stringify(fallback)).not.toContain(SECRET);
}, 90_000);

it("asks owner about a cancel only for an id it could host as a conversation", async () => {
  const caller = await webSessionInObject();
  const conversation = await adoptedConversation(caller);
  const other = await webSessionInObject();

  const asked = vi.spyOn(Agent.prototype, "cancelFrom");

  expect(await cancelIn(sessionObjectNameOf(caller), conversation, other)).toBe(
    cannotCancel(other),
  );

  expect(await cancelIn(sessionObjectNameOf(caller), conversation, caller)).toBe(
    cannotCancel(caller),
  );

  expect(await cancelIn(sessionObjectNameOf(caller), conversation, "not-a-session")).toBe(
    cannotCancel("not-a-session"),
  );

  expect(asked).not.toHaveBeenCalled();
}, 180_000);

it("refuses cleanly against an owner and objects one deploy behind", async () => {
  const target = await webSessionInObject();
  const sender = await webSessionInObject();
  const conversation = await adoptedConversation(sender);

  vi.spyOn(Agent.prototype, "statusFrom").mockImplementationOnce(async () => {
    throw new Error('The RPC receiver does not implement the method "statusFrom".');
  });

  expect(await statusIn(sessionObjectNameOf(sender), conversation, target)).toEqual({
    ok: false,
    error: unknownSession(target),
  });
  expect(await cancelIn(sessionObjectNameOf(sender), conversation, target)).toBe(
    cannotCancel(target),
  );

  // SAFETY: the point of this mock is an answer this build's type does not describe.
  vi.spyOn(Agent.prototype, "statusFrom").mockImplementationOnce(
    async () => ({ future: "shape" }) as never,
  );

  expect(await statusIn(sessionObjectNameOf(sender), conversation, target)).toEqual({
    ok: false,
    error: unknownSession(target),
  });

  const older = await webSessionInOwner();

  // SAFETY: an object one deploy behind answers without the fields this build's type lists.
  vi.spyOn(Agent.prototype, "status").mockImplementationOnce(
    async () => ({ state: "idle", tail: ["an older line"] }) as never,
  );

  const read = await statusIn("owner", older.conversation, target);

  if (!read.ok) throw new Error(`the status was refused: ${read.error}`);

  expect(read.text).toContain("an older line");
  expect(read.text).toContain("*(untitled)*");
  expect(read.text).not.toContain("*Evidence*");

  // SAFETY: an object one deploy ahead answers a field this build's type does not list.
  vi.spyOn(Agent.prototype, "status").mockImplementationOnce(
    async () => ({ state: "running", tail: [], future: true }) as never,
  );

  const newer = await statusIn("owner", older.conversation, target);

  if (!newer.ok) throw new Error(`the status was refused: ${newer.error}`);

  expect(newer.state).toBe("running");
  expect(newer.text).toContain("_(no transcript yet)_");

  const hostedTarget = await webSessionInOwner();

  vi.spyOn(Agent.prototype, "statusFrom").mockResolvedValueOnce({
    error: unknownSession(hostedTarget.publicId),
  });

  expect(await statusIn(sessionObjectNameOf(sender), conversation, hostedTarget.publicId)).toEqual({
    ok: false,
    error: unknownSession(hostedTarget.publicId),
  });

  const rejecting = vi
    .spyOn(Agent.prototype, "statusFrom")
    .mockRejectedValueOnce(
      new Error('The RPC receiver does not implement the method "statusFrom".'),
    );

  expect(await statusIn(sessionObjectNameOf(sender), conversation, hostedTarget.publicId)).toEqual({
    ok: false,
    error: unknownSession(hostedTarget.publicId),
  });
  expect(rejecting).toHaveBeenCalled();

  vi.spyOn(Agent.prototype, "cancelFrom").mockRejectedValueOnce(
    new Error('The RPC receiver does not implement the method "cancelFrom".'),
  );

  expect(await cancelIn(sessionObjectNameOf(sender), conversation, hostedTarget.publicId)).toBe(
    cannotCancel(hostedTarget.publicId),
  );
}, 180_000);

it.each([
  [3, false],
  [12, false],
  [15, false],
  [15, true],
] as const)(
  "task_status evidence orders %i distinct command heads by their last run (repeat early=%s)",
  async (count, repeatEarly) => {
    const target = await webSessionInOwner();
    const caller = await webSessionInObject();
    const conversation = await adoptedConversation(caller);
    const commands = Array.from({ length: count }, (_, index) => `command-${index + 1}`);

    await runInDurableObject(owner(), async (agent) => {
      await agent["harness"].commit(async (tx) => {
        for (const [index, command] of [
          ...commands,
          ...(repeatEarly ? [commands[0]!] : []),
        ].entries()) {
          for (const repeat of [0, 1]) {
            const id = `command-${index}-${repeat}`;

            const call: Message = {
              role: "assistant",
              content: [{ type: "toolCall", id, name: "shell", arguments: { command } }],
              api: "openai-responses",
              provider: "openai",
              model: MODEL,
              usage: ZERO_USAGE,
              stopReason: "toolUse",
              timestamp: 0,
            };

            const result: ToolResultMessage = {
              role: "toolResult",
              toolCallId: id,
              toolName: "shell",
              content: [{ type: "text", text: JSON.stringify({ exitCode: 0, stdout: "ok" }) }],
              isError: false,
              timestamp: 0,
            };

            await tx.appendEntry(target.conversation, { kind: "pi.assistant", model: [call] });
            await tx.appendEntry(target.conversation, { kind: "pi.tool-result", model: [result] });
          }
        }
      }, BACKGROUND_CONTEXT);
    });

    const read = await statusIn(sessionObjectNameOf(caller), conversation, target.publicId);

    if (!read.ok) throw new Error(`the status was refused: ${read.error}`);
    const line = read.text.split("\n").find((value) => value.startsWith("commands run: "));
    const omitted = Math.max(0, count - 12);
    const ordered = repeatEarly ? [...commands.slice(1), commands[0]!] : commands;
    expect(line).toBe(
      `commands run: ${ordered.slice(-12).join(", ")}${omitted ? ` (${omitted} more)` : ""}`,
    );
  },
  180_000,
);

it("keeps state-only probes independent of the hosted model read", async () => {
  const target = await webSessionInObject();
  const conversation = await adoptedConversation(target);

  const result = await runInDurableObject(object(target), async (agent) => {
    const modelRead = vi.spyOn(agent["harness"], "conversation").mockImplementation(() => {
      throw new Error("model read must not run for a state-only probe");
    });

    try {
      const direct = await agent.status(1, true);

      const hosted = await Effect.runPromise(
        agent["coordination"].hostedStatus(conversation, target, 1, { stateOnly: true }),
      );

      return { direct, hosted, calls: modelRead.mock.calls.length };
    } finally {
      modelRead.mockRestore();
    }
  });

  expect(result.direct).toMatchObject({ state: "idle", tail: [] });
  expect(result.hosted).toMatchObject({ state: "idle", tail: [] });
  expect(result.direct).not.toHaveProperty("model");
  expect(result.hosted).not.toHaveProperty("model");
  expect(result.calls).toBe(0);
});
