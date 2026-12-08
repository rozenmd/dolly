import * as Schema from "effect/Schema";
import { MAX_IMAGE_BYTES, ScreenshotReference } from "./images";
import { decodeEntities } from "./web-fetch";

/**
 * The pictures a pull request's description and conversation show, for list_pull_request_images.
 * A body's markdown and HTML are untrusted text written by anyone who can comment, so this module
 * only finds and classifies URLs: github.ts decides what may be fetched (an address the web_fetch
 * path accepts, a Dolly screenshot key in R2) and never sends the installation token off
 * api.github.com.
 *
 * Extraction costs a constant multiple of the body's length: a regular expression over an
 * untrusted body backtracks quadratically on input like `![[[[[…]` (65 KB of it took seconds), and
 * every description read runs this, so the scan is a couple of passes over the text and every
 * per-candidate search happens inside a slice bounded by that candidate's own cap (a few kilobytes
 * at most), never by the body's length. Ranges GitHub hides (fenced blocks, code spans, HTML
 * comments) are skipped too, because nothing inside them becomes a visible picture.
 */

/** Images one call fetches. A page is small so the model is not asked to look at a whole album. */
export const MAX_PULL_IMAGES = 4;

/** The longest URL a body may show and still be read: far past any attachment's link. */
export const MAX_IMAGE_URL_CHARS = 2_048;

/** The longest alt text and HTML tag read from a body. */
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

/** The MIME type of an accepted image, as the tool and storeImages return it. */
export type ImageMime = (typeof IMAGE_MIME_TYPES)[ImageFormat];

/** The formats a model accepts, as the tool returns them. */
export const ImageMimeType = Schema.Literals([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);

export const PullImageEntry = Schema.Struct({
  /** 1-based position in the whole ordered list, across pages. */
  index: Schema.Number,
  /** Where it appeared: the description, a comment or review id, or a thread's path:line. */
  where: Schema.String,
  /** The URL as written, capped for display; the fetch always uses the whole one. */
  url: Schema.String,
  /** The markdown alt text or the HTML img's alt attribute. */
  alt: Schema.optional(Schema.String),
  /** The prose line next to it, when it has one. */
  caption: Schema.optional(Schema.String),
  author: Schema.NullOr(Schema.String),
  /** False marks an author who is not this App, an installed GitHub App or an allowed sender. */
  trusted: Schema.optional(Schema.Boolean),
  mime_type: Schema.optional(ImageMimeType),
  /** The stored copy, a private r2:// reference the request hydrates into the image itself. */
  image: Schema.optional(ScreenshotReference),
  /** Why it is not attached, when it isn't. */
  skipped: Schema.optional(Schema.String),
});

export type PullImageEntry = typeof PullImageEntry.Type;

/** The object whose rendered body (body_html) GitHub returns for a GitHub-hosted image. */
export type ImagePlacement =
  | { kind: "description" }
  | { kind: "comment"; id: number }
  | { kind: "review"; id: number }
  | { kind: "thread"; id: number; path: string; line: number | null };

/** One body that a pull request's conversation holds, with who wrote it. */
export type ImageSource = {
  /** Human-readable location, such as "comment 123" or "thread src/a.ts:12". */
  where: string;
  placement: ImagePlacement;
  author: string | null;
  trusted?: boolean;
  body: string;
};

/** One image found in a body, with the read that renders that body. */
export type PullImage = {
  url: string;
  alt?: string;
  caption?: string;
  where: string;
  author: string | null;
  trusted?: boolean;
  placement: ImagePlacement;
  /** Its position among the images of its own body: the rendered body's matching <img src>. */
  ordinal: number;
  /** How many images its own body shows: a rendered body only matches when it renders as many. */
  count: number;
};

/** The media type that makes an endpoint send `body_html`; review comments and reviews differ. */
export function renderedMediaType(kind: ImagePlacement["kind"]): string {
  return kind === "review" || kind === "thread"
    ? "application/vnd.github-commitcomment.full+json"
    : "application/vnd.github.full+json";
}

/** How far a `<!--` may reach for its `-->`: a body of them still costs one bounded look each. */
const MAX_COMMENT_CHARS = 8_192;

/** The ranges of a body GitHub hides, where an image never becomes an <img>. */
function hiddenRanges(body: string): Array<[number, number]> {
  const fences = fenceRanges(body);

  return merge([...fences, ...commentRanges(body), ...inlineSpans(body, fences)]);
}

/** Fenced blocks (``` or ~~~): their contents are shown as text, never as pictures. */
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

    // The block runs to a closing fence of the same kind, or to the end of the body.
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

/** HTML comments: a hidden image must not count towards what GitHub's rendering shows. */
function commentRanges(body: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];

  for (let at = body.indexOf("<!--"); at !== -1; at = body.indexOf("<!--", at + 4)) {
    const close = indexOfWithin(body, "-->", at + 4, MAX_COMMENT_CHARS);

    ranges.push([at, close === -1 ? Math.min(body.length, at + 4 + MAX_COMMENT_CHARS) : close + 3]);
  }

  return ranges;
}

/** A fence marker at the start of the line at `start`, if that line opens or closes one. */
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

/**
 * Inline code spans outside fenced blocks: a run of backticks to the next run of the same length,
 * searched only within one bounded window so a body of loose backticks stays linear.
 */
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

/** Sort and merge overlapping or touching ranges. */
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

/** Whether `at` falls in one of the sorted, merged ranges. */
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

/** Prose from a bounded slice of markdown or HTML: images, tags, links and decoration removed. */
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

/** A line, as much of it as a caption needs: the regexes above never see a whole body. */
const MAX_CAPTION_LINE_CHARS = 240;

/** How many neighbouring lines a caption may look through before giving up. */
const MAX_CAPTION_LINES = 4;

function caption(text: string) {
  const cut = prose(text.slice(0, MAX_CAPTION_LINE_CHARS))
    .replace(/\s+/g, " ")
    .slice(0, MAX_CAPTION_CHARS)
    .trim();

  return cut && /[\p{L}\p{N}]/u.test(cut) ? cut : undefined;
}

/**
 * `needle` within `limit` characters of `from`. The search runs inside a slice of the body, so one
 * candidate never scans to the end of a body: a body with thousands of unclosed candidates would
 * otherwise cost a pass each.
 */
function indexOfWithin(body: string, needle: string, from: number, limit: number) {
  const found = body.slice(from, from + limit + needle.length).indexOf(needle);

  return found === -1 ? -1 : from + found;
}

/** The start of the line holding `at`, searched inside one caption line's slice. */
function lineStart(body: string, at: number) {
  const floor = Math.max(0, at - MAX_CAPTION_LINE_CHARS);
  const found = body.slice(floor, at).lastIndexOf("\n");

  return found === -1 ? floor : floor + found + 1;
}

/** The line an image is on, else the nearest prose line above it, else below it. */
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

/** A markdown image starting at `at` (`![`), parsed only as far as its own caps allow. */
function markdownAt(body: string, at: number) {
  const altEnd = indexOfWithin(body, "]", at + 2, MAX_ALT_CHARS);

  if (altEnd === -1) return undefined;

  if (body[altEnd + 1] !== "(") return undefined;

  const urlEnd = indexOfWithin(body, ")", altEnd + 2, MAX_IMAGE_URL_CHARS);

  if (urlEnd === -1) return undefined;

  // `![alt](<url> "title")`: the URL, without angle brackets or a title.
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

/** An attribute's value in one HTML tag, parsed linearly within the tag's own bounded text. */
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

/** An `<img>` tag starting at `at`, parsed only within its own cap. */
function imgAt(body: string, at: number) {
  const end = indexOfWithin(body, ">", at, MAX_TAG_CHARS);

  if (end === -1) return undefined;
  const tag = body.slice(at, end + 1);
  const url = attribute(tag, "src");

  if (!url) return undefined;

  return { at, end: end + 1, url, alt: attribute(tag, "alt") };
}

/** The markdown and HTML images of one body, in document order, skipping code. */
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

/**
 * Every image of a pull request, in the order it appears: the description first, then the
 * conversation as readComments returns it. De-duplicated by URL, so one screenshot quoted in a
 * comment is not fetched twice.
 */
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

/** `<img src>` values of a rendered body, in order; the rendered form of its markdown images. */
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
  /** A Dolly screenshot in the public PR bucket, read from PR_SCREENSHOTS by key. */
  | { kind: "dolly"; key: string }
  /** GitHub-hosted: try the rendered body's URL, then the original, without any token. */
  | { kind: "github" }
  /** Any other public https URL, through the web_fetch safety path. */
  | { kind: "web" }
  /** Not something that may be fetched at all. */
  | { kind: "refused"; reason: string };

/** One path segment with no escapes: a screenshot key is `<uuid>.<ext>`, never a path. */
const DOLLY_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

function parse(raw: string) {
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

/**
 * Which read an image URL asks for. Dolly's own URLs are matched literally against the configured
 * public screenshot bucket, so a dot-segment or an escape cannot walk out of the key space and an
 * expired screenshot is never re-fetched over the network; anything else must be https, and
 * everything except GitHub-hosted URLs goes through the web_fetch checks.
 */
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

  // The same bucket reached by normalisation (a dot segment, a different case): never fetch it.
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

/** The image format of a byte prefix, from its magic bytes; undefined for anything else. */
export function imageFormat(bytes: Uint8Array): ImageFormat | undefined {
  if (bytes.length >= 8 && ascii(bytes, 0, 8) === "\x89PNG\r\n\x1a\n") return "png";

  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff)
    return "jpeg";

  if (bytes.length >= 6 && /^GIF8[79]a$/.test(ascii(bytes, 0, 6))) return "gif";

  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP")
    return "webp";

  return undefined;
}

/** The format a Content-Type names, when it is one GitHub or a server may send for these. */
export function contentTypeFormat(contentType: string | null | undefined): ImageFormat | undefined {
  const type = (contentType ?? "").split(";")[0]?.trim().toLowerCase();

  return IMAGE_TYPES.find((format) => IMAGE_MIME_TYPES[format] === type);
}

export const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(1)} MiB`;

export type StoredBytes =
  | { ok: true; mimeType: ImageMime; data: string }
  | { ok: false; reason: string };

/**
 * Accept an image only when its Content-Type and its magic bytes agree on a format a model takes,
 * and only within the size one request can carry. Nothing here downscales: a larger image is
 * skipped and the reason says how big it was.
 */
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
