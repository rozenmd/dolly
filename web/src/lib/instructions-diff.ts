import { utf8Bytes } from "./instructions";

export type DiffLine = { line: number; text: string; sign: "+" | "−" | " " };

export type DiffRow = { before?: DiffLine; after?: DiffLine } | { unchanged: number };

const maxBytes = 32768;
const maxLines = 1200;
const context = 2;

export async function instructionDiff(before: string, after: string): Promise<DiffRow[] | null> {
  if (
    utf8Bytes(before) + utf8Bytes(after) > maxBytes ||
    before.split("\n").length + after.split("\n").length > maxLines
  )
    return null;

  const { diffLines } = await import("diff");
  const spans = diffLines(before, after, { maxEditLength: 400, timeout: 30 });

  if (!spans) return null;

  const rows: DiffRow[] = [];
  let oldLine = 1;
  let newLine = 1;
  let removed: DiffLine[] = [];
  let added: DiffLine[] = [];

  function flush() {
    for (let i = 0; i < Math.max(removed.length, added.length); i++) {
      rows.push({ before: removed[i], after: added[i] });
    }

    removed = [];
    added = [];
  }

  for (const span of spans) {
    const lines = span.value.replace(/\n$/, "").split("\n");

    if (span.removed || span.added) {
      for (const text of lines) {
        if (span.removed) removed.push({ line: oldLine++, text, sign: "−" });
        else added.push({ line: newLine++, text, sign: "+" });
      }
    } else {
      flush();

      for (let i = 0; i < lines.length; i++) {
        if (lines.length > 2 * context + 1 && i >= context && i < lines.length - context) {
          if (i === context) rows.push({ unchanged: lines.length - 2 * context });
          oldLine++;
          newLine++;
        } else {
          rows.push({
            before: { line: oldLine++, text: lines[i], sign: " " },
            after: { line: newLine++, text: lines[i], sign: " " },
          });
        }
      }
    }
  }

  flush();

  return rows;
}
