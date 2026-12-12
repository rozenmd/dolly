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
import { exceptionDetails } from "./diagnostics";
import {
  ConversationWorkspace,
  pinReviewWorkspace,
  READ_ONLY_TOOLS,
  workspaceConfig,
} from "./workspace";
import { deliveryKey, type GitHubDelivery, type GitHubReview } from "./github-webhook";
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

const GITHUB_PR_NOTE =
  "To change this PR, read it with github read_pull_request. If it is open and head.repository is this repository, commit to its head branch and push with git push origin HEAD:<head.ref> (force-push only when you rewrote history). If it is closed, merged or from a fork, push to this session's branch and open a new PR instead.";

export const GitHubThreads = defineDoc<{
  threads: Record<
    string,
    {
      id: ConversationId;
      events: Record<string, TaskId<null>>;
                                                                                         
      after?: TaskId<null>;
    }
  >;
                                                              
  latestReview?: Record<string, TaskId<null>>;
}>({
  kind: "app.github-threads",
  version: 1,
  scope: "session",
  initial: () => ({ threads: {} }),
  checkpointWhen: () => false,
});

type Review = typeof GitHubReview.Type;

const reviewThreadKey = (review: Pick<Review, "repository" | "number" | "sha">) =>
  `review:${review.repository}#${review.number}@${review.sha}`;

const commentPrompt = (event: Exclude<GitHubDelivery, { kind: "review" }>) =>
  `GitHub PR ${event.repository}#${event.number}, comment by @${event.sender}:\n\n${event.content}\n\n${GITHUB_PR_NOTE}`;

type PullHead = { open: boolean; sha: string; ref: string; repository: string | null };

const REMOTE_HANDOFF_ATTEMPTS = 4;

const isCurrent = (review: Review, head: PullHead) =>
  head.open && head.sha === review.sha && head.repository === review.repository;

type Checkpoint =
  | { phase: "deliver" }
  | { phase: "reply"; text: string; attempts: number; verdict?: ReviewVerdict }
  | { phase: "handoff"; text: string; verdict: ReviewVerdict; attempts?: number };

export type HandoffOwner =
  | { kind: "conversation"; id: ConversationId; slack?: SlackThread }
  | { kind: "remote"; publicId: string };

export type HandoffDeps = {

  reviewer: (review: Review) => Effect.Effect<{ prompt: string } | undefined, OperationError>;
                                                                                              
  head: (review: Review) => Effect.Effect<PullHead, OperationError>;
                                                                                    
  pull: (review: Review) => Effect.Effect<PullReviewContext, OperationError>;

  owner: (review: Review) => Promise<HandoffOwner | "unavailable" | undefined>;

  remote: (
    publicId: string,
    message: { requestId: string; content: string },
  ) => Promise<{ ok: true } | { ok: false; error: string; permanent?: true }>;
                                                                                         
  slackNotice: ReturnType<typeof slackNotice>;
                                   
  comment: (review: Review, body: string) => Effect.Effect<void, OperationError>;
};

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
                                                                                             
  reply: (
    event: GitHubDelivery,
    text: string,
  ) => Effect.Effect<"posted" | "superseded", OperationError>;
                                                                                                           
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

            yield* attempt("github.handoff.record", () =>
              runtime.commit(async (tx) => {
                const state = await tx.doc(ReviewHandoffs);
                const current = state.pulls[key];

                if (current) recorded = { ...current };

                state.pulls[key] = {
                  ...state.pulls[key],
                  rounds: state.pulls[key]?.rounds ?? 0,
                  lastReview: { ...verdict, sha: review.sha, at: runtime.now() },
                };

                return undefined;
              }, context),
            );

            const enabled = (yield* handoff.reviewer(review)) !== undefined;

            const head = enabled ? yield* handoff.head(review) : undefined;
            const current = head !== undefined && isCurrent(review, head);

            const found =
              head && current
                ? yield* attempt("github.handoff.owner", () => handoff.owner(review))
                : undefined;

            const owner = found === "unavailable" ? undefined : found;
            const pull = owner ? yield* handoff.pull(review) : undefined;
            const findings = pull ? openFeedback(pull, review.sha) : undefined;

            const target =
              owner?.kind === "conversation" && findings
                ? yield* attempt("github.handoff.target", () =>
                    runtime.conversation(owner.id, context),
                  )
                : undefined;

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

                  return undefined;
                }

                if (!target) return done;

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

                if (sent.permanent === true) {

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
                                                                                                  
  started?: (tx: Tx, conversationId: ConversationId, taskId: TaskId<null>) => Promise<void>,
) {
  return yield* attempt("github.intake", () =>
    harness.commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);
      const review = "kind" in event;

      const pull = `${event.repository}#${event.number}`;
      const key = "kind" in event ? reviewThreadKey(event) : pull;

      const legacy = review ? state.threads[`review:${pull}`] : undefined;
      const legacyReceipt = legacy?.events[deliveryKey(event)];

      if (legacy && legacyReceipt)
        return {
          status: 202 as const,
          id: String(legacy.id),
          conversation: legacy.id,
          taskId: String(legacyReceipt),
          duplicate: true,
          created: false,
        };

      let thread = state.threads[key];

      const created = thread === undefined;
      const receipt = thread?.events[deliveryKey(event)];

      if (receipt)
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

        if (review) (await tx.doc(AgentDoc, conversation.id)).tools = [...READ_ONLY_TOOLS];
        const workspace = await tx.doc(ConversationWorkspace, conversation.id);
        workspace.config = workspaceConfig(
          { repository: event.repository, ref: `refs/pull/${event.number}/head` },
          String(conversation.id),
          { readOnly: review },
        );
        thread = { id: conversation.id, events: {} };

        const previous = review
          ? (state.latestReview?.[pull] ?? Object.values(legacy?.events ?? {}).at(-1))
          : undefined;

        if (previous) thread.after = previous;
      }

      const taskId = await tx.createTask(delivery, event, {
        conversationId: thread.id,
        ownership: { kind: "conversation" },
        background: true,
      });

      state.threads[key] = {
        ...thread,
        events: { ...thread.events, [deliveryKey(event)]: taskId },
      };

      if (review) {
        state.latestReview = { ...state.latestReview, [pull]: taskId };
        await started?.(tx, thread.id, taskId);
      }

      return {
        status: 202 as const,
        id: String(thread.id),
        conversation: thread.id,
        taskId: String(taskId),
        duplicate: false,
        created,
      };
    }, BACKGROUND_CONTEXT),
  );
});
