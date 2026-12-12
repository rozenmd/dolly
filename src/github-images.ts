import * as Schema from "effect/Schema";
import { MAX_IMAGE_BYTES, ScreenshotReference } from "./images";
import { decodeEntities } from "./web-fetch";

export const MAX_PULL_IMAGES = 4;

export const MAX_IMAGE_URL_CHARS = 2_048;

const MAX_ALT_CHARS = 512;
const MAX_TAG_CHARS = 2_048;

export const IMAGE_TYPES = ["png", "jpeg", "gif", "webp"] as const;

export type ImageFormat = (typeof IMAGE_TYPES)[number];

export const IMAGE_MIME_TYPES = {
  png: "image/png",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
} as const satisfies Record<ImageFormat, string>;

export type ImageMime = (typeof IMAGE_MIME_TYPES)[ImageFormat];

export const ImageMimeType = Schema.Literals([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export const PullImageEntry = Schema.Struct({
                                                                  
  index: Schema.Number,
                                                                                             
  where: Schema.String,
                                                                                     
  url: Schema.String,
                                                               
  alt: Schema.optional(Schema.String),
                                                    
  caption: Schema.optional(Schema.String),
  author: Schema.NullOr(Schema.String),
                                                                                                 
  trusted: Schema.optional(Schema.Boolean),
  mime_type: Schema.optional(ImageMimeType),
                                                                                               
  image: Schema.optional(ScreenshotReference),
                                               
  skipped: Schema.optional(Schema.String),
});

export type PullImageEntry = typeof PullImageEntry.Type;

export type ImagePlacement =
  | { kind: "description" }
  | { kind: "comment"; id: number }
  | { kind: "review"; id: number }
  | { kind: "thread"; id: number; path: string; line: number | null };

export type ImageSource = {
                                                                                
  where: string;
  placement: ImagePlacement;
  author: string | null;
  trusted?: boolean;
  body: string;
};

export type PullImage = {
  url: string;
  alt?: string;
  caption?: string;
  where: string;
  author: string | null;
  trusted?: boolean;
  placement: ImagePlacement;
                                                                                               
  ordinal: number;
                                                                                                  
  count: number;
};

export function renderedMediaType(kind: ImagePlacement["kind"]): string {
  return kind === "review" || kind === "thread"
    ? "application/vnd.github-commitcomment.full+json"
    : "application/vnd.github.full+json";
}

const MAX_COMMENT_CHARS = 8_192;

function hiddenRanges(body: string): Array<[number, number]> {
  const fences = fenceRanges(body);

  return merge([...fences, ...commentRanges(body), ...inlineSpans(body, fences)]);
}

function fenceRanges(body: string): Array<[number, number]> {
  const fences: Array<[number, number]> = [];
  let line = 0;

  while (line < body.length) {
    const newline = body.indexOf("\n", line);
    const stop = newline === -1 ? body.length : newline;
    const open = fenceAt(body, line, stop);

    if (!open) {
      line = stop + 1;
      continue;
    }

    let end = body.length;
    let at = stop + 1;

    while (at < body.length) {
      const nextNewline = body.indexOf("\n", at);
      const nextStop = nextNewline === -1 ? body.length : nextNewline;
      const close = fenceAt(body, at, nextStop);

      if (close && close.char === open.char && close.length >= open.length) {
        end = Math.min(nextStop + 1, body.length);
        break;
      }

      at = nextStop + 1;
    }

    fences.push([line, end]);
    line = end;
  }

  return merge(fences);
}

function commentRanges(body: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];

  for (let at = body.indexOf("<!--"); at !== -1; at = body.indexOf("<!--", at + 4)) {
    const close = indexOfWithin(body, "-->", at + 4, MAX_COMMENT_CHARS);

    ranges.push([at, close === -1 ? Math.min(body.length, at + 4 + MAX_COMMENT_CHARS) : close + 3]);
  }

  return ranges;
}

function fenceAt(body: string, start: number, stop: number) {
  let at = start;
  let indent = 0;

  while (at < stop && body[at] === " " && indent < 4) {
    at += 1;
    indent += 1;
  }

  const char = body[at];

  if (char !== "`" && char !== "~") return undefined;

  let length = 0;

  while (body[at + length] === char) length += 1;

  return length >= 3 ? { char, length } : undefined;
}

function inlineSpans(body: string, fences: Array<[number, number]>): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const window = 2_048;
  let at = 0;

  while (at < body.length) {
    const tick = body.indexOf("`", at);

    if (tick === -1) break;

    if (covered(fences, tick) || covered(spans, tick)) {
      at = tick + 1;
      continue;
    }

    let run = 0;

    while (body[tick + run] === "`") run += 1;

    let scan = tick + run;
    let close = -1;

    while (scan < body.length && scan - tick <= window) {
      const next = body.indexOf("`", scan);

      if (next === -1 || next - tick > window) break;

      if (covered(fences, next)) {
        scan = next + 1;
        continue;
      }

      let length = 0;

      while (body[next + length] === "`") length += 1;

      if (length === run) {
        close = next + length;
        break;
      }

      scan = next + length;
    }

    if (close === -1) {
      at = tick + run;
      continue;
    }

    spans.push([tick, close]);
    at = close;
  }

  return spans;
}

function merge(ranges: Array<[number, number]>): Array<[number, number]> {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];

  for (const [start, end] of sorted) {
    const last = merged.at(-1);

    if (last && start <= last[1]) last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }

  return merged;
}

function covered(ranges: Array<[number, number]>, at: number): boolean {
  let low = 0;
  let high = ranges.length - 1;

  while (low <= high) {
    const middle = (low + high) >> 1;
    const [start, end] = ranges[middle]!;

    if (at < start) high = middle - 1;
    else if (at >= end) low = middle + 1;
    else return true;
  }

  return false;
}

function prose(text: string) {
  return text
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[|>*_`~]+/g, " ")
    .replace(/^[-+\s]+/, "")
    .replace(/[ \t\u00a0]+/g, " ")
    .trim();
}

const MAX_CAPTION_CHARS = 120;

const MAX_CAPTION_LINE_CHARS = 240;

const MAX_CAPTION_LINES = 4;

function caption(text: string) {
  const cut = prose(text.slice(0, MAX_CAPTION_LINE_CHARS))
    .replace(/\s+/g, " ")
    .slice(0, MAX_CAPTION_CHARS)
    .trim();

  return cut && /[\p{L}\p{N}]/u.test(cut) ? cut : undefined;
}

function indexOfWithin(body: string, needle: string, from: number, limit: number) {
  const found = body.slice(from, from + limit + needle.length).indexOf(needle);

  return found === -1 ? -1 : from + found;
}

function lineStart(body: string, at: number) {
  const floor = Math.max(0, at - MAX_CAPTION_LINE_CHARS);
  const found = body.slice(floor, at).lastIndexOf("\n");

  return found === -1 ? floor : floor + found + 1;
}

function captionAt(body: string, start: number, end: number) {
  const begin = lineStart(body, start);
  const newline = indexOfWithin(body, "\n", end, MAX_CAPTION_LINE_CHARS);
  const lineEnd = newline === -1 ? Math.min(body.length, end + MAX_CAPTION_LINE_CHARS) : newline;
  const own = caption(body.slice(begin, lineEnd));

  if (own) return own;

  let at = begin;

  for (let lines = 0; lines < MAX_CAPTION_LINES && at > 0; lines++) {
    const stop = at - 1;
    const from = lineStart(body, stop);
    const found = caption(body.slice(from, stop));

    if (found) return found;
    at = from;
  }

  at = lineEnd + 1;

  for (let lines = 0; lines < MAX_CAPTION_LINES && at < body.length; lines++) {
    const stop = indexOfWithin(body, "\n", at, MAX_CAPTION_LINE_CHARS);
    const end2 = stop === -1 ? Math.min(body.length, at + MAX_CAPTION_LINE_CHARS) : stop;
    const found = caption(body.slice(at, end2));

    if (found) return found;
    at = end2 + 1;
  }

  return undefined;
}

function markdownAt(body: string, at: number) {
  const altEnd = indexOfWithin(body, "]", at + 2, MAX_ALT_CHARS);

  if (altEnd === -1) return undefined;

  if (body[altEnd + 1] !== "(") return undefined;

  const urlEnd = indexOfWithin(body, ")", altEnd + 2, MAX_IMAGE_URL_CHARS);

  if (urlEnd === -1) return undefined;

  const inner = body.slice(altEnd + 2, urlEnd).trim();

  const url =
    inner
      .replace(/^</, "")
      .replace(/>.*$/, "")
      .split(/\s+["']/)[0]
      ?.trim() ?? "";

  if (!url) return undefined;

  return {
    at,
    end: urlEnd + 1,
    url,
    alt: caption(body.slice(at + 2, altEnd)),
  };
}

function attribute(tag: string, name: string) {
  const lower = tag.toLowerCase();

  for (let at = lower.indexOf(name); at !== -1; at = lower.indexOf(name, at + name.length)) {
    const before = tag[at - 1];

    if (before !== undefined && !/\s/.test(before)) continue;

    let index = at + name.length;

    while (index < tag.length && /\s/.test(tag[index]!)) index += 1;

    if (tag[index] !== "=") continue;
    index += 1;

    while (index < tag.length && /\s/.test(tag[index]!)) index += 1;
    const quote = tag[index];

    if (quote === '"' || quote === "'") {
      const close = tag.indexOf(quote, index + 1);
      const value = tag.slice(index + 1, close === -1 ? tag.length : close);

      return decodeEntities(value).trim() || undefined;
    }

    let stop = index;

    while (stop < tag.length && !/[\s>]/.test(tag[stop]!)) stop += 1;

    return decodeEntities(tag.slice(index, stop)).trim() || undefined;
  }

  return undefined;
}

function imgAt(body: string, at: number) {
  const end = indexOfWithin(body, ">", at, MAX_TAG_CHARS);

  if (end === -1) return undefined;
  const tag = body.slice(at, end + 1);
  const url = attribute(tag, "src");

  if (!url) return undefined;

  return { at, end: end + 1, url, alt: attribute(tag, "alt") };
}

export function extractImages(
  body: string,
): Array<{ url: string; alt?: string; caption?: string }> {
  const hidden = hiddenRanges(body);
  const found: Array<{ at: number; end: number; url: string; alt?: string }> = [];

  for (let at = body.indexOf("!["); at !== -1; at = body.indexOf("![", at + 2)) {
    if (covered(hidden, at)) continue;
    const image = markdownAt(body, at);

    if (image) found.push(image);
  }

  for (let at = body.indexOf("<"); at !== -1; at = body.indexOf("<", at + 1)) {
    if (body.slice(at, at + 4).toLowerCase() !== "<img") continue;

    if (covered(hidden, at)) continue;
    const image = imgAt(body, at);

    if (image) found.push(image);
  }

  return found
    .sort((a, b) => a.at - b.at)
    .map((image) => {
      const line = captionAt(body, image.at, image.end) ?? image.alt;

      return {
        url: image.url,
        ...(image.alt && { alt: image.alt }),
        ...(line && { caption: line }),
      };
    });
}

export function findImages(sources: readonly ImageSource[]): PullImage[] {
  const seen = new Set<string>();
  const images: PullImage[] = [];

  for (const source of sources) {
    const extracted = extractImages(source.body);

    extracted.forEach((image, ordinal) => {
      if (seen.has(image.url)) return;

      seen.add(image.url);
      images.push({
        url: image.url,
        ...(image.alt && { alt: image.alt }),
        ...(image.caption && { caption: image.caption }),
        where: source.where,
        author: source.author,
        ...(source.trusted !== undefined && { trusted: source.trusted }),
        placement: source.placement,
        ordinal,
        count: extracted.length,
      });
    });
  }

  return images;
}

export function htmlImageSources(html: string): string[] {
  const sources: string[] = [];

  for (let at = html.indexOf("<"); at !== -1; at = html.indexOf("<", at + 1)) {
    if (html.slice(at, at + 4).toLowerCase() !== "<img") continue;
    const image = imgAt(html, at);

    if (image) sources.push(image.url);
  }

  return sources;
}

export type ImageOrigin =
                                                                                     
  | { kind: "dolly"; key: string }
                                                                                          
  | { kind: "github" }
                                                                       
  | { kind: "web" }
                                                  
  | { kind: "refused"; reason: string };

const DOLLY_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

function parse(raw: string) {
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

export function imageOrigin(raw: string, screenshotsUrl: string): ImageOrigin {
  const url = parse(raw);

  if (!url) return { kind: "refused", reason: "not an absolute URL" };

  const base = screenshotsUrl ? screenshotsUrl.replace(/\/+$/, "") : undefined;

  if (base && raw.slice(0, base.length + 1).toLowerCase() === `${base}/`.toLowerCase()) {
    const key = raw.slice(base.length + 1);

    return DOLLY_KEY.test(key) && !key.includes("..")
      ? { kind: "dolly", key }
      : { kind: "refused", reason: "not a Dolly screenshot key" };
  }

  const bucket = base ? parse(base) : undefined;

  if (bucket && url.origin === bucket.origin)
    return { kind: "refused", reason: "not a Dolly screenshot key" };

  if (url.protocol !== "https:")
    return { kind: "refused", reason: `not an https URL (${url.protocol})` };

  const host = url.hostname.toLowerCase();

  if (
    (host === "github.com" || host === "www.github.com") &&
    url.pathname.startsWith("/user-attachments/")
  )
    return { kind: "github" };

  if (host === "githubusercontent.com" || host.endsWith(".githubusercontent.com"))
    return { kind: "github" };

  return { kind: "web" };
}

const ascii = (bytes: Uint8Array, at: number, length: number) =>
  String.fromCharCode(...bytes.subarray(at, at + length));

export function imageFormat(bytes: Uint8Array): ImageFormat | undefined {
  if (bytes.length >= 8 && ascii(bytes, 0, 8) === "\x89PNG\r\n\x1a\n") return "png";

  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return "jpeg";

  if (bytes.length >= 6 && /^GIF8[79]a$/.test(ascii(bytes, 0, 6))) return "gif";

  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP")
    return "webp";

  return undefined;
}

export function contentTypeFormat(contentType: string | null | undefined): ImageFormat | undefined {
  const type = (contentType ?? "").split(";")[0]?.trim().toLowerCase();

  return IMAGE_TYPES.find((format) => IMAGE_MIME_TYPES[format] === type);
}

export const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

export type StoredBytes =
  | { ok: true; mimeType: ImageMime; data: string }
  | { ok: false; reason: string };

export function acceptImage(
  bytes: Uint8Array,
  contentType: string | null | undefined,
  base64: (bytes: Uint8Array) => string,
): StoredBytes {
  if (bytes.length === 0) return { ok: false, reason: "the image is empty" };

  if (bytes.length > MAX_IMAGE_BYTES)
    return { ok: false, reason: `too large (${mib(bytes.length)})` };

  const declared = contentTypeFormat(contentType);
  const actual = imageFormat(bytes);

  if (!actual)
    return {
      ok: false,
      reason: `not a PNG, JPEG, GIF or WebP image (content-type ${contentType ?? "missing"})`,
    };

  if (!declared)
    return {
      ok: false,
      reason: `not an accepted image type (content-type ${contentType ?? "missing"})`,
    };

  if (declared !== actual)
    return { ok: false, reason: `content-type ${contentType} does not match its ${actual} bytes` };

  return { ok: true, mimeType: IMAGE_MIME_TYPES[actual], data: base64(bytes) };
}
