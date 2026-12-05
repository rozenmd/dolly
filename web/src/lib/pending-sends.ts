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
  /** The submission the server admitted (202), once it has: its queue item carries this id. */
  submissionId?: number;
  /** The server took it (202). It is no longer being sent, only not yet in the transcript. */
  acked?: boolean;
};

/** What the server writes where it removes a secret from a message's text (`redact`). */
const REDACTION = "[redacted";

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
 * text) among the prompts committed after it, or — once the server admitted it — by the running
 * turn's queue holding its submission, which shows a steer before it is placed. Only the server's
 * view settles it: the HTTP acknowledgement alone proves nothing, so a message stays pending
 * until the transcript (or the queue) has it. Queue items are matched by submission, never by
 * text: a message queued earlier with the same words would otherwise settle this one.
 *
 * What one send settles is taken from the sends after it: their `after` moves past the entry it
 * claimed, and the caller stores that back. Two sends of the same words then keep their own
 * entries — the first cannot stand in for the second, not even after the first has left the list.
 *
 * When the server redacted the text, the entry no longer matches what was typed. Then a single
 * send and a single unclaimed redacted prompt are paired: with one of each there is nothing else
 * it could be. A caller asking `exact` skips that pairing: it is a guess, and a failed send it
 * got wrong would drop the owner's draft.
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
  const claimed = new Set<number>();
  const pending: Sending[] = [];
  // The newest entry an earlier send settled: a later send is newer than that, never equal to it.
  let settled = 0;

  for (const held of open) {
    // Earlier sends in this list have taken everything up to here, whether or not they are still
    // pending: `after` carries that forward once the caller stores this list back.
    const item = settled > held.after ? { ...held, after: settled } : held;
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
      settled = Math.max(settled, match.id);

      continue;
    }

    // The submission the server admitted, waiting in the running turn's queue: the conversation
    // already shows it as a steer. Matched by its admission, never by text, so a message queued
    // earlier with the same words can't stand in for this one.
    if (item.submissionId !== undefined && queue.some((entry) => entry.id === item.submissionId))
      continue;

    pending.push(item);
  }

  if (exact || pending.length !== 1) return pending;

  const [unclaimed] = pending;

  if (!unclaimed) return pending;

  // The one prompt the send could be, when the server redacted what was typed: the entry no longer
  // matches the text. Only a redacted prompt qualifies, so another send's plain entry can never
  // settle this one.
  const redacted = prompts.filter(
    (candidate) =>
      candidate.id > unclaimed.after &&
      !claimed.has(candidate.id) &&
      candidate.text.includes(REDACTION),
  );

  return redacted.length === 1 ? [] : pending;
}
