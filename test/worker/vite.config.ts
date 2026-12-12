import { defineConfig } from "vite-plus";
import { cloudflare } from "@cloudflare/vite-plugin";
import { webPlugins } from "../../web/vite.config.ts";
import { buildId } from "../../scripts/build-id.ts";

const signedIn = process.env.DOLLY_DEV_SIGNED_IN === "1";

/** The store a signed-in preview keeps; a browser run names one of its own and deletes it. */
const state = process.env.DOLLY_E2E_STATE;

// HTTP/SSR tests and `pnpm dev:sandbox` do not launch containers. The production build and sandbox suite retain them.
export default defineConfig({
  // The commit this build came from, for `X-Dolly-Build` and `/api/auth`'s `build` (src/build.ts).
  define: { __DOLLY_BUILD__: JSON.stringify(buildId()) },
  plugins: [
    cloudflare({
      viteEnvironment: { name: "ssr" },
      // The seeded owner would replace a real local sign-in, so seeded mode keeps its own storage:
      // `dev:sandbox`'s by default, or the throwaway store a browser run passes in.
      ...(signedIn && { persistState: { path: state ?? ".cloudflare/dev-signed-in" } }),
      config: (config) => ({
        ...config,
        containers: [],
        worker: {
          ...config.worker,
          env: {
            ...config.worker.env,
            ACCESS_LOCAL_DEV: { type: "text", value: "true" },
            // `DOLLY_DEV_SIGNED_IN=1 pnpm dev:sandbox`: signed in with a seeded session (src/dev-seed.ts).
            ...(signedIn && {
              DEV_SIGNED_IN: { type: "text", value: "true" },
            }),
          },
          exports: {
            ...config.worker.exports,
            Sandbox: { type: "durable-object", storage: "sqlite" },
            ClaudeCode: { type: "durable-object", storage: "sqlite" },
          },
        },
      }),
    }),
    ...webPlugins("web/src"),
  ],
});
