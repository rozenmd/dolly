import { defineConfig } from "vite-plus";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { TimingSequencer } from "./scripts/ci-sequencer";
import { buildId } from "./scripts/build-id.ts";

/**
 * Effect's console logger prints these handled failures (the caller gets an error reply) with two
 * full stack traces each. Tests that expect them would otherwise flood the output past the 32 KiB
 * an agent's shell captures; any other log, and any failing assertion, still prints.
 */
// \S* skips the colour code the logger may print before the value. The git events are logged as
// `console.error("<event>", …)` from Worker code that has no Effect logger (git-transport.ts,
// sandbox.ts), so they carry no `event:` field.
const EXPECTED_FAILURE_LOG =
  /event: \S*'(?:github_failed|git_transport_failed)'|"event":"auth_(?:renewal|register|signout|key_list)_failed"|"event":"auth_sign_in_previous_version"|\bgit_(?:grant_failed|grant_unavailable|facts_failed|policy_failed|guard_host_unavailable|transport_failed)\b/;

export default defineConfig({
  // The same stamp the built Worker carries (vite.config.ts): a test that reads `build` reads a
  // real commit when the checkout has one, and `"unknown"` when it has not.
  define: { __DOLLY_BUILD__: JSON.stringify(buildId()) },
  plugins: [
    cloudflareTest({
      main: "./src/index.ts",
      miniflare: {
        compatibilityDate: "2026-11-10",
        compatibilityFlags: ["nodejs_compat"],
        bindings: {
          ACCESS_LOCAL_DEV: "true",
          DOLLY_TEST: "1",
          PR_SCREENSHOTS_URL: "https://public-test.r2.dev",
        },
        r2Buckets: ["SCREENSHOTS", "PR_SCREENSHOTS", "DEPENDENCY_CACHE"],
        durableObjects: {
          AGENT: { className: "Agent", useSQLite: true },
          AUTH: { className: "Auth", useSQLite: true },
          PROJECTS: { className: "Projects", useSQLite: true },
          SEARCH: { className: "TranscriptSearch", useSQLite: true },
          SANDBOX: { className: "Sandbox", useSQLite: true },
          CLAUDE_CODE: { className: "ClaudeCode", useSQLite: true },
        },
      },
      config: false,
    }),
  ],
  test: {
    // Files share one worker and its module graph. test/setup.ts clears the Durable Object and R2
    // storage between tests, which a fresh worker per file used to give for free.
    isolate: false,
    setupFiles: ["./test/setup.ts"],
    sequence: { sequencer: TimingSequencer },
    onConsoleLog: (log) => !EXPECTED_FAILURE_LOG.test(log),
    include: ["test/*.test.ts"],
    // Avoid oversized warm-module WebSocket frames (workers-sdk#16349).
    fsModuleCache: false,
  },
});
