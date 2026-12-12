import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {

    isolate: true,
    include: ["e2e/**/*.spec.ts"],
                                                                                              
    exclude: process.env.E2E_BASE_URL ? ["e2e/worker-port.spec.ts"] : undefined,
    globalSetup: ["e2e/browser/setup.ts"],
    environment: "node",
    testTimeout: 60_000,
    hookTimeout: 60_000,
    fileParallelism: false,
  },
});
