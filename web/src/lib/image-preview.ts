import { useSyncExternalStore } from "react";

/** The image the preview shows, and where it came from, for focus return and layout. */
export type PreviewImage = {
  src: string;
  /** The file's name: the image's alt text and the dialog's name. */
  name: string;
  /** The thumbnail or sent image that opened it. */
  opener: HTMLElement | null;
  /** The composer kept above the backdrop; the image fits above it. */
  composer: HTMLElement | null;
  /** The composer thumbnail's attachment id, when it came from a draft. */
  id?: string;
};

let current: PreviewImage | null = null;
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of listeners) listener();
};

export function openImagePreview(image: PreviewImage) {
  current = image;
  notify();
}

export function closeImagePreview() {
  if (!current) return;
  current = null;
  notify();
}

/** The open preview, or null; shared by the composer's thumbnails and the conversation's images. */
export function useImagePreview() {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);

      return () => listeners.delete(listener);
    },
    () => current,
    () => null,
  );
}
