import { readFile, readdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { defineConfig, type Plugin } from "vite-plus";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import react from "@vitejs/plugin-react";

/** Where pdf.js finds its predefined CMaps; `web/src/lib/documents.ts` passes it as `cMapUrl`. */
const CMAPS = "assets/pdfjs-cmaps/";

/**
 * pdf.js needs Adobe's predefined CMaps to read text in fonts that use one (common in CJK PDFs);
 * without them it extracts nothing from that text. They ship in pdfjs-dist but aren't imported by
 * any module, so serve them in development and emit them with the browser's assets in a build.
 */
function pdfCMaps(): Plugin {
  const directory = join(
    dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json")),
    "cmaps",
  );

  return {
    name: "dolly:pdfjs-cmaps",
    configureServer(server) {
      server.middlewares.use(`/${CMAPS}`, (request, response, next) => {
        const name = (request.url ?? "").split("?")[0].replace(/^\//, "");

        if (!/^[\w.-]+\.bcmap$/.test(name)) return next();

        readFile(join(directory, name)).then(
          (data) => {
            response.setHeader("Content-Type", "application/octet-stream");
            response.end(data);
          },
          () => next(),
        );
      });
    },
    async generateBundle() {
      if (this.environment.name !== "client") return;

      for (const name of await readdir(directory))
        if (name.endsWith(".bcmap"))
          this.emitFile({
            type: "asset",
            fileName: `${CMAPS}${name}`,
            source: await readFile(join(directory, name)),
          });
    },
  };
}

export function webPlugins(srcDirectory = "src") {
  return [tanstackStart({ srcDirectory }), react(), pdfCMaps()];
}

export default defineConfig({
  plugins: webPlugins(),
  server: {
    host: "127.0.0.1",
    proxy: { "/api": { target: "http://localhost:8787", changeOrigin: true, ws: true } },
  },
});
