import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, type ConversationId } from "@earendil-works/pi-durable";
import { mockFetch } from "./titles";
import { sessionObjectNameOf } from "./session-id";
import { mintObjectSessionId } from "../src/session-id";
import { Agent } from "../src/agent";
import { sessionDirKey, type SessionDirRecord } from "../src/session-directory";
import { sessionOriginKey, sessionOriginRecord } from "../src/session-origin";
import { homeKey } from "../src/session-home";
import { remoteParentKey } from "../src/session-facts";
import type { PublicSessionId } from "../src/session-id";
import { sessionMetadataKey } from "../src/model-defaults";
import { ConversationWorkspace, READ_ONLY_TOOLS } from "../src/workspace";
import {
  GITHUB_CLAIM_PREFIX,
  GitHubDeliveries,
  GitHubThreads,
  githubWaitingKey,
  githubClaimKey,
  githubThreadKey,
} from "../src/github-inbox";
import { deliveryKey, type GitHubDelivery } from "../src/github-webhook";

/**
 * A GitHub delivery's session, in an object of its own: the creation the admission path takes for
 * the first delivery of a thread (`Agent.createGitHubSession` → the one creator), behind the
 * setting's `github` switch.
 *
 * What these tests prove, through the production paths and real Durable Objects: one marker
 * transaction (the marker, the home, the origin record and the gate's flag), the session object's
 * own setup — the pinned review workspace, `READ_ONLY_TOOLS` for a review and every tool for a
 * comment thread — with no prompt at all; the publication and the marker's deletion; a repeat of
 * the same delivery answers the same session and writes nothing; the switch is enforced by the
 * creator and a refusal writes nothing; and a creation that dies after its marker, after its
 * adoption or after its begin is finished by `owner`'s own alarm repair, across a restart.
 *
 * Real Durable Objects and real storage throughout. No test prompts a session (the delivery task is
 * a later stage of this branch), so no model is called: the fake provider is installed and unused,
 * and no test runs a shell command or a git operation.
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** An OpenAI catalogue model, so a session started here is one this build knows. */
const MODEL = "gpt-6-luna";

/** A reviewed head's delivery: one per head, its own thread and its own session. */
function review(sha = "a".repeat(40)): GitHubDelivery {
  return {
    kind: "review",
    installationId: 1,
    repository: "octo/app",
    number: 7,
    sha,
    sender: "octo-owner",
  };
}

/** A `/dolly` comment's delivery: one thread per pull request, shared by its comments. */
function comment(commentId = 11): GitHubDelivery {
  return {
    installationId: 1,
    repository: "octo/app",
    number: 7,
    commentId,
    sender: "octo-owner",
    content: "/dolly make the tests pass",
  };
}

const owner = () => env.AGENT.getByName("owner");

/** One value in one object's key-value storage. */
function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

/** One key removed from one object's key-value storage. */
function removed(name: string, key: string) {
  return runInDurableObject(
    env.AGENT.getByName(name),
    async (_, state) => !(await state.storage.list({ prefix: key, limit: 1 })).has(key),
  );
}

/** Every key one object's own key-value storage holds. */
function keysOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);
}

/** One session's directory record as stored, or undefined when nothing wrote one. */
function recordOf(publicId: PublicSessionId) {
  return stored<SessionDirRecord>("owner", sessionDirKey(publicId));
}

/** The conversations one object's own Pi storage holds. */
function conversationsOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const page = await agent["harness"].commit(
      (tx) => tx.scanConversations({}, 10),
      BACKGROUND_CONTEXT,
    );

    return page.items.map((record) => String(record.id));
  });
}

/** The workspace document one object wrote for its own conversation. */
function workspaceOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const conversation = agent["adopted"]?.conversation;

    if (conversation === undefined) throw new Error("the session object adopted no conversation");

    return agent["harness"].snapshot(ConversationWorkspace, conversation, BACKGROUND_CONTEXT);
  });
}

/** The tools document one object wrote for its own conversation. */
function toolsOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const conversation = agent["adopted"]?.conversation;

    if (conversation === undefined) throw new Error("the session object adopted no conversation");

    return agent["harness"].snapshot(AgentDoc, conversation, BACKGROUND_CONTEXT);
  });
}

/** The inputs a session's own conversation holds: nothing, because a delivery carries the prompt. */
function inputsOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const conversation = agent["adopted"]?.conversation;

    if (conversation === undefined) throw new Error("the session object adopted no conversation");

    const page = await agent["harness"].commit(
      (tx) => tx.scanEntries({ conversationId: conversation, order: "descending" }, 20),
      BACKGROUND_CONTEXT,
    );

    return page.items.filter((entry) => entry.kind === "pi.input");
  });
}

/** What the creator answered, or a failure that names what it said instead. */
function created(answered: { publicId: PublicSessionId } | { error: string }): PublicSessionId {
  if ("error" in answered) throw new Error(`owner refused the GitHub creation: ${answered.error}`);

  return answered.publicId;
}

/** The one entry the admission path takes, with an agent this build knows. */
function create(delivery: GitHubDelivery) {
  return runInDurableObject(owner(), (agent) =>
    agent["createGitHubSession"](delivery, {
      model: { provider: "openai" as const, modelId: MODEL },
      thinkingLevel: "medium" as const,
    }),
  );
}

/** The switch this change is gated by, on and alone: every other switch stays off. */
async function switchGitHubOn() {
  await owner().setSessionObjects(false, undefined, { github: true });
}

/** The marker key one delivery's creation writes. */
function markerKey(delivery: GitHubDelivery) {
  return githubClaimKey(githubThreadKey(delivery), deliveryKey(delivery));
}

/** The credential the fake provider's model needs, in `owner` (its only holder). */
async function connectOpenAI() {
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      // Outlives the test, so no OAuth refresh (which would need a write) is attempted.
      expires: Date.now() + 30 * 86_400_000,
    });
  });
}

/** One repair pass, as the alarm's own block runs it. */
function repair() {
  return runInDurableObject(owner(), (agent) => agent["repairWebCreations"]());
}

beforeEach(async () => {
  await reset();
  await connectOpenAI();

  // No test here prompts a session, so nothing calls the provider; the fake is in place so an object
  // that decides to (a cheap one-shot) answers the same way in every run.
  mockFetch(async () => new Response("{}", { headers: { "Content-Type": "application/json" } }));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("writes one marker, sets the session up, publishes it and removes its marker", async () => {
  await switchGitHubOn();

  const delivery = review();
  const adopt = vi.spyOn(Agent.prototype, "adopt");
  const begin = vi.spyOn(Agent.prototype, "begin");

  const publicId = created(await create(delivery));
  const home = sessionObjectNameOf(publicId);

  expect(adopt).toHaveBeenCalledTimes(1);
  expect(begin).toHaveBeenCalledTimes(1);

  // What the marker transaction wrote, and nothing else: the home, the origin record of the kind
  // `owner` created, and the gate's flag — and no parent edge at all.
  expect(await stored("owner", homeKey(publicId))).toBe(home);
  expect(await stored("owner", sessionOriginKey(publicId))).toEqual({
    kind: "github",
    review: true,
    at: expect.any(Number),
  });
  expect(await stored("owner", remoteParentKey(publicId))).toBeUndefined();
  expect(await stored("owner", "homes:any")).toBe(true);

  // Published, so the marker went with it: nothing is open for a repair to find.
  expect(await removed("owner", markerKey(delivery))).toBe(true);
  expect((await keysOf("owner")).filter((key) => key.startsWith(GITHUB_CLAIM_PREFIX))).toEqual([]);

  // The session's own object hosts exactly one conversation, adopted as a GitHub session and begun.
  expect(await conversationsOf(home)).toHaveLength(1);
  expect(await stored(home, "session-home:adopted")).toMatchObject({
    publicId,
    kind: "github",
    begun: true,
  });

  // Its workspace is the pull request's head, read-only, on the session's own branch — main's
  // configuration for a review, with the branch named after the id it was minted.
  expect(await workspaceOf(home)).toMatchObject({
    config: {
      repository: "octo/app",
      ref: "refs/pull/7/head",
      readOnly: true,
      branch: expect.stringContaining(publicId),
    },
  });

  // A review's allowlist, exactly as main configures one, and ask_owner kept (nothing removes it).
  expect((await toolsOf(home))?.tools).toEqual([...READ_ONLY_TOOLS]);
  expect((await toolsOf(home))?.modelTools).toBeUndefined();

  // No prompt: the delivery task carries it, and a begin writes no input at all.
  expect(await inputsOf(home)).toEqual([]);

  // Its title is main's: none, until its first answer titles it.
  expect(
    await stored<{ title?: string }>(home, sessionMetadataKey(await conversationOf(home))),
  ).not.toHaveProperty("title");
}, 60_000);

it("starts a comment thread's session writable, with every tool and the thread's own checkout", async () => {
  await switchGitHubOn();

  const publicId = created(await create(comment()));
  const home = sessionObjectNameOf(publicId);

  expect(await stored("owner", sessionOriginKey(publicId))).toMatchObject({
    kind: "github",
    review: false,
  });

  // The same checkout, writable: a comment thread may push to the pull request, as it may today.
  expect(await workspaceOf(home)).toMatchObject({
    config: {
      repository: "octo/app",
      ref: "refs/pull/7/head",
      branch: expect.stringContaining(publicId),
    },
  });
  expect((await workspaceOf(home))?.config?.readOnly).toBeUndefined();

  // And no allowlist: main offers a comment thread every tool (the default document, not
  // `READ_ONLY_TOOLS`).
  const tools = (await toolsOf(home))?.tools ?? [];

  expect(tools).not.toEqual([...READ_ONLY_TOOLS]);
  expect(tools).toContain("write_file");
  expect(tools).toContain("spawn_task");
}, 60_000);

it("adopts one session for a duplicate delivery and writes nothing the second time", async () => {
  await switchGitHubOn();

  const delivery = review();
  const publicId = created(await create(delivery));

  const put = await runInDurableObject(owner(), (_, state) => {
    const spy = vi.spyOn(Object.getPrototypeOf(state.storage), "put");

    spy.mockClear();

    return spy;
  });

  // The same delivery again: the thread's session, published, and no second one.
  const again = await create(delivery);

  expect(again).toEqual({ publicId, finished: false });
  expect(put).not.toHaveBeenCalled();
  expect(await conversationsOf(sessionObjectNameOf(publicId))).toHaveLength(1);

  // A later delivery of one comment thread reaches the session that thread already has: a comment
  // thread is one thread per pull request, so a second comment is the same session and a second
  // review head is not.
  const thread = created(await create(comment(11)));

  expect(await create(comment(12))).toEqual({ publicId: thread, finished: false });
  expect(thread).not.toBe(publicId);

  // A different head of the same pull request is a different thread — and its own session, as each
  // reviewed head gets one today.
  const next = created(await create(review("b".repeat(40))));

  expect(next).not.toBe(publicId);
}, 60_000);

it("knows where it came from: a GitHub session in its own object is not web-rooted", async () => {
  await switchGitHubOn();

  const commentId = created(await create(comment(11)));
  const reviewId = created(await create(review()));

  const origin = (publicId: PublicSessionId) =>
    runInDurableObject(env.AGENT.getByName(sessionObjectNameOf(publicId)), async (agent) => {
      const adopted = agent["adopted"];

      if (adopted === undefined) throw new Error("the session object adopted nothing");

      // SAFETY: a session object that finished its creation has adopted its conversation.
      const conversation = adopted.conversation as ConversationId;

      return {
        origin: await agent["sessionOrigin"](conversation),
        web: await agent["startedFromWeb"](conversation),
      };
    });

  // A comment thread: a GitHub session, and not web-rooted — so the scheduling gate and the CI
  // waiter inside the object answer exactly as they do for the same thread hosted in `owner`.
  expect(await origin(commentId)).toEqual({
    origin: { kind: "github", review: false },
    web: false,
  });

  // A review: the same, read-only, and allowed the reads a review has.
  expect(await origin(reviewId)).toEqual({ origin: { kind: "github", review: true }, web: false });
}, 60_000);

it("refuses the creation with the switch off and writes nothing at all", async () => {
  const before = await keysOf("owner");

  expect(await create(review())).toEqual({
    error: "A GitHub session cannot be started in its own object: that switch is off.",
  });

  expect(await keysOf("owner")).toEqual(before);
  expect(
    (await keysOf("owner")).filter(
      (key) => key.startsWith("home:") || key.startsWith(GITHUB_CLAIM_PREFIX),
    ),
  ).toEqual([]);
});

it("finishes a creation that died after its marker, from owner's alarm, across a restart", async () => {
  await switchGitHubOn();

  const delivery = review();

  // The create dies where a crash between the marker and the session's object leaves it: the adoption
  // fails, so nothing is adopted, nothing is begun and nothing is published.
  const died = vi
    .spyOn(Agent.prototype, "adopt")
    .mockImplementationOnce(() =>
      Promise.resolve({ error: "the session object could not be reached" }),
    );

  expect(await create(delivery)).toEqual({ error: "the session object could not be reached" });

  died.mockRestore();

  const key = (await keysOf("owner")).find((key) => key.startsWith("home:"));

  if (key === undefined) throw new Error("the marker transaction wrote no home");

  // SAFETY: `home:` is only ever written for a public id (`homeKey`), so the suffix of a recorded
  // home key is one: a 16-character id, which `sessionObjectNameOf` takes.
  const publicId = key.slice("home:".length) as PublicSessionId;
  const home = sessionObjectNameOf(publicId);

  // Claimed, open and nothing else: no conversation, no row, no directory record.
  expect(await stored("owner", markerKey(delivery))).toMatchObject({ publicId, review: true });
  expect(await conversationsOf(home)).toEqual([]);
  expect(await recordOf(publicId)).toBeUndefined();
  expect((await owner().sessions()).find((row) => row.id === publicId)).toBeUndefined();

  // The wake it needs was written before the marker, so nothing in memory has to survive the
  // restart: a fresh instance finds the open marker at its start and finishes the creation.
  expect(await runInDurableObject(owner(), (_, state) => state.storage.getAlarm())).toEqual(
    expect.any(Number),
  );

  await abortAllDurableObjects();

  // The fresh instance finds the open marker at its start and makes the repair due now; the alarm
  // that wake runs is this one. Forced due here so the assertion does not race that start probe.
  await runInDurableObject(owner(), async (agent) => {
    agent["webRepairAt"] = Date.now() - 1;

    await agent.alarm();
  });

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 20_000 })
    .toBe(true);

  expect(await conversationsOf(home)).toHaveLength(1);
  expect(await recordOf(publicId)).toMatchObject({ home, kind: "github" });
  expect(await removed("owner", markerKey(delivery))).toBe(true);

  // Idempotent: a pass with nothing open repairs nothing and starts no second session.
  expect(await repair()).toEqual({ unfinished: 0, more: false });
  expect(await conversationsOf(home)).toHaveLength(1);
}, 60_000);

it("keeps the fallback in the marker, so the repair restores it after the creation died", async () => {
  await switchGitHubOn();

  const delivery = comment(11);

  const startedOn = {
    from: "gpt-6-sol",
    to: "claude-opus-5-5",
    reason: "unavailable" as const,
    at: Date.now(),
    returnAt: Date.now() + 900_000,
    returnThinkingLevel: "low" as const,
    speed: "standard" as const,
  };

  // The create dies where a crash between the marker and the session's object leaves it.
  const died = vi
    .spyOn(Agent.prototype, "adopt")
    .mockImplementationOnce(() =>
      Promise.resolve({ error: "the session object could not be reached" }),
    );

  expect(
    await runInDurableObject(owner(), (agent) =>
      agent["createGitHubSession"](delivery, {
        model: { provider: "anthropic" as const, modelId: "claude-opus-5-5" },
        thinkingLevel: "low" as const,
        startedOn,
      }),
    ),
  ).toEqual({ error: "the session object could not be reached" });

  died.mockRestore();

  // The marker the repair actually reads carries it - not just the in-memory plan.
  const marker = await stored<{ publicId: PublicSessionId; startedOn?: unknown }>(
    "owner",
    markerKey(delivery),
  );

  expect(marker?.startedOn).toMatchObject({ from: "gpt-6-sol", to: "claude-opus-5-5" });

  await repair();

  const home = sessionObjectNameOf(marker!.publicId);

  const metadata = await runInDurableObject(env.AGENT.getByName(home), async (_, state) =>
    state.storage.get<{ fallback?: { from?: string; to?: string; returnThinkingLevel?: string } }>(
      sessionMetadataKey(await conversationOf(home)),
    ),
  );

  // The repair finished the creation from the marker, and the object recorded the start.
  expect(metadata?.fallback).toMatchObject({
    from: "gpt-6-sol",
    to: "claude-opus-5-5",
    returnThinkingLevel: "low",
  });
}, 60_000);

it("finishes a creation that died after its adoption, and one that died after its begin", async () => {
  await switchGitHubOn();

  const delivery = review();

  // A crash that leaves the object adopted but not begun: the adoption succeeds and the setup fails.
  const died = vi
    .spyOn(Agent.prototype, "begin")
    .mockImplementationOnce(() => Promise.resolve({ error: "the setup could not be written" }));

  expect(await create(delivery)).toEqual({ error: "the setup could not be written" });

  died.mockRestore();

  const key = (await keysOf("owner")).find((key) => key.startsWith("home:"));

  if (key === undefined) throw new Error("the marker transaction wrote no home");

  // SAFETY: as above: a recorded `home:` key names a public id.
  const publicId = key.slice("home:".length) as PublicSessionId;
  const home = sessionObjectNameOf(publicId);

  expect(await conversationsOf(home)).toHaveLength(1);
  expect(await stored(home, "session-home:adopted")).not.toHaveProperty("begun");
  expect((await workspaceOf(home))?.config).toBeUndefined();

  // The repair finishes it: begun (the checkout and the allowlist) and published.
  expect(await repair()).toEqual({ unfinished: 0, more: false });

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 20_000 })
    .toBe(true);

  expect(await conversationsOf(home)).toHaveLength(1);
  expect(await stored(home, "session-home:adopted")).toMatchObject({ begun: true });
  expect((await workspaceOf(home))?.config).toMatchObject({ readOnly: true });
  expect(await removed("owner", markerKey(delivery))).toBe(true);
}, 60_000);

it("answers the session a thread already has, without a marker, from the thread's own record", async () => {
  await switchGitHubOn();

  const delivery = comment(11);
  const publicId = created(await create(delivery));

  // The record the creation leaves behind, which is what remains once the marker is gone: a repeat of
  // the creation reads it and mints nothing. The creator wrote `publicId`; the delivery stage adds the
  // event it queued, in the same record.
  const hosted = await conversationOf(sessionObjectNameOf(publicId));

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);

      state.threads[githubThreadKey(delivery)] = { id: hosted, publicId, events: {} };
    }, BACKGROUND_CONTEXT),
  );

  expect(await create(delivery)).toEqual({ publicId, finished: false });

  // A later delivery of the same thread is answered the same way: the thread has its session.
  expect(await create(comment(12))).toEqual({ publicId, finished: false });
  expect(await conversationsOf(sessionObjectNameOf(publicId))).toHaveLength(1);
}, 60_000);

it("gives one thread one session when two deliveries create it at once", async () => {
  await switchGitHubOn();

  // Two comments on one pull request, arriving together: one thread, two first deliveries. Neither
  // sees the other's marker before it mints, so the marker transaction is where they agree — the
  // first puts its marker, the second lists the thread's prefix inside its own transaction and
  // adopts it — and the thread's record is the claim that settles the window before either marker
  // existed.
  const [first, second] = await Promise.all([create(comment(11)), create(comment(12))]);

  const a = created(first);
  const b = created(second);

  expect(a).toBe(b);

  // One finished, the other adopted: exactly one session was begun, with one conversation, and only
  // the winner's creation wrote a marker (which it then removed).
  expect(
    [first, second].filter((answered) => "finished" in answered && answered.finished),
  ).toHaveLength(1);
  expect(await conversationsOf(sessionObjectNameOf(a))).toHaveLength(1);
  expect(await stored("owner", markerKey(comment(11)))).toBeUndefined();
  expect(await stored("owner", markerKey(comment(12)))).toBeUndefined();

  // Nothing minted for a session that was not published: every home record in `owner` names `a`.
  expect((await keysOf("owner")).filter((name) => name.startsWith("home:")).sort()).toEqual([
    `home:${a}`,
  ]);
}, 60_000);

it("begins a session another delivery's marker minted, under that marker's own key", async () => {
  await switchGitHubOn();

  const first = comment(11);
  const second = comment(12);
  const publicId = mintObjectSessionId();

  // The window the two-comment race opens: 11's marker and home are on disk, and 12 arrives before
  // the thread's record exists. 12 adopts 11's claim — and must begin the session under 11's own
  // spawn key, the marker that minted it, not its own: the object refuses a second one, which would
  // answer a comment that should be delivered with a failure instead.
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put({
      [markerKey(first)]: {
        publicId,
        delivery: first,
        model: MODEL,
        review: false,
        at: Date.now(),
      },
      [homeKey(publicId)]: sessionObjectNameOf(publicId),
      [sessionOriginKey(publicId)]: sessionOriginRecord({
        kind: "github",
        review: false,
        at: Date.now(),
      }),
      "homes:any": true,
    });
  });

  // 11's own creation has already adopted the object, under 11's spawn key.
  expect(
    await env.AGENT.getByName(sessionObjectNameOf(publicId)).adopt({
      publicId,
      spawnKey: markerKey(first),
      model: MODEL,
      kind: "github",
    }),
  ).toMatchObject({ publicId });

  expect(await create(second)).toMatchObject({ publicId, finished: true });

  // The object hosts exactly one session, and both deliveries name it.
  expect(await conversationsOf(sessionObjectNameOf(publicId))).toHaveLength(1);

  const thread = await runInDurableObject(owner(), (agent) =>
    agent["harness"]
      .snapshot(GitHubThreads, BACKGROUND_CONTEXT)
      .then((state) => state?.threads[githubThreadKey(second)]),
  );

  expect(thread?.publicId).toBe(publicId);
}, 60_000);

it("drops the keys a creation minted when the thread already names another session", async () => {
  await switchGitHubOn();

  const delivery = comment(11);
  const winner = mintObjectSessionId();
  const loser = mintObjectSessionId();

  // The window the marker transaction cannot see: a creation that minted, and before it wrote the
  // thread's record another delivery of the same thread published its own session. The record is
  // the claim, so the late creation adopts it and drops what it minted — nothing is begun, so no
  // session exists behind those keys.
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put({
      [markerKey(delivery)]: {
        publicId: loser,
        delivery,
        model: MODEL,
        review: false,
        at: Date.now(),
      },
      [homeKey(loser)]: sessionObjectNameOf(loser),
      [sessionOriginKey(loser)]: sessionOriginRecord({
        kind: "github",
        review: false,
        at: Date.now(),
      }),
      "homes:any": true,
    });
  });

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);

      state.threads[githubThreadKey(delivery)] = { publicId: winner, events: {} };
    }, BACKGROUND_CONTEXT),
  );

  // The alarm's repair finds the marker and finishes that creation: it adopts the thread's session.
  expect(await repair()).toEqual({ unfinished: 0, more: false });

  expect(await stored("owner", markerKey(delivery))).toBeUndefined();
  expect(await removed("owner", homeKey(loser))).toBe(true);
  expect(await removed("owner", sessionOriginKey(loser))).toBe(true);

  // Nothing was begun for the session that lost the thread, and the routing flag is still the one
  // every other session's home needs: dropping a claim never touches it.
  expect(await conversationsOf(sessionObjectNameOf(loser))).toHaveLength(0);
  expect(
    await runInDurableObject(
      env.AGENT.getByName(sessionObjectNameOf(loser)),
      (agent) => agent["adopted"],
    ),
  ).toBeUndefined();
  expect(await stored("owner", "homes:any")).toBe(true);

  // And the thread still names the session that claimed it.
  expect(await create(delivery)).toEqual({ publicId: winner, finished: false });
}, 60_000);

it("delivers a delivery that arrived in the creation window, once, from the repair", async () => {
  await switchGitHubOn();

  const delivery = comment(11);
  const publicId = mintObjectSessionId();

  // The window: `owner` has the thread's record and the creation's marker, and this event arrived
  // before the session object adopted its session, so it waits on the thread (`pending`).
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put({
      [markerKey(delivery)]: {
        publicId,
        delivery,
        model: MODEL,
        review: false,
        at: Date.now(),
      },
      [homeKey(publicId)]: sessionObjectNameOf(publicId),
      [sessionOriginKey(publicId)]: sessionOriginRecord({
        kind: "github",
        review: false,
        at: Date.now(),
      }),
      "homes:any": true,
    });
  });

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);

      state.threads[githubThreadKey(delivery)] = { publicId, events: {} };
    }, BACKGROUND_CONTEXT),
  );

  // The window's delivery waits under its own marker (the creation itself is the one above).
  const waiting = githubWaitingKey(githubThreadKey(delivery), deliveryKey(delivery));

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(waiting, {
      thread: githubThreadKey(delivery),
      publicId,
      delivery,
      at: Date.now(),
    }),
  );

  // Before the creation: the object has no session to deliver to, and writes nothing.
  expect(await env.AGENT.getByName(sessionObjectNameOf(publicId)).githubDeliver(delivery)).toEqual({
    notYet: true,
  });

  // The repair finishes the creation and delivers the waiting event.
  await repair();

  const taken = () =>
    runInDurableObject(env.AGENT.getByName(sessionObjectNameOf(publicId)), (agent) =>
      agent["harness"]
        .snapshot(GitHubDeliveries, BACKGROUND_CONTEXT)
        .then((state) => Object.keys(state?.deliveries ?? {})),
    );

  expect(await taken()).toEqual(["11"]);

  // A second pass takes nothing new: the delivery's own record answers it.
  await repair();

  expect(await taken()).toEqual(["11"]);

  // The thread no longer waits, and holds the receipt of the task that took it.
  const thread = await runInDurableObject(owner(), (agent) =>
    agent["harness"]
      .snapshot(GitHubThreads, BACKGROUND_CONTEXT)
      .then((state) => state?.threads[githubThreadKey(delivery)]),
  );

  expect(await stored("owner", waiting)).toBeUndefined();
  expect(Object.keys(thread?.events ?? {})).toEqual(["11"]);
}, 60_000);

it("delivers two deliveries that arrived in the creation window, once each and in order", async () => {
  await switchGitHubOn();

  const first = comment(11);
  const second = comment(12);
  const publicId = mintObjectSessionId();

  // The creation's marker and its thread record, and two deliveries that arrived before the session
  // existed: each waits under its own marker, so neither can overwrite the other.
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put({
      [markerKey(first)]: {
        publicId,
        delivery: first,
        model: MODEL,
        review: false,
        at: Date.now(),
      },
      [homeKey(publicId)]: sessionObjectNameOf(publicId),
      [sessionOriginKey(publicId)]: sessionOriginRecord({
        kind: "github",
        review: false,
        at: Date.now(),
      }),
      "homes:any": true,
      [githubWaitingKey(githubThreadKey(first), deliveryKey(second))]: {
        thread: githubThreadKey(first),
        publicId,
        delivery: second,
        at: Date.now(),
      },
    });
  });

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);

      state.threads[githubThreadKey(first)] = { publicId, events: {} };
    }, BACKGROUND_CONTEXT),
  );

  // The marker above is the creation's, so the session finishes from it — and takes the delivery
  // that waited, in arrival order.
  await repair();

  const object = env.AGENT.getByName(sessionObjectNameOf(publicId));

  const record = await runInDurableObject(object, (agent) =>
    agent["harness"]
      .snapshot(GitHubDeliveries, BACKGROUND_CONTEXT)
      .then((state) => state?.deliveries),
  );

  expect(Object.keys(record ?? {})).toEqual([deliveryKey(second)]);
  expect(
    await stored("owner", githubWaitingKey(githubThreadKey(first), deliveryKey(second))),
  ).toBeUndefined();

  // The second drain takes nothing again: the object's own record answers both deliveries.
  await repair();

  expect(
    Object.keys(
      (await runInDurableObject(object, (agent) =>
        agent["harness"]
          .snapshot(GitHubDeliveries, BACKGROUND_CONTEXT)
          .then((state) => state?.deliveries),
      )) ?? {},
    ),
  ).toEqual([deliveryKey(second)]);
}, 60_000);

it("takes what waited when a webhook's own retry finishes the creation", async () => {
  await switchGitHubOn();

  const first = comment(11);
  const second = comment(12);
  const publicId = mintObjectSessionId();

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put({
      [markerKey(first)]: {
        publicId,
        delivery: first,
        model: MODEL,
        review: false,
        at: Date.now(),
      },
      [homeKey(publicId)]: sessionObjectNameOf(publicId),
      [sessionOriginKey(publicId)]: sessionOriginRecord({
        kind: "github",
        review: false,
        at: Date.now(),
      }),
      "homes:any": true,
      [githubWaitingKey(githubThreadKey(first), deliveryKey(second))]: {
        thread: githubThreadKey(first),
        publicId,
        delivery: second,
        at: Date.now(),
      },
    });
  });

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);

      state.threads[githubThreadKey(first)] = { publicId, events: {} };
    }, BACKGROUND_CONTEXT),
  );

  // The webhook's own retry of the creating delivery — not the repair — finishes the creation, and
  // the drain that follows takes the delivery that waited.
  expect(await create(first)).toMatchObject({ publicId });

  const record = await runInDurableObject(
    env.AGENT.getByName(sessionObjectNameOf(publicId)),
    (agent) =>
      agent["harness"]
        .snapshot(GitHubDeliveries, BACKGROUND_CONTEXT)
        .then((state) => state?.deliveries),
  );

  // The delivery that waited is taken; the creating delivery itself is taken by the admission path
  // that called the creation, not by the creation.
  expect(Object.keys(record ?? {})).toEqual([deliveryKey(second)]);
  expect(
    await stored("owner", githubWaitingKey(githubThreadKey(first), deliveryKey(second))),
  ).toBeUndefined();
}, 60_000);

it("delivers a waiting marker written after the thread's last drain, from the repair alone", async () => {
  await switchGitHubOn();

  const first = comment(11);
  const second = comment(12);
  const publicId = created(await create(first));
  const object = env.AGENT.getByName(sessionObjectNameOf(publicId));

  // No event of the thread follows this one, so nothing but the repair can take it.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(githubWaitingKey(githubThreadKey(first), deliveryKey(second)), {
      thread: githubThreadKey(first),
      publicId,
      delivery: second,
      at: Date.now(),
    }),
  );

  const warned: string[] = [];

  const spy = vi.spyOn(console, "warn").mockImplementation((event: string) => {
    warned.push(event);
  });

  await repair();

  spy.mockRestore();

  const record = await runInDurableObject(object, (agent) =>
    agent["harness"]
      .snapshot(GitHubDeliveries, BACKGROUND_CONTEXT)
      .then((state) => state?.deliveries),
  );

  // The creation itself does not deliver its event; the repair takes the waiting one only.
  expect(Object.keys(record ?? {})).toEqual([deliveryKey(second)]);
  expect(
    await stored("owner", githubWaitingKey(githubThreadKey(first), deliveryKey(second))),
  ).toBeUndefined();

  // A wait record is not a creation this build cannot read: the repair never says it is.
  expect(warned).not.toContain("web_creation_unreadable");
}, 60_000);

it("keeps a waiting marker it cannot read, and still delivers the ones after it", async () => {
  await switchGitHubOn();

  const first = comment(11);
  const second = comment(12);
  const third = comment(13);
  const publicId = created(await create(first));

  const unreadable = githubWaitingKey(githubThreadKey(first), deliveryKey(comment(99)));

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put(unreadable, "not a waiting delivery");
    await state.storage.put(githubWaitingKey(githubThreadKey(first), deliveryKey(second)), {
      thread: githubThreadKey(first),
      publicId,
      delivery: second,
      at: Date.now() - 1,
    });
    await state.storage.put(githubWaitingKey(githubThreadKey(first), deliveryKey(third)), {
      thread: githubThreadKey(first),
      publicId,
      delivery: third,
      at: Date.now(),
    });
  });

  const warned: string[] = [];

  const spy = vi.spyOn(console, "warn").mockImplementation((event: string) => {
    warned.push(event);
  });

  await repair();

  spy.mockRestore();

  const record = await runInDurableObject(
    env.AGENT.getByName(sessionObjectNameOf(publicId)),
    (agent) =>
      agent["harness"]
        .snapshot(GitHubDeliveries, BACKGROUND_CONTEXT)
        .then((state) => state?.deliveries),
  );

  // The two deliveries were taken, in arrival order; the marker this build cannot read is KEPT
  // exactly as it was (a newer build may hold a delivery GitHub was told is accepted), logged once,
  // and did not block them.
  expect(Object.keys(record ?? {})).toEqual([deliveryKey(second), deliveryKey(third)]);
  expect(await stored("owner", unreadable)).toBe("not a waiting delivery");
  expect(warned.filter((event) => event === "github_waiting_unreadable")).toHaveLength(1);
}, 60_000);

it("orders a review when its record is written, so two overlapping reviews cannot wait for each other", async () => {
  await switchGitHubOn();

  const first = review("a".repeat(40));
  const second = review("b".repeat(40));
  const firstId = created(await create(first));
  const secondId = created(await create(second));

  const threads = () =>
    runInDurableObject(owner(), (agent) =>
      agent["harness"].snapshot(GitHubThreads, BACKGROUND_CONTEXT).then((state) => state?.threads),
    );

  // Before either has run: the first has no predecessor, and the second already names it. Ordering
  // is on the record, not on a receipt that a later review could have overtaken.
  expect((await threads())?.[githubThreadKey(first)]?.previous).toBeUndefined();
  expect((await threads())?.[githubThreadKey(second)]?.previous).toBe(githubThreadKey(first));

  // The first review's receipt now lands. It must not adopt the review admitted after it as its own
  // predecessor (each would then wait for the other until the join times out).
  await runInDurableObject(owner(), (agent) => agent["deliverGitHubObject"](first, firstId, false));

  const after = (await threads())?.[githubThreadKey(first)];

  expect(after?.after).toBeUndefined();
  expect(after?.previous).toBeUndefined();
  expect(Object.keys(after?.events ?? {})).toEqual([deliveryKey(first)]);
  expect(secondId).not.toBe(firstId);
}, 60_000);

it("keeps a wait marker a newer build wrote, and delivers the ones that follow it", async () => {
  await switchGitHubOn();

  const first = comment(11);
  const second = comment(12);
  const publicId = created(await create(first));

  const future = githubWaitingKey(githubThreadKey(first), `review:${"f".repeat(40)}`);

  const futureRecord = {
    thread: githubThreadKey(first),
    publicId,
    // A delivery shape this build does not know: a newer build's marker, in a deploy's first
    // minutes or after a rollback.
    delivery: { kind: "future", payload: 1 },
    at: Date.now() - 5,
    retry: 2,
  };

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put(future, futureRecord);
    await state.storage.put(githubWaitingKey(githubThreadKey(first), deliveryKey(second)), {
      thread: githubThreadKey(first),
      publicId,
      delivery: second,
      at: Date.now(),
    });
  });

  const warned: string[] = [];

  const spy = vi.spyOn(console, "warn").mockImplementation((event: string) => {
    warned.push(event);
  });

  await repair();

  spy.mockRestore();

  const record = await runInDurableObject(
    env.AGENT.getByName(sessionObjectNameOf(publicId)),
    (agent) =>
      agent["harness"]
        .snapshot(GitHubDeliveries, BACKGROUND_CONTEXT)
        .then((state) => state?.deliveries),
  );

  // The readable delivery went; the newer build's marker is still there, exactly as it was, for the
  // build that can read it.
  expect(Object.keys(record ?? {})).toEqual([deliveryKey(second)]);
  expect(await stored("owner", future)).toEqual(futureRecord);
  expect(warned.filter((event) => event === "github_waiting_unreadable")).toHaveLength(1);
}, 60_000);

it("starts on the owner's fallback in its own object, and records it like a session owner hosts", async () => {
  await switchGitHubOn();

  const delivery = comment(11);

  const startedOn = {
    from: "gpt-6-sol",
    to: "claude-opus-5-5",
    reason: "unavailable" as const,
    at: Date.now(),
    returnAt: Date.now() + 900_000,
    returnThinkingLevel: "low" as const,
    speed: "standard" as const,
  };

  const answered = await runInDurableObject(owner(), (agent) =>
    agent["createGitHubSession"](delivery, {
      model: { provider: "anthropic" as const, modelId: "claude-opus-5-5" },
      thinkingLevel: "low" as const,
      startedOn,
    }),
  );

  if ("error" in answered) throw new Error(answered.error);

  const object = env.AGENT.getByName(sessionObjectNameOf(answered.publicId));
  const conversation = await conversationOf(sessionObjectNameOf(answered.publicId));

  // The creation's marker carried the fallback into the object's begin, which recorded the same
  // start an `owner`-hosted session records: the state it returns from, and the effort it returns
  // to.
  const metadata = await runInDurableObject(object, async (_, state) =>
    state.storage.get<{ fallback?: { from?: string; to?: string; returnThinkingLevel?: string } }>(
      sessionMetadataKey(conversation),
    ),
  );

  expect(metadata?.fallback).toMatchObject({
    from: "gpt-6-sol",
    to: "claude-opus-5-5",
    returnThinkingLevel: "low",
  });
}, 60_000);

it("reads a marker a build cannot decode as a creation it does not run", async () => {
  await switchGitHubOn();

  const delivery = review();
  const key = markerKey(delivery);

  // A marker written by a later build, in a shape this one does not know: skipped by the repair and
  // never overwritten by a creation.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(key, { markerFromALaterBuild: "unreadable" }),
  );

  expect(await create(delivery)).toEqual({
    error: `The marker at \`${key}\` is not a GitHub creation this build can read`,
  });

  expect(await stored("owner", key)).toEqual({ markerFromALaterBuild: "unreadable" });
  expect(await repair()).toEqual({ unfinished: 0, more: false });
  expect(await stored("owner", key)).toEqual({ markerFromALaterBuild: "unreadable" });
  expect((await keysOf("owner")).filter((name) => name.startsWith("home:"))).toEqual([]);
});

/** One session object's own conversation id, which its storage keys are written under. */
async function conversationOf(name: string): Promise<ConversationId> {
  const conversation = await runInDurableObject(
    env.AGENT.getByName(name),
    (agent) => agent["adopted"]?.conversation,
  );

  if (conversation === undefined) throw new Error("the session object adopted no conversation");

  return conversation;
}
