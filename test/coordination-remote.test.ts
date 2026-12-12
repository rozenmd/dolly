import { env } from "cloudflare:workers";
import { SELF, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { Agent } from "../src/agent";
import {
  Children,
  Coordination,
  childrenOf,
  subtreeOf,
  workingChildren,
  type CoordinationDeps,
} from "../src/coordination";
import {
  REMOTE_CHILD_TOKEN,
  resolveRemoteIds,
  type RemoteChildConfig,
  type RemoteSessions,
  type RemoteStatus,
} from "../src/session-remote";
import { CiWaiter, type CiReads } from "../src/ci-wait";
import { parseCiWaitMessage } from "../src/ci-wait-message";
import { ConversationWorkspace, workspaceConfig } from "../src/workspace";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";

const owner = () => env.AGENT.getByName("owner");

const TextBlock = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String });

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

function answer(text = "Child answer") {
  const item = {
    type: "message",
    id: "msg_test",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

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

async function root() {
  const response = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });

  const { id } = await response.json<{ id: string }>();

  return id;
}

async function conversationOf(id: string) {
  const alias = await runInDurableObject(owner(), async (agent) =>
    agent["ctx"].storage.get<ConversationId>(`session:${id}`),
  );

  // SAFETY: in `owner` a child's public id is its conversation id, and every caller passes a
  // child's own id, so the number names the conversation the local spawn path created.
  return alias ?? (Number(id) as ConversationId);
}

async function localChild(parent: string, content = "Child prompt") {
  const response = await SELF.fetch(`https://worker/api/sessions/${parent}/children`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
  });

  return response.json<{ id: string; model: string; url: string }>();
}

async function childState(parent: string, child: string) {
  const response = await SELF.fetch(`https://worker/api/sessions/${parent}/children`, { headers });
  const { children } = await response.json<{ children: { id: string; state: string }[] }>();

  return children.find((candidate) => candidate.id === child)?.state;
}

const idle = (parent: string, child: string) =>
  expect
    .poll(async () => (await childState(parent, child)) ?? "missing", { timeout: 8_000 })
    .toBe("idle");

async function conversationCount() {
  return runInDurableObject(owner(), async (_, state) =>
    state.storage.sql.exec<{ n: number }>("select count(*) as n from conversations").one(),
  );
}

class FakeRemote implements RemoteSessions {
                                       
  readonly calls: (keyof RemoteSessions)[] = [];
                                                                                                
  on = true;
                                                                                      
  parents?: string[];
                                                                                               
  readonly parentLookups: string[] = [];
                                                                        
  failure?: string;
                                                                           
  statusFailure?: string;
                                                                                           
  publishFailure?: string;
                                                                         
  statusHeld?: Promise<void>;
                                                                                              
  onStatus?: (publicId: string) => void;
                                                         
  stopAnswer = true;
                                                                       
  stopFor?: (publicId: string) => boolean;
                                                                
  readonly statuses = new Map<string, RemoteStatus>();
                                                                                                  
  readonly minted = new Map<string, string>();
  readonly creates: Parameters<RemoteSessions["create"]>[0][] = [];
                                                                                              
  readonly resolved: { publicId: string; prompt: string; workspace: RemoteChildConfig }[] = [];
  readonly deliveries: { publicId: string; requestId: string; content: string }[] = [];
  readonly statusReads: { publicId: string; lines: number; stateOnly: boolean }[] = [];
  readonly stopped: string[] = [];
  readonly published: string[] = [];

  async enabled(parentPublicId: () => Promise<string>) {
    this.calls.push("enabled");

    if (!this.on) return false;

    if (this.parents === undefined) return true;

    const id = await parentPublicId();

    this.parentLookups.push(id);

    return this.parents.includes(id);
  }

  async create(input: Parameters<RemoteSessions["create"]>[0]) {
    this.calls.push("create");
    this.creates.push(input);

    if (this.failure) return { error: this.failure };

    const existing = this.minted.get(input.spawnKey);
    const publicId = existing ?? `remote-${this.minted.size + 1}`;

    this.minted.set(input.spawnKey, publicId);

    this.resolved.push({
      publicId,
      prompt: resolveRemoteIds(input.prompt, publicId),
      workspace: resolveRemoteIds(input.workspace, publicId),
    });

    return { publicId };
  }

  async deliver(publicId: string, message: { requestId: string; content: string }) {
    this.calls.push("deliver");
    this.deliveries.push({ publicId, ...message });

    return { ok: true as const };
  }

  async status(
    publicId: string,
    lines: number,
    options: { stateOnly?: boolean } = {},
  ): Promise<RemoteStatus> {
    this.calls.push("status");
    this.statusReads.push({ publicId, lines, stateOnly: options.stateOnly === true });

    this.onStatus?.(publicId);

    if (this.statusFailure) throw new Error(this.statusFailure);

    if (this.statusHeld) await this.statusHeld;

    return this.statuses.get(publicId) ?? { state: "idle", tail: [] };
  }

  async stop(publicId: string) {
    this.calls.push("stop");
    this.stopped.push(publicId);

    return { ok: this.stopFor ? this.stopFor(publicId) : this.stopAnswer };
  }

  async publish(publicId: string) {
    this.calls.push("publish");

    if (this.publishFailure) throw new Error(this.publishFailure);

    this.published.push(publicId);
  }
}

async function withCoordination<T>(
  remote: RemoteSessions | undefined,
  fn: (coordination: Coordination, agent: Agent) => Promise<T>,
  deps: CoordinationDeps = {},
) {
  return runInDurableObject(owner(), async (agent) => {
    const coordination = new Coordination(
      () => agent["harness"],
      remote ? { ...deps, remote } : deps,
    );

    return fn(coordination, agent);
  });
}

const depsFor = (parent: ConversationId): CoordinationDeps => ({
  workspaceName: async () => String(parent),
  address: async () => String(parent),
  link: async (id) => `/session/${id}`,
});

function spawnFrom(coordination: Coordination, parent: ConversationId, requestId: string) {
  return Effect.runPromise(
    coordination.spawn(parent, { prompt: "Child prompt", requestId }, BACKGROUND_CONTEXT),
  );
}

async function remoteChild(remote: FakeRemote, parent: ConversationId, requestId = "tool:child") {
  const spawned = await withCoordination(
    remote,
    (coordination) => spawnFrom(coordination, parent, requestId),
    depsFor(parent),
  );

  if (!spawned.ok) throw new Error(spawned.error);

  return spawned;
}

async function childrenOfParent(parent: ConversationId) {
  return runInDurableObject(owner(), async (agent) => {
    const state = await agent["harness"].snapshot(Children, parent, BACKGROUND_CONTEXT);

    return Object.fromEntries(
      Object.entries(state?.children ?? {}).map(([key, child]) => [
        key,
        { ...child, id: String(child.id) },
      ]),
    );
  });
}

async function userMessages(id: string) {
  const transcript = await (
    await SELF.fetch(`https://worker/api/sessions/${id}`, { headers })
  ).json<{ entries: { model?: { role: string; content: unknown }[] }[] }>();

  return transcript.entries.flatMap((entry) =>
    (entry.model ?? []).flatMap((message) =>
      message.role === "user"
        ? [
            Schema.is(Schema.String)(message.content)
              ? message.content
              : Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))(message.content)
                  .flatMap((block) =>
                    Option.toArray(Schema.decodeUnknownOption(TextBlock)(block)).map(
                      (text) => text.text,
                    ),
                  )
                  .join("\n"),
          ]
        : [],
    ),
  );
}

async function setWorkspace(
  parent: ConversationId,
  workspace: Parameters<typeof workspaceConfig>[0],
                                                                                                    
  name: string,
) {
  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const state = await tx.doc(ConversationWorkspace, parent);

      state.config = workspaceConfig(workspace, name);
    }, BACKGROUND_CONTEXT);
  });
}

beforeEach(async () => {
  await signIn();
                                                                                           
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });
});

it("spawns a local child exactly as before when the setting is off, and asks nothing else", async () => {
  mockFetch(async () => answer());

  const plain = await root();
  const plainConversation = await conversationOf(plain);

  const plainResult = await withCoordination(undefined, (coordination) =>
    spawnFrom(coordination, plainConversation, "tool:1"),
  );

  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);

  remote.on = false;

  const result = await withCoordination(remote, (coordination) =>
    spawnFrom(coordination, conversation, "tool:1"),
  );

  expect(remote.calls).toEqual(["enabled"]);

  expect(result.ok).toBe(true);
  expect(plainResult.ok).toBe(true);

  if (!result.ok || !plainResult.ok) return;

  expect(result.model).toBe(plainResult.model);
  expect(result.url).toBe(`/session/${result.taskId}`);

  const stored = await childrenOfParent(conversation);
  const before = await childrenOfParent(plainConversation);

  expect(Object.keys(stored)).toEqual(Object.keys(before));

  const [child] = Object.values(stored);
  const [original] = Object.values(before);

  expect(child).not.toHaveProperty("remote");
  expect(original).not.toHaveProperty("remote");
  expect({ ...child, id: "", createdAt: 0 }).toEqual({ ...original, id: "", createdAt: 0 });
  expect(child?.id).toBe(result.taskId);

  const childConversation = await conversationOf(result.taskId);

  const local = await runInDurableObject(owner(), async (agent) => {
    const opened = await agent["harness"].conversation(childConversation, BACKGROUND_CONTEXT);

    return opened && (await opened.agent(BACKGROUND_CONTEXT)).model?.modelId;
  });

  expect(local).toBe(result.model);

  const briefing = async (id: string) => (await userMessages(id))[0] ?? "";

  await expect
    .poll(() => briefing(result.taskId))
    .toContain("You are a worker session delegated by another Dolly session.");

  expect(await briefing(result.taskId)).toContain(
    `report back to the parent/orchestrator session \`${String(conversation)}\``,
  );

  const status = await withCoordination(undefined, (coordination) =>
    Effect.runPromise(coordination.status(conversation, result.taskId, 5, BACKGROUND_CONTEXT)),
  );

  expect(status).toMatchObject({ ok: true, state: "done", title: "Child prompt" });

  if (!status.ok) return;

  expect(status.text).toContain("• assistant: Child answer");
});

it("creates the child in its own session object when the setting is on, and records it by public id", async () => {
  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);
  const before = await conversationCount();

  const result = await withCoordination(
    remote,
    (coordination) => spawnFrom(coordination, conversation, "tool:spawn-1"),
    depsFor(conversation),
  );

  expect(result.ok).toBe(true);

  if (!result.ok) return;

  expect(result).toEqual({
    ok: true,
    taskId: "remote-1",
    model: expect.any(String),
    url: "/session/remote-1",
    createdAt: expect.any(Number),
    remote: true,
  });

  expect(remote.calls).toEqual(["enabled", "create", "publish"]);
  expect(remote.published).toEqual([result.taskId]);

  const [input] = remote.creates;

  expect(input).toMatchObject({
    spawnKey: "tool:spawn-1",
    parentPublicId: String(conversation),
    model: result.model,
    mode: "code",
    depth: 0,
    requestId: "tool:spawn-1",
    contentDigest: expect.any(String),
  });

  expect(input?.thinkingLevel).toBeUndefined();
  expect(input?.prompt.startsWith("Child prompt\n\n")).toBe(true);
  expect(input?.prompt).toContain("You are a worker session delegated by another Dolly session.");
                                                                                    
  expect(input?.prompt).toContain(
    `report back to the parent/orchestrator session \`${String(conversation)}\``,
  );
  expect(input?.prompt).toContain("You have no repository checkout.");

  expect(input?.workspace.checkout).toEqual({ kind: "none" });
  expect(input?.workspace.workspace).toBeUndefined();
  expect(input?.workspace.keepsAskOwner).toBe(false);
  expect(input?.workspace.title).toBe("Child prompt");
  expect(input?.workspace.start).toEqual({ spawned: true });
  expect(input?.workspace.tools).toBeUndefined();

  expect(await childrenOfParent(conversation)).toEqual({
    "tool:spawn-1": {
      id: "remote-1",
      remote: true,
      model: result.model,
      title: "Child prompt",
      digest: expect.any(String),
      mode: "code",
      createdAt: expect.any(Number),
    },
  });

  expect(await conversationCount()).toEqual(before);
});

it("reports a failed publication, and the retry publishes the recorded child", async () => {
  mockFetch(async () => answer("Ack"));

  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);

  remote.publishFailure = "the child object restarted before it marked itself begun";

  await expect(
    withCoordination(
      remote,
      (coordination) => spawnFrom(coordination, conversation, "tool:publish-fail"),
      depsFor(conversation),
    ),
  ).rejects.toThrow("the child object restarted before it marked itself begun");

  expect(remote.creates).toHaveLength(1);
  expect(await childrenOfParent(conversation)).toMatchObject({
    "tool:publish-fail": { id: "remote-1", remote: true },
  });

  remote.publishFailure = undefined;

  const retried = await withCoordination(
    remote,
    (coordination) => spawnFrom(coordination, conversation, "tool:publish-fail"),
    depsFor(conversation),
  );

  expect(retried).toMatchObject({ ok: true, taskId: "remote-1", remote: true });
  expect(remote.creates).toHaveLength(1);
  expect(remote.published).toEqual(["remote-1"]);
});

it("spawns remotely only from listed parents when the setting names an allowlist", async () => {
                                                                           
  const remote = new FakeRemote();
  const listed = await root();
  const unlisted = await root();
  const listedConversation = await conversationOf(listed);
  const unlistedConversation = await conversationOf(unlisted);
  const before = await conversationCount();

  remote.parents = [String(listedConversation)];

  let parentLookups = 0;

  const deps: CoordinationDeps = {
    address: async (id) => {
      parentLookups += 1;

      return String(id);
    },
    link: async (id) => `/session/${id}`,
  };

  const fromListed = await withCoordination(
    remote,
    (coordination) => spawnFrom(coordination, listedConversation, "tool:listed"),
    deps,
  );

  const fromUnlisted = await withCoordination(
    remote,
    (coordination) => spawnFrom(coordination, unlistedConversation, "tool:unlisted"),
    deps,
  );

  expect(fromListed).toMatchObject({ ok: true, remote: true });
  expect(fromUnlisted).toMatchObject({ ok: true });
  expect(fromUnlisted).not.toHaveProperty("remote");

  if (!fromListed.ok || !fromUnlisted.ok) return;

  expect(fromListed.taskId).toBe("remote-1");
  expect((await childrenOfParent(listedConversation))["tool:listed"]).toMatchObject({
    id: "remote-1",
    remote: true,
  });

  expect((await conversationCount()).n).toBe(before.n + 1);
  expect(await conversationOf(fromUnlisted.taskId)).toBe(Number(fromUnlisted.taskId));

  const local = (await childrenOfParent(unlistedConversation))["tool:unlisted"];

  expect(local).toBeDefined();
  expect(local).not.toHaveProperty("remote");

  expect(parentLookups).toBe(3);
});

it("spawns no child remotely when the allowlist is empty", async () => {
  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);
  const before = await conversationCount();

  remote.parents = [];

  const result = await withCoordination(
    remote,
    (coordination) => spawnFrom(coordination, conversation, "tool:empty"),
    depsFor(conversation),
  );

  expect(result.ok).toBe(true);
  expect(result).not.toHaveProperty("remote");
  expect(remote.calls).toEqual(["enabled"]);
  expect((await conversationCount()).n).toBe(before.n + 1);
  expect((await childrenOfParent(conversation))["tool:empty"]).not.toHaveProperty("remote");
});

it("names a remote child's own checkout by the token its object resolves, and shares the parent's by public id", async () => {
  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);

  await setWorkspace(
    conversation,
    { repository: "rozenmd/dolly", ref: "HEAD" },
    String(conversation),
  );

  await withCoordination(
    remote,
    (coordination) => spawnFrom(coordination, conversation, "tool:shared"),
    depsFor(conversation),
  );

  const [shared] = remote.creates;

  expect(shared?.workspace.checkout).toEqual({
    kind: "shared",
    repository: "rozenmd/dolly",
    branch: `dolly/session-${String(conversation)}`,
  });
  expect(shared?.workspace.workspace?.config?.branch).toBe(
    `dolly/session-${shared?.workspace.workspace?.sharedWith ?? ""}`,
  );
  expect(shared?.workspace.workspace?.sharedWith).toBe(String(conversation));

  const isolated = new FakeRemote();

  await withCoordination(
    isolated,
    (coordination) =>
      Effect.runPromise(
        coordination.spawn(
          conversation,
          { prompt: "Isolated job", requestId: "tool:isolated", isolatedWorktree: true },
          BACKGROUND_CONTEXT,
        ),
      ),
    depsFor(conversation),
  );

  const [own] = isolated.creates;

  expect(own?.workspace.checkout).toEqual({
    kind: "isolated",
    repository: "rozenmd/dolly",
    branch: REMOTE_CHILD_TOKEN,
    ref: "HEAD",
  });
  expect(own?.workspace.workspace?.config?.branch).toBe(REMOTE_CHILD_TOKEN);
  expect(own?.prompt).toContain(`on branch ${REMOTE_CHILD_TOKEN}`);
});

it("keeps a session's workspace name and its address apart when the two differ", async () => {
  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);

  await setWorkspace(conversation, { repository: "rozenmd/dolly", ref: "HEAD" }, "parent-name");

  const deps: CoordinationDeps = {
    workspaceName: async () => "parent-name",
    address: async () => "parent-address",
    link: async (id) => `/session/${id}`,
  };

  const spawned = await withCoordination(
    remote,
    (coordination) => spawnFrom(coordination, conversation, "tool:split"),
    deps,
  );

  expect(spawned.ok).toBe(true);

  const [created] = remote.creates;

  expect(created?.workspace.workspace?.sharedWith).toBe("parent-name");
  expect(created?.workspace.workspace?.config?.branch).toBe("dolly/session-parent-name");

  expect(created?.parentPublicId).toBe("parent-address");
  expect(created?.prompt).toContain("session `parent-address`");
  expect(created?.prompt).toContain("Report back to `parent-address`");

  if (!spawned.ok) return;

  const sent = await withCoordination(
    remote,
    (coordination) =>
      Effect.runPromise(
        coordination.send(
          conversation,
          { id: spawned.taskId, message: "Do the tests too", deliveryId: "tool:split-send" },
          BACKGROUND_CONTEXT,
        ),
      ),
    deps,
  );

  expect(sent).toMatchObject({ ok: true, status: "sent" });

  const [delivery] = remote.deliveries;

  expect(delivery?.content).toContain("[Message from session parent-address]");
  expect(delivery?.content).toContain("Your parent session `parent-address`");
});

it("converges on one child for a retried spawn, and records nothing when create fails", async () => {
  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);

  remote.failure = "the session object is unreachable";

  const failed = await withCoordination(remote, (coordination) =>
    spawnFrom(coordination, conversation, "tool:retry"),
  );

  expect(failed).toEqual({ ok: false, error: "the session object is unreachable" });
  expect(await childrenOfParent(conversation)).toEqual({});

  remote.failure = undefined;

  const first = await withCoordination(remote, (coordination) =>
    spawnFrom(coordination, conversation, "tool:retry"),
  );

  expect(first.ok).toBe(true);

  if (!first.ok) return;

  const retry = await withCoordination(remote, (coordination) =>
    spawnFrom(coordination, conversation, "tool:retry"),
  );

  expect(retry).toEqual(first);
  expect(remote.creates).toHaveLength(2);

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const state = await tx.doc(Children, conversation);

      delete state.children["tool:retry"];
    }, BACKGROUND_CONTEXT);
  });

  const recovered = await withCoordination(remote, (coordination) =>
    spawnFrom(coordination, conversation, "tool:retry"),
  );

  expect({ ...recovered, createdAt: 0 }).toEqual({ ...first, createdAt: 0 });
  expect(remote.creates.map((input) => input.spawnKey)).toEqual([
    "tool:retry",
    "tool:retry",
    "tool:retry",
  ]);
  expect(Object.keys(await childrenOfParent(conversation))).toEqual(["tool:retry"]);
});

it("delivers to, reads and stops a remote child through its own object", async () => {
  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);
  const child = (await remoteChild(remote, conversation)).taskId;

  const transcriptBefore = await userMessages(parent);

  const sent = await withCoordination(
    remote,
    (coordination) =>
      Effect.runPromise(
        coordination.send(
          conversation,
          { id: child, message: "Do the tests too", deliveryId: "tool:send-1" },
          BACKGROUND_CONTEXT,
        ),
      ),
    depsFor(conversation),
  );

  expect(sent).toMatchObject({ ok: true, deliveryId: "tool:send-1", status: "sent" });

  const [delivery] = remote.deliveries;

  expect(delivery?.publicId).toBe(child);
  expect(delivery?.requestId).toBe("session-message:tool:send-1");
  expect(delivery?.content).toContain("Do the tests too");
  expect(delivery?.content).toContain(`[Message from session ${String(conversation)}]`);
  expect(delivery?.content).toContain(`Your parent session \`${String(conversation)}\``);
  expect(await userMessages(parent)).toEqual(transcriptBefore);

  remote.statuses.set(child, {
    state: "running",
    tail: ["• user: Child prompt", "• assistant: Working on it"],
    evidence: "*Evidence* (server-computed):\nstate: running · no repository checkout",
  });

  const status = await withCoordination(
    remote,
    (coordination) =>
      Effect.runPromise(coordination.status(conversation, child, 5, BACKGROUND_CONTEXT)),
    depsFor(conversation),
  );

  expect(remote.statusReads).toEqual([{ publicId: child, lines: 5, stateOnly: false }]);
  expect(status).toMatchObject({ ok: true, state: "running", title: "Child prompt" });

  if (!status.ok) return;

  expect(status.text).toContain(`Task \`${child}\` — *running* (running)`);
  expect(status.text).toContain("🟢");
  expect(status.text).toContain("*Evidence* (server-computed):");
  expect(status.text).toContain("• assistant: Working on it");

  remote.statuses.set(child, { state: "idle", tail: ["• assistant: Finished"] });

  const done = await withCoordination(
    remote,
    (coordination) =>
      Effect.runPromise(coordination.status(conversation, child, 2, BACKGROUND_CONTEXT)),
    depsFor(conversation),
  );

  expect(done).toMatchObject({ ok: true, state: "done" });

  if (!done.ok) return;

  expect(done.text).not.toContain("*Evidence*");

  remote.statuses.set(child, { state: "error", tail: [], lastAssistant: "the build failed" });

  const errored = await withCoordination(
    remote,
    (coordination) =>
      Effect.runPromise(coordination.status(conversation, child, 2, BACKGROUND_CONTEXT)),
    depsFor(conversation),
  );

  expect(errored).toMatchObject({ ok: true, state: "error" });

  if (!errored.ok) return;

  expect(errored.text).toContain(`Task \`${child}\` — *error* (error)`);
  expect(errored.text).toContain("*Error:* the build failed");
  expect(errored.text).toContain("_(no transcript yet)_");

  const cancelled = await withCoordination(
    remote,
    (coordination) =>
      Effect.runPromise(coordination.cancel(conversation, child, BACKGROUND_CONTEXT)),
    depsFor(conversation),
  );

  expect(cancelled).toBe(`Cancelled task \`${child}\`.`);
  expect(remote.stopped).toEqual([child]);

  remote.stopAnswer = false;

  const idleCancel = await withCoordination(
    remote,
    (coordination) =>
      Effect.runPromise(coordination.cancel(conversation, child, BACKGROUND_CONTEXT)),
    depsFor(conversation),
  );

  expect(idleCancel).toBe(
    `Nothing to cancel on \`${child}\` (idle, done, or an external run this server doesn't own).`,
  );
});

it("lists remote children by public id with a bounded number of status reads", async () => {
  mockFetch(async () => answer());

  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);
  const local = await localChild(parent);

  await idle(parent, local.id);

  const ids: string[] = [];

  for (let index = 0; index < 11; index++)
    ids.push((await remoteChild(remote, conversation, `tool:remote-${index}`)).taskId);

  remote.statuses.set(ids[10] ?? "", { state: "running", tail: [] });
  remote.statuses.set(ids[9] ?? "", { state: "error", tail: [] });
  remote.statusReads.length = 0;

  const listed = await withCoordination(
    remote,
    (coordination) => Effect.runPromise(coordination.list(conversation)),
    depsFor(conversation),
  );

  expect(listed.total).toBe(12);

  const byId = new Map(listed.children.map((child) => [child.id, child]));

  expect(byId.get(local.id)).toMatchObject({ state: "idle", title: "Child prompt" });
  expect(byId.get(ids[10] ?? "")).toMatchObject({ state: "running", mode: "code" });
  expect(byId.get(ids[9] ?? "")).toMatchObject({ state: "idle" });
  expect(listed.running).toBe(1);

  expect(remote.statusReads).toHaveLength(10);
  expect(remote.statusReads.every((read) => read.stateOnly)).toBe(true);
  expect(byId.get(ids[0] ?? "")?.state).toBe("unknown");

  remote.statusFailure = "unreachable";

  const unreachable = await withCoordination(
    remote,
    (coordination) => Effect.runPromise(coordination.list(conversation)),
    depsFor(conversation),
  );

  expect(unreachable.children.filter((child) => child.state === "unknown")).toHaveLength(11);
});

it("keeps local scans off a remote child, and hands a session_turn wait its public id", async () => {
  mockFetch(async () => answer());

  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);
  const local = await localChild(parent);

  await idle(parent, local.id);

  const localConversation = await conversationOf(local.id);
  const hosted = await remoteChild(remote, conversation, "tool:remote");

  const read = await runInDurableObject(owner(), async (agent) => {
    const harness = agent["harness"];

    const working = await harness.commit(
      (tx) => workingChildren(tx, conversation),
      BACKGROUND_CONTEXT,
    );

    return {
      children: (await childrenOf(harness, conversation, BACKGROUND_CONTEXT)).map(String),
      subtree: (await subtreeOf(harness, conversation, BACKGROUND_CONTEXT)).map(String),
                                                                                             
      working: [...working.keys()],
      localExists:
        (await harness.conversation(localConversation, BACKGROUND_CONTEXT)) !== undefined,
    };
  });

  expect(read.children).toEqual([local.id]);
  expect(read.subtree).toEqual([String(conversation), local.id]);
  expect(read.working).toEqual([]);
  expect(read.localExists).toBe(true);

  const watched = await withCoordination(
    remote,
    (coordination) => coordination.watchable(conversation, hosted.taskId, BACKGROUND_CONTEXT),
    depsFor(conversation),
  );

  expect(watched).toEqual({ remote: hosted.taskId });

  expect(
    await withCoordination(
      remote,
      (coordination) => coordination.watchable(conversation, local.id, BACKGROUND_CONTEXT),
      depsFor(conversation),
    ),
  ).toEqual({ target: localConversation });
});

it("handles a parent with one local and one remote child, each through its own path", async () => {
  mockFetch(async () => answer());

  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);
  const local = await localChild(parent);

  await idle(parent, local.id);

  const hosted = await remoteChild(remote, conversation, "tool:remote");

  remote.statuses.set(hosted.taskId, { state: "running", tail: ["• assistant: Busy"] });

  const listed = await withCoordination(
    remote,
    (coordination) => Effect.runPromise(coordination.list(conversation)),
    depsFor(conversation),
  );

  expect(listed.children.map((child) => [child.id, child.state])).toEqual([
    [hosted.taskId, "running"],
    [local.id, "idle"],
  ]);
  expect(listed.running).toBe(1);

  remote.statusReads.length = 0;

  const localStatus = await withCoordination(
    remote,
    (coordination) =>
      Effect.runPromise(coordination.status(conversation, local.id, 3, BACKGROUND_CONTEXT)),
    depsFor(conversation),
  );

  expect(localStatus).toMatchObject({ ok: true, state: "done", title: "Child prompt" });
                                                            
  expect(remote.statusReads).toEqual([]);

  const hostedStatus = await withCoordination(
    remote,
    (coordination) =>
      Effect.runPromise(coordination.status(conversation, hosted.taskId, 3, BACKGROUND_CONTEXT)),
    depsFor(conversation),
  );

  expect(hostedStatus).toMatchObject({ ok: true, state: "running" });
  expect(remote.statusReads).toEqual([{ publicId: hosted.taskId, lines: 3, stateOnly: false }]);

  expect(
    await withCoordination(
      remote,
      (coordination) =>
        Effect.runPromise(coordination.cancel(conversation, hosted.taskId, BACKGROUND_CONTEXT)),
      depsFor(conversation),
    ),
  ).toBe(`Cancelled task \`${hosted.taskId}\`.`);

  expect(
    await withCoordination(
      remote,
      (coordination) =>
        Effect.runPromise(coordination.cancel(conversation, local.id, BACKGROUND_CONTEXT)),
      depsFor(conversation),
    ),
  ).toBe(
    `Nothing to cancel on \`${local.id}\` (idle, done, or an external run this server doesn't own).`,
  );
  expect(remote.stopped).toEqual([hosted.taskId]);
});

it("sends a read-only parent's tool allowlist and keeps ask_owner only for the chief", async () => {
  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const state = await tx.doc(ConversationWorkspace, conversation);

      state.config = {
        ...workspaceConfig({ repository: "rozenmd/dolly", ref: "HEAD" }, "parent"),
        readOnly: true,
      };
    }, BACKGROUND_CONTEXT);
  });

  await withCoordination(
    remote,
    (coordination) => spawnFrom(coordination, conversation, "tool:readonly"),
    { ...depsFor(conversation), childrenAskOwner: async () => true },
  );

  const [input] = remote.creates;

  expect(input?.workspace.tools).toEqual([
    "shell",
    "shell_jobs",
    "read_file",
    "github",
    "workspace",
    "papercuts",
    "dolly",
    "send_to_session",
  ]);
  expect(input?.workspace.keepsAskOwner).toBe(true);

  expect(input?.workspace.checkout).toEqual({
    kind: "read-only",
    repository: "rozenmd/dolly",
    ref: "HEAD",
  });
  expect(input?.workspace.workspace?.config?.readOnly).toBe(true);
  expect(input?.workspace.workspace?.config?.branch).toBe(REMOTE_CHILD_TOKEN);
});

it("tells the model to wait on a spawned child with session_turn, whichever object hosts it", async () => {
  mockFetch(async () => answer());

  const parent = await root();
  const conversation = await conversationOf(parent);

  const spawnText = async (remote: FakeRemote | undefined) =>
    withCoordination(
      remote,
      async (coordination) => {
        const tool = coordination.tools().find((candidate) => candidate.name === "spawn_task");

        if (!tool) throw new Error("spawn_task is not registered");

        // SAFETY: the real api is the harness's; this tool reads only these two fields of it.
        const api = { conversationId: conversation, taskId: crypto.randomUUID() } as never;

        const result = await tool.execute({ prompt: "Child prompt" }, api, BACKGROUND_CONTEXT);

        return (result.output ?? []).flatMap((block) =>
          block.type === "text" ? [block.text] : [],
        );
      },
      depsFor(conversation),
    );

  const hosted = new FakeRemote();
  const remoteText = (await spawnText(hosted)).join("\n");

  expect(remoteText).toContain("Spawned task `remote-1` — /session/remote-1");
  expect(remoteText).toContain("register wait_for kind=session_turn with session_id=remote-1");
  expect(remoteText).not.toContain("not supported yet");

  const local = new FakeRemote();

  local.on = false;

  const localText = (await spawnText(local)).join("\n");

  expect(localText).toContain("register wait_for kind=session_turn with session_id=");
  expect(localText).not.toContain("not supported yet");
});

it("forgets the oldest idle remote children past a bound, and keeps a running one", async () => {
  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);

  const idleOnes: string[] = [];

  for (const requestId of ["tool:remote-1", "tool:remote-2"])
    idleOnes.push((await remoteChild(remote, conversation, requestId)).taskId);

  const running = (await remoteChild(remote, conversation, "tool:remote-3")).taskId;

  remote.statuses.set(running, { state: "running", tail: [] });

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const state = await tx.doc(Children, conversation);
      const settled = await tx.createConversation({ ownership: { kind: "ownerless" } });

      for (const [index, requestId] of [
        "tool:remote-1",
        "tool:remote-2",
        "tool:remote-3",
      ].entries()) {
        const record = state.children[requestId];

        if (record) record.createdAt = index + 1;
      }

      for (let index = 0; index < 12; index++)
        state.children[`old-${index}`] = {
          id: settled.id,
          model: "gpt-6-sol",
          content: `Old task ${index}\n${"x".repeat(30_000)}`,
          mode: "code",
          createdAt: 2_000 + index,
        };
    }, BACKGROUND_CONTEXT);
  });

  const crowded = await childrenOfParent(conversation);

  expect(Object.keys(crowded)).toHaveLength(15);

  remote.on = false;

  await withCoordination(remote, (coordination) =>
    spawnFrom(coordination, conversation, "tool:local"),
  );

  const after = await childrenOfParent(conversation);

  expect(Object.keys(after)).not.toContain("tool:remote-1");
  expect(Object.keys(after)).not.toContain("tool:remote-2");
  expect(after["tool:remote-3"]).toMatchObject({ id: running, remote: true });
  expect(Object.keys(after).length).toBeLessThan(Object.keys(crowded).length);
  expect(idleOnes).toEqual(["remote-1", "remote-2"]);

  expect(remote.statusReads.length).toBeGreaterThan(0);
  expect(remote.statusReads.every((read) => read.stateOnly)).toBe(true);
});

it("visits every remote child of a cancelled task's subtree, not only the first batch", async () => {
  mockFetch(async () => answer());

  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);
  const local = await localChild(parent);

  await idle(parent, local.id);

  const hostedId = "remote-grandchild";

  await runInDurableObject(owner(), async (agent) => {
    const childConversation = await conversationOf(local.id);

    await agent["harness"].commit(async (tx) => {
      const state = await tx.doc(Children, childConversation);

      state.children["tool:remote"] = {
        id: hostedId,
        remote: true,
        model: "gpt-6-sol",
        title: "Remote grandchild",
        digest: "f".repeat(64),
        mode: "code",
        createdAt: 1,
      };
    }, BACKGROUND_CONTEXT);
  });

  const others = Array.from({ length: 10 }, (_, index) => `remote-settled-${index}`);

  await runInDurableObject(owner(), async (agent) => {
    const childConversation = await conversationOf(local.id);

    await agent["harness"].commit(async (tx) => {
      const state = await tx.doc(Children, childConversation);

      for (const [index, publicId] of others.entries())
        state.children[`tool:settled-${index}`] = {
          id: publicId,
          remote: true,
          model: "gpt-6-sol",
          title: `Settled ${index}`,
          digest: "f".repeat(64),
          mode: "code",
          createdAt: index + 2,
        };
    }, BACKGROUND_CONTEXT);
  });

  remote.statuses.set(hostedId, { state: "running", tail: [] });

  const cancelled = await withCoordination(
    remote,
    (coordination) =>
      Effect.runPromise(coordination.cancel(conversation, local.id, BACKGROUND_CONTEXT)),
    depsFor(conversation),
  );

  expect(cancelled).toBe(
    `Cancelled task \`${local.id}\`. Its remote children run in their own session objects: it stopped 1 of them, while 10 had nothing running.`,
  );

  expect(remote.statusReads).toHaveLength(11);
  expect(remote.statusReads.every((read) => read.stateOnly)).toBe(true);
  expect(remote.stopped).toEqual([hostedId]);

  remote.statuses.set(hostedId, { state: "idle", tail: [] });
  remote.stopped.length = 0;

  expect(
    await withCoordination(
      remote,
      (coordination) =>
        Effect.runPromise(coordination.cancel(conversation, local.id, BACKGROUND_CONTEXT)),
      depsFor(conversation),
    ),
  ).toBe(
    `Nothing was running on \`${local.id}\` (its own tasks have finished, and its 11 remote child(ren) are idle too).`,
  );
  expect(remote.stopped).toEqual([]);
});

it("watches a session's remote children in a no-id session_turn wait, and skips the idle ones", async () => {
  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);

  const hosted = await remoteChild(remote, conversation, "tool:remote");

  remote.statuses.set(hosted.taskId, { state: "running", tail: [] });

  const waited = await registerWait(remote, conversation, { kind: "session_turn" });

  expect(waited).toMatchObject({
    waiting_on: `session ${hosted.taskId}'s turn`,
  });
  expect(hosted.taskId).toBe("remote-1");

  remote.statuses.set(hosted.taskId, { state: "idle", tail: [] });

  const nothing = await registerWait(remote, conversation, { kind: "session_turn" });

  expect(nothing).toMatchObject({
    waiting_on: "nothing",
    idle: [hosted.taskId],
  });

  const localParent = await root();
  const localConversation = await conversationOf(localParent);
  const local = await localChild(localParent);

  await idle(localParent, local.id);

  const localNothing = await runInDurableObject(owner(), (agent) =>
    agent["ciWaiter"].waitFor(localConversation, { kind: "session_turn" }, BACKGROUND_CONTEXT),
  );

  expect("waiting_on" in nothing && nothing.waiting_on).toBe("nothing");
  expect("waiting_on" in localNothing && localNothing.waiting_on).toBe("nothing");
  expect("now" in nothing && nothing.now).toBe("now" in localNothing && localNothing.now);
  expect("note" in nothing && nothing.note).toBe("note" in localNothing && localNothing.note);

  const empty = await root();
  const emptyConversation = await conversationOf(empty);

  expect(
    await runInDurableObject(owner(), async (agent) =>
      agent["ciWaiter"].waitFor(emptyConversation, { kind: "session_turn" }, BACKGROUND_CONTEXT),
    ),
  ).toEqual({
    error:
      "session_turn needs session_id or session_ids; with neither it watches your children, and this session has none",
  });
});

it("never rewrites a task that happens to name the child's own branch token", async () => {
  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);

  await setWorkspace(
    conversation,
    { repository: "rozenmd/dolly", ref: "HEAD" },
    String(conversation),
  );

  expect(REMOTE_CHILD_TOKEN).toContain("\u0000");

  const task = "Explain dolly/session-{child} and the {child} branch, \u0000 and all";

  await withCoordination(
    remote,
    (coordination) =>
      Effect.runPromise(
        coordination.spawn(
          conversation,
          { prompt: task, requestId: "tool:token", isolatedWorktree: true },
          BACKGROUND_CONTEXT,
        ),
      ),
    depsFor(conversation),
  );

  const [resolved] = remote.resolved;

  expect(resolved?.prompt.startsWith(task)).toBe(true);
  expect(resolved?.prompt).toContain("on branch dolly/session-remote-1");
  expect(resolved?.prompt).toContain(task);
  expect(resolved?.workspace.checkout).toMatchObject({ branch: "dolly/session-remote-1" });
});

it("aborts the local worker before it waits on a slow remote descendant", async () => {

  mockFetch(
    (_, init) =>
      new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener(
          "abort",
          () => reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        ),
      ),
  );

  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);
  const local = await localChild(parent);

  await expect
    .poll(async () => (await childState(parent, local.id)) ?? "missing", { timeout: 8_000 })
    .toBe("running");

  const localConversation = await conversationOf(local.id);

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const state = await tx.doc(Children, localConversation);

      state.children["tool:remote"] = {
        id: "remote-slow",
        remote: true,
        model: "gpt-6-sol",
        title: "Slow remote",
        digest: "f".repeat(64),
        mode: "code",
        createdAt: 1,
      };
    }, BACKGROUND_CONTEXT);
  });

  let release = () => {};

  remote.statusHeld = new Promise<void>((resolve) => (release = resolve));

  const aborted: string[] = [];

  const cancelled = withCoordination(
    remote,
    (coordination) =>
      Effect.runPromise(coordination.cancel(conversation, local.id, BACKGROUND_CONTEXT)),
    { ...depsFor(conversation), stopped: async (id) => void aborted.push(String(id)) },
  );

  await expect.poll(() => aborted, { timeout: 5_000 }).toEqual([String(localConversation)]);

  release();

  expect(await cancelled).toBe(`Cancelled task \`${local.id}\`.`);
}, 20_000);

it("adds no read or call to a spawn under the bound when the setting is off", async () => {

  const plain = await root();
  const plainConversation = await conversationOf(plain);
  const parent = await root();
  const conversation = await conversationOf(parent);

  const remote = new FakeRemote();

  remote.on = false;

  const counted = await runInDurableObject(owner(), async (agent) => {
    const harness = agent["harness"];

    const snapshots = vi.spyOn(harness, "snapshot");
    const childrenReads = () => snapshots.mock.calls.length;

    try {
      const without = await Effect.runPromise(
        new Coordination(() => harness, {
          link: async (id) => `/session/${id}`,
        }).spawn(
          plainConversation,
          { prompt: "Child prompt", requestId: "tool:plain" },
          BACKGROUND_CONTEXT,
        ),
      );

      const plainReads = childrenReads();

      let addressLookups = 0;
      let nameLookups = 0;

      const withRemote = await Effect.runPromise(
        new Coordination(() => harness, {
          link: async (id) => `/session/${id}`,
          address: async (id) => {
            addressLookups += 1;

            return String(id);
          },
          workspaceName: async (id) => {
            nameLookups += 1;

            return String(id);
          },
          remote,
        }).spawn(
          conversation,
          { prompt: "Child prompt", requestId: "tool:off" },
          BACKGROUND_CONTEXT,
        ),
      );

      return {
        plain: without.ok && withRemote.ok,
        plainReads,
        plainModel: without.ok ? without.model : undefined,
        remoteModel: withRemote.ok ? withRemote.model : undefined,
        remoteReads: childrenReads() - plainReads,
        addressLookups,
        nameLookups,
      };
    } finally {
      snapshots.mockRestore();
    }
  });

  expect(counted).toMatchObject({ plain: true, plainModel: counted.remoteModel });

  expect(counted.plainReads).toBeGreaterThan(0);
  expect(counted.remoteReads).toBe(counted.plainReads);
                                                                              
  expect(remote.calls).toEqual(["enabled"]);
                                                                                      
  expect(counted.addressLookups).toBe(0);
  expect(counted.nameLookups).toBe(0);
  expect(remote.parentLookups).toEqual([]);
});

it("records nothing when the spawn claim refuses a retried key with different content", async () => {
  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);

  const first = await withCoordination(remote, (coordination) =>
    spawnFrom(coordination, conversation, "tool:retry"),
  );

  expect(first.ok).toBe(true);

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const state = await tx.doc(Children, conversation);

      delete state.children["tool:retry"];
    }, BACKGROUND_CONTEXT);
  });

  remote.failure = "requestId already used with different content";

  const refused = await withCoordination(remote, (coordination) =>
    Effect.runPromise(
      coordination.spawn(
        conversation,
        { prompt: "A different task", requestId: "tool:retry" },
        BACKGROUND_CONTEXT,
      ),
    ),
  );

  expect(refused).toEqual({
    ok: false,
    error: "requestId already used with different content",
  });
                                                                              
  expect(await childrenOfParent(conversation)).toEqual({});
                                                                               
  expect(remote.minted.get("tool:retry")).toBe("remote-1");
});

async function sessionWakes(id: string) {
  return (await userMessages(id)).flatMap((text) => {
    const wake = parseCiWaitMessage(text);

    return wake?.kind === "session_turn" ? [wake] : [];
  });
}

async function withRemoteWaiter<T>(
  remote: FakeRemote,
  parent: ConversationId,
  fn: (waiter: CiWaiter) => Promise<T>,
) {
  return runInDurableObject(owner(), async (agent) => {
    const harness = agent["harness"];
    const coordination = new Coordination(() => harness, { ...depsFor(parent), remote });

    return fn(
      new CiWaiter(
        () => harness,
        () => unusedReads,
        async () => false,
        Date.now,
        () => ({
          reach: (caller, id, context) => coordination.watchable(caller, id, context),
          title: async () => undefined,
          remote: {
            status: (publicId, lines, options) => remote.status(publicId, lines, options),
          },
        }),
      ),
    );
  });
}

function registerWait(
  remote: FakeRemote,
  parent: ConversationId,
  input: { kind: "session_turn"; session_id?: string; timeout_minutes?: number },
) {
  return withRemoteWaiter(remote, parent, (waiter) =>
    waiter.waitFor(parent, input, BACKGROUND_CONTEXT),
  );
}

function remoteEnded(remote: FakeRemote, parent: ConversationId, child: string) {
  return withRemoteWaiter(remote, parent, (waiter) =>
    waiter.remoteTurnEnded({ child, read: () => remote.status(child, 1) }),
  );
}

it("registers a session_turn wait on a running remote child, and wakes it once when its run ends", async () => {
  mockFetch(async () => answer("Ack"));

  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);
  const child = await remoteChild(remote, conversation, "tool:remote");

  remote.statuses.set(child.taskId, { state: "running", tail: [] });

  const registered = await registerWait(remote, conversation, {
    kind: "session_turn",
    session_id: child.taskId,
  });

  expect(registered).toMatchObject({ waiting_on: `session ${child.taskId}'s turn` });
  expect("now" in registered && registered.now).toContain(`when session ${child.taskId} finishes`);

  expect(await sessionWakes(parent)).toEqual([]);

  remote.statuses.set(child.taskId, {
    state: "idle",
    lastAssistant: "Child finished the job",
    evidence: `— evidence for \`${child.taskId}\` (computed by the server, not written by the worker) —\nstate: done · no repository checkout · 1 turn(s)`,
    tail: ["• assistant: Child finished the job"],
  });

  expect(await remoteEnded(remote, conversation, child.taskId)).toBe(true);

  await expect.poll(async () => (await sessionWakes(parent)).length, { timeout: 8_000 }).toBe(1);

  const [wake] = await sessionWakes(parent);

  expect(wake?.outcome).toBe("finished");
  expect(wake?.headline).toBe(`Session \`${child.taskId}\` is idle (turn finished).`);
  expect(wake?.trigger).toContain("Last assistant message (tail):\nChild finished the job");
  expect(wake?.trigger).toContain("— evidence for");
  expect(wake?.trigger).toContain(`Use task_status with id \`${child.taskId}\``);

  expect(await remoteEnded(remote, conversation, child.taskId)).toBe(false);
  expect(await sessionWakes(parent)).toHaveLength(1);
});

it("wakes a session_turn wait on a remote child at once when it is already idle", async () => {
  mockFetch(async () => answer("Ack"));

  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);
  const child = await remoteChild(remote, conversation, "tool:remote");

  remote.statuses.set(child.taskId, {
    state: "idle",
    lastAssistant: "Done before anyone waited",
    tail: ["• assistant: Done before anyone waited"],
  });

  const registered = await registerWait(remote, conversation, {
    kind: "session_turn",
    session_id: child.taskId,
  });

  expect("now" in registered && registered.now).toContain(
    `right away: session ${child.taskId} is not running`,
  );

  await expect.poll(async () => (await sessionWakes(parent)).length, { timeout: 8_000 }).toBe(1);

  const [wake] = await sessionWakes(parent);

  expect(wake?.headline).toBe(`Session \`${child.taskId}\` is idle (turn finished).`);
  expect(wake?.trigger).toContain("Done before anyone waited");
});

it("finds a session_turn wait on a remote child after an eviction, rebuilding its in-memory index", async () => {
  mockFetch(async () => answer("Ack"));

  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);
  const child = await remoteChild(remote, conversation, "tool:remote");

  remote.statuses.set(child.taskId, { state: "running", tail: [] });
  await registerWait(remote, conversation, { kind: "session_turn", session_id: child.taskId });

  const woke = await runInDurableObject(owner(), async (agent) => {
    const instance = new CiWaiter(
      () => agent["harness"],
      () => unusedReads,
      async () => false,
    );

    expect(instance["watchedRemotes"]).toBeUndefined();

    const result = await instance.remoteTurnEnded({
      child: child.taskId,
      read: async () => ({ state: "idle", lastAssistant: "Finished after the restart", tail: [] }),
    });

    expect(instance["watchedRemotes"]).toBeInstanceOf(Map);

    return result;
  });

  expect(woke).toBe(true);

  await expect.poll(async () => (await sessionWakes(parent)).length, { timeout: 8_000 }).toBe(1);

  const [wake] = await sessionWakes(parent);

  expect(wake?.trigger).toContain("Finished after the restart");
});

const unusedReads: CiReads = {
  pullChecks: async () => {
    throw new Error("no GitHub reads in a session_turn wait");
  },
  pullCheckCounts: async () => {
    throw new Error("no GitHub reads in a session_turn wait");
  },
  workflowRun: async () => {
    throw new Error("no GitHub reads in a session_turn wait");
  },
};

it("times a wait on a remote child out, and wakes it saying it was still running", async () => {
  mockFetch(async () => answer("Ack"));

  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);
  const child = await remoteChild(remote, conversation, "tool:remote");

  remote.statuses.set(child.taskId, { state: "running", tail: [] });

  const registered = await registerWait(remote, conversation, {
    kind: "session_turn",
    session_id: child.taskId,
    timeout_minutes: 0.01,
  });

  expect("id" in registered).toBe(true);

  await expect.poll(async () => (await sessionWakes(parent)).length, { timeout: 8_000 }).toBe(1);

  const [wake] = await sessionWakes(parent);

  expect(wake?.outcome).toBe("timed_out");
  expect(wake?.headline).toBe(
    `Session \`${child.taskId}\` is still running when the wait timed out.`,
  );
});

it("watches local and remote children in one no-id wait, and wakes on whichever ends first", async () => {
                                                        
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));

  mockFetch(async (_, init) => {
    const body = Schema.is(Schema.String)(init?.body) ? init.body : "";

    if (body.includes("Hold job")) await held;

    return answer("Held answer");
  });

  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);

  const local = await localChild(parent, "Hold job");

  await expect.poll(async () => sessionWakes(parent), { timeout: 8_000 }).toEqual([]);

  const hosted = await remoteChild(remote, conversation, "tool:remote");

  remote.statuses.set(hosted.taskId, { state: "running", tail: [] });
                                                                              
  await expect.poll(async () => childState(parent, local.id), { timeout: 8_000 }).toBe("running");

  const registered = await registerWait(remote, conversation, { kind: "session_turn" });

  expect("now" in registered && registered.now).toContain("the first of 2 sessions");

  remote.statuses.set(hosted.taskId, {
    state: "idle",
    lastAssistant: "Remote finished first",
    tail: [],
  });

  expect(await remoteEnded(remote, conversation, hosted.taskId)).toBe(true);

  await expect.poll(async () => (await sessionWakes(parent)).length, { timeout: 8_000 }).toBe(1);

  expect((await sessionWakes(parent))[0]?.headline).toBe(
    `Session \`${hosted.taskId}\` is idle (turn finished).`,
  );

  const again = await registerWait(remote, conversation, { kind: "session_turn" });

  expect("now" in again && again.now).toContain(`when session ${local.id} finishes`);

  release();

  await expect.poll(async () => (await sessionWakes(parent)).length, { timeout: 8_000 }).toBe(2);

  const second = (await sessionWakes(parent))[1];

  expect(second?.headline).toContain(`Session \`${local.id}\``);
  expect(second?.trigger).toContain("Held answer");
});

it("checks a facts push for an unwatched id in memory, with one rebuild on the first use", async () => {
  mockFetch(async () => answer("Ack"));

  const parent = await root();
  await conversationOf(parent);

  const reads = await runInDurableObject(owner(), async (agent) => {
    const waiter = agent["ciWaiter"];

    const first = vi.spyOn(agent["harness"], "snapshot");

    const cold = await waiter.remoteTurnEnded({
      child: "nobody-watches-this",
      read: async () => ({ state: "idle", tail: [] }),
    });

    const coldReads = first.mock.calls.filter(
      // SAFETY: every snapshot call takes a document token, whose definition carries its kind.
      ([doc]) =>
        (doc as { definition?: { kind?: string } }).definition?.kind === "app.ci-wait-index",
    ).length;

    first.mockRestore();

    const again = vi.spyOn(agent["harness"], "snapshot");

    const warm = await waiter.remoteTurnEnded({
      child: "nobody-watches-this",
      read: async () => ({ state: "idle", tail: [] }),
    });

    again.mockRestore();

    return { cold, coldReads, warm, warmReads: again.mock.calls.length };
  });

  expect(reads).toEqual({ cold: false, coldReads: 1, warm: false, warmReads: 0 });
});

it("notifies a remote child's parent of a failed run exactly once, and not after a report", async () => {
  mockFetch(async () => answer("Ack"));

  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);
  const child = await remoteChild(remote, conversation, "tool:remote");

  const notify = (runKey: string, now: number) =>
    withCoordination(
      remote,
      (coordination) =>
        coordination.notifyRemoteParentOfFailedRun({
          parent: conversation,
          child: child.taskId,
          runKey,
          error: "the model request failed",
          evidence: `— evidence for \`${child.taskId}\` —\nstate: error · 1 turn(s)`,
          now,
        }),
      depsFor(conversation),
    );

  const now = Date.now();

  expect(await notify("run-1", now)).toBe("sent");
  expect(await notify("run-1", now + 1_000)).toBe("already-notified");
  expect(await notify("run-1", now + 2_000)).toBe("already-notified");

  const failures = async () =>
    (await userMessages(parent)).filter((text) =>
      text.startsWith(`[Worker report ${child.taskId}: failed]`),
    );

  await expect.poll(failures, { timeout: 8_000 }).toHaveLength(1);

  const [notice] = await failures();

  expect(notice).toContain(
    `Worker task \`${child.taskId}\` ended in error without reporting back.`,
  );
  expect(notice).toContain("error: the model request failed");
  expect(notice).toContain("— evidence for");

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const state = await tx.doc(Children, conversation);
      const record = state.children["tool:remote"];

      if (record) record.lastReportAt = Date.now();
    }, BACKGROUND_CONTEXT);
  });

  expect(await notify("run-2", Date.now() + 3_000)).toBe("already-reported");
  expect(await failures()).toHaveLength(1);
});

it("keeps a completion that lands while a wait is being registered, and wakes once installed", async () => {
  mockFetch(async () => answer("Ack"));

  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);
  const child = await remoteChild(remote, conversation, "tool:remote");

  remote.statuses.set(child.taskId, { state: "running", tail: [] });

  const registered = await withRemoteWaiter(remote, conversation, async (waiter) => {
    let buffered: Promise<boolean> | undefined;

    remote.onStatus = () => {
      buffered ??= (async () => {
        const only = await waiter.remoteWaitConversations(child.taskId);

        expect(only).toEqual([String(conversation)]);

        return waiter.remoteTurnEnded({
          child: child.taskId,
          cutoff: Date.now(),
          only,
          read: async () => ({ state: "idle", lastAssistant: "Ended mid-read", tail: [] }),
        });
      })();
    };

    const result = await waiter.waitFor(
      conversation,
      { kind: "session_turn", session_id: child.taskId },
      BACKGROUND_CONTEXT,
    );

    expect(await buffered).toBe(false);

    return result;
  });

  expect("id" in registered).toBe(true);

  await expect.poll(async () => (await sessionWakes(parent)).length, { timeout: 8_000 }).toBe(1);

  expect((await sessionWakes(parent))[0]?.trigger).toContain("Ended mid-read");
});

it("does not wake a replacement wait with a delayed read from the turn it replaced", async () => {
  mockFetch(async () => answer("Ack"));

  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);
  const child = await remoteChild(remote, conversation, "tool:remote");

  remote.statuses.set(child.taskId, { state: "running", tail: [] });

  await withRemoteWaiter(remote, conversation, async (waiter) => {
    const first = await waiter.waitFor(
      conversation,
      { kind: "session_turn", session_id: child.taskId },
      BACKGROUND_CONTEXT,
    );

    expect("id" in first).toBe(true);

    let release: (status: RemoteStatus) => void = () => undefined;
    const held = new Promise<RemoteStatus>((resolve) => (release = resolve));
    const delayed = waiter.remoteTurnEnded({ child: child.taskId, read: () => held });

    await Promise.resolve();

    const second = await waiter.waitFor(
      conversation,
      { kind: "session_turn", session_id: child.taskId },
      BACKGROUND_CONTEXT,
    );

    expect("id" in second).toBe(true);

    release({ state: "idle", lastAssistant: "First turn ended", tail: [] });

    expect(await delayed).toBe(false);
    expect(await sessionWakes(parent)).toEqual([]);

    remote.statuses.set(child.taskId, {
      state: "idle",
      lastAssistant: "Second turn ended",
      tail: [],
    });

    expect(
      await waiter.remoteTurnEnded({
        child: child.taskId,
        read: () => remote.status(child.taskId, 1),
      }),
    ).toBe(true);

    await expect.poll(async () => (await sessionWakes(parent)).length, { timeout: 8_000 }).toBe(1);

    expect((await sessionWakes(parent))[0]?.trigger).toContain("Second turn ended");
  });
});

it("discards a completion buffered for a registration that skipped the child", async () => {
  mockFetch(async () => answer("Ack"));

  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);
  const child = await remoteChild(remote, conversation, "tool:remote");

  remote.statuses.set(child.taskId, { state: "idle", tail: [] });

  await withRemoteWaiter(remote, conversation, async (waiter) => {
                                                                                                
    let releaseRegistration: () => void = () => undefined;
    const registrationHeld = new Promise<void>((resolve) => (releaseRegistration = resolve));

    let reading: () => void = () => undefined;
    const started = new Promise<void>((resolve) => (reading = resolve));

    remote.statusHeld = registrationHeld;
    remote.onStatus = () => reading();

    const registration = waiter.waitFor(conversation, { kind: "session_turn" }, BACKGROUND_CONTEXT);

    await started;

    let pushReading = false;
    let releasePush: (status: RemoteStatus) => void = () => undefined;
    const pushHeld = new Promise<RemoteStatus>((resolve) => (releasePush = resolve));

    const push = waiter.remoteTurnEnded({
      child: child.taskId,
      read: () => {
        pushReading = true;

        return pushHeld;
      },
    });

    await expect.poll(() => pushReading, { timeout: 4_000 }).toBe(true);

    releaseRegistration();

    expect(await registration).toMatchObject({ waiting_on: "nothing" });

    releasePush({ state: "idle", lastAssistant: "Stale completion", tail: [] });
    expect(await push).toBe(false);

    remote.statusHeld = undefined;
    remote.statuses.set(child.taskId, { state: "running", tail: [] });

    const again = await waiter.waitFor(
      conversation,
      { kind: "session_turn", session_id: child.taskId },
      BACKGROUND_CONTEXT,
    );

    expect("now" in again && again.now).toContain(`when session ${child.taskId}`);

    remote.statuses.set(child.taskId, {
      state: "idle",
      lastAssistant: "Second turn ended",
      tail: [],
    });

    expect(
      await waiter.remoteTurnEnded({
        child: child.taskId,
        read: () => remote.status(child.taskId, 1),
      }),
    ).toBe(true);

    await expect.poll(async () => (await sessionWakes(parent)).length, { timeout: 8_000 }).toBe(1);

    const [wake] = await sessionWakes(parent);

    expect(wake?.trigger).toContain("Second turn ended");
    expect(wake?.trigger).not.toContain("Stale completion");
  });
});

it("sees a settled set of eleven remote children as nothing to wait for", async () => {
  mockFetch(async () => answer("Ack"));

  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);

  for (let index = 0; index < 11; index++) {
    const child = await remoteChild(remote, conversation, `tool:remote-${index}`);

    remote.statuses.set(child.taskId, { state: "idle", tail: [] });
  }

  remote.statusReads.length = 0;

  const waited = await registerWait(remote, conversation, { kind: "session_turn" });

  expect(waited).toMatchObject({ waiting_on: "nothing" });
  expect("idle" in waited && waited.idle).toHaveLength(11);
                                                                                      
  expect(remote.statusReads.filter((read) => read.stateOnly)).toHaveLength(11);
});

it("answers a failed-run notice for a permanent reason terminally, and still notices a pruned child", async () => {
  mockFetch(async () => answer("Ack"));

  const remote = new FakeRemote();
  const parent = await root();
  const conversation = await conversationOf(parent);
  const child = await remoteChild(remote, conversation, "tool:remote");

  const notify = (input: { parent: ConversationId; child: string; runKey: string }) =>
    withCoordination(
      remote,
      (coordination) =>
        coordination.notifyRemoteParentOfFailedRun({
          ...input,
          error: "the model request failed",
          now: Date.now(),
        }),
      depsFor(conversation),
    );

  const local = await localChild(parent);

  await idle(parent, local.id);

  expect(await notify({ parent: conversation, child: local.id, runKey: "run-local" })).toBe(
    "no-parent",
  );

  expect(
    await notify({
      // SAFETY: no conversation is ever minted with this id in these tests: it names a parent
      // session this object does not host, which is what the case is about.
      parent: 999_999 as ConversationId,
      child: child.taskId,
      runKey: "run-missing",
    }),
  ).toBe("no-parent");

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const state = await tx.doc(Children, conversation);

      delete state.children["tool:remote"];
    }, BACKGROUND_CONTEXT);
  });

  expect(await notify({ parent: conversation, child: child.taskId, runKey: "run-pruned" })).toBe(
    "sent",
  );
  expect(await notify({ parent: conversation, child: child.taskId, runKey: "run-pruned" })).toBe(
    "sent",
  );

  const failures = async () =>
    (await userMessages(parent)).filter((text) =>
      text.startsWith(`[Worker report ${child.taskId}: failed]`),
    );

  await expect.poll(failures, { timeout: 8_000 }).toHaveLength(1);
});

it("registers and wakes a local session_turn wait without touching the remote index", async () => {
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));

  mockFetch(async (_, init) => {
    const body = Schema.is(Schema.String)(init?.body) ? init.body : "";

    if (body.includes("Local hold")) await held;

    return answer("Local answer");
  });

  const parent = await root();
  const conversation = await conversationOf(parent);
  const local = await localChild(parent, "Local hold");

  await expect.poll(async () => childState(parent, local.id), { timeout: 8_000 }).toBe("running");

  const registered = await runInDurableObject(owner(), async (agent) => {
    const reads = vi.spyOn(agent["harness"], "snapshot");

    const result = await agent["ciWaiter"].waitFor(
      conversation,
      { kind: "session_turn", session_id: local.id },
      BACKGROUND_CONTEXT,
    );

    const docs = reads.mock.calls.map(
      // SAFETY: every snapshot call takes a document token, whose definition carries its kind.
      ([doc]) => (doc as { definition?: { kind?: string } }).definition?.kind,
    );

    reads.mockRestore();

    return { result, indexReads: docs.filter((kind) => kind === "app.ci-wait-index") };
  });

  expect("id" in registered.result).toBe(true);
  expect(registered.indexReads).toEqual([]);

  expect(
    await runInDurableObject(owner(), (agent) => agent["ciWaiter"]["watchedRemotes"]),
  ).toBeUndefined();

  release();

  await expect.poll(async () => (await sessionWakes(parent)).length, { timeout: 8_000 }).toBe(1);

  const [wake] = await sessionWakes(parent);

  expect(wake?.headline).toContain(`Session \`${local.id}\``);
  expect(wake?.trigger).toContain("Local answer");
});
