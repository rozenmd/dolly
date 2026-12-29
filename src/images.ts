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

export const MAX_PROMPT_BYTES = 4 * Math.ceil(MAX_ATTACHMENT_BYTES / 3) + 256 * 1024;

export const PromptImage = Schema.Struct({
  mimeType: Schema.Literals(["image/png", "image/jpeg", "image/gif", "image/webp"]),
  data: Schema.String.check(
    Schema.isMaxLength(MAX_BASE64_LENGTH),
    Schema.makeFilter((data) => decodeBase64(data, MAX_IMAGE_BYTES) !== undefined),
  ),

  name: Schema.optional(Schema.String.check(Schema.isMaxLength(255))),
});

export type PromptImage = typeof PromptImage.Type;

export type StoredImage = ImageContent & { name?: string };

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

export const MAX_HYDRATED_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_HYDRATED_IMAGES = 20;

export const omittedImage = (reference: string) =>
  `[Earlier image omitted from this request to keep it within the size limit: ${reference}]`;

type Block = TextContent | ImageContent;

const DEFAULT_BUDGET = {
  bytes: MAX_HYDRATED_IMAGE_BYTES,
  images: MAX_HYDRATED_IMAGES,
  total: MAX_ATTACHMENT_BYTES,
  pages: MAX_DOCUMENT_PAGES,
};

async function waitForAttachmentRetry(signal: AbortSignal | undefined) {
  signal?.throwIfAborted();
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };

    const timer = setTimeout(finish, 50 + Math.floor(Math.random() * 101));
    signal?.addEventListener("abort", finish, { once: true });
  });
  signal?.throwIfAborted();
}

async function readWithSignal<T>(read: () => Promise<T>, signal: AbortSignal | undefined) {
  if (!signal) return read();
  signal.throwIfAborted();

  const aborted = Promise.withResolvers<never>();
  const cancel = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });

  try {
    const result = await Promise.race([aborted.promise, read()]);
    signal.throwIfAborted();

    return result;
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

type ImageRead<T> = { kind: "loaded"; value: T } | { kind: "missing" } | { kind: "transient" };

async function readImage<T>(
  read: () => Promise<T | null>,
  signal: AbortSignal | undefined,
): Promise<ImageRead<T>> {
  try {
    const value = await readWithSignal(read, signal);

    return value === null ? { kind: "missing" } : { kind: "loaded", value };
  } catch (error) {
    signal?.throwIfAborted();

    if (error instanceof Error && error.name === "AbortError") throw error;

    return { kind: "transient" };
  }
}

export class MissingPromptImage extends Error {}

type ImagePosition = "prompt" | "history" | "current";

async function headAttachment(bucket: R2Bucket, key: string, signal: AbortSignal | undefined) {
  signal?.throwIfAborted();

  try {
    return await bucket.head(key);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      (!("code" in error && error.code === 10058) &&
        error.message !==
          "head: Reduce your rate of simultaneous reads on the same object. (10058)")
    )
      throw error;

    await waitForAttachmentRetry(signal);

    return bucket.head(key);
  }
}

export async function resolveAttachments(
  bucket: R2Bucket,
  messages: readonly Message[],
  options: Partial<typeof DEFAULT_BUDGET> & { signal?: AbortSignal } = {},
): Promise<Message[]> {
  let { bytes, images, total, pages } = { ...DEFAULT_BUDGET, ...options };
  const { signal } = options;

  let full = false;
  let missingImages = 0;

  const missing = (position: ImagePosition): TextContent => {
    if (position === "prompt") throw new MissingPromptImage("Screenshot is missing from R2");

    if (position !== "history") throw new Error("Screenshot is missing from R2");
    missingImages += 1;

    return { type: "text", text: "[An image attached earlier is no longer available.]" };
  };

  const document = async (block: TextContent, required: boolean): Promise<Block> => {
    const attached = parseDocumentBlock(block.text);

    if (!attached) return block;

    if (!required && full) return { type: "text", text: omittedDocument(attached.name) };

    const head = await headAttachment(bucket, attached.reference.slice(5), signal);

    if (!head) return { type: "text", text: missingDocument(attached.name) };

    if (!required && (head.size > total || attached.pages > pages)) {
      full = true;

      return { type: "text", text: omittedDocument(attached.name) };
    }

    total -= head.size;
    pages -= attached.pages;

    return block;
  };

  const hydrate = async (block: Block, position: ImagePosition, user: boolean): Promise<Block> => {
    const required = position === "prompt";

    if (block.type === "text") return user ? await document(block, required) : block;

    if (!block.data.startsWith("r2://")) return block;

    if (!Schema.is(ScreenshotReference)(block.data))
      throw new Error("Invalid screenshot reference");

    if (!required && (full || images <= 0)) {
      full = true;

      return { type: "text", text: omittedImage(block.data) };
    }

    const key = block.data.slice(5);
    let retried = false;

    const load = async <T>(read: () => Promise<T | null>) => {
      let result = await readImage(read, signal);

      if (result.kind === "transient" && !retried) {
        retried = true;
        await waitForAttachmentRetry(signal);
        result = await readImage(read, signal);
      }

      if (result.kind === "transient") throw new Error("Screenshot could not be read from R2");

      return result;
    };

    const head = await load(() => bucket.head(key));

    if (head.kind === "missing") return missing(position);

    if (!required && head.value.size > Math.min(bytes, total)) {
      full = true;

      return { type: "text", text: omittedImage(block.data) };
    }

    const body = await load(async () => {
      const object = await bucket.get(key);
      signal?.throwIfAborted();

      return object ? await object.arrayBuffer() : null;
    });

    if (body.kind === "missing") return missing(position);
    bytes -= head.value.size;
    total -= head.value.size;
    images -= 1;

    return { ...block, data: Buffer.from(body.value).toString("base64") };
  };

  const resolved = [...messages];
  const prompt = resolved.findLastIndex((message) => message.role === "user");

  const resolve = async (index: number, position: ImagePosition) => {
    const message = resolved[index];

    if (
      (message.role !== "user" && message.role !== "toolResult") ||
      Schema.is(Schema.String)(message.content)
    )
      return;

    const content: Block[] = [];

    for (let block = message.content.length - 1; block >= 0; block -= 1)
      content.unshift(await hydrate(message.content[block], position, message.role === "user"));

    resolved[index] = message.role === "user" ? { ...message, content } : { ...message, content };
  };

  if (prompt >= 0) await resolve(prompt, "prompt");

  for (let index = resolved.length - 1; index >= 0; index -= 1)
    if (index !== prompt)
      await resolve(index, prompt < 0 || index < prompt ? "history" : "current");

  if (missingImages > 0)
    console.warn(
      JSON.stringify({
        event: "historical_images_missing",
        count: missingImages,
        position: "history",
      }),
    );

  return resolved;
}
