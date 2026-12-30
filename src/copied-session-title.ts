import type { SavedSession } from "./session-contracts";

function maskCopiedText(text: string, secrets: readonly string[]): string {
  const ranges: { start: number; end: number }[] = [];
  let suffix = 0;

  for (const secret of secrets) {
    if (!secret.length) continue;

    for (let start = text.indexOf(secret); start !== -1; start = text.indexOf(secret, start + 1))
      ranges.push({ start, end: start + secret.length });

    for (
      let length = Math.min(text.length, secret.length - 1);
      length >= 4 && length > suffix;
      length--
    ) {
      if (!text.endsWith(secret.slice(0, length))) continue;
      suffix = length;
      break;
    }
  }

  if (suffix) ranges.push({ start: text.length - suffix, end: text.length });

  if (!ranges.length) return text;
  ranges.sort((a, b) => a.start - b.start);

  let result = "";
  let end = 0;

  for (const range of ranges) {
    if (range.start >= end) result += `${text.slice(end, range.start)}[redacted]`;
    end = Math.max(end, range.end);
  }

  return result + text.slice(end);
}

export function maskCopiedRow(row: SavedSession, secrets: readonly string[]): SavedSession {
  const title = maskCopiedText(row.title, secrets);
  const area = row.area === undefined ? undefined : maskCopiedText(row.area, secrets);

  return title === row.title && area === row.area
    ? row
    : { ...row, title, ...(area !== undefined && { area }) };
}
