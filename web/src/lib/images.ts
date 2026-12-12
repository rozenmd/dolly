import {
  MAX_ATTACHMENT_BYTES,
  MAX_DOCUMENT_PAGES,
  MAX_DOCUMENTS,
  PDF_TYPE,
  countPdfPages,
} from "./documents";
import { MAX_FILE_BYTES, MAX_FILES } from "../../../src/attachment-files";

export type ImageAttachment = {
  readonly kind: "image";
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly data: string;
  readonly size: number;
  readonly preview: string;
};

export type DocumentAttachment = {
  readonly kind: "document";
  readonly id: string;
  readonly name: string;
  readonly mimeType: typeof PDF_TYPE;
  readonly data: string;
  readonly size: number;
  readonly pages: number;
};

export type FileAttachment = {
  readonly kind: "file";
  readonly id: string;
  readonly name: string;
  readonly data: string;
  readonly size: number;
};

export type Attachment = ImageAttachment | DocumentAttachment | FileAttachment;

export const MAX_IMAGES = 4;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

const isPdf = (file: File) => file.type === PDF_TYPE || (!file.type && /\.pdf$/i.test(file.name));

export const attachmentsFull = (attachments: readonly Attachment[]) =>
  count(attachments, "image") >= MAX_IMAGES &&
  count(attachments, "document") >= MAX_DOCUMENTS &&
  count(attachments, "file") >= MAX_FILES;

const count = (attachments: readonly Attachment[], kind: Attachment["kind"]) =>
  attachments.filter((item) => item.kind === kind).length;

const recentImageSizes = new Map<string, { width: number; height: number }>();

export function localImageSize(src: string) {
  return src.startsWith("/api/screenshots/") ? recentImageSizes.get(src) : undefined;
}

async function rememberImageSize(file: File, preview: string) {
  const image = new Image();
  image.src = preview;

  try {
    const [digest] = await Promise.all([
      file.arrayBuffer().then((bytes) => crypto.subtle.digest("SHA-256", bytes)),
      image.decode(),
    ]);

    const hash = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");

    const src = `/api/screenshots/${file.type.slice(6)}/${hash}`;

    recentImageSizes.delete(src);
    recentImageSizes.set(src, { width: image.naturalWidth, height: image.naturalHeight });

    if (recentImageSizes.size > 128) recentImageSizes.delete(recentImageSizes.keys().next().value!);
  } catch {
                                                                                              
  }
}

function base64(file: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(reader.error ?? new Error("Could not read the file"));
    reader.readAsDataURL(file);
  });
}

export function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} byte${bytes === 1 ? "" : "s"}`;

  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;

  return `${(bytes / 1024 / 1024).toFixed(1).replace(/\.0$/, "")} MB`;
}

const MAX_FILE_MB = MAX_FILE_BYTES / 1024 / 1024;
const MAX_TOTAL_MB = MAX_ATTACHMENT_BYTES / 1024 / 1024;

export async function readAttachments(
  files: Iterable<File>,
  existing: readonly Attachment[],
): Promise<{ attachments: Attachment[]; error: string }> {
  const attachments: Attachment[] = [];
  let error = "";

  for (const file of files) {
    const all = [...existing, ...attachments];
    const bytes = all.reduce((sum, item) => sum + item.size, 0);

    if (isPdf(file)) {
      const name = file.name || "document.pdf";

      if (!file.size || bytes + file.size > MAX_ATTACHMENT_BYTES) {
        error = `${name} must be non-empty, and attachments can total at most 20 MB.`;
        continue;
      }

      if (count(all, "document") >= MAX_DOCUMENTS) {
        error = `You can attach up to ${MAX_DOCUMENTS} PDFs.`;
        continue;
      }

      try {
        const pages = await countPdfPages(file, name);

        const used = all.reduce(
          (sum, item) => sum + (item.kind === "document" ? item.pages : 0),
          0,
        );

        if (used + pages > MAX_DOCUMENT_PAGES) {
          error = `${name} has ${pages} pages; PDFs can total at most ${MAX_DOCUMENT_PAGES} pages.`;
          continue;
        }

        attachments.push({
          kind: "document",
          id: crypto.randomUUID(),
          name,
          mimeType: PDF_TYPE,
          data: await base64(file),
          size: file.size,
          pages,
        });
      } catch (cause) {
        error = cause instanceof Error ? cause.message : `${name} could not be read.`;
      }

      continue;
    }

    if (!TYPES.has(file.type)) {
      const name = file.name || "file";

      if (!file.size) {
        error = `${name} is empty.`;
        continue;
      }

      if (file.size > MAX_FILE_BYTES) {
        error = `${name} is too large: files can be at most ${MAX_FILE_MB} MB.`;
        continue;
      }

      if (count(all, "file") >= MAX_FILES) {
        error = `You can attach up to ${MAX_FILES} files besides screenshots and PDFs.`;
        continue;
      }

      if (bytes + file.size > MAX_ATTACHMENT_BYTES) {
        error = `${name} doesn't fit: attachments can total at most ${MAX_TOTAL_MB} MB.`;
        continue;
      }

      attachments.push({
        kind: "file",
        id: crypto.randomUUID(),
        name,
        data: await base64(file),
        size: file.size,
      });
      continue;
    }

    if (!file.size || file.size > MAX_IMAGE_BYTES) {
      error = `${file.name || "Image"} must be non-empty and no larger than 5 MB.`;
      continue;
    }

    if (count(all, "image") >= MAX_IMAGES) {
      error = `You can attach up to ${MAX_IMAGES} images.`;
      continue;
    }

    if (bytes + file.size > MAX_ATTACHMENT_BYTES) {
      error = "Attachments can total at most 20 MB.";
      continue;
    }

    const data = await base64(file);
    const preview = `data:${file.type};base64,${data}`;
    await rememberImageSize(file, preview);

    attachments.push({
      kind: "image",
      id: crypto.randomUUID(),
      name: file.name || "screenshot",
      mimeType: file.type,
      data,
      size: file.size,
      preview,
    });
  }

  return { attachments, error };
}

type PromptDocumentBody = { name: string; mimeType: string; pages: number; data: string };

type AttachmentsBody = {
  images?: { mimeType: string; data: string; name?: string }[];
  documents?: PromptDocumentBody[];
  files?: { name: string; data: string }[];
};

export function attachmentsBody(attachments: readonly Attachment[]) {
  const body: AttachmentsBody = {};

  for (const item of attachments)
    if (item.kind === "image")
      (body.images ??= []).push({ mimeType: item.mimeType, data: item.data, name: item.name });
    else if (item.kind === "file") (body.files ??= []).push({ name: item.name, data: item.data });
    else
      (body.documents ??= []).push({
        name: item.name,
        mimeType: item.mimeType,
        pages: item.pages,
        data: item.data,
      });

  return body;
}
