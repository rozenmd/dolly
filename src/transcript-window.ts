import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import * as Predicate from "effect/Predicate";
import type {
  Conversation,
  ConversationWindow,
  Cursor,
  EntryId,
  EntryRecord,
} from "@earendil-works/pi-durable";
import { parseFilesNote } from "./attachment-files";
import { compactionSummary } from "./compaction-summary";
import { parseDocumentBlock } from "./document-block";

const DEFAULT_ENTRIES = 50;

const PROMPT_SCAN_LIMIT = 250;

export async function promptWindow(
  conversation: Conversation,
): Promise<ConversationWindow | undefined> {
  let cursor: Cursor | undefined;
  let scanned = 0;

  do {
    const page = await conversation.entries(
      { order: "descending" },
      DEFAULT_ENTRIES,
      cursor,
      BACKGROUND_CONTEXT,
    );

    for (const entry of page.items) {
      scanned += 1;

      if (scanned > PROMPT_SCAN_LIMIT) return undefined;

      if (entry.model?.some((message) => message.role === "user"))
        return scanned <= DEFAULT_ENTRIES ? undefined : window(entry.id, scanned);
    }

    cursor = page.next;
  } while (cursor);

  return undefined;
}

function window(from: EntryId, entries: number): ConversationWindow {
  return { from, min: entries, max: entries * 2 };
}

export const HISTORY_PAGE_LIMIT = 200;

export async function historyPage(
  conversation: Conversation,
  through: number,
  limit: number,
): Promise<{ entries: EntryRecord[]; before?: EntryId }> {
  // SAFETY: entry IDs are plain integers on the wire (a view's `before`); maxEntryId only bounds this
  // conversation's fork-aware scan, so any integer selects at most its own entries.
  const maxEntryId = through as EntryId;

  const page = await conversation.entries(
    { order: "descending", maxEntryId },
    limit + 1,
    undefined,
    BACKGROUND_CONTEXT,
  );

  const newest = page.items.slice(0, limit);
  const next = page.items[limit];

  const entries = newest.reverse();

  return next ? { entries, before: next.id } : { entries };
}

const INDEX_PAGE = 200;

const INDEX_PROMPT_CHARS = 2000;
const INDEX_REPLY_CHARS = 1200;

export type IndexedPrompt = {
                                                                    
  id: string;
  text: string;
  at?: number;
  images?: number;
  documents?: number;
  files?: number;
  reply?: string;
};

type IndexMessage = NonNullable<EntryRecord["model"]>[number];

function blockText(content: IndexMessage["content"]) {
  if (Predicate.isString(content)) return content;

  return content
    .flatMap((block) =>
      block.type === "text" && !parseDocumentBlock(block.text) && !parseFilesNote(block.text)
        ? [block.text]
        : [],
    )
    .join("\n\n");
}

export async function promptIndex(
  conversation: Conversation,
  through: number,
): Promise<{ prompts: IndexedPrompt[] }> {
  const prompts: IndexedPrompt[] = [];
  let open: IndexedPrompt | undefined;
  let reply = "";
  let failed = false;
  let cursor: Cursor | undefined;

  const close = () => {
    if (open && reply && !failed) open.reply = reply.slice(0, INDEX_REPLY_CHARS);
    open = undefined;
    reply = "";
    failed = false;
  };

  scan: do {
    const page = await conversation.entries(
      { order: "ascending" },
      INDEX_PAGE,
      cursor,
      BACKGROUND_CONTEXT,
    );

    for (const entry of page.items) {

      const compaction = compactionSummary(entry) !== undefined;

      for (const [index, message] of (entry.model ?? []).entries()) {
        if (message.role === "user") {
          close();

          if (entry.id > through) break scan;

          if (compaction) continue;

          const images = Predicate.isString(message.content)
            ? 0
            : message.content.filter((block) => block.type === "image").length;

          const prompt: IndexedPrompt = {
            id: `${entry.id}-${index}`,
            text: blockText(message.content).slice(0, INDEX_PROMPT_CHARS),
            at: message.timestamp,
          };

          if (images) prompt.images = images;

          const documents = Predicate.isString(message.content)
            ? 0
            : message.content.filter(
                (block) => block.type === "text" && parseDocumentBlock(block.text),
              ).length;

          if (documents) prompt.documents = documents;

          const files = Predicate.isString(message.content)
            ? 0
            : message.content.reduce(
                (sum, block) =>
                  sum + (block.type === "text" ? (parseFilesNote(block.text)?.length ?? 0) : 0),
                0,
              );

          if (files) prompt.files = files;
          prompts.push(prompt);
          open = prompt;
          continue;
        }

        if (message.role === "toolResult") {
          reply = "";
          continue;
        }

        if (message.role !== "assistant") continue;

        failed =
          message.stopReason === "error" ||
          message.stopReason === "aborted" ||
          Boolean(message.errorMessage);

        for (const block of message.content) {
          if (block.type === "toolCall") reply = "";
          else if (block.type === "text" && block.text && reply.length < INDEX_REPLY_CHARS)
            reply = reply ? `${reply}\n\n${block.text}` : block.text;
        }
      }
    }

    cursor = page.next;
  } while (cursor);

  close();

  return { prompts };
}
