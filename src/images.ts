import { Buffer } from "node:buffer";
import type { ImageContent, Message, TextContent } from "@earendil-works/pi-ai";
import * as Schema from "effect/Schema";
import { MAX_DOCUMENTS, MAX_DOCUMENT_JSON_BYTES } from "./documents";

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGES = 4;

export const ScreenshotReference = Schema.String.check(
  Schema.isPattern(/^r2:\/\/screenshots\/(png|jpeg|gif|webp)\/[a-f0-9]{64}$/),
);

const MAX_BASE64_LENGTH = 4 * Math.ceil(MAX_IMAGE_BYTES / 3);

/**
 * Allow four maximum-sized images and four maximum-sized PDFs' text plus text and JSON overhead,
 * only on the prompt route.
 */
export const MAX_PROMPT_BYTES =
  MAX_IMAGES * MAX_BASE64_LENGTH + MAX_DOCUMENTS * MAX_DOCUMENT_JSON_BYTES + 256 * 1024;

export const PromptImage = Schema.Struct({
  mimeType: Schema.Literals(["image/png", "image/jpeg", "image/gif", "image/webp"]),
  data: Schema.String.check(
    Schema.isMaxLength(MAX_BASE64_LENGTH),
    Schema.makeFilter((data) => {
      if (!data.length || data.length > MAX_BASE64_LENGTH || data.length % 4 !== 0) return false;

      const bytes = Buffer.from(data, "base64");

      return (
        bytes.length > 0 && bytes.length <= MAX_IMAGE_BYTES && bytes.toString("base64") === data
      );
    }),
  ),
});

export type PromptImage = typeof PromptImage.Type;

/** Content-addressed keys make retries immutable and deduplicate identical uploads. */
export async function storeImages(bucket: R2Bucket, images: readonly PromptImage[]) {
  const blocks: ImageContent[] = [];

  for (const image of images) {
    const bytes = Buffer.from(image.data, "base64");
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hash = Buffer.from(digest).toString("hex");
    const key = `screenshots/${image.mimeType.slice(6)}/${hash}`;

    await bucket.put(key, bytes, { httpMetadata: { contentType: image.mimeType } });
    blocks.push({ type: "image", mimeType: image.mimeType, data: `r2://${key}` });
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

/**
 * Request-only hydration: never write base64 back into Pi entries, submissions or task state.
 * The newest user prompt's own attachments are always hydrated: prompt admission already bounds
 * them (`MAX_IMAGES` of `MAX_IMAGE_BYTES`), and the model must see what the owner just sent. They
 * are debited from the budget first; other images are hydrated newest first within what is left of `MAX_HYDRATED_IMAGE_BYTES` and
 * `MAX_HYDRATED_IMAGES`, one at a time; older ones become a text note naming their reference,
 * which the history keeps.
 */
export async function resolveImages(
  bucket: R2Bucket,
  messages: readonly Message[],
  budget = { bytes: MAX_HYDRATED_IMAGE_BYTES, images: MAX_HYDRATED_IMAGES },
): Promise<Message[]> {
  let bytes = budget.bytes;
  let images = budget.images;
  // Once one image is left out, every older one is too, so a request never skips back in time.
  let full = false;

  const hydrate = async (block: Block, required: boolean): Promise<Block> => {
    if (block.type !== "image" || !block.data.startsWith("r2://")) return block;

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

    if (!required && head.size > bytes) {
      full = true;

      return { type: "text", text: omittedImage(block.data) };
    }

    const object = await bucket.get(key);

    if (!object) throw new Error("Screenshot is missing from R2");

    bytes -= head.size;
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
      content.unshift(await hydrate(message.content[block], required));

    // Per role, so each keeps its own message type without an assertion.
    resolved[index] = message.role === "user" ? { ...message, content } : { ...message, content };
  };

  // The prompt's attachments are debited first, so later tool screenshots only get what is left.
  if (prompt >= 0) await resolve(prompt, true);

  for (let index = resolved.length - 1; index >= 0; index -= 1)
    if (index !== prompt) await resolve(index, false);

  return resolved;
}
