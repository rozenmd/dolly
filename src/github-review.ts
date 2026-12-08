import type { PullReadiness } from "./attention";

/** Lines a review comment may target in one file's unified diff patch, per side. */
export function commentableLines(patch: string) {
  const left = new Set<number>();
  const right = new Set<number>();
  let old = 0;
  let next = 0;
  let inHunk = false;

  for (const line of patch.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);

    if (hunk) {
      old = Number(hunk[1]);
      next = Number(hunk[2]);
      inHunk = true;
      continue;
    }

    if (!inHunk || line.startsWith("\\")) continue;

    if (line.startsWith("+")) right.add(next++);
    else if (line.startsWith("-")) left.add(old++);
    else {
      left.add(old++);
      right.add(next++);
    }
  }

  return { LEFT: left, RIGHT: right };
}

type Anchor = {
  readonly path: string;
  readonly line: number;
  readonly side: "LEFT" | "RIGHT";
  readonly start_line?: number;
  readonly start_side?: "LEFT" | "RIGHT";
};

/**
 * Explains why each comment cannot anchor to the diff, instead of GitHub's opaque 422.
 * `patches` maps changed paths to their patch, or undefined when GitHub omitted it.
 */
export function invalidAnchors(
  comments: readonly Anchor[],
  patches: ReadonlyMap<string, string | undefined>,
) {
  const problems: string[] = [];

  comments.forEach((comment, index) => {
    const where = `comment ${index} (${comment.path}:${comment.line} ${comment.side})`;

    if (!patches.has(comment.path)) {
      problems.push(`${where}: file is not changed in this pull request`);

      return;
    }

    const patch = patches.get(comment.path);

    if (patch === undefined) {
      problems.push(`${where}: GitHub has no text diff for this file (binary or too large)`);

      return;
    }

    const lines = commentableLines(patch);

    if (!lines[comment.side].has(comment.line))
      problems.push(`${where}: line is outside the diff hunks on the ${comment.side} side`);

    if (comment.start_line !== undefined) {
      const side = comment.start_side ?? comment.side;

      if (!lines[side].has(comment.start_line))
        problems.push(`${where}: start_line ${comment.start_line} is outside the diff on ${side}`);
      else if (side === comment.side && comment.start_line >= comment.line)
        problems.push(`${where}: start_line must be before line`);
    }
  });

  return problems;
}

/**
 * Stamped by the host on every automatic review's body. GitHub also files each thread reply as a
 * bodiless review on the head it was made at, so only this marks Dolly's actual review of a head.
 */
export const AUTOMATIC_REVIEW_MARKER = "<!-- dolly:automatic-review -->";

/**
 * Footer earlier versions appended to every review body and comment. Nothing posts it any more; it
 * is only recognized on reviews posted before the stamp.
 */
const LEGACY_REVIEW_FOOTER = "<sub>— posted by Dolly</sub>";

/**
 * Whether a review body (of this App's, on the head) is its automatic review: stamped, or, for
 * reviews posted before the stamp, carrying the footer earlier versions ended every body with. The
 * bodiless records GitHub files for thread replies match neither.
 */
export const isAutomaticReview = (body: string | null | undefined) =>
  body?.includes(AUTOMATIC_REVIEW_MARKER) === true || body?.includes(LEGACY_REVIEW_FOOTER) === true;

/**
 * `body` with the automatic-review stamp added, cut to fit `limit` so a body the tool accepted
 * stays valid once stamped.
 */
export function stampAutomaticReview(body: string, limit: number) {
  const stamp = `\n\n${AUTOMATIC_REVIEW_MARKER}`;

  return `${body.slice(0, Math.max(0, limit - stamp.length))}${stamp}`;
}

/**
 * What the posting code read about a pull request when it published an automatic review: the fields
 * attention.ts judges readiness by (draft, mergeability, the head's checks), the head the review is
 * about, and the head the read actually saw. `"unread"` means the read failed, which is never a pass.
 */
export type ReviewPostState =
  | (Pick<PullReadiness, "draft" | "mergeable" | "checks"> & {
      /** The commit this review covers. */
      reviewed: string;
      /** The head the read saw: the same commit, unless a push landed while the review ran. */
      head: string;
    })
  | "unread";

/** Rollup states that passed. NEUTRAL and SKIPPED neither block a merge nor count as a pass. */
const PASSING_CHECKS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

/** Rollup states that will not pass without someone acting: a failure, or CI waiting on a person. */
const FAILING_CHECKS = new Set([
  "FAILURE",
  "ERROR",
  "TIMED_OUT",
  "STARTUP_FAILURE",
  "ACTION_REQUIRED",
  "CANCELLED",
]);

/**
 * What a head's checks say: `failed`, `pending` while any is unsettled, `none` when nothing has run
 * on it, `passed` once each passed. No checks is not a pass: nothing verified the head.
 */
function checkVerdict(checks: PullReadiness["checks"]): "failed" | "pending" | "none" | "passed" {
  const live = checks.filter((row) => row.count > 0);

  if (live.some((row) => FAILING_CHECKS.has(row.state.toUpperCase()))) return "failed";

  if (!live.length) return "none";

  return live.every((row) => PASSING_CHECKS.has(row.state.toUpperCase())) ? "passed" : "pending";
}

/**
 * The line an automatic review opens with when the pull request is not ready to merge: a draft, a
 * conflict with its base, checks that failed, are still running or never ran on the reviewed head,
 * or a head that moved while the review ran. Undefined when none of those holds, where the
 * reviewer's own verdict stands.
 *
 * This is written by the posting code, not the model, on purpose: a review of a draft, a conflicted
 * pull request or one whose checks are unsettled must never open with "Safe to merge", whatever the
 * review or an owner's custom prompt said.
 */
export function reviewStateLine(state: ReviewPostState): string | undefined {
  // A read that failed knows nothing about the head, so it only ever adds the caveat below.
  if (state === "unread") return undefined;

  const parts: string[] = [];

  if (state.head !== state.reviewed) parts.push("the head has moved since this review started");

  if (state.draft) parts.push("draft");

  if (state.mergeable?.toUpperCase() === "CONFLICTING") parts.push("conflicts with its base");

  // Another head has other checks: only the reviewed head's say anything about this review.
  if (state.head === state.reviewed) {
    const head = state.reviewed.slice(0, 7);
    const verdict = checkVerdict(state.checks);

    if (verdict === "failed") parts.push(`checks are failing on ${head}`);
    else if (verdict === "pending") parts.push(`checks are still running on ${head}`);
    else if (verdict === "none") parts.push(`no checks have run on ${head}`);
  }

  if (!parts.length) return undefined;

  const joined =
    parts.length === 1 ? parts[0]! : `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)!}`;

  return `${joined[0]!.toUpperCase()}${joined.slice(1)}: not ready to merge.`;
}

/**
 * What the review says last when the read couldn't settle the question it is judged on: a
 * mergeability GitHub hasn't computed, or a state read that failed. It is a caveat, not a verdict:
 * the review's own words stand, and only its merge-readiness claim is dropped.
 */
export function reviewStateCaveat(state: ReviewPostState): string | undefined {
  if (state === "unread")
    return "The pull request's state could not be read, so this review doesn't confirm it is ready to merge.";

  const mergeable = state.mergeable?.toUpperCase();

  return mergeable === "MERGEABLE" || mergeable === "CONFLICTING"
    ? undefined
    : "GitHub hasn't worked out whether it merges cleanly yet.";
}

/** A merge-readiness claim, wherever it sits in a sentence: "Safe to merge", "safe once fixed". */
const MERGE_CLAIM = /safe\s+(?:to merge|once)/i;

/**
 * The reviewer's words without the merge-readiness claims in its first line. A claim can turn up
 * anywhere in it ("Safe to merge 🎉", "Verdict: Safe to merge", "No blocking findings. Safe to
 * merge after the P1"), and none may survive into a review of a pull request that isn't ready.
 */
function withoutMergeClaims(body: string) {
  const [first = "", ...rest] = body.split("\n");
  // Emphasis markers sit between a sentence's full stop and the space after it ("**Safe.** Yes").
  const sentences = first.split(/(?<=[.!?][*_]{0,2})\s+/);
  const kept = sentences.filter((sentence) => !MERGE_CLAIM.test(sentence));

  return [kept.join(" ").trim(), ...rest].join("\n").trim();
}

/**
 * The body to post. A pull request that isn't ready leads with the state line instead of the
 * reviewer's claim, and keeps the rest of its words; a question the read couldn't settle (an
 * uncomputed mergeability, a failed read) is a caveat at the end, so the findings still read as
 * the reviewer wrote them. A ready pull request keeps its verdict untouched.
 */
export function reviewBody(body: string, state: ReviewPostState) {
  const line = reviewStateLine(state);
  const caveat = reviewStateCaveat(state);

  if (!line && !caveat) return body;

  return [line, withoutMergeClaims(body), caveat].filter(Boolean).join(" ");
}

/** Keeps the agent's output bounded: patches past the budget are dropped and flagged. */
export function budgetPatches<F extends { readonly patch?: string }>(
  files: readonly F[],
  budget: number,
) {
  let used = 0;

  return files.map((file) => {
    const size = file.patch?.length ?? 0;

    if (used + size <= budget) {
      used += size;

      return { ...file, patch_truncated: false };
    }

    return { ...file, patch: undefined, patch_truncated: file.patch !== undefined };
  });
}
