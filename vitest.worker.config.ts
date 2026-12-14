import { defineConfig } from "vite-plus";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { buildId } from "./scripts/build-id.ts";

const workerOutput = "./.cloudflare/output/v1/workers/default";

export default defineConfig({
  define: { __DOLLY_BUILD__: JSON.stringify(buildId()) },
  plugins: [
    cloudflareTest({
      main: `${workerOutput}/bundle/index.js`,
      config: false,
      miniflare: {
        compatibilityDate: "2026-11-10",
        compatibilityFlags: ["nodejs_compat"],
        bindings: {
          ACCESS_LOCAL_DEV: process.env.WEB_TEST_ACCESS === "required" ? "false" : "true",
          DOLLY_TEST: "1",
          ACCESS_TEAM_DOMAIN: "example-team.cloudflareaccess.com",
          ACCESS_AUD: "test-audience",
        },
        r2Buckets: ["INSTRUCTIONS"],
        assets: {
          directory: `${workerOutput}/assets`,
          binding: "ASSETS",
          run_worker_first: true,
        },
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
    }),
  ],
  test: {
    isolate: false,
    include:
      process.env.WEB_TEST_ACCESS === "required"
        ? ["test/worker/access.test.ts"]
        : ["test/worker/http.test.ts", "test/worker/session-objects.test.ts"],
  },
});
