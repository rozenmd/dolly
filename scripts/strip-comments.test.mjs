import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

function checkout(t) {
  const cwd = mkdtempSync(join(tmpdir(), "dolly-strip-comments-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd });
  writeFileSync(join(cwd, ".gitignore"), "node_modules/\n");
  mkdirSync(join(cwd, "scripts"));
  copyFileSync(
    new URL("./strip-comments.mjs", import.meta.url),
    join(cwd, "scripts/strip-comments.mjs"),
  );
  symlinkSync(
    fileURLToPath(new URL("../node_modules", import.meta.url)),
    join(cwd, "node_modules"),
    "junction",
  );

  return {
    write(file, contents, tracked = true) {
      const path = join(cwd, file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, contents);

      if (tracked) execFileSync("git", ["add", "--", file], { cwd });
    },
    read(file) {
      return readFileSync(join(cwd, file), "utf8");
    },
    run(...args) {
      return spawnSync(process.execPath, ["scripts/strip-comments.mjs", ...args], {
        cwd,
        encoding: "utf8",
      });
    },
  };
}

test("keeps shebangs, legal notices, and triple-slash directives", (t) => {
  const repo = checkout(t);
  const file = "src/entry.ts";

  const header = [
    "#!/usr/bin/env node",
    "// Copyright (c) 2026 Example",
    "// MIT licence",
    "",
    '/// <reference path="./globals.d.ts" />',
    '/// <reference types="node" />',
    '/// <amd-module name="entry" />',
  ];

  const code = "export const entry = 1;";
  const preserved = [...header, code, ""].join("\n");
  repo.write(file, preserved);
  assert.equal(repo.run("--check").status, 0);
  repo.write(file, [...header, "// remove this", code, ""].join("\n"));
  const result = repo.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(repo.read(file), [...header, "", code, ""].join("\n"));
  assert.equal(repo.run("--check").status, 0);
});

test("removes multiline CSS comments without inserting selector whitespace", (t) => {
  const repo = checkout(t);
  const file = "web/styles.css";
  repo.write(file, '.a/*\n remove */.b, .c /*\n remove */.d { content: "/* literal */"; }\n');
  const result = repo.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(repo.read(file), '.a.b, .c .d { content: "/* literal */"; }\n');
});

test("does not join distinct CSS tokens or write partial output", (t) => {
  const repo = checkout(t);
  const entry = "// removable\nexport const entry = 1;\n";
  const separator = ".a { --size: 12/**/px; }\n";
  repo.write("src/entry.ts", entry);
  repo.write("web/styles.css", separator);
  const result = repo.run();
  assert.equal(result.status, 1);
  assert.match(result.stderr, /removing comments changes the parsed CSS/);
  assert.equal(repo.read("src/entry.ts"), entry);
  assert.equal(repo.read("web/styles.css"), separator);
});

test("preserves excluded fixture bytes and reports but does not rewrite untracked code", (t) => {
  const repo = checkout(t);
  const source = "// fixture text\nexport const fixture = 1;\n";

  const paths = [
    "test/container/package-manager-fixture.ts",
    "test/container/dev-engines-lockfile.ts",
    "test/fixtures/input.ts",
  ];

  for (const path of paths) repo.write(path, source);

  repo.write("src/scratch.ts", source, false);
  const check = repo.run("--check");
  assert.equal(check.status, 1);
  assert.equal(check.stdout, "src/scratch.ts\n");
  assert.equal(repo.run().status, 0);

  for (const path of [...paths, "src/scratch.ts"]) assert.equal(repo.read(path), source);
});

test("keeps whole-line SAFETY continuations but not prose after inline SAFETY", (t) => {
  const repo = checkout(t);
  const file = "src/entry.ts";

  const lines = [
    "// SAFETY: first line",
    "// justification continued",
    "const first = 1; // SAFETY: inline justification",
    "// ordinary prose",
    "export const second = first;",
    "",
  ];

  repo.write(file, lines.join("\n"));
  const check = repo.run("--check");
  assert.equal(check.status, 1);
  assert.equal(check.stdout, `${file}\n`);
  const result = repo.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(repo.read(file), lines.with(3, "").join("\n"));
});

test("keeps regex, nested template and JSX text bytes while removing CRLF comments", (t) => {
  const repo = checkout(t);
  const file = "web/example.tsx";

  const lines = [
    "const pattern = /\\/\\* literal \\*\\//;",
    "const nested = `// text ${`/* inner text */ ${1 /* remove nested */}`}`;",
    "const view = <div>/* JSX text */{nested}</div>;",
    "// remove the plain new comment",
    "export { pattern, view };",
    "",
  ];

  repo.write(file, lines.join("\r\n"));
  const check = repo.run("--check");
  assert.equal(check.status, 1);
  assert.equal(check.stdout, `${file}\n`);
  const result = repo.run();
  assert.equal(result.status, 0, result.stderr);
  const output = repo.read(file);
  assert.match(output, /\$\{1 +\}/);
  assert.equal(
    output.replace(/\$\{1 +\}/, "${1}"),
    lines.with(1, lines[1].replace(" /* remove nested */", "")).with(3, "").join("\r\n"),
  );
  assert.equal(repo.run("--check").status, 0);
});

test("preserves the existing inline cast justification without exempting adjacent prose", (t) => {
  const repo = checkout(t);
  const file = "test/session-web-creation.test.ts";

  const lines = [
    "export const options = ready ? fallback : // SAFETY: this branch is every other caller's own options object, passed straight through to",
    "  // the storage API, which is what typed it.",
    "  // ordinary prose",
    "  real(input as never);",
    "",
  ];

  repo.write(file, lines.join("\n"));
  const result = repo.run();
  assert.equal(result.status, 0, result.stderr);
  assert.equal(repo.read(file), lines.with(2, "").join("\n"));
  assert.equal(repo.run("--check").status, 0);
});
