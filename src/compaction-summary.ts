/**
 * A compaction summary as Pi stores it: a fixed lead-in sentence, then the summary wrapped in a
 * `<summary>` tag (`@earendil-works/pi-durable`'s compaction task). The transcript and the search
 * index show the summary itself, so the wrapper comes off when it is there; one stored without a
 * wrapper is shown as it stands.
 *
 * A compaction entry's message has the user role, but nobody typed it: it is not a prompt, so
 * nothing that lists the owner's messages may count it as one. Only the shape {@link compactionSummary}
 * accepts is such an entry everywhere: the transcript and the turn index ask the same question, so an
 * odd entry is an ordinary message in both rather than a notice in one and a prompt in the other.
 */

/** Pi's entry kind for a compaction summary (`CompactionEntry.kind`), readable from the web app. */
export const COMPACTION_ENTRY_KIND = "pi.compaction";

/** The sentence Pi writes before every summary, and where the summary itself starts. */
export const SUMMARY_LEAD_IN =
  "The conversation history before this point was compacted into the following summary:";

const WRAPPER_OPEN = /^\s*<summary>\s*/;
const WRAPPER_CLOSE = /\s*<\/summary>\s*$/;

import * as Predicate from "effect/Predicate";

/** The part of a message this module reads: Pi's records and the browser's snapshot both carry it. */
type SummaryMessage = {
  role: string;
  content: string | readonly { type: string; text?: string | undefined }[];
  timestamp?: number | undefined;
};

/** The part of an entry this module reads. */
type SummaryEntry = { kind: string; model?: readonly SummaryMessage[] | undefined };

/** The summary a notice shows, and when it was written. */
export type CompactionSummary = { text: string; at?: number };

/** `text` without the lead-in and the `<summary>` wrapper, when it carries them. */
export function summaryText(text: string) {
  const trimmed = text.trimStart();

  const rest = trimmed.startsWith(SUMMARY_LEAD_IN)
    ? trimmed.slice(SUMMARY_LEAD_IN.length)
    : trimmed;

  return rest.replace(WRAPPER_OPEN, "").replace(WRAPPER_CLOSE, "");
}

/**
 * The summary an entry holds, when the transcript shows it as a notice: exactly one user message,
 * with something left once the lead-in and wrapper are off. Anything else (no message, more than
 * one, another role, or nothing but the wrapper) is not a notice, and both the transcript and the
 * turn index keep such an entry as the owner's message, as they always did.
 */
export function compactionSummary(entry: SummaryEntry): { text: string; at?: number } | undefined {
  if (entry.kind !== COMPACTION_ENTRY_KIND) return undefined;

  const [message, ...rest] = entry.model ?? [];

  if (rest.length > 0 || message?.role !== "user") return undefined;

  const text = summaryText(messageText(message.content));

  if (!text.trim()) return undefined;

  const summary: CompactionSummary = { text };

  if (message.timestamp !== undefined) summary.at = message.timestamp;

  return summary;
}

/** A message's text blocks, joined as the transcript and the index join them. */
function messageText(content: SummaryMessage["content"]) {
  return Predicate.isString(content)
    ? content
    : content
        .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
        .join("\n\n");
}
