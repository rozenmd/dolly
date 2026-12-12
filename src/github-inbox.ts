import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  AgentDoc,
  AssistantEntry,
  configure,
  defineDoc,
  defineTask,
  type ConversationHandle,
  type ConversationId,
  type Harness,
  type NextTaskState,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import { type Context } from "@earendil-works/chord/context";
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

export type GitHubThreadRecord = {
  id?: ConversationId;
  publicId?: string;
  events: Record<string, TaskId<null>>;
  /** For a review: the same PR's previous review task, which this one runs after. */
  after?: TaskId<null>;
  at?: number;
  previous?: string;
};

export const GitHubThreads = defineDoc<{
  threads: Record<string, GitHubThreadRecord>;
  /** Each PR's newest review task, by `repository#number`. */
  latestReview?: Record<string, TaskId<null>>;
}>({
  kind: "app.github-threads",
  version: 1,
  scope: "session",
  initial: () => ({ threads: {} }),
  checkpointWhen: () => false,
});

export const GitHubDeliveries = defineDoc<{
  deliveries: Record<string, { task: TaskId<null>; at: number }>;
}>({
  kind: "app.github-deliveries",
  version: 1,
  scope: "session",
  initial: () => ({ deliveries: {} }),
  checkpointWhen: () => false,
});

export const GITHUB_DELIVERY_KEYS_MAX = 1_024;

export const GITHUB_DELIVERY_REPLY_MS = 7 * 24 * 60 * 60_000;

export const GitHubDeliverAnswerSchema = Schema.Union([
  Schema.Struct({ task: Schema.String }),
  Schema.Struct({ notYet: Schema.Literal(true) }),
  Schema.Struct({ error: Schema.String }),
]);

export type GitHubDeliverAnswer = typeof GitHubDeliverAnswerSchema.Type;

export function readGitHubDeliverAnswer(
  answer: GitHubDeliverAnswer,
): GitHubDeliverAnswer | undefined {
  // SAFETY: the answer crossed an object boundary, so another build's shape is read as unknown
  // input and decoded here, before any of it is trusted.
  const wire: unknown = answer;

  return Option.getOrUndefined(Schema.decodeUnknownOption(GitHubDeliverAnswerSchema)(wire));
}

export const GitHubDeliveryLiveAnswerSchema = Schema.Struct({ live: Schema.Boolean });

export type GitHubDeliveryLiveAnswer = typeof GitHubDeliveryLiveAnswerSchema.Type;

export function readGitHubDeliveryLiveAnswer(
  answer: GitHubDeliveryLiveAnswer,
): GitHubDeliveryLiveAnswer | undefined {
  // SAFETY: as above: an answer that crossed an object boundary.
  const wire: unknown = answer;

  return Option.getOrUndefined(Schema.decodeUnknownOption(GitHubDeliveryLiveAnswerSchema)(wire));
}

type Review = typeof GitHubReview.Type;

/** Each reviewed head gets a session of its own. */
const reviewThreadKey = (review: Pick<Review, "repository" | "number" | "sha">) =>
  `review:${review.repository}#${review.number}@${review.sha}`;

const REVIEW_THREAD_KEY = /^review:([\w.-]+\/[\w.-]+)#(\d+)@([0-9a-f]{40})$/i;

export function reviewThreadPull(key: string): string | undefined {
  const match = REVIEW_THREAD_KEY.exec(key);

  return match === null ? undefined : `${match[1]}#${match[2]}`;
}

export type ReviewOrder = { after?: TaskId<null>; previous?: string };

export function previousReviewOf(
  threads: Readonly<Record<string, GitHubThreadRecord>>,
  latestReview: Readonly<Record<string, TaskId<null>>> | undefined,
  pull: string,
  except?: string,
): ReviewOrder {
  const newest = Object.entries(threads)
    .filter(
      ([key, thread]) =>
        key !== except && reviewThreadPull(key) === pull && thread.at !== undefined,
    )
    .sort(([, left], [, right]) => (right.at ?? 0) - (left.at ?? 0))[0];

  if (newest === undefined) {
    const hosted = latestReview?.[pull];

    return hosted === undefined ? {} : { after: hosted };
  }

  const [key, thread] = newest;

  if (thread.id === undefined) return { previous: key };

  const task = Object.values(thread.events).at(-1);

  return task === undefined ? {} : { after: task };
}

export function reviewThreadDeliveryKey(key: string): string | undefined {
  const match = REVIEW_THREAD_KEY.exec(key);

  return match === null ? undefined : `review:${match[3]}`;
}

export const GitHubDeliverySchema = Schema.Union([GitHubEvent, GitHubReview]);

export const reviewRequestId = (review: Review) =>
  `github:review:${review.repository}#${review.number}:${review.sha}`;

export const commentRequestId = (event: Exclude<GitHubDelivery, { kind: "review" }>) =>
  `github:comment:${event.commentId}`;

export type GitHubDeliveryDecision =
  | { skip: "disabled" | "stale" }
  | { content: string; requestId: string };

export type ReviewDeliveryDeps = {
  reviewer: HandoffDeps["reviewer"];
  head: HandoffDeps["head"];
  pull: HandoffDeps["pull"];
  pin: () => Effect.Effect<LastReview | undefined, OperationError>;
};

export function reviewDelivery(
  deps: ReviewDeliveryDeps,
  review: Review,
): Effect.Effect<GitHubDeliveryDecision, OperationError> {
  return Effect.gen(function* () {
    const reviewer = yield* deps.reviewer(review);
    const enabled = reviewer !== undefined;

    const current =
      enabled &&
      (yield* deps.head(review).pipe(
        Effect.map((head) => isCurrent(review, head)),
        Effect.catchTag("OperationError", () => Effect.succeed(true)),
      ));

    if (!reviewer || !current) {
      yield* Effect.logInfo({
        event: enabled ? "github_review_skipped_stale" : "github_review_skipped_disabled",
        pull: `${review.repository}#${review.number}`,
        sha: review.sha,
      });

      return { skip: enabled ? ("stale" as const) : ("disabled" as const) };
    }

    // Without the PR's context the review still runs, as a first look at the diff.
    const pull = yield* deps.pull(review).pipe(
      Effect.catchTag("OperationError", (error) =>
        Effect.logWarning({
          event: "github_review_context_failed",
          error: exceptionDetails(error),
          details: error.details,
        }).pipe(Effect.as(undefined)),
      ),
    );

    const lastReview = yield* deps.pin();

    return {
      content: reviewPrompt(review, pull, lastReview, reviewer.prompt),
      requestId: reviewRequestId(review),
    };
  });
}

export function githubThreadKey(event: GitHubDelivery) {
  return "kind" in event ? reviewThreadKey(event) : `${event.repository}#${event.number}`;
}

export const GITHUB_CLAIM_PREFIX = "create-open-github:";

export function githubClaimKey(threadKey: string, delivery: string) {
  return `${GITHUB_CLAIM_PREFIX}${threadKey}:${delivery}`;
}

export type GitHubSessionClaim = {
  publicId: PublicSessionId;
  delivery: GitHubDelivery;
  model: string;
  thinkingLevel?: string;
  review: boolean;
  searchShard?: string;
  startedOn?: GitHubFallbackStart;
  at: number;
};

export type GitHubFallbackStart = {
  from: string;
  to: string;
  returnThinkingLevel: string;
  speed?: string;
};

const StoredGitHubClaim = Schema.Struct({
  publicId: Schema.String,
  delivery: Schema.Union([GitHubEvent, GitHubReview]),
  model: Schema.String,
  thinkingLevel: Schema.optional(Schema.String),
  review: Schema.Boolean,
  searchShard: Schema.optional(Schema.String),
  startedOn: Schema.optional(
    Schema.Struct({
      from: Schema.String,
      to: Schema.String,
      returnThinkingLevel: Schema.String,
      speed: Schema.optional(Schema.String),
    }),
  ),
  at: Schema.Number,
});

export function claimedGitHubSession(
  value: GitHubSessionClaim | string | undefined,
): GitHubSessionClaim | undefined {
  if (value === undefined) return undefined;

  const decoded = Option.getOrUndefined(Schema.decodeUnknownOption(StoredGitHubClaim)(value));

  if (decoded === undefined) return undefined;

  const publicId = parsePublicId(decoded.publicId);

  return publicId === undefined ? undefined : { ...decoded, publicId };
}

export const commentPrompt = (event: Exclude<GitHubDelivery, { kind: "review" }>) =>
  `GitHub PR ${event.repository}#${event.number}, comment by @${event.sender}:\n\n${event.content}\n\n${GITHUB_PR_NOTE}`;

type PullHead = { open: boolean; sha: string; ref: string; repository: string | null };

/** Whether `head` is still the open pull request head `review` was made for, on the same repository. */
/**
 * Attempts one remote hand-off makes when the session object cannot take it (an RPC that rejects,
 * or an object that answers it hosts no session): the review is already posted and nothing else
 * will deliver this head's findings, so it is retried on the same request id before it is given up.
 */
export const REMOTE_HANDOFF_ATTEMPTS = 4;

const JOIN_BACKOFF_MAX_MS = 60_000;

const JOIN_ATTEMPTS_MAX = 24 * 60;

const JOIN_SLOW_MS = 5 * 60_000;

const JOIN_BACKSTOP_MS = 15 * 60_000;

const isCurrent = (review: Review, head: PullHead) =>
  head.open && head.sha === review.sha && head.repository === review.repository;

type Checkpoint =
  | {
      phase: "deliver";
      attempts?: number;
      slow?: boolean;
    }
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
  waitForReview?: (previous: string, waiter: string) => Promise<void>;
  /** Posts a comment on the PR. */
  comment: (review: Review, body: string) => Effect.Effect<void, OperationError>;
  previousLive?: (thread: string) => Effect.Effect<boolean | undefined, never>;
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

export type GitHubDeliveryDeps = {
  /** Posts the answer; "superseded" when a review's head moved on, so nothing was posted. */
  reply: (
    event: GitHubDelivery,
    text: string,
  ) => Effect.Effect<"posted" | "superseded", OperationError>;
  /** Marks the command's comment (or a review's PR) as done. Best effort: the answer is already posted. */
  finished: (event: GitHubDelivery) => Effect.Effect<void, OperationError>;
  name?: string;
  ended?: (threadKey: string, deliveryKey: string) => Promise<void>;
} & (
  | { handoff: HandoffDeps; remote?: undefined }
  | { remote: RemoteDeliveryDeps; handoff?: undefined }
);

export type RemoteDeliveryDeps = {
  review: (
    review: Review,
  ) => Effect.Effect<GitHubDeliveryDecision | { notYet: true }, OperationError>;
  pin: (review: Review, conversationId: ConversationId) => Effect.Effect<void, OperationError>;
  handoff: (review: Review, verdict: ReviewVerdict) => Effect.Effect<void, OperationError>;
};

export function githubDelivery(deps: GitHubDeliveryDeps) {
  const { reply, finished, ended, name = "app.github-delivery" } = deps;
  const remote: RemoteDeliveryDeps | undefined = deps.remote;
  const handoff: HandoffDeps | undefined = deps.handoff;

  const handoffPhase = (
    task: HandoffTask,
    runtime: HandoffRuntime,
    context: Context,
  ): Effect.Effect<void, OperationError> => {
    if (remote !== undefined) return remoteHandoff(task, runtime, context, remote.handoff);

    // SAFETY: `githubDelivery` is called with exactly one of the two (GitHubDeliveryDeps), and only
    // `owner` calls it with `handoff`: a delivery task with neither could not finish its review.
    const local = handoff as HandoffDeps;

    return reviewHandoff(task, runtime, context, local);
  };

  return defineTask<GitHubDelivery, Checkpoint, null>({
    name,
    version: 1,
    initial: () => ({ phase: "deliver" }),
    phases: {
      deliver: async (task, runtime, context) => {
        let holding = false;

        try {
          await Effect.runPromise(
            Effect.gen(function* () {
              const conversation = yield* attempt("github.conversation", () =>
                runtime.conversation(task.conversationId, context),
              );

              if (!conversation) return yield* Effect.die("GitHub conversation missing");

              const event = task.input;

              let content: string;
              let requestId: string;

              if (remote) {
                if ("kind" in event) {
                  const review = event;

                  const decision = yield* remote
                    .review(review)
                    .pipe(
                      Effect.catchTag("OperationError", () =>
                        Effect.succeed({ notYet: true as const }),
                      ),
                    );

                  if ("notYet" in decision) {
                    const attempts = (task.state.checkpoint.attempts ?? 0) + 1;

                    const slow =
                      task.state.checkpoint.slow === true || attempts > JOIN_ATTEMPTS_MAX;

                    if (slow && task.state.checkpoint.slow !== true)
                      yield* Effect.logWarning({
                        event: "github_review_join_slow",
                        pull: `${review.repository}#${review.number}`,
                        sha: review.sha,
                        attempts,
                        everyMs: JOIN_SLOW_MS,
                      });

                    holding = true;

                    return yield* attempt("github.join", () =>
                      runtime.sleepUntil(
                        Date.now() +
                          (slow
                            ? JOIN_SLOW_MS
                            : Math.min(2 ** (attempts - 1) * 5_000, JOIN_BACKOFF_MAX_MS)),
                        { phase: "deliver", attempts, ...(slow && { slow: true }) },
                        context,
                      ),
                    );
                  }

                  if ("skip" in decision)
                    return yield* attempt("github.skipped", () =>
                      runtime.commit(
                        () => ({
                          status: "terminal",
                          outcome: { status: "completed", result: null },
                        }),
                        context,
                      ),
                    );

                  yield* remote.pin(review, task.conversationId);

                  content = decision.content;
                  requestId = decision.requestId;
                } else {
                  content = commentPrompt(event);
                  requestId = commentRequestId(event);
                }
              } else if ("kind" in event) {
                if (handoff === undefined)
                  return yield* Effect.die("GitHub review without hand-off deps");

                const local = handoff;
                const review = event;

                let after: TaskId<null> | undefined;
                let previous: string | undefined;

                yield* attempt("github.after", () =>
                  runtime.commit(async (tx) => {
                    const thread = (await tx.doc(GitHubThreads)).threads[reviewThreadKey(review)];

                    after = thread?.after;
                    previous = thread?.previous;

                    return undefined;
                  }, context),
                );

                if (after) {
                  const task = after;
                  yield* attempt("github.after.wait", () => runtime.waitForTask(task, context));
                }

                if (previous !== undefined && handoff.previousLive !== undefined) {
                  const thread = previous;
                  const ask = handoff.previousLive;

                  const register = handoff.waitForReview;

                  if (register !== undefined)
                    yield* attempt("github.after.previous.register", () =>
                      register(thread, reviewThreadKey(review)),
                    ).pipe(Effect.catchTag("OperationError", () => Effect.void));

                  while (true) {
                    if ((yield* ask(thread)) === false) break;

                    yield* attempt("github.after.previous", () =>
                      runtime.sleepUntil(
                        Date.now() + JOIN_BACKSTOP_MS,
                        { phase: "deliver" },
                        context,
                      ),
                    );
                  }
                }

                const decision = yield* reviewDelivery(
                  {
                    reviewer: local.reviewer,
                    head: local.head,
                    pull: local.pull,
                    pin: () => {
                      let lastReview: LastReview | undefined;

                      return attempt("github.pin", () =>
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
                      ).pipe(Effect.map(() => lastReview));
                    },
                  },
                  review,
                );

                if ("skip" in decision)
                  return yield* attempt("github.skipped", () =>
                    runtime.commit(
                      () => ({
                        status: "terminal",
                        outcome: { status: "completed", result: null },
                      }),
                      context,
                    ),
                  );

                content = decision.content;
                requestId = decision.requestId;
              } else {
                content = commentPrompt(event);
                requestId = commentRequestId(event);
              }

              const submission = yield* attempt("github.submit", () =>
                conversation.submit(
                  {
                    type: "input",
                    content,
                    requestId,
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
                        ? message.content.flatMap((part) =>
                            part.type === "text" ? [part.text] : [],
                          )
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
          );
        } finally {
          if (!holding)
            await ended?.(githubThreadKey(task.input), deliveryKey(task.input)).catch(
              () => undefined,
            );
        }
      },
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
          handoffPhase(task, runtime, context).pipe(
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

export const GitHubPromptAnswerSchema = Schema.Union([
  Schema.Struct({ notYet: Schema.Literal(true) }),
  Schema.Struct({ skip: Schema.Literals(["disabled", "stale"]) }),
  Schema.Struct({ content: Schema.String, requestId: Schema.String }),
  Schema.Struct({ error: Schema.String }),
]);

export type GitHubPromptAnswer = typeof GitHubPromptAnswerSchema.Type;

export function readGitHubPromptAnswer(answer: GitHubPromptAnswer): GitHubPromptAnswer | undefined {
  // SAFETY: the answer crossed an object boundary, so another build's shape is read as unknown input
  // and decoded here, before any of it is trusted.
  const wire: unknown = answer;

  return Option.getOrUndefined(Schema.decodeUnknownOption(GitHubPromptAnswerSchema)(wire));
}

export const GitHubHandoffAnswerSchema = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true) }),
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
]);

export type GitHubHandoffAnswer = typeof GitHubHandoffAnswerSchema.Type;

export function readGitHubHandoffAnswer(
  answer: GitHubHandoffAnswer,
): GitHubHandoffAnswer | undefined {
  // SAFETY: as above: an answer that crossed an object boundary.
  const wire: unknown = answer;

  return Option.getOrUndefined(Schema.decodeUnknownOption(GitHubHandoffAnswerSchema)(wire));
}

export type HandoffTask = {
  input: GitHubDelivery;
  state: { checkpoint: Extract<Checkpoint, { phase: "handoff" }> };
};

export type HandoffRuntime = {
  commit: (
    work: (
      tx: Tx,
    ) =>
      | NextTaskState<Checkpoint, null>
      | undefined
      | Promise<NextTaskState<Checkpoint, null> | undefined>,
    context: Context,
  ) => Promise<void>;
  conversation: (id: ConversationId, context: Context) => Promise<ConversationHandle | undefined>;
  sleepUntil: (until: number, checkpoint: Checkpoint, context: Context) => Promise<void>;
  now: () => number;
};

export function reviewHandoff(
  task: HandoffTask,
  runtime: HandoffRuntime,
  context: Context,
  handoff: HandoffDeps,
) {
  return Effect.gen(function* () {
    const { verdict } = task.state.checkpoint;

    const done = {
      status: "terminal",
      outcome: { status: "completed", result: null },
    } as const;

    if (!("kind" in task.input))
      return yield* attempt("github.handoff.done", () => runtime.commit(() => done, context));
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
        ? yield* attempt("github.handoff.target", () => runtime.conversation(owner.id, context))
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
          yield* attempt("github.handoff.remote.failed", () => runtime.commit(() => done, context));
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
  });
}

function remoteHandoff(
  task: HandoffTask,
  runtime: HandoffRuntime,
  context: Context,
  handoff: (review: Review, verdict: ReviewVerdict) => Effect.Effect<void, OperationError>,
): Effect.Effect<void, OperationError> {
  const done = { status: "terminal", outcome: { status: "completed", result: null } } as const;

  const event = task.input;

  if (!("kind" in event))
    return Effect.gen(function* () {
      yield* attempt("github.handoff.done", () => runtime.commit(() => done, context));
    });

  return Effect.gen(function* () {
    yield* handoff(event, task.state.checkpoint.verdict);

    yield* attempt("github.handoff.remote.done", () => runtime.commit(() => done, context));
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

      if (
        state.threads[key]?.id === undefined &&
        parsePublicId(state.threads[key]?.publicId ?? "") === undefined
      )
        delete state.threads[key];

      let thread = state.threads[key];
      // Whether this delivery is the thread's first: only then did `configure` run, so only then
      // does the intake agent's model become the session's own.
      const created = thread === undefined;
      const receipt = thread?.events[deliveryKey(event)];

      const hostedElsewhere =
        thread?.id === undefined && parsePublicId(thread?.publicId ?? "") !== undefined
          ? thread?.publicId
          : undefined;

      if (hostedElsewhere !== undefined)
        return {
          status: 202 as const,
          id: hostedElsewhere,
          taskId: "",
          duplicate: true,
          created: false,
          hostedElsewhere,
        };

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
        const before = review
          ? previousReviewOf(state.threads, state.latestReview, pull, key)
          : undefined;

        const legacyTask = Object.values(legacy?.events ?? {}).at(-1);

        if (before?.after !== undefined) thread.after = before.after;
        else if (before?.previous !== undefined) thread.previous = before.previous;
        else if (legacyTask !== undefined) thread.after = legacyTask;

        if (review) thread.at = Date.now();
      }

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
