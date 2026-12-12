import { defineConfig } from "vite-plus";
import { cloudflare } from "@cloudflare/vite-plugin";
import { webPlugins } from "../../web/vite.config.ts";
import { buildId } from "../../scripts/build-id.ts";

const signedIn = process.env.DOLLY_DEV_SIGNED_IN === "1";

const state = process.env.DOLLY_E2E_STATE;

export default defineConfig({
  define: { __DOLLY_BUILD__: JSON.stringify(buildId()) },
  plugins: [
    cloudflare({
      viteEnvironment: { name: "ssr" },

      ...(signedIn && { persistState: { path: state ?? ".cloudflare/dev-signed-in" } }),
      config: (config) => ({
        ...config,
        containers: [],
        worker: {
          ...config.worker,
          env: {
            ...config.worker.env,
            ACCESS_LOCAL_DEV: { type: "text", value: "true" },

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
