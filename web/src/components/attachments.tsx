import {
  DocumentTextIcon as DocumentIcon,
  PaperClipIcon as FileIcon,
} from "@heroicons/react/24/outline";
import { useRef, useState, type ClipboardEvent } from "react";
import { attachmentsFull, formatSize, readAttachments, type Attachment } from "../lib/images";

/** Paste and file-picker handlers that append files of any kind to a composer. */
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
      // Pasted text stays text; only pasted files are attached.
      const files = Array.from(event.clipboardData.files);

      if (!files.length) return;
      event.preventDefault();
      void add(files);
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
        aria-label="Attach files"
        title="Attach files (or paste / drop them)"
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
  onPreview,
}: {
  attachments: readonly Attachment[];
  disabled?: boolean;
  onRemove: (id: string) => void;
  /** Opens an image's preview; the thumbnail is a button, the remove control stays separate. */
  onPreview: (item: Attachment & { kind: "image" }, opener: HTMLElement) => void;
}) {
  if (!attachments.length) return null;

  return (
    <ul className="attachment-tray" aria-label="Attachments">
      {attachments.map((item) => (
        <li
          key={item.id}
          className={item.kind === "image" ? "attachment" : "attachment attachment-document"}
        >
          <AttachmentPreview item={item} onPreview={onPreview} />
          <button
            type="button"
            className="attachment-remove"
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

/** A composer attachment: a previewable image thumbnail, a PDF chip, or a file chip. */
function AttachmentPreview({
  item,
  onPreview,
}: {
  item: Attachment;
  onPreview: (item: Attachment & { kind: "image" }, opener: HTMLElement) => void;
}) {
  switch (item.kind) {
    case "image":
      return (
        <button
          type="button"
          className="attachment-image"
          aria-label={`Preview ${item.name}`}
          aria-haspopup="dialog"
          onClick={(event) => onPreview(item, event.currentTarget)}
        >
          <img src={item.preview} alt={item.name} />
        </button>
      );
    case "document":
      return <DocumentChip name={item.name} pages={item.pages} />;
    case "file":
      return <FileChip name={item.name} size={item.size} />;
  }
}

/** An attached PDF: its name and length. */
export function DocumentChip({ name, pages }: { name: string; pages: number }) {
  return (
    <span className="document-chip" title={name}>
      <DocumentIcon className="document-chip-icon" aria-hidden="true" />
      <span className="document-chip-text">
        <span className="document-chip-name">{name}</span>
        <span className="document-chip-meta">
          PDF · {pages} page{pages === 1 ? "" : "s"}
        </span>
      </span>
    </span>
  );
}

/** What kind of file a name says it is, for a chip: its extension, or "File". */
function fileKind(name: string) {
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 ? name.slice(dot + 1) : "";

  return /^[\p{L}\p{N}]{1,8}$/u.test(extension) ? extension.toUpperCase() : "File";
}

/** An attached file the agent reads from the sandbox: its name, kind and size. */
export function FileChip({ name, size, path }: { name: string; size: number; path?: string }) {
  return (
    <span className="document-chip file-chip" title={path ? `${name}\n${path}` : name}>
      <FileIcon className="document-chip-icon file-chip-icon" aria-hidden="true" />
      <span className="document-chip-text">
        <span className="document-chip-name">{name}</span>
        <span className="document-chip-meta">
          {fileKind(name)} · {formatSize(size)}
        </span>
      </span>
    </span>
  );
}
