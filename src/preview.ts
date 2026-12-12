import { WorkerEntrypoint } from "cloudflare:workers";
import * as Schema from "effect/Schema";
import type { Env } from "./env";
import {
  isFailureRequest,
  parseTicket,
  PREVIEW_SOCKET_PATH,
  ticketPath,
  ticketRequestPath,
} from "./preview-socket";

export const PREVIEW_TTL_MS = 15 * 60 * 1000;
export const PreviewPort = Schema.Int.check(Schema.isBetween({ minimum: 1024, maximum: 65535 }));

export const PreviewPath = Schema.String.check(
  Schema.isMaxLength(2048),
  Schema.makeFilter((path) => {
    if (!path.startsWith("/") || path.startsWith("//") || /[\\\p{Cc}]/u.test(path)) return false;

    return new URL(path, "http://preview.test").origin === "http://preview.test";
  }),
);

const Dimension = Schema.Int.check(Schema.isBetween({ minimum: 200, maximum: 2560 }));

const Scale = Schema.Finite.check(Schema.isBetween({ minimum: 1, maximum: 3 }));

const Selector = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(500));

export const MAX_PREVIEW_ACTIONS = 10;
export const MAX_PREVIEW_WAIT_MS = 5_000;

export const PREVIEW_KEYS = [
  "Enter",
  "Escape",
  "Tab",
  "Backspace",
  "Delete",
  "Space",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
] as const;

const Key = Schema.String.check(
  Schema.makeFilter(
    (key) => PREVIEW_KEYS.some((name) => name === key) || /^[\x21-\x7e]$/.test(key),
  ),
);

export const PreviewAction = Schema.Union([
  Schema.Struct({ click: Selector }),
  Schema.Struct({
    type: Schema.Struct({
      selector: Selector,
      text: Schema.String.check(Schema.isMaxLength(2000)),
    }),
  }),
  Schema.Struct({ press: Key }),
  Schema.Struct({ waitFor: Selector }),
  Schema.Struct({
    wait: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: MAX_PREVIEW_WAIT_MS })),
  }),
]);

export type PreviewAction = typeof PreviewAction.Type;

const Actions = Schema.Array(PreviewAction).check(Schema.isMaxLength(MAX_PREVIEW_ACTIONS));

export const PreviewRequest = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("start"),
    command: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(8192)),
    port: PreviewPort,
  }),
  Schema.Struct({
    action: Schema.Literal("screenshot"),
    path: Schema.optional(PreviewPath),
    width: Schema.optional(Dimension),
    height: Schema.optional(Dimension),
    scale: Schema.optional(Scale),
    waitFor: Schema.optional(Schema.String.check(Schema.isMaxLength(500))),
    actions: Schema.optional(Actions),
  }),
  Schema.Struct({ action: Schema.Literals(["status", "stop"]) }),
]);

export const PreviewToolInput = Schema.Struct({
  action: Schema.Literals(["start", "screenshot", "status", "stop"]),
  command: Schema.optional(Schema.String),
  port: Schema.optional(PreviewPort),
  path: Schema.optional(PreviewPath),
  width: Schema.optional(Dimension),
  height: Schema.optional(Dimension),
  scale: Schema.optional(Scale),
  waitFor: Schema.optional(Schema.String),
  actions: Schema.optional(Actions),
});

export const PREVIEW_START_WAIT_MS = 30_000;

export const PREVIEW_SCREENSHOT_WAIT_MS = 60_000;

export type PreviewEnd = "stopped" | "exited" | "failed" | "restarted";

export type PreviewRecord = {
  port: number;
  startedAt: number;
  expiresAt: number;
  endedAt?: number;
  ended?: PreviewEnd;
};

export type PreviewStatus = {
  running: boolean;
  ready: boolean;
  state: "ready" | "starting" | "stopped";
  port?: number;
  startedAt?: number;
  expiresAt?: number;
  message?: string;
  hints?: string[];
  logs: string;
};

export const PREVIEW_RECORD_KEY = "preview:last";

const iso = (time: number) => new Date(time).toISOString();

export function previewUnavailable(record: PreviewRecord | undefined, now = Date.now()) {
  if (!record) return "No preview has been started in this sandbox; use preview start first";
  const started = `the preview on port ${record.port} started at ${iso(record.startedAt)}`;

  switch (record.ended) {
    case "stopped":
      return `Preview on port ${record.port} was stopped at ${iso(record.endedAt ?? now)}; use preview start again`;
    case "exited":
      return `Dev server on port ${record.port} exited at ${iso(record.endedAt ?? now)}; check preview status logs, then use preview start again`;
    case "failed":
      return `The last preview start on port ${record.port} failed at ${iso(record.endedAt ?? now)}; check preview status logs, then use preview start again`;
    case "restarted":
      return `The sandbox restarted at ${iso(record.endedAt ?? now)}, which ended ${started}; use preview start again`;
  }

  if (record.expiresAt <= now)
    return `Preview on port ${record.port} expired at ${iso(record.expiresAt)} (previews last ${PREVIEW_TTL_MS / 60_000} minutes); use preview start again`;

  return `The sandbox restarted since ${started}, so it is no longer running; use preview start again`;
}

export function logTail(logs: string, lines = 20, chars = 2000) {
  const tail = logs.trimEnd().split("\n").slice(-lines).join("\n");

  return tail.length > chars ? tail.slice(-chars) : tail;
}

export function readinessHints(logs: string, port: number) {
  const hints: string[] = [];
  const ports = new Set<number>();
  let loopbackOnly = false;

  for (const match of logs.matchAll(/\bhttps?:\/\/([\w.[\]:-]+?):(\d{2,5})\b/g)) {
    const found = Number(match[2]);

    if (found !== port && found >= 1024) ports.add(found);

    if (found === port && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(match[1])) loopbackOnly = true;
  }

  if (ports.size)
    hints.push(
      `the logs mention port ${[...ports].join(", ")}, not ${port}: if the server picked another port, stop and start with that port`,
    );

  if (loopbackOnly && !/0\.0\.0\.0/.test(logs))
    hints.push(
      "if the server listens on localhost only, bind it to 0.0.0.0 (for example --host 0.0.0.0 or -H 0.0.0.0)",
    );

  return hints;
}

export type PreviewRoute = {
  sandboxId: string;
  token: string;
  hostname: string;
                                                                                
  socketKey?: string;
                                                                                                 
  socketOrigin?: string;
};

export const isWebSocketUpgrade = (request: Request) =>
  request.headers.get("Upgrade")?.toLowerCase() === "websocket";

export const PREVIEW_TOKEN_HEADER = "X-Dolly-Preview-Token";
export const BROWSER_PORT_HEADER = "X-Dolly-Browser-Port";

const INTERNAL_HEADERS = /^(authorization|cf-access-.*|x-dolly-.*)$/i;

const EDGE_HEADERS =
  /^(cf-.*|x-forwarded-.*|forwarded|via|x-real-ip|x-client-ip|x-cluster-client-ip|true-client-ip|fastly-client-ip|cdn-loop|x-original-(url|host|proto)|x-amzn-trace-id)$/i;

export function withoutEdgeHeaders(headers: Headers) {
  for (const name of Array.from(headers.keys()).filter((name) => EDGE_HEADERS.test(name)))
    headers.delete(name);

  return headers;
}

const COOKIE_PREFIXES = [
  ["__Host-", "dolly-host--"],
  ["__Secure-", "dolly-secure--"],
] as const;

export function previewCookie(header: string) {
  return header
    .split(";")
    .map((part) => {
      const cookie = part.trim();

      for (const [prefix, stored] of COOKIE_PREFIXES)
        if (cookie.toLowerCase().startsWith(stored)) return prefix + cookie.slice(stored.length);

      return cookie;
    })
    .filter(Boolean)
    .join("; ");
}

export function previewSetCookie(cookie: string) {
  const [pair = "", ...attributes] = cookie.split(";");
  const equals = pair.indexOf("=");
  let name = equals < 0 ? "" : pair.slice(0, equals).trim();
  const value = equals < 0 ? pair.trim() : pair.slice(equals + 1).trim();

  for (const [prefix, stored] of COOKIE_PREFIXES)
    if (name.toLowerCase().startsWith(prefix.toLowerCase())) {
      name = stored + name.slice(prefix.length);
      break;
    }

  const kept = attributes.flatMap((attribute) => {
    const trimmed = attribute.trim();
    const key = trimmed.split("=")[0].trim().toLowerCase();

    if (!trimmed || key === "secure" || key === "partitioned" || key === "domain") return [];

    if (key === "samesite" && /^samesite\s*=\s*none$/i.test(trimmed)) return ["SameSite=Lax"];

    return [trimmed];
  });

  return [equals < 0 ? value : `${name}=${value}`, ...kept].join("; ");
}

export function previewResponse(response: Response) {
  const cookies = response.headers.getSetCookie();

  if (!cookies.length || response.webSocket) return response;
  const rewritten = new Response(response.body, response);
  rewritten.headers.delete("Set-Cookie");

  for (const cookie of cookies) rewritten.headers.append("Set-Cookie", previewSetCookie(cookie));

  return rewritten;
}

export function previewRequest(request: Request, hostname: string) {
  const url = new URL(request.url);
  const upgrade = isWebSocketUpgrade(request);

  if (!(url.protocol === "http:" || (upgrade && url.protocol === "ws:"))) return null;

  if (url.hostname !== hostname || url.port || url.username || url.password) return null;

  const headers = new Headers(request.headers);

  for (const name of Array.from(headers.keys()).filter((name) => INTERNAL_HEADERS.test(name)))
    headers.delete(name);
  const cookie = headers.get("Cookie");

  if (cookie !== null) headers.set("Cookie", previewCookie(cookie));

  if (url.protocol === "http:") return new Request(request, { headers });
  url.protocol = "http:";

  return new Request(url, { method: request.method, headers, redirect: "manual" });
}

export function localOrigin(headers: Headers, from: string, to: string) {
  if (headers.get("Origin") === from) headers.set("Origin", to);
  const referer = headers.get("Referer");

  if (referer !== null && (referer === from || referer.startsWith(`${from}/`)))
    headers.set("Referer", to + referer.slice(from.length));
}

export function sandboxUpgrade(request: Request, header: string, value: string) {
  const headers = new Headers(request.headers);
  headers.set(header, value);

  return new Request(request, { headers });
}

export class PreviewOutbound extends WorkerEntrypoint<Env, PreviewRoute> {
  async fetch(request: Request) {
    const forwarded = previewRequest(request, this.ctx.props.hostname);

    if (!forwarded) return new Response("Not found", { status: 404 });
    const sandbox = this.env.SANDBOX.getByName(this.ctx.props.sandboxId);
    const { socketKey } = this.ctx.props;

    if (socketKey && isFailureRequest(new URL(forwarded.url), socketKey))
      return this.socketFailure(forwarded);
    const asked = socketKey ? ticketRequestPath(new URL(forwarded.url), socketKey) : undefined;

    if (asked !== undefined) return this.socketTicket(forwarded, asked);

    if (isWebSocketUpgrade(forwarded))
      return sandbox.fetch(sandboxUpgrade(forwarded, PREVIEW_TOKEN_HEADER, this.ctx.props.token));

    return previewResponse(await sandbox.previewFetch(forwarded, this.ctx.props.token));
  }

  private async socketFailure(request: Request) {
    const text = (body: string, status = 200) =>
      new Response(body, {
        status,
        headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" },
      });

    if (request.method !== "POST") return text("Use POST", 405);
    const ticket = parseTicket((await request.text()).trim());
    const { sandboxId, token } = this.ctx.props;

    if (!ticket || ticket.sandbox !== this.env.SANDBOX.idFromName(sandboxId).toString())
      return text("", 404);

    const message = await this.env.SANDBOX.getByName(sandboxId).previewSocketFailure(
      token,
      ticket.secret,
    );

    return message ? text(message) : text("", 404);
  }

  private async socketTicket(request: Request, asked: string) {
    const text = (body: string, status = 200) =>
      new Response(body, {
        status,
        headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" },
      });

    if (request.method !== "POST") return text("Use POST", 405);
    const path = ticketPath(asked);

    if (!path) return text("Expected the WebSocket's path and query", 400);
    const { socketOrigin, sandboxId, token, hostname } = this.ctx.props;

    if (!socketOrigin)
      return text(
        "preview WebSockets connect through the ingress Worker, and no ingress URL is set: set it in Settings > GitHub",
        503,
      );

    const secret = await this.env.SANDBOX.getByName(sandboxId).previewSocketTicket(token, {
      path,
      hostname,
      cookie: request.headers.get("Cookie") ?? undefined,
    });

    if (!secret) return text("the preview is stopped or expired", 404);
    const ticket = `${this.env.SANDBOX.idFromName(sandboxId).toString()}.${secret}`;

    return text(`${socketOrigin}${PREVIEW_SOCKET_PATH}?ticket=${ticket}`);
  }
}
