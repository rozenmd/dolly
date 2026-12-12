import { writeFile } from "node:fs/promises";
import { fileURLToPath, URL } from "node:url";
import { convertToWranglerConfig, loadAndParseConfig } from "@cloudflare/config";

export async function sandboxTestConfig() {
  const { result } = await loadAndParseConfig(
    fileURLToPath(new URL("../cloudflare.config.ts", import.meta.url)),
    { isPreview: false, mode: "test" },
  );

  if (!result.success) throw result.error;

  const path = fileURLToPath(new URL("../.sandbox-test.wrangler.json", import.meta.url));

  const config = convertToWranglerConfig({
    ...result.data,
    containers: result.data.containers?.filter((container) => container.name === "dolly-sandbox"),
  });

  const claudeCode = config.exports?.ClaudeCode;

  if (claudeCode?.type === "durable-object") delete claudeCode.container;

  config.main = "./src/index.ts";
  delete config.assets;
  await writeFile(path, JSON.stringify(config, null, 2));

  return path;
}
