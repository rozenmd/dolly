export {
  MAX_ATTACHMENT_BYTES,
  MAX_DOCUMENT_PAGES,
  MAX_DOCUMENTS,
  PDF_TYPE,
  parseDocumentBlock,
} from "../../../src/document-block";

/**
 * PDFs attached to a prompt go to the model as the files themselves (`src/documents.ts`). The
 * browser opens each one with pdf.js first (loaded only when a PDF is attached), only to count its
 * pages and turn away a file no provider could read: a password-protected or broken PDF sent with
 * a prompt would fail that request and every later one that carries it.
 */
export async function countPdfPages(file: Blob, name: string) {
  // Browser only: keeps pdf.js out of the Worker's server-rendering bundle.
  if (import.meta.env.SSR) throw new Error("PDFs are read in the browser.");

  const [pdfjs, worker] = await Promise.all([
    import("pdfjs-dist"),
    import("pdfjs-dist/build/pdf.worker.min.mjs?url"),
  ]);

  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;

  const task = pdfjs.getDocument({ data: new Uint8Array(await file.arrayBuffer()) });

  try {
    const pdf = await task.promise.catch((cause: unknown) => {
      throw new Error(
        cause instanceof Error && cause.name === "PasswordException"
          ? `${name} is password-protected.`
          : `${name} could not be read as a PDF.`,
      );
    });

    return pdf.numPages;
  } finally {
    void task.destroy();
  }
}

export type DocumentSummary = { name: string; pages: number };
