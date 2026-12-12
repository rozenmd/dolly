export {
  MAX_ATTACHMENT_BYTES,
  MAX_DOCUMENT_PAGES,
  MAX_DOCUMENTS,
  PDF_TYPE,
  parseDocumentBlock,
} from "../../../src/document-block";

export async function countPdfPages(file: Blob, name: string) {
                                                                            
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
