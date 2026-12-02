import type { TextContent } from "@earendil-works/pi-ai";
import * as Schema from "effect/Schema";

/**
 * Documents (PDFs) attached to a prompt. Pi's model messages carry only text and images, and the
 * Claude Code bridge flattens history to text, so the browser extracts a PDF's text and the prompt
 * carries it as one delimited text block per document: every provider reads it, and it needs no
 * parser in the Worker or a sandbox to read the file.
 */
export const MAX_DOCUMENTS = 4;

/** Extracted text kept per document; the browser truncates longer text and says so. */
export const MAX_DOCUMENT_CHARS = 100_000;

/**
 * The most one document adds to a prompt's JSON body: JSON escapes a control character as six
 * bytes (`\u0000`), more than any other character takes, plus its name and other fields.
 */
export const MAX_DOCUMENT_JSON_BYTES = 6 * MAX_DOCUMENT_CHARS + 4 * 1024;

export const PromptDocument = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  mimeType: Schema.Literal("application/pdf"),
  pages: Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(100_000)),
  text: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(MAX_DOCUMENT_CHARS)),
  /** The PDF had more text than `MAX_DOCUMENT_CHARS`, so `text` is its beginning. */
  truncated: Schema.optional(Schema.Boolean),
});

export type PromptDocument = typeof PromptDocument.Type;

/** Every document block starts with this; the web app and titles recognise it by its first line. */
export const DOCUMENT_OPEN = "<document ";
export const DOCUMENT_CLOSE = "</document>";

/** Attribute values stay on one line and inside their quotes. */
const attribute = (value: string) => value.replace(/[\p{Cc}"<>]/gu, "_").trim() || "document";

/** The text block a document becomes in the owner's prompt. */
export function documentBlock(document: PromptDocument): TextContent {
  const truncated = document.truncated ? ' truncated="true"' : "";

  const note = document.truncated
    ? `\n[Text truncated: only the first ${MAX_DOCUMENT_CHARS.toLocaleString("en-US")} characters of this PDF are included.]`
    : "";

  return {
    type: "text",
    text: `${DOCUMENT_OPEN}name="${attribute(document.name)}" type="${document.mimeType}" pages="${document.pages}"${truncated}>\n${document.text}${note}\n${DOCUMENT_CLOSE}`,
  };
}

/** The attached document a text block stands for, when it is a document block. */
export function parseDocumentBlock(text: string) {
  const match = text.startsWith(DOCUMENT_OPEN)
    ? /^<document name="([^"\n]*)" type="application\/pdf" pages="(\d+)"/.exec(text)
    : null;

  return match ? { name: match[1], pages: Number(match[2]) } : undefined;
}
