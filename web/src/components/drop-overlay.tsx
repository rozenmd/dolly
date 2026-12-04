import { ArrowUpTrayIcon } from "@heroicons/react/24/outline";
import { useEffect, useRef, useState } from "react";
import { useWindowFileDrop } from "../lib/drop-zone";

/** Matches the overlay's CSS fade, so the element leaves the top layer once it is invisible. */
const FADE_MS = 120;

/**
 * The window-wide file drop zone. One overlay for every route, above dialogs and menus, driven by
 * window listeners; the composer that receives the files is the registered attach target.
 */
export function WindowDropZone() {
  const [visible, setVisible] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [popover, setPopover] = useState(true);
  const overlay = useRef<HTMLDivElement>(null);

  useWindowFileDrop(setVisible);

  // The top layer is what puts the overlay above a modal <dialog>; without the Popover API the
  // element still covers the app but cannot rise above one.
  useEffect(() => {
    setPopover("showPopover" in HTMLElement.prototype);
  }, []);

  useEffect(() => {
    if (visible) {
      setMounted(true);

      return;
    }

    const timer = setTimeout(() => setMounted(false), FADE_MS);

    return () => clearTimeout(timer);
  }, [visible]);

  useEffect(() => {
    const element = overlay.current;

    if (!mounted || !element || !popover) return;

    if (!element.matches(":popover-open")) element.showPopover();

    return () => {
      if (element.matches(":popover-open")) element.hidePopover();
    };
  }, [mounted, popover]);

  // Dev preview only: a real OS drag cannot be started by the preview tool, so `?drop-preview=1`
  // keeps a file drag over the window, which shows the overlay exactly as a drag would.
  useEffect(() => {
    if (!import.meta.env.DEV) return;

    if (new URLSearchParams(window.location.search).get("drop-preview") !== "1") return;

    const drag = () => {
      const dataTransfer = new DataTransfer();

      dataTransfer.items.add(new File(["preview"], "preview.txt", { type: "text/plain" }));
      window.dispatchEvent(
        new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer }),
      );
    };

    drag();
    const timer = setInterval(drag, 100);

    return () => clearInterval(timer);
  }, []);

  if (!mounted) return null;

  return (
    <div
      ref={overlay}
      className="drop-overlay"
      data-visible={visible}
      data-fallback={popover ? undefined : "true"}
      popover={popover ? "manual" : undefined}
      aria-hidden="true"
    >
      <div className="drop-overlay-content">
        <ArrowUpTrayIcon className="drop-overlay-icon" />
        <p className="drop-overlay-title">Attach files</p>
        <p className="drop-overlay-hint">Drop anywhere to add them to your message.</p>
      </div>
    </div>
  );
}
