import type { PromptIndex } from "../../../src/transcript";
import { parseScheduledMessage } from "../../../src/schedule-message";
import { parseCiWaitMessage } from "../../../src/ci-wait-message";
import { stripInterruptNote } from "../../../src/interrupt-message";
import { parseSessionMessage, type SessionMessage } from "../../../src/child-report-message";
import type { Step, Turn } from "./api";

export type RailOutcome = { kind: "pr" | "commit" | "edit"; label: string };

export type RailMark = {
                                                                 
  id: string;
                                           
  preview: string;
                                                          
  reply?: string;
  outcome?: RailOutcome;
  at?: number;
};

const MAX_PREVIEW = 120;
const MAX_REPLY = 260;

const REPLY_SCAN = 1200;

const OUTCOME_RANK: Record<RailOutcome["kind"], number> = { pr: 3, commit: 2, edit: 1 };
const PULL_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)/;
const FILE_TOOLS = new Set(["edit_file", "write_file"]);

export function flatten(markdown: string) {
  return markdown
    .replaceAll(/```[\s\S]*?```/g, " ")
    .replaceAll(/`([^`]*)`/g, "$1")
    .replaceAll(/^\s{0,3}#{1,6}\s+/gm, "")
    .replaceAll(/^\s*(?:[-*+]|\d+\.)\s+/gm, "")
    .replaceAll(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replaceAll(/[*_~]{1,3}/g, "")
    .replaceAll(/<[^>]+>/g, " ")
    .replaceAll(/\s+/g, " ")
    .trim();
}

function clamp(text: string, max: number) {
  if (text.length <= max) return text;

  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(" ");

  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

function dropOpenFence(text: string) {
  const fences = text.match(/```/g)?.length ?? 0;

  return fences % 2 ? text.slice(0, text.lastIndexOf("```")) : text;
}

function dropLeadingQuote(text: string) {
  const lines = text.split("\n");
  let at = 0;

  while (at < lines.length && (lines[at]?.startsWith(">") || !lines[at]?.trim())) at += 1;

  return lines.slice(at).join("\n").trim() || text;
}

function stepOutcome(step: Step): RailOutcome | undefined {
  if (step.status !== "done") return undefined;

  if (
    (step.name === "github" || step.name === "workspace") &&
    step.output.includes('"pull_request"')
  ) {
    const number = PULL_URL.exec(step.output)?.[1];

    return { kind: "pr", label: number ? `Pull request #${number}` : "Pull request" };
  }

  if (/\bgh\s+pr\s+create\b/.test(step.detail)) return { kind: "pr", label: "Pull request" };

  if (
    /\bgit\s+commit\b/.test(step.detail) ||
    (step.name === "workspace" && /^commit\b/.test(step.detail))
  )
    return { kind: "commit", label: "Commit" };

  return undefined;
}

function outcome(turn: Turn): RailOutcome | undefined {
  let best: RailOutcome | undefined;
  const edited = new Set<string>();

  for (const item of turn.items) {
    if (item.kind !== "steps") continue;

    for (const step of item.steps) {
      if (step.status === "done" && FILE_TOOLS.has(step.name) && step.file)
        edited.add(step.file.path);

      const found = stepOutcome(step);

      if (found && (!best || OUTCOME_RANK[found.kind] > OUTCOME_RANK[best.kind])) best = found;
    }
  }

  if (best || !edited.size) return best;

  return {
    kind: "edit",
    label: edited.size === 1 ? "Edited 1 file" : `Edited ${edited.size} files`,
  };
}

function reply(turn: Turn) {
  if (turn.answer) return replyPreview(turn.answer.text);

  if (turn.running) return turn.activity ?? "Working";

  if (turn.failure)
    return turn.failure.reason === "aborted" ? "Agent stopped" : "Ended without an answer";

  return "";
}

function sessionMessagePreview(message: SessionMessage) {
  if (message.kind === "message") return `Message: ${message.text}`;

  return `${message.failed ? "Failed" : "Report"}: ${message.text}`;
}

function promptPreview(raw: string, images = 0, documents = 0, files = 0) {
                                                                                                         
  const text = stripInterruptNote(raw);
                                                                                                                                  
  const delivered = parseSessionMessage(text);

  const body =
    parseScheduledMessage(text)?.prompt ??
    parseCiWaitMessage(text)?.headline.replaceAll("`", "") ??
    (delivered ? sessionMessagePreview(delivered) : text);

  const line = clamp(flatten(dropLeadingQuote(body)), MAX_PREVIEW);

  return (
    line ||
    (images === 1 ? "Screenshot" : images ? `${images} screenshots` : "") ||
    (documents === 1 ? "PDF" : documents ? `${documents} PDFs` : "") ||
    (files === 1 ? "File" : files ? `${files} files` : "")
  );
}

function replyPreview(text: string) {
  return clamp(flatten(dropOpenFence(text.slice(0, REPLY_SCAN))), MAX_REPLY);
}

export function railMarks(turns: readonly Turn[]): RailMark[] {
  return turns.flatMap((turn) => {
    if (!turn.prompt) return [];

    const delivered = turn.prompt.sessionMessage;

    const preview = delivered
      ? promptPreview(sessionMessagePreview(delivered))
      : promptPreview(
          turn.prompt.text,
          turn.prompt.images?.length,
          turn.prompt.documents?.length,
          turn.prompt.files?.length,
        );

    if (!preview) return [];

    const mark: RailMark = { id: turn.id, preview };
    const answer = reply(turn);
    const made = outcome(turn);

    if (answer) mark.reply = answer;

    if (made) mark.outcome = made;

    if (turn.prompt.at !== undefined) mark.at = turn.prompt.at;

    return [mark];
  });
}

export function indexedMarks(prompts: (typeof PromptIndex.Type)["prompts"]): RailMark[] {
  return prompts.flatMap((prompt) => {
    const preview = promptPreview(prompt.text, prompt.images, prompt.documents, prompt.files);

    if (!preview) return [];

    const mark: RailMark = { id: prompt.id, preview };

    if (prompt.reply) mark.reply = replyPreview(prompt.reply);

    if (prompt.at !== undefined) mark.at = prompt.at;

    return [mark];
  });
}

export function markEntry(id: string) {
  const entry = Number.parseInt(id, 10);

  return Number.isNaN(entry) ? undefined : entry;
}

export function wholeRail(
  index: readonly RailMark[],
  loaded: readonly RailMark[],
  before: number | undefined,
): RailMark[] {
  if (before === undefined || !index.length) return [...loaded];

  const earlier = index.filter((mark) => {
    const entry = markEntry(mark.id);

    return entry !== undefined && entry <= before;
  });

  return [...earlier, ...loaded];
}
