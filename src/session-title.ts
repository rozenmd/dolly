import * as Schema from "effect/Schema";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import type { Cursor, Harness } from "@earendil-works/pi-durable";
import { parseFilesNote } from "./attachment-files";
import { parseDocumentBlock } from "./document-block";

const SOURCE_CHARS = 2_000;

const TITLE_CHARS = 60;

export const RETITLE_TOOL_NAME = "retitle_session";

export const retitleDescription = `Set or regenerate this session's title. When the owner asks for a specific title, pass it as title: it is trimmed and saved exactly (1–${TITLE_CHARS} characters, no control characters or line breaks), with no model call. Without title, a cheap one-shot call on the cheapest model of the owner's default model provider (Claude Haiku or GPT-6 Luna) names the work from the first and latest prompts as a 3–6 word imperative, like a PR title; use that when the conversation has moved on to different work than its title says. Either way it replaces the title shown in the sidebar and returns it; an invalid title or an unusable generated answer keeps the current title.`;

export const RetitleToolInput = Schema.Struct({
  title: Schema.optional(Schema.NullOr(Schema.String)),
});

// oxlint-disable-next-line no-control-regex -- rejecting control characters is the point.
const CONTROL = /\p{Cc}/u;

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

export function messageText(message: Message) {
  if (message.role !== "user") return "";

  return Schema.is(Schema.String)(message.content)
    ? message.content
    : message.content
        .flatMap((block) => {
          if (block.type !== "text") return [];

          const document = parseDocumentBlock(block.text);

          if (document) return [`[Attached PDF: ${document.name}]`];

          const files = parseFilesNote(block.text);

          return [
            files ? `[Attached files: ${files.map((file) => file.name).join(", ")}]` : block.text,
          ];
        })
        .join("\n");
}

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

const SPAWN_LEAD_INS = [
  /^repo(?:sitory)?\s*:\s*[\w.-]+\/[\w.-]+?(?:\s*\([^)\n]*\))?[.,;]?(?:\s+|$)/i,
  /^(?:goal|task|objective|request|summary)\s*:\s*/i,
];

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

export function spawnTitlePrompt(prompt: string) {
  return [
    `Name this task for a narrow sidebar as a short title of 2 to 5 words that can be understood at a glance. Start with the action or the subject (e.g. "Exact titles for retitle_session", "Open chat links in new tabs", "Always steer immediately"). Leave out repository and owner names, labels such as "Task:" or "Goal:", and instructions about how to work, verify or report. Sentence case, no trailing punctuation, no quotes. Always name the task, even when it is a question or an investigation — never comment on the task itself.`,
    "Output ONLY the title, nothing else.",
    "",
    "Task:",
    `"""\n${taskSubject(prompt).slice(0, SOURCE_CHARS)}\n"""`,
  ].join("\n");
}

export function sanitizeSpawnTitle(raw: string) {
  return sanitizeTitle(raw.trim().replace(/^(?:title|task|goal)\s*:\s*/i, ""));
}

export function sanitizeTitle(raw: string) {
  const line = (raw.trim().split("\n")[0] ?? "")
    .replace(/^["'`*]+|["'`*]+$/g, "")
    .replace(/\s+/g, " ")
    .trim();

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

export function completionText(message: AssistantMessage): { error: string } | { text: string } {
  if (message.stopReason === "error" || message.stopReason === "aborted")
    return { error: message.errorMessage ?? "Title model request failed" };

  return {
    text: message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join(""),
  };
}

type Conversation = NonNullable<Awaited<ReturnType<Harness["conversation"]>>>;

const PROMPT_SCAN_LIMIT = 500;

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
