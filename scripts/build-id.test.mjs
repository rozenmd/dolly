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
