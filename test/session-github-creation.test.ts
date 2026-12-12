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
  GitHubThreads,
  githubClaimKey,
  githubThreadKey,
} from "../src/github-inbox";
import { githubInboxName } from "../src/github-inbox-object";
import { deliveryKey, type GitHubDelivery } from "../src/github-webhook";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const MODEL = "gpt-6-luna";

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

function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

function removed(name: string, key: string) {
  return runInDurableObject(
    env.AGENT.getByName(name),
    async (_, state) => !(await state.storage.list({ prefix: key, limit: 1 })).has(key),
  );
}

function keysOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);
}

function recordOf(publicId: PublicSessionId) {
  return stored<SessionDirRecord>("owner", sessionDirKey(publicId));
}

function conversationsOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const page = await agent["harness"].commit(
      (tx) => tx.scanConversations({}, 10),
      BACKGROUND_CONTEXT,
    );

    return page.items.map((record) => String(record.id));
  });
}

function workspaceOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const conversation = agent["adopted"]?.conversation;

    if (conversation === undefined) throw new Error("the session object adopted no conversation");

    return agent["harness"].snapshot(ConversationWorkspace, conversation, BACKGROUND_CONTEXT);
  });
}

function toolsOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const conversation = agent["adopted"]?.conversation;

    if (conversation === undefined) throw new Error("the session object adopted no conversation");

    return agent["harness"].snapshot(AgentDoc, conversation, BACKGROUND_CONTEXT);
  });
}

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

function created(answered: { publicId: PublicSessionId } | { error: string }): PublicSessionId {
  if ("error" in answered) throw new Error(`owner refused the GitHub creation: ${answered.error}`);

  return answered.publicId;
}

function create(delivery: GitHubDelivery) {
  return runInDurableObject(owner(), (agent) =>
    agent["createGitHubSession"](delivery, {
      model: { provider: "openai" as const, modelId: MODEL },
      thinkingLevel: "medium" as const,
    }),
  );
}

async function switchGitHubOn() {
  await owner().setSessionObjects(false, undefined, { github: true });
}

function markerKey(delivery: GitHubDelivery) {
  return githubClaimKey(githubThreadKey(delivery), deliveryKey(delivery));
}

async function connectOpenAI() {
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 30 * 86_400_000,
    });
  });
}

function repair() {
  return runInDurableObject(owner(), (agent) => agent["repairWebCreations"]());
}

beforeEach(async () => {
  await reset();
  await connectOpenAI();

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

  expect(await stored("owner", homeKey(publicId))).toBe(home);
  expect(await stored("owner", sessionOriginKey(publicId))).toEqual({
    kind: "github",
    review: true,
    at: expect.any(Number),
  });
  expect(await stored("owner", remoteParentKey(publicId))).toBeUndefined();
  expect(await stored("owner", "homes:any")).toBe(true);

  expect(await removed("owner", markerKey(delivery))).toBe(true);
  expect((await keysOf("owner")).filter((key) => key.startsWith(GITHUB_CLAIM_PREFIX))).toEqual([]);

  expect(await conversationsOf(home)).toHaveLength(1);
  expect(await stored(home, "session-home:adopted")).toMatchObject({
    publicId,
    kind: "github",
    begun: true,
  });

  expect(await workspaceOf(home)).toMatchObject({
    config: {
      repository: "octo/app",
      ref: "refs/pull/7/head",
      readOnly: true,
      branch: expect.stringContaining(publicId),
    },
  });

  expect((await toolsOf(home))?.tools).toEqual([...READ_ONLY_TOOLS]);
  expect((await toolsOf(home))?.modelTools).toBeUndefined();

  expect(await inputsOf(home)).toEqual([]);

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

  expect(await workspaceOf(home)).toMatchObject({
    config: {
      repository: "octo/app",
      ref: "refs/pull/7/head",
      branch: expect.stringContaining(publicId),
    },
  });
  expect((await workspaceOf(home))?.config?.readOnly).toBeUndefined();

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

  const again = await create(delivery);

  expect(again).toEqual({ publicId, finished: false });
  expect(put).not.toHaveBeenCalled();
  expect(await conversationsOf(sessionObjectNameOf(publicId))).toHaveLength(1);

  const thread = created(await create(comment(11)));

  expect(await create(comment(12))).toEqual({ publicId: thread, finished: false });
  expect(thread).not.toBe(publicId);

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

  expect(await origin(commentId)).toEqual({
    origin: { kind: "github", review: false },
    web: false,
  });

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

  expect(await stored("owner", markerKey(delivery))).toMatchObject({ publicId, review: true });
  expect(await conversationsOf(home)).toEqual([]);
  expect(await recordOf(publicId)).toBeUndefined();
  expect((await owner().sessions()).find((row) => row.id === publicId)).toBeUndefined();

  expect(await runInDurableObject(owner(), (_, state) => state.storage.getAlarm())).toEqual(
    expect.any(Number),
  );

  await abortAllDurableObjects();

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

  expect(metadata?.fallback).toMatchObject({
    from: "gpt-6-sol",
    to: "claude-opus-5-5",
    returnThinkingLevel: "low",
  });
}, 60_000);

it("finishes a creation that died after its adoption, and one that died after its begin", async () => {
  await switchGitHubOn();

  const delivery = review();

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

  const hosted = await conversationOf(sessionObjectNameOf(publicId));

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);

      state.threads[githubThreadKey(delivery)] = { id: hosted, publicId, events: {} };
    }, BACKGROUND_CONTEXT),
  );

  expect(await create(delivery)).toEqual({ publicId, finished: false });

  expect(await create(comment(12))).toEqual({ publicId, finished: false });
  expect(await conversationsOf(sessionObjectNameOf(publicId))).toHaveLength(1);
}, 60_000);

it("gives one thread one session when two deliveries create it at once", async () => {
  await switchGitHubOn();

  const [first, second] = await Promise.all([create(comment(11)), create(comment(12))]);

  const a = created(first);
  const b = created(second);

  expect(a).toBe(b);

  expect(
    [first, second].filter((answered) => "finished" in answered && answered.finished),
  ).toHaveLength(1);
  expect(await conversationsOf(sessionObjectNameOf(a))).toHaveLength(1);
  expect(await stored("owner", markerKey(comment(11)))).toBeUndefined();
  expect(await stored("owner", markerKey(comment(12)))).toBeUndefined();

  expect((await keysOf("owner")).filter((name) => name.startsWith("home:")).sort()).toEqual([
    `home:${a}`,
  ]);
}, 60_000);

it("begins a session another delivery's marker minted, under that marker's own key", async () => {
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
    });
  });

  expect(
    await env.AGENT.getByName(sessionObjectNameOf(publicId)).adopt({
      publicId,
      spawnKey: markerKey(first),
      model: MODEL,
      kind: "github",
    }),
  ).toMatchObject({ publicId });

  expect(await create(second)).toMatchObject({ publicId, finished: true });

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

  expect(await repair()).toEqual({ unfinished: 0, more: false });

  expect(await stored("owner", markerKey(delivery))).toBeUndefined();
  expect(await removed("owner", homeKey(loser))).toBe(true);
  expect(await removed("owner", sessionOriginKey(loser))).toBe(true);

  expect(await conversationsOf(sessionObjectNameOf(loser))).toHaveLength(0);
  expect(
    await runInDurableObject(
      env.AGENT.getByName(sessionObjectNameOf(loser)),
      (agent) => agent["adopted"],
    ),
  ).toBeUndefined();
  expect(await stored("owner", "homes:any")).toBe(true);

  expect(await create(delivery)).toEqual({ publicId: winner, finished: false });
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

  expect((await threads())?.[githubThreadKey(first)]?.previous).toBeUndefined();
  expect((await threads())?.[githubThreadKey(second)]?.previous).toBe(githubThreadKey(first));

  const inbox = env.GITHUB_INBOX.getByName(githubInboxName(githubThreadKey(first)));

  expect(await inbox.accept(githubThreadKey(first), first)).toMatchObject({ accepted: true });
  await runInDurableObject(inbox, (inbox) => inbox.alarm());

  const after = (await threads())?.[githubThreadKey(first)];

  expect(after?.after).toBeUndefined();
  expect(after?.previous).toBeUndefined();
  expect(secondId).not.toBe(firstId);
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

async function conversationOf(name: string): Promise<ConversationId> {
  const conversation = await runInDurableObject(
    env.AGENT.getByName(name),
    (agent) => agent["adopted"]?.conversation,
  );

  if (conversation === undefined) throw new Error("the session object adopted no conversation");

  return conversation;
}
