import {
  MAX_ATTACHMENT_BYTES,
  MAX_DOCUMENT_PAGES,
  MAX_DOCUMENTS,
  PDF_TYPE,
  countPdfPages,
} from "./documents";

/** A screenshot attached to a prompt, sent as base64 alongside its text. */
export type ImageAttachment = {
  readonly kind: "image";
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
  readonly data: string;
  readonly size: number;
  readonly preview: string;
};

/** A PDF attached to a prompt, sent as base64 and read by the model as the file itself. */
export type DocumentAttachment = {
  readonly kind: "document";
  readonly id: string;
  readonly name: string;
  readonly mimeType: typeof PDF_TYPE;
  readonly data: string;
  readonly size: number;
  readonly pages: number;
};

export type Attachment = ImageAttachment | DocumentAttachment;

export const MAX_IMAGES = 4;
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** What the file picker offers and paste accepts. */
export const ACCEPTED_TYPES = [...TYPES, PDF_TYPE].join(",");

export const isAcceptedFile = (file: File) => TYPES.has(file.type) || isPdf(file);

/** Some platforms leave a dropped PDF's type empty; its extension still says what it is. */
const isPdf = (file: File) => file.type === PDF_TYPE || (!file.type && /\.pdf$/i.test(file.name));

/** No more attachments fit once both kinds are at their limits. */
export const attachmentsFull = (attachments: readonly Attachment[]) =>
  count(attachments, "image") >= MAX_IMAGES && count(attachments, "document") >= MAX_DOCUMENTS;

const count = (attachments: readonly Attachment[], kind: Attachment["kind"]) =>
  attachments.filter((item) => item.kind === kind).length;

function base64(file: Blob) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
    reader.onerror = () => reject(reader.error ?? new Error("Could not read the file"));
    reader.readAsDataURL(file);
  });
}

/** Reads image and PDF files, returning accepted attachments and a message for any rejected ones. */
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
      error = "Only PNG, JPEG, GIF and WebP images and PDFs can be attached.";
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

    attachments.push({
      kind: "image",
      id: crypto.randomUUID(),
      name: file.name || "screenshot",
      mimeType: file.type,
      data,
      size: file.size,
      preview: `data:${file.type};base64,${data}`,
    });
  }

  return { attachments, error };
}

type PromptDocumentBody = { name: string; mimeType: string; pages: number; data: string };

/** The prompt body's attachment fields. */
type AttachmentsBody = {
  images?: { mimeType: string; data: string }[];
  documents?: PromptDocumentBody[];
};

/** The prompt body's `images` and `documents`, omitting either when there are none. */
export function attachmentsBody(attachments: readonly Attachment[]) {
  const body: AttachmentsBody = {};

  for (const item of attachments)
    if (item.kind === "image")
      (body.images ??= []).push({ mimeType: item.mimeType, data: item.data });
    else
      (body.documents ??= []).push({
        name: item.name,
        mimeType: item.mimeType,
        pages: item.pages,
        data: item.data,
      });

  return body;
}
