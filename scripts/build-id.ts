import { execFileSync } from "node:child_process";

const BUILD_ID = /^[0-9a-z]{4,40}$/;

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
