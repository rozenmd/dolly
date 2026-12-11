import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { sessionObjectNameOf } from "./session-id";
import { mintObjectSessionId, type PublicSessionId } from "../src/session-id";
import { sessionOriginKey, sessionOriginRecord } from "../src/session-origin";
import { homeKey } from "../src/session-home";
import { GitHubThreads, githubThreadKey } from "../src/github-inbox";
import type { GitHubDelivery } from "../src/github-webhook";
import { handoffKey, ReviewHandoffs } from "../src/review-handoff";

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
      sha: delivery.kind === "review" && delivery.sha,
    },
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
