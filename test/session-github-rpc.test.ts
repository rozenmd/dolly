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
import { deliveryKey, type GitHubDelivery } from "../src/github-webhook";
import { handoffKey, ReviewHandoffs } from "../src/review-handoff";
import { sessionObjectName } from "../src/session-id";
import type { ConversationId, TaskId } from "@earendil-works/pi-durable";

/**
 * The two calls a GitHub delivery's session makes to `owner` when it lives in an object of its own:
 * `githubPrompt` (the prompt it submits, or the reason to wait or skip) and `githubHandoff` (the
 * hand-off of a posted review, run in `owner`).
 *
 * What these tests prove, through the real objects and the real storage: both refuse a caller that
 * is not the session `owner`'s own thread record names, and nothing else in the call can say who the
 * caller is; an authorised prompt answers a comment's text and the skip main decides for a review
 * whose automation is off; an authorised hand-off runs main's own code in `owner` and records the
 * review's verdict where main records it. The end-to-end delivery (the task in the object, and the
 * join that waits for a live previous review) is the next stage's test.
 *
 * Real Durable Objects and real storage throughout. No test calls a model, runs a command or reaches
 * GitHub: each call refuses or finishes before either would be needed.
 */

/** A reviewed head's delivery, as a webhook admission builds it. */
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

/** One /dolly comment's delivery. */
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

/**
 * Record that this thread's session lives in an object of its own, as the creation path does before
 * its publication: the `GitHubThreads` record with `publicId` and no conversation.
 */
async function recordThread(delivery: GitHubDelivery, publicId: PublicSessionId) {
  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);

      state.threads[githubThreadKey(delivery)] = { publicId, events: {} };
    }, BACKGROUND_CONTEXT),
  );
}

/** A session object's own record, so `owner` has one for the id these tests name. */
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

/** The `ReviewHandoffs` record a pull request has, as `owner` stored it. */
function handoffsOf(repository: string, number: number) {
  return runInDurableObject(owner(), (agent) =>
    agent["harness"]
      .snapshot(ReviewHandoffs, BACKGROUND_CONTEXT)
      .then((state) => state?.pulls[handoffKey(repository, number)]),
  );
}

beforeEach(async () => {
  await reset();
});

afterEach(async () => {
  await abortAllDurableObjects();
});

it("answers a comment's prompt to the session its thread records, and nothing else", async () => {
  const delivery = comment();
  const session = mintObjectSessionId();

  await recordHome(session);
  await recordThread(delivery, session);

  // The prompt main gives a /dolly comment, and the idempotency key its submission carries.
  expect(await owner().githubPrompt(session, delivery)).toEqual({
    content: expect.stringContaining("/dolly make the tests pass"),
    requestId: `github:comment:${delivery.commentId}`,
  });

  // A caller the thread's record does not name is refused, before any read of the automation or
  // GitHub: an object cannot ask for another session's prompt, whatever it says about itself.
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

  // No review automation is stored: main's answer for such a review is a skip, not a prompt.
  expect(await owner().githubPrompt(session, delivery)).toEqual({ skip: "disabled" });

  // A thread whose record names no session at all answers the same refusal: the creation's marker
  // is not a record, so nothing else in `owner` names a caller.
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

  // The previous review's session is an object of its own, and its delivery is a real task in that
  // object — still live, because nothing here lets a turn end quickly.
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

  // `owner`'s own records: the previous review's thread, and this review's thread naming it as the
  // review it follows.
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

  // The join: the previous review of this pull request is still running in its object, so this
  // review is not given its prompt yet.
  expect(await owner().githubPrompt(currentSession, current)).toEqual({ notYet: true });

  // The owner stops that session's turn: its delivery ends (aborted), which is how a stopped or
  // failed review ends — never by staying live for ever.
  if (delivery === undefined) throw new Error("the previous review's delivery was not recorded");

  const running = delivery;

  await runInDurableObject(previousObject, (agent) =>
    agent["harness"].abortTask(running, BACKGROUND_CONTEXT),
  );

  // Once that delivery ends — however it ends — the next review proceeds: nothing is skipped, and
  // nothing runs twice.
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

  // The previous review has no delivery in its object at all: it ended, and its record is gone.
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

  // An object that cannot answer — an older build without the method, or one that is unreachable —
  // is "not yet": the review has not run, and asking again never runs it twice.
  const silent = vi
    .spyOn(Agent.prototype, "githubDeliveryLive")
    .mockRejectedValue(new Error("The RPC receiver does not implement the method"));

  expect(await owner().githubPrompt(currentSession, current)).toEqual({ notYet: true });

  silent.mockRestore();

  // And once it answers that nothing is running, the review proceeds.
  expect(await owner().githubPrompt(currentSession, current)).toEqual({ skip: "disabled" });
});

it("retries a hand-off whose delivery failed, and never reports a lost one as done", async () => {
  const delivery = review();
  const session = mintObjectSessionId();
  const opener = mintObjectSessionId();

  await recordHome(session);
  await recordThread(delivery, session);

  // The PR as the hand-off reads it: Dolly's own review of the head it is handing off, so the head
  // has findings to deliver.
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

  // The session that opened the pull request lives in an object of its own, and the first delivery
  // to it fails the way a reset object does.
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

  // Two attempts, the same message: the retry is the body's own, with the attempt it recorded, and
  // the request id it carries is what makes the object admit it once.
  expect(attempts).toBe(2);
  expect(sent[0]).toEqual(sent[1]);
  expect(await handoffsOf("octo/app", 7)).toMatchObject({ rounds: 1, lastSha: delivery.sha });

  // And when every attempt fails, the call says so rather than reporting a hand-off nobody got: the
  // object's task retries it later, keyed on the review and its verdict.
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

  // Every attempt fails: the body runs its own bound and ends the way main ends it — a missed
  // hand-off costs a fix round, never the review — so the call answers done after four attempts,
  // and no round is recorded for a head whose findings nobody got.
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

  // A review hosted in `owner`: its own task is its last receipt.
  expect(
    previousReviewOf(
      { [hosted]: { id: conversation, events: { "review:aaaa": task }, at: 100 } },
      undefined,
      "octo/app#7",
    ),
  ).toEqual({ after: 7 });

  // One in an object: the thread key, which the next review's join asks about.
  expect(
    previousReviewOf(
      { [inObject]: { publicId: "aaaaaaaaaaaaaaaa", events: {}, at: 100 } },
      undefined,
      "octo/app#7",
    ),
  ).toEqual({ previous: inObject });

  // Both: the newer admission wins, whatever kind it is — that is the whole point of one helper.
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

  // A pull request whose reviews were all admitted before `at` existed: `owner`'s newest task.
  expect(previousReviewOf({}, { "octo/app#7": task }, "octo/app#7")).toEqual({ after: task });

  // The thread being admitted is never its own predecessor.
  expect(
    previousReviewOf(
      { [inObject]: { publicId: "aaaaaaaaaaaaaaaa", events: {}, at: 200 } },
      undefined,
      "octo/app#7",
      inObject,
    ),
  ).toEqual({});
});

it("tells a hosted review whether the previous review in an object is still coming", async () => {
  const previous = review("e".repeat(40));
  const previousSession = mintObjectSessionId();

  // `owner`'s record names the session before it has a receipt: the creation window, still coming.
  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);

      state.threads[githubThreadKey(previous)] = {
        publicId: previousSession,
        events: {},
        at: Date.now(),
      };
    }, BACKGROUND_CONTEXT),
  );

  const live = (key: string) =>
    runInDurableObject(owner(), (agent) => {
      const ask = agent["githubHandoffDeps"].previousLive;

      if (ask === undefined) throw new Error("owner has no previous-review join");

      return Effect.runPromise(ask(key));
    });

  expect(await live(githubThreadKey(previous))).toBe(true);

  // With a receipt and an object that has no such delivery, it ended: the next review proceeds.
  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);

      // SAFETY: a taken delivery's receipt is a task id, a number.
      state.threads[githubThreadKey(previous)].events = {
        [deliveryKey(previous)]: 1 as TaskId<null>,
      };
    }, BACKGROUND_CONTEXT),
  );

  expect(await live(githubThreadKey(previous))).toBe(false);
});

it("runs a posted review's hand-off in owner for the session its thread records", async () => {
  const delivery = review();
  const session = mintObjectSessionId();

  await recordHome(session);
  await recordThread(delivery, session);

  // No automation and no session opened this pull request: main's hand-off records the verdict and
  // finishes without delivering anything, which is exactly what runs here.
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

  // A retried call — the answer to the first was lost — is the same review and the same verdict:
  // the head it acted on is `lastSha`, so the retry neither advances the round nor delivers again.
  expect(
    await owner().githubHandoff(session, delivery, { blocking: 0, findings: 1, confidence: 4 }),
  ).toEqual({ ok: true });

  expect(await handoffsOf("octo/app", 7)).toMatchObject({
    rounds: 0,
    lastReview: { sha: delivery.sha },
  });

  // A caller the thread's record does not name never runs it: nothing is written for it.
  const other = mintObjectSessionId();

  await recordHome(other);

  expect(
    await owner().githubHandoff(other, review("b".repeat(40)), {
      blocking: 1,
      findings: 2,
      confidence: 2,
    }),
  ).toEqual({ ok: false, error: `${other} is not the session of this GitHub thread.` });

  // A comment delivery has no review to hand off, and a verdict this build cannot read is refused.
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
