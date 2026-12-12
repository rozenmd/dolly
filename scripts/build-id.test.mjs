import { strict as assert } from "node:assert";
import { test } from "node:test";
import { buildId } from "./build-id.ts";

/**
 * The build stamp. A build must never fail because `git` is missing, and a stamp that identifies
 * nothing must never look like one: `"unknown"` is what every failure becomes, and nothing sends it.
 */
test("reads the short commit id git prints", () => {
  assert.equal(
    buildId(() => "3f7b8b6\n"),
    "3f7b8b6",
  );
});

test("is unknown, not an error, when git is missing or fails", () => {
  assert.equal(
    buildId(() => {
      throw new Error("git: command not found");
    }),
    "unknown",
  );
});

test("is unknown when git prints nothing, whitespace or something that is not an id", () => {
  assert.equal(
    buildId(() => ""),
    "unknown",
  );
  assert.equal(
    buildId(() => "   \n"),
    "unknown",
  );
  assert.equal(
    buildId(() => "HEAD"),
    "unknown",
  );
  assert.equal(
    buildId(() => "3f7b8b6-dirty"),
    "unknown",
  );
  assert.equal(
    buildId(() => "3F7B8B6"),
    "unknown",
  );
  assert.equal(
    buildId(() => "x".repeat(41)),
    "unknown",
  );
});

/**
 * The stamp as the Worker sees it. `src/build.ts` must load in a build config that defines nothing:
 * a `ReferenceError` at import time takes the whole Worker with it, so an absent define is a build
 * that cannot name itself and nothing more. Bundled here exactly as a build plugins-less config
 * would leave it, then evaluated as its own module.
 */
async function stampWith(define) {
  const { build } = await import("vite-plus");

  const options = {
    configFile: false,
    logLevel: "silent",
    build: {
      write: false,
      minify: false,
      lib: { entry: "src/build.ts", formats: ["es"], fileName: "build" },
    },
  };

  if (define !== undefined) options.define = { __DOLLY_BUILD__: JSON.stringify(define) };

  const bundled = await build(options);
  const output = Array.isArray(bundled) ? bundled[0] : bundled;
  const code = output.output.find((file) => file.type === "chunk").code;

  const module = await import(
    `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`
  );

  return { code, BUILD: module.BUILD };
}

test("a bundle whose build config defines nothing loads, and names no build", async () => {
  const { code, BUILD } = await stampWith(undefined);

  assert.equal(BUILD, undefined);
  assert.ok(code.includes("typeof __DOLLY_BUILD__"), "the define stays a guarded read");
});

test("a bundle whose build config defines a stamp reports it, and only a commit-shaped one", async () => {
  assert.equal((await stampWith("3f7b8b6")).BUILD, "3f7b8b6");
  assert.equal((await stampWith("unknown")).BUILD, undefined);
  assert.equal((await stampWith("not a commit")).BUILD, undefined);
  assert.equal((await stampWith("")).BUILD, undefined);
});
