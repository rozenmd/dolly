import type { TextContent } from "@earendil-works/pi-ai";
import { MAX_ATTACHMENT_BYTES } from "./document-block";

/**
 * Files attached to a prompt that the model can't read natively (anything but a screenshot or a
 * PDF): CSV, logs, archives, office documents, audio, video. Their bytes never reach the model.
 * The Worker stores each in R2 (files.ts); the sandbox writes it under ATTACHMENTS_DIRECTORY before
 * a tool next uses it (Sandbox.syncAttachments); and the prompt carries a note, a text block
 * listing each file's name, size and path, for the agent to read them with its file tools. The web
 * app reads the note back to draw the files as chips. Shared by the Worker and the web app, so this
 * has no Worker or Node dependencies.
 */
export const MAX_FILES = 10;

/** One file: as large as a whole prompt's attachments, which bound the request (`MAX_PROMPT_BYTES`). */
export const MAX_FILE_BYTES = MAX_ATTACHMENT_BYTES;

/**
 * Beside the repository checkout (/workspace/repo), never inside it: an attached file can't be
 * committed by accident, and the same path works in a session with no repository, whose sandbox
 * works in /workspace.
 */
export const ATTACHMENTS_DIRECTORY = "/workspace/attachments";

/** How many hex digits of a file's SHA-256 name its directory. */
const DIGEST_DIGITS = 16;

/** Linux allows 255 bytes per path component; this leaves room and counts UTF-8 bytes, not characters. */
const MAX_NAME_BYTES = 200;

const utf8Length = (text: string) => new TextEncoder().encode(text).length;

/**
 * A file name that is safe in a shell and as one path segment: the last segment of whatever the
 * browser sent (so `../../etc/passwd` is `passwd`), with control, format and Windows-reserved
 * characters replaced, no leading dot (no `.`, `..` or hidden file) or dash (never read as an
 * option), and at most MAX_NAME_BYTES bytes of UTF-8 after normalising, keeping a short extension.
 */
export function safeFileName(name: string) {
  const base = name.split(/[\\/]/).pop() ?? "";

  const cleaned = base
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .replace(/[\p{C}<>:"|?*]/gu, "_")
    .trim()
    .replace(/^[.\s]+/, "")
    .replace(/^-/, "_");

  if (utf8Length(cleaned) <= MAX_NAME_BYTES) return cleaned || "file";

  // Up to two short extensions, so `.tar.gz` survives.
  const extension = /(?:\.[\p{L}\p{N}]{1,10}){1,2}$/u.exec(cleaned)?.[0] ?? "";
  let stem = "";

  // Whole graphemes, so a character never loses its combining marks.
  const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(
    cleaned.slice(0, cleaned.length - extension.length),
  );

  for (const { segment } of graphemes) {
    if (utf8Length(stem + segment + extension) > MAX_NAME_BYTES) break;
    stem += segment;
  }

  return stem + extension;
}

/** Where a file with this SHA-256 (hex) and name is written: identical uploads share a path. */
export const attachmentPath = (digest: string, name: string) =>
  `${ATTACHMENTS_DIRECTORY}/${digest.slice(0, DIGEST_DIGITS)}/${safeFileName(name)}`;

/** A path attachmentPath could have made; the sandbox writes nowhere else. */
export const ATTACHMENT_PATH = /^\/workspace\/attachments\/[0-9a-f]{16}\/(?!\.)[^/\p{Cc}]+$/u;

/** The owner's name for a file, on one line. */
export const displayName = (name: string) =>
  name
    .replace(/[\p{C}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 255) || "file";

export type AttachedFile = { name: string; size: number; path: string };

const OPEN = "<attached-files>";
const CLOSE = "</attached-files>";
const LINE = /^- (.+) \((\d+) bytes\): (\/workspace\/attachments\/[0-9a-f]{16}\/[^/\n]+)$/u;

const heading = (count: number) =>
  `The owner attached ${count} file${count === 1 ? "" : "s"}, saved in the sandbox. Read ${count === 1 ? "it" : "them"} with your file tools if relevant:`;

/** The note that stands for attached files in the owner's prompt. */
export function filesNote(files: readonly AttachedFile[]): TextContent {
  return {
    type: "text",
    text: [
      OPEN,
      heading(files.length),
      ...files.map((file) => `- ${displayName(file.name)} (${file.size} bytes): ${file.path}`),
      CLOSE,
    ].join("\n"),
  };
}

/** The files a text block lists, when it is exactly a note filesNote made. */
export function parseFilesNote(text: string): AttachedFile[] | undefined {
  if (!text.startsWith(OPEN) || !text.endsWith(CLOSE)) return undefined;

  const lines = text.split("\n");

  if (lines.length < 4 || lines[0] !== OPEN || lines.at(-1) !== CLOSE) return undefined;

  const items = lines.slice(2, -1);

  if (lines[1] !== heading(items.length)) return undefined;

  const files: AttachedFile[] = [];

  for (const line of items) {
    const match = LINE.exec(line);

    if (!match) return undefined;
    files.push({ name: match[1], size: Number(match[2]), path: match[3] });
  }

  return files;
}
