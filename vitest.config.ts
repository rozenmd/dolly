import { defineConfig } from "vite-plus";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { TimingSequencer } from "./scripts/ci-sequencer";
import { buildId } from "./scripts/build-id.ts";

const EXPECTED_FAILURE_LOG =
  /event: \S*'(?:github_failed|git_transport_failed)'|"event":"auth_(?:renewal|register|signout|key_list)_failed"|"event":"auth_sign_in_previous_version"|\bgit_(?:grant_failed|grant_unavailable|facts_failed|policy_failed|guard_host_unavailable|transport_failed)\b/;

export default defineConfig({
  define: { __DOLLY_BUILD__: JSON.stringify(buildId()) },
  plugins: [
    cloudflareTest({
      main: "./test/worker-entry.ts",
      miniflare: {
        compatibilityDate: "2026-11-10",
        compatibilityFlags: ["nodejs_compat"],
        bindings: {
          ACCESS_LOCAL_DEV: "true",
          DOLLY_TEST: "1",
          PR_SCREENSHOTS_URL: "https://public-test.r2.dev",
        },
        r2Buckets: ["SCREENSHOTS", "PR_SCREENSHOTS", "DEPENDENCY_CACHE", "INSTRUCTIONS"],
        durableObjects: {
          AGENT: { className: "Agent", useSQLite: true },
          AUTH: { className: "Auth", useSQLite: true },
          PROJECTS: { className: "Projects", useSQLite: true },
          SEARCH: { className: "TranscriptSearch", useSQLite: true },
          SANDBOX: { className: "Sandbox", useSQLite: true },
          CLAUDE_CODE: { className: "ClaudeCode", useSQLite: true },
          GITHUB_INBOX: { className: "GitHubInbox", useSQLite: true },
        },
      },
      config: false,
    }),
  ],
  test: {
    isolate: false,
    setupFiles: ["./test/setup.ts"],
    sequence: { sequencer: TimingSequencer },
    onConsoleLog: (log) => !EXPECTED_FAILURE_LOG.test(log),
    include: ["test/*.test.ts"],

    fsModuleCache: false,
  },
});
