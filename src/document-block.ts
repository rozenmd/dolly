import type { TextContent } from "@earendil-works/pi-ai";

export const MAX_DOCUMENTS = 4;

export const MAX_DOCUMENT_PAGES = 100;

export const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

export const PDF_TYPE = "application/pdf";

const attribute = (value: string) => value.replace(/[\p{Cc}"<>]/gu, "_").trim() || "document.pdf";

const MARKER =
  /^<document name="([^"<>\p{Cc}]*)" type="application\/pdf" pages="(\d+)" ref="(r2:\/\/documents\/pdf\/[a-f0-9]{64})" \/>$/u;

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

export function parseDocumentBlock(text: string) {
  const match = text.startsWith("<document ") ? MARKER.exec(text) : null;

  return match ? { name: match[1], pages: Number(match[2]), reference: match[3] } : undefined;
}
