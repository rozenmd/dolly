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

/**
 * `task_status` and `cancel_task` on a session that lives in its own object
 * (`session-<16-character id>`), for every caller/target pair this step covers.
 *
 * `owner` is the only object that keeps the records saying where a session lives (`home:`), who
 * spawned it (`child-parent:`) and what it is (`session-origin:`). A target in an object of its own
 * is no conversation here, so `Coordination.reach` cannot place it and both tools used to answer a
 * name they did not know — even for a caller main would allow, if every session were hosted here.
 *
 * The rule this file pins, which is main's rule read with both sessions in `owner`:
 *
 * | caller                          | target                                 | task_status | cancel_task |
 * | ------------------------------- | -------------------------------------- | ----------- | ----------- |
 * | web-rooted, writable            | a parentless web session in its object  | reads       | refuses     |
 * | web-rooted, writable            | another session's worker in its object  | reads       | refuses     |
 * | web-rooted, writable            | its own child in its object             | reads       | stops it    |
 * | web-rooted, read-only           | either stranger above                   | refuses     | refuses     |
 * | web-rooted, read-only           | its own parent                          | reads       | refuses     |
 * | not web-rooted                  | either stranger above                   | refuses     | refuses     |
 * | a session in its own object     | a parentless web session in its object  | reads       | refuses     |
 * | a session in its own object     | another session's worker in its object  | reads       | refuses     |
 * | a session in its own object     | its own child in its object             | reads       | stops it    |
 *
 * The second pairing this file pins is the one a session in its own object used to be refused
 * outright: a target `owner` HOSTS as a conversation. Main allowed it all along — both sessions
 * were conversations there — so the rule is main's `Coordination.reach`, decided from `owner`'s own
 * records, and the answer is the same one a caller `owner` hosts gets, in the shape a session
 * object's own status answer carries (`remoteStatusText`):
 *
 * | caller in its own object         | target `owner` hosts                    | task_status          |
 * | -------------------------------- | --------------------------------------- | -------------------- |
 * | web-rooted, writable             | a web session here (a stranger)         | reads                |
 * | its own child, web-rooted or not | that child's parent                     | reads (family edge)  |
 * | web-rooted, read-only            | a stranger                              | refuses              |
 * | web-rooted, read-only            | its own parent                          | reads (family edge)  |
 * | not web-rooted                   | a stranger                              | refuses              |
 * | any                              | itself                                  | refuses, before reads |
 * | any                              | an id nothing resolves                   | refuses              |
 * | any                              | a bare conversation id                   | refuses, never resolved |
 *
 * `cancel_task` keeps main's narrower rule — a session stops the tasks it spawned and nothing else —
 * decided from `owner`'s own record of the target's parent (`child-parent:`), so a session object
 * stops a task `owner` hosts only when that record names it: `Cancelled task …` with the target's
 * own children stopped too, or `Nothing to cancel on …` when nothing was running. Every other
 * target gets main's refusal, byte for byte.
 *
 * Redaction is the target's own rule: everything `owner` puts in that answer is masked with the
 * list it keeps for its own titles and transcripts before it leaves, as a session object masks its
 * own answer, so a secret stored in the target's title, transcript tail or evidence stays here.
 *
 * "reads" is what `task_status` shows for a session in its own object: its state, its title, its
 * evidence block when its object sends one, and its transcript tail — the fields the tool shows for
 * a local session, minus the mode, model and creation instant, which only the target's own parent
 * records here. A target whose publication `owner` never confirmed is not readable at all: it is a
 * worker whose parent died between the home write and the registry commit, and the directory does
 * not hold it yet.
 *
 * Real Durable Objects, real storage and real RPC throughout: `createSession`, `createWebSession`
 * and `spawnChild` are the production creation paths, `Coordination.status`/`cancel` are the calls
 * the tools' execute makes, and the transcript read is the target object's own. The fake provider
 * answers the runs a spawn starts; nothing here contacts a provider, a container or GitHub.
 */

/** What every seeded credential carries: a JWT with an account id and a far-future expiry. */
const ACCESS = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** The refresh token the seeded credential carries; no test here needs a refresh. */
const REFRESH = "test-refresh";

/** An OpenAI catalogue model, so a session started here is one this build knows. */
const MODEL = "gpt-6-luna";

const owner = () => env.AGENT.getByName("owner");

/** The object that hosts a session: its home, named by the public id `owner` minted. */
const object = (publicId: string) => env.AGENT.getByName(sessionObjectNameOf(publicId));

/** One value in one object's key-value storage. */
function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

/**
 * `owner`'s key-value calls, from here until the spies are restored, and **only** those: the spies
 * are installed on `owner`'s own storage instance, so a session object's reads and writes are not
 * recorded here.
 */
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

/** The keys one `get` call read: the batched array of keys, or the single key. */
function getKeys(call: readonly unknown[]): string[] {
  const [first] = call;

  return Array.isArray(first) ? first.map(String) : [String(first)];
}

/** The storage operations those spies recorded, as the counts a change is measured by. */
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

/** A Codex Responses SSE stream answering `text`, so a delivered turn ends cleanly. */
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

/**
 * A session the web app starts while the `web` switch is off: `owner` hosts it, as it does on main,
 * and its root conversation is what makes it a session started from the web app.
 */
async function webSessionInOwner(workspace?: { repository: string }) {
  await owner().setSessionObjects(false);

  const created = await owner().createSession(workspace === undefined ? {} : { workspace });

  if (!("id" in created)) throw new Error(`owner refused the start: ${JSON.stringify(created)}`);

  const conversation = await stored<ConversationId>("owner", `session:${created.id}`);

  if (conversation === undefined) throw new Error(`owner hosts no session ${created.id}`);

  return { publicId: created.id, conversation };
}

/** A web session `owner` creates in an object of its own, through the one web creation path. */
async function webSessionInObject(workspace?: { repository: string }) {
  await owner().setSessionObjects(false, undefined, { web: true });

  const input = { model: MODEL, requestId: crypto.randomUUID() };

  const created = await owner().createWebSession(
    workspace === undefined ? input : { ...input, workspace },
  );

  if ("error" in created) throw new Error(`the web creation was refused: ${created.error}`);

  return created.publicId;
}

/** A worker `owner` spawned into its own object from `parentPublicId`, behind the setting. */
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

/** The conversation a session object adopted: the id its own transcripts are keyed by. */
function adoptedConversation(publicId: string) {
  return runInDurableObject(object(publicId), (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${publicId} adopted no conversation`);

    return adopted.conversation;
  });
}

/** Whether `agent` reads a conversation as a session started from the web app. */
function startedFromWeb(agent: Agent, conversation: ConversationId) {
  return agent["startedFromWeb"](conversation);
}

/** Wait until a session object reports its own session idle: a spawned child's first turn ends. */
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

/** `Coordination.status`, the call `task_status`'s execute makes, in the object hosting `caller`. */
function statusIn(name: string, caller: ConversationId, id: string) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) =>
    Effect.runPromise(agent["coordination"].status(caller, id)),
  );
}

/** `Coordination.cancel`, the call `cancel_task`'s execute makes, in the object hosting `caller`. */
function cancelIn(name: string, caller: ConversationId, id: string) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) =>
    Effect.runPromise(agent["coordination"].cancel(caller, id)),
  );
}

/** `ciWaiter.waitFor`, the call `wait_for`'s execute makes, in the object hosting the waiter. */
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

/** Main's refusal for a name neither the caller's records nor `owner`'s place. */
const unknownSession = (id: string) => `No task/session with id \`${id}\`.`;

/** Main's refusal for a session that exists but this caller may not read. */
const notReachable = (id: string) => `\`${id}\` is not a task this session spawned or its parent.`;

/** A secret `owner` holds: the credential's refresh token, which its redaction list masks. */
async function seedSecret(secret: string, provider = "openai") {
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put(`credential:${provider}`, {
      type: "oauth",
      access: ACCESS,
      refresh: secret,
      // Outlives the test, so no OAuth refresh (which would need a write) is attempted.
      expires: Date.now() + 30 * 86_400_000,
    });
  });
}

/** The title `owner` shows for a session it hosts, written where `sessionTitle` reads it. */
async function nameSession(conversation: ConversationId, title: string) {
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put(sessionMetadataKey(conversation), { title });
  });
}

/** Start a turn in a session `owner` hosts, through the same call the composer's route makes. */
async function startHostedTurn(publicId: string, content: string) {
  const started = await owner().prompt(publicId, content, crypto.randomUUID());

  if (!started || "error" in started)
    throw new Error(`owner refused the prompt: ${JSON.stringify(started)}`);
}

/** The state `owner` gives a session it hosts, read as a caller there. */
async function hostedState(caller: ConversationId, id: string) {
  const read = await statusIn("owner", caller, id);

  return read.ok ? read.state : `refused: ${read.error}`;
}

/**
 * A model call that never answers — and rejects when the run is aborted, as a real fetch does, so a
 * stop settles instead of waiting for a turn nobody will finish.
 */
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

/**
 * A turn that failed after it streamed, as the harness leaves it: the prompt, the shell call it made
 * and its error result, then the error entry, which keeps the partial answer AND the message the run
 * ended on. Every string carries the secret across one of the cutoffs the status answer clips at.
 */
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

/** Usage of a fixture message: nothing billed. */
const ZERO_USAGE = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** One recorded shell call and its result, for the evidence block. */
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

/** Write those entries into `conversation` of the object named `name`. */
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

/**
 * `owner`'s record that `parentPublicId` spawned the session `childPublicId`, as a spawn from a
 * session in an object of its own records it (`child-parent:<child>` → that session's public id).
 *
 * No creation path of this build puts a session `owner` hosts under such a parent — a session
 * object's children are created in objects of their own — so a test that needs that pairing writes
 * the one record the rule reads, rather than waiting for a creation path that does not exist yet.
 */
async function recordSpawnedBy(parentPublicId: string, childPublicId: string) {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(`child-parent:${childPublicId}`, parentPublicId),
  );
}

/** Main's sentence for a target this session did not spawn. */
const cannotCancel = (id: string) =>
  `\`${id}\` was not spawned by this session; cancel_task only cancels tasks this session started with spawn_task.`;

/** The sentence `cancel_task` gives a child of its own with nothing running. */
const nothingToCancel = (id: string) =>
  `Nothing to cancel on \`${id}\` (idle, done, or an external run this server doesn't own).`;

beforeEach(async () => {
  await reset();

  // The owner is the only object with a credential: a session object reaches it through
  // OwnerServices, never by keeping a copy.
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access: ACCESS,
      refresh: REFRESH,
      // Outlives the test, so no OAuth refresh (which would need a write) is attempted.
      expires: Date.now() + 30 * 86_400_000,
    });
  });

  // Every run a spawn starts is answered by the fake provider, so nothing reaches a network.
  mockFetch(async () => answer("Noted"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("reads a parentless web session in its own object from a web session owner hosts", async () => {
  const sender = await webSessionInOwner();
  const target = await webSessionInObject();

  // The rule this rides on, from `owner`'s own conversation: a session started from the web app may
  // reach every session.
  expect(
    await runInDurableObject(owner(), (agent) => startedFromWeb(agent, sender.conversation)),
  ).toBe(true);

  const asked = vi.spyOn(Agent.prototype, "statusFrom");
  const read = await statusIn("owner", sender.conversation, target);

  if (!read.ok) throw new Error(`the status was refused: ${read.error}`);

  // The fields the tool shows for a session here: its state, its title, its evidence block and its
  // transcript tail. The target has run nothing, so it reads idle and done.
  expect(read.state).toBe("done");
  expect(read.text).toContain(`Task \`${target}\` — *done* (idle)`);
  expect(read.text).toContain("*Recent transcript:*");
  // No mode, model or creation instant: those are the target's own parent's record of it, and this
  // caller is not its parent.
  expect(read.text).not.toContain("createdAt=");
  expect(read.text).not.toContain(MODEL);

  // A caller `owner` hosts reads it here: the relay a session object makes is not on this path, so
  // no `statusFrom` call is made for it at all.
  expect(asked).not.toHaveBeenCalled();
}, 120_000);

it("reads another session's worker from a web-rooted caller, as main lets it reach any session", async () => {
  const sender = await webSessionInOwner();

  // A worker of a session that is not the sender: no edge between the two, and no registry entry.
  const other = await webSessionInOwner();
  const worker = await workerInObject(other.publicId);

  await idle(worker);

  const read = await statusIn("owner", sender.conversation, worker);

  if (!read.ok) throw new Error(`the status was refused: ${read.error}`);

  expect(read.text).toContain(`Task \`${worker}\` — *done* (idle)`);

  // A stop is main's narrower rule: a session may only stop the tasks it spawned, so this is
  // refused in main's words — for a worker of another session exactly as for a web session, and
  // for the caller itself.
  expect(await cancelIn("owner", sender.conversation, worker)).toBe(cannotCancel(worker));
  expect(await cancelIn("owner", sender.conversation, sender.publicId)).toBe(
    cannotCancel(sender.publicId),
  );
}, 120_000);

it("refuses a reader who is not web-rooted, and a read-only one, exactly as main does", async () => {
  const sender = await webSessionInOwner({ repository: "octo/app" });
  const target = await webSessionInObject();

  // A session whose root is a GitHub thread rather than the composer: not web-started, so the rule
  // that lets a web session reach every session does not apply to it.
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

  // The same sender, web-started but read-only (a reviewer): it must not read a session outside its
  // own family, exactly as the local rule already says.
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

  // The trap: inside a session object the adopted conversation is web-started by local reading, so
  // nothing here may rest on that answer. `owner`'s walk is what authorises — and `owner` really is
  // the object asked, with the sender's own id.
  expect(
    await runInDurableObject(object(sender), (agent) => startedFromWeb(agent, conversation)),
  ).toBe(true);

  const asked = vi.spyOn(Agent.prototype, "statusFrom");

  const read = await statusIn(sessionObjectNameOf(sender), conversation, target);

  if (!read.ok) throw new Error(`the status was refused: ${read.error}`);

  expect(read.text).toContain(`Task \`${target}\` — *done* (idle)`);
  expect(asked).toHaveBeenCalledWith(sender, target, 12, false);

  // A stop needed no rung: `cancel_task` may only stop a task the caller spawned, `reach` answers
  // for those, and a target it cannot place is one this session did not spawn — main's sentence,
  // from this object, with nothing asked of `owner`.
  expect(await cancelIn(sessionObjectNameOf(sender), conversation, target)).toBe(
    cannotCancel(target),
  );
  expect(asked).toHaveBeenCalledTimes(1);
}, 120_000);

it("refuses a session in its own object whose root is not the web app, or which is read-only", async () => {
  const target = await webSessionInObject();

  // A worker under a GitHub-rooted session: its own object, and `owner` records the thread as the
  // chain's root. Main reads it as not web-started, so it may only reach its own family.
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

  // A worker in ask mode: its own checkout is read-only, which is main's own leg for reaching
  // outside a family. The veto is applied where that workspace lives, before anything is asked.
  // (It needs a repository to have a checkout at all: an ask-mode worker without one has no
  // workspace here, exactly as a local one would have none, so it is not read-only in either home.)
  const writable = await webSessionInOwner({ repository: "octo/app" });
  const readonly = await workerInObject(writable.publicId, { mode: "ask" });
  const conversation = await adoptedConversation(readonly);
  const asked = vi.spyOn(Agent.prototype, "statusFrom");

  // The veto travels with the question (`readOnly`), and `owner` applies it after the family edges:
  // this stranger is refused, and the refusal names the target as main's does.
  expect(await statusIn(sessionObjectNameOf(readonly), conversation, target)).toEqual({
    ok: false,
    error: notReachable(target),
  });
  expect(asked).toHaveBeenCalledWith(readonly, target, 12, true);
}, 180_000);

it("lets a read-only worker read its own parent, and refuses it every stranger", async () => {
  // A parent in its own object, started on a repository, so a child of it has a checkout to be
  // read-only about — and the child's parent is a session in an object of its own, which is the
  // only way a parent read reaches this rung.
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

  // Its own workspace is read-only, which is what main vetoes the widest leg with…
  expect(
    await runInDurableObject(object(spawned.id), (agent) => agent["isReadOnly"](conversation)),
  ).toBe(true);

  // …and main checks the family edges before that veto, so its own parent is readable.
  const read = await statusIn(sessionObjectNameOf(spawned.id), conversation, parent);

  if (!read.ok) throw new Error(`the parent's status was refused: ${read.error}`);

  expect(read.text).toContain(`Task \`${parent}\` — *done* (idle)`);

  // A session it did not spawn and cannot reach is refused, with main's words.
  const stranger = await webSessionInObject();

  expect(await statusIn(sessionObjectNameOf(spawned.id), conversation, stranger)).toEqual({
    ok: false,
    error: notReachable(stranger),
  });
}, 180_000);

it("reads a session owner hosts from a session in its own object, as an owner-hosted caller does", async () => {
  const SECRET = "the-owner-only-refresh-token";

  // A secret only `owner` holds, before anything redacts: the credential's refresh token is in the
  // list `owner` masks its own titles and transcripts with, and no pattern in `redact` catches it.
  await seedSecret(SECRET);

  const target = await webSessionInOwner();

  // What the same read answers for a caller `owner` really hosts: the rule is the same, and this is
  // what "parity" is measured against.
  const hosted = await webSessionInOwner();

  // A prompt and an answer carrying the same secret exactly across the two cutoffs this answer
  // clips at: a transcript line stops at 280 characters (12 of them the `• user: ` prefix, so the
  // secret starts at 263 of the prompt) and the last answer keeps its last 600 (so the secret starts
  // 5 characters before that window). Masking AFTER the clip would serve the fragment of the stored
  // value that crossed either one, and `redact` matches whole values only.
  const reply = `${"y".repeat(263)}${SECRET}${"z".repeat(568)}`;

  mockFetch(async () => answer(reply));

  await startHostedTurn(target.publicId, `${"x".repeat(275)}${SECRET}`);

  await expect
    .poll(() => hostedState(hosted.conversation, target.publicId), { timeout: 60_000 })
    .toBe("done");

  // The same secret in the target's own title and in the facts its evidence block carries: a leak
  // through any of the three fields this answer is built from would show the same string.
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

  // The evidence block's own cutoffs, inside evidence extraction: a recorded shell command's head is
  // 60 characters, a failure's subject 200, its error head 200, and a commit summary 80. Each call
  // below carries the secret exactly across one of them, so masking the extracted fields would serve
  // the fragment the clip kept (`commands run: … the-o` was the reproducible one).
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
        // 55 characters of command before the secret: five of them fit in the 60-character head.
        invoked("call_command", "shell", { command: `echo ${"c".repeat(50)}${SECRET}` }),
        result("call_command", "shell", JSON.stringify({ exitCode: 0, stdout: "ok" }), false),
        // 196 characters of subject before the secret (four survive the 200-character clip), and 195
        // of error text (five survive its head).
        invoked("call_failed", "shell", { command: `cat ${"d".repeat(192)}${SECRET}` }),
        result("call_failed", "shell", `${"e".repeat(195)}${SECRET}${"f".repeat(500)}`, true),
        // 70 characters of commit message before the secret: ten survive the 80-character summary.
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

  // A caller in its own object, a web-started stranger to the target: main's widest leg allows it.
  const caller = await webSessionInObject();
  const conversation = await adoptedConversation(caller);

  const local = await statusIn("owner", hosted.conversation, target.publicId);

  if (!local.ok) throw new Error(`the local read was refused: ${local.error}`);

  const asked = vi.spyOn(Agent.prototype, "statusFrom");

  const read = await statusIn(sessionObjectNameOf(caller), conversation, target.publicId);

  if (!read.ok) throw new Error(`the status was refused: ${read.error}`);

  // The decision is `owner`'s, taken with the caller's own stored identity — never the id it asked
  // about — and the answer is the state the same read gives a caller hosted here.
  expect(asked).toHaveBeenCalledWith(caller, target.publicId, 12, false);
  expect(read.state).toBe(local.state);

  // The fields a session object's own status text renders: state, title, evidence, transcript tail.
  expect(read.text).toContain(`Task \`${target.publicId}\` — *done* (idle)`);
  expect(read.text).toContain(`*Remember [redacted]*`);
  expect(read.text).toContain("*Recent transcript:*");
  expect(read.text).toContain(`• user: ${"x".repeat(200)}`);
  // The evidence block, named by the target's PUBLIC id (never `owner`'s conversation number for
  // it), with the facts it carries masked too.
  expect(read.text).toContain(`evidence for \`${target.publicId}\``);
  expect(read.text).toContain("branch dolly/[redacted] of octo/[redacted]");
  expect(read.text).not.toContain(`evidence for \`${target.conversation}\``);

  // The secret `owner` stores never leaves this object: title, tail and evidence are masked with the
  // list it keeps, exactly as the target's own object masks its answer. The mask lands before each
  // clip — the answer's own and the extraction's — so not even the opening of the value, the part a
  // clip that ran first would keep (four, five, ten or eleven characters here, depending on the
  // limit), is in the answer.
  expect(read.text).not.toContain(SECRET);
  expect(read.text).not.toContain(SECRET.slice(0, 4));
  expect(read.text).toContain("[redacted]");

  // The calls are still reported, with the mask where the secret was.
  expect(read.text).toContain("commands run: echo ");
  expect(read.text).toContain("✗ shell: cat ");
  expect(read.text).toContain('git: commit "gg');

  // The lines only a caller `owner` hosts or a target's parent gets are absent (see the PR's Limits):
  // the mode, the model, the parent's id and the creation instant.
  expect(read.text).not.toContain(MODEL);
  expect(read.text).not.toContain("child of");
  expect(read.text).not.toContain("createdAt=");
}, 180_000);

it("lets a session in its own object read the session owner hosts that spawned it", async () => {
  // A parent `owner` hosts whose root is a GitHub thread: NOT web-rooted, so the widest leg is
  // closed to it and to its child. Only the family edge `owner` recorded can allow this read —
  // which is main's rule, decided before the read-only veto and instead of it.
  const parent = await webSessionInOwner({ repository: "octo/app" });

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      (await tx.doc(GitHubThreads)).threads["octo/app#41"] = {
        id: parent.conversation,
        events: {},
      };
    }, BACKGROUND_CONTEXT);
  });

  // Its child runs in its own object, and `owner` records the parent's ADDRESS as the child's
  // `child-parent:` — for a session `owner` hosts, that address is its conversation id.
  const child = await workerInObject(parent.publicId);
  const conversation = await adoptedConversation(child);

  expect(await stored("owner", `child-parent:${child}`)).toBe(String(parent.conversation));

  const read = await statusIn(sessionObjectNameOf(child), conversation, parent.publicId);

  if (!read.ok) throw new Error(`the parent's status was refused: ${read.error}`);

  expect(read.text).toContain(`Task \`${parent.publicId}\` — *done* (idle)`);

  // The same caller naming a stranger is refused, in main's words.
  const stranger = await webSessionInOwner();

  expect(await statusIn(sessionObjectNameOf(child), conversation, stranger.publicId)).toEqual({
    ok: false,
    error: notReachable(stranger.publicId),
  });
}, 180_000);

it("refuses a session owner hosts exactly where an owner-hosted caller is refused", async () => {
  const target = await webSessionInOwner();

  // A worker in its own object under a GitHub-rooted session: not web-rooted, so it may only reach
  // its own family, and this target is outside it.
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

  // Main's answer for the same pair with the caller hosted here, byte for byte — and the wait's
  // refusal is this one (`task_status`'s), decided by the same read.
  expect(await statusIn("owner", rooted.conversation, target.publicId)).toEqual({
    ok: false,
    error: notReachable(target.publicId),
  });
  expect(await statusIn(sessionObjectNameOf(stranger), conversation, target.publicId)).toEqual({
    ok: false,
    error: notReachable(target.publicId),
  });

  // A read-only worker of a web session: a stranger is refused (main's veto, after the family
  // edges), and its own parent — hosted in `owner` — is still readable, as main allows it.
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

  // An id nothing places is main's unknown-session sentence, from either role.
  const unknown = mintPublicId();

  expect(await statusIn(sessionObjectNameOf(stranger), conversation, unknown)).toEqual({
    ok: false,
    error: unknownSession(unknown),
  });

  // A bare conversation id is a number the CALLER's object minted, so `owner` never resolves it in
  // its own namespace — even for the number of a session it really hosts. Asked at the boundary, it
  // costs no read at all: the shape is decided in memory.
  const bare = String(target.conversation);
  const spies = await countStorage();

  expect(
    await runInDurableObject(owner(), (agent) => agent.statusFrom(stranger, bare, 12, false)),
  ).toEqual({ error: unknownSession(bare) });
  expect(counted(spies)).toEqual({ get: 0, put: 0, list: 0, delete: 0 });

  // A caller naming itself is refused before any read, as main's `reach` refuses it: its widest leg
  // requires the target and the caller to differ.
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

  // A session `owner` hosts, with `owner`'s own record naming the caller as its parent.
  const target = await webSessionInOwner();

  await recordSpawnedBy(caller, target.publicId);
  await startHostedTurn(target.publicId, "The target's turn");

  // And a child of it, spawned as a conversation here: main stops the whole subtree, so this one
  // has to be stopped too.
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

  // The child of the target, read here by the parent `owner` hosts for it.
  await expect
    .poll(async () => {
      const read = await statusIn("owner", target.conversation, child);

      return read.ok ? read.state : "refused";
    })
    .toBe("running");

  // Main's own answer for a child it stopped, and the stop reached both: `owner` aborts every
  // conversation under the target, as `cancel_task` does for a child it hosts.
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

  // Both runs were really aborted: a stop settles them, it does not let them finish.
  expect(aborted()).toBeGreaterThanOrEqual(2);
}, 180_000);

it("refuses to cancel a task owner hosts that this session did not spawn, as main does", async () => {
  blockTurns();

  const caller = await webSessionInObject();
  const conversation = await adoptedConversation(caller);

  // A stranger: `owner`'s records name no parent for it, so main lets nobody cancel it.
  const observer = await webSessionInOwner();
  const target = await webSessionInOwner();

  await startHostedTurn(target.publicId, "A turn nobody may stop");

  await expect
    .poll(() => hostedState(observer.conversation, target.publicId), { timeout: 30_000 })
    .toBe("running");

  expect(await cancelIn(sessionObjectNameOf(caller), conversation, target.publicId)).toBe(
    cannotCancel(target.publicId),
  );

  // It was not stopped: the refusal is decided before anything is aborted.
  expect(await hostedState(observer.conversation, target.publicId)).toBe("running");

  // Itself, and an id nothing places: the same sentence, main's only refusal for this tool.
  expect(await cancelIn(sessionObjectNameOf(caller), conversation, caller)).toBe(
    cannotCancel(caller),
  );

  const unknown = mintPublicId();

  expect(await cancelIn(sessionObjectNameOf(caller), conversation, unknown)).toBe(
    cannotCancel(unknown),
  );

  // A bare conversation id: a number this object minted, refused in memory — and at the boundary
  // `owner` never resolves it in its own namespace and reads nothing at all.
  const bare = String(target.conversation);
  const spies = await countStorage();

  expect(await cancelIn(sessionObjectNameOf(caller), conversation, bare)).toBe(cannotCancel(bare));
  expect(
    await runInDurableObject(owner(), (agent) => agent.cancelFrom(caller, bare)),
  ).toBeUndefined();
  expect(counted(spies)).toEqual({ get: 0, put: 0, list: 0, delete: 0 });

  // Itself at the boundary, before any read.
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

  // Main's sentence for a child of its own with nothing running — and nothing is stopped for it.
  expect(await cancelIn(sessionObjectNameOf(caller), conversation, target.publicId)).toBe(
    nothingToCancel(target.publicId),
  );
}, 120_000);

it("refuses a worker whose publication was never confirmed, and reads it once it is", async () => {
  const sender = await webSessionInObject();

  // The window `owner` cannot close: it recorded the worker's home, started its object, and the
  // parent died before the registry commit. `session-parent.test.ts` covers the same state.
  const parent = await webSessionInObject();

  const spawned = await runInDurableObject(object(parent), (agent) =>
    agent["spawnChild"](parent, { content: "Half a spawn", requestId: crypto.randomUUID() }),
  );

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  const worker = { id: spawned.id };

  await idle(worker.id);

  // Unpublish it the way that window leaves it: no confirmed publication in its own record, and no
  // registry entry in its parent's.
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

  // The window really is simulated: `owner` cannot confirm the publication any more, and the
  // worker's own object answers `published: false` for it.
  expect(await owner().recordsChild(worker.id)).toBe(false);
  expect(await object(worker.id).status()).toMatchObject({ published: false });

  // Not a session the directory holds yet: refused as unknown, by either caller.
  expect(
    await statusIn(sessionObjectNameOf(sender), await adoptedConversation(sender), worker.id),
  ).toEqual({ ok: false, error: unknownSession(worker.id) });

  const hosted = await webSessionInOwner();

  expect(await statusIn("owner", hosted.conversation, worker.id)).toEqual({
    ok: false,
    error: unknownSession(worker.id),
  });

  // Confirming the publication in the worker's own record makes it readable again — the mark is
  // the gate, not anything about this rung.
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

  // The session object spawns its own child through the same boundary the tool uses.
  const spawned = await runInDurableObject(object(sender), (agent) =>
    agent["spawnChild"](sender, { content: "Do it", requestId: crypto.randomUUID() }),
  );

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  await idle(spawned.id);

  // Its own child is the one target `cancel_task` may act on, and a second call on an idle child is
  // the same answer rather than a second stop or a failure.
  const first = await cancelIn(sessionObjectNameOf(sender), conversation, spawned.id);
  const second = await cancelIn(sessionObjectNameOf(sender), conversation, spawned.id);

  expect(first).toBe(nothingToCancel(spawned.id));
  expect(second).toBe(first);

  // Nothing else is its to stop: a parentless web session in an object of its own, or itself.
  const stranger = await webSessionInObject();

  expect(await cancelIn(sessionObjectNameOf(sender), conversation, stranger)).toBe(
    cannotCancel(stranger),
  );
  expect(await cancelIn(sessionObjectNameOf(sender), conversation, sender)).toBe(
    cannotCancel(sender),
  );
}, 180_000);

it("refuses a session in its own object its own id, whatever started it", async () => {
  // Main's `reach` never answers a caller its own id: the widest leg requires the target and the
  // caller to differ, so itself falls through to the refusal — for a web-started session, for one
  // whose root is a GitHub thread, and for a read-only worker alike.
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

  // Nothing is homed yet, so the in-memory gate answers both tools for nothing at all.
  const spies = await countStorage();

  expect(await statusIn("owner", sender.conversation, unknownId)).toEqual({
    ok: false,
    error: unknownSession(unknownId),
  });
  expect(counted(spies)).toEqual({ get: 2, put: 0, list: 0, delete: 0 });

  expect(await cancelIn("owner", sender.conversation, unknownId)).toBe(cannotCancel(unknownId));

  // A home that names another object: `owner`'s write always names `session-<id>`, so this is not a
  // session this object can read.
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

  // The two reads a miss always cost (the alias and the recorded parent), then the one batched read
  // of the home and the two parent edges: no read of the object, no RPC to it and no write.
  expect(mismatch.get.mock.calls.map(getKeys)).toEqual([
    [`session:${mismatched}`],
    [`child-parent:${mismatched}`],
    [homeKey(mismatched), `child-parent:${mismatched}`, `child-parent:${sender.conversation}`],
  ]);
  expect(counted(mismatch)).toEqual({ get: 3, put: 0, list: 0, delete: 0 });

  // A home and an origin but no adoption: the object exists and hosts no session it may report on,
  // which is still an unknown name to the caller rather than an idle worker.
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

  // The two miss reads, the batched read, then the home the forward resolves: and no write anywhere.
  // The two miss reads, the batched read, then the home the forward resolves — and no write
  // anywhere. (The unadopted object's own startup borrows `owner`'s model settings through the
  // seam as it wakes, which is the settings read filtered out here: not this rung's cost.)
  expect(
    creating.get.mock.calls.map(getKeys).filter((keys) => !keys.includes("settings:default-model")),
  ).toEqual([
    [`session:${begun}`],
    [`child-parent:${begun}`],
    [homeKey(begun), `child-parent:${begun}`, `child-parent:${sender.conversation}`],
    [homeKey(begun)],
  ]);
  expect(counted(creating).put).toBe(0);
  expect(counted(creating).delete).toBe(0);
}, 180_000);

it("adds no read and no call on any path when nothing is homed", async () => {
  const sender = await webSessionInOwner();
  const target = mintObjectSessionId();

  // The premise: no session object was ever created here, so `homes:any` was never written. This is
  // the deployed state — the setting is off — and every path that reaches the new rung has to cost
  // exactly what it cost before.
  expect(await stored("owner", "homes:any")).toBeUndefined();

  const asked = vi.spyOn(Agent.prototype, "statusFrom");
  const spies = await countStorage();

  // The documents the harness reads are watched too: the read-only veto is a workspace document
  // read, which the key-value spies above cannot see, so this is what fails if it comes back on
  // this path.
  const documents = await runInDurableObject(owner(), (agent) =>
    vi.spyOn(agent["harness"], "snapshot"),
  );

  expect(await statusIn("owner", sender.conversation, target)).toEqual({
    ok: false,
    error: unknownSession(target),
  });
  expect(await cancelIn("owner", sender.conversation, target)).toBe(cannotCancel(target));

  // A miss cost the alias and the recorded parent before this change, and costs the same now: the
  // in-memory gate answers before the home is ever read, no workspace document is read for the
  // read-only veto, and no RPC is made either.
  expect(spies.get.mock.calls.map(getKeys)).toEqual([
    [`session:${target}`],
    [`child-parent:${target}`],
    [`session:${target}`],
    [`child-parent:${target}`],
  ]);
  expect(counted(spies)).toEqual({ get: 4, put: 0, list: 0, delete: 0 });
  // The spy really saw these calls' documents (`reach` reads the session index), so the assertion
  // below is about the veto and not about a spy that recorded nothing.
  expect(documents.mock.calls.map((call) => call[0])).toContain(SessionIndex);
  expect(documents.mock.calls.map((call) => call[0])).not.toContain(ConversationWorkspace);
  expect(asked).not.toHaveBeenCalled();

  // A session object's questions about a session `owner` hosts cost `owner` nothing at all while
  // nothing is homed, and no commit either: each rung is answered from memory (`homes:any`), in
  // main's words, before any read. (A bare conversation id is refused by the caller itself, so it
  // never reaches here at all.)
  const caller = mintObjectSessionId();
  const hostedId = mintPublicId();
  const deadline = { deadlineAt: Date.now() + 60_000, token: crypto.randomUUID() };

  const direct = await countStorage();

  const commits = await runInDurableObject(owner(), (agent) =>
    vi.spyOn(agent["harness"], "commit"),
  );

  // `vi.spyOn` on a method already spied here returns that same spy: measure the documents this
  // block reads by the change in its count, not by a fresh spy.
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
  // No SQL (`commit` is where the live-task scans and the subtree walk run) and no document read.
  expect(commits).not.toHaveBeenCalled();
  expect(documents.mock.calls.length).toBe(documentsBefore);

  // The one `statusFrom` the spy saw is the direct call above: no tool path reached `owner` at all.
  expect(asked.mock.calls).toEqual([[caller, hostedId, 12, false]]);

  // The same inside a session object, for an id that cannot name one of its own: no RPC to `owner`
  // either, because the shape gate answers in memory first. (A fresh spy is the same spy: the count
  // is measured, so the direct call above is not counted as a tool path's.)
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

  // The credential a session object borrows from `owner` for its own redaction list.
  await seedSecret(SECRET);

  const target = await webSessionInObject();
  const conversation = await adoptedConversation(target);

  // One failed turn whose prompt, command, error result, partial answer and run error each carry the
  // secret across a different cutoff: the transcript line (280 including its `• user: ` prefix), the
  // extraction's command head (60) and subject (200) and error head (200), the last answer's tail
  // (600) and the evidence block's run error (300).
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

  // The answer this object gives for its own session. It leaves the object — to `owner`, a caller's
  // tool result, a wake, a failed-run notice — so every clip in it masks first.
  const read = await runInDurableObject(object(target), (agent) => agent.status(12));

  expect(read).toMatchObject({ state: "error", stopped: "error" });

  if (!("errorMessage" in read)) throw new Error("no error message in the answer");

  expect(read.errorMessage).toContain("[redacted]");

  // Without the mask, five characters of the secret would survive the extraction's command head
  // (60), five its error head (200), eighteen the last answer's tail (600) and five the run error's
  // clip (300) in the evidence block; four the transcript line (280, its `• user: ` prefix
  // included).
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

  // An older record: no stored title, and a task line carrying the secret across the 80-character
  // cut `titleOf` makes when it derives one. Truncating first would serve four characters of it.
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
  // Masked first, then cut: the marker starts at 76 and the 80-character limit takes four of its
  // characters, where truncating first would have kept four of the secret's.
  expect(title).toContain("[red");
}, 90_000);

it("reports a hosted failed turn as failed, masking both the answer and its error", async () => {
  const SECRET = "the-owner-only-refresh-token";

  await seedSecret(SECRET);

  const target = await webSessionInOwner();

  // The same failed turn, hosted: the only path whose answer renders the last reply (`*Error:*`) and
  // reports `stopped: "error"` with the run's message, so one fixture covers both.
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

  // The rendered answer a session in an object of its own gets: the state line and the error line,
  // which is the last answer after its 600-character tail.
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

  // The same caller's wait: the wake says the run failed and carries the masked message, in the
  // words a local failed child's wake uses.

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

  // Two secrets in the list, so two commands can differ while masking to the same text.
  await seedSecret(first);
  await seedSecret(second, "anthropic");

  const target = await webSessionInObject();
  const conversation = await adoptedConversation(target);

  // `grep -q <secret> config.env` twice, each with its own secret: the second exits 0 and the first
  // exited 1, but they are not the same command and nothing retried the failure. Once masked, the
  // two subjects are identical, so a key built from the masked text would call it a retry.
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

  // The failure is still listed, with its subject masked before it was clipped.
  expect(read.evidence).toContain("✗ shell: grep -q [redacted] config.env");
  expect(read.evidence).not.toContain("a later attempt got past this");
  expect(read.evidence).not.toContain(first);
  expect(read.evidence).not.toContain(second);
}, 90_000);

it("reads the title list once for a list_children page, and only when a record needs it", async () => {
  const SECRET = "the-owner-only-refresh-token";

  await seedSecret(SECRET);

  // A session in an object of its own: its title list is one `owner` RPC (`ownerSecrets`), so that
  // is what a page of untitled records must spend at most once.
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

  // Three records written before titles were stored: one read for the page, not one per record.
  await write([record(1), record(2), record(3)]);

  const untitled = await listed();

  expect(read.mock.calls.length).toBe(1);
  expect(untitled.children.map((child) => child.title)).toEqual([
    `${"t".repeat(76)}[red`,
    `${"t".repeat(76)}[red`,
    `${"t".repeat(76)}[red`,
  ]);

  // A page of modern records needs no read at all.
  await write([record(4, "first"), record(5, "second")]);

  expect((await listed()).children.map((child) => child.title)).toEqual(["first", "second"]);
  expect(read.mock.calls.length).toBe(1);

  // A read that fails does not fail the list: those records name nothing of their task.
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

  // A session in an object of its own names a task in an object of its own: `reach` either places
  // it as this session's child or the refusal is main's, taken here without asking `owner`.
  expect(await cancelIn(sessionObjectNameOf(caller), conversation, other)).toBe(
    cannotCancel(other),
  );

  // The caller itself, which no parent record can ever name.
  expect(await cancelIn(sessionObjectNameOf(caller), conversation, caller)).toBe(
    cannotCancel(caller),
  );

  // An id that cannot name a session at all costs no call either: the shape gate answers first.
  expect(await cancelIn(sessionObjectNameOf(caller), conversation, "not-a-session")).toBe(
    cannotCancel("not-a-session"),
  );

  // Not one RPC: the only id this rung exists for is a session `owner` hosts (`isHostedId`), which
  // a deployment that hosts nothing answers without reading anything (see the test above).
  expect(asked).not.toHaveBeenCalled();
}, 180_000);

it("refuses cleanly against an owner and objects one deploy behind", async () => {
  const target = await webSessionInObject();
  const sender = await webSessionInObject();
  const conversation = await adoptedConversation(sender);

  // An `owner` one deploy behind has no `statusFrom`: Durable Object RPC rejects the call. The tool
  // answers main's refusal instead of failing, and nothing is written anywhere. (`cancel_task` is
  // unchanged by this PR and asks `owner` nothing here, so it is main's sentence in every version.)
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

  // An `owner` ahead of this build: an answer shaped in a way this one does not know is a refusal,
  // never a thrown tool call or half a status.
  // SAFETY: the point of this mock is an answer this build's type does not describe.
  vi.spyOn(Agent.prototype, "statusFrom").mockImplementationOnce(
    async () => ({ future: "shape" }) as never,
  );

  expect(await statusIn(sessionObjectNameOf(sender), conversation, target)).toEqual({
    ok: false,
    error: unknownSession(target),
  });

  // An older target object's status answer: no title, no evidence, no last answer — every field
  // this build treats as optional — still renders its state and its tail.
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

  // A newer object's answer, with a field this build does not know, reads the same way.
  // SAFETY: an object one deploy ahead answers a field this build's type does not list.
  vi.spyOn(Agent.prototype, "status").mockImplementationOnce(
    async () => ({ state: "running", tail: [], future: true }) as never,
  );

  const newer = await statusIn("owner", older.conversation, target);

  if (!newer.ok) throw new Error(`the status was refused: ${newer.error}`);

  expect(newer.state).toBe("running");
  expect(newer.text).toContain("_(no transcript yet)_");

  // A target `owner` hosts, one build behind: `statusFrom` there places only an own-object id, so it
  // answers main's refusal — which the tool shows, unchanged.
  const hostedTarget = await webSessionInOwner();

  vi.spyOn(Agent.prototype, "statusFrom").mockResolvedValueOnce({
    error: unknownSession(hostedTarget.publicId),
  });

  expect(await statusIn(sessionObjectNameOf(sender), conversation, hostedTarget.publicId)).toEqual({
    ok: false,
    error: unknownSession(hostedTarget.publicId),
  });

  // And an `owner` from before this programme: no `statusFrom` at all, so the RPC rejects.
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

  // A stop one build behind: no `cancelFrom`, so the RPC rejects and the answer is main's refusal
  // for a task this session did not spawn. Nothing is stopped for it.
  vi.spyOn(Agent.prototype, "cancelFrom").mockRejectedValueOnce(
    new Error('The RPC receiver does not implement the method "cancelFrom".'),
  );

  expect(await cancelIn(sessionObjectNameOf(sender), conversation, hostedTarget.publicId)).toBe(
    cannotCancel(hostedTarget.publicId),
  );
}, 180_000);
