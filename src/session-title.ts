import * as Schema from "effect/Schema";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import type { Cursor, Harness } from "@earendil-works/pi-durable";
import { parseFilesNote } from "./attachment-files";
import { parseDocumentBlock } from "./document-block";

/**
 * Generated session titles, ported from opensession's `generated-titles.ts`: a short 3–6 word
 * imperative name ("Add onboarding flow") from a one-shot call on the cheapest model of the
 * default model's provider, instead of the raw first line of the first prompt. Dolly exposes it
 * as the agent tool `retitle_session`, so the agent can rename its session when the work moves on.
 */

/** Longest prompt excerpt sent for titling, as in opensession. */
const SOURCE_CHARS = 2_000;

/** Stored titles are capped like opensession's; the sidebar truncates further. */
const TITLE_CHARS = 60;

export const RETITLE_TOOL_NAME = "retitle_session";

export const retitleDescription = `Set or regenerate this session's title. When the owner asks for a specific title, pass it as title: it is trimmed and saved exactly (1–${TITLE_CHARS} characters, no control characters or line breaks), with no model call. Without title, a cheap one-shot call on the cheapest model of the owner's default model provider (Claude Haiku or GPT-6 Luna) names the work from the first and latest prompts as a 3–6 word imperative, like a PR title; use that when the conversation has moved on to different work than its title says. Either way it replaces the title shown in the sidebar and returns it; an invalid title or an unusable generated answer keeps the current title.`;

/** `title` absent or null regenerates; a string is set exactly (see `exactTitle`). */
export const RetitleToolInput = Schema.Struct({
  title: Schema.optional(Schema.NullOr(Schema.String)),
});

// oxlint-disable-next-line no-control-regex -- rejecting control characters is the point.
const CONTROL = /\p{Cc}/u;

/** An exact title the agent was asked to set, trimmed, or why it can't be one. */
export function exactTitle(input: string): { title: string } | { error: string } {
  const title = input.trim();
  const length = [...title].length;

  if (length === 0) return { error: "The title is empty; the current title is unchanged" };

  if (length > TITLE_CHARS)
    return {
      error: `The title is longer than ${TITLE_CHARS} characters; the current title is unchanged`,
    };

  if (CONTROL.test(title))
    return {
      error: "The title contains control characters or line breaks; the current title is unchanged",
    };

  return { title };
}

/** Text of a user message's text blocks. */
export function messageText(message: Message) {
  if (message.role !== "user") return "";

  return Schema.is(Schema.String)(message.content)
    ? message.content
    : message.content
        .flatMap((block) => {
          if (block.type !== "text") return [];

          // An attached PDF names itself; its whole text would crowd out the owner's words.
          const document = parseDocumentBlock(block.text);

          if (document) return [`[Attached PDF: ${document.name}]`];

          const files = parseFilesNote(block.text);

          return [
            files ? `[Attached files: ${files.map((file) => file.name).join(", ")}]` : block.text,
          ];
        })
        .join("\n");
}

/** The one-shot prompt: opensession's naming instructions, judged against the latest request. */
export function titlePrompt(input: { first: string; latest?: string; current?: string }) {
  const first = input.first.trim().slice(0, SOURCE_CHARS);
  const latest = input.latest?.trim().slice(0, SOURCE_CHARS);
  const followUp = latest && latest !== first;

  return [
    `Summarize ${followUp ? "the work in this conversation with a coding agent" : "this task"} as a short title of 3 to 6 words, phrased as an imperative like a git branch or PR title (e.g. "Add onboarding flow", "Fix layout thumbnails", "Raise timeline playhead"). Sentence case, no trailing punctuation, no quotes, no code. Always name the task, even when it is a question, an investigation or a discussion rather than a code change — never comment on the task itself.`,
    ...(followUp
      ? [
          "Name what the conversation is doing now: if the latest message starts unrelated work, name that work; otherwise name the original task.",
        ]
      : []),
    ...(input.current ? [`The current title is "${input.current}".`] : []),
    "Output ONLY the title, nothing else.",
    "",
    followUp ? "First message:" : "Task:",
    `"""\n${first}\n"""`,
    ...(followUp ? ["", "Latest message:", `"""\n${latest}\n"""`] : []),
  ].join("\n");
}

/**
 * Lead-ins a delegating session's prompt opens with that say nothing about the task itself: a
 * `Repository: owner/repo (PUBLIC).` line and labels such as `Goal:` or `Task:`.
 */
const SPAWN_LEAD_INS = [
  /^repo(?:sitory)?\s*:\s*[\w.-]+\/[\w.-]+?(?:\s*\([^)\n]*\))?[.,;]?(?:\s+|$)/i,
  /^(?:goal|task|objective|request|summary)\s*:\s*/i,
];

/** A spawned task's prompt without the boilerplate it opens with, so it starts with the task. */
export function taskSubject(prompt: string) {
  let text = prompt.trim();

  for (let stripped = true; stripped;) {
    stripped = false;

    for (const lead of SPAWN_LEAD_INS) {
      const next = text.replace(lead, "").trimStart();

      if (next !== text) {
        text = next;
        stripped = true;
      }
    }
  }

  return text || prompt.trim();
}

/**
 * The one-shot prompt for a session another session spawned (spawn_task): named straight away from
 * its task, for a narrow sidebar the owner scans at a glance, so shorter than `titlePrompt`'s.
 */
export function spawnTitlePrompt(prompt: string) {
  return [
    `Name this task for a narrow sidebar as a short title of 2 to 5 words that can be understood at a glance. Start with the action or the subject (e.g. "Exact titles for retitle_session", "Open chat links in new tabs", "Always steer immediately"). Leave out repository and owner names, labels such as "Task:" or "Goal:", and instructions about how to work, verify or report. Sentence case, no trailing punctuation, no quotes. Always name the task, even when it is a question or an investigation — never comment on the task itself.`,
    "Output ONLY the title, nothing else.",
    "",
    "Task:",
    `"""\n${taskSubject(prompt).slice(0, SOURCE_CHARS)}\n"""`,
  ].join("\n");
}

/** A spawned task's title from a raw model answer: `sanitizeTitle`, without a leading label. */
export function sanitizeSpawnTitle(raw: string) {
  return sanitizeTitle(raw.trim().replace(/^(?:title|task|goal)\s*:\s*/i, ""));
}

/** Trim a raw model output into a clean short title, or "" if unusable (opensession's rules). */
export function sanitizeTitle(raw: string) {
  const line = (raw.trim().split("\n")[0] ?? "")
    .replace(/^["'`*]+|["'`*]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();

  // The model occasionally answers instead of naming; keep the current title rather than prose.
  if (
    line.split(" ").length > 9 ||
    /\.\s/.test(line) ||
    /^(i|i'm|this|that|there|sorry|it)\b/i.test(line)
  )
    return "";

  return line
    .replace(/[.\s]+$/g, "")
    .slice(0, TITLE_CHARS)
    .trim();
}

/** The assistant text of a completed one-shot, or the reason there is none. */
export function completionText(message: AssistantMessage): { error: string } | { text: string } {
  if (message.stopReason === "error" || message.stopReason === "aborted")
    return { error: message.errorMessage ?? "Title model request failed" };

  return {
    text: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
  };
}

type Conversation = NonNullable<Awaited<ReturnType<Harness["conversation"]>>>;

/** Scan pages for prompts; a title needs only the first and newest, so stop early. */
const PROMPT_SCAN_LIMIT = 500;

/** The first and newest non-empty user prompts in a conversation, inherited history included. */
export async function promptBounds(conversation: Conversation) {
  const find = async (order: "ascending" | "descending") => {
    let cursor: Cursor | undefined;
    let scanned = 0;

    do {
      const page = await conversation.entries({ order }, 50, cursor, BACKGROUND_CONTEXT);

      for (const entry of page.items) {
        const messages = order === "ascending" ? entry.model : [...(entry.model ?? [])].reverse();

        for (const message of messages ?? []) {
          const text = messageText(message).trim();

          if (text) return text;
        }
      }

      scanned += page.items.length;
      cursor = page.next;
    } while (cursor && scanned < PROMPT_SCAN_LIMIT);
  };

  const first = await find("ascending");

  return first ? { first, latest: await find("descending") } : undefined;
}
