import { execFileSync } from "node:child_process";

/**
 * The build stamp: the commit a Worker was built from.
 *
 * `X-Dolly-Build` (auth-contract.ts) carries it on every API answer and `GET /api/auth` reports it,
 * so a page loaded before a deploy can see a different build answering it. A Worker and its objects
 * deploy together, but `main` and a session branch can be a build apart for the first minutes of an
 * overlap, which is exactly what a reader of this value is detecting.
 *
 * A build must never fail because the value is unavailable — a source checkout, a CI cache or a
 * machine without `git` still has to produce a Worker — so a failure is `"unknown"`, and an
 * `"unknown"` stamp is never sent as if it identified a build.
 */

/** A short commit id and nothing else: git's abbreviated hash, or a tag-shaped id a build chose. */
const BUILD_ID = /^[0-9a-z]{4,40}$/;

/** The build stamp, from whatever runs git. Throws, an empty answer or junk are all `"unknown"`. */
export function buildId(run: () => string = defaultRun) {
  try {
    const value = run().trim();

    return BUILD_ID.test(value) ? value : "unknown";
  } catch {
    return "unknown";
  }
}

function defaultRun() {
  return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
}
