import { env } from "cloudflare:workers";
import { reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { mockFetch } from "./titles";
import { isLocalConversationId, isObjectSessionId } from "../src/session-id";
import { sessionObjectNameOf } from "./session-id";
import { childPromptDigest, Children } from "../src/coordination";
import { GitHubThreads } from "../src/github-inbox";
import { selfQuery } from "../src/self-query";
import { activeWorkspace, ConversationWorkspace, isReadOnly } from "../src/workspace";
import type { SessionMetadata } from "../src/model-defaults";
import { Agent } from "../src/agent";
import type { RemoteChildConfig, RemoteSessions, RemoteStatus } from "../src/session-remote";
import { SESSION_OBJECT_PARENTS_MAX } from "../src/session-remote";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const MODEL = "gpt-6-luna";

function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_spawn",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    { type: "response.created", response: { id: "resp_spawn", status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_spawn",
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

function toolCall(name: string, args: Record<string, string>, id = name) {
  const call = {
    type: "function_call",
    id: `fc_${id}`,
    call_id: `call_${id}`,
    name,
    arguments: JSON.stringify(args),
  };

  const events = [
    { type: "response.created", response: { id: "resp_spawn", status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item: call },
    {
      type: "response.completed",
      response: {
        id: "resp_spawn",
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

function blocked(init: RequestInit | undefined, onAbort?: () => void) {
  return new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener(
      "abort",
      () => {
        onAbort?.();
        reject(new DOMException("Aborted", "AbortError"));
      },
      { once: true },
    );
  });
}

async function sentBody(input: RequestInfo | URL, init?: RequestInit) {
  if (Schema.is(Schema.String)(init?.body)) return init.body;

  if (input instanceof Request && !input.bodyUsed) return input.clone().text();

  return "";
}

const owner = () => env.AGENT.getByName("owner");

function keys(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);
}

function stored(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get(key));
}

function conversations(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const page = await agent["harness"].commit(
      (tx) => tx.scanConversations({}, 10),
      BACKGROUND_CONTEXT,
    );

    return page.items.map((record) => String(record.id));
  });
}

async function transcriptOf(stub: DurableObjectStub<Agent>, id: string) {
  return JSON.stringify(await stub.transcript(id));
}

function userTurns(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent): Promise<string[]> => {
    const adopted = agent["adopted"];

    if (adopted === undefined) return [];

    const conversation = await agent["harness"].conversation(
      adopted.conversation,
      BACKGROUND_CONTEXT,
    );

    if (!conversation) return [];

    const page = await conversation.entries(
      { order: "ascending" },
      200,
      undefined,
      BACKGROUND_CONTEXT,
    );

    return page.items
      .flatMap((entry) => entry.model ?? [])
      .flatMap((message) => {
        if (message.role !== "user") return [];

        return [
          Schema.is(Schema.String)(message.content)
            ? message.content
            : message.content
                .flatMap((block) => (block.type === "text" ? [block.text] : []))
                .join("\n"),
        ];
      });
  });
}

function conversationOf(publicId: string) {
  return runInDurableObject(owner(), async (_, state) =>
    String((await state.storage.get<number>(`session:${publicId}`)) ?? publicId),
  );
}

function workspaceOf(name: string, conversation: number) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) =>
    agent["harness"].snapshot(
      ConversationWorkspace,
      // SAFETY: a conversation id from this object's own `session:` alias is the brand Pi's ids are.
      conversation as never,
      BACKGROUND_CONTEXT,
    ),
  );
}

async function adoptedConversationOf(name: string) {
  const record = await stored(name, "session-home:adopted");

  // SAFETY: the object wrote this record when it adopted exactly one conversation.
  const adopted = record as { conversation: number } | undefined;

  if (adopted === undefined) throw new Error(`${name} adopted no conversation`);

  return adopted.conversation;
}

async function createSession() {
  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error("owner could not create a session");

  return created.id;
}

async function spawnChild(parent: string, content: string, requestId = crypto.randomUUID()) {
  const spawned = await owner().spawnChild(parent, { content, requestId });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned;
}

function remote<T>(call: (sessions: RemoteSessions) => Promise<T> | T) {
  return runInDurableObject(owner(), async (agent) => call(agent["remoteSessions"]()));
}

const childConfig = (title: string): RemoteChildConfig => ({
  checkout: { kind: "none" },
  keepsAskOwner: false,
  start: {},
  title,
});

const remoteInput = async (
  parentPublicId: string,
  prompt: string,
  spawnKey = crypto.randomUUID(),
): Promise<Parameters<RemoteSessions["create"]>[0]> => ({
  spawnKey,
  parentPublicId,
  model: MODEL,
  prompt,

  contentDigest: await childPromptDigest(prompt),
  requestId: crypto.randomUUID(),
  workspace: childConfig(prompt),
  mode: "code",
  depth: 0,
});

const create = (input: Parameters<RemoteSessions["create"]>[0]) =>
  remote((sessions) => sessions.create(input));

const deliver = (publicId: string, content: string, requestId = crypto.randomUUID()) =>
  remote((sessions) => sessions.deliver(publicId, { requestId, content }));

const status = async (publicId: string, lines = 12): Promise<RemoteStatus> =>
  remote((sessions) => sessions.status(publicId, lines));

const stop = (publicId: string) => remote((sessions) => sessions.stop(publicId));

beforeEach(async () => {
  await reset();

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",

      expires: Date.now() + 30 * 86_400_000,
    });
  });
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("with the setting off, a spawn is today's spawn: no home, no flag, no session object", async () => {
  const model = mockFetch(async () => answer("Answered in owner"));

  const parent = await createSession();
  const spawned = await spawnChild(parent, "Child prompt");

  expect(await owner().sessionObjects()).toEqual({ enabled: false });
  expect(await owner().homeOf(spawned.id)).toBeUndefined();
  expect(await owner().hasHomes()).toBe(false);

  const kept = await keys("owner");

  expect(kept.filter((key) => key.startsWith("home:"))).toEqual([]);
  expect(kept).not.toContain("homes:any");

  await expect
    .poll(() => transcriptOf(owner(), spawned.id), { timeout: 10_000 })
    .toContain("Answered in owner");

  expect(model).toHaveBeenCalled();

  expect(isLocalConversationId(spawned.id)).toBe(true);
}, 30_000);

it("with the setting on, a spawn adopts the worker in its own session object", async () => {
  const sent: string[] = [];

  mockFetch(async (input, init) => {
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );

    sent.push(JSON.stringify([...headers]));

    return answer("Hello from the remote worker");
  });

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const spawned = await spawnChild(parent, "Do the thing");

  expect(spawned.id).toMatch(/^[0-9a-z]{16}$/);
  expect(spawned.id).not.toMatch(/^[0-9]+$/);
  expect(isObjectSessionId(spawned.id)).toBe(true);
  expect(isObjectSessionId(parent)).toBe(false);

  expect(await owner().sessionObjects()).toEqual({ enabled: true });
  expect(await owner().homeOf(spawned.id)).toBe(sessionObjectNameOf(spawned.id));
  expect(await owner().hasHomes()).toBe(true);
  expect(await keys("owner")).toEqual(expect.arrayContaining([`home:${spawned.id}`, "homes:any"]));

  const home = sessionObjectNameOf(spawned.id);

  expect(await conversations(home)).toHaveLength(1);
  expect(await stored(home, "session-home:adopted")).toMatchObject({
    publicId: spawned.id,

    parentPublicId: await conversationOf(parent),
  });
  expect(await stored(home, "session-home:depth")).toBe(1);

  expect(
    await runInDurableObject(owner(), (agent) =>
      Effect.runPromise(agent["coordination"].resolve(spawned.id)),
    ),
  ).toBeUndefined();
  expect(await conversations("owner")).toHaveLength(1);

  const listed = await owner().children(parent);

  expect(listed?.children.map((child) => child.id)).toContain(spawned.id);

  const stub = env.AGENT.getByName(home);

  await expect
    .poll(() => transcriptOf(stub, spawned.id), { timeout: 10_000 })
    .toContain("Hello from the remote worker");

  await expect
    .poll(() => sent.some((headers) => headers.includes(access)), { timeout: 8_000 })
    .toBe(true);

  expect((await keys(home)).filter((key) => key.startsWith("credential:"))).toEqual([]);

  expect(await transcriptOf(owner(), parent)).not.toContain("Hello from the remote worker");

  expect(await owner().childStatus(parent, spawned.id.toUpperCase())).toMatchObject({
    id: spawned.id,
  });
}, 30_000);

it.each(["local", "remote"] as const)(
  "keeps a repo-less ask worker read-only (%s)",
  async (placement) => {
    const repository = "octocat/fixture";
    const url = "https://example.com/worker-fixture";
    const page = "Synthetic worker page";
    const report = "Read-only worker report";
    const prompt = "Read the fixture and report back";
    const parent = await createSession();
    const parentId = await conversationOf(parent);
    const githubRequests: string[] = [];

    mockFetch(async (input, init) => {
      const address = input instanceof Request ? input.url : String(input);

      if (address === url) return new Response(page, { headers: { "content-type": "text/plain" } });

      if (address.startsWith("https://api.github.com/")) {
        githubRequests.push(address);

        if (address !== `https://api.github.com/repos/${repository}/contents/README.md?ref=main`)
          return Response.json({ message: "Unexpected fixture request" }, { status: 404 });

        return Response.json({
          type: "file",
          path: "README.md",
          sha: "a".repeat(40),
          encoding: "base64",
          content: btoa(page),
          size: page.length,
        });
      }

      const sent = await sentBody(input, init);

      if (sent.includes(prompt)) {
        if (!sent.includes("call_fixture_page"))
          return toolCall("web_fetch", { url }, "fixture_page");

        if (sent.includes(page) && !sent.includes("call_fixture_report"))
          return toolCall("send_to_session", { id: parentId, message: report }, "fixture_report");
      }

      return answer("Finished");
    });

    await owner().setSessionObjects(placement === "remote");

    const child = await owner().spawnChild(parent, {
      content: prompt,
      requestId: crypto.randomUUID(),
      mode: "ask",
    });

    if (!child || "error" in child) throw new Error(`spawn refused: ${JSON.stringify(child)}`);

    const home = placement === "remote" ? sessionObjectNameOf(child.id) : "owner";
    const stub = env.AGENT.getByName(home);

    await runInDurableObject(stub, async (agent) => {
      const conversation = Option.getOrThrow(
        await Effect.runPromise(agent["conversation"](child.id)),
      );

      const id = conversation.id;
      const refused = { ok: false, code: "read_only" };
      const pull = { repository, number: 1 };
      const branch = { repository, branch: "fixture" };

      for (const operation of [
        { action: "open_pull_request", ...branch, base: "main", title: "Fixture", body: "Fixture" },
        { action: "update_pull_request", ...pull, title: "Fixture" },
        { action: "mark_pull_request_ready", ...pull },
        { action: "convert_pull_request_to_draft", ...pull },
        { action: "create_branch", ...branch, base: "main" },
        {
          action: "write_file",
          ...branch,
          path: "README.md",
          content: "Fixture",
          message: "Fixture",
        },
        {
          action: "upload_screenshot",
          ...pull,
          image: `r2://screenshots/png/${"a".repeat(64)}`,
          caption: "Fixture",
        },
        {
          action: "create_review",
          ...pull,
          commit_id: "a".repeat(40),
          body: "Fixture",
          event: "COMMENT",
          comments: [],
        },
        { action: "reply_to_review_comment", ...pull, comment_id: 1, body: "Fixture" },
        { action: "resolve_review_thread", ...pull, comment_id: 1 },
      ] as const)
        expect
          .soft(await agent["githubForSession"](id, { operation }), operation.action)
          .toMatchObject(refused);

      for (const input of [
        { action: "commit", message: "Fixture" },
        { action: "push" },
        { action: "open_pull_request", title: "Fixture", body: "Fixture" },
      ] as const)
        expect.soft(await agent["runWorkspace"](id, input), input.action).toMatchObject(refused);

      await expect
        .soft(agent["refuseReadOnly"](id))
        .rejects.toMatchObject({ operation: "session.read_only" });
      expect.soft(await agent["mcpScope"](id)).toBe(false);
      expect(
        await agent["harness"].snapshot(ConversationWorkspace, id, BACKGROUND_CONTEXT),
      ).toMatchObject({ config: null });
      expect(githubRequests).toEqual([]);

      expect(
        await agent["githubForSession"](id, {
          operation: { action: "read_file", repository, path: "README.md", ref: "main" },
        }),
      ).toMatchObject({ ok: true, result: { kind: "file", content: page } });
    });

    await expect.poll(() => transcriptOf(stub, child.id)).toContain(page);
    await expect.poll(async () => (await parentUserTurns(parent)).join("\n")).toContain(report);

    const repoParent = await owner().createSession({ workspace: { repository, ref: "main" } });

    if (!("id" in repoParent)) throw new Error("owner could not create a session");

    for (const [mode, from, host, readOnly, hasRepo] of [
      ["ask", repoParent.id, owner(), true, true],
      ["scratch", parent, owner(), false, false],
      ["code", parent, owner(), false, false],
      ["code", child.id, stub, true, false],
    ] as const) {
      const worker = await host.spawnChild(from, {
        content: mode,
        requestId: crypto.randomUUID(),
        mode,
      });

      if (!worker || "error" in worker) throw new Error(`spawn refused: ${JSON.stringify(worker)}`);

      const name = placement === "remote" ? sessionObjectNameOf(worker.id) : "owner";

      const conversation =
        placement === "remote"
          ? await adoptedConversationOf(name)
          : Number(await conversationOf(worker.id));

      const state = await workspaceOf(name, conversation);

      expect(isReadOnly(state), mode).toBe(readOnly);
      expect(state?.config?.repository, mode).toBe(hasRepo ? repository : undefined);
    }
  },
);

it("names a worker in its own object by its 16-character id: object, row, status and delivery", async () => {
  mockFetch(async () => answer("Working in my own object"));

  await owner().setSessionObjects(true);

  const parent = await createSession();

  expect(parent).toMatch(/^[0-9a-z]{12}$/);
  expect(isObjectSessionId(parent)).toBe(false);

  const spawned = await spawnChild(parent, "Own object, own id");

  expect(spawned.id).toMatch(/^[0-9a-z]{16}$/);
  expect(spawned.id).not.toMatch(/^[0-9]+$/);
  expect(isObjectSessionId(spawned.id)).toBe(true);

  const home = sessionObjectNameOf(spawned.id);

  expect(home).toBe(`session-${spawned.id}`);
  expect(await owner().homeOf(spawned.id)).toBe(home);
  expect(await conversations(home)).toHaveLength(1);

  await expect
    .poll(() => transcriptOf(env.AGENT.getByName(home), spawned.id), { timeout: 10_000 })
    .toContain("Working in my own object");

  await expect
    .poll(async () => (await owner().remoteFact(spawned.id))?.running, { timeout: 15_000 })
    .toBe(false);

  const row = async () => owner().remoteSessionRow(spawned.id);

  expect(await row()).toMatchObject({ id: spawned.id });
  expect((await owner().sessions()).map((session) => session.id)).toContain(spawned.id);

  expect((await status(spawned.id)).lastAssistant).toContain("Working in my own object");
  expect(await deliver(spawned.id, "A follow-up")).toEqual({ ok: true });

  await expect
    .poll(() => userTurns(home), { timeout: 10_000 })
    .toEqual([expect.stringContaining("Own object, own id"), "A follow-up"]);
}, 30_000);

it("pushes no row from a session that adopted and never began, until a retried spawn begins it", async () => {
  mockFetch(async () => answer("Done after the retry"));

  await owner().setSessionObjects(true);

  const parent = await createSession();

  const requestId = crypto.randomUUID();

  const real = Agent.prototype["recordChildStart"];

  const begin = vi.spyOn(Agent.prototype, "recordChildStart").mockImplementationOnce(function (
    this: Agent,
    ...args: Parameters<typeof real>
  ) {
    return real.call(this, ...args).then(() => {
      throw new Error("begin died after its start");
    });
  });

  await expect(spawnChild(parent, "Do it once", requestId)).rejects.toThrow();

  begin.mockRestore();

  const recorded = (await keys("owner")).find((key) => key.startsWith("home:"));
  const publicId = recorded?.slice("home:".length) ?? "";

  expect(publicId).not.toBe("");

  const home = sessionObjectNameOf(publicId);

  expect(await stored(home, "session-home:adopted")).toMatchObject({ publicId });

  await new Promise((resolve) => setTimeout(resolve, 1_000));

  expect(await owner().remoteFact(publicId)).toBeUndefined();
  expect((await keys("owner")).filter((key) => key.startsWith("remote-facts:"))).toEqual([]);
  expect(await userTurns(home)).toEqual([]);

  expect(await env.AGENT.getByName(home).renameSession(publicId, "Ghost")).toMatchObject({
    title: "Ghost",
  });
  await new Promise((resolve) => setTimeout(resolve, 1_000));

  expect(await owner().remoteFact(publicId)).toBeUndefined();
  expect((await keys("owner")).filter((key) => key.startsWith("remote-facts:"))).toEqual([]);

  await abortAllDurableObjects();
  await runInDurableObject(env.AGENT.getByName(home), () => undefined);
  await new Promise((resolve) => setTimeout(resolve, 1_000));

  expect(await owner().remoteFact(publicId)).toBeUndefined();
  expect((await keys("owner")).filter((key) => key.startsWith("remote-facts:"))).toEqual([]);

  expect(await spawnChild(parent, "Do it once", requestId)).toMatchObject({ id: publicId });
  expect(await conversations(home)).toHaveLength(1);

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 15_000 })
    .toBe(true);

  await expect
    .poll(() => transcriptOf(env.AGENT.getByName(home), publicId), { timeout: 10_000 })
    .toContain("Done after the retry");

  const turns = await userTurns(home);

  expect(turns).toHaveLength(1);
  expect(turns[0]).toContain("Do it once");
  expect((await keys("owner")).filter((key) => key.startsWith("remote-facts:"))).toEqual([
    `remote-facts:${publicId}`,
  ]);
}, 40_000);

it("begins a worker's title redacted before it is cut, so its row holds no fragment of a secret", async () => {
  mockFetch(async () => answer("Hello from the remote worker"));

  const secret = `Zq${crypto.randomUUID().replace(/-/g, "")}`;

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: secret });
  });

  await owner().setSessionObjects(true);

  const prompt = `${"a".repeat(70)}${secret} and the rest of the task`;
  const fragment = secret.slice(0, 10);
  const parent = await createSession();
  const spawned = await spawnChild(parent, prompt);
  const home = sessionObjectNameOf(spawned.id);
  const conversation = await adoptedConversationOf(home);

  const metadata = await runInDurableObject(env.AGENT.getByName(home), (_, state) =>
    state.storage.get<SessionMetadata>(`session-meta:${conversation}`),
  );

  expect(metadata?.title).toContain("[redacted]");
  expect(metadata?.title).not.toContain(fragment);

  const listed = await owner().children(parent);

  expect(listed?.children.find((child) => child.id === spawned.id)?.title).toContain("[redacted]");
  expect(listed?.children.find((child) => child.id === spawned.id)?.title).not.toContain(fragment);

  await expect
    .poll(() => transcriptOf(env.AGENT.getByName(home), spawned.id), { timeout: 10_000 })
    .toContain("Hello from the remote worker");

  const sidebar = async () =>
    (await owner().sessions()).find((session) => session.id === spawned.id)?.title ?? "";

  await expect.poll(sidebar, { timeout: 10_000 }).toContain("[redacted]");
  expect(await sidebar()).not.toContain(fragment);

  const dolly = await runInDurableObject(owner(), async (agent) => {
    const caller = await agent["ctx"].storage.get<number>(`session:${parent}`);

    // SAFETY: the stored alias is a conversation id, the brand Pi's ids are.
    const deps = agent["selfQueryDeps"](caller as never);

    return {
      list: await selfQuery({ action: "list_sessions", kind: "all", limit: 50 }, deps),
      read: await selfQuery({ action: "read_session", session: spawned.id }, deps),
    };
  });

  expect(JSON.stringify(dolly.list)).toContain("[redacted]");
  expect(JSON.stringify(dolly)).not.toContain(fragment);
}, 30_000);

it("with an allowlist, only the parent sessions it names spawn remotely", async () => {
  mockFetch(async () => answer("Answered"));

  const listed = await createSession();
  const unlisted = await createSession();

  await owner().setSessionObjects(true, [await conversationOf(listed)]);

  const remote = await spawnChild(listed, "A listed parent's worker");
  const local = await spawnChild(unlisted, "An unlisted parent's worker");

  expect(await owner().homeOf(remote.id)).toBe(sessionObjectNameOf(remote.id));
  expect(await owner().homeOf(local.id)).toBeUndefined();
  expect(await conversations(sessionObjectNameOf(remote.id))).toHaveLength(1);

  expect(await conversations("owner")).toHaveLength(3);

  await expect
    .poll(() => transcriptOf(owner(), local.id), { timeout: 10_000 })
    .toContain("Answered");
}, 30_000);

it("matches an allowlisted parent by the id in its URL and by its conversation id", async () => {
  mockFetch(async () => answer("Answered"));

  const byUrl = await createSession();

  await owner().setSessionObjects(true, [byUrl]);

  const fromUrl = await spawnChild(byUrl, "Matched by URL id");

  expect(await owner().homeOf(fromUrl.id)).toBe(sessionObjectNameOf(fromUrl.id));

  const byConversation = await createSession();

  await owner().setSessionObjects(true, [await conversationOf(byConversation)]);

  const fromConversation = await spawnChild(byConversation, "Matched by conversation id");

  expect(await owner().homeOf(fromConversation.id)).toBe(sessionObjectNameOf(fromConversation.id));

  const unmatched = await createSession();

  await owner().setSessionObjects(true, [crypto.randomUUID()]);

  const fromUnmatched = await spawnChild(unmatched, "Matches nothing");

  expect(await owner().homeOf(fromUnmatched.id)).toBeUndefined();

  const upper = await createSession();

  await owner().setSessionObjects(true, [upper.toUpperCase()]);

  const fromUpper = await spawnChild(upper, "Matched by an upper-case URL id");

  expect(await owner().homeOf(fromUpper.id)).toBe(sessionObjectNameOf(fromUpper.id));
}, 30_000);

it("matches a session created before the reverse alias index by its URL id", async () => {
  mockFetch(async () => answer("Answered"));

  const parent = await createSession();
  const conversation = await conversationOf(parent);

  await runInDurableObject(owner(), (_, state) =>
    state.storage.delete(`session-alias:${conversation}`),
  );

  await owner().setSessionObjects(true, [parent]);

  const spawned = await spawnChild(parent, "A legacy parent's worker");

  expect(await owner().homeOf(spawned.id)).toBe(sessionObjectNameOf(spawned.id));
}, 30_000);

it("bounds an allowlist miss to the allowlist and never scans the alias history", async () => {
  mockFetch(async () => answer("Answered in owner"));

  const parent = await createSession();

  await owner().setSessionObjects(true, [crypto.randomUUID()]);

  const run = await runInDurableObject(owner(), async (agent) => {
    let scans = 0;
    const aliases = agent["sessionAliases"].bind(agent);

    agent["sessionAliases"] = async (force?: boolean) => {
      scans += 1;

      return aliases(force);
    };

    const spawned = await agent["spawnChild"](parent, {
      content: "An unlisted parent's worker",
      requestId: crypto.randomUUID(),
    });

    return { scans, spawned };
  });

  expect(run.scans).toBe(0);

  if (!run.spawned || "error" in run.spawned) throw new Error("spawn refused");

  expect(await owner().homeOf(run.spawned.id)).toBeUndefined();
}, 30_000);

it("matches an allowlisted parent whose URL id is a NanoID", async () => {
  mockFetch(async () => answer("Answered"));

  const parent = await createSession();
  const conversation = await conversationOf(parent);
  const nanoId = "abc123def456";

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(`session:${nanoId}`, Number(conversation)),
  );

  await owner().setSessionObjects(true, [nanoId]);

  const spawned = await spawnChild(nanoId, "Matched by a NanoID");

  expect(await owner().homeOf(spawned.id)).toBe(sessionObjectNameOf(spawned.id));
}, 30_000);

it("with an empty allowlist, no spawn goes remote", async () => {
  mockFetch(async () => answer("Answered in owner"));

  const parent = await createSession();

  await owner().setSessionObjects(true, []);

  const spawned = await spawnChild(parent, "Stays local");

  expect(await owner().sessionObjects()).toEqual({ enabled: true, parents: [] });
  expect(await owner().homeOf(spawned.id)).toBeUndefined();

  expect(await owner().hasHomes()).toBe(false);
  expect(await conversations("owner")).toHaveLength(2);
}, 30_000);

it("reads a stored boolean from before the allowlist existed as on for every spawn", async () => {
  mockFetch(async () => answer("Answered remotely"));

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("settings:session-objects", true),
  );

  expect(await owner().sessionObjects()).toEqual({ enabled: true });

  const parent = await createSession();
  const spawned = await spawnChild(parent, "Goes remote");

  expect(await owner().homeOf(spawned.id)).toBe(sessionObjectNameOf(spawned.id));

  expect(await stored("owner", "settings:session-objects")).toBe(true);
}, 30_000);

it("resolves the parent's public id only when the setting names an allowlist", async () => {
  let asked = 0;

  const parent = async () => {
    asked += 1;

    return "42";
  };

  expect(await remote((sessions) => sessions.enabled(parent))).toBe(false);
  expect(asked).toBe(0);

  await owner().setSessionObjects(true);
  expect(await remote((sessions) => sessions.enabled(parent))).toBe(true);
  expect(asked).toBe(0);

  await owner().setSessionObjects(true, ["42"]);
  expect(await remote((sessions) => sessions.enabled(parent))).toBe(true);
  expect(asked).toBe(1);

  const urlListed = await createSession();
  const urlConversation = await conversationOf(urlListed);

  await owner().setSessionObjects(true, [urlListed]);
  expect(await remote((sessions) => sessions.enabled(async () => urlConversation))).toBe(true);

  await owner().setSessionObjects(true, [urlConversation]);
  expect(await remote((sessions) => sessions.enabled(async () => urlConversation))).toBe(true);

  await owner().setSessionObjects(true, [crypto.randomUUID()]);
  expect(await remote((sessions) => sessions.enabled(async () => urlConversation))).toBe(false);
});

it("reads a stored setting that is not the expected value as off", async () => {
  mockFetch(async () => answer("Answered in owner"));

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("settings:session-objects", { enabled: true, parents: "123" }),
  );

  expect(await owner().sessionObjects()).toEqual({ enabled: false });

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("settings:session-objects", { enabled: true, parents: null }),
  );
  await abortAllDurableObjects();

  expect(await owner().sessionObjects()).toEqual({ enabled: false });

  const parent = await createSession();
  const spawned = await spawnChild(parent, "Stays local");

  expect(await owner().homeOf(spawned.id)).toBeUndefined();
  expect(await conversations("owner")).toHaveLength(2);
}, 30_000);

it("refuses an invalid or over-long allowlist in setSessionObjects", async () => {
  await runInDurableObject(owner(), async (agent) => {
    await expect(
      agent["setSessionObjects"](
        true,
        Array.from({ length: SESSION_OBJECT_PARENTS_MAX + 1 }, (_, index) => String(index + 1)),
      ),
    ).rejects.toThrow(`at most ${SESSION_OBJECT_PARENTS_MAX} session ids`);

    await expect(agent["setSessionObjects"](true, ["042"])).rejects.toThrow(
      `at most ${SESSION_OBJECT_PARENTS_MAX} session ids`,
    );
  });
});

it("reports a failed publication, and the retry publishes the recorded child", async () => {
  mockFetch(async () => answer("Ran once"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const requestId = crypto.randomUUID();

  const published = vi
    .spyOn(Agent.prototype, "published")
    .mockRejectedValueOnce(new Error("the child restarted before its begun mark"));

  await expect(spawnChild(parent, "Do it once", requestId)).rejects.toThrow();

  published.mockRestore();

  const listed = await owner().children(parent);
  const publicId = listed?.children[0]?.id ?? "";

  expect(publicId).not.toBe("");

  const home = sessionObjectNameOf(publicId);

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 20_000 })
    .toBe(true);

  expect(await spawnChild(parent, "Do it once", requestId)).toMatchObject({ id: publicId });
  expect(await conversations(home)).toHaveLength(1);

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 15_000 })
    .toBe(true);

  await expect
    .poll(() => transcriptOf(env.AGENT.getByName(home), publicId), { timeout: 10_000 })
    .toContain("Ran once");

  const turns = await userTurns(home);

  expect(turns).toHaveLength(1);
  expect(turns[0]).toContain("Do it once");
}, 40_000);

it("converges on one child and one first prompt when a create is retried after an eviction", async () => {
  mockFetch(async () => answer("Only once"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const input = await remoteInput(parent, "Do it once");

  const first = await create(input);

  if ("error" in first) throw new Error(first.error);

  expect(isObjectSessionId(first.publicId)).toBe(true);
  expect(await owner().homeOf(first.publicId)).toBe(sessionObjectNameOf(first.publicId));

  await abortAllDurableObjects();

  expect(await create(input)).toEqual({ publicId: first.publicId });
  expect(await create(input)).toEqual({ publicId: first.publicId });
  expect((await keys("owner")).filter((key) => key.startsWith("home:"))).toEqual([
    `home:${first.publicId}`,
  ]);

  const home = sessionObjectNameOf(first.publicId);

  expect(await conversations(home)).toHaveLength(1);

  await expect
    .poll(() => transcriptOf(env.AGENT.getByName(home), first.publicId), { timeout: 10_000 })
    .toContain("Only once");

  expect(await userTurns(home)).toEqual(["Do it once"]);
}, 30_000);

it("refuses a create that reuses its spawn key for different content", async () => {
  mockFetch(async () => answer("First only"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const input = await remoteInput(parent, "Do it once");

  const first = await create(input);

  if ("error" in first) throw new Error(first.error);

  expect(
    await create({
      ...input,
      prompt: "Do something else",
      contentDigest: await childPromptDigest("Do something else"),
    }),
  ).toEqual({ error: "requestId already used with different content or model" });

  const home = sessionObjectNameOf(first.publicId);

  expect(await conversations(home)).toHaveLength(1);
  expect((await keys("owner")).filter((key) => key.startsWith("home:"))).toHaveLength(1);

  expect(await create(input)).toEqual({ publicId: first.publicId });

  await expect
    .poll(() => transcriptOf(env.AGENT.getByName(home), first.publicId), { timeout: 10_000 })
    .toContain("First only");

  expect(await userTurns(home)).toEqual(["Do it once"]);
}, 30_000);

it("finds the same child when only the parent's checkout changed", async () => {
  mockFetch(async () => answer("Summarised"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const input = await remoteInput(parent, "Summarize the logs");

  const first = await create(input);

  if ("error" in first) throw new Error(first.error);

  const replayed = await create({
    ...input,
    prompt: `${input.prompt}\n\nYou share your parent's checkout.`,
    workspace: { ...input.workspace, title: "Summarize the logs, with a checkout" },
  });

  expect(replayed).toEqual({ publicId: first.publicId });

  const home = sessionObjectNameOf(first.publicId);

  expect(await conversations(home)).toHaveLength(1);
  expect((await keys("owner")).filter((key) => key.startsWith("home:"))).toHaveLength(1);

  await expect
    .poll(() => transcriptOf(env.AGENT.getByName(home), first.publicId), { timeout: 10_000 })
    .toContain("Summarised");

  expect(await userTurns(home)).toEqual(["Summarize the logs"]);
}, 30_000);

it("delivers a parent's message into a second turn and reports the child's state", async () => {
  let calls = 0;
  let release!: () => void;

  const holding = new Promise<void>((resolve) => {
    release = resolve;
  });

  mockFetch(async () => {
    calls += 1;

    if (calls === 1) return answer("First answer");

    await holding;

    return answer("Second answer");
  });

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const input = await remoteInput(parent, "First prompt");
  const created = await create(input);

  if ("error" in created) throw new Error(created.error);

  const home = sessionObjectNameOf(created.publicId);
  const stub = env.AGENT.getByName(home);

  await expect
    .poll(() => transcriptOf(stub, created.publicId), { timeout: 10_000 })
    .toContain("First answer");

  const idle = await status(created.publicId, 12);

  expect(idle.state).toBe("idle");
  expect(idle.lastAssistant).toContain("First answer");
  expect(idle.tail.length).toBeGreaterThan(0);
  expect(idle.evidence).toContain("computed by the server");

  const requestId = crypto.randomUUID();

  expect(await deliver(created.publicId, "A follow-up", requestId)).toEqual({ ok: true });

  await expect
    .poll(async () => (await status(created.publicId)).state, { timeout: 8_000 })
    .toBe("running");

  release();

  await expect
    .poll(() => transcriptOf(stub, created.publicId), { timeout: 10_000 })
    .toContain("Second answer");

  expect(await userTurns(home)).toEqual(["First prompt", "A follow-up"]);

  expect(await deliver(created.publicId, "A follow-up", requestId)).toEqual({ ok: true });
  expect(await userTurns(home)).toEqual(["First prompt", "A follow-up"]);
}, 30_000);

it("stops a run in flight, and says when there was nothing to stop", async () => {
  let calls = 0;
  let aborted = false;

  mockFetch(async (input, init) => {
    calls += 1;

    if (calls === 1) return answer("First answer");

    return blocked(init, () => {
      aborted = true;
    });
  });

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const created = await create(await remoteInput(parent, "First prompt"));

  if ("error" in created) throw new Error(created.error);

  const stub = env.AGENT.getByName(sessionObjectNameOf(created.publicId));

  await expect
    .poll(() => transcriptOf(stub, created.publicId), { timeout: 10_000 })
    .toContain("First answer");

  expect(await deliver(created.publicId, "A long job")).toEqual({ ok: true });

  await expect
    .poll(async () => (await status(created.publicId)).state, { timeout: 8_000 })
    .toBe("running");

  expect(await stop(created.publicId)).toEqual({ ok: true });
  expect(aborted).toBe(true);

  await expect
    .poll(async () => (await status(created.publicId)).state, { timeout: 8_000 })
    .toBe("idle");

  expect(await stop(created.publicId)).toEqual({ ok: false });
}, 30_000);

it("delivers a worker's report to its parent once, and refuses any other session", async () => {
  const parent = await createSession();
  const other = await createSession();

  const parentName = await conversationOf(parent);

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const threads = await tx.doc(GitHubThreads);

      // SAFETY: `conversationOf` reads the `session:<public id>` alias, which `owner` writes as a
      // conversation id, so the string is one.
      threads.threads["octo/app#1"] = { id: Number(parentName) as ConversationId, events: {} };
    }, BACKGROUND_CONTEXT);
  });

  let childCalls = 0;

  mockFetch(async (input, init) => {
    const body = await sentBody(input, init);

    if (body.includes("[Worker report")) return answer("Thanks for the report");

    if (body.includes("Do the task")) {
      childCalls += 1;

      if (childCalls === 1)
        return toolCall("send_to_session", { id: other, message: "Wrong target" }, "wrong");

      if (childCalls === 2 || childCalls === 3)
        return toolCall(
          "send_to_session",
          { id: parentName, message: "Done: the tests pass", delivery_id: "report-1" },
          `report-${childCalls}`,
        );
    }

    return answer("Finished.");
  });

  await owner().setSessionObjects(true);

  const created = await spawnChild(parent, "Do the task");
  const publicId = created.id;

  const home = sessionObjectNameOf(publicId);
  const stub = env.AGENT.getByName(home);

  await expect
    .poll(() => transcriptOf(owner(), other), { timeout: 10_000 })
    .not.toContain("Wrong target");

  await expect
    .poll(() => transcriptOf(stub, publicId), { timeout: 10_000 })
    .toContain(`\`${other}\` is not a task this session spawned or its parent.`);

  const reports = async () =>
    (await parentUserTurns(parent)).filter((text) => text.startsWith("[Worker report"));

  await expect.poll(async () => (await reports()).length, { timeout: 10_000 }).toBe(1);

  const [report] = await reports();

  expect(report).toContain(`[Worker report ${publicId}]`);
  expect(report).toContain("Done: the tests pass");
  expect(report).toContain(`— evidence for \`${publicId}\``);

  const record = await runInDurableObject(owner(), async (agent, state) => {
    const parentConversation = await state.storage.get<number>(`session:${parent}`);

    if (parentConversation === undefined) throw new Error("the parent has no conversation");

    const children = await agent["harness"].snapshot(
      Children,
      // SAFETY: the stored alias is a conversation id, the type Pi's ids are.
      parentConversation as never,
      BACKGROUND_CONTEXT,
    );

    return Object.values(children?.children ?? {}).find((child) => String(child.id) === publicId);
  });

  expect(record?.lastReportAt).toBeTypeOf("number");
}, 30_000);

it("gives a shared-checkout worker its parent's sandbox, not one named by its own id", async () => {
  mockFetch(async () => answer("Working in the parent's checkout"));

  await owner().setSessionObjects(true);

  const created = await owner().createSession({ workspace: { repository: "rozenmd/dolly" } });

  if (!("id" in created)) throw new Error("owner could not create a session");

  const parent = created.id;
  const parentConversation = await conversationOf(parent);
  const spawned = await spawnChild(parent, "Work in the shared checkout");
  const home = sessionObjectNameOf(spawned.id);

  const childWorkspace = await workspaceOf(home, await adoptedConversationOf(home));

  expect(childWorkspace?.sharedWith).toBe(parentConversation);
  expect(childWorkspace?.config?.branch).toBe(`dolly/session-${parentConversation}`);

  const childSandbox = await runInDurableObject(env.AGENT.getByName(home), async (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error("the session object adopted no conversation");

    return activeWorkspace(childWorkspace, agent["workspaceNameOf"](adopted.conversation))
      ?.sandboxId;
  });

  const parentState = await workspaceOf("owner", Number(parentConversation));

  const parentSandbox = await runInDurableObject(
    owner(),
    // SAFETY: the alias resolved above holds a conversation id, the brand Pi's ids are.
    async (agent) =>
      activeWorkspace(parentState, agent["workspaceNameOf"](Number(parentConversation) as never))
        ?.sandboxId,
  );

  expect(childSandbox).toBe(parentSandbox);
  expect(childSandbox).toBe(parentConversation);
}, 30_000);

it("gives a grandchild the worker's own sandbox when it shares the worker's checkout", async () => {
  mockFetch(async () => answer("Working in the worker's checkout"));

  await owner().setSessionObjects(true);

  const created = await owner().createSession({ workspace: { repository: "rozenmd/dolly" } });

  if (!("id" in created)) throw new Error("owner could not create a session");

  const worker = await owner().spawnChild(created.id, {
    content: "Work in a checkout of your own",
    requestId: crypto.randomUUID(),
    isolatedWorktree: true,
  });

  if (!worker || "error" in worker) throw new Error(`spawn refused: ${JSON.stringify(worker)}`);

  const workerHome = sessionObjectNameOf(worker.id);
  const workerWorkspace = await workspaceOf(workerHome, await adoptedConversationOf(workerHome));

  expect(workerWorkspace?.sharedWith).toBeUndefined();
  expect(workerWorkspace?.config?.branch).toBe(`dolly/session-${worker.id}`);

  const sandboxOf = (state: Awaited<ReturnType<typeof workspaceOf>>, name: string) =>
    runInDurableObject(env.AGENT.getByName(name), async (agent) => {
      const adopted = agent["adopted"];

      if (adopted === undefined) throw new Error(`${name} adopted no conversation`);

      return activeWorkspace(state, agent["workspaceNameOf"](adopted.conversation))?.sandboxId;
    });

  const workerSandbox = await sandboxOf(workerWorkspace, workerHome);

  expect(workerSandbox).toBe(worker.id);

  const grand = await env.AGENT.getByName(workerHome).spawnChild(worker.id, {
    content: "Work in the worker's checkout",
    requestId: crypto.randomUUID(),
  });

  if (!grand || "error" in grand) throw new Error(`spawn refused: ${JSON.stringify(grand)}`);

  const grandHome = sessionObjectNameOf(grand.id);
  const grandWorkspace = await workspaceOf(grandHome, await adoptedConversationOf(grandHome));

  expect(grandWorkspace?.sharedWith).toBe(workerSandbox);
  expect(grandWorkspace?.config?.branch).toBe(`dolly/session-${worker.id}`);

  const grandSandbox = await sandboxOf(grandWorkspace, grandHome);

  expect(grandSandbox).toBe(workerSandbox);
  expect(grandSandbox).not.toBe(grand.id);
}, 60_000);

it("records a remote worker's parent by its address, in either home", async () => {
  mockFetch(async () => answer("Noted"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const parentConversation = await conversationOf(parent);
  const worker = await spawnChild(parent, "Do the worker's thing");

  expect(await stored("owner", `child-parent:${worker.id}`)).toBe(parentConversation);

  expect(
    await runInDurableObject(owner(), (agent) =>
      // SAFETY: the alias resolved above holds a conversation id, the brand Pi's ids are.
      agent["addressOf"](Number(parentConversation) as never),
    ),
  ).toBe(parentConversation);

  const workerHome = sessionObjectNameOf(worker.id);
  const workerConversation = String(await adoptedConversationOf(workerHome));

  expect(workerConversation).toMatch(/^\d+$/);
  expect(workerConversation).not.toBe(worker.id);

  expect(
    await runInDurableObject(env.AGENT.getByName(workerHome), (agent) => {
      const adopted = agent["adopted"];

      if (adopted === undefined) throw new Error("the session object adopted no conversation");

      return {
        address: agent["addressOf"](adopted.conversation),
        workspaceName: agent["workspaceNameOf"](adopted.conversation),
      };
    }),
  ).toEqual({ address: worker.id, workspaceName: worker.id });

  const grand = await env.AGENT.getByName(workerHome).spawnChild(worker.id, {
    content: "Do the grandchild's thing",
    requestId: crypto.randomUUID(),
  });

  if (!grand || "error" in grand) throw new Error(`spawn refused: ${JSON.stringify(grand)}`);

  expect(await stored("owner", `child-parent:${grand.id}`)).toBe(worker.id);
  expect(await stored(workerHome, `child-parent:${grand.id}`)).toBe(worker.id);
}, 60_000);

it("creates one child when two creates race on one spawn key", async () => {
  mockFetch(async () => answer("Only one of me"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const input = await remoteInput(parent, "Do it once");

  const [first, second] = await Promise.all([create(input), create(input)]);

  expect(first).toEqual(second);
  expect("error" in first).toBe(false);

  if ("error" in first) throw new Error(first.error);

  const home = sessionObjectNameOf(first.publicId);

  expect(await conversations(home)).toHaveLength(1);

  await expect
    .poll(() => transcriptOf(env.AGENT.getByName(home), first.publicId), { timeout: 10_000 })
    .toContain("Only one of me");

  expect(await userTurns(home)).toEqual(["Do it once"]);
}, 30_000);

it("spawns the worker from a parent's turn, through spawn_task", async () => {
  let parentCalls = 0;

  mockFetch(async (input, init) => {
    const body = await sentBody(input, init);

    if (body.includes("Start a child")) {
      parentCalls += 1;

      return parentCalls === 1
        ? toolCall("spawn_task", { prompt: "Child work" }, "spawn")
        : answer("Spawned one.");
    }

    return answer("Child done");
  });

  await owner().setSessionObjects(true);

  const parent = await createSession();

  expect(await owner().prompt(parent, "Start a child", crypto.randomUUID())).toMatchObject({
    submissionId: expect.any(Number),
  });

  let publicId = "";

  await vi.waitFor(
    async () => {
      const match = /Spawned task `([^`]+)`/.exec(await transcriptOf(owner(), parent));

      expect(match).not.toBeNull();
      publicId = match?.[1] ?? "";
    },
    { timeout: 10_000 },
  );

  const home = sessionObjectNameOf(publicId);

  expect(await owner().homeOf(publicId)).toBe(home);

  await expect
    .poll(() => transcriptOf(env.AGENT.getByName(home), publicId), { timeout: 10_000 })
    .toContain("Child done");

  expect((await userTurns(home))[0]).toContain("Child work");
  expect(await conversations("owner")).toHaveLength(1);
  expect(await owner().children(parent)).toMatchObject({
    children: [expect.objectContaining({ id: publicId })],
  });
}, 30_000);

const SUBREQUEST_LIMIT = "Subrequest depth limit exceeded";
const SUBREQUEST_LIMIT_WITH_DETAIL = `${SUBREQUEST_LIMIT}. This request looped back into the Workers runtime too many times. This can happen e.g. if you have a Worker or Durable Object that calls other Workers or objects recursively.`;
const OTHER_FAILURE = `Unexpected rejection: ${SUBREQUEST_LIMIT}`;

const SpawnModelInput = Schema.fromJsonString(
  Schema.Struct({ input: Schema.Array(Schema.Unknown) }),
);

const SpawnToolOutput = Schema.Struct({
  type: Schema.Literal("function_call_output"),
  call_id: Schema.String,
  output: Schema.String,
});

it.each(
  (
    [
      {
        stage: "preflight",
        operation: "parent.worker_settings",
        depth: 0,
        guidance: "If the child is absent, re-issue that one spawn alone in a later step.",
      },
      {
        stage: "create",
        operation: "child.remote_create",
        depth: 1,
        guidance:
          "A missing entry does not prove the child did not start. Do not re-issue the spawn based only on its absence.",
      },
      {
        stage: "publish",
        operation: "child.remote_publish",
        depth: 1,
        guidance:
          "A missing entry does not prove the child did not start. Do not re-issue the spawn based only on its absence.",
      },
    ] as const
  ).flatMap((scenario) =>
    [
      { message: SUBREQUEST_LIMIT, recognized: true },
      { message: SUBREQUEST_LIMIT_WITH_DETAIL, recognized: true },
      { message: `${SUBREQUEST_LIMIT}. Try again later.`, recognized: true },
      { message: `remote exception: ${SUBREQUEST_LIMIT}`, recognized: true },
      {
        message: `remote exception: remote exception: ${SUBREQUEST_LIMIT_WITH_DETAIL}`,
        recognized: true,
      },
      {
        message: `remote exception: remote exception: ${SUBREQUEST_LIMIT}. Retry in a separate request.`,
        recognized: true,
      },
      { message: `${SUBREQUEST_LIMIT}: Try again later.`, recognized: false },
      { message: `${SUBREQUEST_LIMIT} by the test adapter`, recognized: false },
      { message: OTHER_FAILURE, recognized: false },
      { message: `remote exception: ${OTHER_FAILURE}`, recognized: false },
    ].map((form) => ({ ...scenario, ...form })),
  ),
)(
  "surfaces and records a $stage rejection at depth $depth: $message",
  async ({ stage, operation, depth, message, guidance, recognized }) => {
    const spawnPrompt = "Delegate one scratch task";
    const callId = "diagnostic_spawn";
    const outputs: string[] = [];

    mockFetch(async (input, init) => {
      const body = await sentBody(input, init);

      const request = Option.getOrUndefined(Schema.decodeUnknownOption(SpawnModelInput)(body));

      const result = request?.input.find(
        (item) => Schema.is(SpawnToolOutput)(item) && item.call_id === `call_${callId}`,
      );

      if (Schema.is(SpawnToolOutput)(result)) outputs.push(result.output);
      else if (body.includes(spawnPrompt))
        return toolCall("spawn_task", { prompt: "The scratch task", mode: "scratch" }, callId);

      return answer("Finished");
    });

    await owner().setSessionObjects(true);
    const parent = await createSession();
    const caller = depth === 0 ? parent : (await spawnChild(parent, "Worker fixture")).id;
    const hosting = depth === 0 ? "owner-hosted" : "homed";
    const stub = depth === 0 ? owner() : env.AGENT.getByName(sessionObjectNameOf(caller));

    if (depth === 1) await expect.poll(() => transcriptOf(stub, caller)).toContain("Finished");

    const realCreate = Agent.prototype.createChildForSessionObject;
    let unrecorded: string | undefined;

    const failure = Match.value(stage).pipe(
      Match.when("preflight", () =>
        vi.spyOn(Agent.prototype, "workerSettings").mockRejectedValueOnce(new Error(message)),
      ),
      Match.when("create", () =>
        vi
          .spyOn(Agent.prototype, "createChildForSessionObject")
          .mockImplementationOnce(async function (this: Agent, ...args) {
            const created = await realCreate.call(this, ...args);

            if ("publicId" in created) unrecorded = created.publicId;

            throw new Error(message);
          }),
      ),
      Match.when("publish", () =>
        vi.spyOn(Agent.prototype, "publishRemote").mockRejectedValueOnce(new Error(message)),
      ),
      Match.exhaustive,
    );

    const logs = vi.spyOn(console, "warn");

    const expected = recognized
      ? `${SUBREQUEST_LIMIT} during spawn_task ${stage} (${operation}; logical depth ${depth}; ${hosting}). Call list_children first to check for the child. ${guidance}`
      : message;

    expect(await stub.prompt(caller, spawnPrompt, crypto.randomUUID())).toMatchObject({
      submissionId: expect.any(Number),
    });

    await expect.poll(() => outputs[0], { timeout: 10_000 }).toBeDefined();
    expect(outputs[0]).toBe(`<harness>\n[error] ${expected}\n</harness>`);
    expect(failure).toHaveBeenCalledTimes(1);
    expect(await owner().ownerPapercut({ action: "toolFailures", options: {} })).toMatchObject({
      groups: [expect.objectContaining({ count: 1, sample_message: expected })],
    });

    if (stage === "create") {
      expect(await stub.children(caller)).toMatchObject({ children: [] });

      if (unrecorded === undefined) throw new Error("The remote create did not start a child");

      const home = sessionObjectNameOf(unrecorded);

      await expect
        .poll(() => userTurns(home))
        .toEqual([expect.stringContaining("The scratch task")]);
    }

    const spawnLogs = logs.mock.calls.filter(([event]) => event === "spawn_task_subrequest_depth");
    expect(spawnLogs).toEqual(
      recognized
        ? [
            [
              "spawn_task_subrequest_depth",
              {
                event: "spawn_task_subrequest_depth",
                stage,
                operation,
                depth,
                hosting,
                invocation: "direct",
              },
            ],
          ]
        : [],
    );
  },
  30_000,
);

function spawnDiagnosticModel(args: Record<string, string>, list = false) {
  const marker = "Run the diagnostic fixture";
  const outputs = new Map<string, string>();

  mockFetch(async (input, init) => {
    const body = await sentBody(input, init);
    const request = Option.getOrUndefined(Schema.decodeUnknownOption(SpawnModelInput)(body));
    const results = request?.input.filter(Schema.is(SpawnToolOutput)) ?? [];

    for (const result of results) outputs.set(result.call_id, result.output);

    if (!body.includes(marker)) return answer("Fixture finished");

    if (!results.some((result) => result.call_id === "call_diagnostic_spawn"))
      return toolCall("spawn_task", args, "diagnostic_spawn");

    if (list && !results.some((result) => result.call_id === "call_diagnostic_list"))
      return toolCall("list_children", {}, "diagnostic_list");

    return answer("Fixture finished");
  });

  return { marker, outputs };
}

const diagnosticOutput = (
  stage: "preflight" | "create" | "record" | "publish",
  operation: string,
  depth: number | "unknown",
  hosting: "homed" | "owner-hosted",
) => {
  const guidance =
    stage === "preflight"
      ? "If the child is absent, re-issue that one spawn alone in a later step."
      : "A missing entry does not prove the child did not start. Do not re-issue the spawn based only on its absence.";

  return `<harness>\n[error] ${SUBREQUEST_LIMIT} during spawn_task ${stage} (${operation}; logical depth ${depth}; ${hosting}). Call list_children first to check for the child. ${guidance}\n</harness>`;
};

const SPAWN_WARNING = "spawn_task_subrequest_depth";

function diagnosticWarning(
  stage: "preflight" | "create" | "record" | "publish",
  operation: string,
  depth: number | "unknown",
  hosting: "homed" | "owner-hosted",
) {
  return [
    SPAWN_WARNING,
    { event: SPAWN_WARNING, stage, operation, depth, hosting, invocation: "direct" },
  ];
}

it.each([
  {
    boundary: "adopt",
    stage: "create",
    operation: "child.remote_create",
    started: false,
    listed: false,
  },
  {
    boundary: "begin",
    stage: "create",
    operation: "child.remote_create",
    started: false,
    listed: false,
  },
  { boundary: "record", stage: "record", operation: "child.record", started: true, listed: false },
  {
    boundary: "published",
    stage: "publish",
    operation: "child.remote_publish",
    started: true,
    listed: true,
  },
] as const)(
  "reports $stage at the inner $boundary boundary with started=$started and listed=$listed",
  async ({ boundary, stage, operation, started, listed }) => {
    const prompt = "Synthetic child job";
    const { marker, outputs } = spawnDiagnosticModel({ prompt, mode: "scratch" }, true);

    await owner().setSessionObjects(true);

    const parent = await createSession();
    const caller = (await spawnChild(parent, "Homed caller fixture")).id;
    const stub = env.AGENT.getByName(sessionObjectNameOf(caller));

    await expect.poll(() => transcriptOf(stub, caller)).toContain("Fixture finished");

    let child: string | undefined;
    let recordArmed = false;
    let recordCalls = 0;
    const error = new Error(SUBREQUEST_LIMIT_WITH_DETAIL);
    const adopt = Agent.prototype.adopt;
    const begin = Agent.prototype.begin;

    const adoption = vi.spyOn(Agent.prototype, "adopt").mockImplementationOnce(async function (
      this: Agent,
      input,
    ) {
      child = input.publicId;

      if (boundary === "adopt") throw error;

      return adopt.call(this, input);
    });

    const beginning = vi.spyOn(Agent.prototype, "begin").mockImplementationOnce(async function (
      this: Agent,
      input,
    ) {
      if (boundary === "begin") throw error;

      const result = await begin.call(this, input);

      if (boundary === "record" && !("error" in result)) recordArmed = true;

      return result;
    });

    const publishing = vi.spyOn(Agent.prototype, "published");

    if (boundary === "published") publishing.mockRejectedValueOnce(error);

    if (boundary === "record") {
      await runInDurableObject(stub, (agent) => {
        const harness = agent["harness"];
        const conversation = harness.conversation.bind(harness);

        vi.spyOn(harness, "conversation").mockImplementation(async (...args) => {
          const handle = await conversation(...args);

          if (handle) {
            const commit = handle.commit.bind(handle);
            handle.commit = (...args) => {
              if (!recordArmed) return commit(...args);

              recordArmed = false;
              recordCalls++;

              return Promise.reject(error);
            };
          }

          return handle;
        });
      });
    }

    const logs = vi.spyOn(console, "warn");

    expect(await stub.prompt(caller, marker, crypto.randomUUID())).toMatchObject({
      submissionId: expect.any(Number),
    });
    await expect
      .poll(() => outputs.get("call_diagnostic_spawn"), { timeout: 10_000 })
      .toBeDefined();

    expect(adoption).toHaveBeenCalledTimes(1);
    expect(beginning).toHaveBeenCalledTimes(boundary === "adopt" ? 0 : 1);
    expect(recordCalls).toBe(boundary === "record" ? 1 : 0);
    expect(publishing).toHaveBeenCalledTimes(boundary === "published" ? 1 : 0);

    if (!child) throw new Error("The child's adopt was not attempted");

    await expect.poll(() => outputs.get("call_diagnostic_list"), { timeout: 10_000 }).toBeDefined();

    const listing: unknown = JSON.parse(outputs.get("call_diagnostic_list") ?? "null");

    expect(listing).toMatchObject({
      total: listed ? 1 : 0,
      children: listed ? [{ id: child }] : [],
    });

    const home = sessionObjectNameOf(child);

    if (started) {
      await expect.poll(() => userTurns(home)).toEqual([expect.stringContaining(prompt)]);
    } else {
      expect(await userTurns(home)).toEqual([]);
    }

    expect(outputs.get("call_diagnostic_spawn")).toBe(
      diagnosticOutput(stage, operation, 1, "homed"),
    );
    expect(logs.mock.calls.filter(([event]) => event === SPAWN_WARNING)).toEqual([
      diagnosticWarning(stage, operation, 1, "homed"),
    ]);
  },
  30_000,
);

it.each([
  { message: `remote exception: ${SUBREQUEST_LIMIT}. Use a shorter request.`, recognized: true },
  { message: "No enrolled repository matches that name.", recognized: false },
  { message: OTHER_FAILURE, recognized: false },
])(
  "keeps the cross-repository resolution contract for $message",
  async ({ message, recognized }) => {
    const repo = "fixture-org/fixture-project";
    const { marker, outputs } = spawnDiagnosticModel({ prompt: "Synthetic child job", repo }, true);
    const parent = await createSession();
    const requested: string[] = [];

    await runInDurableObject(owner(), (agent) => {
      vi.spyOn(agent["coordination"]["deps"], "repository").mockImplementationOnce((name) => {
        requested.push(name);

        return Promise.reject(new Error(message));
      });
    });

    const logs = vi.spyOn(console, "warn");

    expect(await owner().prompt(parent, marker, crypto.randomUUID())).toMatchObject({
      submissionId: expect.any(Number),
    });
    await expect
      .poll(() => outputs.get("call_diagnostic_spawn"), { timeout: 10_000 })
      .toBeDefined();
    expect(outputs.get("call_diagnostic_spawn")).toBe(
      recognized
        ? diagnosticOutput("preflight", "parent.repository", 0, "owner-hosted")
        : `Could not use ${repo}: An error occurred in Effect.tryPromise`,
    );
    await expect
      .poll(() => outputs.get("call_diagnostic_list"), { timeout: 10_000 })
      .toBe('{"children":[],"total":0,"running":0}');
    expect(requested).toEqual([repo]);
    expect(logs.mock.calls.filter(([event]) => event === SPAWN_WARNING)).toEqual(
      recognized ? [diagnosticWarning("preflight", "parent.repository", 0, "owner-hosted")] : [],
    );
  },
  30_000,
);

it.each(["hangs", "rejects"] as const)(
  "reports a homed preflight failure promptly with unknown depth when the depth lookup %s",
  async (behavior) => {
    const { marker, outputs } = spawnDiagnosticModel({
      prompt: "Synthetic child job",
      mode: "scratch",
    });

    await owner().setSessionObjects(true);

    const parent = await createSession();
    const caller = (await spawnChild(parent, "Homed caller fixture")).id;
    const stub = env.AGENT.getByName(sessionObjectNameOf(caller));

    await expect.poll(() => transcriptOf(stub, caller)).toContain("Fixture finished");

    const release = Promise.withResolvers<undefined>();
    const logs = vi.spyOn(console, "warn");

    await runInDurableObject(stub, (agent) => {
      vi.spyOn(agent["coordination"]["deps"], "depth").mockImplementation(() =>
        behavior === "hangs" ? release.promise : Promise.reject(new Error("Unavailable depth")),
      );
      vi.spyOn(agent["coordination"]["deps"], "workerSettings").mockRejectedValueOnce(
        new Error(SUBREQUEST_LIMIT),
      );
    });

    try {
      expect(await stub.prompt(caller, marker, crypto.randomUUID())).toMatchObject({
        submissionId: expect.any(Number),
      });
      await expect
        .poll(() => outputs.get("call_diagnostic_spawn"), { timeout: 2_000 })
        .toBe(diagnosticOutput("preflight", "parent.worker_settings", "unknown", "homed"));
      expect(logs.mock.calls.filter(([event]) => event === SPAWN_WARNING)).toEqual([
        diagnosticWarning("preflight", "parent.worker_settings", "unknown", "homed"),
      ]);
    } finally {
      release.resolve(undefined);
    }
  },
  30_000,
);

it("sends two sibling workers' reports to the parent under their own keys", async () => {
  mockFetch(async () => answer("Noted"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const first = await create(await remoteInput(parent, "First sibling"));
  const second = await create(await remoteInput(parent, "Second sibling"));

  if ("error" in first || "error" in second) throw new Error("a sibling could not be created");

  expect(
    await owner().childReport({
      childPublicId: first.publicId,
      requestId: "report-1",
      message: "From the first sibling",
    }),
  ).toMatchObject({ ok: true });

  expect(
    await owner().childReport({
      childPublicId: second.publicId,
      requestId: "report-1",
      message: "From the second sibling",
    }),
  ).toMatchObject({ ok: true });

  const reports = async () =>
    (await parentUserTurns(parent)).filter((text) => text.startsWith("[Worker report"));

  await expect.poll(async () => (await reports()).length, { timeout: 10_000 }).toBe(2);

  const text = (await reports()).join("\n");

  expect(text).toContain(`[Worker report ${first.publicId}]`);
  expect(text).toContain(`[Worker report ${second.publicId}]`);
  expect(text).toContain("From the first sibling");
  expect(text).toContain("From the second sibling");

  await owner().childReport({
    childPublicId: first.publicId,
    requestId: "report-1",
    message: "From the first sibling",
  });

  expect((await reports()).length).toBe(2);
}, 30_000);

it("records a worker's fallback start the way a local spawn does, and schedules its return", async () => {
  mockFetch(async () => answer("Started on the fallback"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const parentConversation = await conversationOf(parent);

  await runInDurableObject(owner(), async (_, state) => {
    const key = `session-meta:${parentConversation}`;
    const existing = await state.storage.get<SessionMetadata>(key);

    await state.storage.put(key, {
      ...existing,
      workerModel: "claude-opus-5-5",
      workerThinkingLevel: "off",
      workerFallbackModel: "gpt-6-sol",
      workerFallbackThinkingLevel: "low",
    });
  });

  const spawned = await spawnChild(parent, "Worker task on the fallback");
  const home = sessionObjectNameOf(spawned.id);
  const conversation = await adoptedConversationOf(home);

  await expect
    .poll(() => transcriptOf(env.AGENT.getByName(home), spawned.id), { timeout: 10_000 })
    .toContain("Started on the fallback");

  expect(await stored(home, `session-meta:${conversation}`)).toMatchObject({
    spawned: true,
    fallback: { from: "claude-opus-5-5", to: "gpt-6-sol", reason: "unavailable" },
  });
  expect(await stored(home, `fallback-return:${conversation}`)).toBeTypeOf("number");

  const notes = await runInDurableObject(env.AGENT.getByName(home), async (agent) => {
    const view = await agent["harness"].conversation(
      // SAFETY: the conversation id came from this object's own adoption record.
      conversation as never,
      BACKGROUND_CONTEXT,
    );

    if (!view) return [];

    const page = await view.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT);

    return page.items.filter((entry) => entry.kind === "dolly.fallback");
  });

  expect(notes).toHaveLength(1);
  expect(JSON.stringify(notes[0]?.data)).toContain(
    "claude-opus-5-5 was unavailable after its retries",
  );
}, 30_000);

it("turning the setting off strands nothing and makes the next spawn local", async () => {
  mockFetch(async () => answer("Still answering"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const first = await spawnChild(parent, "First child");
  const home = sessionObjectNameOf(first.id);

  await expect
    .poll(() => transcriptOf(env.AGENT.getByName(home), first.id), { timeout: 10_000 })
    .toContain("Still answering");

  await owner().setSessionObjects(false);

  expect(await owner().hasHomes()).toBe(true);
  expect(await owner().homeOf(first.id)).toBe(home);

  expect((await status(first.id)).state).toBe("idle");
  expect(await deliver(first.id, "Still there?")).toEqual({ ok: true });

  await expect.poll(async () => (await userTurns(home)).length, { timeout: 10_000 }).toBe(2);

  expect(await stop(first.id)).toEqual({ ok: false });

  expect(
    await owner().childReport({
      childPublicId: first.id,
      requestId: crypto.randomUUID(),
      message: "Still reporting",
    }),
  ).toMatchObject({ ok: true });

  const second = await spawnChild(parent, "Second child");

  expect(await owner().homeOf(second.id)).toBeUndefined();
  expect(await keys("owner")).not.toContain(`home:${second.id}`);
  expect(await conversations("owner")).toHaveLength(2);
}, 30_000);

function parentUserTurns(publicId: string) {
  return runInDurableObject(owner(), async (agent, state): Promise<string[]> => {
    const conversation = await state.storage.get<number>(`session:${publicId}`);

    if (conversation === undefined) return [];

    const view = await agent["harness"].conversation(
      // SAFETY: the stored alias is a conversation id, the type Pi's ids are.
      conversation as never,
      BACKGROUND_CONTEXT,
    );

    if (!view) return [];

    const page = await view.entries({ order: "ascending" }, 200, undefined, BACKGROUND_CONTEXT);

    return page.items
      .flatMap((entry) => entry.model ?? [])
      .flatMap((message) => {
        if (message.role !== "user") return [];

        return [
          Schema.is(Schema.String)(message.content)
            ? message.content
            : message.content
                .flatMap((block) => (block.type === "text" ? [block.text] : []))
                .join("\n"),
        ];
      });
  });
}
