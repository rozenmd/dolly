import type { TextContent } from "@earendil-works/pi-ai";
import { MAX_ATTACHMENT_BYTES } from "./document-block";

export const MAX_FILES = 10;

export const MAX_FILE_BYTES = MAX_ATTACHMENT_BYTES;

export const ATTACHMENTS_DIRECTORY = "/workspace/attachments";

const DIGEST_DIGITS = 16;

const MAX_NAME_BYTES = 200;

const utf8Length = (text: string) => new TextEncoder().encode(text).length;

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

  const extension = /(?:\.[\p{L}\p{N}]{1,10}){1,2}$/u.exec(cleaned)?.[0] ?? "";
  let stem = "";

  const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(
    cleaned.slice(0, cleaned.length - extension.length),
  );

  for (const { segment } of graphemes) {
    if (utf8Length(stem + segment + extension) > MAX_NAME_BYTES) break;
    stem += segment;
  }

  return stem + extension;
}

export const attachmentPath = (digest: string, name: string) =>
  `${ATTACHMENTS_DIRECTORY}/${digest.slice(0, DIGEST_DIGITS)}/${safeFileName(name)}`;

export const ATTACHMENT_PATH = /^\/workspace\/attachments\/[0-9a-f]{16}\/(?!\.)[^/\p{Cc}]+$/u;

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
