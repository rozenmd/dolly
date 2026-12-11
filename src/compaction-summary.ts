/**
 * A compaction summary as Pi stores it: a fixed lead-in sentence, then the summary wrapped in a
 * `<summary>` tag (`@earendil-works/pi-durable`'s compaction task). The transcript and the search
 * index show the summary itself, so the wrapper comes off when it is there; one stored without a
 * wrapper is shown as it stands.
 *
 * A compaction entry's message has the user role, but nobody typed it: it is not a prompt, so
 * nothing that lists the owner's messages may count it as one.
 */

/** Pi's entry kind for a compaction summary (`CompactionEntry.kind`), readable from the web app. */
export const COMPACTION_ENTRY_KIND = "pi.compaction";

/** The sentence Pi writes before every summary, and where the summary itself starts. */
export const SUMMARY_LEAD_IN =
  "The conversation history before this point was compacted into the following summary:";

const WRAPPER_OPEN = /^\s*<summary>\s*/;
const WRAPPER_CLOSE = /\s*<\/summary>\s*$/;

/** `text` without the lead-in and the `<summary>` wrapper, when it carries them. */
export function summaryText(text: string) {
  const trimmed = text.trimStart();

  const rest = trimmed.startsWith(SUMMARY_LEAD_IN)
    ? trimmed.slice(SUMMARY_LEAD_IN.length)
    : trimmed;

  return rest.replace(WRAPPER_OPEN, "").replace(WRAPPER_CLOSE, "");
}
