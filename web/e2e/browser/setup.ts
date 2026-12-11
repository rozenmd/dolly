/**
 * Global setup for browser tests: start the built test Worker and find a browser.
 *
 * Browsers, in order of preference:
 * - BROWSER_CDP_URL=http://browser.workspace inside a Dolly sandbox: Cloudflare Browser Run,
 *   brokered by Dolly's Worker with no credentials in the sandbox.
 * - BROWSER_CDP_URL: a DevTools endpoint. Either http://host:port of a browser container
 *   (for example chromedp/headless-shell, started with HOVER_FLAG) or a ws(s):// URL such as
 *   Cloudflare Browser Run's, with BROWSER_CDP_TOKEN sent as a bearer token.
 * - BROWSER_EXECUTABLE: a local Chrome or Chromium binary, launched headless.
 *
 * Every request the page makes is served from Node, so a remote browser needs no route
 * to the local Worker. Set E2E_BASE_URL to reuse a running server; otherwise the kernel
 * assigns the test Worker its own port, independently of any running dev preview.
 */
import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { browserWebSocket } from "./cdp";
import { createBuilder, preview } from "vite";

/** Report a fine pointer that can hover, as on a desktop; headless Chrome otherwise matches (hover: none). */
export const HOVER_FLAG =
  "--blink-settings=primaryHoverType=2,availableHoverTypes=2,primaryPointerType=4,availablePointerTypes=4";

/** Dolly's sandbox host brokering Cloudflare Browser Run (src/browser-workspace.ts). */
const BROKER = "browser.workspace";

const root = fileURLToPath(new URL("../../../", import.meta.url));

/** The test Worker's local sign-in fixture (`src/dev-seed.ts`), read when the test config loads. */
const SIGNED_IN = "DOLLY_DEV_SIGNED_IN";

/** The sign-in mode this run was started with: a spec's own override is put back to this. */
const suiteSignedIn = process.env[SIGNED_IN] === "1";

/**
 * Build the test Worker `preview` serves, in the sign-in mode `signedIn` asks for.
 *
 * `preview` reads `.cloudflare/output` and never builds it, so the Worker the pages and their own
 * requests talk to is whichever build wrote that tree last — in CI that is `test:integration:worker`'s
 * signed-out one. The test config bakes the local sign-in fixture in only while this variable is set
 * when the config loads, so the harness builds the tree a spec asks for instead of depending on the
 * command that ran before it.
 */
async function buildTestWorker(signedIn: boolean) {
  const previous = process.env[SIGNED_IN];

  if (signedIn) process.env[SIGNED_IN] = "1";
  else delete process.env[SIGNED_IN];

  try {
    const builder = await createBuilder({
      root,
      configFile: join(root, "test/worker/vite.config.ts"),
    });

    await builder.buildApp();
  } finally {
    if (previous === undefined) delete process.env[SIGNED_IN];
    else process.env[SIGNED_IN] = previous;
  }
}

/**
 * Start the built test Worker and use the port it actually bound; no probe-then-bind race.
 *
 * A spec that sets `DOLLY_DEV_SIGNED_IN=1` around this call gets a Worker built with the local
 * sign-in fixture, and the tree the other specs share is built back when it stops: the seeded owner
 * (a connected App and one session) is that spec's, not every spec's.
 */
export async function startTestWorker() {
  const wanted = process.env[SIGNED_IN] === "1";

  if (wanted !== suiteSignedIn) await buildTestWorker(wanted);

  const server = await preview({
    root,
    configFile: join(root, "test/worker/vite.config.ts"),
    preview: { host: "127.0.0.1", port: 0 },
  });

  const url = server.resolvedUrls?.local[0];

  if (!url) {
    await server.close();
    throw new Error("Vite did not report a local URL for the test Worker");
  }

  return {
    url,
    stop: async () => {
      await server.close();

      if (wanted !== suiteSignedIn) await buildTestWorker(suiteSignedIn);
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
    // Dolly's Browser Run broker: Browser Run blocks navigation to local addresses, so pages
    // load from sandbox.workspace. The harness intercepts and serves every request itself,
    // so the browser needs no route to the test server. Connect without ?port=: the deployed
    // broker never answers a port-routed connection, which hung every test. Use https so
    // the page is a secure context, as in production: http://sandbox.workspace has no
    // crypto.randomUUID, which the composers need.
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
