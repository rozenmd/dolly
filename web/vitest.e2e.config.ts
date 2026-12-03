import { defineConfig } from "vite-plus";

// Browser tests drive Chrome over CDP; see e2e/browser/setup.ts for choosing the browser.
export default defineConfig({
  test: {
    // Keep per-file isolation: e2e/browser/index.ts registers the page's beforeEach/afterEach when
    // the module is first evaluated, and a shared module graph would skip that for later spec files.
    isolate: true,
    include: ["e2e/**/*.spec.ts"],
    // Reusing an external server needs no local Worker build, including in the harness tests.
    exclude: process.env.E2E_BASE_URL ? ["e2e/worker-port.spec.ts"] : undefined,
    globalSetup: ["e2e/browser/setup.ts"],
    environment: "node",
    testTimeout: 60_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
