import { DocumentTextIcon as DocumentIcon } from "@heroicons/react/24/outline";
import { useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import {
  ACCEPTED_TYPES,
  attachmentsFull,
  isAcceptedFile,
  readAttachments,
  type Attachment,
} from "../lib/images";

/** Paste, drop and file-picker handlers that append screenshots and PDFs to a composer. */
export function useAttachmentInput(
  attachments: readonly Attachment[],
  onChange: (next: Attachment[]) => void,
  onError: (message: string) => void,
  disabled = false,
) {
  const busy = useRef(false);
  const [reading, setReading] = useState(false);

  async function add(files: Iterable<File>) {
    if (disabled) return;

    if (busy.current) {
      onError("Wait for the current attachments to finish loading.");

      return;
    }

    busy.current = true;
    setReading(true);

    try {
      const { attachments: added, error } = await readAttachments(files, attachments);
      onError(error);

      if (added.length) onChange([...attachments, ...added]);
    } catch {
      onError("Could not read the attachment. Please try again.");
    } finally {
      busy.current = false;
      setReading(false);
    }
  }

  return {
    add,
    reading,
    onPaste(event: ClipboardEvent) {
      const files = Array.from(event.clipboardData.files).filter(isAcceptedFile);

      if (!files.length) return;
      event.preventDefault();
      void add(files);
    },
    onDragOver(event: DragEvent) {
      if (event.dataTransfer.types.includes("Files")) event.preventDefault();
    },
    onDrop(event: DragEvent) {
      if (!event.dataTransfer.files.length) return;
      event.preventDefault();
      void add(Array.from(event.dataTransfer.files));
    },
  };
}

export function AttachButton({
  disabled,
  attachments,
  onFiles,
}: {
  disabled?: boolean;
  attachments: readonly Attachment[];
  onFiles: (files: File[]) => void;
}) {
  const input = useRef<HTMLInputElement>(null);

  return (
    <>
      <input
        ref={input}
        type="file"
        accept={ACCEPTED_TYPES}
        multiple
        hidden
        onChange={(event) => {
          onFiles(Array.from(event.target.files ?? []));
          event.target.value = "";
        }}
      />
      <button
        type="button"
        className="attach-button"
        aria-label="Attach screenshot or PDF"
        title="Attach screenshots or PDFs (or paste / drop them)"
        disabled={disabled || attachmentsFull(attachments)}
        onClick={() => input.current?.click()}
      >
        <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
          <path
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            d="m21 12-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6l7.9-7.9"
          />
        </svg>
      </button>
    </>
  );
}

export function AttachmentTray({
  attachments,
  disabled,
  onRemove,
}: {
  attachments: readonly Attachment[];
  disabled?: boolean;
  onRemove: (id: string) => void;
}) {
  if (!attachments.length) return null;

  return (
    <ul className="attachment-tray" aria-label="Attachments">
      {attachments.map((item) => (
        <li
          key={item.id}
          className={item.kind === "document" ? "attachment attachment-document" : "attachment"}
        >
          {item.kind === "image" ? (
            <img src={item.preview} alt={item.name} />
          ) : (
            <DocumentChip name={item.name} pages={item.pages} truncated={item.truncated} />
          )}
          <button
            type="button"
            aria-label={`Remove ${item.name}`}
            disabled={disabled}
            onClick={() => onRemove(item.id)}
          >
            ×
          </button>
        </li>
      ))}
    </ul>
  );
}

/** An attached PDF: its name and length, standing in for the text sent with the prompt. */
export function DocumentChip({
  name,
  pages,
  truncated,
}: {
  name: string;
  pages: number;
  truncated?: boolean;
}) {
  return (
    <span className="document-chip" title={truncated ? `${name}: text truncated` : name}>
      <DocumentIcon className="document-chip-icon" aria-hidden="true" />
      <span className="document-chip-text">
        <span className="document-chip-name">{name}</span>
        <span className="document-chip-meta">
          PDF · {pages} page{pages === 1 ? "" : "s"}
          {truncated ? " · truncated" : ""}
        </span>
      </span>
    </span>
  );
}
