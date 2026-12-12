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

/**
 * The review join's WAKE: how a review that follows another review of the same pull request learns
 * that the one it waits on has ended, instead of finding out on its own next ask.
 *
 * The join itself - whether a review waits, and which record decides that - is pinned elsewhere.
 * This file is about the notification. A waiting review registers with the object hosting the review
 * it waits on (`githubWaitForReview`); that object tells `owner` when its delivery ends
 * (`githubReviewEnded`); `owner` nudges the waiter, through its own object when it lives in one and
 * by replacing its own sleeping task when it does not. Every case ends the same way, with a POSITIVE
 * outcome: the waiting review proceeds, posts exactly once, and nothing posts twice.
 *
 * Real Durable Objects, real storage and the real RPCs throughout. Only GitHub and the model provider
 * are mocked (`mockFetch`), as in every other delivery test; a review's model request is held or
 * released from the fixture, which is what lets a test decide when a predecessor's delivery ends.
 * The one exception is the long join (case 5): its sleeps are two days long, so that case drives the
 * phase itself, through the real `githubPrompt` calls, with a clock it advances - and it is the only
 * place a fake clock is used. Waiting on a sleeping task needs the object's alarm, which this runtime
 * does not fire by itself: the cases that rely on a backstop run it (`runDurableObjectAlarm`).
 */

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

/** The two backstops a waiting review sleeps on, for the assertions that measure which one ran. */
const JOIN_BACKOFF_FIRST_MS = 5_000;
const JOIN_BACKSTOP_MS = 15 * 60_000;

/** One reviewed head's delivery: one thread, one session, one review. */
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

/** The switch this change is gated by; `github` decides where a new thread's session starts. */
async function switchGitHub(on: boolean) {
  await owner().setSessionObjects(false, undefined, on ? { github: true } : {});
}

/** The credential the fake provider's model needs, in `owner` (its only holder). */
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

/** The GitHub App, its webhook profile, its account and its repository. */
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

/** A review automation, so a reviewed head runs instead of being skipped as disabled. */
async function enableReviews() {
  expect(
    await owner().automationCreate({
      name: "Review pull requests",
      prompt: REVIEW_INSTRUCTIONS,
      event: "pull_request",
    }),
  ).not.toHaveProperty("error");
}

/** A session through the real creation path: its public id, and `owner`'s record of the thread. */
async function created(delivery: GitHubDelivery): Promise<PublicSessionId> {
  const answered = await runInDurableObject(owner(), (agent) =>
    agent["createGitHubSession"](delivery, agentArg),
  );

  if ("error" in answered) throw new Error(`owner refused the GitHub creation: ${answered.error}`);

  return answered.publicId;
}

/** The one webhook body these cases send: a pull request event GitHub signed. */
type PullPayload = ReturnType<typeof pullPayload>;

/** One webhook, signed and handed to `owner` exactly as the ingress hands it over. */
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

/** One pull request event, as GitHub sends it: the head that was just pushed. */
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

/** The deliveries one object keeps: its own record of the tasks it took. */
function deliveriesOf(publicId: PublicSessionId) {
  return runInDurableObject(session(publicId), (agent) =>
    agent["harness"]
      .snapshot(GitHubDeliveries, BACKGROUND_CONTEXT)
      .then((state) => state?.deliveries),
  );
}

/** One task's own stored state: where it is, and the sleep it is on. */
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

/** The delivery this object recorded for one head. */
async function deliveryTask(publicId: PublicSessionId, delivery: GitHubDelivery) {
  const deliveries = await deliveriesOf(publicId);

  return deliveries?.[deliveryKey(delivery)]?.task;
}

/** The thread record `owner` keeps for one reviewed head. */
function threadOf(delivery: GitHubDelivery) {
  return runInDurableObject(owner(), (agent) =>
    agent["harness"]
      .snapshot(GitHubThreads, BACKGROUND_CONTEXT)
      .then((state) => state?.threads[githubThreadKey(delivery)]),
  );
}

/** The reviews waiting on one object's review: its `github-waiters` key, or undefined. */
function waitersOf(publicId: PublicSessionId) {
  return runInDurableObject(session(publicId), async (_, state) =>
    state.storage.get<{ threads: string[]; at: number }>("github-waiters"),
  );
}

/** The keys `owner`'s own storage holds, for the case that asserts nothing was registered. */
function ownerKeys() {
  return runInDurableObject(owner(), async (_, state) => [...(await state.storage.list()).keys()]);
}

/** The pull request the fixture reports, and the head whose model request it parks. */
type FixtureState = { head: string; hold: string | undefined };

/** The reviews the mocked GitHub was sent, one per `POST .../reviews`. */
type PostedReview = { number: number; commit: string };

/** A Codex Responses stream answering `text`. */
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

/**
 * GitHub's side of the two reviews, and the provider's. `state.head` is the pull request's current
 * head, which a review re-reads before it posts; `state.hold` names the head whose model request is
 * parked, so that head's delivery stays running until the test clears it - which is how a test
 * decides when a predecessor's delivery ends. The park polls a plain flag in this isolate: a
 * promise resolved from the test would resume the object's request in the test's own I/O context,
 * which workerd refuses ("I/O on behalf of a different Durable Object").
 */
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

      const body = JSON.parse(String(init?.body));

      posted.push({ number: Number(reviews[1]), commit: String(body.commit_id) });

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
  // The GitHub side as the automation's own reads expect it; a case installs its own fixture over
  // this one, with the hold that decides when a review's turn ends.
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

  // `owner`'s own records order the two: the newer head follows the older head's object.
  expect(await threadOf(second)).toMatchObject({
    publicId: waiting,
    previous: githubThreadKey(first),
  });

  const nudged = vi.spyOn(Agent.prototype, "nudgeReview");

  // The predecessor runs first, and its turn stays open: the review the next head waits on.
  expect(await session(previous).githubDeliver(first)).toEqual({ task: expect.any(String) });

  await expect.poll(() => prompts.length, { timeout: 30_000 }).toBe(1);

  const sleepingTask = await deliveryTask(previous, first);

  expect(sleepingTask).toBeDefined();

  // The next head is delivered while the first is still running: it joins, registers with the
  // predecessor's own object, and sleeps on its own backoff - not on the quarter-hour backstop an
  // `owner`-hosted waiter uses.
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

  // The wait is the join's first backoff, measured on the real record.
  expect(sleeping).toMatchObject({ status: "sleeping" });
  expect(sleeping && "until" in sleeping ? sleeping.until - Date.now() : 0).toBeLessThanOrEqual(
    JOIN_BACKOFF_FIRST_MS,
  );

  // The registration lives on the predecessor's object, naming the waiting review's thread.
  expect(await waitersOf(previous)).toMatchObject({ threads: [githubThreadKey(second)] });
  expect(posted).toEqual([]);
  expect(nudged).not.toHaveBeenCalled();

  // The predecessor's delivery ends. That end is the notification: its object tells `owner`, and
  // `owner` nudges the waiting review through its own object - replacing its sleeping task, well
  // before the backoff above could have run out.
  const endedAt = Date.now();

  state.hold = undefined;

  await expect
    .poll(async () => await deliveryTask(waiting, second), { timeout: 10_000 })
    .not.toBe(waitingTask);

  // It proceeded on the notification, not on its own next ask: the nudge aborts the sleeping task.
  expect(nudged).toHaveBeenCalledTimes(1);
  expect(Date.now() - endedAt).toBeLessThan(JOIN_BACKOFF_FIRST_MS);
  expect(await taskStateIn(session(waiting), waitingTask)).toMatchObject({
    status: "terminal",
    outcome: { status: "aborted" },
  });

  // And it posts exactly one review: the newer head's.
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

  // The next head is admitted with the switch off: its session lives in `owner`, main's own host,
  // and waits on the quarter-hour backstop for a review that lives in an object.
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

  // It sleeps the full 15 minutes: the backstop, not this case's wake.
  expect(sleeping).toMatchObject({ status: "sleeping" });
  expect(sleeping && "until" in sleeping ? sleeping.until - Date.now() : 0).toBeGreaterThan(
    JOIN_BACKSTOP_MS - 60_000,
  );

  // The registration is on the predecessor's object, written by `owner`'s own prompt answer.
  expect(await waitersOf(previous)).toMatchObject({ threads: [githubThreadKey(second)] });
  expect(posted).toEqual([]);

  // The predecessor ends; `owner` nudges the review it hosts by replacing its sleeping task.
  const endedAt = Date.now();

  state.hold = undefined;

  await expect
    .poll(async () => await taskStateIn(owner(), waitingTask), { timeout: 10_000 })
    .toMatchObject({ status: "terminal", outcome: { status: "aborted" } });

  expect(Date.now() - endedAt).toBeLessThan(JOIN_BACKSTOP_MS);

  // The wake is the whole of it: the replacement runs on to its review, rather than sleeping the
  // quarter of an hour again because an `owner` that hosts no task for the predecessor still thinks
  // that review is coming.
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

  // The one end a `finally` cannot send: the process that would have told `owner` is gone. Only the
  // PREDECESSOR's end is lost - the waiting review's own phase runs still report theirs - and an
  // abort that does reach that `finally` notifies, which is why this removes the call rather than
  // only killing the run.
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

  // The delivery is killed from outside after the waiter registered.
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

  // NOT an early wake: the end was lost, so `owner` was told nothing, the sweep never ran, and the
  // waiter kept its own task and its own sleep. Nobody posts in this window.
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

  // Its own backstop: the object hosting the review it waits on cannot answer whether that review is
  // still live (the crash), so this ask is "not yet" and registers again - and the registration is
  // what sweeps the end the lost notification never delivered.
  const live = vi
    .spyOn(Agent.prototype, "githubDeliveryLive")
    .mockRejectedValueOnce(
      new TypeError('The RPC receiver does not implement "githubDeliveryLive".'),
    );

  await new Promise((resolve) => setTimeout(resolve, JOIN_BACKOFF_FIRST_MS + 500));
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

  live.mockRestore();

  // The wake the lost `finally` never sent: one end reported, one marker, and the nudge it makes.
  expect(await markers()).toHaveLength(1);
  expect(nudged).toHaveBeenCalledTimes(1);
  // It was the waiter's own backstop that woke it, not a notification: the ask happened after the
  // 5 s sleep it was on, and the ask is where the registration (and so the sweep) came from.
  expect(Date.now() - sleptAt).toBeGreaterThanOrEqual(JOIN_BACKOFF_FIRST_MS);

  // It proceeds, exactly once, and posts one review: the newer head's.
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

  // Exactly one end per delivery: registering again, or sweeping the same record again, sends
  // nothing.
  expect(await session(previous).githubWaitForReview(githubThreadKey(second))).toEqual({
    waiting: true,
  });
  expect(endsOf(githubThreadKey(first))).toHaveLength(1);
  expect(await markers()).toHaveLength(1);
  expect(nudged).toHaveBeenCalledTimes(1);
}, 180_000);

it("a predecessor hosted in owner is not registered on: main's own wait runs the next review once", async () => {
  const { posted, prompts, state } = fixture();

  const first = review(shaA);
  const second = review(shaB);

  const waitFor = vi.spyOn(Agent.prototype, "githubWaitForReview");
  const ended = vi.spyOn(Agent.prototype, "githubReviewEnded");

  // The predecessor is main's: with the switch off, the webhook admits the review into `owner`.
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

  // The next head's session lives in an object of its own. `owner`'s record of it names the task it
  // must wait for (`after`), not a thread to register on: a predecessor hosted in `owner` has no
  // object to tell.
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

  // Nothing was registered: no waiter was written to any object, and `owner`'s own storage holds no
  // waiter record either.
  expect(waitFor).not.toHaveBeenCalled();
  expect(await waitersOf(waiting)).toBeUndefined();
  expect((await ownerKeys()).filter((key) => key.startsWith("github-waiters"))).toEqual([]);
  expect(posted).toEqual([]);

  // The predecessor ends. That is the END of the wait for the review in `owner`: the object asks
  // `owner` again on its own backoff and proceeds, without any notification and without a nudge.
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

  // Main's behaviour held: the same task ran on (nothing replaced it), and no end was reported for
  // the predecessor - only the waiting review's own delivery end reached `owner`.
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

  // The waiter's own task, written by the object the way `githubDeliver` writes it, but not run by
  // the object's scheduler: this case drives the phase itself, with a clock it advances, because the
  // real one would ask 1,442 times over two days.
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

  // The phase's own inputs, and a clock the harness advances: this is the one place a fake clock is
  // needed, and only because the join's own sleeps are days long.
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
      // The phase asks for its conversation before it joins; nothing here reaches its submit.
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

    // Bounded on purpose: the join never ends itself, so the loop ends where the assertions begin.
    for (let attempt = 0; attempt < 1_442; attempt += 1)
      await run(task, runtime, BACKGROUND_CONTEXT);

    vi.useRealTimers();
  });

  // 1,440 fast asks (5 s doubling to a 60 s ceiling), then the slow ceiling: two slow wakes here.
  expect(sleeps).toHaveLength(1_442);
  expect(sleeps.at(-3)!.attempts).toBe(1_440);
  expect(sleeps.at(-3)!.slow).toBe(false);
  expect(sleeps.at(-2)).toMatchObject({ attempts: 1_441, slow: true });
  expect(sleeps.at(-1)).toMatchObject({ attempts: 1_442, slow: true });
  expect(sleeps.at(-1)!.until - sleeps.at(-2)!.until).toBe(300_000);
  expect(posted).toEqual([]);

  // One event for the join, however many slow wakes it passes through: the checkpoint records the
  // slow phase, and the phase logs only on the transition into it.
  const lines = [warn, error, info, log].flatMap((spy) =>
    spy.mock.calls.flatMap((call) => {
      const text = JSON.stringify(call);

      return text.includes("github_review_join_slow") ? [text] : [];
    }),
  );

  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("300000");
}, 600_000);

it("a predecessor admitted through its inbox wakes the review owner hosts, once", async () => {
  const { posted, prompts, state } = fixture();

  const first = review(shaA);
  const second = review(shaB);

  // Nothing is seeded in `owner`'s thread record: the predecessor arrives the way GitHub sends it,
  // through the webhook, its inbox and the creation that runs from there.
  await switchGitHub(true);

  await expect(hook(pullPayload("opened", shaA))).resolves.toMatchObject({ status: 202 });

  const inbox = () => env.GITHUB_INBOX.getByName(githubInboxName(githubThreadKey(first)));

  // The inbox drain: the creation, the delivery, and the object's own run of it.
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

  // The predecessor's object took the delivery: `owner` keeps no receipt for it (`events` stays
  // empty), which is what the successor's join has to read past.
  expect(record?.events).toEqual({});
  expect(await deliveryTask(previous, first)).toBeDefined();

  // The next head is admitted with the switch off: `owner` hosts its session, and its own record
  // names the predecessor's thread.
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

  // The predecessor ends: its object tells `owner`, and `owner` replaces the sleeping task of the
  // review it hosts.
  state.hold = undefined;

  await expect
    .poll(async () => await taskStateIn(owner(), waitingTask), { timeout: 20_000 })
    .toMatchObject({ status: "terminal", outcome: { status: "aborted" } });

  // The replacement runs the join again. `owner` holds no receipt for the predecessor's delivery, so
  // it must not take that for "still coming": the review proceeds and posts once.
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
  expect(posted.map((entry) => entry.commit)).toEqual([shaB]);
}, 240_000);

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

  // A runs and holds its turn open; B joins it; C joins B, which is itself only joining.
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

  // (i) B has not run a review: its delivery has announced no end, and `owner` was not told one.
  expect(await markersOf(b)).toEqual([]);
  expect(endsOf(githubThreadKey(second))).toEqual([]);

  // (ii) C was not nudged, run or skipped: it is on its own sleeping task, its delivery announced
  // nothing, and no model request for its head has been made at all.
  expect(await deliveryTask(c, third)).toBe(cTask);
  expect(await statusOf(c, third)).toBe("sleeping");
  expect(await markersOf(c)).toEqual([]);
  expect(prompts.filter((body) => body.includes(shaC))).toEqual([]);
  expect(posted).toEqual([]);

  // A ends: B runs its own review, exactly once, and posts it.
  state.hold = undefined;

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

  // B really ends now: exactly one end is announced for it - the one made after it ran, not the
  // joining phase's - and that end is what wakes C.
  const endsForB = endsOf(githubThreadKey(second));

  expect(endsForB).toHaveLength(1);

  state.head = shaC;

  await expect.poll(() => deliveryTask(c, third), { timeout: 10_000 }).not.toBe(cTask);

  // C reviews its own head, once, and nothing is posted twice.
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

  // The one end a `finally` cannot send: the process that would have told `owner` is gone. An abort
  // that does reach that `finally` notifies (case 3 above measures it), so the lost end is made by
  // dropping the call for the predecessor's thread only.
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

  // The pull request is on the newer head now: the waiting review is the current one, so the pass
  // this case measures ends in its post and nothing else. (A fixture still on the older head would
  // make the review stale, and a stale review is skipped without a post - which would look like the
  // extra backoff this case is about, while proving nothing.)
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

  // The crashed object cannot say whether the predecessor is live, so the waiter's own backstop
  // ask is "not yet" and registers again - and that registration's sweep sends the end while the
  // waiter is AWAKE, running this very ask.
  const live = vi
    .spyOn(Agent.prototype, "githubDeliveryLive")
    .mockRejectedValueOnce(
      new TypeError('The RPC receiver does not implement "githubDeliveryLive".'),
    );

  await new Promise((resolve) => setTimeout(resolve, JOIN_BACKOFF_FIRST_MS + 500));
  await runDurableObjectAlarm(session(waiting));

  await expect.poll(() => endsOf(githubThreadKey(first)).length, { timeout: 30_000 }).toBe(1);

  live.mockRestore();

  // That nudge cannot replace a running task, so the pass it lands in must still carry the waiter
  // on: no second backoff sleep, and the review posts now. (The same commit is a 15-minute sleep for
  // an `owner`-hosted waiter.)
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
}, 240_000);
