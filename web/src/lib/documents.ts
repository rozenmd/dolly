import { MAX_DOCUMENT_CHARS } from "../../../src/documents";

export { MAX_DOCUMENTS, parseDocumentBlock } from "../../../src/documents";

/**
 * PDFs attached to a prompt. The browser extracts their text with pdf.js (loaded only when a PDF
 * is attached) and sends it with the prompt; the server wraps each in a `<document …>` text block
 * (`src/documents.ts`), which the transcript shows as a chip instead of the whole text.
 *
 * The file itself is never uploaded, only its text, so this only bounds the work in the tab. */
export const MAX_PDF_BYTES = 50 * 1024 * 1024;
export const PDF_TYPE = "application/pdf";

export type ExtractedDocument = { text: string; pages: number; truncated: boolean };

/** Read a PDF's text, page by page, up to `MAX_DOCUMENT_CHARS`. Throws a message for the owner. */
export async function extractPdfText(file: Blob, name: string): Promise<ExtractedDocument> {
  // Browser only: keeps pdf.js out of the Worker's server-rendering bundle.
  if (import.meta.env.SSR) throw new Error("PDFs are read in the browser.");

  const [pdfjs, worker] = await Promise.all([
    import("pdfjs-dist"),
    import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
  ]);

  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;

  const task = pdfjs.getDocument({
    data: new Uint8Array(await file.arrayBuffer()),
    // Served by web/vite.config.ts; the worker fetches them, so the URL must be absolute.
    cMapUrl: new URL("/assets/pdfjs-cmaps/", location.href).href,
  });

  try {
    const pdf = await task.promise.catch((cause: unknown) => {
      throw new Error(
        cause instanceof Error && cause.name === "PasswordException"
          ? `${name} is password-protected.`
          : `${name} could not be read as a PDF.`,
      );
    });

    const parts: string[] = [];
    let length = 0;
    let truncated = false;

    for (let number = 1; number <= pdf.numPages; number += 1) {
      const page = await pdf.getPage(number);
      const content = await page.getTextContent();

      const text = content.items
        .map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : "") : ""))
        .join("")
        .replace(/[ \t]+\n/g, "\n")
        .trim();

      page.cleanup();

      if (!text) continue;

      // Page markers let the model cite where something is.
      const part = `${parts.length ? "\n\n" : ""}[Page ${number}]\n${text}`;

      if (length + part.length > MAX_DOCUMENT_CHARS) {
        parts.push(part.slice(0, MAX_DOCUMENT_CHARS - length));
        truncated = true;
        break;
      }

      parts.push(part);
      length += part.length;
    }

    const text = parts.join("");

    if (!text.trim())
      throw new Error(`${name} has no selectable text (scanned PDFs aren't supported yet).`);

    return { text, pages: pdf.numPages, truncated };
  } finally {
    void task.destroy();
  }
}

export type DocumentSummary = { name: string; pages: number };
