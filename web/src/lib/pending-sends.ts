import type { QueuedMessage, Turn } from "./api";
import type { Attachment } from "./images";
import { markEntry } from "./turn-rail";

/**
 * A prompt the composer has cleared for: it shows in the conversation at once, before the server
 * has confirmed it, and leaves again when its own entry arrives (or the send fails).
 */
export type Sending = {
  /** The prompt's request ID; a retry reuses it, so it identifies the message. */
  requestId: string;
  /** The session it went to: another session's pending prompt is not shown here. */
  session: string;
  content: string;
  attachments: readonly Attachment[];
  /** The newest entry when it was sent: an entry at or before it can never be this message. */
  after: number;
  /** The server took it (202). It is no longer being sent, only not yet in the transcript. */
  acked?: boolean;
};

/** A prompt in the transcript that a pending send could have become. */
type Prompt = { id: number; text: string; attached: boolean };

/** Whether a turn's prompt is the owner's own message (not a schedule, a wake or another session). */
function prompt(turn: Turn): Prompt | undefined {
  const sent = turn.prompt;

  if (!sent || sent.scheduled || sent.ciWait || sent.sessionMessage) return undefined;

  // Turn IDs are `${entryId}-${messageIndex}` (turn-rail.ts); the entry is what places it in time.
  const id = markEntry(turn.id);

  if (id === undefined) return undefined;

  return {
    id,
    text: sent.text.trim(),
    attached: Boolean(sent.images?.length || sent.documents?.length || sent.files?.length),
  };
}

/**
 * The sends of `session` the conversation has not shown yet, oldest first.
 *
 * A send is reconciled by its exact text (or, attachment-only, by an attached prompt with no
 * text) among the prompts committed after it, and by the queue of a running turn, which shows a
 * steer before it is placed. Only the server's view settles it: the HTTP acknowledgement alone
 * proves nothing, so a message stays pending until the transcript (or the queue) has it.
 *
 * When the server redacted the text — or an attachment-only prompt arrives with no text at all —
 * neither can match. Then a single send and a single unclaimed new prompt are paired: with one of
 * each there is nothing else the prompt could be. A caller asking `exact` skips that pairing: it
 * is a guess, and a failed send it got wrong would drop the owner's draft.
 */
export function pendingSends(
  sending: readonly Sending[],
  session: string,
  turns: readonly Turn[],
  queue: readonly QueuedMessage[],
  { exact = false }: { exact?: boolean } = {},
): Sending[] {
  const open = sending.filter((item) => item.session === session);

  if (!open.length) return [];

  const prompts = turns.flatMap((turn) => prompt(turn) ?? []);
  const waiting = new Set(queue.map((item) => item.text.trim()));
  const claimed = new Set<number>();
  const pending: Sending[] = [];

  for (const item of open) {
    const text = item.content.trim();

    // Committed after this send, and not already spoken for by an earlier one.
    const own = prompts.filter(
      (candidate) => candidate.id > item.after && !claimed.has(candidate.id),
    );

    const match = own.find((candidate) =>
      text ? candidate.text === text : !candidate.text && candidate.attached,
    );

    if (match) {
      claimed.add(match.id);

      continue;
    }

    // A steer the running turn has not taken yet: already shown, so not pending.
    if (text && waiting.has(text)) continue;

    pending.push(item);
  }

  if (pending.length !== 1) return pending;

  if (exact) return pending;

  const [unclaimed] = pending;

  if (!unclaimed) return pending;

  const newest = prompts.filter(
    (candidate) => candidate.id > unclaimed.after && !claimed.has(candidate.id),
  );

  // The one prompt the send could be, however the server redacted it.
  return newest.length === 1 ? [] : pending;
}
