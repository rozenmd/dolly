import { Buffer } from "node:buffer";
import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";
import * as Schema from "effect/Schema";
import { safeFileName } from "./attachment-files";
import {
  MAX_ATTACHMENT_BYTES,
  MAX_DOCUMENT_PAGES,
  decodeBase64,
  missingDocument,
  omittedDocument,
  parseDocumentBlock,
} from "./documents";

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGES = 4;

export const ScreenshotReference = Schema.String.check(
  Schema.isPattern(/^r2:\/\/screenshots\/(png|jpeg|gif|webp)\/[a-f0-9]{64}$/),
);

const MAX_BASE64_LENGTH = 4 * Math.ceil(MAX_IMAGE_BYTES / 3);

/**
 * A prompt's attachments together (screenshots and PDFs) as base64, plus text and JSON overhead,
 * only on the prompt route.
 */
export const MAX_PROMPT_BYTES = 4 * Math.ceil(MAX_ATTACHMENT_BYTES / 3) + 256 * 1024;

export const PromptImage = Schema.Struct({
  mimeType: Schema.Literals(["image/png", "image/jpeg", "image/gif", "image/webp"]),
  data: Schema.String.check(
    Schema.isMaxLength(MAX_BASE64_LENGTH),
    Schema.makeFilter((data) => decodeBase64(data, MAX_IMAGE_BYTES) !== undefined),
  ),
  /** The file's name, for display. Older clients and older stored images omit it. */
  name: Schema.optional(Schema.String.check(Schema.isMaxLength(255))),
});

export type PromptImage = typeof PromptImage.Type;

/** A stored image block: the transcript's reference plus the owner's file name, when known. */
export type StoredImage = ImageContent & { name?: string };

/** Content-addressed keys make retries immutable and deduplicate identical uploads. */
export async function storeImages(bucket: R2Bucket, images: readonly PromptImage[]) {
  const blocks: StoredImage[] = [];

  for (const image of images) {
    const bytes = Buffer.from(image.data, "base64");
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hash = Buffer.from(digest).toString("hex");
    const key = `screenshots/${image.mimeType.slice(6)}/${hash}`;

    await bucket.put(key, bytes, { httpMetadata: { contentType: image.mimeType } });
    const block: StoredImage = { type: "image", mimeType: image.mimeType, data: `r2://${key}` };

    if (image.name) block.name = safeFileName(image.name);
    blocks.push(block);
  }

  return blocks;
}

/**
 * What one model request hydrates from R2, newest images first: every screenshot a session ever
 * took stays in its history as an `r2://` reference, and hydrating them all on every request grew
 * with the session until the base64 copies and the request body built from them reset the Durable
 * Object's isolate for exceeding its memory limit (128 MB), on every retry. The budget holds one
 * maximum-sized image; the count stays within the 20 images per request providers accept at full
 * resolution.
 */
export const MAX_HYDRATED_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_HYDRATED_IMAGES = 20;

/** Stands in, for one request, for an older image past the hydration budget. */
export const omittedImage = (reference: string) =>
  `[Earlier image omitted from this request to keep it within the size limit: ${reference}]`;

type Block = TextContent | ImageContent;

const DEFAULT_BUDGET = {
  bytes: MAX_HYDRATED_IMAGE_BYTES,
  images: MAX_HYDRATED_IMAGES,
  total: MAX_ATTACHMENT_BYTES,
  pages: MAX_DOCUMENT_PAGES,
};

/**
 * Request-only hydration: never write base64 back into Pi entries, submissions or task state.
 * The newest user prompt's own attachments are always included: prompt admission already bounds
 * them (`MAX_IMAGES` of `MAX_IMAGE_BYTES`, `MAX_DOCUMENT_PAGES` pages, `MAX_ATTACHMENT_BYTES` in
 * all), and the model must see what the owner just sent. They are debited from the budget first;
 * other attachments follow newest first within what is left, one at a time, and older ones become a
 * text note, which the history keeps.
 *
 * Images are hydrated here, within `MAX_HYDRATED_IMAGE_BYTES` and `MAX_HYDRATED_IMAGES`. PDFs stay
 * document blocks for `attachDocuments` to swap in once the provider payload exists (Pi messages
 * can't hold a PDF); they only spend the budget. Everything together stays within
 * `MAX_ATTACHMENT_BYTES` and `MAX_DOCUMENT_PAGES`, so the request fits the providers' limits.
 */
export async function resolveAttachments(
  bucket: R2Bucket,
  messages: readonly Message[],
  budget: Partial<typeof DEFAULT_BUDGET> = {},
): Promise<Message[]> {
  let { bytes, images, total, pages } = { ...DEFAULT_BUDGET, ...budget };
  // Once one attachment is left out, every older one is too, so a request never skips back in time.
  let full = false;

  const document = async (block: TextContent, required: boolean): Promise<Block> => {
    const attached = parseDocumentBlock(block.text);

    if (!attached) return block;

    if (!required && full) return { type: "text", text: omittedDocument(attached.name) };

    // The size only: attachDocuments reads the PDF once the provider payload is built.
    const head = await bucket.head(attached.reference.slice(5));

    if (!head) return { type: "text", text: missingDocument(attached.name) };

    if (!required && (head.size > total || attached.pages > pages)) {
      full = true;

      return { type: "text", text: omittedDocument(attached.name) };
    }

    total -= head.size;
    pages -= attached.pages;

    return block;
  };

  const hydrate = async (block: Block, required: boolean, user: boolean): Promise<Block> => {
    if (block.type === "text") return user ? await document(block, required) : block;

    if (!block.data.startsWith("r2://")) return block;

    if (!Schema.is(ScreenshotReference)(block.data))
      throw new Error("Invalid screenshot reference");

    if (!required && (full || images <= 0)) {
      full = true;

      return { type: "text", text: omittedImage(block.data) };
    }

    const key = block.data.slice(5);
    // The size first, so an image past the budget is never read.
    const head = await bucket.head(key);

    if (!head) throw new Error("Screenshot is missing from R2");

    if (!required && head.size > Math.min(bytes, total)) {
      full = true;

      return { type: "text", text: omittedImage(block.data) };
    }

    const object = await bucket.get(key);

    if (!object) throw new Error("Screenshot is missing from R2");

    bytes -= head.size;
    total -= head.size;
    images -= 1;

    return { ...block, data: Buffer.from(await object.arrayBuffer()).toString("base64") };
  };

  const resolved = [...messages];
  const prompt = resolved.findLastIndex((message) => message.role === "user");

  const resolve = async (index: number, required: boolean) => {
    const message = resolved[index];

    if (
      (message.role !== "user" && message.role !== "toolResult") ||
      Schema.is(Schema.String)(message.content)
    )
      return;

    const content: Block[] = [];

    for (let block = message.content.length - 1; block >= 0; block -= 1)
      content.unshift(await hydrate(message.content[block], required, message.role === "user"));

    // Per role, so each keeps its own message type without an assertion.
    resolved[index] = message.role === "user" ? { ...message, content } : { ...message, content };
  };

  // The prompt's attachments are debited first, so later tool screenshots only get what is left.
  if (prompt >= 0) await resolve(prompt, true);

  for (let index = resolved.length - 1; index >= 0; index -= 1)
    if (index !== prompt) await resolve(index, false);

  return resolved;
}
