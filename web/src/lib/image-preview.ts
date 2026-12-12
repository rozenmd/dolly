import { useSyncExternalStore } from "react";

export type PreviewImage = {
  src: string;
                                                                     
  name: string;
                                                    
  opener: HTMLElement | null;
                                                                       
  composer: HTMLElement | null;
                                                                           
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
