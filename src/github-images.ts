import * as Schema from "effect/Schema";
import { MAX_IMAGE_BYTES, ScreenshotReference } from "./images";
import { decodeEntities } from "./web-fetch";

/**
 * The pictures a pull request's description and conversation show, for list_pull_request_images.
 * A body's markdown and HTML are untrusted text written by anyone who can comment, so this module
 * only finds and classifies URLs: github.ts decides what may be fetched (an address the web_fetch
 * path accepts, a Dolly screenshot key in R2) and never sends the installation token off
 * api.github.com.
 */

/** Images one call fetches. A page is small so the model is not asked to look at a whole album. */
export const MAX_PULL_IMAGES = 4;

export const IMAGE_TYPES = ["png", "jpeg", "gif", "webp"] as const;

export type ImageFormat = (typeof IMAGE_TYPES)[number];

export const IMAGE_MIME_TYPES = {
  png: "image/png",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
} as const satisfies Record<ImageFormat, string>;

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
};

/** The media type that makes an endpoint send `body_html`; review comments and reviews differ. */
export function renderedMediaType(kind: ImagePlacement["kind"]): string {
  return kind === "review" || kind === "thread"
    ? "application/vnd.github-commitcomment.full+json"
    : "application/vnd.github.full+json";
}

const MARKDOWN_IMAGE = /!\[([^\]]*)\]\(\s*<?([^\s<>()]+)>?(?:\s+["'][^"']*["'])?\s*\)/g;
const HTML_IMAGE = /<img\b[^>]*>/gi;

const ATTRIBUTE = (tag: string, name: string) =>
  new RegExp(String.raw`\b${name}\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))`, "i").exec(tag);

function attribute(tag: string, name: string) {
  const match = ATTRIBUTE(tag, name);
  const value = match?.[1] ?? match?.[2] ?? match?.[3];

  return value === undefined ? undefined : decodeEntities(value).trim();
}

/** Prose from a markdown or HTML line: images, tags, links and decoration removed. */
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
const TABLE_RULE = /^[\s|:-]*$/;

function caption(text: string) {
  const cut = prose(text).replace(/\s+/g, " ").slice(0, MAX_CAPTION_CHARS).trim();

  return cut && /[\p{L}\p{N}]/u.test(cut) ? cut : undefined;
}

/** The line the image is on, else the nearest line with prose above it, else below it. */
function captionAt(body: string, start: number, end: number) {
  const own = caption(body.slice(start, end));

  if (own) return own;

  const before = body.slice(0, start).split("\n").reverse();
  const after = body.slice(end).split("\n");

  for (const line of [...before, ...after]) {
    if (TABLE_RULE.test(line)) continue;

    const found = caption(line);

    if (found) return found;
  }

  return undefined;
}

/** The markdown and HTML images of one body, in document order. */
export function extractImages(
  body: string,
): Array<{ url: string; alt?: string; caption?: string }> {
  const found: Array<{ at: number; end: number; url: string; alt?: string }> = [];

  for (const match of body.matchAll(MARKDOWN_IMAGE)) {
    const url = match[2]?.trim();

    if (!url) continue;
    const at = match.index ?? 0;

    found.push({ at, end: at + match[0].length, url, alt: caption(match[1] ?? "") });
  }

  for (const match of body.matchAll(HTML_IMAGE)) {
    const url = attribute(match[0], "src");

    if (!url) continue;
    const at = match.index ?? 0;

    found.push({ at, end: at + match[0].length, url, alt: attribute(match[0], "alt") });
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
    extractImages(source.body).forEach((image, ordinal) => {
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
      });
    });
  }

  return images;
}

/** `<img src>` values of a rendered body, in order; the rendered form of its markdown images. */
export function htmlImageSources(html: string): string[] {
  const sources: string[] = [];

  for (const match of html.matchAll(HTML_IMAGE)) {
    const src = attribute(match[0], "src");

    if (src) sources.push(src);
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

const DOLLY_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;

function parse(raw: string) {
  try {
    return new URL(raw);
  } catch {
    return undefined;
  }
}

/**
 * Which read an image URL asks for. Dolly's own URLs are matched against the configured public
 * screenshot bucket first, so an expired screenshot is never re-fetched over the network; anything
 * else must be https, and everything except GitHub-hosted URLs goes through the web_fetch checks.
 */
export function imageOrigin(raw: string, screenshotsUrl: string): ImageOrigin {
  const url = parse(raw);

  if (!url) return { kind: "refused", reason: "not an absolute URL" };

  const bucket = screenshotsUrl ? parse(screenshotsUrl) : undefined;

  if (bucket && url.origin === bucket.origin) {
    const prefix = bucket.pathname.replace(/\/+$/, "");

    if (url.pathname.startsWith(`${prefix}/`)) {
      const key = url.pathname.slice(prefix.length + 1);

      return DOLLY_KEY.test(key) && !key.includes("..")
        ? { kind: "dolly", key }
        : { kind: "refused", reason: "not a Dolly screenshot key" };
    }
  }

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

/** The MIME type of an accepted image, as the tool and storeImages return it. */
export type ImageMime = (typeof IMAGE_MIME_TYPES)[ImageFormat];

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
