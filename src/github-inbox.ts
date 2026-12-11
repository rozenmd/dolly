import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AgentDoc,
  AssistantEntry,
  configure,
  defineDoc,
  defineTask,
  type ConversationId,
  type Harness,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import * as Result from "effect/Result";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { exceptionDetails } from "./diagnostics";
import {
  ConversationWorkspace,
  pinReviewWorkspace,
  READ_ONLY_TOOLS,
  workspaceConfig,
} from "./workspace";
import { deliveryKey, GitHubEvent, GitHubReview, type GitHubDelivery } from "./github-webhook";
import {
  cappedComment,
  handoffKey,
  unavailableComment,
  UNAVAILABLE_MARKER,
  type HandoffPlan,
  type HandoffState,
  type LastReview,
  handoffMessage,
  nextHandoffState,
  openFeedback,
  parseVerdict,
  planHandoff,
  ReviewHandoffs,
  stripVerdict,
  type ReviewVerdict,
} from "./review-handoff";
import { reviewPrompt, type PullReviewContext } from "./review-prompt";
import { attempt, OperationError } from "./operations";
import type { IntakeAgent } from "./model-defaults";
import type { slackNotice, SlackThread } from "./slack-inbox";
import { parsePublicId, type PublicSessionId } from "./session-id";

/** Code changes land on the PR itself, the way a person fixing it would push them. */
const GITHUB_PR_NOTE =
  "To change this PR, read it with github read_pull_request. If it is open and head.repository is this repository, commit to its head branch and push with git push origin HEAD:<head.ref> (force-push only when you rewrote history). If it is closed, merged or from a fork, push to this session's branch and open a new PR instead.";

export const GitHubThreads = defineDoc<{
  threads: Record<
    string,
    {
      /**
       * The conversation in `owner` this thread's session is, for a thread hosted here. Absent for a
       * thread whose session lives in an object of its own: `publicId` names it, and a thread has
       * one or the other, never both.
       */
      id?: ConversationId;
      /**
       * The public id of the session this thread runs in, when it lives in an object of its own
       * (`agent.ts`'s `createGitHubSession`, behind the setting's `github` switch). The one field
       * this shape adds: `id` stays for a thread hosted in `owner`, and a record has one or the
       * other, never both.
       */
      publicId?: string;
      events: Record<string, TaskId<null>>;
      /** For a review: the same PR's previous review task, which this one runs after. */
      after?: TaskId<null>;
    }
  >;
  /** Each PR's newest review task, by `repository#number`. */
  latestReview?: Record<string, TaskId<null>>;
}>({
  kind: "app.github-threads",
  version: 1,
  scope: "session",
  initial: () => ({ threads: {} }),
  checkpointWhen: () => false,
});

type Review = typeof GitHubReview.Type;

/** Each reviewed head gets a session of its own. */
const reviewThreadKey = (review: Pick<Review, "repository" | "number" | "sha">) =>
  `review:${review.repository}#${review.number}@${review.sha}`;

/**
 * The thread a delivery belongs to, in the vocabulary `GitHubThreads.threads` is keyed by: one per
 * reviewed head (`review:owner/repo#number@sha`) and one per pull request's comment thread
 * (`owner/repo#number`). It is what a session of the thread's own is created for, and what a later
 * delivery on the same thread reaches.
 */
export function githubThreadKey(event: GitHubDelivery) {
  return "kind" in event ? reviewThreadKey(event) : `${event.repository}#${event.number}`;
}

/**
 * `owner`'s prefix for the marker of a GitHub session that exists and is not published yet: the
 * creation's own claim, and the record `owner`'s alarm repair finishes a creation from.
 *
 * It sits under the `create-open:` prefix the web creation's repair already lists, so one list finds
 * both kinds, and it is the one piece of state this path keeps beside the session: the marker holds
 * the delivery and the id it minted (no secret), and the step that publishes the session deletes it,
 * once. Nothing else writes a key under this prefix.
 */
export const GITHUB_CLAIM_PREFIX = "create-open-github:";

/**
 * The claim key of one GitHub session: `<threadKey>` names the thread, `<deliveryKey>` the delivery
 * that started it (github-webhook.ts's `deliveryKey`). A duplicate of that delivery, and a retry of
 * this creation, find the marker and adopt the id it minted; a later delivery on the same thread
 * never gets here, because it finds the thread in `GitHubThreads` first.
 */
export function githubClaimKey(threadKey: string, delivery: string) {
  return `${GITHUB_CLAIM_PREFIX}${threadKey}:${delivery}`;
}

/**
 * What the marker holds, in `owner`'s storage: the id `owner` minted, the delivery that started the
 * session, everything the rest of the creation needs to run again (the model and effort the first
 * attempt resolved, the thread's kind, the search object it was assigned), and when. It carries no
 * secret: a marker is `owner`'s own record, and an object of its own keeps none.
 */
export type GitHubSessionClaim = {
  /** The public id of the session being created: `owner`'s one mint, reused by every retry. */
  publicId: PublicSessionId;
  /** The delivery the session was created for, so a repair resumes exactly that creation. */
  delivery: GitHubDelivery;
  /** The model this session runs on, as the admission resolved it for the first attempt. */
  model: string;
  /** The effort it runs at, when the admission resolved one. */
  thinkingLevel?: string;
  /** Whether the thread is one reviewed head's (a read-only review) or a comment thread's. */
  review: boolean;
  /** The search object the session was assigned at creation (search-assignment.ts). */
  searchShard?: string;
  /** Epoch ms, from `owner`'s clock, when the session was created (its origin record's `at`). */
  at: number;
};

/**
 * What a stored marker must decode as before anything is run from it: the creation is rebuilt from
 * `owner`'s own record, and a value it cannot read is skipped (and logged) by the repair, never
 * rewritten or deleted. `delivery` is decoded as the two shapes a delivery has, so a marker written
 * by a later build with a third shape is a record this build does not run.
 */
const StoredGitHubClaim = Schema.Struct({
  publicId: Schema.String,
  delivery: Schema.Union([GitHubEvent, GitHubReview]),
  model: Schema.String,
  thinkingLevel: Schema.optional(Schema.String),
  review: Schema.Boolean,
  searchShard: Schema.optional(Schema.String),
  at: Schema.Number,
});

/**
 * `value` read as a marker this build can finish, or undefined: a value that does not decode, or one
 * whose id is not a public id (`owner` mints those itself, and a marker names the object it is
 * hosted by), is not a creation to run.
 */
export function claimedGitHubSession(
  value: GitHubSessionClaim | string | undefined,
): GitHubSessionClaim | undefined {
  // A marker key holds either this creation's record or (for a web creation's marker under the same
  // prefix) a claim key: a string is not one of ours, and `owner` decodes whatever else it finds.
  if (value === undefined) return undefined;

  const decoded = Option.getOrUndefined(Schema.decodeUnknownOption(StoredGitHubClaim)(value));

  if (decoded === undefined) return undefined;

  const publicId = parsePublicId(decoded.publicId);

  return publicId === undefined ? undefined : { ...decoded, publicId };
}

const commentPrompt = (event: Exclude<GitHubDelivery, { kind: "review" }>) =>
  `GitHub PR ${event.repository}#${event.number}, comment by @${event.sender}:\n\n${event.content}\n\n${GITHUB_PR_NOTE}`;

type PullHead = { open: boolean; sha: string; ref: string; repository: string | null };

/** Whether `head` is still the open pull request head `review` was made for, on the same repository. */
/**
 * Attempts one remote hand-off makes when the session object cannot take it (an RPC that rejects,
 * or an object that answers it hosts no session): the review is already posted and nothing else
 * will deliver this head's findings, so it is retried on the same request id before it is given up.
 */
const REMOTE_HANDOFF_ATTEMPTS = 4;

const isCurrent = (review: Review, head: PullHead) =>
  head.open && head.sha === review.sha && head.repository === review.repository;

type Checkpoint =
  | { phase: "deliver" }
  | { phase: "reply"; text: string; attempts: number; verdict?: ReviewVerdict }
  | { phase: "handoff"; text: string; verdict: ReviewVerdict; attempts?: number };

/**
 * Where review findings go: a session of this object's, and the Slack thread it answers in when
 * Slack owns it — or a session hosted in its own object, reached by its public ID.
 */
export type HandoffOwner =
  | { kind: "conversation"; id: ConversationId; slack?: SlackThread }
  | { kind: "remote"; publicId: string };

export type HandoffDeps = {
  /**
   * The review automation's prompt while it is enabled, undefined once it is paused or deleted;
   * read again before each review and handoff, so an edit or a pause applies to queued reviews.
   */
  reviewer: (review: Review) => Effect.Effect<{ prompt: string } | undefined, OperationError>;
  /** The PR's state and head, read fresh: a stale head is neither reviewed nor handed off. */
  head: (review: Review) => Effect.Effect<PullHead, OperationError>;
  /** The PR's description, conversation, review threads and reviews, read fresh. */
  pull: (review: Review) => Effect.Effect<PullReviewContext, OperationError>;
  /**
   * The session that opened the PR, if it can still act on findings; "unavailable" when a session
   * opened it but can't (archived, read-only or gone); undefined when no session opened it.
   */
  owner: (review: Review) => Promise<HandoffOwner | "unavailable" | undefined>;
  /**
   * Delivers to a session hosted in its own object: this object holds no conversation for it, so
   * the message goes over `RemoteSessions.deliver`, which admits one input per request id.
   */
  remote: (
    publicId: string,
    message: { requestId: string; content: string },
  ) => Promise<{ ok: true } | { ok: false; error: string; permanent?: true }>;
  /** Runs a handoff turn in a Slack-owned session and posts its answer in the thread. */
  slackNotice: ReturnType<typeof slackNotice>;
  /** Posts a comment on the PR. */
  comment: (review: Review, body: string) => Effect.Effect<void, OperationError>;
};

/**
 * Whether the PR already says, or now says, that the session that opened it can't take review
 * findings: the one comment both a session this object hosts and a session in its own object get
 * (`unavailableComment`). The PR read the handoff already made is reused when it has one; the
 * marker on the PR catches a post whose answer was lost, so a retried task does not repeat it.
 * Failing to post returns false, which leaves the announcement unrecorded for the next review.
 */
const unavailablePosted = (handoff: HandoffDeps, review: Review, known?: PullReviewContext) =>
  Effect.gen(function* () {
    const pull =
      known ??
      (yield* handoff
        .pull(review)
        .pipe(Effect.catchTag("OperationError", () => Effect.succeed(undefined))));

    if (
      pull?.discussion.some(
        (comment) => comment.author === pull.self && comment.body.includes(UNAVAILABLE_MARKER),
      )
    )
      return true;

    return yield* handoff.comment(review, unavailableComment()).pipe(
      Effect.as(true),
      Effect.catchTag("OperationError", (error) =>
        Effect.logError({
          event: "github_review_handoff_unavailable_comment_failed",
          error: exceptionDetails(error),
          details: error.details,
        }).pipe(Effect.as(false)),
      ),
    );
  });

export function githubDelivery({
  reply,
  finished,
  handoff,
}: {
  /** Posts the answer; "superseded" when a review's head moved on, so nothing was posted. */
  reply: (
    event: GitHubDelivery,
    text: string,
  ) => Effect.Effect<"posted" | "superseded", OperationError>;
  /** Marks the command's comment (or a review's PR) as done. Best effort: the answer is already posted. */
  finished: (event: GitHubDelivery) => Effect.Effect<void, OperationError>;
  handoff: HandoffDeps;
}) {
  return defineTask<GitHubDelivery, Checkpoint, null>({
    name: "app.github-delivery",
    version: 1,
    initial: () => ({ phase: "deliver" }),
    phases: {
      deliver: (task, runtime, context) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const conversation = yield* attempt("github.conversation", () =>
              runtime.conversation(task.conversationId, context),
            );

            if (!conversation) return yield* Effect.die("GitHub conversation missing");

            let content = "kind" in task.input ? "" : commentPrompt(task.input);

            // Each head is reviewed in a fresh session of its own, after OpenSession: the review
            // reads the full diff at that commit, with a digest of earlier reviews for continuity.
            // Pushes still queue reviews behind each other. Once it is this review's turn, skip it
            // if reviews were turned off meanwhile, or if the head has moved on (the newest head's
            // own review covers it); otherwise pin the session's checkout to exactly this head.
            if ("kind" in task.input) {
              const review = task.input;

              let after: TaskId<null> | undefined;

              yield* attempt("github.after", () =>
                runtime.commit(async (tx) => {
                  after = (await tx.doc(GitHubThreads)).threads[reviewThreadKey(review)]?.after;

                  return undefined;
                }, context),
              );

              if (after) {
                const previous = after;
                yield* attempt("github.after.wait", () => runtime.waitForTask(previous, context));
              }

              const reviewer = yield* handoff.reviewer(review);
              const enabled = reviewer !== undefined;

              const current =
                enabled &&
                (yield* handoff.head(review).pipe(
                  Effect.map((head) => isCurrent(review, head)),
                  Effect.catchTag("OperationError", () => Effect.succeed(true)),
                ));

              if (!reviewer || !current) {
                yield* Effect.logInfo({
                  event: enabled ? "github_review_skipped_stale" : "github_review_skipped_disabled",
                  pull: `${review.repository}#${review.number}`,
                  sha: review.sha,
                });

                return yield* attempt("github.skipped", () =>
                  runtime.commit(
                    () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
                    context,
                  ),
                );
              }

              // Without the PR's context the review still runs, as a first look at the diff.
              const pull = yield* handoff.pull(review).pipe(
                Effect.catchTag("OperationError", (error) =>
                  Effect.logWarning({
                    event: "github_review_context_failed",
                    error: exceptionDetails(error),
                    details: error.details,
                  }).pipe(Effect.as(undefined)),
                ),
              );

              let lastReview: LastReview | undefined;

              yield* attempt("github.pin", () =>
                runtime.commit(async (tx) => {
                  pinReviewWorkspace(
                    await tx.doc(ConversationWorkspace, task.conversationId),
                    review.repository,
                    review.number,
                    review.sha,
                    String(task.conversationId),
                  );

                  const found = (await tx.doc(ReviewHandoffs)).pulls[
                    handoffKey(review.repository, review.number)
                  ]?.lastReview;

                  // A copy: the document is only readable inside this transaction.
                  if (found) lastReview = { ...found };

                  return undefined;
                }, context),
              );

              content = reviewPrompt(review, pull, lastReview, reviewer.prompt);
            }

            const submission = yield* attempt("github.submit", () =>
              conversation.submit(
                {
                  type: "input",
                  content,
                  requestId:
                    "kind" in task.input
                      ? `github:review:${task.input.repository}#${task.input.number}:${task.input.sha}`
                      : `github:comment:${task.input.commentId}`,
                  whenBusy: "followUp",
                },
                context,
              ),
            );

            const settled = yield* attempt("github.wait", () => submission.wait(context));
            yield* attempt("github.checkpoint", () =>
              runtime.commit(async (tx) => {
                if (settled.status === "unanswered" || settled.type !== "input")
                  return {
                    status: "terminal",
                    outcome: {
                      status: "failed",
                      error: { message: "GitHub request ended without an answer" },
                    },
                  };
                const entry = await tx.entry(AssistantEntry, settled.answer);

                const text = (entry?.model ?? [])
                  .flatMap((message) =>
                    message.role === "assistant"
                      ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : []))
                      : [],
                  )
                  .join("\n");

                // A review's verdict line is for the loop, not for people reading the review.
                const verdict = "kind" in task.input ? parseVerdict(text) : undefined;
                const shown = ("kind" in task.input ? stripVerdict(text) : text).slice(0, 16_384);

                const checkpoint: Checkpoint = {
                  phase: "reply",
                  text: shown || "The agent completed without a text response.",
                  attempts: 0,
                };

                if (verdict) checkpoint.verdict = verdict;

                return { status: "running", checkpoint };
              }, context),
            );
          }),
          { signal: context.abortSignal },
        ),
      reply: (task, runtime, context) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const result = yield* reply(task.input, task.state.checkpoint.text).pipe(Effect.result);

            // A review is never published against a head that moved while it ran, after
            // OpenSession: the newer head's own review covers the PR.
            if (Result.isSuccess(result) && result.success === "superseded") {
              yield* Effect.logInfo({
                event: "github_review_superseded_during_run",
                pull: `${task.input.repository}#${task.input.number}`,
              });

              return yield* attempt("github.superseded", () =>
                runtime.commit(
                  () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
                  context,
                ),
              );
            }

            if (Result.isSuccess(result)) {
              yield* finished(task.input).pipe(
                Effect.catchTag("OperationError", (error) =>
                  Effect.logError({
                    event: "github_reaction_failed",
                    reaction: "rocket",
                    error: exceptionDetails(error),
                    details: error.details,
                  }),
                ),
              );
              const { text, verdict } = task.state.checkpoint;

              yield* attempt("github.replied", () =>
                runtime.commit(
                  () =>
                    "kind" in task.input && verdict
                      ? {
                          status: "running",
                          checkpoint: { phase: "handoff", text, verdict },
                        }
                      : { status: "terminal", outcome: { status: "completed", result: null } },
                  context,
                ),
              );

              return;
            }

            yield* Effect.logError({
              event: "github_reply_failed",
              error: exceptionDetails(result.failure),
              details: result.failure.details,
            });

            if (task.state.checkpoint.attempts >= 4) {
              yield* attempt("github.failed", () =>
                runtime.commit(
                  () => ({
                    status: "terminal",
                    outcome: { status: "failed", error: { message: result.failure.message } },
                  }),
                  context,
                ),
              );

              return;
            }

            yield* attempt("github.retry", () =>
              runtime.sleepUntil(
                Date.now() + 2 ** task.state.checkpoint.attempts * 5000,
                { ...task.state.checkpoint, attempts: task.state.checkpoint.attempts + 1 },
                context,
              ),
            );
          }),
          { signal: context.abortSignal },
        ),
      handoff: (task, runtime, context) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const { verdict } = task.state.checkpoint;

            const done = {
              status: "terminal",
              outcome: { status: "completed", result: null },
            } as const;

            if (!("kind" in task.input))
              return yield* attempt("github.handoff.done", () =>
                runtime.commit(() => done, context),
              );
            const review = task.input;
            const key = handoffKey(review.repository, review.number);

            let recorded: HandoffState | undefined;

            // What this review concluded is the next review's starting point, whatever the loop
            // does with it.
            yield* attempt("github.handoff.record", () =>
              runtime.commit(async (tx) => {
                const state = await tx.doc(ReviewHandoffs);
                const current = state.pulls[key];

                // A copy: the document is only readable inside this transaction.
                if (current) recorded = { ...current };

                state.pulls[key] = {
                  ...state.pulls[key],
                  rounds: state.pulls[key]?.rounds ?? 0,
                  lastReview: { ...verdict, sha: review.sha, at: runtime.now() },
                };

                return undefined;
              }, context),
            );

            // Pausing the review automation stops the loop, also for reviews admitted before that.
            const enabled = (yield* handoff.reviewer(review)) !== undefined;

            // Findings about a head that has moved on would only confuse the session.
            const head = enabled ? yield* handoff.head(review) : undefined;
            const current = head !== undefined && isCurrent(review, head);

            // Only the session that opened the PR gets the findings, whichever branch its checkout
            // is on now (the head is this repository's, never a fork's: isCurrent), and only open
            // feedback from trusted authors: never anything an untrusted account wrote.
            const found =
              head && current
                ? yield* attempt("github.handoff.owner", () => handoff.owner(review))
                : undefined;

            const owner = found === "unavailable" ? undefined : found;
            const pull = owner ? yield* handoff.pull(review) : undefined;
            const findings = pull ? openFeedback(pull, review.sha) : undefined;

            // A session here is delivered to in this object's transaction below; one in its own
            // object has no conversation here, and is reached after the commit.
            const target =
              owner?.kind === "conversation" && findings
                ? yield* attempt("github.handoff.target", () =>
                    runtime.conversation(owner.id, context),
                  )
                : undefined;

            // A session opened this PR but can't take its findings: say so on the PR once, so a
            // stopped loop isn't silent. Recorded only once GitHub has the comment, so a failed
            // post is retried by the next review; the marker catches one whose response was lost.
            if (
              found === "unavailable" &&
              !recorded?.unavailableAnnounced &&
              planHandoff(recorded, review.sha, verdict).kind === "fix"
            ) {
              const posted = yield* unavailablePosted(handoff, review);

              if (posted)
                yield* attempt("github.handoff.unavailable", () =>
                  runtime.commit(async (tx) => {
                    const state = await tx.doc(ReviewHandoffs);

                    state.pulls[key] = {
                      ...state.pulls[key],
                      rounds: state.pulls[key]?.rounds ?? 0,
                      unavailableAnnounced: true,
                    };

                    return undefined;
                  }, context),
                );
            }

            let announce = false;

            /**
             * A remote owner's message, sent after the commit and recorded by a second one: a
             * crash between the two resends the same request id, which its object admits once.
             */
            let remote:
              | { publicId: string; requestId: string; content: string; plan: HandoffPlan }
              | undefined;

            yield* attempt("github.handoff.commit", () =>
              runtime.commit(async (tx) => {
                const state = await tx.doc(ReviewHandoffs);
                const prior = state.pulls[key];

                if (!owner || !findings || !head || !pull) return done;

                const plan = planHandoff(prior, review.sha, verdict);

                const content = handoffMessage(
                  review,
                  verdict,
                  findings,
                  { title: pull.title, ref: head.ref },
                  plan,
                );

                const requestId = `review-handoff:${key}:${review.sha}`;

                if (owner.kind === "remote") {
                  if (!content) return done;

                  remote = { publicId: owner.publicId, requestId, content, plan };

                  // Not `done`: the task stays open until the message is sent and recorded, in the
                  // second commit below (a terminal commit here would refuse the next one).
                  return undefined;
                }

                if (!target) return done;

                // Queued behind whatever the person is doing in that session, never steering it. A
                // Slack thread's session answers in the thread, where the person will see it.
                if (content && owner.slack)
                  await tx.createTask(
                    handoff.slackNotice,
                    { ...owner.slack, content, requestId },
                    {
                      conversationId: target.id,
                      ownership: { kind: "conversation" },
                      background: true,
                    },
                  );
                else if (content)
                  await target.submit(tx, {
                    type: "input",
                    content,
                    requestId,
                    whenBusy: "followUp",
                  });

                announce = plan.kind === "capped" && plan.announce;
                state.pulls[key] = nextHandoffState(
                  prior,
                  plan,
                  review.sha,
                  String(target.id),
                  runtime.now(),
                );

                return done;
              }, context),
            );

            const message = remote;

            if (message) {
              // A rejection (the object reset before it admitted the message) is retried like a
              // refusal: `deliver` dedupes on the request id, so a reply lost after admission
              // starts no second turn, and a worker whose object bounced still gets its findings.
              const sent = yield* attempt("github.handoff.remote", () =>
                handoff.remote(message.publicId, {
                  requestId: message.requestId,
                  content: message.content,
                }),
              ).pipe(
                Effect.catchTag("OperationError", (error) =>
                  Effect.succeed({
                    ok: false as const,
                    error: error.message,
                    permanent: undefined,
                  }),
                ),
              );

              if (!sent.ok) {
                const attempts = (task.state.checkpoint.attempts ?? 0) + 1;

                // A refusal no retry can change (a read-only or archived session and automation):
                // give the task up now rather than five times, and without recording a round for it.
                //
                // It is also the one thing `owner`'s own records cannot say about a session in its
                // own object, and the same state for which a session hosted here is `unavailable`
                // before any delivery. Tell the PR once, in the same words the local case uses and
                // on the same record, then stop: the loop is over for a reason a human should see.
                if (sent.permanent === true) {
                  // `pull` is the read the hand-off already made before it sent the message. A
                  // pull request's hand-offs run one after another (each review task waits for
                  // the previous one), so no other review could have changed the discussion
                  // between that read and this comment.
                  if (
                    !recorded?.unavailableAnnounced &&
                    message.plan.kind === "fix" &&
                    (yield* unavailablePosted(handoff, review, pull))
                  )
                    yield* attempt("github.handoff.remote.unavailable.record", () =>
                      runtime.commit(async (tx) => {
                        const state = await tx.doc(ReviewHandoffs);

                        state.pulls[key] = {
                          ...state.pulls[key],
                          rounds: state.pulls[key]?.rounds ?? 0,
                          unavailableAnnounced: true,
                        };

                        return undefined;
                      }, context),
                    );

                  return yield* attempt("github.handoff.remote.unavailable", () =>
                    runtime.commit(() => done, context),
                  );
                }

                yield* Effect.logWarning({
                  event: "github_review_handoff_remote_failed",
                  pull: key,
                  sha: review.sha,
                  owner: message.publicId,
                  attempts,
                  error: sent.error,
                });

                // The review is already posted and nothing else delivers this head's findings, so
                // a transient failure is retried here on the same request id: a reply lost after
                // admission starts no second turn, and a worker whose object was reset still gets
                // them. Past the bound it costs a fix round.
                if (attempts < REMOTE_HANDOFF_ATTEMPTS)
                  yield* attempt("github.handoff.remote.retry", () =>
                    runtime.sleepUntil(
                      Date.now() + 2 ** attempts * 5_000,
                      { ...task.state.checkpoint, attempts },
                      context,
                    ),
                  );
                else
                  yield* attempt("github.handoff.remote.failed", () =>
                    runtime.commit(() => done, context),
                  );
              } else
                yield* attempt("github.handoff.remote.record", () =>
                  runtime.commit(async (tx) => {
                    const state = await tx.doc(ReviewHandoffs);
                    const plan = message.plan;

                    announce = plan.kind === "capped" && plan.announce;
                    state.pulls[key] = nextHandoffState(
                      state.pulls[key],
                      plan,
                      review.sha,
                      message.publicId,
                      runtime.now(),
                    );

                    return done;
                  }, context),
                );
            }

            yield* Effect.logInfo({
              event: "github_review_handoff",
              pull: key,
              sha: review.sha,
              owner:
                owner === undefined
                  ? (found ?? null)
                  : owner.kind === "remote"
                    ? owner.publicId
                    : String(owner.id),
              slack: owner?.kind === "conversation" && owner.slack !== undefined,
              enabled,
              current,
              findings: findings?.items.length ?? null,
              verdict,
            });

            // Best effort, once: the cap is already recorded and the task already finished.
            if (announce)
              yield* handoff.comment(review, cappedComment(review.number)).pipe(
                Effect.catchTag("OperationError", (error) =>
                  Effect.logError({
                    event: "github_review_handoff_cap_comment_failed",
                    error: exceptionDetails(error),
                    details: error.details,
                  }),
                ),
              );
          }).pipe(
            // A missed handoff costs a fix round, never the review, which is already posted.
            Effect.catchTag("OperationError", (error) =>
              Effect.logError({
                event: "github_review_handoff_failed",
                error: exceptionDetails(error),
                details: error.details,
              }).pipe(
                Effect.andThen(
                  attempt("github.handoff.failed", () =>
                    runtime.commit(
                      () => ({
                        status: "terminal",
                        outcome: { status: "completed", result: null },
                      }),
                      context,
                    ),
                  ),
                ),
              ),
            ),
          ),
          { signal: context.abortSignal },
        ),
    },
    abort: (_, runtime, context) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });
}

export const admitGitHub = Effect.fn("GitHub.admit")(function* (
  harness: Harness,
  delivery: ReturnType<typeof githubDelivery>,
  event: GitHubDelivery,
  agent: IntakeAgent,
  /** Called in the same commit for a review's new task: the review automation records its run. */
  started?: (tx: Tx, conversationId: ConversationId, taskId: TaskId<null>) => Promise<void>,
) {
  return yield* attempt("github.intake", () =>
    harness.commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);
      const review = "kind" in event;
      // Each reviewed head gets a fresh read-only session; /dolly commands on the same PR share a
      // writable one.
      const pull = `${event.repository}#${event.number}`;
      const key = "kind" in event ? reviewThreadKey(event) : pull;
      // Before each head had its own session, all of a PR's reviews shared `review:<pull>`. A head
      // reviewed there is still the same review, and its last task still runs first.
      const legacy = review ? state.threads[`review:${pull}`] : undefined;
      const legacyReceipt = legacy?.events[deliveryKey(event)];
      const legacyHost = legacy?.id;

      if (legacy && legacyReceipt && legacyHost !== undefined)
        return {
          status: 202 as const,
          id: String(legacyHost),
          conversation: legacyHost,
          taskId: String(legacyReceipt),
          duplicate: true,
          created: false,
        };

      let thread = state.threads[key];
      // Whether this delivery is the thread's first: only then did `configure` run, so only then
      // does the intake agent's model become the session's own.
      const created = thread === undefined;
      const receipt = thread?.events[deliveryKey(event)];

      // A thread whose session lives in an object of its own has no conversation here to queue a
      // task in: its deliveries go to that object (`githubDeliver`, the next stage of this branch).
      // Nothing reaches this yet — the admission path creates such a session only after the switch
      // was on, and that path is not wired to this function in this stage — so the refusal names the
      // reason rather than pretending the delivery was taken.
      if (thread !== undefined && thread.id === undefined)
        throw new Error(
          `The GitHub thread \`${key}\` lives in a session object of its own, which this owner cannot deliver to yet`,
        );

      if (receipt && thread !== undefined)
        return {
          status: 202 as const,
          id: String(thread.id),
          conversation: thread.id,
          taskId: String(receipt),
          duplicate: true,
          created: false,
        };

      if (!thread) {
        const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
        await configure(tx, conversation.id, agent);

        // An allowlist, so tools added later are not offered to a read-only session.
        if (review) (await tx.doc(AgentDoc, conversation.id)).tools = [...READ_ONLY_TOOLS];
        const workspace = await tx.doc(ConversationWorkspace, conversation.id);
        workspace.config = workspaceConfig(
          { repository: event.repository, ref: `refs/pull/${event.number}/head` },
          String(conversation.id),
          { readOnly: review },
        );
        thread = { id: conversation.id, events: {} };

        // Reviews of one PR run one after another, each after the previous head's.
        const previous = review
          ? (state.latestReview?.[pull] ?? Object.values(legacy?.events ?? {}).at(-1))
          : undefined;

        if (previous) thread.after = previous;
      }

      // The conversation this thread's session is: the one it was created with, and a thread that had
      // one above returns before this point.
      const conversationId = thread.id;

      if (conversationId === undefined)
        throw new Error(`The GitHub thread \`${key}\` has no session`);

      const taskId = await tx.createTask(delivery, event, {
        conversationId,
        ownership: { kind: "conversation" },
        background: true,
      });

      state.threads[key] = {
        ...thread,
        events: { ...thread.events, [deliveryKey(event)]: taskId },
      };

      if (review) {
        state.latestReview = { ...state.latestReview, [pull]: taskId };
        await started?.(tx, conversationId, taskId);
      }

      return {
        status: 202 as const,
        id: String(conversationId),
        conversation: conversationId,
        taskId: String(taskId),
        duplicate: false,
        created,
      };
    }, BACKGROUND_CONTEXT),
  );
});
