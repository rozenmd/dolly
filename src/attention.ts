import * as Schema from "effect/Schema";

/**
 * "Needs attention": a narrow signal that the owner, not an agent, has to act on a session. Three
 * reasons, each from state Dolly already keeps:
 * - `question`: the session's latest answered run called ask_owner (a top-level session only).
 * - `pr_ready`: a pull request the session opened is verified ready to merge (`pullReady`).
 * - `failed`: its latest run ended on a model or harness error (not a stop or cancel).
 * The owner opening or prompting the session marks it seen (`attentionSeenAt`), so only reasons
 * newer than that show. A running session has none: its run may still settle it.
 */
export type AttentionReason = "question" | "pr_ready" | "failed";

export type Attention = { reason: AttentionReason; at: number; detail?: string };

export const ASK_OWNER_TOOL_NAME = "ask_owner";

export const AskOwnerInput = Schema.Struct({ question: Schema.String });

export const askOwnerDescription =
  "Flag this session as needing the owner: call it once, just before you end your turn, when you are stopping because only the owner can answer a question or make a decision (a product or taste choice, missing access or credentials, a conflict you can't resolve confidently, a review finding you disagree with). question: the question or decision in one or two sentences. Then end your turn with it in your reply. The sidebar marks the session until the owner opens or prompts it. Don't call it for routine wrap-ups, offers of further work or interim status, and never just to report that work is done. Only top-level sessions have it: a spawned session hands decisions to its parent with send_to_session instead.";

/** Where a top-level session's pending ask_owner waits for its run to end (session-status.ts). */
export const askOwnerKey = (conversationId: string) => `session-ask:${conversationId}`;

/** Saved by ask_owner; the run's afterRun moves it onto that run's status. */
export type AskOwnerMarker = { question: string; at: number };

/** Where a question is cut for the sidebar and listings. */
export const QUESTION_CHARS = 200;

/** A check rollup state that passed. NEUTRAL and SKIPPED neither block nor count as a pass. */
const PASSED = new Set(["SUCCESS"]);

const NEUTRAL = new Set(["NEUTRAL", "SKIPPED"]);

/** What one read of a pull request says about whether it is ready to merge. */
export type PullReadiness = {
  open: boolean;
  draft: boolean;
  /** GraphQL's MergeableState: MERGEABLE, CONFLICTING or UNKNOWN. */
  mergeable: string | undefined;
  /** Count per uppercase rollup state, check runs and commit statuses together. */
  checks: readonly { state: string; count: number }[];
  /** Unresolved, not outdated review threads a trusted author started. */
  trustedThreads: number;
  /** Whether every review thread was read; an unread page could hold an open one. */
  threadsComplete: boolean;
  /** Whether this App's automatic review of the head has posted. */
  automaticReviewOnHead: boolean;
};

/**
 * Ready to merge: open, not a draft, mergeable, at least one check passed on the head with none
 * pending, failed or otherwise unsettled, no unresolved trusted review thread and, while the
 * automatic review is enabled, its review of the head posted. A PR with no checks at all is not
 * ready: nothing verified it.
 */
export function pullReady(read: PullReadiness, automaticReview: boolean) {
  const live = read.checks.filter((row) => row.count > 0);

  return (
    read.open &&
    !read.draft &&
    read.mergeable?.toUpperCase() === "MERGEABLE" &&
    live.some((row) => PASSED.has(row.state.toUpperCase())) &&
    live.every(
      (row) => PASSED.has(row.state.toUpperCase()) || NEUTRAL.has(row.state.toUpperCase()),
    ) &&
    read.threadsComplete &&
    read.trustedThreads === 0 &&
    (!automaticReview || read.automaticReviewOnHead)
  );
}

/**
 * The attention a listed session shows, or undefined. Reasons the owner has already seen (at or
 * before `seenAt`) don't count; a failure wins, then a question, then a ready pull request.
 */
export function sessionAttention(input: {
  running: boolean;
  failed?: { at: number; error: string } | undefined;
  question?: { at: number; text: string } | undefined;
  /** When the session's own pull request was first seen ready on its current head. */
  pullReadySince?: number | undefined;
  seenAt?: number | undefined;
}): Attention | undefined {
  if (input.running) return undefined;
  const seen = input.seenAt ?? 0;

  if (input.failed && input.failed.at > seen)
    return { reason: "failed", at: input.failed.at, detail: input.failed.error };

  if (input.question && input.question.at > seen)
    return { reason: "question", at: input.question.at, detail: input.question.text };

  if (input.pullReadySince !== undefined && input.pullReadySince > seen)
    return { reason: "pr_ready", at: input.pullReadySince };

  return undefined;
}
