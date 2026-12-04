import {
  ArrowDownTrayIcon,
  ArrowTopRightOnSquareIcon,
  ClipboardDocumentIcon,
  XMarkIcon,
} from "@heroicons/react/24/outline";
import { useEffect, useRef, useState } from "react";
import { closeImagePreview, useImagePreview, type PreviewImage } from "../lib/image-preview";
import { usePhone } from "./threads";

/** Draw any supported image as PNG, which is the only type every clipboard accepts. */
async function asPng(blob: Blob) {
  if (blob.type === "image/png") return blob;

  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");

  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context = canvas.getContext("2d");

  if (!context) throw new Error("This browser cannot draw the image.");
  context.drawImage(bitmap, 0, 0);
  bitmap.close();
  const png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));

  if (!png) throw new Error("This browser cannot convert the image.");

  return png;
}

type Box = { top: number; bottom: number; left: number; right: number };

type Viewport = { top: number; height: number; width: number };

/**
 * The image preview: a full-window layer that leaves the current composer above it, bright and
 * usable. Not a modal dialog, so the owner can type and attach while the image is open.
 */
export function ImagePreview({
  image,
  onClose,
  fallback,
  withinDialog = false,
}: {
  image: PreviewImage | null;
  onClose: () => void;
  /** Where focus goes when the opener is gone: the composer's text field. */
  fallback: () => HTMLElement | null;
  /** Inside the new-session dialog, which is already the top layer. */
  withinDialog?: boolean;
}) {
  const phone = usePhone();
  const root = useRef<HTMLDivElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const inerted = useRef<HTMLElement[]>([]);
  const [box, setBox] = useState<Box | null>(null);
  const [viewport, setViewport] = useState<Viewport>({ top: 0, height: 0, width: 0 });
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [canCopy, setCanCopy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const [tabHref, setTabHref] = useState<string | null>(null);

  const inset = phone ? 12 : 24;
  const toolbarHeight = inset * 2 + 40;

  useEffect(() => {
    setCanCopy(Boolean(navigator.clipboard?.write) && "ClipboardItem" in globalThis);
  }, []);

  // Chrome refuses a page-initiated top-level navigation to a data: URL. Draft images are data
  // URLs, so open them through a blob URL; sent images already have an authenticated route.
  useEffect(() => {
    if (!image) {
      setTabHref(null);

      return;
    }

    if (!image.src.startsWith("data:")) {
      setTabHref(image.src);

      return;
    }

    let cancelled = false;
    let objectUrl: string | null = null;

    setTabHref(null);
    fetch(image.src)
      .then((response) => {
        if (!response.ok) throw new Error("Could not read the image.");

        return response.blob();
      })
      .then((blob) => {
        const next = URL.createObjectURL(blob);

        if (cancelled) {
          URL.revokeObjectURL(next);

          return;
        }

        objectUrl = next;
        setTabHref(next);
      })
      .catch(() => {
        if (!cancelled) setTabHref(null);
      });

    return () => {
      cancelled = true;

      if (objectUrl) URL.revokeObjectURL(objectUrl);
      setTabHref(null);
    };
  }, [image?.src]);

  // A new image starts loading; switching images refocuses Close.
  useEffect(() => {
    if (!image) return;

    setStatus("loading");
    setCopied(false);
    setCopyFailed(false);
    closeButton.current?.focus();
  }, [image?.src, image?.name]);

  // Everything except the composer and this layer is inert while the preview is open. Inside a
  // new-session dialog the native modal already makes the page inert; its only other content is
  // the hidden title, which must stay readable as the dialog's accessible name.
  useEffect(() => {
    if (!image || withinDialog) return;

    const targets = [
      ...document.querySelectorAll<HTMLElement>(
        ".sidebar, .workspace-header, .workspace-tabs, .conversation-frame, .session-summary, .thread-peek",
      ),
    ];

    const previous = targets.map((target) => target.inert);

    inerted.current = targets;

    for (const target of targets) target.inert = true;

    return () => {
      targets.forEach((target, index) => {
        target.inert = previous[index] ?? false;
      });
      inerted.current = [];
    };
  }, [image, withinDialog]);

  // The composer grows with the draft and shrinks under the phone keyboard, so measure it.
  useEffect(() => {
    if (!image) return;

    const update = () => {
      const composer = image.composer;

      if (composer) {
        const rect = composer.getBoundingClientRect();

        setBox({ top: rect.top, bottom: rect.bottom, left: rect.left, right: rect.right });
      } else setBox(null);

      const visual = window.visualViewport;

      setViewport({
        top: visual?.offsetTop ?? 0,
        height: visual?.height ?? window.innerHeight,
        width: visual?.width ?? window.innerWidth,
      });
    };

    update();
    const observer = new ResizeObserver(update);

    if (image.composer) observer.observe(image.composer);
    window.addEventListener("resize", update);
    window.visualViewport?.addEventListener("resize", update);
    window.visualViewport?.addEventListener("scroll", update);

    return () => {
      observer.disconnect();
      window.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("scroll", update);
    };
  }, [image]);

  // Escape closes the preview first. Open composer menus and other dialogs keep their own Escape.
  useEffect(() => {
    if (!image) return;

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;

      const ownDialog = withinDialog ? closeButton.current?.closest("dialog") : null;

      const otherDialog = [...document.querySelectorAll("dialog[open]")].some(
        (dialog) => dialog !== ownDialog,
      );

      if (otherDialog) return;

      if (image.composer?.querySelector('[role="menu"], [role="listbox"], .schedule-menu')) return;

      event.preventDefault();
      event.stopPropagation();

      const inPreview = root.current?.contains(document.activeElement) ?? false;

      close(inPreview);
    };

    document.addEventListener("keydown", onKeyDown, true);

    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [image, withinDialog]);

  function close(returnFocus: boolean) {
    const opener = image?.opener;

    // Focus cannot enter an inert subtree, so lift it before returning focus.
    for (const target of inerted.current) target.inert = false;
    inerted.current = [];

    onClose();

    if (!returnFocus) return;

    // React removes the layer in this same event; focus once that has settled.
    requestAnimationFrame(() => {
      if (opener?.isConnected) opener.focus();
      else fallback()?.focus();
    });
  }

  async function copy() {
    if (!image) return;

    try {
      // Safari requires write() to start during the click gesture, so hand ClipboardItem a
      // promise for the bytes instead of awaiting them first.
      const png = fetch(image.src)
        .then((response) => {
          if (!response.ok) throw new Error("Could not read the image.");

          return response.blob();
        })
        .then(asPng);

      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      setCopied(true);
      setCopyFailed(false);
    } catch {
      setCopied(false);
      setCopyFailed(true);
    }
  }

  if (!image) return null;

  const composerTop = box?.top ?? viewport.top + viewport.height;
  const stageTop = viewport.top + toolbarHeight;
  const stageHeight = Math.max(0, composerTop - stageTop - inset);
  const layout = withinDialog ? "image-preview in-dialog" : "image-preview";
  const downloadHref = tabHref ?? image.src;
  const openHref = image.src.startsWith("data:") ? tabHref : downloadHref;

  return (
    <div
      ref={root}
      className={layout}
      role="dialog"
      aria-modal="false"
      aria-label={`Preview: ${image.name}`}
    >
      {box ? (
        <>
          <div
            className="image-preview-backdrop"
            style={{ top: 0, left: 0, right: 0, height: Math.max(0, box.top) }}
            onClick={() => close(true)}
          />
          <div
            className="image-preview-backdrop"
            style={{ top: box.bottom, left: 0, right: 0, bottom: 0 }}
            onClick={() => close(true)}
          />
          <div
            className="image-preview-backdrop"
            style={{
              top: box.top,
              height: Math.max(0, box.bottom - box.top),
              left: 0,
              width: Math.max(0, box.left),
            }}
            onClick={() => close(true)}
          />
          <div
            className="image-preview-backdrop"
            style={{
              top: box.top,
              height: Math.max(0, box.bottom - box.top),
              left: box.right,
              right: 0,
            }}
            onClick={() => close(true)}
          />
        </>
      ) : (
        <div className="image-preview-backdrop" style={{ inset: 0 }} onClick={() => close(true)} />
      )}
      <div
        className="image-preview-stage"
        style={{ top: stageTop, height: stageHeight, left: 0, right: 0, padding: `0 ${inset}px` }}
      >
        {status === "loading" && <span className="image-preview-spinner" aria-hidden="true" />}
        {status === "error" ? (
          <p className="image-preview-error">Couldn't load this image.</p>
        ) : (
          <img
            className="image-preview-image"
            src={image.src}
            alt={image.name}
            style={{ visibility: status === "ready" ? "visible" : "hidden" }}
            onLoad={() => setStatus("ready")}
            onError={() => setStatus("error")}
          />
        )}
      </div>
      <div className="image-preview-toolbar" style={{ top: viewport.top + inset, right: inset }}>
        {copied && <span className="image-preview-status">Copied</span>}
        {copyFailed && (
          <span role="status" className="image-preview-status">
            Couldn't copy this image.
          </span>
        )}
        {canCopy && (
          <button
            type="button"
            className="icon-button"
            aria-label="Copy image"
            title="Copy image"
            onClick={() => void copy()}
          >
            <ClipboardDocumentIcon />
          </button>
        )}
        <a
          className="icon-button"
          aria-label="Download"
          title="Download"
          href={downloadHref}
          download={image.name}
        >
          <ArrowDownTrayIcon />
        </a>
        {openHref ? (
          <a
            className="icon-button"
            aria-label="Open in new tab"
            title="Open in new tab"
            href={openHref}
            target="_blank"
            rel="noreferrer"
          >
            <ArrowTopRightOnSquareIcon />
          </a>
        ) : (
          <button
            type="button"
            className="icon-button"
            aria-label="Open in new tab"
            title="Open in new tab"
            disabled
          >
            <ArrowTopRightOnSquareIcon />
          </button>
        )}
        <button
          ref={closeButton}
          type="button"
          className="icon-button"
          aria-label="Close"
          title="Close"
          onClick={() => close(true)}
        >
          <XMarkIcon />
        </button>
      </div>
    </div>
  );
}

/**
 * The session view's preview, mounted outside the inert app shell. Its images come from a draft
 * thumbnail or an image in the conversation, and both share this one dialog.
 */
export function SessionImagePreview() {
  const image = useImagePreview();

  useEffect(() => () => closeImagePreview(), []);

  return (
    <ImagePreview
      image={image}
      onClose={closeImagePreview}
      fallback={() => document.getElementById("prompt")}
    />
  );
}
