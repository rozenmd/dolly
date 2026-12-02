import { Buffer } from "node:buffer";
import * as Schema from "effect/Schema";
import { MAX_FILE_BYTES, attachmentPath, displayName, type AttachedFile } from "./attachment-files";
import { decodeBase64 } from "./documents";

export {
  ATTACHMENTS_DIRECTORY,
  MAX_FILE_BYTES,
  MAX_FILES,
  filesNote,
  parseFilesNote,
} from "./attachment-files";

/** Any other file attached to a prompt (see attachment-files.ts), as base64. */
export const PromptFile = Schema.Struct({
  name: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(255)),
  data: Schema.String.check(
    Schema.makeFilter((data) => decodeBase64(data, MAX_FILE_BYTES) !== undefined),
  ),
});

export type PromptFile = typeof PromptFile.Type;

/** What the sandbox writes: the stored copy's R2 key, its size and where it goes. */
export type StagedFile = { key: string; size: number; path: string };

/** R2 keys of attached files, content-addressed like screenshots and PDFs. */
export const FILE_KEY = /^attachments\/[a-f0-9]{64}$/;

/**
 * Store each file in R2 under its SHA-256, so a retried prompt or the same file attached twice is
 * one object. Returns what the prompt's note lists and what the sandbox stages.
 */
export async function storeFiles(bucket: R2Bucket, files: readonly PromptFile[]) {
  const listed: AttachedFile[] = [];
  const staged: StagedFile[] = [];

  for (const file of files) {
    const bytes = Buffer.from(file.data, "base64");
    const hash = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
    const key = `attachments/${hash}`;
    const path = attachmentPath(hash, file.name);

    await bucket.put(key, bytes, { httpMetadata: { contentType: "application/octet-stream" } });
    listed.push({ name: displayName(file.name), size: bytes.length, path });

    // The same file attached twice is written once.
    if (!staged.some((item) => item.path === path)) staged.push({ key, size: bytes.length, path });
  }

  return { listed, staged };
}
