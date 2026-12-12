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

/** One GitHub thread's record in `owner` (`GitHubThreads.threads[key]`). */
export type GitHubThreadRecord = {
  /**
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
  /**
   * When this thread's session was admitted (`Date.now()`), for a review whose session lives in
   * an object of its own: the thread record is the only order `owner` has over the reviews of a
   * pull request, and the next review's join reads the newest one older than itself. Absent for a
   * thread hosted here, whose order is `latestReview` and its own task.
   */
  at?: number;
  /**
   * For a review whose session lives in an object of its own: the thread key of the same pull
   * request's previous review, whose own object `owner` asks whether that review is still live
   * (`githubDeliveryLive`). Set only when the previous review lives in an object too: a previous
   * review hosted here is `after`, its task.
   */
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

/**
 * The deliveries one session object has taken (`Agent.githubDeliver`): each delivery's own key to
 * the task that runs it, written in the same commit as the task, so a redelivery — or a call whose
 * answer was lost — finds the task instead of starting a second one.
 *
 * Bounded: the newest `GITHUB_DELIVERY_KEYS_MAX` keys, oldest dropped first. A redelivery whose key
 * was dropped starts a task again; GitHub retries a redelivery for days, not for hundreds of
 * deliveries, so the window covers every redelivery a thread can see.
 */
export const GitHubDeliveries = defineDoc<{
  deliveries: Record<string, { task: TaskId<null>; at: number }>;
}>({
  kind: "app.github-deliveries",
  version: 1,
  scope: "session",
  initial: () => ({ deliveries: {} }),
  checkpointWhen: () => false,
});

/** How many deliveries one session object remembers beyond the reply window below. */
export const GITHUB_DELIVERY_KEYS_MAX = 1_024;

/** The reply window: every delivery younger than this is remembered, whatever the count. */
export const GITHUB_DELIVERY_REPLY_MS = 7 * 24 * 60 * 60_000;

/**
 * What `Agent.githubDeliver` answers `owner`: the task running this delivery, "not yet" while this
 * object has not adopted its session (the creation window: `owner` has written the thread's record
 * before the session exists), or a refusal.
 */
export const GitHubDeliverAnswerSchema = Schema.Union([
  Schema.Struct({ task: Schema.String }),
  Schema.Struct({ notYet: Schema.Literal(true) }),
  Schema.Struct({ error: Schema.String }),
]);

export type GitHubDeliverAnswer = typeof GitHubDeliverAnswerSchema.Type;

/** `answer` read as a delivery answer this build knows, or undefined. */
export function readGitHubDeliverAnswer(
  answer: GitHubDeliverAnswer,
): GitHubDeliverAnswer | undefined {
  // SAFETY: the answer crossed an object boundary, so another build's shape is read as unknown
  // input and decoded here, before any of it is trusted.
  const wire: unknown = answer;

  return Option.getOrUndefined(Schema.decodeUnknownOption(GitHubDeliverAnswerSchema)(wire));
}

/**
 * What `Agent.githubDeliveryLive` answers `owner`: whether the delivery this object took is still
 * running (its task pending, running, waiting, sleeping or completing). A delivery this object has
 * no record of is not live: nothing is running for it here.
 */
export const GitHubDeliveryLiveAnswerSchema = Schema.Struct({ live: Schema.Boolean });

export type GitHubDeliveryLiveAnswer = typeof GitHubDeliveryLiveAnswerSchema.Type;

/** `answer` read as a liveness answer this build knows, or undefined. */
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

/** A review thread key's parts: one reviewed head of one pull request. */
const REVIEW_THREAD_KEY = /^review:([\w.-]+\/[\w.-]+)#(\d+)@([0-9a-f]{40})$/i;

/**
 * The pull request a review thread key names (`review:<repo>#<n>@<sha>`), `repository#number`, or
 * undefined for a key that is not one: a thread whose session this object hosts, or a legacy
 * `review:<pull>`.
 */
export function reviewThreadPull(key: string): string | undefined {
  const match = REVIEW_THREAD_KEY.exec(key);

  return match === null ? undefined : `${match[1]}#${match[2]}`;
}

/** What a review runs after: `owner`'s task for one hosted here, a thread key for one in an object. */
export type ReviewOrder = { after?: TaskId<null>; previous?: string };

/**
 * The review of one pull request that a review admitted now runs after: `owner`'s one answer for
 * both kinds of host, from both ordering records.
 *
 * The newest review thread of the pull request, by the `at` its admission wrote, decides — a thread
 * whose session lives in `owner` answers with its own task (`after`), one in an object answers with
 * its thread key (`previous`), which is what the next review's join asks about. A pull request with
 * no review thread `at` yet (every admission before `at` existed) falls back to `latestReview`, the
 * hosted tasks `owner` keeps.
 */
export function previousReviewOf(
  threads: Readonly<Record<string, GitHubThreadRecord>>,
  latestReview: Readonly<Record<string, TaskId<null>>> | undefined,
  pull: string,
  /** The thread being admitted: never its own predecessor. */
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

/** The delivery key (a review's own idempotency key) a review thread key names, or undefined. */
export function reviewThreadDeliveryKey(key: string): string | undefined {
  const match = REVIEW_THREAD_KEY.exec(key);

  return match === null ? undefined : `review:${match[3]}`;
}

/**
 * A delivery as an RPC receives it: the two shapes a webhook admission makes. Decoded at every
 * boundary that takes one, so a call carrying something else is refused before anything is read.
 */
export const GitHubDeliverySchema = Schema.Union([GitHubEvent, GitHubReview]);

/** The idempotency key a review's first prompt is submitted under: one per reviewed head. */
export const reviewRequestId = (review: Review) =>
  `github:review:${review.repository}#${review.number}:${review.sha}`;

/** The same for a comment's prompt: one per /dolly comment. */
export const commentRequestId = (event: Exclude<GitHubDelivery, { kind: "review" }>) =>
  `github:comment:${event.commentId}`;

/**
 * One delivery's prompt, or why it is skipped. Built in the object that hosts the session today
 * (`githubDelivery`'s deliver phase) and in `owner` for a session in an object of its own
 * (`Agent.githubPrompt`), from the same function so the two cannot drift.
 */
export type GitHubDeliveryDecision =
  | { skip: "disabled" | "stale" }
  | { content: string; requestId: string };

/** What a review's prompt is built from: the reads and the pin main's deliver phase already makes. */
export type ReviewDeliveryDeps = {
  reviewer: HandoffDeps["reviewer"];
  head: HandoffDeps["head"];
  pull: HandoffDeps["pull"];
  /**
   * Runs exactly where main's pin commit runs — after the reviewer and head checks, before the
   * prompt is built — and answers the pull request's last review. A session `owner` hosts pins its
   * own checkout here; a session in an object pins its own, so `owner` only reads the record.
   */
  pin: () => Effect.Effect<LastReview | undefined, OperationError>;
};

/**
 * One review's prompt decision: the review automation's state, the head it is for and the pull
 * request's context, exactly as main's deliver phase reads them, in the same order. A review that
 * was turned off meanwhile, or whose head moved on, is skipped (the newest head's own review covers
 * it); otherwise the prompt carries the pull request's context, the last review and the automation's
 * instructions.
 */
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
  /**
   * The owner fallback it starts on, when its own model could not run (`IntakeAgent.startedOn`):
   * carried through the creation so the object's `begin` records the same start a session `owner`
   * hosts records, and returns to the saved default on the same alarm.
   */
  startedOn?: GitHubFallbackStart;
  /** Epoch ms, from `owner`'s clock, when the session was created (its origin record's `at`). */
  at: number;
};

/** The fallback a GitHub session starts on, as the admission resolved it (see `IntakeAgent`). */
export type GitHubFallbackStart = {
  from: string;
  to: string;
  returnThinkingLevel: string;
  speed?: string;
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
  // Optional, so a marker this build wrote before the field existed still decodes.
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

/** One /dolly comment's prompt: the same words main gives it, and the PR-note it carries. */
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

/**
 * How long a delivery waits before asking `owner` again whether its review's turn has come: 5 s
 * doubling, capped here. With the cap, a waiting review costs at most one `owner` call a minute, and
 * only while another review of the same pull request is still live.
 */
const JOIN_BACKOFF_MAX_MS = 60_000;

/**
 * How many fast asks one review makes before it slows down: 1,440, which is about two days with the
 * 5 s -> 60 s ramp (the last ~1,426 of them at the 60 s ceiling). The wait is
 * main's — on the previous review's task, for as long as it lives — so this is not a stop: past it the
 * delivery logs `github_review_join_slow` once and keeps asking at the ceiling below, for as long as
 * the previous review is live.
 */
const JOIN_ATTEMPTS_MAX = 24 * 60;

/**
 * The slow ceiling a review's join asks at after those 1,440 asks: one `owner` call every five minutes,
 * 288 a day, for as long as the previous review of the pull request lives. Main's join costs nothing
 * while it waits (it sleeps on a task); this one is a poll `owner` answers from its own records, so it
 * is deliberately slow rather than tight.
 */
const JOIN_SLOW_MS = 5 * 60_000;

/**
 * The backstop an `owner`-hosted review sleeps between asks while a previous review lives in an
 * object of its own: a quarter of an hour, woken early by `githubReviewEnded`. Twelve `owner` wakes
 * an hour per waiting review, and only while such a review waits.
 */
const JOIN_BACKSTOP_MS = 15 * 60_000;

const isCurrent = (review: Review, head: PullHead) =>
  head.open && head.sha === review.sha && head.repository === review.repository;

type Checkpoint =
  | {
      phase: "deliver";
      /**
       * How many times this delivery has waited for `owner` to say its review's turn has come (a
       * session in an object: the join within a pull request is `owner`'s record, see `remote`).
       */
      attempts?: number;
      /** Set once the join has passed its fast phase: it never ends itself, it just asks slower. */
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
  /**
   * Registers a review's thread on the object that hosts the review it waits on, so that object can
   * wake it when it ends (`githubReviewEnded`). Best effort: the waiting task's own slow sleep is
   * the backstop. Absent only in a build that predates the notification.
   */
  waitForReview?: (previous: string, waiter: string) => Promise<void>;
  /** Posts a comment on the PR. */
  comment: (review: Review, body: string) => Effect.Effect<void, OperationError>;
  /**
   * Whether the review of the same pull request that this one follows, whose session lives in an
   * object of its own, is still running: `true` while it is (or while its delivery has not been
   * taken yet), `false` once it ended however it ended, and `undefined` when that object could not
   * answer — which the join treats as "not yet" and asks again.
   */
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

/**
 * Which half of a delivery this object runs: a thread `owner` hosts has every read and write here
 * (`handoff`), while a thread whose session lives in an object of its own has none of them here and
 * calls `owner` instead (`remote`). Exactly one, which is what the union says.
 */
export type GitHubDeliveryDeps = {
  /** Posts the answer; "superseded" when a review's head moved on, so nothing was posted. */
  reply: (
    event: GitHubDelivery,
    text: string,
  ) => Effect.Effect<"posted" | "superseded", OperationError>;
  /** Marks the command's comment (or a review's PR) as done. Best effort: the answer is already posted. */
  finished: (event: GitHubDelivery) => Effect.Effect<void, OperationError>;
  /**
   * The task's registered name. One per kind of host: a session in an object of its own runs the
   * same task under its own name, so the two never share a record.
   */
  name?: string;
  /**
   * Called once when this delivery's turn has ENDED - answered, skipped, superseded or failed - so
   * `owner` can wake the reviews waiting on it. A `finally` around the phase runs it for a thrown
   * step too; an external abort kills the fiber, so the object's own sweep covers that one. Best
   * effort: a failure here costs a wake, never the delivery.
   */
  ended?: (threadKey: string, deliveryKey: string) => Promise<void>;
} & (
  | { handoff: HandoffDeps; remote?: undefined }
  | { remote: RemoteDeliveryDeps; handoff?: undefined }
);

/**
 * The `owner` calls a delivery makes when its session lives in an object of its own: the prompt and
 * the hand-off are `owner`'s answers (`githubPrompt`, `githubHandoff`), and this task runs the half
 * that must live with the conversation — the checkout's pin, the submit, the wait, the reply and
 * the reaction.
 */
export type RemoteDeliveryDeps = {
  /** The review's prompt, the reason it is skipped, or "not yet": `owner`'s own records decide. */
  review: (
    review: Review,
  ) => Effect.Effect<GitHubDeliveryDecision | { notYet: true }, OperationError>;
  /**
   * Pin this session's own checkout to the review's head, before its first submit: the conversation
   * is the task's own, a number this object minted (never one of `owner`'s).
   */
  pin: (review: Review, conversationId: ConversationId) => Effect.Effect<void, OperationError>;
  /** The hand-off, run in `owner` (`githubHandoff`): main's own code, there. */
  handoff: (review: Review, verdict: ReviewVerdict) => Effect.Effect<void, OperationError>;
};

export function githubDelivery(deps: GitHubDeliveryDeps) {
  const { reply, finished, ended, name = "app.github-delivery" } = deps;
  // Read once: the deliver phase branches on `remote`, and the hand-off phase picks the body.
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
        // Whether this pass of the phase HANDS THE DELIVERY BACK rather than ending it: a join sleep
        // between its own asks, or a wait inside it. `ended` announces a turn that has ENDED - the
        // review answered, skipped, posted, failed or aborted for good - and the pass that only parks
        // the delivery has ended nothing: announcing it would tell the review waiting on this one that
        // it already ran, and its own later end would find the marker taken (wake tests, A, B, C).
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
                // A session in an object of its own: `owner` decides the prompt, this object pins its
                // own checkout, and the hand-off is `owner`'s call later. The join within a pull
                // request is `owner`'s too: it answers "not yet" while the previous review of the pull
                // request is still live, and this task waits with its own backoff — 5 s doubling to a
                // 60 s ceiling, so one `owner` call a minute per waiting review, and only while two
                // reviews of one pull request overlap. Main waits on the previous review's task with no
                // bound, and so does this: after a day it logs `github_review_join_slow` once and asks at
                // a 5-minute ceiling, and it never ends the delivery by itself.
                if ("kind" in event) {
                  const review = event;

                  const decision = yield* remote.review(review).pipe(
                    // An `owner` that cannot answer (a restart, an older build without the method) is
                    // "not yet": the review has not run, and the next attempt asks again.
                    Effect.catchTag("OperationError", () =>
                      Effect.succeed({ notYet: true as const }),
                    ),
                  );

                  if ("notYet" in decision) {
                    const attempts = (task.state.checkpoint.attempts ?? 0) + 1;

                    const slow =
                      task.state.checkpoint.slow === true || attempts > JOIN_ATTEMPTS_MAX;

                    // One log when the wait passes its fast phase, and never a stop: the delivery ends
                    // when the previous review ends, the automation is off, or the head moved on.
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
                // A thread this object hosts has owner's own reads (the factory's union says so):
                // without them this review cannot be built, and guessing would post the wrong prompt.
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
                  // A wait, not an end: it resolves with the task it waits on, and rejects when this
                  // invocation ends under it, which leaves the delivery exactly where it was.
                  holding = true;
                  yield* attempt("github.after.wait", () => runtime.waitForTask(task, context));
                  holding = false;
                }

                // The previous review of this pull request may live in an object of its own: its task
                // is that object's, so `owner` asks it, with the same backoff. Nothing here ends the
                // delivery and nothing here gives up: the answer is the delivery's own record - its
                // inbox (accepted, not yet taken) and the object's task (`previousLive`) - so a
                // predecessor that has ended releases this one, and only one still coming (or one
                // `owner` cannot see) keeps the wait running.
                if (previous !== undefined && handoff.previousLive !== undefined) {
                  const thread = previous;
                  const ask = handoff.previousLive;

                  // The predecessor's own object tells `owner` when it ends (`githubReviewEnded`),
                  // which wakes this task at once. This is the backstop: ONE sleep per wake, a
                  // quarter of an hour apart, and nothing here ends the delivery - only the
                  // predecessor saying it ended (or the automation being off) moves on.
                  // Register once, before the first sleep: the predecessor's object calls
                  // `owner.githubReviewEnded` when it ends, which wakes this task at once.
                  const register = handoff.waitForReview;

                  if (register !== undefined)
                    yield* attempt("github.after.previous.register", () =>
                      register(thread, reviewThreadKey(review)),
                    ).pipe(Effect.catchTag("OperationError", () => Effect.void));

                  while (true) {
                    if ((yield* ask(thread)) === false) break;

                    holding = true;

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
                    // Main's pin commit, unchanged: this session's own checkout, and the PR's last
                    // review for the prompt.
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
          // Exactly once per delivery, and only for a pass that ended it. A pass that parked keeps
          // quiet: its wake re-runs this phase, and THAT pass announces the end if it is one. A pass
          // killed from outside may reach here too, or not at all; the object's own sweep
          // (`sweepEndedReviews`) is what covers an end no pass managed to report.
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

/**
 * What `Agent.githubPrompt` answers the session object that asked: the prompt to submit, the reason
 * its review is skipped (reviews turned off, or the head moved on), "not yet" while the previous
 * review of the pull request is still live, or a refusal (the caller is not this thread's session, or
 * `owner` could not decide).
 */
export const GitHubPromptAnswerSchema = Schema.Union([
  Schema.Struct({ notYet: Schema.Literal(true) }),
  Schema.Struct({ skip: Schema.Literals(["disabled", "stale"]) }),
  Schema.Struct({ content: Schema.String, requestId: Schema.String }),
  Schema.Struct({ error: Schema.String }),
]);

export type GitHubPromptAnswer = typeof GitHubPromptAnswerSchema.Type;

/** `answer` read as a prompt answer this build knows, or undefined: it crosses an object boundary. */
export function readGitHubPromptAnswer(answer: GitHubPromptAnswer): GitHubPromptAnswer | undefined {
  // SAFETY: the answer crossed an object boundary, so another build's shape is read as unknown input
  // and decoded here, before any of it is trusted.
  const wire: unknown = answer;

  return Option.getOrUndefined(Schema.decodeUnknownOption(GitHubPromptAnswerSchema)(wire));
}

/** What `Agent.githubHandoff` answers: `owner` ran the hand-off, or it could not be reached. */
export const GitHubHandoffAnswerSchema = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true) }),
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.String }),
]);

export type GitHubHandoffAnswer = typeof GitHubHandoffAnswerSchema.Type;

/** `answer` read as a hand-off answer this build knows, or undefined. */
export function readGitHubHandoffAnswer(
  answer: GitHubHandoffAnswer,
): GitHubHandoffAnswer | undefined {
  // SAFETY: as above: an answer that crossed an object boundary.
  const wire: unknown = answer;

  return Option.getOrUndefined(Schema.decodeUnknownOption(GitHubHandoffAnswerSchema)(wire));
}

/** The slice of a delivery task the hand-off reads: its input and what the review concluded. */
export type HandoffTask = {
  input: GitHubDelivery;
  state: { checkpoint: Extract<Checkpoint, { phase: "handoff" }> };
};

/**
 * What one hand-off run may do, wherever it runs: the task in the object that hosts the session, or
 * an `owner` RPC behind it (`Agent.githubHandoff`). Both satisfy it with the same calls, which is what
 * lets one function be the only hand-off code there is.
 */
export type HandoffRuntime = {
  /** One transaction, with the same state shape a task's own commits use. */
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

/**
 * The hand-off phase's body: what a posted review does with the session that opened the pull request
 * — record what it concluded, decide a fix round, deliver the findings (to a conversation here, or
 * over `deliver` to one in its own object), announce a capped loop or an unavailable session, and
 * comment on the PR. Shared by the task that runs in the object hosting the session and by
 * `owner`'s `githubHandoff` RPC, unchanged from the version that lived in this phase.
 */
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

/**
 * The hand-off of a review whose session lives in an object of its own: one `owner` call runs main's
 * own hand-off code there (`githubHandoff`), and this task records the outcome. A failure is logged
 * and finishes the task, exactly as the local path gives a missed hand-off up: the review itself is
 * already posted, so it costs a fix round, never the review.
 */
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

      // A record whose `publicId` names no session names no host at all: it is dropped here, so the
      // thread takes `owner`'s own path below and is recovered (with a conversation), instead of
      // failing every delivery to it for ever.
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

      // A thread whose session lives in an object of its own has no conversation here to queue a task
      // in: this commit is where its record is read anyway, so it answers the session it names and
      // writes nothing. The caller delivers to that object (`Agent.deliverGitHubObject`), which is
      // also what a switch that was turned off again leaves working: the switch decides where a new
      // thread's session starts, never where an existing one answers.
      // A record this build cannot read names no session to deliver to: `owner`'s own path takes the
      // thread instead of refusing every delivery to it for ever (`admitGitHubObject` logs it once).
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

        // Reviews of one PR run one after another, each after the previous head's — whether that
        // head's session lives here (a task to wait for) or in an object (its thread, asked).
        const before = review
          ? previousReviewOf(state.threads, state.latestReview, pull, key)
          : undefined;

        const legacyTask = Object.values(legacy?.events ?? {}).at(-1);

        if (before?.after !== undefined) thread.after = before.after;
        else if (before?.previous !== undefined) thread.previous = before.previous;
        else if (legacyTask !== undefined) thread.after = legacyTask;

        if (review) thread.at = Date.now();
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
