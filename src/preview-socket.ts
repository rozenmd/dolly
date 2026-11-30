import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./env";

/**
 * Preview WebSockets.
 *
 * Browser Run routes a preview page's requests into the sandbox with `outboundByHost`, which
 * carries HTTP only: a page's `ws://` upgrade to its own origin never reaches the Worker, and CDP
 * cannot intercept or redirect a WebSocket handshake either (the Fetch domain never pauses one).
 * So the preview injects {@link previewSocketShim} into the page and its dedicated workers. For a
 * WebSocket aimed at the preview's own origin it asks the preview origin, over HTTP and so
 * through `outboundByHost` with the page's own cookies, for a single-use ticket, then opens a real
 * browser WebSocket to the public ingress Worker with that ticket. Ingress hands the upgrade to
 * {@link PreviewSocketIngress}, which redeems the ticket in the Sandbox Durable Object; only a live
 * preview's ticket, used once within {@link PREVIEW_TICKET_MS}, reaches that preview's port.
 */

/** The ingress Worker's path for preview WebSockets; the ticket is its `ticket` query parameter. */
export const PREVIEW_SOCKET_PATH = "/preview/socket";

/** Carries a ticket from ingress to the Sandbox, with the query (which logs may keep) removed. */
export const PREVIEW_TICKET_HEADER = "X-Dolly-Preview-Ticket";

/** How long a ticket waits to be used; the shim uses it at once. */
export const PREVIEW_TICKET_MS = 30_000;

/** Most unused tickets a preview holds; the oldest is dropped beyond it. */
export const MAX_PREVIEW_TICKETS = 64;

/** The page function the shim calls to report a WebSocket it could not route. */
export const PREVIEW_SOCKET_ERROR_BINDING = "__dollyPreviewSocketError";

/** Most WebSocket problems a screenshot reports. */
export const MAX_PREVIEW_SOCKET_ERRORS = 5;

/** The longest path and query a page may ask a ticket for. */
export const MAX_PREVIEW_SOCKET_PATH = 4096;

/** A Sandbox Durable Object id, then the ticket's secret. */
const TICKET = /^([0-9a-f]{64})\.([A-Za-z0-9_-]{43})$/;

/** Headers never taken from the public: the application's credentials and Dolly's capabilities. */
const PRIVATE_HEADERS = /^(authorization|cookie|cf-access-.*|x-dolly-.*)$/i;

/** Where a preview page's WebSockets connect: the ingress Worker named by the GitHub ingress URL. */
export function previewSocketOrigin(ingress: string | undefined) {
  if (ingress === undefined) return;
  let url: URL;

  try {
    url = new URL(ingress);
  } catch {
    return;
  }

  if (url.protocol !== "https:" && url.protocol !== "http:") return;

  return {
    origin: `${url.protocol === "https:" ? "wss:" : "ws:"}//${url.host}`,
    hostname: url.hostname,
  };
}

/** A new ticket's secret: 32 random bytes, base64url without padding. */
export function ticketSecret() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));

  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

/** The path and query a page asked a ticket for, or undefined when it is not a plain path. */
export function ticketPath(body: string) {
  if (body.length > MAX_PREVIEW_SOCKET_PATH || !body.startsWith("/") || body.startsWith("//"))
    return;

  if (/[\\\p{Cc}\s#]/u.test(body)) return;

  return new URL(body, "http://preview.test").origin === "http://preview.test" ? body : undefined;
}

/** Split `<sandbox id>.<secret>` from the public URL; anything else is refused. */
export function parseTicket(value: string | null) {
  const match = value === null ? null : TICKET.exec(value);

  return match ? { sandbox: match[1], secret: match[2] } : undefined;
}

/**
 * Runs in the page (and each dedicated worker) before any of its own scripts: wrap WebSocket so
 * one aimed at the preview origin gets a ticket and opens a real WebSocket to `wss://ingress`.
 * The object returned is the browser's own WebSocket, so events, binary data, subprotocols and
 * close codes behave natively; only its url reports the address the page asked for. A URL the
 * sandbox cannot serve (another port, wss: on the preview host) or a refused ticket is reported
 * through the console and the error binding, then left to the browser, which fails it as before.
 */
export function previewSocketShim(hostname: string, endpoint: string) {
  return `(() => {
  const scope = globalThis;
  const Native = scope.WebSocket;
  const mark = Symbol.for("dolly.previewSocket");
  if (typeof Native !== "function" || Native[mark]) return;
  const host = ${JSON.stringify(hostname)};
  const endpoint = ${JSON.stringify(endpoint)};
  const binding = ${JSON.stringify(PREVIEW_SOCKET_ERROR_BINDING)};
  const report = (message) => {
    const text = "Dolly preview: " + message;
    try { console.error(text); } catch {}
    try { if (typeof scope[binding] === "function") scope[binding](text.slice(0, 500)); } catch {}
  };
  const open = (newTarget, args) => Reflect.construct(Native, args, newTarget);
  function WebSocket(url, protocols) {
    if (!new.target) throw new TypeError("Failed to construct 'WebSocket': Please use the 'new' operator, this DOM object constructor cannot be called as a function.");
    const args = arguments.length > 1 ? [url, protocols] : [url];
    let target;
    try { target = new URL(String(url), scope.location.href); } catch { return open(new.target, args); }
    if (target.hostname !== host) return open(new.target, args);
    target.hash = "";
    if (target.protocol === "http:") target.protocol = "ws:";
    const asked = target.href;
    if (target.protocol !== "ws:" || target.port || target.username || target.password) {
      report("WebSocket " + asked + " cannot reach the dev server: only ws://" + host + "/ (the preview's own origin, without a port) is routed to it");
      return open(new.target, args);
    }
    let status = 0, answer = "";
    try {
      const request = new XMLHttpRequest();
      request.open("POST", endpoint, false);
      request.setRequestHeader("Content-Type", "text/plain");
      request.send(target.pathname + target.search);
      status = request.status;
      answer = request.responseText;
    } catch (error) {
      answer = String(error);
    }
    if (status !== 200 || !/^wss?:\\/\\/\\S+$/.test(answer)) {
      report("WebSocket " + asked + " could not be routed to the dev server: " + (answer || "HTTP " + status));
      return open(new.target, args);
    }
    const socket = open(new.target, [answer].concat(args.slice(1)));
    try { Object.defineProperty(socket, "url", { value: asked, enumerable: true }); } catch {}
    return socket;
  }
  WebSocket.prototype = Native.prototype;
  Object.setPrototypeOf(WebSocket, Native);
  Object.defineProperty(WebSocket, mark, { value: true });
  Object.defineProperty(scope, "WebSocket", { value: WebSocket, writable: true, configurable: true, enumerable: false });
})();`;
}

/**
 * The public end of a preview WebSocket, bound only to the ingress Worker. It takes nothing from
 * the request but its WebSocket headers and the ticket: never cookies (a preview's come from its
 * ticket) or a capability header, so the public can only reach a live preview's own port.
 */
export class PreviewSocketIngress extends WorkerEntrypoint<Env> {
  override async fetch(request: Request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    const ticket = parseTicket(request.headers.get(PREVIEW_TICKET_HEADER));

    if (!ticket) return new Response("Not found", { status: 404 });
    let id: DurableObjectId;

    try {
      // Only ids this namespace issued parse, so a forged id wakes no Durable Object.
      id = this.env.SANDBOX.idFromString(ticket.sandbox);
    } catch {
      return new Response("Not found", { status: 404 });
    }

    const headers = new Headers();

    for (const [name, value] of request.headers)
      if (!PRIVATE_HEADERS.test(name)) headers.set(name, value);
    headers.set(PREVIEW_TICKET_HEADER, ticket.secret);

    return this.env.SANDBOX.get(id).fetch(
      new Request("http://preview-socket.invalid/", { headers }),
    );
  }
}
