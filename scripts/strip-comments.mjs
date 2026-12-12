import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { parseSync } from "vite-plus";

const requireVite = createRequire(import.meta.resolve("vite"));
const tokenizeCss = requireVite("postcss/lib/tokenize");
const CssInput = requireVite("postcss/lib/input");
const { transform: compileCss } = requireVite("lightningcss");
const extensions = /\.(?:[cm]?js|tsx?|css)$/;

const excluded =
  /(?:^|\/)(?:\.[^/]+|node_modules|dist|build|coverage|generated|vendor|vendored|third_party|fixtures?|__fixtures__|__snapshots__)(?:\/|$)|\.(?:gen|generated|min)\.[^/]+$|^tools\/oxlint\/anti-slop\/|^test\/container\/(?:dev-engines-lockfile|package-manager-fixture)\.ts$/i;

const license =
  /(?:\bcopyright\b|\bSPDX-License-Identifier:|@licen[cs]e\b|@preserve\b|\bMIT licen[cs]e\b|third_party\/[^\s)]+\/LICENSE\b)/i;

const directive =
  /^(?:[\s*]*)(?:@ts-(?:expect-error|ignore|nocheck|check)\b|(?:eslint|oxlint|biome|prettier|oxfmt|vp(?:-lint|-fmt)?)[ -](?:disable|enable|ignore)(?:\b|_)|(?:eslint(?:-env)?|oxlint|global|globals|exported)\s+\S|@(?:vitest|jest)-environment\b|[@#]__(?:PURE|NO_SIDE_EFFECTS|INLINE|NOINLINE)__\b|(?:webpack|rollup|rolldown)[A-Z]\w*\b|@?vite-ignore\b|(?:istanbul|v8|c8)\s+ignore\b|[@#]\s*source(?:Mapping)?URL\s*=|@jsx(?:ImportSource|Runtime|Frag)?\b|SAFETY\s*:\s*\S)/m;

const literalTypes = new Set(["Literal", "TemplateElement", "JSXText", "Hashbang"]);

function collectJsLiterals(node, literals) {
  if (!(node instanceof Object)) return;

  if (literalTypes.has(node.type)) {
    literals.push(node);

    return;
  }

  for (const child of Object.values(node)) collectJsLiterals(child, literals);
}

function javascriptRanges(file, source) {
  const { program, comments, errors } = parseSync(file, source);

  if (errors.length) throw new Error(`${file}: ${errors.map(({ message }) => message).join("; ")}`);

  const literals = [];
  collectJsLiterals(program, literals);

  return { comments, literals };
}

function cssRanges(source) {
  const input = new CssInput(source);
  const offset = input.hasBOM ? 1 : 0;
  const lexer = tokenizeCss(input);
  const comments = [];
  const literals = [];

  while (!lexer.endOfFile()) {
    const [type, text, start, end] = lexer.nextToken();

    if (type === "comment") {
      comments.push({
        type: "Block",
        value: text.slice(2, -2),
        start: start + offset,
        end: end + 1 + offset,
      });
    } else if (type === "string" || type === "brackets") {
      literals.push({ start: start + offset, end: end + 1 + offset });
    }
  }

  return { comments, literals };
}

function legacySafetyContinuation(file, source, comment, following) {
  return (
    file === "test/session-web-creation.test.ts" &&
    comment.value.trim() ===
      "SAFETY: this branch is every other caller's own options object, passed straight through to" &&
    following?.type === "Line" &&
    following.value.trim() === "the storage API, which is what typed it." &&
    /^\r?\n[ \t]+$/.test(source.slice(comment.end, following.start))
  );
}

function preservedComments(file, source, comments) {
  const kept = new Set();

  for (const [index, comment] of comments.entries()) {
    const legal = license.test(comment.value) || comment.value.startsWith("!");
    const safety = /(?:^|\s)SAFETY\s*:/.test(comment.value);

    const tripleSlash =
      comment.type === "Line" &&
      /^\/[ \t]*<(?:reference|amd-module|amd-dependency)\b/.test(comment.value);

    if (!legal && !safety && !tripleSlash && !directive.test(comment.value)) continue;

    kept.add(comment);

    if (comment.type !== "Line" || (!legal && !safety)) continue;

    const lineStart = source.lastIndexOf("\n", comment.start - 1) + 1;
    const indent = source.slice(lineStart, comment.start);

    if (!/^[ \t]*$/.test(indent)) {
      const following = comments[index + 1];

      if (legacySafetyContinuation(file, source, comment, following)) kept.add(following);

      continue;
    }

    let previous = comment;

    for (let next = index + 1; next < comments.length; next += 1) {
      const following = comments[next];

      if (
        following.type !== "Line" ||
        source.slice(previous.end, following.start).replace(/^\r?\n/, "\n") !== `\n${indent}`
      )
        break;

      kept.add(following);
      previous = following;
    }
  }

  return kept;
}

function strip(file, source) {
  const css = file.endsWith(".css");
  const { comments, literals } = css ? cssRanges(source) : javascriptRanges(file, source);
  const kept = preservedComments(file, source, comments);

  if (kept.size === comments.length) return source;

  const protectedRanges = literals.concat([...kept]).sort((a, b) => a.start - b.start);
  const removed = comments.filter((comment) => !kept.has(comment));
  let masked = "";
  let end = 0;
  let offset = 0;
  let rangeIndex = 0;

  for (const comment of removed) {
    masked += source.slice(end, comment.start);
    const text = source.slice(comment.start, comment.end);
    const replacement = css ? "" : text.replace(/[^\r\n\u2028\u2029]/g, " ");

    while (protectedRanges[rangeIndex]?.start < comment.start) {
      const range = protectedRanges[rangeIndex];
      protectedRanges[rangeIndex] = { start: range.start - offset, end: range.end - offset };
      rangeIndex += 1;
    }

    offset += text.length - replacement.length;
    masked += replacement;
    end = comment.end;
  }

  masked += source.slice(end);

  for (let index = rangeIndex; index < protectedRanges.length; index += 1) {
    const range = protectedRanges[index];
    protectedRanges[index] = { start: range.start - offset, end: range.end - offset };
  }

  let next = 0;

  return masked.replace(
    /^[ \t]*(?:\r?\n[ \t]*)+(?=\r?\n|$)|\r?\n(?:[ \t]*\r?\n){2,}|[ \t]+(?=\r?\n|$)/g,
    (match, start) => {
      while (protectedRanges[next] && protectedRanges[next].end <= start) next += 1;

      if (protectedRanges[next]?.start < start + match.length) return match;

      const newline = match.includes("\r\n") ? "\r\n" : "\n";

      if (start === 0) return "";

      if (match.includes("\n"))
        return newline.repeat(start + match.length === masked.length ? 1 : 2);

      return "";
    },
  );
}

const check = process.argv[2] === "--check";

if (process.argv.length !== (check ? 3 : 2))
  throw new Error("Usage: node scripts/strip-comments.mjs [--check]");

process.chdir(fileURLToPath(new URL("../", import.meta.url)));

const args = ["ls-files", "-z", "--cached"];

if (check) args.push("--others", "--exclude-standard");

const files = execFileSync("git", args, { encoding: "utf8" }).split("\0");

const changed = [];

for (const file of [...new Set(files)].sort()) {
  if (
    !extensions.test(file) ||
    excluded.test(file) ||
    !existsSync(file) ||
    !lstatSync(file).isFile()
  )
    continue;

  const source = readFileSync(file, "utf8");
  const stripped = strip(file, source);

  if (source === stripped) continue;

  if (!check && file.endsWith(".css")) {
    const compile = (content) => compileCss({ filename: file, code: Buffer.from(content) }).code;

    if (!compile(source).equals(compile(stripped))) {
      throw new Error(`${file}: removing comments changes the parsed CSS`);
    }
  }

  changed.push([file, stripped]);
}

for (const [file, source] of changed) {
  if (check) console.log(file);
  else writeFileSync(file, source);
}

if (check && changed.length > 0) process.exitCode = 1;
