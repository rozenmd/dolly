                                                                                    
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

export const AUTOMATIC_REVIEW_MARKER = "<!-- dolly:automatic-review -->";

const LEGACY_REVIEW_FOOTER = "<sub>— posted by Dolly</sub>";

export const isAutomaticReview = (body: string | null | undefined) =>
  body?.includes(AUTOMATIC_REVIEW_MARKER) === true || body?.includes(LEGACY_REVIEW_FOOTER) === true;

export function stampAutomaticReview(body: string, limit: number) {
  const stamp = `\n\n${AUTOMATIC_REVIEW_MARKER}`;

  return `${body.slice(0, Math.max(0, limit - stamp.length))}${stamp}`;
}

const NO_FINDINGS = "No blocking findings in this diff.";
const SEE_COMMENTS = "See the inline comments.";

const MERGE_CLAIM = /\b(?:safe|ready|good)[\s-]+to[\s-]+merge\b/gi;

const NEGATED_CLAIM = /\b(?:not|never|isn'?t|aren'?t|wasn'?t|weren'?t|no longer)\b[^.!?;]*$/i;

const CLAUSE_BREAK = /[,;:—–]|\s-(?=\s)|\b(?:but|and|so|yet|though|although|because|while)\b/i;

const UNCONFIRMED = "unconfirmed";

const ONLY_PUNCTUATION = /^[\s\p{P}\p{S}]*$/u;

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

function isDenied(sentence: string, offset: number) {
  return NEGATED_CLAIM.test(sentence.slice(0, offset).split(CLAUSE_BREAK).at(-1) ?? "");
}

function withoutMergeClaims(body: string) {
  const lines = body.split("\n");
  const blank = lines.findIndex((line) => line.trim() === "");
  const end = blank === -1 ? lines.length : blank;

  const header = lines
    .slice(0, end)
    .join("\n")
    .replace(/\s*\n\s*/g, " ")
    .trim();

  const sentences = header.split(/(?<=[.!?][*_]{0,2})\s+/);

  const kept = sentences
    .map(withoutClaim)
    .filter((sentence) => sentence !== "")
    .join(" ");

  const cased = kept.startsWith(UNCONFIRMED) ? `${kept[0]!.toUpperCase()}${kept.slice(1)}` : kept;

  return [cased, ...lines.slice(end)].join("\n").trim();
}

export function reviewBody(body: string, inlineFindings = false) {
  return withoutMergeClaims(body) || (inlineFindings ? SEE_COMMENTS : NO_FINDINGS);
}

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
