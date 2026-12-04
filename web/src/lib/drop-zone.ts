import { useEffect } from "react";
import { activeDropTarget } from "./drop-target";

/** Files are the one drag type every desktop browser names in `dataTransfer.types`. */
export function carriesFiles(types: readonly string[] | undefined): boolean {
  return Boolean(types?.includes("Files"));
}

/**
 * Whether a dragleave left the window: it has no related element, or its pointer is outside the
 * viewport. Moving between child elements always has a related element inside it.
 */
export function leftWindow(
  related: EventTarget | null,
  x: number,
  y: number,
  width: number,
  height: number,
): boolean {
  if (related === null) return true;

  return x <= 0 || y <= 0 || x >= width || y >= height;
}

/** How long a drag may go without a dragover before the overlay gives up (a cancelled drag). */
const STALE_DRAG_MS = 300;

/**
 * Window-wide handling for file drags: one overlay, one drop path for every composer. Text, link
 * and in-page drags keep their normal behaviour.
 */
export function useWindowFileDrop(onVisible: (visible: boolean) => void) {
  useEffect(() => {
    // A drag that started inside the page keeps its own behaviour until it ends.
    let internal = false;
    let visible = false;
    let stale: ReturnType<typeof setTimeout> | undefined;

    const show = (next: boolean) => {
      if (visible === next) return;
      visible = next;
      onVisible(next);
    };

    const hide = () => {
      clearTimeout(stale);
      stale = undefined;
      show(false);
    };

    const hasFiles = (event: DragEvent) => carriesFiles(event.dataTransfer?.types);

    const dragstart = () => {
      internal = true;
      hide();
    };

    const dragend = () => {
      internal = false;
      hide();
    };

    const dragenter = (event: DragEvent) => {
      if (internal || !hasFiles(event)) return;
      event.preventDefault();
      show(Boolean(activeDropTarget()));
    };

    const dragover = (event: DragEvent) => {
      if (internal || !hasFiles(event)) return;
      event.preventDefault();
      const target = activeDropTarget();

      if (event.dataTransfer) event.dataTransfer.dropEffect = target ? "copy" : "none";
      show(Boolean(target));
      clearTimeout(stale);
      stale = setTimeout(hide, STALE_DRAG_MS);
    };

    const drop = (event: DragEvent) => {
      if (internal) {
        dragend();

        return;
      }

      if (!hasFiles(event)) return;
      // Always stop the browser navigating to the file, even when no composer can take it.
      event.preventDefault();
      const target = activeDropTarget();
      const files = event.dataTransfer?.files;
      hide();

      if (!target || !files?.length) return;

      // Focus once the composer can take it again: the new-session dialog disables its fields
      // while the dropped files are read, and a disabled field cannot take focus.
      void Promise.resolve(target.add(Array.from(files))).then(() => target.focus());
    };

    const dragleave = (event: DragEvent) => {
      if (internal || !hasFiles(event)) return;

      const left = leftWindow(
        event.relatedTarget,
        event.clientX,
        event.clientY,
        window.innerWidth,
        window.innerHeight,
      );

      if (left) hide();
    };

    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") hide();
    };

    const blur = () => hide();

    const visibility = () => {
      if (document.visibilityState === "hidden") hide();
    };

    window.addEventListener("dragstart", dragstart, true);
    window.addEventListener("dragenter", dragenter);
    window.addEventListener("dragover", dragover);
    window.addEventListener("dragleave", dragleave);
    window.addEventListener("drop", drop);
    window.addEventListener("dragend", dragend, true);
    window.addEventListener("keydown", keydown);
    window.addEventListener("blur", blur);
    document.addEventListener("visibilitychange", visibility);

    return () => {
      clearTimeout(stale);
      window.removeEventListener("dragstart", dragstart, true);
      window.removeEventListener("dragenter", dragenter);
      window.removeEventListener("dragover", dragover);
      window.removeEventListener("dragleave", dragleave);
      window.removeEventListener("drop", drop);
      window.removeEventListener("dragend", dragend, true);
      window.removeEventListener("keydown", keydown);
      window.removeEventListener("blur", blur);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [onVisible]);
}
