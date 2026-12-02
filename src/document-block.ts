import type { TextContent } from "@earendil-works/pi-ai";

/**
 * The limits and the text block format of PDFs attached to a prompt, shared by the Worker
 * (documents.ts) and the web app, so it has no Worker or Node dependencies.
 */
export const MAX_DOCUMENTS = 4;

/** Anthropic and OpenAI each read at most 100 PDF pages in one request. */
export const MAX_DOCUMENT_PAGES = 100;

/**
 * One prompt's attachments together, screenshots and PDFs, and what one request hydrates: as
 * base64 it stays under Anthropic's 32 MB request limit. Four maximum-sized screenshots still fit.
 */
export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export const PDF_TYPE = "application/pdf";

/** Attribute values stay on one line and inside their quotes. */
const attribute = (value: string) => value.replace(/[\p{Cc}"<>]/gu, "_").trim() || "document.pdf";

const MARKER =
  /^<document name="([^"<>\p{Cc}]*)" type="application\/pdf" pages="(\d+)" ref="(r2:\/\/documents\/pdf\/[a-f0-9]{64})" \/>$/u;

/** The text block that stands for a stored PDF in the owner's prompt. */
export function documentBlock(document: {
  name: string;
  pages: number;
  reference: string;
}): TextContent {
  return {
    type: "text",
    text: `<document name="${attribute(document.name)}" type="${PDF_TYPE}" pages="${document.pages}" ref="${document.reference}" />`,
  };
}

/** The stored PDF a text block stands for, when it is a document block. */
export function parseDocumentBlock(text: string) {
  const match = text.startsWith("<document ") ? MARKER.exec(text) : null;

  return match ? { name: match[1], pages: Number(match[2]), reference: match[3] } : undefined;
}
