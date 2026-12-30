import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { TaskId } from "@earendil-works/pi-durable";
import { mockFetch } from "./titles";
import { resetStorage } from "./storage";
import { sessionObjectNameOf } from "./session-id";
import { Agent } from "../src/agent";
import { parsePublicId, type PublicSessionId } from "../src/session-id";
import { GitHubDeliveries, GitHubThreads, githubThreadKey } from "../src/github-inbox";
import { githubInboxName } from "../src/github-inbox-object";
import { deliveryKey, type GitHubDelivery } from "../src/github-webhook";
import { REVIEW_INSTRUCTIONS } from "../src/review-instructions";

const shaA = "a".repeat(40);
const shaB = "b".repeat(40);

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const MODEL = "gpt-6-luna";

const secret = "test-webhook-secret-at-least-32-characters";

const pair = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
);

if (!("privateKey" in pair)) throw new Error("Expected RSA pair");

const exported = await crypto.subtle.exportKey("pkcs8", pair.privateKey);

if (!(exported instanceof ArrayBuffer)) throw new Error("Expected PKCS8 bytes");

const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...new Uint8Array(exported)))}\n-----END PRIVATE KEY-----`;

const agentArg = {
  model: { provider: "openai" as const, modelId: MODEL },
  thinkingLevel: "medium" as const,
};

const REPOSITORY = "octo/dolly";
const NUMBER = 7;

const JOIN_BACKOFF_FIRST_MS = 5_000;
const JOIN_BACKSTOP_MS = 15 * 60_000;

function review(sha: string): Extract<GitHubDelivery, { kind: "review" }> {
  return {
    kind: "review",
    installationId: 1,
    repository: REPOSITORY,
    number: NUMBER,
    sha,
    sender: "octo-owner",
  };
}

const owner = () => env.AGENT.getByName("owner");

const session = (publicId: PublicSessionId) => env.AGENT.getByName(sessionObjectNameOf(publicId));

async function switchGitHub(on: boolean) {
  await owner().setSessionObjects(false, undefined, on ? { github: true } : {});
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

async function seedOwner() {
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("github:webhook", {
      secret,
      senders: ["trusted"],
      installations: [{ repository: REPOSITORY, id: 1 }],
    });
    await state.storage.put("github:accounts", ["octo"]);
    await state.storage.put("github:connected", {
      app: { id: 42, slug: "dolly-test", pem, owner: { login: "octo" } },
      repositories: [REPOSITORY],
    });
    await state.storage.put("github:repositories", [
      { fullName: REPOSITORY, defaultBranch: "main", private: true, description: null },
    ]);
  });
}

async function enableReviews() {
  expect(
    await owner().automationCreate({
      name: "Review pull requests",
      prompt: REVIEW_INSTRUCTIONS,
      event: "pull_request",
    }),
  ).not.toHaveProperty("error");
}

async function created(delivery: GitHubDelivery): Promise<PublicSessionId> {
  const answered = await runInDurableObject(owner(), (agent) =>
    agent["createGitHubSession"](delivery, agentArg),
  );

  if ("error" in answered) throw new Error(`owner refused the GitHub creation: ${answered.error}`);

  return answered.publicId;
}

type PullPayload = ReturnType<typeof pullPayload>;

async function hook(payload: PullPayload) {
  const body = JSON.stringify(payload);
  const bytes = new TextEncoder().encode(body);

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signed = await crypto.subtle.sign("HMAC", key, bytes);

  return await owner().githubWebhook(
    // SAFETY: `TextEncoder` owns an `ArrayBuffer` (never shared), and the RPC takes the raw bytes.
    bytes.buffer as ArrayBuffer,
    "sha256=" +
      Array.from(new Uint8Array(signed), (byte) => byte.toString(16).padStart(2, "0")).join(""),
    "pull_request",
  );
}

function pullPayload(action: string, sha: string) {
  return {
    action,
    installation: { id: 1 },
    repository: { full_name: REPOSITORY },
    sender: { login: "trusted", type: "User" },
    number: NUMBER,
    pull_request: {
      draft: false,
      user: { login: "trusted" },
      head: { sha, repo: { full_name: REPOSITORY } },
    },
  };
}

function deliveriesOf(publicId: PublicSessionId) {
  return runInDurableObject(session(publicId), (agent) =>
    agent["harness"]
      .snapshot(GitHubDeliveries, BACKGROUND_CONTEXT)
      .then((state) => state?.deliveries),
  );
}

function taskStateIn(
  stub: ReturnType<typeof owner>,
  id: TaskId<null> | string | number | undefined,
) {
  if (id === undefined) return Promise.resolve(undefined);

  // SAFETY: every entry `GitHubDeliveries` names is a task id its own commit returned, which is what
  // the object's `tx.task` looks up; the string form is the same id as it travels in an RPC answer.
  const task = id as TaskId<null>;

  return runInDurableObject(stub, (agent) =>
    agent["harness"].getTask(task, BACKGROUND_CONTEXT),
  ).then((record) => record?.state);
}

async function deliveryTask(publicId: PublicSessionId, delivery: GitHubDelivery) {
  const deliveries = await deliveriesOf(publicId);

  return deliveries?.[deliveryKey(delivery)]?.task;
}

function threadOf(delivery: GitHubDelivery) {
  return runInDurableObject(owner(), (agent) =>
    agent["harness"]
      .snapshot(GitHubThreads, BACKGROUND_CONTEXT)
      .then((state) => state?.threads[githubThreadKey(delivery)]),
  );
}

function waitersOf(publicId: PublicSessionId) {
  return runInDurableObject(session(publicId), async (_, state) =>
    state.storage.get<{ threads: string[]; at: number }>("github-waiters"),
  );
}

function ownerKeys() {
  return runInDurableObject(owner(), async (_, state) => [...(await state.storage.list()).keys()]);
}

type FixtureState = {
  head: string;
  hold: string | undefined;
  advanceAfterPost?: string;
  response?: string;
  rejectNextReview?: boolean;
};

type PostedReview = { number: number; commit: string };

function stream(text: string) {
  const item = {
    type: "message",
    id: "msg_review",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_review", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_review",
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

function fixture() {
  const posted: PostedReview[] = [];
  const prompts: string[] = [];
  const state: FixtureState = { head: shaA, hold: shaA };

  mockFetch(async (url, init) => {
    const parsed = new URL(String(url));

    if (parsed.hostname === "api.openai.com") {
      const body = String(init?.body);

      prompts.push(body);

      while (state.hold !== undefined && body.includes(state.hold)) {
        if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");

        await new Promise((resolve) => setTimeout(resolve, 20));
      }

      return stream(
        state.response ??
          "Looks good to me\n\nVERDICT: verdict=approve blocking=0 findings=0 confidence=5",
      );
    }

    if (parsed.pathname === "/app")
      return Response.json({
        id: 42,
        slug: "dolly-test",
        permissions: { issues: "write", pull_requests: "write", contents: "read" },
        events: ["issue_comment", "pull_request"],
      });

    if (parsed.pathname.endsWith("/installation")) return Response.json({ id: 1 });

    if (parsed.pathname === `/repos/${REPOSITORY}`)
      return Response.json({ default_branch: "main", private: true });

    if (parsed.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (parsed.pathname === `/repos/${REPOSITORY}/pulls/${NUMBER}`)
      return Response.json({
        state: "open",
        head: { sha: state.head, ref: "feature", repo: { full_name: REPOSITORY } },
      });

    if (parsed.pathname === `/repos/${REPOSITORY}/pulls/${NUMBER}/files`)
      return Response.json([
        { filename: "src/flag.ts", status: "added", additions: 1, deletions: 0, patch: "+x" },
      ]);

    if (parsed.pathname === "/graphql" && String(init?.body).includes("isDraft"))
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              state: "OPEN",
              isDraft: false,
              title: "Feature",
              additions: 1,
              deletions: 0,
              changedFiles: 1,
              headRefOid: state.head,
              mergeable: "MERGEABLE",
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        contexts: {
                          checkRunCountsByState: [{ state: "SUCCESS", count: 1 }],
                          statusContextCountsByState: [],
                        },
                      },
                    },
                  },
                ],
              },
              reviews: { nodes: [] },
              reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
            },
          },
        },
      });

    if (parsed.pathname === "/graphql")
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              title: "Feature",
              body: "Adds the feature flag",
              baseRefName: "main",
              author: { login: "trusted", __typename: "User" },
              comments: { nodes: [] },
              reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              reviews: { nodes: [] },
            },
          },
        },
      });

    const reviews = parsed.pathname.match(/^\/repos\/[^/]+\/[^/]+\/pulls\/(\d+)\/reviews$/);

    if (reviews) {
      if (init?.method === "GET") return Response.json([]);

      if (state.rejectNextReview) {
        state.rejectNextReview = false;

        return Response.json({ message: "Temporary review failure" }, { status: 503 });
      }

      const body = JSON.parse(String(init?.body));

      posted.push({ number: Number(reviews[1]), commit: String(body.commit_id) });

      if (state.advanceAfterPost !== undefined) {
        state.head = state.advanceAfterPost;
        delete state.advanceAfterPost;
      }

      return Response.json({ id: 1 });
    }

    if (parsed.pathname.endsWith("/reactions")) return Response.json({ id: 1 }, { status: 201 });

    if (parsed.pathname.includes("/comments"))
      return Response.json(init?.method === "GET" ? [] : { id: 1 }, { status: 201 });

    throw new Error(`Unexpected request to ${String(url)}`);
  });

  return { posted, prompts, state };
}

beforeEach(async () => {
  await resetStorage();
  await connectOpenAI();
  await seedOwner();
  fixture();
  await enableReviews();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("wakes an object-hosted waiter when the object-hosted predecessor ends normally", async () => {
  const { posted, prompts, state } = fixture();

  const first = review(shaA);
  const second = review(shaB);

  await switchGitHub(true);

  const previous = await created(first);
  const waiting = await created(second);

  expect(await threadOf(second)).toMatchObject({
    publicId: waiting,
    previous: githubThreadKey(first),
  });

  const nudged = vi.spyOn(Agent.prototype, "nudgeReview");

  expect(await session(previous).githubDeliver(first)).toEqual({ task: expect.any(String) });

  await expect.poll(() => prompts.length, { timeout: 30_000 }).toBe(1);

  const sleepingTask = await deliveryTask(previous, first);

  expect(sleepingTask).toBeDefined();

  state.head = shaB;

  expect(await session(waiting).githubDeliver(second)).toEqual({ task: expect.any(String) });

  await expect
    .poll(
      async () => {
        const id = await deliveryTask(waiting, second);

        return id === undefined ? undefined : (await taskStateIn(session(waiting), id))?.status;
      },
      { timeout: 30_000 },
    )
    .toBe("sleeping");

  const waitingTask = await deliveryTask(waiting, second);

  if (waitingTask === undefined) throw new Error("the waiting review has no delivery task");

  const sleeping = await taskStateIn(session(waiting), waitingTask);

  expect(sleeping).toMatchObject({ status: "sleeping" });
  expect(sleeping && "until" in sleeping ? sleeping.until - Date.now() : 0).toBeLessThanOrEqual(
    JOIN_BACKOFF_FIRST_MS,
  );

  expect(await waitersOf(previous)).toMatchObject({ threads: [githubThreadKey(second)] });
  expect(posted).toEqual([]);
  expect(nudged).not.toHaveBeenCalled();

  const endedAt = Date.now();

  state.hold = undefined;

  await expect
    .poll(async () => await deliveryTask(waiting, second), { timeout: 10_000 })
    .not.toBe(waitingTask);

  expect(nudged).toHaveBeenCalledTimes(1);
  expect(Date.now() - endedAt).toBeLessThan(JOIN_BACKOFF_FIRST_MS);
  expect(await taskStateIn(session(waiting), waitingTask)).toMatchObject({
    status: "terminal",
    outcome: { status: "aborted" },
  });

  await expect.poll(() => posted.length, { timeout: 30_000 }).toBe(1);
  expect(posted.map((review) => review.commit)).toEqual([shaB]);
}, 180_000);

it("wakes an owner-hosted waiter when the object-hosted predecessor ends normally", async () => {
  const { posted, prompts, state } = fixture();

  const first = review(shaA);
  const second = review(shaB);

  await switchGitHub(true);

  const previous = await created(first);

  expect(await session(previous).githubDeliver(first)).toEqual({ task: expect.any(String) });

  await expect.poll(() => prompts.length, { timeout: 30_000 }).toBe(1);

  await switchGitHub(false);
  state.head = shaB;

  await expect(hook(pullPayload("synchronize", shaB))).resolves.toMatchObject({ status: 202 });

  const receipt = () => threadOf(second).then((thread) => thread?.events[deliveryKey(second)]);

  await expect.poll(receipt, { timeout: 60_000 }).not.toBeUndefined();

  const waitingTask = await receipt();

  await expect
    .poll(async () => (await taskStateIn(owner(), waitingTask))?.status, { timeout: 60_000 })
    .toBe("sleeping");

  const sleeping = await taskStateIn(owner(), waitingTask);

  expect(sleeping).toMatchObject({ status: "sleeping" });
  expect(sleeping && "until" in sleeping ? sleeping.until - Date.now() : 0).toBeGreaterThan(
    JOIN_BACKSTOP_MS - 60_000,
  );

  expect(await waitersOf(previous)).toMatchObject({ threads: [githubThreadKey(second)] });
  expect(posted).toEqual([]);

  const endedAt = Date.now();

  state.hold = undefined;

  await expect
    .poll(async () => await taskStateIn(owner(), waitingTask), { timeout: 10_000 })
    .toMatchObject({ status: "terminal", outcome: { status: "aborted" } });

  expect(Date.now() - endedAt).toBeLessThan(JOIN_BACKSTOP_MS);

  const newest = () =>
    runInDurableObject(owner(), (agent) =>
      agent["harness"]
        .commit(
          (tx) => tx.scanTasks({ kind: "app.github-delivery", order: "descending" }, 4),
          BACKGROUND_CONTEXT,
        )
        .then((page) => page.items[0]?.state),
    );

  await expect
    .poll(
      async () => {
        const state = await newest();

        return state?.status === "sleeping" && "until" in state
          ? state.until - Date.now() > JOIN_BACKSTOP_MS - 60_000
          : false;
      },
      { timeout: 10_000 },
    )
    .toBe(false);

  await expect.poll(() => posted.length, { timeout: 20_000 }).toBe(1);
  expect(posted.map((review) => review.commit)).toEqual([shaB]);
}, 180_000);

it("a predecessor whose end is lost wakes the waiter on its own backstop, once per delivery", async () => {
  const { posted, prompts, state } = fixture();

  const first = review(shaA);
  const second = review(shaB);

  await switchGitHub(true);

  const previous = await created(first);
  const waiting = await created(second);

  const ended = vi.spyOn(Agent.prototype, "githubReviewEnded");
  const nudged = vi.spyOn(Agent.prototype, "nudgeReview");
  const endsOf = (thread: string) => ended.mock.calls.filter(([, named]) => named === thread);

  // SAFETY: the private method is this prototype's, and the replacement calls it with the same
  // receiver and arguments the deliver phase passes.
  const original = Agent.prototype["notifyReviewEnded"];

  const lost = vi.spyOn(Agent.prototype, "notifyReviewEnded").mockImplementation(function (
    this: Agent,
    threadKey: string,
    delivery: string,
  ) {
    if (threadKey === githubThreadKey(first)) return Promise.resolve();

    return original.call(this, threadKey, delivery);
  });

  expect(await session(previous).githubDeliver(first)).toEqual({ task: expect.any(String) });

  await expect.poll(() => prompts.length, { timeout: 30_000 }).toBe(1);

  state.head = shaB;

  expect(await session(waiting).githubDeliver(second)).toEqual({ task: expect.any(String) });

  await expect
    .poll(
      async () => {
        const id = await deliveryTask(waiting, second);

        return id === undefined ? undefined : (await taskStateIn(session(waiting), id))?.status;
      },
      { timeout: 30_000 },
    )
    .toBe("sleeping");

  const waitingTask = await deliveryTask(waiting, second);
  const previousTask = await deliveryTask(previous, first);

  if (waitingTask === undefined || previousTask === undefined)
    throw new Error("a delivery has no task");

  expect(await waitersOf(previous)).toMatchObject({ threads: [githubThreadKey(second)] });

  await runInDurableObject(session(previous), (agent) =>
    agent["harness"].abortTask(previousTask, BACKGROUND_CONTEXT),
  );

  await expect
    .poll(async () => (await taskStateIn(session(previous), previousTask))?.status, {
      timeout: 30_000,
    })
    .toBe("terminal");

  expect(await taskStateIn(session(previous), previousTask)).toMatchObject({
    outcome: { status: "aborted" },
  });

  const markers = () =>
    runInDurableObject(session(previous), async (_, store) => [
      ...(await store.storage.list({ prefix: "github-notified:" })).keys(),
    ]);

  expect(lost.mock.calls.filter(([thread]) => thread === githubThreadKey(first))).toHaveLength(1);
  expect(endsOf(githubThreadKey(first))).toEqual([]);
  expect(await markers()).toEqual([]);
  expect(nudged).not.toHaveBeenCalled();
  expect(await deliveryTask(waiting, second)).toBe(waitingTask);
  expect(posted).toEqual([]);

  const sleptAt = Date.now();

  vi.useFakeTimers({ toFake: ["Date"] });

  const live = vi
    .spyOn(Agent.prototype, "githubDeliveryLive")
    .mockRejectedValueOnce(
      new TypeError('The RPC receiver does not implement "githubDeliveryLive".'),
    );

  try {
    vi.setSystemTime(Date.now() + JOIN_BACKOFF_FIRST_MS + 500);
    await runDurableObjectAlarm(session(waiting));

    await expect
      .poll(
        async () => {
          await runDurableObjectAlarm(session(waiting));

          return endsOf(githubThreadKey(first)).length;
        },
        { timeout: 30_000 },
      )
      .toBe(1);

    expect(await markers()).toHaveLength(1);
    expect(nudged).toHaveBeenCalledTimes(1);
    expect(Date.now() - sleptAt).toBeGreaterThanOrEqual(JOIN_BACKOFF_FIRST_MS);

    await expect
      .poll(
        async () => {
          await runDurableObjectAlarm(session(waiting));

          return posted.length;
        },
        { timeout: 60_000 },
      )
      .toBe(1);

    expect(posted.map((entry) => entry.commit)).toEqual([shaB]);

    expect(await session(previous).githubWaitForReview(githubThreadKey(second))).toEqual({
      waiting: true,
    });
    expect(endsOf(githubThreadKey(first))).toHaveLength(1);
    expect(await markers()).toHaveLength(1);
    expect(nudged).toHaveBeenCalledTimes(1);
  } finally {
    live.mockRestore();
    vi.useRealTimers();
  }
}, 180_000);

it("a predecessor hosted in owner is not registered on: main's own wait runs the next review once", async () => {
  const { posted, prompts, state } = fixture();

  const first = review(shaA);
  const second = review(shaB);

  const waitFor = vi.spyOn(Agent.prototype, "githubWaitForReview");
  const ended = vi.spyOn(Agent.prototype, "githubReviewEnded");

  await switchGitHub(false);

  await expect(hook(pullPayload("opened", shaA))).resolves.toMatchObject({ status: 202 });
  await expect.poll(() => prompts.length, { timeout: 60_000 }).toBe(1);

  const receipt = await expect
    .poll(
      async () => {
        const thread = await threadOf(first);

        return thread?.events[deliveryKey(first)];
      },
      { timeout: 60_000 },
    )
    .not.toBeUndefined()
    .then(() => threadOf(first));

  expect(receipt?.events[deliveryKey(first)]).toBeDefined();

  await switchGitHub(true);

  const waiting = await created(second);

  const record = await threadOf(second);

  expect(record).toMatchObject({ publicId: waiting, after: receipt?.events[deliveryKey(first)] });
  expect(record?.previous).toBeUndefined();

  state.head = shaB;

  expect(await session(waiting).githubDeliver(second)).toEqual({ task: expect.any(String) });

  await expect
    .poll(
      async () => {
        const id = await deliveryTask(waiting, second);

        return id === undefined ? undefined : (await taskStateIn(session(waiting), id))?.status;
      },
      { timeout: 30_000 },
    )
    .toBe("sleeping");

  const waitingTask = await deliveryTask(waiting, second);

  if (waitingTask === undefined) throw new Error("the waiting review has no delivery task");

  expect(waitFor).not.toHaveBeenCalled();
  expect(await waitersOf(waiting)).toBeUndefined();
  expect((await ownerKeys()).filter((key) => key.startsWith("github-waiters"))).toEqual([]);
  expect(posted).toEqual([]);

  state.hold = undefined;

  await expect
    .poll(
      async () => {
        await runDurableObjectAlarm(session(waiting));

        return posted.length;
      },
      { timeout: 60_000 },
    )
    .toBe(1);

  expect(posted.map((review) => review.commit)).toEqual([shaB]);

  expect(await deliveryTask(waiting, second)).toBe(waitingTask);
  expect(ended.mock.calls.every((call) => call[1] === githubThreadKey(second))).toBe(true);
  expect(ended.mock.calls.some((call) => call[1] === githubThreadKey(first))).toBe(false);
  expect(waitFor).not.toHaveBeenCalled();
}, 180_000);

it("a long join logs github_review_join_slow once, across two slow wakes", async () => {
  const { posted, prompts } = fixture();

  const first = review(shaA);
  const second = review(shaB);

  await switchGitHub(true);

  const previous = await created(first);
  const waiting = await created(second);

  expect(await session(previous).githubDeliver(first)).toEqual({ task: expect.any(String) });

  await expect.poll(() => prompts.length, { timeout: 30_000 }).toBe(1);

  const taskId = await runInDurableObject(session(waiting), (agent) =>
    agent["harness"].commit(async (tx) => {
      const adopted = agent["adopted"];

      if (adopted === undefined) throw new Error("the waiting session is not adopted");

      const created = await tx.createTask(agent["sessionGithubTask"], second, {
        conversationId: adopted.conversation,
        ownership: { kind: "conversation" },
        background: true,
      });

      const state = await tx.doc(GitHubDeliveries);

      state.deliveries[deliveryKey(second)] = { task: created, at: Date.now() };

      return created;
    }, BACKGROUND_CONTEXT),
  );

  const record = await runInDurableObject(session(waiting), (agent) =>
    agent["harness"].getTask(taskId, BACKGROUND_CONTEXT),
  );

  if (record === undefined) throw new Error("the waiting delivery has no task record");

  const task = {
    input: second,
    conversationId: record.conversationId,
    state: { checkpoint: { phase: "deliver" as const } },
  };

  const sleeps: { until: number; attempts: number; slow: boolean }[] = [];
  const warn = vi.spyOn(console, "warn");
  const error = vi.spyOn(console, "error");
  const info = vi.spyOn(console, "info");
  const log = vi.spyOn(console, "log");

  await runInDurableObject(session(waiting), async (agent) => {
    // SAFETY: the phase reads `input`, `conversationId` and the checkpoint, and calls the four
    // runtime members below. The rest-phase signature is cast away to call it directly.
    const run = agent["sessionGithubTask"].definition.phases.deliver as (
      ...args: unknown[]
    ) => Promise<void>;

    const runtime = {
      commit: async (work: () => Promise<void> | void) => {
        await work();
      },
      conversation: async () => ({
        submit: async () => ({ wait: async () => ({ status: "unanswered" }) }),
      }),
      sleepUntil: async (until: number, next: { attempts?: number; slow?: boolean }) => {
        sleeps.push({ until, attempts: next.attempts ?? 0, slow: next.slow === true });
        // SAFETY: `next` is the checkpoint the phase just built from this one, in the same shape.
        task.state.checkpoint = next as typeof task.state.checkpoint;
        vi.setSystemTime(until);
      },
      now: () => Date.now(),
    };

    vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });

    try {
      for (let attempt = 0; attempt < 1_442; attempt += 1)
        await run(task, runtime, BACKGROUND_CONTEXT);
    } finally {
      vi.useRealTimers();
    }
  });

  expect(sleeps).toHaveLength(1_442);
  expect(sleeps.at(-3)!.attempts).toBe(1_440);
  expect(sleeps.at(-3)!.slow).toBe(false);
  expect(sleeps.at(-2)).toMatchObject({ attempts: 1_441, slow: true });
  expect(sleeps.at(-1)).toMatchObject({ attempts: 1_442, slow: true });
  expect(sleeps.at(-1)!.until - sleeps.at(-2)!.until).toBe(300_000);
  expect(posted).toEqual([]);

  const lines = [warn, error, info, log].flatMap((spy) =>
    spy.mock.calls.flatMap((call) => {
      const text = JSON.stringify(call);

      return text.includes("github_review_join_slow") ? [text] : [];
    }),
  );

  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("300000");
}, 600_000);

it.each([
  { queued: false, loseAbort: false },
  { queued: true, loseAbort: false },
  { queued: true, loseAbort: true },
])(
  "an inbox predecessor wakes an owner review without letting the next head overtake it (already queued: $queued, lost abort: $loseAbort)",
  async ({ queued, loseAbort }) => {
    const { posted, prompts, state } = fixture();

    const shaC = "c".repeat(40);
    const first = review(shaA);
    const second = review(shaB);
    const third = review(shaC);

    let clockOffset = 0;

    if (loseAbort) {
      const now = Date.now;

      vi.spyOn(Date, "now").mockImplementation(() => now() + clockOffset);
      await abortAllDurableObjects();
    }

    await switchGitHub(true);

    await expect(hook(pullPayload("opened", shaA))).resolves.toMatchObject({ status: 202 });

    const inbox = () => env.GITHUB_INBOX.getByName(githubInboxName(githubThreadKey(first)));

    await expect
      .poll(
        async () => {
          await runInDurableObject(inbox(), (inbox) => inbox.alarm()).catch(() => undefined);

          return prompts.length;
        },
        { timeout: 60_000 },
      )
      .toBe(1);

    const record = await threadOf(first);
    const previous = record?.publicId === undefined ? undefined : parsePublicId(record.publicId);

    if (previous === undefined) throw new Error("the predecessor has no session");

    expect(record?.events).toEqual({});
    expect(await deliveryTask(previous, first)).toBeDefined();

    await switchGitHub(false);
    state.head = shaB;

    await expect(hook(pullPayload("synchronize", shaB))).resolves.toMatchObject({ status: 202 });

    await expect
      .poll(async () => (await threadOf(second))?.events[deliveryKey(second)], { timeout: 60_000 })
      .not.toBeUndefined();

    const waiting = await threadOf(second);
    const waitingTask = waiting?.events[deliveryKey(second)];

    expect(waiting).toMatchObject({ previous: githubThreadKey(first) });
    expect(waiting?.publicId).toBeUndefined();
    expect(waitingTask).toBeDefined();

    await expect
      .poll(async () => (await taskStateIn(owner(), waitingTask))?.status, { timeout: 60_000 })
      .toBe("sleeping");

    const sleeping = await taskStateIn(owner(), waitingTask);

    expect(sleeping && "until" in sleeping ? sleeping.until - Date.now() : 0).toBeGreaterThan(
      JOIN_BACKSTOP_MS - 60_000,
    );
    expect(posted).toEqual([]);

    const admitThird = async () => {
      await expect(hook(pullPayload("synchronize", shaC))).resolves.toMatchObject({ status: 202 });
      const task = (await threadOf(third))?.events[deliveryKey(third)];

      await expect
        .poll(async () => (await taskStateIn(owner(), task))?.status, { timeout: 10_000 })
        .toBe("running");
    };

    const awaited: TaskId[] = [];

    if (loseAbort)
      await runInDurableObject(owner(), (agent) => {
        const phases = agent["githubTask"].definition.phases;
        const original = phases.deliver;

        vi.spyOn(phases, "deliver").mockImplementation((task, runtime, context) => {
          if (deliveryKey(task.input) !== deliveryKey(third))
            return original(task, runtime, context);

          return original(
            task,
            {
              ...runtime,
              waitForTask: (id, context) => {
                awaited.push(id);

                return runtime.waitForTask(id, context);
              },
            },
            context,
          );
        });
      });

    if (queued) {
      await admitThird();
      expect((await threadOf(third))?.after).toBe(waitingTask);

      if (loseAbort) await expect.poll(() => awaited).toEqual([waitingTask]);
    }

    const abort = loseAbort
      ? await runInDurableObject(owner(), (agent) =>
          vi
            .spyOn(agent["harness"], "abortTask")
            .mockRejectedValueOnce(new Error("Abort commit lost")),
        )
      : undefined;

    state.hold = shaB;

    await expect
      .poll(() => prompts.some((prompt) => prompt.includes(shaB)), { timeout: 20_000 })
      .toBe(true);

    if (abort !== undefined) {
      await expect.poll(() => abort.mock.calls[0]?.[0]).toBe(waitingTask);
      expect(await taskStateIn(owner(), waitingTask)).toEqual(sleeping);

      if (sleeping?.status !== "sleeping") throw new Error("Review backstop was not armed");

      clockOffset = sleeping.until - Date.now() + 1;

      try {
        await runInDurableObject(owner(), (agent) => agent.alarm());
        await expect
          .poll(async () => (await taskStateIn(owner(), waitingTask))?.status, { timeout: 5_000 })
          .not.toBe("sleeping");
      } finally {
        clockOffset = 0;
      }
    }

    await expect
      .poll(() => taskStateIn(owner(), waitingTask), { timeout: loseAbort ? 5_000 : 20_000 })
      .toMatchObject({
        status: "terminal",
        outcome: { status: loseAbort ? "completed" : "aborted" },
      });

    if (!queued) await admitThird();

    const next = await threadOf(third);
    const predecessor = next?.after;
    const nextTask = next?.events[deliveryKey(third)];

    expect(predecessor).toBeDefined();
    expect(predecessor).not.toBe(waitingTask);
    expect(predecessor).toBe((await threadOf(second))?.events[deliveryKey(second)]);

    if (loseAbort) await expect.poll(() => awaited).toEqual([waitingTask, predecessor]);

    expect((await taskStateIn(owner(), predecessor))?.status).toBe("running");
    expect((await taskStateIn(owner(), nextTask))?.status).toBe("running");
    expect(posted).toEqual([]);
    expect(prompts).toHaveLength(2);

    state.advanceAfterPost = shaC;
    state.hold = undefined;

    await expect
      .poll(() => posted.map((entry) => entry.commit), { timeout: 20_000 })
      .toEqual([shaB, shaC]);
    expect(prompts).toHaveLength(3);
  },
  240_000,
);

it.each(["reply", "handoff"])(
  "does not nudge a review sleeping in its %s retry",
  async (phase) => {
    const { posted, prompts, state } = fixture();
    const first = review(shaA);
    const second = review(shaB);
    const now = Date.now;
    let clockOffset = 0;

    vi.spyOn(Date, "now").mockImplementation(() => now() + clockOffset);
    await abortAllDurableObjects();
    await switchGitHub(true);

    const previous = await created(first);
    const ended = vi.spyOn(Agent.prototype, "githubReviewEnded").mockResolvedValue({ ok: true });

    await session(previous).githubDeliver(first);
    await expect.poll(() => prompts.length).toBe(1);
    state.head = shaB;
    await switchGitHub(false);
    await expect(hook(pullPayload("synchronize", shaB))).resolves.toMatchObject({ status: 202 });

    const task = (await threadOf(second))?.events[deliveryKey(second)];
    const taskState = () => taskStateIn(owner(), task);

    await expect
      .poll(taskState)
      .toMatchObject({ status: "sleeping", checkpoint: { phase: "deliver" } });

    const predecessorWait = await taskState();

    if (predecessorWait?.status !== "sleeping") throw new Error("No predecessor backstop");

    const requests: string[] = [];

    const abort = await runInDurableObject(owner(), (agent) => {
      if (phase === "handoff") {
        const deps = agent["githubHandoffDeps"];

        vi.spyOn(deps, "owner").mockResolvedValue({ kind: "remote", publicId: previous });
        vi.spyOn(deps, "remote").mockImplementation(async (_, message) => {
          requests.push(message.requestId);

          return requests.length === 1 ? { ok: false, error: "Retry handoff" } : { ok: true };
        });
      }

      return vi
        .spyOn(agent["harness"], "abortTask")
        .mockRejectedValueOnce(new Error("Abort commit lost"));
    });

    if (phase === "reply") state.rejectNextReview = true;
    else
      state.response =
        "Fix the crash.\nVERDICT: verdict=request_changes blocking=1 findings=1 confidence=5";

    state.hold = undefined;
    await expect.poll(() => ended.mock.calls).toContainEqual([previous, githubThreadKey(first)]);

    clockOffset = predecessorWait.until - now() + 1;
    await runInDurableObject(owner(), (agent) => agent.alarm());
    await expect
      .poll(taskState, { timeout: 10_000 })
      .toMatchObject({ status: "sleeping", checkpoint: { phase, attempts: 1 } });

    const retry = await taskState();

    if (retry?.status !== "sleeping") throw new Error("No review retry");

    expect(posted.map((entry) => entry.commit)).toEqual(phase === "reply" ? [] : [shaB]);
    expect(requests).toHaveLength(phase === "handoff" ? 1 : 0);
    ended.mockRestore();

    expect(await owner().githubReviewEnded(previous, githubThreadKey(first))).toEqual({ ok: true });
    expect((await threadOf(second))?.events[deliveryKey(second)]).toBe(task);
    expect(abort).not.toHaveBeenCalled();
    expect(await taskState()).toEqual(retry);

    clockOffset = retry.until - now() + 1;
    await runInDurableObject(owner(), (agent) => agent.alarm());
    await expect
      .poll(taskState, { timeout: 10_000 })
      .toMatchObject({ status: "terminal", outcome: { status: "completed" } });
    expect(posted.map((entry) => entry.commit)).toEqual([shaB]);
    expect(prompts).toHaveLength(2);
    expect(requests).toEqual(
      phase === "handoff"
        ? Array.from({ length: 2 }, () => `review-handoff:${REPOSITORY}#${NUMBER}:${shaB}`)
        : [],
    );
  },
  60_000,
);

it("a review that is still joining announces nothing and wakes nobody until it has run", async () => {
  const { posted, prompts, state } = fixture();

  const shaC = "c".repeat(40);
  const first = review(shaA);
  const second = review(shaB);
  const third = review(shaC);

  await switchGitHub(true);

  const a = await created(first);
  const b = await created(second);
  const c = await created(third);

  const ended = vi.spyOn(Agent.prototype, "githubReviewEnded");
  const endsOf = (thread: string) => ended.mock.calls.filter(([, named]) => named === thread);

  const markersOf = (id: PublicSessionId) =>
    runInDurableObject(session(id), async (_, store) => [
      ...(await store.storage.list({ prefix: "github-notified:" })).keys(),
    ]);

  const statusOf = (id: PublicSessionId, delivery: GitHubDelivery) =>
    deliveryTask(id, delivery).then(async (task) =>
      task === undefined ? undefined : (await taskStateIn(session(id), task))?.status,
    );

  await session(a).githubDeliver(first);

  await expect.poll(() => prompts.length, { timeout: 30_000 }).toBe(1);

  state.head = shaB;
  await session(b).githubDeliver(second);

  await expect.poll(() => statusOf(b, second), { timeout: 30_000 }).toBe("sleeping");

  expect(await waitersOf(a)).toMatchObject({ threads: [githubThreadKey(second)] });

  await session(c).githubDeliver(third);

  await expect.poll(() => statusOf(c, third), { timeout: 30_000 }).toBe("sleeping");

  expect(await waitersOf(b)).toMatchObject({ threads: [githubThreadKey(third)] });

  const cTask = await deliveryTask(c, third);

  if (cTask === undefined) throw new Error("the third head has no delivery task");

  expect(await markersOf(b)).toEqual([]);
  expect(endsOf(githubThreadKey(second))).toEqual([]);

  expect(await deliveryTask(c, third)).toBe(cTask);
  expect(await statusOf(c, third)).toBe("sleeping");
  expect(await markersOf(c)).toEqual([]);
  expect(prompts.filter((body) => body.includes(shaC))).toEqual([]);
  expect(posted).toEqual([]);

  state.advanceAfterPost = shaC;
  state.hold = shaC;

  await expect
    .poll(
      async () => {
        await runDurableObjectAlarm(session(b));

        return posted.length;
      },
      { timeout: 60_000 },
    )
    .toBe(1);

  expect(posted.map((entry) => entry.commit)).toEqual([shaB]);

  const endsForB = endsOf(githubThreadKey(second));

  expect(endsForB).toHaveLength(1);

  await expect.poll(() => deliveryTask(c, third), { timeout: 10_000 }).not.toBe(cTask);

  state.hold = undefined;

  await expect
    .poll(
      async () => {
        await runDurableObjectAlarm(session(c));

        return posted.length;
      },
      { timeout: 60_000 },
    )
    .toBe(2);

  expect(posted.map((entry) => entry.commit)).toEqual([shaB, shaC]);
}, 240_000);

it("a sweep that nudges an awake waiter costs it no further backoff", async () => {
  const { posted, prompts, state } = fixture();

  const first = review(shaA);
  const second = review(shaB);

  await switchGitHub(true);

  const previous = await created(first);
  const waiting = await created(second);

  const ended = vi.spyOn(Agent.prototype, "githubReviewEnded");
  const endsOf = (thread: string) => ended.mock.calls.filter(([, named]) => named === thread);

  // SAFETY: the private method is this prototype's, and the replacement calls it with the same
  // receiver and arguments the deliver phase passes.
  const original = Agent.prototype["notifyReviewEnded"];

  vi.spyOn(Agent.prototype, "notifyReviewEnded").mockImplementation(function (
    this: Agent,
    threadKey: string,
    delivery: string,
  ) {
    if (threadKey === githubThreadKey(first)) return Promise.resolve();

    return original.call(this, threadKey, delivery);
  });

  expect(await session(previous).githubDeliver(first)).toEqual({ task: expect.any(String) });

  await expect.poll(() => prompts.length, { timeout: 30_000 }).toBe(1);

  state.head = shaB;

  await session(waiting).githubDeliver(second);

  await expect
    .poll(
      async () => {
        const id = await deliveryTask(waiting, second);

        return id === undefined ? undefined : (await taskStateIn(session(waiting), id))?.status;
      },
      { timeout: 30_000 },
    )
    .toBe("sleeping");

  const waitingTask = await deliveryTask(waiting, second);
  const previousTask = await deliveryTask(previous, first);

  if (waitingTask === undefined || previousTask === undefined)
    throw new Error("a delivery has no task");

  await runInDurableObject(session(previous), (agent) =>
    agent["harness"].abortTask(previousTask, BACKGROUND_CONTEXT),
  );

  await expect
    .poll(async () => (await taskStateIn(session(previous), previousTask))?.status, {
      timeout: 30_000,
    })
    .toBe("terminal");

  vi.useFakeTimers({ toFake: ["Date"] });

  const live = vi
    .spyOn(Agent.prototype, "githubDeliveryLive")
    .mockRejectedValueOnce(
      new TypeError('The RPC receiver does not implement "githubDeliveryLive".'),
    );

  try {
    vi.setSystemTime(Date.now() + JOIN_BACKOFF_FIRST_MS + 500);
    await runDurableObjectAlarm(session(waiting));

    await expect.poll(() => endsOf(githubThreadKey(first)).length, { timeout: 30_000 }).toBe(1);

    await expect
      .poll(
        async () => {
          await runDurableObjectAlarm(session(waiting));

          return posted.length;
        },
        { timeout: 2_500 },
      )
      .toBe(1);

    expect(posted.map((entry) => entry.commit)).toEqual([shaB]);
    expect(await taskStateIn(session(waiting), waitingTask)).toMatchObject({ status: "terminal" });
  } finally {
    live.mockRestore();
    vi.useRealTimers();
  }
}, 240_000);
