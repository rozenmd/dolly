import { Buffer } from "node:buffer";
import type { TextContent } from "@earendil-works/pi-ai";
import * as Schema from "effect/Schema";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_DOCUMENT_PAGES,
  PDF_TYPE,
  documentBlock,
  parseDocumentBlock,
} from "./document-block";

export {
  MAX_ATTACHMENT_BYTES,
  MAX_DOCUMENT_PAGES,
  MAX_DOCUMENTS,
  PDF_TYPE,
  documentBlock,
  parseDocumentBlock,
} from "./document-block";

export const DocumentReference = Schema.String.check(
  Schema.isPattern(/^r2:\/\/documents\/pdf\/[a-f0-9]{64}$/),
);

export function decodeBase64(data: string, maxBytes: number) {
  if (!data.length || data.length > 4 * Math.ceil(maxBytes / 3) || data.length % 4 !== 0)
    return undefined;

  const bytes = Buffer.from(data, "base64");

  return bytes.length > 0 && bytes.length <= maxBytes && bytes.toString("base64") === data
    ? bytes
    : undefined;
}

export const base64Size = (data: string) =>
  (data.length / 4) * 3 - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);

const PDF_MAGIC = Buffer.from("%PDF-");

export const PromptDocument = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  mimeType: Schema.Literal(PDF_TYPE),
                                                                                          
  pages: Schema.Int.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(MAX_DOCUMENT_PAGES)),
  data: Schema.String.check(
    Schema.makeFilter((data) => {
      const bytes = decodeBase64(data, MAX_ATTACHMENT_BYTES);

      return bytes !== undefined && bytes.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC);
    }),
  ),
});

export type PromptDocument = typeof PromptDocument.Type;

export async function storeDocuments(bucket: R2Bucket, documents: readonly PromptDocument[]) {
  const blocks: TextContent[] = [];

  for (const document of documents) {
    const bytes = Buffer.from(document.data, "base64");
    const hash = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
    const key = `documents/pdf/${hash}`;

    await bucket.put(key, bytes, { httpMetadata: { contentType: PDF_TYPE } });
    blocks.push(documentBlock({ ...document, reference: `r2://${key}` }));
  }

  return blocks;
}

export const omittedDocument = (name: string) =>
  `[Earlier PDF omitted from this request to keep it within the size limit: ${name}]`;

export const missingDocument = (name: string) => `[Attached PDF no longer available: ${name}]`;

const Item = Schema.Record(Schema.String, Schema.Unknown);
const Items = Schema.Array(Item);

type Item = typeof Item.Type;

const RESPONSES_APIS = new Set([
  "openai-responses",
  "openai-codex-responses",
  "azure-openai-responses",
]);

export async function attachDocuments(bucket: R2Bucket, api: string, payload: Item) {
  const anthropic = api === "anthropic-messages";
  const field = anthropic ? "messages" : RESPONSES_APIS.has(api) ? "input" : undefined;
  const items = field === undefined ? undefined : payload[field];

  if (field === undefined || !Schema.is(Items)(items)) return undefined;

  const textType = anthropic ? "text" : "input_text";
  let found = false;

  const native = async (block: Item): Promise<Item> => {
    const text = Schema.is(Schema.String)(block.text) ? block.text : "";
    const document = block.type === textType ? parseDocumentBlock(text) : undefined;

    if (!document) return block;
    found = true;

    const object = await bucket.get(document.reference.slice(5));

    if (!object) return { ...block, text: missingDocument(document.name) };

    const data = Buffer.from(await object.arrayBuffer()).toString("base64");

    if (!anthropic)
      return {
        type: "input_file",
        filename: document.name,
        file_data: `data:${PDF_TYPE};base64,${data}`,
      };

    const source = { type: "base64", media_type: PDF_TYPE, data };

    return block.cache_control === undefined
      ? { type: "document", source, title: document.name }
      : { type: "document", source, title: document.name, cache_control: block.cache_control };
  };

  const next: Item[] = [];

  for (const item of items) {
    if (item.role !== "user" || !Schema.is(Items)(item.content)) {
      next.push(item);
      continue;
    }

    const content: Item[] = [];

    for (const block of item.content) content.push(await native(block));
    next.push({ ...item, content });
  }

  return found ? { ...payload, [field]: next } : undefined;
}
