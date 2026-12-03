import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId, Cursor, EntryId, Harness } from "@earendil-works/pi-durable";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { lastReply } from "./child-report";
import { redact } from "./diagnostics";
import { ASK_OWNER_TOOL_NAME, QUESTION_CHARS } from "./attention";

/**
 * Who a session's next move waits on, read when it is listed: CI (a pr_checks or workflow_run
 * wait), another session (a session_turn wait), a scheduled prompt, or else the owner, because
 * nothing will wake the session by itself. Read live rather than saved with the status: a wait
 * or schedule can end without an answered run (a delivered prompt whose run fails, a cancel),
 * and Pi's afterRun never runs after a failure or an abort.
 */
export type WaitingOn = "ci" | "session" | "schedule" | "owner";

/** What may wake a session by itself: its wait (ci-wait.ts) and scheduled prompts (schedule.ts). */
export type PendingWork = { wait?: "ci" | "session_turn" | undefined; scheduled: number };

export function waitingOn(pending: PendingWork): WaitingOn {
  if (pending.wait === "ci") return "ci";

  if (pending.wait === "session_turn") return "session";

  return pending.scheduled > 0 ? "schedule" : "owner";
}

/**
 * One line per session, saved when each answered run ends, so a listing can say where it stands.
 * `ask` is the question that run flagged for the owner with ask_owner (attention.ts), if any: a
 * later run that doesn't call it replaces the status and so clears it.
 */
export type SessionStatus = { text: string; at: number; ask?: string };

export const sessionStatusKey = (conversationId: ConversationId) =>
  `session-status:${conversationId}`;

/** Where a status line is cut when its first sentence runs longer. */
export const STATUS_CHARS = 140;

/** Newest entries scanned for the run's final assistant message. */
const STATUS_SCAN_ENTRIES = 20;

/** The first sentence of a reply, redacted, within {@link STATUS_CHARS}. */
export function statusText(reply: string, secrets: readonly string[]) {
  // Redact before cutting: a secret cut at the limit would no longer match.
  const line = redact(reply, secrets).trim().split("\n")[0]?.trim() ?? "";
  const sentence = /^.*?[.!?](?=\s|$)/.exec(line)?.[0] ?? line;

  return sentence.length > STATUS_CHARS ? `${sentence.slice(0, STATUS_CHARS - 1)}…` : sentence;
}

/** What ask_owner returns (agent.ts), read back from the run's transcript. */
export const AskResult = Schema.Struct({
  ok: Schema.Boolean,
  question: Schema.optional(Schema.String),
});

/** Entries of one run read per page while looking for its ask_owner call. */
const ASK_SCAN_PAGE = 50;

/** Most entries of one run scanned for an ask_owner call; a longer run's earlier part is skipped. */
const ASK_SCAN_LIMIT = 500;

/** The question the run between `first` and `last` flagged with a successful ask_owner, if any. */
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

/**
 * Save a session's status after an answered run: its final reply's first sentence and, when
 * `run` is given, the question it flagged with ask_owner. No model call.
 */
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
    // Redact before cutting, as the status text is.
    ...(question && { ask: redact(question.trim(), secrets).slice(0, QUESTION_CHARS) }),
  };

  await storage.put(sessionStatusKey(conversationId), status);
}
