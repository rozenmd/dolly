import { Buffer } from "node:buffer";

/** A PDF file of these objects, numbered from 1; object 1 must be the catalog. */
function file(objects: readonly string[]) {
  let body = "%PDF-1.4\n";
  const offsets: number[] = [];

  for (const [index, object] of objects.entries()) {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }

  const xref = body.length;

  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  body += offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`).join("");
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;

  return Buffer.from(body, "latin1");
}

/** One page per string in `shows`, each a content-stream string operand shown with font 3. */
function document(font: string, shows: readonly string[], extra: readonly string[] = []) {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${shows.map((_, index) => `${4 + extra.length + index * 2} 0 R`).join(" ")}] /Count ${shows.length} >>`,
    font,
    ...extra,
  ];

  for (const show of shows) {
    const stream = show ? `BT /F1 18 Tf 72 720 Td ${show} Tj ET` : "";
    const page = objects.length + 1;

    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${page + 1} 0 R >>`,
      `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    );
  }

  return file(objects);
}

/** A minimal valid PDF with one page per entry, each showing its text in Helvetica. */
export function pdf(pages: readonly string[]) {
  return document(
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    pages.map((text) => (text ? `(${text.replace(/[\\()]/g, "\\$&")})` : "")),
  );
}

/**
 * A one-page PDF showing Japanese text in a non-embedded CID font encoded with Adobe's predefined
 * `UniJIS-UCS2-H` CMap, as Japanese office software writes them: its text reads only with the CMap.
 */
export function japanesePdf(text: string) {
  const ucs2 = [...text]
    .map((char) => char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0"))
    .join("");

  return document(
    "<< /Type /Font /Subtype /Type0 /BaseFont /KozMinPr6N-Regular /Encoding /UniJIS-UCS2-H /DescendantFonts [4 0 R] >>",
    [`<${ucs2}>`],
    [
      "<< /Type /Font /Subtype /CIDFontType0 /BaseFont /KozMinPr6N-Regular /CIDSystemInfo << /Registry (Adobe) /Ordering (Japan1) /Supplement 6 >> /FontDescriptor 5 0 R >>",
      "<< /Type /FontDescriptor /FontName /KozMinPr6N-Regular /Flags 4 /FontBBox [0 -120 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 700 /StemV 80 >>",
    ],
  );
}
