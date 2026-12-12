
import { mkdirSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { createBridge, type ClaudeEnv } from "./bridge.ts";

declare global {
  namespace NodeJS {
    interface ProcessReport {
                                                                                                       
      excludeNetwork: boolean;
    }
  }
}

export const PLACEHOLDER_TOKEN = "sk-ant-oat01-dolly-claude-code-bridge-placeholder-token";

const CLAUDE_CODE_SWITCHES = {
  CLAUDE_CODE_OAUTH_TOKEN: PLACEHOLDER_TOKEN,

  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  DISABLE_AUTOUPDATER: "1",
  DISABLE_TELEMETRY: "1",
  DISABLE_ERROR_REPORTING: "1",
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",

  ENABLE_TOOL_SEARCH: "false",
};

export function claudeEnv(source: NodeJS.ProcessEnv) {
  const env: ClaudeEnv = { ...CLAUDE_CODE_SWITCHES };

  for (const name of ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "ANTHROPIC_BASE_URL"]) {
    const value = source[name];

    if (value) env[name] = value;
  }

  return env;
}

function toRequest(incoming: IncomingMessage, outgoing: ServerResponse) {
  const controller = new AbortController();

  outgoing.on("close", () => {
    if (!outgoing.writableFinished) controller.abort();
  });

  const headers = new Headers();

  for (const [name, value] of Object.entries(incoming.headers))
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);

  const init: RequestInit & { duplex?: "half" } = {
    method: incoming.method,
    headers,
    signal: controller.signal,
  };

  if (incoming.method !== "GET" && incoming.method !== "HEAD") {
    // SAFETY: Readable.toWeb yields the byte chunks of the request body.
    init.body = Readable.toWeb(incoming) as ReadableStream<Uint8Array>;
    init.duplex = "half";
  }

  return new Request(`http://${incoming.headers.host ?? "localhost"}${incoming.url ?? "/"}`, init);
}

async function respond(response: Response, outgoing: ServerResponse) {
  outgoing.writeHead(response.status, Object.fromEntries(response.headers));
                                                                             
  outgoing.flushHeaders();

  if (!response.body) {
    outgoing.end();

    return;
  }

  const reader = response.body.getReader();
  outgoing.on("close", () => void reader.cancel().catch(() => undefined));

  while (true) {
    const chunk = await reader.read();

    if (chunk.done) break;
    outgoing.write(chunk.value);
  }

  outgoing.end();
}

export function startServer(port: number, source: NodeJS.ProcessEnv) {

  process.report.excludeNetwork = true;

  const cwd = source.BRIDGE_CWD ?? `${source.HOME ?? "/tmp"}/bridge-cwd`;
  mkdirSync(cwd, { recursive: true });

  const bridge = createBridge({ claudeEnv: claudeEnv(source), cwd, key: source.DOLLY_BRIDGE_KEY });

  const server = createServer((incoming, outgoing) => {
    bridge
      .fetch(toRequest(incoming, outgoing))
      .then((response) => respond(response, outgoing))
      .catch((error) => {
        console.error("bridge request failed", error);

        if (!outgoing.headersSent) outgoing.writeHead(500, { "content-type": "application/json" });
        outgoing.end(
          JSON.stringify({ type: "error", error: { type: "api_error", message: "bridge failed" } }),
        );
      });
  });

  server.on("close", () => bridge.close());

  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.listen(port, "0.0.0.0");

  return server;
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 8080);
  startServer(port, process.env).on("listening", () => console.log(`claude bridge on :${port}`));
}
