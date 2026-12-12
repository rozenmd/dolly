import { env } from "cloudflare:workers";
import {
  abortAllDurableObjects,
  reset,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";
import { mockFetch } from "./titles";
import { sessionObjectNameOf } from "./session-id";
import { Agent } from "../src/agent";
import {
  GitHubDeliveries,
  GitHubThreads,
  githubClaimKey,
  githubThreadKey,
} from "../src/github-inbox";
import { githubInboxName } from "../src/github-inbox-object";
import { deliveryKey, type GitHubDelivery } from "../src/github-webhook";
import { mintObjectSessionId, type PublicSessionId } from "../src/session-id";
import { ReviewHandoffs, handoffKey } from "../src/review-handoff";
import { REVIEW_INSTRUCTIONS } from "../src/review-instructions";

/**
 * Version skew around the `github` switch: for the first minutes after a deploy (and after a
 * rollback) an older `owner`, an older session object and this build talk to each other.
 *
 * Each test pairs this build with a FAKE older or newer shape at the boundary it crosses — a thread
 * record with `publicId` and no `id` as `main`'s admission reads it, an RPC to a method an older
 * object does not have (a rejection, never a deleted prototype method), a stored marker an older
 * build wrote — and pins what this build does with it. Where only reasoning about the older build is
 * possible (its code is not in this checkout), the test says so and pins the measured half: the call
 * the older code would make and what it does.
 *
 * Creations and deliveries here are real: the real `owner`, the real session object, the real
 * storage. GitHub is the mock; the fake provider answers a review's model turn where a test hands
 * one off end to end.
 */

const secret = "test-webhook-secret-at-least-32-characters";

/** A webhook body: the JSON this test sends, which the real verification parses. */
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** One review the mock captured, as the object posted it. */
type PostedReview = { number: number; body: Json };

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

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const MODEL = "gpt-6-luna";

const sha = "a".repeat(40);

/** A reviewed head's delivery: one per head, its own thread and its own session. */
function review(head = sha): Extract<GitHubDelivery, { kind: "review" }> {
  return {
    kind: "review",
    installationId: 1,
    repository: "octo/dolly",
    number: 7,
    sha: head,
    sender: "octo-owner",
  };
}

/** A `/dolly` comment's delivery: one thread per pull request, shared by its comments. */
function comment(commentId = 11): Exclude<GitHubDelivery, { kind: "review" }> {
  return {
    installationId: 1,
    repository: "octo/dolly",
    number: 7,
    commentId,
    sender: "octo-owner",
    content: "/dolly make the tests pass",
  };
}

/** The admission's own intake agent: the model a session this test starts runs on. */
const agentArg = {
  model: { provider: "openai" as const, modelId: MODEL },
  thinkingLevel: "medium" as const,
};

const owner = () => env.AGENT.getByName("owner");

const session = (publicId: PublicSessionId) => env.AGENT.getByName(sessionObjectNameOf(publicId));

/** The switch this change is gated by, on and alone: every other switch stays off. */
async function switchGitHubOn() {
  await owner().setSessionObjects(false, undefined, { github: true });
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

/** The GitHub App, its webhook profile, its account and a model, for a webhook admission. */
async function seedOwner() {
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("github:webhook", {
      secret,
      senders: ["trusted"],
      installations: [{ repository: "octo/dolly", id: 1 }],
    });
    await state.storage.put("github:accounts", ["octo"]);
    await state.storage.put("github:connected", {
      app: { id: 42, slug: "dolly-test", pem, owner: { login: "octo" } },
      repositories: ["octo/dolly"],
    });
    await state.storage.put("github:repositories", [
      { fullName: "octo/dolly", defaultBranch: "main", private: true, description: null },
    ]);
  });
}

async function sign(body: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signed = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));

  return (
    "sha256=" +
    Array.from(new Uint8Array(signed), (byte) => byte.toString(16).padStart(2, "0")).join("")
  );
}

/** The raw body of a `/dolly` comment on `octo/dolly#7`, as GitHub sends it. */
function commentPayload(commentId: number): Json {
  return {
    action: "created",
    installation: { id: 1 },
    repository: { full_name: "octo/dolly" },
    sender: { login: "trusted", type: "User" },
    issue: { number: 7, pull_request: { url: "https://api.github.com/repos/octo/dolly/pulls/7" } },
    comment: { id: commentId, body: "/dolly make the tests pass", user: { login: "trusted" } },
  };
}

/** One real webhook into `owner`, as the ingress entrypoint calls it. */
async function hook(value: Json, event = "issue_comment") {
  const body = JSON.stringify(value);
  const bytes = new TextEncoder().encode(body);

  // SAFETY: `TextEncoder` always owns an `ArrayBuffer` (never a `SharedArrayBuffer`), and the RPC
  // takes the raw bytes the signature is checked over.
  return await owner().githubWebhook(bytes.buffer as ArrayBuffer, await sign(body), event);
}

/** One thread's inbox. */
const inboxOf = (key: string) => env.GITHUB_INBOX.getByName(githubInboxName(key));

/** One alarm run, driven directly: the runtime does not fire it inside these tests. */
function runInboxAlarm(key: string) {
  return runInDurableObject(inboxOf(key), (inbox) => inbox.alarm());
}

/** The deliveries one inbox still holds, normalised the same way. */
function pendingKeysOf(key: string) {
  return runInDurableObject(inboxOf(key), async (_, state) =>
    [...(await state.storage.list({ prefix: "pending:" })).keys()]
      .map((stored) => stored.replace(/pending:\d{15}:/, "pending:<at>:"))
      .sort(),
  );
}

/** The deliveries one inbox handed over. */
function takenOf(key: string) {
  return runInDurableObject(inboxOf(key), async (_, state) =>
    [...(await state.storage.list({ prefix: "taken:" })).keys()]
      .map((stored) => stored.replace(/^taken:/, ""))
      .sort(),
  );
}

/** The GitHub hosts the webhook below reads and the reactions it leaves. */
function githubMock() {
  return mockFetch(async (url) => {
    const parsed = new URL(String(url));

    if (parsed.hostname === "api.openai.com") return Response.json({});

    if (parsed.pathname.endsWith("/installation")) return Response.json({ id: 1 });

    if (parsed.pathname === "/app")
      return Response.json({ events: ["issue_comment", "pull_request"] });

    if (parsed.pathname === "/repos/octo/dolly")
      return Response.json({ default_branch: "main", private: true });

    if (parsed.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (parsed.pathname.endsWith("/reactions")) return Response.json({ id: 1 }, { status: 201 });

    return Response.json({});
  });
}

/** The mock an object-hosted review runs on, when a test drives one end to end. */
function reviewMock(reviews: PostedReview[]) {
  return mockFetch(async (url, init) => {
    const parsed = new URL(String(url));

    if (parsed.hostname === "api.openai.com") {
      const item = {
        type: "message",
        id: "msg_skew_review",
        role: "assistant",
        status: "completed",
        content: [
          {
            type: "output_text",
            text: "Looks good to me\n\nVERDICT: verdict=approve blocking=0 findings=0 confidence=5",
            annotations: [],
          },
        ],
      };

      const events = [
        {
          type: "response.created",
          response: { id: "resp_skew_review", status: "in_progress", output: [] },
        },
        { type: "response.output_item.done", output_index: 0, item },
        {
          type: "response.completed",
          response: {
            id: "resp_skew_review",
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

    if (parsed.pathname === "/app")
      return Response.json({
        id: 42,
        slug: "dolly-test",
        permissions: { issues: "write", pull_requests: "write", contents: "read" },
        events: ["issue_comment", "pull_request"],
      });

    if (parsed.pathname.endsWith("/installation")) return Response.json({ id: 1 });

    if (parsed.pathname === "/repos/octo/dolly")
      return Response.json({ default_branch: "main", private: true });

    if (parsed.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (parsed.pathname === "/repos/octo/dolly/pulls/7")
      return Response.json({
        state: "open",
        head: { sha, ref: "feature", repo: { full_name: "octo/dolly" } },
      });

    if (parsed.pathname === "/repos/octo/dolly/pulls/7/files")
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
              headRefOid: sha,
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

    const post = parsed.pathname.match(/^\/repos\/octo\/dolly\/pulls\/(\d+)\/reviews$/);

    if (post) {
      if (init?.method === "GET") return Response.json([]);

      // SAFETY: this is the mock's own request body, whose JSON is the review GitHub receives.
      reviews.push({ number: Number(post[1]), body: JSON.parse(String(init?.body)) as Json });

      return Response.json({ id: 1 });
    }

    if (parsed.pathname.endsWith("/reactions")) return Response.json({ id: 1 }, { status: 201 });

    throw new Error(`Unexpected request to ${String(url)}`);
  });
}

/** One session through the real creation path: its public id. */
async function created(delivery: GitHubDelivery): Promise<PublicSessionId> {
  await switchGitHubOn();

  const answered = await runInDurableObject(owner(), (agent) =>
    agent["createGitHubSession"](delivery, agentArg),
  );

  if ("error" in answered) throw new Error(`owner refused the GitHub creation: ${answered.error}`);

  return answered.publicId;
}

/** The thread records `owner` has. */
function threadsOf() {
  return runInDurableObject(owner(), (agent) =>
    agent["harness"].snapshot(GitHubThreads, BACKGROUND_CONTEXT),
  );
}

/** The deliveries one session object has taken. */
function deliveriesOf(publicId: PublicSessionId) {
  return runInDurableObject(session(publicId), (agent) =>
    agent["harness"]
      .snapshot(GitHubDeliveries, BACKGROUND_CONTEXT)
      .then((state) => state?.deliveries),
  );
}

/** Every conversation one object hosts. */
function conversationsOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const page = await agent["harness"].commit(
      (tx) => tx.scanConversations({}, 10),
      BACKGROUND_CONTEXT,
    );

    return page.items.map((record) => String(record.id));
  });
}

/** One task's record, as the object that owns it stored it. */
function taskOf(publicId: PublicSessionId, id: number) {
  return runInDurableObject(session(publicId), (agent) =>
    // SAFETY: a delivery's receipt in `GitHubDeliveries` is the task id its commit returned, which
    // is what the object's own `tx.task` looks up.
    agent["harness"].commit((tx) => tx.task(id as TaskId<null>), BACKGROUND_CONTEXT),
  );
}

beforeEach(async () => {
  await reset();
  await connectOpenAI();
  await seedOwner();
  githubMock();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await vi.useRealTimers();
  await abortAllDurableObjects();
});

it("rollback: this build writes `publicId` with no `id`, and main's admission cannot read it", async () => {
  const delivery = comment();

  // The record this build writes for an object-hosted thread: the session's public id, no
  // conversation. `id` is what every build before this PR wrote, and what main's `admitGitHub` reads.
  const publicId = await created(delivery);

  expect((await threadsOf())?.threads[githubThreadKey(delivery)]).toEqual({
    publicId,
    events: {},
  });

  // This build reads its own record: the webhook hands the delivery to the thread's inbox, whose
  // drain delivers it to the session the record names - no new session, conversation or thread.
  expect(await hook(commentPayload(11))).toMatchObject({ status: 202 });
  await runInboxAlarm(githubThreadKey(delivery));

  expect((await threadsOf())?.threads[githubThreadKey(delivery)]).toEqual({ publicId, events: {} });
  expect(await conversationsOf(sessionObjectNameOf(publicId))).toHaveLength(1);
  expect(await takenOf(githubThreadKey(delivery))).toEqual([deliveryKey(delivery)]);

  // What main's admission would do with that record, pinned as far as this checkout can measure it:
  // main passes `thread.id` (undefined here) to `tx.createTask` exactly as below, so its admission
  // commit throws — the measured half of the reasoning that follows.
  await expect(
    runInDurableObject(owner(), (agent) =>
      agent["harness"].commit(
        (tx) =>
          tx.createTask(agent["githubTask"], delivery, {
            // This is main's own expression for a record with no conversation: the value it passes
            // when it reads `publicId` and no `id`.
            conversationId: undefined,
            ownership: { kind: "conversation" },
            background: true,
          }),
        BACKGROUND_CONTEXT,
      ),
    ),
  ).rejects.toThrow();

  // REASONING, not measured: main's `admitGitHub` (git show origin/main:src/github-inbox.ts) finds
  // the record, answers `created: false`, finds no receipt, creates no conversation, and reaches
  // that same `createTask` with `conversationId: undefined`. Its commit fails, the admission reports
  // an `OperationError`, and the ingress's own catch answers 503 for every delivery to the thread
  // while the older build serves it. A redelivery whose receipt main had written would instead
  // answer 202 with `id: "undefined"` and no conversation. Either way a rolled-back build cannot
  // deliver to such a thread: only this build answers it, which is why the switch must not be turned
  // on and rolled back while object-hosted threads are live.
}, 60_000);

it("an older object without githubDeliver: the webhook still answers 202 and the inbox retries once it does", async () => {
  await switchGitHubOn();

  const delivery = comment(11);
  const key = githubThreadKey(delivery);

  // The shape an older session object has: the method is not there at all. Rejecting the call is
  // how that crosses an RPC boundary; the prototype is untouched.
  const deliver = vi
    .spyOn(Agent.prototype, "githubDeliver")
    .mockRejectedValueOnce(new TypeError('The RPC receiver does not implement "githubDeliver".'));

  // An answer this build can rely on, even though no session took the delivery yet: the inbox holds
  // it, so the webhook has nothing to retry and GitHub is told 202, not 503.
  expect(await hook(commentPayload(11))).toEqual({ status: 202 });

  await runInboxAlarm(key);

  // The creation itself did happen once, and the failed delivery left no receipt: the thread record
  // names the session, the object holds no delivery record, and the inbox still holds the delivery.
  const recorded = (await threadsOf())?.threads[key];

  expect(recorded?.publicId).toBeDefined();

  // SAFETY: the creation above named a public id, and the record was read back from `owner`.
  const publicId = recorded?.publicId as PublicSessionId;

  expect(recorded?.events).toEqual({});
  expect(await deliveriesOf(publicId)).toBeUndefined();
  expect(await conversationsOf(sessionObjectNameOf(publicId))).toHaveLength(1);
  expect(await pendingKeysOf(key)).toEqual([`pending:<at>:${deliveryKey(delivery)}`]);
  expect(await takenOf(key)).toEqual([]);

  // The retry, with the method back: one delivery, one task, and the same single session.
  deliver.mockRestore();
  await runInboxAlarm(key);

  const deliveries = await deliveriesOf(publicId);

  expect(Object.keys(deliveries ?? {})).toEqual([deliveryKey(delivery)]);
  expect(await pendingKeysOf(key)).toEqual([]);
  expect(await takenOf(key)).toEqual([deliveryKey(delivery)]);
  expect((await threadsOf())?.threads[key]?.events).toEqual({});
  expect(await conversationsOf(sessionObjectNameOf(publicId))).toHaveLength(1);
}, 60_000);

it("an older object without githubDeliveryLive: the join waits, then proceeds once it answers", async () => {
  const previous = review("e".repeat(40));
  const next = review("f".repeat(40));
  const previousId = mintObjectSessionId();
  const nextId = mintObjectSessionId();

  // `owner`'s records: the previous review lives in an object and was delivered; the next review's
  // record names it as its predecessor.
  await runInDurableObject(inboxOf(githubThreadKey(previous)), (_, state) =>
    state.storage.put({
      "inbox:thread": githubThreadKey(previous),
      [`seen:${deliveryKey(previous)}`]: 1,
      [`taken:${deliveryKey(previous)}`]: 1,
    }),
  );

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);

      state.threads[githubThreadKey(previous)] = {
        publicId: previousId,
        // SAFETY: a taken delivery's receipt is a task id, a number.
        events: { [deliveryKey(previous)]: 1 as TaskId<null> },
        at: 1,
      };
      state.threads[githubThreadKey(next)] = {
        publicId: nextId,
        events: {},
        at: 2,
        previous: githubThreadKey(previous),
      };
    }, BACKGROUND_CONTEXT),
  );

  const live = vi
    .spyOn(Agent.prototype, "githubDeliveryLive")
    .mockRejectedValueOnce(
      new TypeError('The RPC receiver does not implement "githubDeliveryLive".'),
    );

  // An object that cannot answer is "not yet": a review that has not run must never be overtaken.
  expect(await owner().githubPrompt(nextId, next)).toEqual({ notYet: true });

  // With the method back the object answers, and this build proceeds past the join: no automation is
  // enabled here, so the review is skipped rather than run — the difference that proves it moved on.
  live.mockRestore();

  expect(await owner().githubPrompt(nextId, next)).toEqual({ skip: "disabled" });
}, 30_000);

it("a review whose object cannot ask for its prompt does not run, and runs on the retry", async () => {
  expect(
    await owner().automationCreate({
      name: "Review pull requests",
      prompt: REVIEW_INSTRUCTIONS,
      event: "pull_request",
    }),
  ).not.toHaveProperty("error");

  const delivery = review();
  const publicId = await created(delivery);
  const reviews: PostedReview[] = [];

  reviewMock(reviews);

  // The older `owner` has no `githubPrompt`: the object's ask rejects exactly as an older build's
  // RPC does. The allowlist and checkout are real (the creation began them above).
  const prompt = vi
    .spyOn(Agent.prototype, "githubPrompt")
    .mockRejectedValueOnce(new TypeError('The RPC receiver does not implement "githubPrompt".'));

  const stub = session(publicId);

  expect(await stub.githubDeliver(delivery)).toEqual({ task: expect.any(String) });

  const taskId = Number(((await deliveriesOf(publicId)) ?? {})[deliveryKey(delivery)]?.task);

  // The task waits for `owner` instead of running a review without its prompt: no turn, no post.
  await expect
    .poll(async () => (await taskOf(publicId, taskId))?.state.status, { timeout: 15_000 })
    .toBe("sleeping");

  expect(reviews).toEqual([]);
  expect(await deliveriesOf(publicId)).toHaveProperty(deliveryKey(delivery));
  expect(prompt).toHaveBeenCalledTimes(1);

  // The retry, with the method back: the same delivery runs and posts exactly one review.
  prompt.mockRestore();
  await runDurableObjectAlarm(stub);

  await expect.poll(() => reviews.length, { timeout: 30_000 }).toBe(1);
  expect(reviews[0]).toMatchObject({ number: 7 });
}, 90_000);

it("a review handed off to an older owner keeps its post and records no round", async () => {
  expect(
    await owner().automationCreate({
      name: "Review pull requests",
      prompt: REVIEW_INSTRUCTIONS,
      event: "pull_request",
    }),
  ).not.toHaveProperty("error");

  const delivery = review();
  const publicId = await created(delivery);
  const reviews: PostedReview[] = [];

  reviewMock(reviews);

  // The older `owner` has no `githubHandoff`: the review still runs and posts; only the hand-off —
  // what the review's findings do next — cannot happen.
  const handoff = vi
    .spyOn(Agent.prototype, "githubHandoff")
    .mockRejectedValueOnce(new TypeError('The RPC receiver does not implement "githubHandoff".'));

  const stub = session(publicId);

  expect(await stub.githubDeliver(delivery)).toEqual({ task: expect.any(String) });

  await expect.poll(() => reviews.length, { timeout: 30_000 }).toBe(1);
  await expect
    .poll(
      async () => {
        const task = await deliveriesOf(publicId);
        const id = Number(task?.[deliveryKey(delivery)]?.task);

        return (await taskOf(publicId, id))?.state.status;
      },
      { timeout: 30_000 },
    )
    .toBe("terminal");

  expect(handoff).toHaveBeenCalledTimes(1);

  const recorded = await runInDurableObject(owner(), (agent) =>
    agent["harness"].snapshot(ReviewHandoffs, BACKGROUND_CONTEXT),
  );

  // The review's post is not a hand-off: no round and no last review were recorded in `owner`.
  expect(recorded?.pulls[handoffKey(delivery.repository, delivery.number)]).toBeUndefined();
}, 90_000);

it("an older owner without githubReviewEnded still ends the review, and the wake is best effort", async () => {
  expect(
    await owner().automationCreate({
      name: "Review pull requests",
      prompt: REVIEW_INSTRUCTIONS,
      event: "pull_request",
    }),
  ).not.toHaveProperty("error");

  const delivery = review();
  const publicId = await created(delivery);
  const reviews: PostedReview[] = [];

  reviewMock(reviews);

  // The older `owner` has no `githubReviewEnded`: the wake a review's own object sends when it ends
  // is a rejected RPC. It is best effort - the task ends on its own, and the next review's join has
  // its own slow sleep as the backstop.
  const ended = vi
    .spyOn(Agent.prototype, "githubReviewEnded")
    .mockRejectedValue(new TypeError('The RPC receiver does not implement "githubReviewEnded".'));

  const stub = session(publicId);

  expect(await stub.githubDeliver(delivery)).toEqual({ task: expect.any(String) });

  await expect.poll(() => reviews.length, { timeout: 30_000 }).toBe(1);
  await expect
    .poll(
      async () => {
        const task = Number((await deliveriesOf(publicId))?.[deliveryKey(delivery)]?.task);

        return (await taskOf(publicId, task))?.state.status;
      },
      { timeout: 30_000 },
    )
    .toBe("terminal");

  expect(ended).toHaveBeenCalled();

  // The call was marked before it was made, once, so the object's own end-of-run sweep does not ask
  // the older owner again: one attempt, no retry loop against a method that cannot exist.
  expect(
    await runInDurableObject(stub, (_, state) =>
      state.storage.get(`github-notified:${deliveryKey(delivery)}`),
    ),
  ).toBeGreaterThan(0);
  expect(Object.keys((await deliveriesOf(publicId)) ?? {})).toEqual([deliveryKey(delivery)]);
}, 90_000);

it("older stored shapes are read as what they are, not guessed at", async () => {
  // (1) A creation marker without `startedOn`: the shape a build before that field wrote. A first
  // delivery on main's own path (the switch off) dies at its adoption, leaving exactly that marker,
  // and the repair finishes it.
  const delivery = comment(11);
  const key = githubThreadKey(delivery);

  await switchGitHubOn();

  // The creation the inbox runs, with its adoption refused: the marker stays, exactly as an older
  // build's would, and this build's repair finishes it.
  vi.spyOn(Agent.prototype, "adopt").mockResolvedValueOnce({ error: "the object was wedged" });

  expect(
    await runInDurableObject(owner(), (agent) => agent["githubCreateFor"](key, delivery)),
  ).toMatchObject({ error: expect.any(String) });

  const marker = githubClaimKey(key, deliveryKey(delivery));

  const stored = await runInDurableObject(owner(), (_, state) =>
    state.storage.get<{ startedOn?: unknown; publicId: string }>(marker),
  );

  expect(stored).toBeDefined();

  // The field an older build did not write: the shape this build must still read.
  if (stored?.startedOn !== undefined) {
    const { startedOn: _older, ...older } = stored;

    await runInDurableObject(owner(), (_, state) => state.storage.put(marker, older));
  }

  expect(
    await runInDurableObject(owner(), (_, state) =>
      state.storage.get<{ startedOn?: unknown }>(marker),
    ),
  ).not.toHaveProperty("startedOn");

  await runInDurableObject(owner(), (agent) => agent["repairWebCreations"]());

  expect(
    await runInDurableObject(owner(), (_, state) => state.storage.get(marker)),
  ).toBeUndefined();

  const createdId = (await threadsOf())?.threads[githubThreadKey(delivery)]?.publicId;

  expect(createdId).toBeDefined();

  // SAFETY: the creation above named a public id, and the record was read back from `owner`.
  const adopted = await runInDurableObject(session(createdId as PublicSessionId), (_, state) =>
    state.storage.get("session-home:adopted"),
  );

  expect(adopted).toMatchObject({ begun: true });
  expect(adopted).not.toHaveProperty("startedOn");

  await switchGitHubOn();

  // (2) A thread record without `at` or `previous`: a review this build admits next is ordered from
  // `latestReview`, the records that existed before those fields — here, none — so it gets `at` and
  // no predecessor, and the older record is left exactly as it was.
  const older = review("c".repeat(40));
  const olderId = mintObjectSessionId();

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);

      state.threads[githubThreadKey(older)] = {
        publicId: olderId,
        // SAFETY: a seeded older record's receipt is a task id, a number.
        events: { [deliveryKey(older)]: 1 as TaskId<null> },
      };
    }, BACKGROUND_CONTEXT),
  );

  const newer = review("d".repeat(40));

  const newerKey = githubThreadKey(newer);

  expect(await inboxOf(newerKey).accept(newerKey, newer)).toEqual({
    accepted: true,
    duplicate: false,
  });

  await runInboxAlarm(newerKey);

  const records = (await threadsOf())?.threads ?? {};

  expect(records[githubThreadKey(older)]).toEqual({
    publicId: olderId,
    events: { [deliveryKey(older)]: 1 },
  });
  expect(records[githubThreadKey(newer)]).toMatchObject({
    at: expect.any(Number),
  });
  expect(records[githubThreadKey(newer)]).not.toHaveProperty("previous");
  expect(records[githubThreadKey(newer)]).not.toHaveProperty("after");
}, 60_000);

it("an inbox record and an answer of an unknown shape are logged, left, and lose nothing", async () => {
  const delivery = comment(11);
  const publicId = await created(delivery);
  const key = githubThreadKey(delivery);

  // A newer build's pending record, sorted after this build's own: it cannot be read, so it is left
  // exactly as it is and logged once, while the readable delivery before it still goes.
  const unknown = `pending:${"9".repeat(15)}:unknown`;

  await runInDurableObject(inboxOf(key), (_, state) =>
    state.storage.put({
      [`seen:${deliveryKey(delivery)}`]: 1,
      [`pending:${"1".repeat(15)}:${deliveryKey(delivery)}`]: { thread: key, delivery, at: 1 },
      [unknown]: { newer: { owner: "a build after this one" } },
    }),
  );

  const warn = vi.spyOn(console, "warn");

  await runInboxAlarm(key);
  await runInboxAlarm(key);

  // The readable one was taken exactly once; the unknown record is byte for byte where it was, and
  // the log names it once even though every alarm run meets it again.
  expect(Object.keys((await deliveriesOf(publicId)) ?? {})).toEqual([deliveryKey(delivery)]);
  expect(await runInDurableObject(inboxOf(key), (_, state) => state.storage.get(unknown))).toEqual({
    newer: { owner: "a build after this one" },
  });
  expect(warn.mock.calls.filter((call) => call[0] === "github_inbox_unreadable")).toHaveLength(1);

  // An answer this build cannot read is the other side of the same rule: the delivery is kept, the
  // refusal is logged, and the next alarm with a readable answer takes it - exactly once.
  const later = comment(12);

  expect(await inboxOf(key).accept(key, later)).toEqual({ accepted: true, duplicate: false });

  // SAFETY: an answer a later build writes is exactly a shape this one cannot read.
  const unreadable = { mystery: true } as never;

  const host = vi.spyOn(Agent.prototype, "githubThreadHost").mockResolvedValueOnce(unreadable);

  await runInboxAlarm(key);

  // The unreadable record is still there beside it: kept, not lost, and never delivered.
  expect(await pendingKeysOf(key)).toEqual([
    `pending:<at>:${deliveryKey(later)}`,
    "pending:<at>:unknown",
  ]);
  expect(
    warn.mock.calls.filter((call) => call[0] === "github_inbox_host_refused").length,
  ).toBeGreaterThan(0);

  host.mockRestore();
  await runInboxAlarm(key);

  expect(Object.keys((await deliveriesOf(publicId)) ?? {}).sort()).toEqual(
    [deliveryKey(delivery), deliveryKey(later)].sort(),
  );
  expect(await pendingKeysOf(key)).toEqual(["pending:<at>:unknown"]);
  expect(await takenOf(key)).toEqual([deliveryKey(later), deliveryKey(delivery)].sort());
}, 60_000);

it("an older owner delivers straight to the object, as it did before the inbox: one task, once", async () => {
  const delivery = comment(11);
  const publicId = await created(delivery);
  const stub = session(publicId);

  // No inbox is involved: this is the call main's `admitGitHubObject` made to a session object, and
  // the object this build runs still takes it.
  const first = await stub.githubDeliver(delivery);

  expect(first).toEqual({ task: expect.any(String) });

  // Main's own redelivery (a webhook GitHub retried) is the same task, not a second one.
  expect(await stub.githubDeliver(delivery)).toEqual(first);
  expect(Object.keys((await deliveriesOf(publicId)) ?? {})).toEqual([deliveryKey(delivery)]);
  expect(await conversationsOf(sessionObjectNameOf(publicId))).toHaveLength(1);
}, 60_000);

it("the review join slows after 1,440 asks, logs its slow event, and never ends itself", async () => {
  const delivery = review("1".repeat(40));
  const publicId = await created(delivery);
  const stub = session(publicId);

  // The previous review of this pull request never ends: `owner` keeps answering "not yet".
  const prompt = vi.spyOn(Agent.prototype, "githubPrompt").mockResolvedValue({ notYet: true });

  expect(await stub.githubDeliver(delivery)).toEqual({ task: expect.any(String) });

  // A simulated clock drives the join's own sleeps, hundreds of them, without waiting days.
  vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });

  const sleeps: { until: number; attempts: number; slow: boolean }[] = [];
  const commits: unknown[] = [];

  const task = {
    input: delivery,
    // SAFETY: the phase only carries the id through to `conversation`, which the fake answers.
    conversationId: 1 as ConversationId,
    state: { checkpoint: { phase: "deliver" as const } },
  };

  const warn = vi.spyOn(console, "warn");
  const error = vi.spyOn(console, "error");
  const info = vi.spyOn(console, "info");
  const log = vi.spyOn(console, "log");

  await runInDurableObject(stub, async (agent) => {
    // SAFETY: the phase only reads `conversationId`, `input` and the checkpoint, and only calls the
    // four runtime members below; `conversation` answers as the object's own would, and is not
    // reached while the join waits. The rest-phase signature is cast away to call it directly.
    const run = agent["sessionGithubTask"].definition.phases.deliver as (
      ...args: unknown[]
    ) => Promise<void>;

    const runtime = {
      commit: async (work: () => void) => {
        commits.push(await work());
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

    // Bounded on purpose: the join never ends itself, so the loop ends where the assertions begin.
    for (let attempt = 0; attempt < 1_442; attempt += 1)
      await run(task, runtime, BACKGROUND_CONTEXT);
  });

  // 1,440 fast asks (5 s doubling to a 60 s ceiling), then the 5-minute ceiling, and no terminal
  // commit at all: the delivery ends when the previous review ends, the automation is off, or the
  // head moved on - never because the join ran out of patience.
  expect(commits).toEqual([]);
  expect(sleeps).toHaveLength(1_442);
  expect(sleeps.at(-4)!.attempts).toBe(1_439);
  expect(sleeps.at(-4)!.slow).toBe(false);
  expect(sleeps.at(-3)!.attempts).toBe(1_440);
  expect(sleeps.at(-3)!.until - sleeps.at(-4)!.until).toBe(60_000);
  expect(sleeps.at(-2)).toMatchObject({ attempts: 1_441, slow: true });
  expect(sleeps.at(-2)!.until - sleeps.at(-3)!.until).toBe(300_000);
  expect(sleeps.at(-1)).toMatchObject({ attempts: 1_442, slow: true });
  expect(sleeps.at(-1)!.until - sleeps.at(-2)!.until).toBe(300_000);

  vi.useRealTimers();

  const logged = [warn, error, info, log].flatMap((spy) =>
    spy.mock.calls.flatMap((call) => {
      const text = JSON.stringify(call);

      if (!text.includes("github_review_join_slow")) return [];

      // Effect's logger prints one event through two fibers; the event is what is counted, so the
      // fiber id is normalised away.
      return [text.replace(/\(#\d+\)/, "(#fiber)")];
    }),
  );

  // The event is one: same fields, same ceiling. Under this direct harness the phase logs it once
  // per slow sleep (two here), so the pin is the event, not the line count; a different slow log —
  // another event, another ceiling — still fails.
  const events = logged.map((line) => line.replace(/\d\d:\d\d:\d\d\.\d\d\d/, "<time>"));

  expect(new Set(events).size).toBe(1);
  expect(logged.every((line) => line.includes("300000"))).toBe(true);
  expect(logged.length).toBeLessThanOrEqual(sleeps.filter((sleep) => sleep.slow).length);

  // The next head is still reviewed: a new review of the same pull request is admitted and gets its
  // own thread and delivery.
  prompt.mockRestore();

  const next = review();
  const nextKey = githubThreadKey(next);

  // Admitted as the inbox admits it: this head is a new thread, so its session is created and the
  // delivery taken, once.
  expect(await inboxOf(nextKey).accept(nextKey, next)).toEqual({
    accepted: true,
    duplicate: false,
  });
  await runInboxAlarm(nextKey);

  const thread = (await threadsOf())?.threads[nextKey];

  expect(thread).toMatchObject({ publicId: expect.any(String) });

  // SAFETY: the creation above named a public id, and the record was read back from `owner`.
  const nextPublicId = thread?.publicId as PublicSessionId;

  expect(await deliveriesOf(nextPublicId)).toMatchObject({
    [deliveryKey(next)]: { task: expect.any(Number) },
  });
}, 90_000);
