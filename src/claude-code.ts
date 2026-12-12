import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import * as Schema from "effect/Schema";
import { CLAUDE_CODE_INSTANCE_TYPE } from "./container-instances";
import type { Env } from "./env";

export const ClaudeTransport = Schema.Literals(["direct", "claude-code"]);

export type ClaudeTransport = typeof ClaudeTransport.Type;

export const DEFAULT_CLAUDE_TRANSPORT: ClaudeTransport = "direct";

export const CLAUDE_TRANSPORT_KEY = "settings:claude-transport";

export const ClaudeTransportSetting = Schema.Struct({ transport: ClaudeTransport });

export const CLAUDE_CODE_INSTANCE = "claude-code";

export const CLAUDE_CODE_BASE_URL = "https://claude-code.bridge";

export const CLAUDE_CODE_API_KEY = "dolly-claude-code-bridge";

const PORT = 8080;
const CA_BUNDLE = "/etc/cloudflare/certs/cloudflare-containers-ca.crt";
const READY_TIMEOUT_MS = 60_000;

const INACTIVITY_TIMEOUT_MS = 75 * 60_000;

export const ANTHROPIC_HOST = "api.anthropic.com";

interface ClaudeCodeState extends DurableObjectState {
  readonly exports: Cloudflare.Exports & {
    ClaudeCodeOutbound: LoopbackForExport<typeof ClaudeCodeOutbound>;
  };
}

export class ClaudeCode extends DurableObject<Env> {
  private ready: Promise<Container> | undefined;
  private readonly loopback: ClaudeCodeState["exports"];

  constructor(ctx: ClaudeCodeState, env: Env) {
    super(ctx, env);
    this.loopback = ctx.exports;
  }

  private async key() {
    const stored = await this.ctx.storage.get<string>("bridge-key");

    if (stored) return stored;
    const key = crypto.randomUUID();
    await this.ctx.storage.put("bridge-key", key);

    return key;
  }

  private async start() {
    const container = this.ctx.container;

    if (!container) throw new Error("The Claude Code container is not configured");
    const key = await this.key();

    if (!container.running)
      container.start({
        image: container.images.claude,
        instance: CLAUDE_CODE_INSTANCE_TYPE,
        enableInternet: false,
        env: {
          PORT: String(PORT),
          DOLLY_BRIDGE_KEY: key,
          NODE_EXTRA_CA_CERTS: CA_BUNDLE,
          SSL_CERT_FILE: CA_BUNDLE,
        },
      });

    const outbound = this.loopback.ClaudeCodeOutbound({ props: {} });
    await container.interceptAllOutboundHttp(outbound);
    await container.interceptOutboundHttps("*", outbound);

    const deadline = Date.now() + READY_TIMEOUT_MS;

    while (Date.now() < deadline) {
      try {
        const health = await container.getTcpPort(PORT).fetch("http://localhost/health", {
          signal: AbortSignal.timeout(1000),
        });

        await health.body?.cancel();

        if (health.ok) return container;
      } catch {
                                                       
      }

      await scheduler.wait(250);
    }

    throw new Error("Claude Code did not start within 60 seconds");
  }

  private container() {
    const container = this.ctx.container;

    if (this.ready && container?.running) return this.ready;
    const ready = this.start();
    this.ready = ready;
    ready.catch(() => {
      if (this.ready === ready) this.ready = undefined;
    });

    return ready;
  }

  override async fetch(request: Request) {
    const container = await this.container();
    await container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
    const url = new URL(request.url);
    const headers = new Headers(request.headers);
    headers.set("x-dolly-bridge-key", await this.key());

    return container.getTcpPort(PORT).fetch(`http://localhost${url.pathname}${url.search}`, {
      method: request.method,
      headers,
      body: request.body,
      signal: request.signal,
    });
  }
}

export class ClaudeCodeOutbound extends WorkerEntrypoint<Env> {
  override async fetch(request: Request) {
    const url = new URL(request.url);

    if (url.protocol !== "https:" || url.port || url.hostname !== ANTHROPIC_HOST)
      return new Response("Claude Code may only reach api.anthropic.com", { status: 403 });

    return this.env.AGENT.getByName("owner").claudeCodeUpstream(request);
  }
}
