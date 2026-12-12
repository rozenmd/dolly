import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject } from "cloudflare:test";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { sessionObjectNameOf } from "./session-id";
import { Agent } from "../src/agent";
import { mintObjectSessionId, type PublicSessionId } from "../src/session-id";
import { sessionOriginKey, sessionOriginRecord } from "../src/session-origin";
import { homeKey } from "../src/session-home";
import {
  GitHubDeliveries,
  GitHubThreads,
  githubThreadKey,
  previousReviewOf,
  REMOTE_HANDOFF_ATTEMPTS,
} from "../src/github-inbox";
import { GitHubInbox, githubInboxName } from "../src/github-inbox-object";
import { deliveryKey, type GitHubDelivery } from "../src/github-webhook";
import { handoffKey, ReviewHandoffs } from "../src/review-handoff";
import { sessionObjectName } from "../src/session-id";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";

function review(sha = "a".repeat(40)): Extract<GitHubDelivery, { kind: "review" }> {
  return {
    kind: "review",
    installationId: 1,
    repository: "octo/app",
    number: 7,
    sha,
    sender: "octo-owner",
  };
}

function comment(commentId = 11): Exclude<GitHubDelivery, { kind: "review" }> {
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

async function recordThread(delivery: GitHubDelivery, publicId: PublicSessionId) {
  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);

      state.threads[githubThreadKey(delivery)] = { publicId, events: {} };
    }, BACKGROUND_CONTEXT),
  );
}

async function recordHome(publicId: PublicSessionId) {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(publicId)]: sessionObjectNameOf(publicId),
      [sessionOriginKey(publicId)]: sessionOriginRecord({
        kind: "github",
        review: false,
        at: Date.now(),
      }),
      "homes:any": true,
    }),
  );
}

function handoffsOf(repository: string, number: number) {
  return runInDurableObject(owner(), (agent) =>
    agent["harness"]
      .snapshot(ReviewHandoffs, BACKGROUND_CONTEXT)
      .then((state) => state?.pulls[handoffKey(repository, number)]),
  );
}

function threadOf(delivery: GitHubDelivery) {
  return runInDurableObject(owner(), (agent) =>
    agent["harness"]
      .snapshot(GitHubThreads, BACKGROUND_CONTEXT)
      .then((state) => state?.threads[githubThreadKey(delivery)]),
  );
}

const inboxOf = (key: string) => env.GITHUB_INBOX.getByName(githubInboxName(key));

async function createdThread(delivery: GitHubDelivery): Promise<PublicSessionId> {
  await owner().setSessionObjects(false, undefined, { github: true });

  const answered = await runInDurableObject(owner(), (agent) =>
    agent["createGitHubSession"](delivery, {
      model: { provider: "openai" as const, modelId: "gpt-6-luna" },
      thinkingLevel: "medium" as const,
    }),
  );

  if ("error" in answered) throw new Error(`owner refused the GitHub creation: ${answered.error}`);

  return answered.publicId;
}

function holdInboxAlarm() {
  const real = GitHubInbox.prototype.alarm;

  vi.spyOn(GitHubInbox.prototype, "alarm").mockResolvedValue(undefined);

  return {
    drain: (stub: DurableObjectStub<GitHubInbox>) =>
      runInDurableObject(stub, (inbox) => real.call(inbox)),
  };
}

function previousLive(thread: string) {
  return runInDurableObject(owner(), (agent) => {
    const ask = agent["githubHandoffDeps"].previousLive;

    if (ask === undefined) throw new Error("owner has no previous-review join");

    return Effect.runPromise(ask(thread));
  });
}

function deliveryLive(publicId: PublicSessionId, delivery: GitHubDelivery) {
  return env.AGENT.getByName(sessionObjectName(publicId)).githubDeliveryLive(deliveryKey(delivery));
}

beforeEach(async () => {
  await reset();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("answers a comment's prompt to the session its thread records, and nothing else", async () => {
  const delivery = comment();
  const session = mintObjectSessionId();

  await recordHome(session);
  await recordThread(delivery, session);

  expect(await owner().githubPrompt(session, delivery)).toEqual({
    content: expect.stringContaining("/dolly make the tests pass"),
    requestId: `github:comment:${delivery.commentId}`,
  });

  const other = mintObjectSessionId();

  await recordHome(other);

  expect(await owner().githubPrompt(other, delivery)).toEqual({
    error: `${other} is not the session of this GitHub thread.`,
  });
});

it("skips a review whose automation is off, as main's own deliver phase does", async () => {
  const delivery = review();
  const session = mintObjectSessionId();

  await recordHome(session);
  await recordThread(delivery, session);

  expect(await owner().githubPrompt(session, delivery)).toEqual({ skip: "disabled" });

  expect(await owner().githubPrompt(mintObjectSessionId(), review("b".repeat(40)))).toEqual({
    error: expect.stringContaining("is not the session of this GitHub thread."),
  });
});

it("waits for the previous review of the pull request while its own object still runs it", async () => {
  const previous = review("a".repeat(40));
  const current = review("b".repeat(40));

  const previousSession = mintObjectSessionId();
  const currentSession = mintObjectSessionId();

  await recordHome(currentSession);
  await recordThread(current, currentSession);

  const previousObject = env.AGENT.getByName(sessionObjectName(previousSession));

  let delivery: TaskId<null> | undefined;

  await runInDurableObject(previousObject, (agent) =>
    agent["harness"].commit(async (tx) => {
      const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });

      const task = await tx.createTask(agent["sessionGithubTask"], previous, {
        conversationId: conversation.id,
        ownership: { kind: "conversation" },
        background: true,
      });

      const state = await tx.doc(GitHubDeliveries);

      state.deliveries[deliveryKey(previous)] = { task, at: Date.now() };
      delivery = task;
    }, BACKGROUND_CONTEXT),
  );

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);

      state.threads[githubThreadKey(previous)] = {
        publicId: previousSession,
        // SAFETY: this object's own receipt, a task id `owner` writes into its thread record.
        events: { [deliveryKey(previous)]: 1 as TaskId<null> },
        at: Date.now() - 1_000,
      };
      state.threads[githubThreadKey(current)] = {
        publicId: currentSession,
        events: {},
        at: Date.now(),
        previous: githubThreadKey(previous),
      };
    }, BACKGROUND_CONTEXT),
  );

  expect(await owner().githubPrompt(currentSession, current)).toEqual({ notYet: true });

  if (delivery === undefined) throw new Error("the previous review's delivery was not recorded");

  const running = delivery;

  await runInDurableObject(previousObject, (agent) =>
    agent["harness"].abortTask(running, BACKGROUND_CONTEXT),
  );

  await expect
    .poll(() => previousObject.githubDeliveryLive(deliveryKey(previous)), { timeout: 40_000 })
    .toEqual({ live: false });

  expect(await owner().githubPrompt(currentSession, current)).toEqual({ skip: "disabled" });
}, 120_000);

it("waits when the previous review's object cannot answer, and proceeds once it can", async () => {
  const previous = review("c".repeat(40));
  const current = review("d".repeat(40));

  const previousSession = mintObjectSessionId();
  const currentSession = mintObjectSessionId();

  await recordHome(currentSession);
  await recordThread(current, currentSession);

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);

      state.threads[githubThreadKey(previous)] = {
        publicId: previousSession,
        // SAFETY: the receipt `owner` writes for a taken delivery is a task id, a number.
        events: { [deliveryKey(previous)]: 1 as TaskId<null> },
        at: Date.now() - 1_000,
      };
      state.threads[githubThreadKey(current)] = {
        publicId: currentSession,
        events: {},
        at: Date.now(),
        previous: githubThreadKey(previous),
      };
    }, BACKGROUND_CONTEXT),
  );

  const silent = vi
    .spyOn(Agent.prototype, "githubDeliveryLive")
    .mockRejectedValue(new Error("The RPC receiver does not implement the method"));

  expect(await owner().githubPrompt(currentSession, current)).toEqual({ notYet: true });

  silent.mockRestore();

  expect(await owner().githubPrompt(currentSession, current)).toEqual({ skip: "disabled" });
});

it("retries a hand-off whose delivery failed, and never reports a lost one as done", async () => {
  const delivery = review();
  const session = mintObjectSessionId();
  const opener = mintObjectSessionId();

  await recordHome(session);
  await recordThread(delivery, session);

  const context = (sha: string) => ({
    title: "Feature",
    author: "trusted",
    body: "",
    baseRef: "main",
    self: "dolly-test[bot]",
    discussion: [],
    threads: [],
    reviews: [
      {
        id: 1,
        author: "dolly-test[bot]",
        trusted: true,
        state: "CHANGES_REQUESTED",
        body: "This is wrong",
        commit: sha,
      },
    ],
  });

  let attempts = 0;
  const sent: { publicId: string; requestId: string }[] = [];

  await runInDurableObject(owner(), (agent) => {
    const deps = agent["githubHandoffDeps"];

    deps.reviewer = () => Effect.succeed({ prompt: "Review it" });
    deps.head = (review) =>
      Effect.succeed({
        open: true,
        sha: review.sha,
        ref: "feature",
        repository: review.repository,
      });
    deps.pull = (review) => Effect.succeed(context(review.sha));
    deps.owner = async () => ({ kind: "remote" as const, publicId: opener });
    deps.remote = async (publicId, message) => {
      attempts += 1;
      sent.push({ publicId, requestId: message.requestId });

      return attempts === 1
        ? { ok: false as const, error: "The object reset before it admitted the message" }
        : { ok: true as const };
    };
  });

  expect(
    await owner().githubHandoff(session, delivery, { blocking: 1, findings: 1, confidence: 2 }),
  ).toEqual({ ok: true });

  expect(attempts).toBe(2);
  expect(sent[0]).toEqual(sent[1]);
  expect(await handoffsOf("octo/app", 7)).toMatchObject({ rounds: 1, lastSha: delivery.sha });

  const next = review("f".repeat(40));

  await recordThread(next, session);

  let failed = 0;

  await runInDurableObject(owner(), (agent) => {
    agent["githubHandoffDeps"].remote = async () => {
      failed += 1;

      return { ok: false as const, error: "down" };
    };

    agent["githubHandoffDeps"].owner = async () => ({ kind: "remote" as const, publicId: opener });
  });

  expect(
    await owner().githubHandoff(session, next, { blocking: 1, findings: 1, confidence: 2 }),
  ).toEqual({ ok: true });
  expect(failed).toBe(REMOTE_HANDOFF_ATTEMPTS);
  expect(await handoffsOf("octo/app", 7)).toMatchObject({
    rounds: 1,
    lastSha: delivery.sha,
  });
});

it("orders reviews of one pull request across both kinds of host", () => {
  // SAFETY: task and conversation ids are numbers at runtime; these fixtures only order records.
  const task = 7 as TaskId<null>;
  // SAFETY: as above.
  const conversation = 5 as ConversationId;

  const hosted = "review:octo/app#7@" + "a".repeat(40);
  const inObject = "review:octo/app#7@" + "b".repeat(40);

  expect(
    previousReviewOf(
      { [hosted]: { id: conversation, events: { "review:aaaa": task }, at: 100 } },
      undefined,
      "octo/app#7",
    ),
  ).toEqual({ after: 7 });

  expect(
    previousReviewOf(
      { [inObject]: { publicId: "aaaaaaaaaaaaaaaa", events: {}, at: 100 } },
      undefined,
      "octo/app#7",
    ),
  ).toEqual({ previous: inObject });

  expect(
    previousReviewOf(
      {
        [hosted]: { id: conversation, events: { "review:aaaa": task }, at: 100 },
        [inObject]: { publicId: "aaaaaaaaaaaaaaaa", events: {}, at: 200 },
      },
      undefined,
      "octo/app#7",
    ),
  ).toEqual({ previous: inObject });

  expect(
    previousReviewOf(
      {
        [hosted]: { id: conversation, events: { "review:aaaa": task }, at: 200 },
        [inObject]: { publicId: "aaaaaaaaaaaaaaaa", events: {}, at: 100 },
      },
      undefined,
      "octo/app#7",
    ),
  ).toEqual({ after: 7 });

  expect(previousReviewOf({}, { "octo/app#7": task }, "octo/app#7")).toEqual({ after: task });

  expect(
    previousReviewOf(
      { [inObject]: { publicId: "aaaaaaaaaaaaaaaa", events: {}, at: 200 } },
      undefined,
      "octo/app#7",
      inObject,
    ),
  ).toEqual({});
});

it("says a review in its own object is still coming while its inbox still holds it", async () => {
  const previous = review("e".repeat(40));

  const previousSession = await createdThread(previous);

  expect(await threadOf(previous)).toMatchObject({ publicId: previousSession, events: {} });

  holdInboxAlarm();

  expect(
    await inboxOf(githubThreadKey(previous)).accept(githubThreadKey(previous), previous),
  ).toEqual({ accepted: true, duplicate: false });

  expect(await previousLive(githubThreadKey(previous))).toBe(true);
});

it("says it is still coming once taken, while its object still runs the task", async () => {
  const older = review("e".repeat(40));
  const newer = review("f".repeat(40));

  await createdThread(older);

  const newerSession = await createdThread(newer);

  expect(await threadOf(newer)).toMatchObject({ previous: githubThreadKey(older) });

  const held = holdInboxAlarm();

  expect(await inboxOf(githubThreadKey(older)).accept(githubThreadKey(older), older)).toMatchObject(
    {
      accepted: true,
    },
  );

  const inbox = inboxOf(githubThreadKey(newer));

  await inbox.accept(githubThreadKey(newer), newer);
  await held.drain(inbox);

  expect(await inbox.pending(githubThreadKey(newer), deliveryKey(newer))).toEqual({
    pending: false,
  });
  expect(await deliveryLive(newerSession, newer)).toEqual({ live: true });
  expect(await previousLive(githubThreadKey(newer))).toBe(true);
});

it("says it ended only once the delivery was taken and its task ended", async () => {
  const previous = review("e".repeat(40));

  const previousSession = await createdThread(previous);

  const held = holdInboxAlarm();
  const inbox = inboxOf(githubThreadKey(previous));

  await inbox.accept(githubThreadKey(previous), previous);
  await held.drain(inbox);

  await expect
    .poll(() => deliveryLive(previousSession, previous), { timeout: 40_000 })
    .toEqual({ live: false });

  expect(await inbox.pending(githubThreadKey(previous), deliveryKey(previous))).toEqual({
    pending: false,
  });

  expect(await previousLive(githubThreadKey(previous))).toBe(false);

  expect(await threadOf(previous)).toMatchObject({ events: {} });
}, 90_000);

it("never says it ended from a read it could not make", async () => {
  const previous = review("e".repeat(40));

  const previousSession = await createdThread(previous);

  const held = holdInboxAlarm();
  const inbox = inboxOf(githubThreadKey(previous));

  await inbox.accept(githubThreadKey(previous), previous);
  await held.drain(inbox);

  await expect
    .poll(() => deliveryLive(previousSession, previous), { timeout: 40_000 })
    .toEqual({ live: false });

  const silent = vi
    .spyOn(Agent.prototype, "githubDeliveryLive")
    .mockRejectedValue(new Error("The RPC receiver does not implement the method"));

  expect(await previousLive(githubThreadKey(previous))).toBeUndefined();

  silent.mockRestore();

  // And an inbox answering a shape this build cannot read: the object says the task has ended, and
  // that alone must not end the successor's wait either.
  // SAFETY: the RPC boundary carries whatever the object on the other side answered; this is that
  // value's shape, and the test asserts the join refuses it.
  const unreadable = vi
    .spyOn(GitHubInbox.prototype, "pending")
    .mockResolvedValue({ pending: "taken" } as never);

  expect(await previousLive(githubThreadKey(previous))).toBeUndefined();

  unreadable.mockRestore();

  expect(await previousLive(githubThreadKey(previous))).toBe(false);
}, 90_000);

it("runs a posted review's hand-off in owner for the session its thread records", async () => {
  const delivery = review();
  const session = mintObjectSessionId();

  await recordHome(session);
  await recordThread(delivery, session);

  expect(
    await owner().githubHandoff(session, delivery, { blocking: 0, findings: 1, confidence: 4 }),
  ).toEqual({ ok: true });

  expect(await handoffsOf("octo/app", 7)).toMatchObject({
    lastReview: {
      blocking: 0,
      findings: 1,
      confidence: 4,
      sha: delivery.sha,
    },
  });

  expect(
    await owner().githubHandoff(session, delivery, { blocking: 0, findings: 1, confidence: 4 }),
  ).toEqual({ ok: true });

  expect(await handoffsOf("octo/app", 7)).toMatchObject({
    rounds: 0,
    lastReview: { sha: delivery.sha },
  });

  const other = mintObjectSessionId();

  await recordHome(other);

  expect(
    await owner().githubHandoff(other, review("b".repeat(40)), {
      blocking: 1,
      findings: 2,
      confidence: 2,
    }),
  ).toEqual({ ok: false, error: `${other} is not the session of this GitHub thread.` });

  expect(
    await owner().githubHandoff(session, comment(), { blocking: 0, findings: 1, confidence: 4 }),
  ).toEqual({ ok: false, error: "A GitHub review and its verdict are needed for a hand-off." });
  expect(
    await owner().githubHandoff(session, delivery, {
      blocking: 0,
      findings: 1,
      confidence: 9,
    }),
  ).toEqual({ ok: false, error: "A GitHub review and its verdict are needed for a hand-off." });
});
