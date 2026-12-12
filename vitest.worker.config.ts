import { defineConfig } from "vite-plus";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { buildId } from "./scripts/build-id.ts";

const workerOutput = "./.cloudflare/output/v1/workers/default";

export default defineConfig({
  // The same stamp the built Worker carries: this suite imports the Worker's own modules too.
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
          // The seeded sandbox run: the same binding `test/worker/vite.config.ts` writes when
          // `DOLLY_DEV_SIGNED_IN=1`, so this suite can prove the seeded upgrade path.
          ...(process.env.DOLLY_DEV_SIGNED_IN === "1" && { DEV_SIGNED_IN: "true" }),
          ACCESS_TEAM_DOMAIN: "example-team.cloudflareaccess.com",
          ACCESS_AUD: "test-audience",
        },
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
        },
      },
    }),
  ],
  test: {
    isolate: false,
    include: [
      process.env.WEB_TEST_ACCESS === "required"
        ? "test/worker/access.test.ts"
        : "test/worker/http.test.ts",
    ],
  },
});
