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

/**
 * The two calls a GitHub delivery's session makes to `owner` when it lives in an object of its own:
 * `githubPrompt` (the prompt it submits, or the reason to wait or skip) and `githubHandoff` (the
 * hand-off of a posted review, run in `owner`).
 *
 * What these tests prove, through the real objects and the real storage: both refuse a caller that
 * is not the session `owner`'s own thread record names, and nothing else in the call can say who the
 * caller is; an authorised prompt answers a comment's text and the skip main decides for a review
 * whose automation is off; an authorised hand-off runs main's own code in `owner` and records the
 * review's verdict where main records it. The end-to-end delivery (the task in the object) is the
 * next stage's test.
 *
 * Real Durable Objects and real storage throughout. No test calls a model, runs a command or reaches
 * GitHub: each call refuses or finishes before either would be needed. The states the review join
 * reads are set up the way the real path produces them — the real creation writes `owner`'s thread
 * record, and the thread's own inbox is accepted into and drained — never by writing that record's
 * delivery state by hand.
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

/** `owner`'s record of one reviewed head, as the real creation writes it. */
function threadOf(delivery: GitHubDelivery) {
  return runInDurableObject(owner(), (agent) =>
    agent["harness"]
      .snapshot(GitHubThreads, BACKGROUND_CONTEXT)
      .then((state) => state?.threads[githubThreadKey(delivery)]),
  );
}

/** The thread's own inbox: the durable acceptance point for its delivery. */
const inboxOf = (key: string) => env.GITHUB_INBOX.getByName(githubInboxName(key));

/**
 * A reviewed head's session through the real creation: the session-objects switch on (the creation
 * refuses while it is off), `owner`'s `GitHubThreads` record written by the creation itself, and the
 * session adopted and begun in an object of its own.
 */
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

/**
 * Hold one thread's inbox alarm: this runtime fires an armed alarm by itself, and the state between
 * acceptance and the drain is what these cases read. `drain` is the real handler, run on purpose —
 * `test/github-inbox-object.test.ts`'s `holdAlarm`, for the same reason. The file's `afterEach` puts
 * the spy back (`vi.restoreAllMocks`).
 */
function holdInboxAlarm() {
  const real = GitHubInbox.prototype.alarm;

  vi.spyOn(GitHubInbox.prototype, "alarm").mockResolvedValue(undefined);

  return {
    drain: (stub: DurableObjectStub<GitHubInbox>) =>
      runInDurableObject(stub, (inbox) => real.call(inbox)),
  };
}

/** The join's question about a review that lives in an object of its own (`previousLive`). */
function previousLive(thread: string) {
  return runInDurableObject(owner(), (agent) => {
    const ask = agent["githubHandoffDeps"].previousLive;

    if (ask === undefined) throw new Error("owner has no previous-review join");

    return Effect.runPromise(ask(thread));
  });
}

/** Whether the session object that took a head's delivery still runs it (`githubDeliveryLive`). */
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

it("says a review in its own object is still coming while its inbox still holds it", async () => {
  const previous = review("e".repeat(40));

  // The predecessor's session through the real creation: `owner`'s record names it and carries no
  // receipt, because `admitGitHub` hands an object-hosted thread's delivery to its inbox and returns
  // before writing one (the only receipt it writes is for a thread it hosts itself). No real path
  // writes a receipt for a thread housed elsewhere, so these cases set up the records that do exist:
  // the thread's inbox and the object these records name.
  const previousSession = await createdThread(previous);

  expect(await threadOf(previous)).toMatchObject({ publicId: previousSession, events: {} });

  holdInboxAlarm();

  // Its delivery, accepted into the thread's own inbox exactly as `owner` hands one over, and not
  // taken yet: the window in which the review has not run and must not be overtaken.
  expect(
    await inboxOf(githubThreadKey(previous)).accept(githubThreadKey(previous), previous),
  ).toEqual({ accepted: true, duplicate: false });

  expect(await previousLive(githubThreadKey(previous))).toBe(true);
});

it("says it is still coming once taken, while its object still runs the task", async () => {
  const older = review("e".repeat(40));
  const newer = review("f".repeat(40));

  // Two reviewed heads of one pull request, both through the real creation: the newer one's record
  // names the older as the review it follows, so its own delivery waits on that one instead of
  // running straight through.
  await createdThread(older);

  const newerSession = await createdThread(newer);

  expect(await threadOf(newer)).toMatchObject({ previous: githubThreadKey(older) });

  const held = holdInboxAlarm();

  // The older review's delivery is accepted and still waiting in its own inbox, which is what keeps
  // the newer review's task waiting — and therefore running.
  expect(await inboxOf(githubThreadKey(older)).accept(githubThreadKey(older), older)).toMatchObject(
    {
      accepted: true,
    },
  );

  const inbox = inboxOf(githubThreadKey(newer));

  await inbox.accept(githubThreadKey(newer), newer);
  await held.drain(inbox);

  // Taken, and the object it was handed to still runs the task: the inbox alone would say "not
  // pending", which is exactly the fall-through the join has to make.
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

  // Taken: `taken:` is written in the same commit that drops the pending entry, and with no review
  // automation stored the task's prompt is the skip, so it ends at once.
  await expect
    .poll(() => deliveryLive(previousSession, previous), { timeout: 40_000 })
    .toEqual({ live: false });

  expect(await inbox.pending(githubThreadKey(previous), deliveryKey(previous))).toEqual({
    pending: false,
  });

  // Both records answering: the delivery was taken and nothing runs for it, so the review has ended
  // and the next review of the pull request proceeds.
  expect(await previousLive(githubThreadKey(previous))).toBe(false);

  // The record still holds no receipt: the answer above came from the two records, not from one.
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

  // An object this build cannot read — an older build without the method, or an unreachable one. The
  // inbox has taken the delivery and the object cannot say whether anything runs: `undefined`, which
  // the join's own `=== false` test reads as still coming.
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

  // Both records answering again: ended, and only then.
  expect(await previousLive(githubThreadKey(previous))).toBe(false);
}, 90_000);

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
