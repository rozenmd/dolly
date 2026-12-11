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
import { activeWorkspace, ConversationWorkspace } from "../src/workspace";
import type { SessionMetadata } from "../src/model-defaults";
import { Agent } from "../src/agent";
import type { RemoteChildConfig, RemoteSessions, RemoteStatus } from "../src/session-remote";
import { SESSION_OBJECT_PARENTS_MAX } from "../src/session-remote";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

/**
 * Spawning a worker into its own session object, behind `settings:session-objects`.
 *
 * Real Durable Objects and real storage throughout: `owner` mints the public id, records the home,
 * adopts the conversation in `session-<public id>` and delivers its first prompt over RPC, while
 * the model is the fake provider (as PR 1's tests do). Only the container is unexercised: no test
 * here runs a shell command or a git operation.
 *
 * The spawn path is driven through `Agent.spawnChild` (the owner-only RPC behind
 * POST /api/sessions/:id/children) and the remote operations through the `RemoteSessions` object
 * `owner` hands `Coordination`, so both halves are the production ones. The Worker's HTTP routing
 * is deliberately not exercised: a remote session is read through its own object here, because
 * routing a session id to its home is a later change.
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** An OpenAI catalogue model, so the fake provider's Responses request is used. */
const MODEL = "gpt-6-luna";

/** A Codex Responses SSE stream answering `text`, as the fake provider answers. */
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

/** A Codex Responses SSE stream calling `name` with `args`, as the fake provider answers. */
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

/** A model request that never answers until its request is aborted. */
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

/** The text of a request the fake provider was handed. */
async function sentBody(input: RequestInfo | URL, init?: RequestInit) {
  if (Schema.is(Schema.String)(init?.body)) return init.body;

  if (input instanceof Request && !input.bodyUsed) return input.clone().text();

  return "";
}

const owner = () => env.AGENT.getByName("owner");

/** This object's key-value storage: settings, its adoption record and its metadata. */
function keys(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);
}

function stored(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get(key));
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

/** This object's own view of a session's transcript, as text. */
async function transcriptOf(stub: DurableObjectStub<Agent>, id: string) {
  return JSON.stringify(await stub.transcript(id));
}

/** The user turns one object's conversation holds, oldest first. */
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

/** The conversation id a public session id names in `owner` (a session's sandbox/branch name). */
function conversationOf(publicId: string) {
  return runInDurableObject(owner(), async (_, state) =>
    String((await state.storage.get<number>(`session:${publicId}`)) ?? publicId),
  );
}

/** One conversation's workspace document, read from the object that hosts it. */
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

/** The conversation id a session object adopted: its own, from its adoption record. */
async function adoptedConversationOf(name: string) {
  const record = await stored(name, "session-home:adopted");

  // SAFETY: the object wrote this record when it adopted exactly one conversation.
  const adopted = record as { conversation: number } | undefined;

  if (adopted === undefined) throw new Error(`${name} adopted no conversation`);

  return adopted.conversation;
}

/** The public id of a session `owner` created, as the composer would. */
async function createSession() {
  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error("owner could not create a session");

  return created.id;
}

/** A child spawned through `owner`'s own spawn boundary (Agent.spawnChild). */
async function spawnChild(parent: string, content: string, requestId = crypto.randomUUID()) {
  const spawned = await owner().spawnChild(parent, { content, requestId });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned;
}

/** `owner`'s RemoteSessions, called inside its object: the exact object Coordination is handed. */
function remote<T>(call: (sessions: RemoteSessions) => Promise<T> | T) {
  return runInDurableObject(owner(), async (agent) => call(agent["remoteSessions"]()));
}

/** What a spawn built for the child, as `Coordination` builds it: only the prompt is ours here. */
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
  // The digest is the parent's task text, the value Coordination passes, not the briefing: it is
  // what a retried spawn is matched on.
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

it("with the setting off, a spawn is today's spawn: no home, no flag, no session object", async () => {
  const model = mockFetch(async () => answer("Answered in owner"));

  const parent = await createSession();
  const spawned = await spawnChild(parent, "Child prompt");

  // The setting is off with nothing saved, and the spawn took exactly today's path.
  expect(await owner().sessionObjects()).toEqual({ enabled: false });
  expect(await owner().homeOf(spawned.id)).toBeUndefined();
  expect(await owner().hasHomes()).toBe(false);

  // No home, no flag: nothing in `owner` records a session object at all.
  const kept = await keys("owner");

  expect(kept.filter((key) => key.startsWith("home:"))).toEqual([]);
  expect(kept).not.toContain("homes:any");

  // The child runs in `owner`, as every child does today, on the owner's credential.
  await expect
    .poll(() => transcriptOf(owner(), spawned.id), { timeout: 10_000 })
    .toContain("Answered in owner");

  expect(model).toHaveBeenCalled();

  // The child is named by its local conversation id, not a public id: with the setting off no
  // public id is minted, so no session object name exists to adopt into.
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

  // A worker created in its own object gets the 16-character form: 16 lower-case characters, never
  // all digits, and its length alone says where it lives (session-id.ts `isObjectSessionId`).
  expect(spawned.id).toMatch(/^[0-9a-z]{16}$/);
  expect(spawned.id).not.toMatch(/^[0-9]+$/);
  expect(isObjectSessionId(spawned.id)).toBe(true);
  expect(isObjectSessionId(parent)).toBe(false);

  // The home and the flag `owner` records, and the answer the routing gate reads.
  expect(await owner().sessionObjects()).toEqual({ enabled: true });
  expect(await owner().homeOf(spawned.id)).toBe(sessionObjectNameOf(spawned.id));
  expect(await owner().hasHomes()).toBe(true);
  expect(await keys("owner")).toEqual(expect.arrayContaining([`home:${spawned.id}`, "homes:any"]));

  // The session object hosts exactly one conversation, adopted under the spawn key, one spawn
  // hop out from the parent.
  const home = sessionObjectNameOf(spawned.id);

  expect(await conversations(home)).toHaveLength(1);
  expect(await stored(home, "session-home:adopted")).toMatchObject({
    publicId: spawned.id,
    // The parent is named the way `owner` names it everywhere: its conversation id, which is also
    // the sandbox and branch name a shared checkout must use.
    parentPublicId: await conversationOf(parent),
  });
  expect(await stored(home, "session-home:depth")).toBe(1);

  // `owner` holds no conversation for it: not in its storage and not in its session index.
  expect(
    await runInDurableObject(owner(), (agent) =>
      Effect.runPromise(agent["coordination"].resolve(spawned.id)),
    ),
  ).toBeUndefined();
  expect(await conversations("owner")).toHaveLength(1);

  // The parent's registry lists it by public id.
  const listed = await owner().children(parent);

  expect(listed?.children.map((child) => child.id)).toContain(spawned.id);

  // Its first prompt ran there, to a final answer, on the owner's credential lent over RPC.
  const stub = env.AGENT.getByName(home);

  await expect
    .poll(() => transcriptOf(stub, spawned.id), { timeout: 10_000 })
    .toContain("Hello from the remote worker");

  await expect
    .poll(() => sent.some((headers) => headers.includes(access)), { timeout: 8_000 })
    .toBe(true);

  // Lending is not copying: the child's object holds its adoption and no credential.
  expect((await keys(home)).filter((key) => key.startsWith("credential:"))).toEqual([]);

  // The parent's own transcript never received the child's prompt or answer.
  expect(await transcriptOf(owner(), parent)).not.toContain("Hello from the remote worker");

  // The direct-child routes normalise the id the URL carried: the same child in another case is
  // the child, not "not a direct child".
  expect(await owner().childStatus(parent, spawned.id.toUpperCase())).toMatchObject({
    id: spawned.id,
  });
}, 30_000);

it("names a worker in its own object by its 16-character id: object, row, status and delivery", async () => {
  mockFetch(async () => answer("Working in my own object"));

  await owner().setSessionObjects(true);

  // A web session still gets the 12-character form: its conversation lives in `owner`.
  const parent = await createSession();

  expect(parent).toMatch(/^[0-9a-z]{12}$/);
  expect(isObjectSessionId(parent)).toBe(false);

  const spawned = await spawnChild(parent, "Own object, own id");

  // 16 characters, never all digits: the id's shape says the session lives in its own object.
  expect(spawned.id).toMatch(/^[0-9a-z]{16}$/);
  expect(spawned.id).not.toMatch(/^[0-9]+$/);
  expect(isObjectSessionId(spawned.id)).toBe(true);

  // The object it was minted for, and the home `owner` recorded under that same id.
  const home = sessionObjectNameOf(spawned.id);

  expect(home).toBe(`session-${spawned.id}`);
  expect(await owner().homeOf(spawned.id)).toBe(home);
  expect(await conversations(home)).toHaveLength(1);

  // Its first prompt ran there, and its facts row reached `owner` under the same id: the row the
  // sidebar and `/api/sessions/:id/row` serve for it.
  await expect
    .poll(() => transcriptOf(env.AGENT.getByName(home), spawned.id), { timeout: 10_000 })
    .toContain("Working in my own object");

  await expect
    .poll(async () => (await owner().remoteFact(spawned.id))?.running, { timeout: 15_000 })
    .toBe(false);

  const row = async () => owner().remoteSessionRow(spawned.id);

  expect(await row()).toMatchObject({ id: spawned.id });
  expect((await owner().sessions()).map((session) => session.id)).toContain(spawned.id);

  // Status and delivery reach the same object through the same id, and the delivery is a second
  // user turn in that object's own conversation.
  expect((await status(spawned.id)).lastAssistant).toContain("Working in my own object");
  expect(await deliver(spawned.id, "A follow-up")).toEqual({ ok: true });

  // The first turn is the briefing the spawn built around the prompt; the delivery is the second.
  await expect
    .poll(() => userTurns(home), { timeout: 10_000 })
    .toEqual([expect.stringContaining("Own object, own id"), "A follow-up"]);
}, 30_000);

it("pushes no row from a session that adopted and never began, until a retried spawn begins it", async () => {
  mockFetch(async () => answer("Done after the retry"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  // One request id both halves: `Coordination` keys the spawn by the first prompt's id, so the
  // retried spawn below names the child the failed one already adopted.
  const requestId = crypto.randomUUID();

  // `begin` dies after its start: the metadata write that comes before the first prompt has
  // already told the object's own list the row moved, and the RPC then fails. That is the window
  // a gate on `startRemoteFacts` alone does not close.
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

  // The window the bug lived in: adoption alone must not appear as a sidebar row. A row pushed
  // here would be one nobody can cancel or archive, because the parent has no child for it.
  await new Promise((resolve) => setTimeout(resolve, 1_000));

  expect(await owner().remoteFact(publicId)).toBeUndefined();
  expect((await keys("owner")).filter((key) => key.startsWith("remote-facts:"))).toEqual([]);
  expect(await userTurns(home)).toEqual([]);

  // A row change on the never-begun session (a rename, like the start metadata write above) must
  // not arm a push either: every change notification is gated, not just the start-up one.
  expect(await env.AGENT.getByName(home).renameSession(publicId, "Ghost")).toMatchObject({
    title: "Ghost",
  });
  await new Promise((resolve) => setTimeout(resolve, 1_000));

  expect(await owner().remoteFact(publicId)).toBeUndefined();
  expect((await keys("owner")).filter((key) => key.startsWith("remote-facts:"))).toEqual([]);

  // A restart of the never-begun object reads the same record and still pushes nothing: the
  // start-up path must not undo what only `begin` turns on.
  await abortAllDurableObjects();
  await runInDurableObject(env.AGENT.getByName(home), () => undefined);
  await new Promise((resolve) => setTimeout(resolve, 1_000));

  expect(await owner().remoteFact(publicId)).toBeUndefined();
  expect((await keys("owner")).filter((key) => key.startsWith("remote-facts:"))).toEqual([]);

  // The retried spawn converges on the child adoption recorded and runs its one first prompt.
  // `begin` is only half the spawn: the parent's registry commit and the publication that follows
  // it are `Coordination`'s, and the first attempt died before them — so only the retry publishes,
  // and only then does the session push the one row the sidebar should show. A publish with no
  // registry commit behind it is refused at the boundary.
  expect(await spawnChild(parent, "Do it once", requestId)).toMatchObject({ id: publicId });
  expect(await conversations(home)).toHaveLength(1);

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 15_000 })
    .toBe(true);

  await expect
    .poll(() => transcriptOf(env.AGENT.getByName(home), publicId), { timeout: 10_000 })
    .toContain("Done after the retry");

  // One first turn, and it is the spawn's briefing for this task — the retry ran it once.
  const turns = await userTurns(home);

  expect(turns).toHaveLength(1);
  expect(turns[0]).toContain("Do it once");
  expect((await keys("owner")).filter((key) => key.startsWith("remote-facts:"))).toEqual([
    `remote-facts:${publicId}`,
  ]);
}, 40_000);

it("begins a worker's title redacted before it is cut, so its row holds no fragment of a secret", async () => {
  mockFetch(async () => answer("Hello from the remote worker"));

  // A secret with no recognisable shape: only the owner's credentials know it is one, so a title
  // cut through it could never be recognised — and redacted — again.
  const secret = `Zq${crypto.randomUUID().replace(/-/g, "")}`;

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: secret });
  });

  await owner().setSessionObjects(true);

  // Its first line carries the secret across the 80 characters a title is cut to.
  const prompt = `${"a".repeat(70)}${secret} and the rest of the task`;
  const fragment = secret.slice(0, 10);
  const parent = await createSession();
  const spawned = await spawnChild(parent, prompt);
  const home = sessionObjectNameOf(spawned.id);
  const conversation = await adoptedConversationOf(home);

  // The title its own object began it with: the one its sidebar row is built from, redacted
  // before it was cut.
  const metadata = await runInDurableObject(env.AGENT.getByName(home), (_, state) =>
    state.storage.get<SessionMetadata>(`session-meta:${conversation}`),
  );

  expect(metadata?.title).toContain("[redacted]");
  expect(metadata?.title).not.toContain(fragment);

  // What the parent is served, from its own registry of the child.
  const listed = await owner().children(parent);

  expect(listed?.children.find((child) => child.id === spawned.id)?.title).toContain("[redacted]");
  expect(listed?.children.find((child) => child.id === spawned.id)?.title).not.toContain(fragment);

  await expect
    .poll(() => transcriptOf(env.AGENT.getByName(home), spawned.id), { timeout: 10_000 })
    .toContain("Hello from the remote worker");

  // Its own object pushes the row `owner` lists it by, and the sidebar serves that row's title.
  const sidebar = async () =>
    (await owner().sessions()).find((session) => session.id === spawned.id)?.title ?? "";

  await expect.poll(sidebar, { timeout: 10_000 }).toContain("[redacted]");
  expect(await sidebar()).not.toContain(fragment);

  // The two `dolly` reads that serve the same row: list_sessions and read_session.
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

  // The list names a parent the way the gate resolves it: its public id.
  await owner().setSessionObjects(true, [await conversationOf(listed)]);

  const remote = await spawnChild(listed, "A listed parent's worker");
  const local = await spawnChild(unlisted, "An unlisted parent's worker");

  // Only the listed parent's child has a home and an object of its own.
  expect(await owner().homeOf(remote.id)).toBe(sessionObjectNameOf(remote.id));
  expect(await owner().homeOf(local.id)).toBeUndefined();
  expect(await conversations(sessionObjectNameOf(remote.id))).toHaveLength(1);

  // The other is a conversation in `owner`, exactly as with the setting off: two parents and it.
  expect(await conversations("owner")).toHaveLength(3);

  await expect
    .poll(() => transcriptOf(owner(), local.id), { timeout: 10_000 })
    .toContain("Answered");
}, 30_000);

it("matches an allowlisted parent by the id in its URL and by its conversation id", async () => {
  mockFetch(async () => answer("Answered"));

  // A session created in the web app is linked by a UUID alias, while its conversation id is the
  // internal name (also the only id a locally spawned session has). Either one selects it.
  const byUrl = await createSession();

  await owner().setSessionObjects(true, [byUrl]);

  const fromUrl = await spawnChild(byUrl, "Matched by URL id");

  expect(await owner().homeOf(fromUrl.id)).toBe(sessionObjectNameOf(fromUrl.id));

  const byConversation = await createSession();

  await owner().setSessionObjects(true, [await conversationOf(byConversation)]);

  const fromConversation = await spawnChild(byConversation, "Matched by conversation id");

  expect(await owner().homeOf(fromConversation.id)).toBe(sessionObjectNameOf(fromConversation.id));

  // An entry that names neither id leaves the spawn local.
  const unmatched = await createSession();

  await owner().setSessionObjects(true, [crypto.randomUUID()]);

  const fromUnmatched = await spawnChild(unmatched, "Matches nothing");

  expect(await owner().homeOf(fromUnmatched.id)).toBeUndefined();

  // A UUID is accepted in either case: it is stored in the lower-case form its alias has, so an
  // upper-case entry still selects its session.
  const upper = await createSession();

  await owner().setSessionObjects(true, [upper.toUpperCase()]);

  const fromUpper = await spawnChild(upper, "Matched by an upper-case URL id");

  expect(await owner().homeOf(fromUpper.id)).toBe(sessionObjectNameOf(fromUpper.id));
}, 30_000);

it("matches a session created before the reverse alias index by its URL id", async () => {
  mockFetch(async () => answer("Answered"));

  const parent = await createSession();
  const conversation = await conversationOf(parent);

  // Before the reverse index, only `session:<UUID>` was written; the URL still resolves through
  // it, while this gate used to read only `session-alias:<conversation>`.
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

  // One web session is listed, but this spawn comes from an unlisted local session whose URL id
  // is its conversation id. The miss may read the listed UUID's forward alias; it must never fall
  // back to scanning every `session:` key.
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

  // It stayed local, as an unlisted parent's spawn must.
  expect(await owner().homeOf(run.spawned.id)).toBeUndefined();
}, 30_000);

it("matches an allowlisted parent whose URL id is a NanoID", async () => {
  mockFetch(async () => answer("Answered"));

  const parent = await createSession();
  const conversation = await conversationOf(parent);
  const nanoId = "abc123def456";

  // A new-style session is linked by its NanoID through the same forward `session:<id>` key a
  // UUID uses; write that link for this conversation and list the NanoID.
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
  // Nothing recorded a home or the flag: every object that would host one is untouched.
  expect(await owner().hasHomes()).toBe(false);
  expect(await conversations("owner")).toHaveLength(2);
}, 30_000);

it("reads a stored boolean from before the allowlist existed as on for every spawn", async () => {
  mockFetch(async () => answer("Answered remotely"));

  // The previous shape: a bare boolean, read as a setting with no list and left exactly as stored.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("settings:session-objects", true),
  );

  expect(await owner().sessionObjects()).toEqual({ enabled: true });

  const parent = await createSession();
  const spawned = await spawnChild(parent, "Goes remote");

  expect(await owner().homeOf(spawned.id)).toBe(sessionObjectNameOf(spawned.id));
  // A read migrates nothing: the next PUT is what replaces it.
  expect(await stored("owner", "settings:session-objects")).toBe(true);
}, 30_000);

it("resolves the parent's public id only when the setting names an allowlist", async () => {
  let asked = 0;

  const parent = async () => {
    asked += 1;

    return "42";
  };

  // Off: one in-memory answer, what a spawn costs on main, and no resolution.
  expect(await remote((sessions) => sessions.enabled(parent))).toBe(false);
  expect(asked).toBe(0);

  // On for every spawn: still no resolution.
  await owner().setSessionObjects(true);
  expect(await remote((sessions) => sessions.enabled(parent))).toBe(true);
  expect(asked).toBe(0);

  // A non-empty list is the only state that resolves it, once per check.
  await owner().setSessionObjects(true, ["42"]);
  expect(await remote((sessions) => sessions.enabled(parent))).toBe(true);
  expect(asked).toBe(1);

  // A list naming the URL alias of a web app session matches after that one resolution: the direct
  // id misses, one alias read names the URL id, and the parent is selected.
  const urlListed = await createSession();
  const urlConversation = await conversationOf(urlListed);

  await owner().setSessionObjects(true, [urlListed]);
  expect(await remote((sessions) => sessions.enabled(async () => urlConversation))).toBe(true);

  // The conversation id in the list matches directly.
  await owner().setSessionObjects(true, [urlConversation]);
  expect(await remote((sessions) => sessions.enabled(async () => urlConversation))).toBe(true);

  // An entry naming neither id of the parent does not match it.
  await owner().setSessionObjects(true, [crypto.randomUUID()]);
  expect(await remote((sessions) => sessions.enabled(async () => urlConversation))).toBe(false);
});

it("reads a stored setting that is not the expected value as off", async () => {
  mockFetch(async () => answer("Answered in owner"));

  // Storage is not a boundary: a string in `parents` would spread into characters, and a null
  // would throw when spread. Both read as off, never as a malformed allowlist.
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
  // Called inside the object: a thrown RPC error is also reported as an unhandled rejection by
  // the runtime, which would muddy the run even though the test asserts it.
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

  // Publication is the last spawn step: the child restarts before writing its begun mark.
  const published = vi
    .spyOn(Agent.prototype, "published")
    .mockRejectedValueOnce(new Error("the child restarted before its begun mark"));

  await expect(spawnChild(parent, "Do it once", requestId)).rejects.toThrow();

  published.mockRestore();

  // The parent's registry holds the child now, but the child never marked itself begun: the spawn
  // failed instead of answering success. Its own object repairs the publication when its first
  // turn ends, so the session is not stranded even if the parent never retries.
  const listed = await owner().children(parent);
  const publicId = listed?.children[0]?.id ?? "";

  expect(publicId).not.toBe("");

  const home = sessionObjectNameOf(publicId);

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 20_000 })
    .toBe(true);

  // The retry finds the already-recorded, now-published child, and its first prompt is still
  // admitted once.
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

  // The id it minted is the object-hosted form, and its object is named after it.
  expect(isObjectSessionId(first.publicId)).toBe(true);
  expect(await owner().homeOf(first.publicId)).toBe(sessionObjectNameOf(first.publicId));

  // Evicted between the spawn's steps (or before the tool call was answered): everything so far
  // survives, and the retry repairs nothing that was already done.
  await abortAllDurableObjects();

  // A retry converges on the id already recorded under its `spawn:` key, whatever its length.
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

  // One first prompt and nothing else: the same request id was admitted once.
  expect(await userTurns(home)).toEqual(["Do it once"]);
}, 30_000);

it("refuses a create that reuses its spawn key for different content", async () => {
  mockFetch(async () => answer("First only"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const input = await remoteInput(parent, "Do it once");

  const first = await create(input);

  if ("error" in first) throw new Error(first.error);

  // The parent's registry entry is what normally answers this, and it can be pruned; the claim the
  // spawn was minted under cannot, so it answers the same conflict for itself.
  expect(
    await create({
      ...input,
      prompt: "Do something else",
      contentDigest: await childPromptDigest("Do something else"),
    }),
  ).toEqual({ error: "requestId already used with different content or model" });

  // Refused, not repaired: no second child, and the first one is untouched.
  const home = sessionObjectNameOf(first.publicId);

  expect(await conversations(home)).toHaveLength(1);
  expect((await keys("owner")).filter((key) => key.startsWith("home:"))).toHaveLength(1);

  // The same content is still the same child, and its first prompt still ran exactly once.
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

  // The parent had no repository when it spawned and checked one out afterwards: the briefing
  // `create` receives now names a shared checkout where it said there was none, while the task text
  // — the digest Coordination compares — is unchanged. Replaying the request must find the worker,
  // not answer a conflict.
  const replayed = await create({
    ...input,
    prompt: `${input.prompt}\n\nYou share your parent's checkout.`,
    workspace: { ...input.workspace, title: "Summarize the logs, with a checkout" },
  });

  expect(replayed).toEqual({ publicId: first.publicId });

  const home = sessionObjectNameOf(first.publicId);

  // Still one child, one conversation, one first prompt: the briefing it got was its own.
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

    // The first turn answers at once; the follow-up is held so `running` can be observed.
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

  // A follow-up from the parent starts a second turn in the child's own object.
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

  // A retried delivery carries the same request id: the library admits it once, so no third turn.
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

  // Nothing is running now, and the child says so rather than pretending it stopped something.
  expect(await stop(created.publicId)).toEqual({ ok: false });
}, 30_000);

it("delivers a worker's report to its parent once, and refuses any other session", async () => {
  const parent = await createSession();
  const other = await createSession();

  // The name the worker is told to report to: `owner`'s name for the parent, which is the name its
  // own sandboxes and branch use, not the alias its URL carries.
  const parentName = await conversationOf(parent);

  // The worker's root is a GitHub thread, not the composer: it keeps main's family-only reach, so
  // a session that neither spawned it nor was spawned by it stays refused, exactly as it was.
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

    // The parent's turn starts on the report it received.
    if (body.includes("[Worker report")) return answer("Thanks for the report");

    // Anything carrying the child's own task is the child's turn, step by step: a report to a
    // session that is not its parent, then the report itself, then the same report again under
    // one delivery id.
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

  // A real spawn, so the parent's registry holds the child by public id (which the last-report
  // time is recorded on).
  const created = await spawnChild(parent, "Do the task");
  const publicId = created.id;

  const home = sessionObjectNameOf(publicId);
  const stub = env.AGENT.getByName(home);

  // The refused target never reached the other session.
  await expect
    .poll(() => transcriptOf(owner(), other), { timeout: 10_000 })
    .not.toContain("Wrong target");

  // The child was told plainly that it cannot reach that session: the one `send_to_session` a
  // session object is offered addresses its own children and its parent, and `other` is neither.
  // `other` exists here, so the refusal is `send`'s sentence for a session out of reach — what a
  // worker hosted in `owner` gets for the same call (`reach` resolves `other`, then refuses).
  await expect
    .poll(() => transcriptOf(stub, publicId), { timeout: 10_000 })
    .toContain(`\`${other}\` is not a task this session spawned or its parent.`);

  // The report arrived in the parent's transcript exactly once, with the server's evidence.
  const reports = async () =>
    (await parentUserTurns(parent)).filter((text) => text.startsWith("[Worker report"));

  await expect.poll(async () => (await reports()).length, { timeout: 10_000 }).toBe(1);

  const [report] = await reports();

  expect(report).toContain(`[Worker report ${publicId}]`);
  expect(report).toContain("Done: the tests pass");
  expect(report).toContain(`— evidence for \`${publicId}\``);

  // `owner` recorded when the worker last reported, on the child's own registry entry.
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

  // A parent with a repository checkout: a default (shared-checkout) child works in its sandboxes.
  const created = await owner().createSession({ workspace: { repository: "rozenmd/dolly" } });

  if (!("id" in created)) throw new Error("owner could not create a session");

  const parent = created.id;
  const parentConversation = await conversationOf(parent);
  const spawned = await spawnChild(parent, "Work in the shared checkout");
  const home = sessionObjectNameOf(spawned.id);

  // The child's workspace is the parent's, and it says whose sandboxes it uses: the parent's name.
  const childWorkspace = await workspaceOf(home, await adoptedConversationOf(home));

  expect(childWorkspace?.sharedWith).toBe(parentConversation);
  expect(childWorkspace?.config?.branch).toBe(`dolly/session-${parentConversation}`);

  // What the child's own shell/file tools compute for their sandbox: activeWorkspace over the
  // child's workspace and `workspaceNameOf` of its conversation (the name every tool uses).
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

  // One sandbox, named by the parent, which is what makes the child see the parent's uncommitted
  // work — and what keeps two trees from pushing one branch.
  expect(childSandbox).toBe(parentSandbox);
  expect(childSandbox).toBe(parentConversation);
}, 30_000);

it("gives a grandchild the worker's own sandbox when it shares the worker's checkout", async () => {
  mockFetch(async () => answer("Working in the worker's checkout"));

  await owner().setSessionObjects(true);

  // A parent with a repository checkout, and a worker with a checkout of its own: isolation is what
  // makes the grandchild's parent checkout the worker's rather than the grandparent's.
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

  // The worker's own checkout, on a branch named after the public id it adopted.
  expect(workerWorkspace?.sharedWith).toBeUndefined();
  expect(workerWorkspace?.config?.branch).toBe(`dolly/session-${worker.id}`);

  /** The sandbox a session's own shell and file tools compute, from its workspace and name. */
  const sandboxOf = (state: Awaited<ReturnType<typeof workspaceOf>>, name: string) =>
    runInDurableObject(env.AGENT.getByName(name), async (agent) => {
      const adopted = agent["adopted"];

      if (adopted === undefined) throw new Error(`${name} adopted no conversation`);

      return activeWorkspace(state, agent["workspaceNameOf"](adopted.conversation))?.sandboxId;
    });

  const workerSandbox = await sandboxOf(workerWorkspace, workerHome);

  expect(workerSandbox).toBe(worker.id);

  // A child of the worker that shares its checkout: `sharedWith` is the PARENT'S sandbox name — the
  // worker's — not the grandchild's own id, and not the integer the worker's object hosts it as.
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

  // One sandbox, named by the parent: the grandchild sees the worker's uncommitted work.
  expect(grandSandbox).toBe(workerSandbox);
  expect(grandSandbox).not.toBe(grand.id);
}, 60_000);

it("records a remote worker's parent by its address, in either home", async () => {
  mockFetch(async () => answer("Noted"));

  await owner().setSessionObjects(true);

  // A parent that lives in `owner`: its address is its conversation id, the one name `owner` has.
  const parent = await createSession();
  const parentConversation = await conversationOf(parent);
  const worker = await spawnChild(parent, "Do the worker's thing");

  // What `owner` records as the worker's parent is that address, and `addressOf` is where it comes
  // from: `child-parent:` never holds a name a session could be reached by only from here.
  expect(await stored("owner", `child-parent:${worker.id}`)).toBe(parentConversation);

  expect(
    await runInDurableObject(owner(), (agent) =>
      // SAFETY: the alias resolved above holds a conversation id, the brand Pi's ids are.
      agent["addressOf"](Number(parentConversation) as never),
    ),
  ).toBe(parentConversation);

  // A parent that lives in its own object: its address is the public id it adopted, because its own
  // conversation id is a small integer that names another object's session.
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

  // A child of its own records that same address as its parent, in `owner`'s directory and in the
  // parent's own object: an address in either home, never the integer an object hosts a session by.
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

  // One first prompt, not two: the second create answered the child the first had made.
  expect(await userTurns(home)).toEqual(["Do it once"]);
}, 30_000);

it("spawns the worker from a parent's turn, through spawn_task", async () => {
  let parentCalls = 0;

  mockFetch(async (input, init) => {
    const body = await sentBody(input, init);

    // The parent's turn: spawn_task first, then its answer once the tool returned.
    if (body.includes("Start a child")) {
      parentCalls += 1;

      return parentCalls === 1
        ? toolCall("spawn_task", { prompt: "Child work" }, "spawn")
        : answer("Spawned one.");
    }

    // The worker's own first run, in its own object.
    return answer("Child done");
  });

  await owner().setSessionObjects(true);

  const parent = await createSession();

  expect(await owner().prompt(parent, "Start a child", crypto.randomUUID())).toMatchObject({
    submissionId: expect.any(Number),
  });

  // The tool's own answer names the child by the public id it minted.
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

  // It ran there, with the worker briefing a spawned child gets, and not in `owner`.
  await expect
    .poll(() => transcriptOf(env.AGENT.getByName(home), publicId), { timeout: 10_000 })
    .toContain("Child done");

  expect((await userTurns(home))[0]).toContain("Child work");
  expect(await conversations("owner")).toHaveLength(1);
  expect(await owner().children(parent)).toMatchObject({
    children: [expect.objectContaining({ id: publicId })],
  });
}, 30_000);

it("sends two sibling workers' reports to the parent under their own keys", async () => {
  mockFetch(async () => answer("Noted"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const first = await create(await remoteInput(parent, "First sibling"));
  const second = await create(await remoteInput(parent, "Second sibling"));

  if ("error" in first || "error" in second) throw new Error("a sibling could not be created");

  // The same delivery id from two different workers: each is its own report, because `owner`'s
  // request key names the reporting child. Only a retry from that child deduplicates.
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

  // A retry of the first worker's own report is still one delivery.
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

  // The owner's worker model (Claude) is not connected in this test, and a worker fallback is set:
  // the worker starts on it, exactly as a local child does.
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

  // The fallback state, the return index and the transcript note a local spawn writes are here too:
  // spreading `start` into metadata would have left the worker on the fallback for good.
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

  // Off again: the child that already exists is still reachable through its recorded home, and
  // the flag stays, so nothing that was recorded is forgotten.
  await owner().setSessionObjects(false);

  expect(await owner().hasHomes()).toBe(true);
  expect(await owner().homeOf(first.id)).toBe(home);

  expect((await status(first.id)).state).toBe("idle");
  expect(await deliver(first.id, "Still there?")).toEqual({ ok: true });

  await expect.poll(async () => (await userTurns(home)).length, { timeout: 10_000 }).toBe(2);

  expect(await stop(first.id)).toEqual({ ok: false });

  // Its report still reaches the parent: owner resolves the parent from its own record, not
  // from the setting.
  expect(
    await owner().childReport({
      childPublicId: first.id,
      requestId: crypto.randomUUID(),
      message: "Still reporting",
    }),
  ).toMatchObject({ ok: true });

  // The next spawn is today's spawn again: a conversation in `owner`, no home, no new flag.
  const second = await spawnChild(parent, "Second child");

  expect(await owner().homeOf(second.id)).toBeUndefined();
  expect(await keys("owner")).not.toContain(`home:${second.id}`);
  expect(await conversations("owner")).toHaveLength(2);
}, 30_000);

/** The user turns `owner` holds for one of its sessions, oldest first. */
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
