import type { QueuedMessage, Turn } from "./api";
import type { Attachment } from "./images";
import { markEntry } from "./turn-rail";

export type Sending = {
                                                                                  
  requestId: string;
                                                                                    
  session: string;
  content: string;
  attachments: readonly Attachment[];
                                                                                               
  after: number;
                                                                                               
  submissionId?: number;
                                                                                              
  acked?: boolean;
};

const REDACTION = "[redacted";

type Prompt = { id: number; text: string; attached: boolean };

function prompt(turn: Turn): Prompt | undefined {
  const sent = turn.prompt;

  if (!sent || sent.scheduled || sent.ciWait || sent.sessionMessage) return undefined;

  const id = markEntry(turn.id);

  if (id === undefined) return undefined;

  return {
    id,
    text: sent.text.trim(),
    attached: Boolean(sent.images?.length || sent.documents?.length || sent.files?.length),
  };
}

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
                                                                                                  
  let settled = 0;

  for (const held of open) {

    const item = settled > held.after ? { ...held, after: settled } : held;
    const text = item.content.trim();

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

    if (item.submissionId !== undefined && queue.some((entry) => entry.id === item.submissionId))
      continue;

    pending.push(item);
  }

  if (exact || pending.length !== 1) return pending;

  const [unclaimed] = pending;

  if (!unclaimed) return pending;

  const redacted = prompts.filter(
    (candidate) =>
      candidate.id > unclaimed.after &&
      !claimed.has(candidate.id) &&
      candidate.text.includes(REDACTION),
  );

  return redacted.length === 1 ? [] : pending;
}
