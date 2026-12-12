
export const COMPACTION_ENTRY_KIND = "pi.compaction";

export const SUMMARY_LEAD_IN =
  "The conversation history before this point was compacted into the following summary:";

const WRAPPER_OPEN = /^\s*<summary>\s*/;
const WRAPPER_CLOSE = /\s*<\/summary>\s*$/;

import * as Predicate from "effect/Predicate";

type SummaryMessage = {
  role: string;
  content: string | readonly { type: string; text?: string | undefined }[];
  timestamp?: number | undefined;
};

type SummaryEntry = { kind: string; model?: readonly SummaryMessage[] | undefined };

export type CompactionSummary = { text: string; at?: number };

export function summaryText(text: string) {
  const trimmed = text.trimStart();

  const rest = trimmed.startsWith(SUMMARY_LEAD_IN)
    ? trimmed.slice(SUMMARY_LEAD_IN.length)
    : trimmed;

  return rest.replace(WRAPPER_OPEN, "").replace(WRAPPER_CLOSE, "");
}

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

function messageText(content: SummaryMessage["content"]) {
  return Predicate.isString(content)
    ? content
    : content
        .flatMap((block) => (block.type === "text" && block.text ? [block.text] : []))
        .join("\n\n");
}
