import { ArrowUpTrayIcon } from "@heroicons/react/24/outline";
import { useEffect, useRef, useState } from "react";
import { useWindowFileDrop } from "../lib/drop-zone";

const FADE_MS = 120;

export function WindowDropZone() {
  const [visible, setVisible] = useState(false);
  const [mounted, setMounted] = useState(false);
  const [popover, setPopover] = useState(true);
  const overlay = useRef<HTMLDivElement>(null);

  useWindowFileDrop(setVisible);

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
