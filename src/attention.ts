import * as Schema from "effect/Schema";

export type AttentionReason = "question" | "pr_ready" | "failed";

export type Attention = { reason: AttentionReason; at: number; detail?: string };

export const ASK_OWNER_TOOL_NAME = "ask_owner";

export const AskOwnerInput = Schema.Struct({ question: Schema.String });

export const askOwnerDescription =
  "Flag this session as needing the owner: call it once, just before you end your turn, when you are stopping because only the owner can answer a question or make a decision (a product or taste choice, missing access or credentials, a conflict you can't resolve confidently, a review finding you disagree with). question: the question or decision in one or two sentences. Then end your turn with it in your reply. The sidebar marks the session until the owner opens or prompts it. Don't call it for routine wrap-ups, offers of further work or interim status, and never just to report that work is done. Only top-level sessions have it: a spawned session hands decisions to its parent with send_to_session instead.";

export const askOwnerKey = (conversationId: string) => `session-ask:${conversationId}`;

export type AskOwnerMarker = { question: string; at: number };

export const QUESTION_CHARS = 200;

const PASSED = new Set(["SUCCESS"]);

const NEUTRAL = new Set(["NEUTRAL", "SKIPPED"]);

export type PullReadiness = {
  open: boolean;
  draft: boolean;
                                                                     
  mergeable: string | undefined;
                                                                                   
  checks: readonly { state: string; count: number }[];
                                                                          
  trustedThreads: number;
                                                                                     
  threadsComplete: boolean;
                                                                    
  automaticReviewOnHead: boolean;
};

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

export function sessionAttention(input: {
  running: boolean;
  failed?: { at: number; error: string } | undefined;
  question?: { at: number; text: string } | undefined;
                                                                                      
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
