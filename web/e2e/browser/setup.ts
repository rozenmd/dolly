
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { browserWebSocket } from "./cdp";
import { preview } from "vite";

export const HOVER_FLAG =
  "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4";

const BROKER = "browser.workspace";

const root = fileURLToPath(new URL("../../../", import.meta.url));

const SIGNED_IN = "DOLLY_DEV_SIGNED_IN";

const STATE = "DOLLY_E2E_STATE";

const suiteSignedIn = process.env[SIGNED_IN] === "1";

async function withEnv<T>(name: string, value: string | undefined, task: () => Promise<T>) {
  const previous = process.env[name];

  if (value === undefined) delete process.env[name];
  else process.env[name] = value;

  try {
    return await task();
  } finally {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  }
}

async function perRunState() {
  return mkdtemp(join(tmpdir(), "dolly-e2e-state-"));
}

async function buildTestWorker(signedIn: boolean, state?: string) {
  await withEnv(SIGNED_IN, signedIn ? "1" : undefined, () =>
    withEnv(STATE, state, async () => {
      const built = spawnSync(
        process.execPath,
        [
          join(root, "node_modules/vite-plus/bin/vp"),
          "-C",
          root,
          "build",
          "--config",
          "test/worker/vite.config.ts",
        ],
        { cwd: root, encoding: "utf8", env: { ...process.env, NODE_ENV: "production" } },
      );

      if (built.status !== 0)
        throw new Error(`The test Worker did not build:\n${built.stdout}\n${built.stderr}`);
    }),
  );
}

export async function startTestWorker() {
  const wanted = process.env[SIGNED_IN] === "1";
  const state = wanted ? await perRunState() : undefined;

  if (wanted !== suiteSignedIn) await buildTestWorker(wanted, state);

  const server = await withEnv(STATE, state, () =>
    preview({
      root,
      configFile: join(root, "test/worker/vite.config.ts"),
      preview: { host: "127.0.0.1", port: 0 },
    }),
  );

  const url = server.resolvedUrls?.local[0];

  if (!url) {
    await server.close();

    if (state !== undefined) await rm(state, { recursive: true, force: true });

    throw new Error("Vite did not report a local URL for the test Worker");
  }

  return {
    url,
    stop: async () => {
      await server.close();

      if (wanted !== suiteSignedIn) await buildTestWorker(suiteSignedIn);

      if (state !== undefined) await rm(state, { recursive: true, force: true });
    },
  };
}

async function launch(executable: string) {
  const profile = await mkdtemp(join(tmpdir(), "dolly-browser-"));

  const browser = spawn(
    executable,
    [
      "--headless=new",
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=0",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      HOVER_FLAG,
      ...(process.env.BROWSER_ARGS?.split(" ").filter(Boolean) ?? []),
      "about:blank",
    ],
    { stdio: ["ignore", "ignore", "pipe"] },
  );

  const endpoint = await new Promise<string>((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => reject(new Error(`Browser did not start:\n${output}`)), 30_000);

    browser.stderr!.on("data", (chunk: Buffer) => {
      output += chunk.toString();
      const match = /DevTools listening on (ws:\/\/\S+)/.exec(output);

      if (match) {
        clearTimeout(timer);
        resolve(match[1]);
      }
    });
    browser.on("exit", (code) => reject(new Error(`Browser exited with ${code}:\n${output}`)));
  });

  return {
    endpoint,
    stop: async () => {
      browser.kill();
      await rm(profile, { recursive: true, force: true }).catch(() => {});
    },
  };
}

export default async function setup() {
  const stops: (() => Promise<void> | void)[] = [];

  if (!process.env.E2E_BASE_URL) {
    await buildTestWorker(suiteSignedIn);
    const worker = await startTestWorker();
    stops.push(worker.stop);
    process.env.E2E_BASE_URL = worker.url;
  }

  if (process.env.BROWSER_CDP_URL && new URL(process.env.BROWSER_CDP_URL).hostname === BROKER) {

    process.env.BROWSER_WS_ENDPOINT = `ws://${BROKER}/devtools/browser`;
    process.env.E2E_PAGE_URL = "https://sandbox.workspace";
  } else if (process.env.BROWSER_CDP_URL)
    process.env.BROWSER_WS_ENDPOINT = await browserWebSocket(process.env.BROWSER_CDP_URL);
  else if (process.env.BROWSER_EXECUTABLE) {
    const browser = await launch(process.env.BROWSER_EXECUTABLE);
    stops.push(browser.stop);
    process.env.BROWSER_WS_ENDPOINT = browser.endpoint;
  } else
    throw new Error(
      "Set BROWSER_CDP_URL to a browser container or Cloudflare Browser Run endpoint, or BROWSER_EXECUTABLE to a local Chrome",
    );

  return async () => {
    for (const stop of stops.reverse()) await stop();
  };
}
