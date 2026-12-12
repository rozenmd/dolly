import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, Cursor, EntryId, Harness } from "@earendil-works/pi-durable";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { lastReply } from "./child-report";
import { redact } from "./diagnostics";
import { ASK_OWNER_TOOL_NAME, QUESTION_CHARS } from "./attention";

export type WaitingOn = "ci" | "session" | "schedule" | "owner";

export type PendingWork = { wait?: "ci" | "session_turn" | undefined; scheduled: number };

export function waitingOn(pending: PendingWork): WaitingOn {
  if (pending.wait === "ci") return "ci";

  if (pending.wait === "session_turn") return "session";

  return pending.scheduled > 0 ? "schedule" : "owner";
}

export type SessionStatus = { text: string; at: number; ask?: string };

export const sessionStatusKey = (conversationId: ConversationId) =>
  `session-status:${conversationId}`;

export const STATUS_CHARS = 140;

const STATUS_SCAN_ENTRIES = 20;

export function statusText(reply: string, secrets: readonly string[]) {
                                                                            
  const line = redact(reply, secrets).trim().split("\n")[0]?.trim() ?? "";
  const sentence = /^.*?[.!?](?=\s|$)/.exec(line)?.[0] ?? line;

  return sentence.length > STATUS_CHARS ? `${sentence.slice(0, STATUS_CHARS - 1)}…` : sentence;
}

export const AskResult = Schema.Struct({
  ok: Schema.Boolean,
  question: Schema.optional(Schema.String),
});

const ASK_SCAN_PAGE = 50;

const ASK_SCAN_LIMIT = 500;

async function runQuestion(
  conversation: NonNullable<Awaited<ReturnType<Harness["conversation"]>>>,
  run: { first: EntryId; last: EntryId },
) {
  let cursor: Cursor | undefined;
  let scanned = 0;

  do {
    const page = await conversation.entries(
      { order: "descending", minEntryId: run.first, maxEntryId: run.last },
      ASK_SCAN_PAGE,
      cursor,
      BACKGROUND_CONTEXT,
    );

    for (const entry of page.items)
      for (const message of [...(entry.model ?? [])].reverse()) {
        if (message.role !== "toolResult" || message.toolName !== ASK_OWNER_TOOL_NAME) continue;

        if (message.isError) continue;

        const text = message.content.flatMap((block) =>
          block.type === "text" ? [block.text] : [],
        );

        for (const block of text) {
          const parsed = Option.getOrUndefined(
            Schema.decodeUnknownOption(Schema.fromJsonString(AskResult))(block),
          );

          if (parsed?.ok && parsed.question) return parsed.question;
        }
      }

    scanned += page.items.length;
    cursor = page.next;
  } while (cursor && scanned < ASK_SCAN_LIMIT);

  return undefined;
}

export async function recordSessionStatus(
  harness: Harness,
  storage: DurableObjectStorage,
  conversationId: ConversationId,
  secrets: readonly string[],
  now: number = Date.now(),
  run?: { first: EntryId; last: EntryId },
) {
  const conversation = await harness.conversation(conversationId, BACKGROUND_CONTEXT);

  if (!conversation) return;

  const page = await conversation.entries(
    { order: "descending" },
    STATUS_SCAN_ENTRIES,
    undefined,
    BACKGROUND_CONTEXT,
  );

  const question = run && (await runQuestion(conversation, run));

  const status: SessionStatus = {
    text: statusText(lastReply([...page.items].reverse()), secrets),
    at: now,
                                                    
    ...(question && { ask: redact(question.trim(), secrets).slice(0, QUESTION_CHARS) }),
  };

  await storage.put(sessionStatusKey(conversationId), status);
}
