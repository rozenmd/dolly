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
 * What a review left with no words posts. Which line depends on the review's own inline findings:
 * it must never say it found nothing while its inline comments say otherwise.
 */
const NO_FINDINGS = "No blocking findings in this diff.";
const SEE_COMMENTS = "See the inline comments.";

/**
 * A positive merge-readiness claim, wherever it sits in a sentence and however it is written:
 * "Safe to merge", "Ready to merge", "Good to merge", "safe-to-merge". It may wrap a line.
 */
const MERGE_CLAIM = /\b(?:safe|ready|good)[\s-]+to[\s-]+merge\b/gi;

/** Before a claim, in its own clause, the words that make it a denial: "not safe to merge". */
const NEGATED_CLAIM = /\b(?:not|never|isn'?t|aren'?t|wasn'?t|weren'?t|no longer)\b[^.!?;]*$/i;

/** A clause a negation does not reach across: "not covered, but otherwise safe to merge" claims. */
const CLAUSE_BREAK = /[,;:—–]|\s-(?=\s)|\b(?:but|and|so|yet|though|although|because|while)\b/i;

/**
 * What stands in place of a claim: the review makes no readiness claim, and the pull request's
 * draft, check and merge state stays GitHub's to show.
 */
const UNCONFIRMED = "unconfirmed";

/** A sentence holding nothing but the claim: punctuation, emphasis and emoji don't count. */
const ONLY_PUNCTUATION = /^[\s\p{P}\p{S}]*$/u;

/**
 * `sentence` with its merge-readiness claims replaced by "unconfirmed", or "" when the claim was all
 * it said. Only the claim goes: a finding sharing the sentence with it survives, and a condition the
 * reviewer attached ("safe to merge after the P1 is fixed") stays in place, so cutting a claim never
 * turns a blocking sentence into an all-clear. A denial ("It is not safe to merge until…") is not a
 * claim and is left exactly as written.
 */
function withoutClaim(sentence: string) {
  const claim = [...sentence.matchAll(MERGE_CLAIM)].find(
    (match) => !isDenied(sentence, match.index),
  );

  if (!claim) return sentence;

  if (ONLY_PUNCTUATION.test(sentence.replace(MERGE_CLAIM, ""))) return "";

  return sentence.replace(MERGE_CLAIM, (text: string, offset: number) =>
    isDenied(sentence, offset) ? text : UNCONFIRMED,
  );
}

/** Whether a `not` in the claim's own clause denies it, as in "it is not safe to merge". */
function isDenied(sentence: string, offset: number) {
  return NEGATED_CLAIM.test(sentence.slice(0, offset).split(CLAUSE_BREAK).at(-1) ?? "");
}

/**
 * The reviewer's words with their merge-readiness claims taken out, across the lines above the first
 * blank line (the verdict sits there, and a claim may wrap). No claim is posted, on a ready pull
 * request or an unready one: whether it is a draft, conflicts with its base or has passing checks
 * is GitHub's to show, and a review repeating it tells the reader nothing the pull request doesn't.
 * A denial is not a claim and keeps its words; everything around a claim — a finding, a condition
 * the reviewer attached — stays as written, so only the claim itself is replaced.
 */
function withoutMergeClaims(body: string) {
  const lines = body.split("\n");
  const blank = lines.findIndex((line) => line.trim() === "");
  const end = blank === -1 ? lines.length : blank;

  // The header is one flow of text: a claim wrapped over two lines is the same claim.
  const header = lines
    .slice(0, end)
    .join("\n")
    .replace(/\s*\n\s*/g, " ")
    .trim();

  // Emphasis markers sit between a sentence's full stop and the space after it ("**Safe.** Yes").
  const sentences = header.split(/(?<=[.!?][*_]{0,2})\s+/);

  const kept = sentences
    .map(withoutClaim)
    .filter((sentence) => sentence !== "")
    .join(" ");

  // A claim that opened the body leaves its replacement, and the words after it, lowercase.
  const cased = kept.startsWith(UNCONFIRMED) ? `${kept[0]!.toUpperCase()}${kept.slice(1)}` : kept;

  return [cased, ...lines.slice(end)].join("\n").trim();
}

/**
 * The body to post: the reviewer's own words and nothing else about readiness — no recap of the pull
 * request's draft, check or merge state, and no merge-readiness claim of its own. A review left with
 * nothing to say points at its inline findings, or says it found nothing blocking when it had none.
 */
export function reviewBody(body: string, inlineFindings = false) {
  return withoutMergeClaims(body) || (inlineFindings ? SEE_COMMENTS : NO_FINDINGS);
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
