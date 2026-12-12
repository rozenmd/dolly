import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./env";
import {
  BROWSER_PORT_HEADER,
  isWebSocketUpgrade,
  previewRequest,
  previewResponse,
  sandboxUpgrade,
} from "./preview";

export const BROWSER_HOST = "browser.workspace";

const BROWSER_PATH = "/devtools/browser";

export const SANDBOX_HOST = "sandbox.workspace";

export class SandboxOutbound extends WorkerEntrypoint<Env, { sandbox: string; port: number }> {
  override async fetch(request: Request) {
    const forwarded = previewRequest(request, SANDBOX_HOST);

    if (!forwarded) return new Response("Not found", { status: 404 });
    const { sandbox, port } = this.ctx.props;
    const stub = this.env.SANDBOX.get(this.env.SANDBOX.idFromString(sandbox));

    if (isWebSocketUpgrade(forwarded))
      return stub.fetch(sandboxUpgrade(forwarded, BROWSER_PORT_HEADER, String(port)));

    return previewResponse(await stub.browserFetch(forwarded, port));
  }
}

export const MAX_BROWSER_SESSIONS = 4;

export const BROWSER_SESSION_MS = 30 * 60_000;

export type BrowserLeases = {
  acquireBrowser(): Promise<string | null>;
  releaseBrowser(lease: string): Promise<void>;
};

const closeCode = (code: number) =>
  code >= 1000 && code <= 4999 && ![1004, 1005, 1006, 1015].includes(code) ? code : 1000;

export async function browserRoute(
  request: Request,
  browser: Env["BROWSER"],
  networkHosts: readonly string[],
  leases: BrowserLeases,
  sandboxHost: (port: number) => Fetcher | undefined,
  waitUntil: (promise: Promise<unknown>) => void,
) {
  const url = new URL(request.url);

  if (url.protocol !== "http:" || url.port || url.username || url.password)
    return new Response("Use http://browser.workspace", { status: 400 });

  if (request.method === "GET" && url.pathname === "/json/version")
    return Response.json({
      Browser: "Cloudflare Browser Run",
      "Protocol-Version": "1.3",
      webSocketDebuggerUrl: `ws://${BROWSER_HOST}${BROWSER_PATH}`,
    });

  if (url.pathname !== BROWSER_PATH) return new Response("Not found", { status: 404 });

  if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
    return new Response("Expected a WebSocket upgrade", { status: 426 });

  const requested = url.searchParams.get("port");
  const port = requested === null ? undefined : Number(requested);

  if (port !== undefined && !(Number.isInteger(port) && port >= 1024 && port <= 65535))
    return new Response("port must be an integer from 1024 to 65535", { status: 400 });

  const sandbox = port === undefined ? undefined : sandboxHost(port);

  if (port !== undefined && !sandbox)
    return new Response("This workspace has no sandbox to serve", { status: 409 });

  const lease = await leases.acquireBrowser();

  if (!lease)
    return new Response(
      `${MAX_BROWSER_SESSIONS} Browser Run sessions are already open; close one and retry`,
      { status: 429 },
    );

  let sessionId: string | undefined;
  let released = false;

  const release = () => {
    if (released) return;
    released = true;
    const session = sessionId;

    waitUntil(
      Promise.allSettled([
        (async () => leases.releaseBrowser(lease))(),
        (async () => session === undefined || (await browser.closeSession(session)))(),
      ]),
    );
  };

  try {
                                                                                 
    const connection = await browser.launch({
      keepAlive: 60_000,
      guardrails: { allowedDomains: [...networkHosts] },
      outboundByHost: sandbox ? { [SANDBOX_HOST]: sandbox } : {},
    });

    sessionId = connection.sessionId;

    const reply = await connection.webSocket.fetch("https://browser-binding.invalid", {
      headers: { Upgrade: "websocket" },
    });

    if (!reply.webSocket) {
      release();

      return new Response("Browser Run did not return a WebSocket", { status: 502 });
    }

    const upstream = reply.webSocket;
    const pair = new WebSocketPair();
    const [client, server] = [pair[0], pair[1]];

    upstream.accept();
    server.accept();

    const timer = setTimeout(
      () => close(1000, "Browser session time limit reached"),
      BROWSER_SESSION_MS,
    );

    function close(code: number, reason: string) {
      clearTimeout(timer);
      release();

      for (const socket of [upstream, server])
        try {
          socket.close(closeCode(code), reason);
        } catch {
                            
        }
    }

    upstream.addEventListener("message", (event) => server.send(event.data));
    server.addEventListener("message", (event) => upstream.send(event.data));

    for (const socket of [upstream, server]) {
      socket.addEventListener("close", (event) => close(event.code, event.reason));
      socket.addEventListener("error", () => close(1011, "Browser connection failed"));
    }

    return new Response(null, { status: 101, webSocket: client });
  } catch (error) {
    release();
    throw error;
  }
}
