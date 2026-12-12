import { WorkerEntrypoint } from "cloudflare:workers";
import type { Env } from "./env";

export const PREVIEW_SOCKET_PATH = "/preview/socket";

export const PREVIEW_TICKET_HEADER = "X-Dolly-Preview-Ticket";

export const PREVIEW_TICKET_MS = 30_000;

export const MAX_PREVIEW_TICKETS = 64;

export const PREVIEW_SOCKET_ERROR_BINDING = "__dollyPreviewSocketError";

export const MAX_PREVIEW_SOCKET_ERRORS = 5;

export const PREVIEW_TICKET_PARAM = "__dolly_preview_socket";

export const PREVIEW_FAILURE_PARAM = "__dolly_preview_socket_failure";

export const MAX_PREVIEW_SOCKET_PATH = 4096;

const TICKET = /^([0-9a-f]{64})\.([A-Za-z0-9_-]{43})$/;

const PRIVATE_HEADERS = /^(authorization|cookie|cf-access-.*|x-dolly-.*)$/i;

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

export function ticketSecret() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));

  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

export function ticketPath(body: string) {
  if (body.length > MAX_PREVIEW_SOCKET_PATH || !body.startsWith("/") || body.startsWith("//"))
    return;

  if (/[\\\p{Cc}\s#]/u.test(body)) return;

  return new URL(body, "http://preview.test").origin === "http://preview.test" ? body : undefined;
}

export function ticketRequestPath(url: URL, key: string) {
  const marker = `${PREVIEW_TICKET_PARAM}=${key}`;

  for (const separator of ["?", "&"])
    if (url.search.endsWith(separator + marker))
      return url.pathname + url.search.slice(0, -(separator + marker).length);
}

export function isFailureRequest(url: URL, key: string) {
  return url.pathname === "/" && url.search === `?${PREVIEW_FAILURE_PARAM}=${key}`;
}

export function parseTicket(value: string | null) {
  const match = value === null ? null : TICKET.exec(value);

  return match ? { sandbox: match[1], secret: match[2] } : undefined;
}

export function previewSocketShim(hostname: string, key: string) {
  return `(() => {
  const scope = globalThis;
  const Native = scope.WebSocket;
  const mark = Symbol.for("dolly.previewSocket");
  if (typeof Native !== "function" || Native[mark]) return;
  const host = ${JSON.stringify(hostname)};
  const marker = ${JSON.stringify(`${PREVIEW_TICKET_PARAM}=`)} + ${JSON.stringify(key)};
  const failureMarker = ${JSON.stringify(`${PREVIEW_FAILURE_PARAM}=`)} + ${JSON.stringify(key)};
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
      // At the socket's own path, so path-scoped cookies go with it as with the socket.
      request.open("POST", "http://" + host + target.pathname + target.search + (target.search ? "&" : "?") + marker, false);
      request.send();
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
    // Routed, but failed before it opened: ask whether the dev server refused or dropped it, and
    // say so without the ticket URL. Without a recorded reason the cause is unknown: the server
    // may have gone, or an ingress Worker older than the main Worker has no route for it.
    let ticket = null;
    try { ticket = new URL(answer).searchParams.get("ticket"); } catch {}
    let opened = false;
    socket.addEventListener("open", () => { opened = true; });
    socket.addEventListener("error", () => {
      if (opened) return;
      let why = "";
      try {
        const request = new XMLHttpRequest();
        request.open("POST", "http://" + host + "/?" + failureMarker, false);
        request.send(ticket);
        if (request.status === 200) why = request.responseText;
      } catch {}
      report(why
        ? "WebSocket " + asked + " failed: " + why
        : "WebSocket " + asked + " was routed to the ingress Worker but failed before it opened, and the Sandbox recorded no reason from the dev server; the dev server may have stopped, or the ingress Worker may be missing or older than this version of Dolly");
    });
    return socket;
  }
  WebSocket.prototype = Native.prototype;
  Object.setPrototypeOf(WebSocket, Native);
  Object.defineProperty(WebSocket, mark, { value: true });
  Object.defineProperty(scope, "WebSocket", { value: WebSocket, writable: true, configurable: true, enumerable: false });
})();`;
}

export class PreviewSocketIngress extends WorkerEntrypoint<Env> {
  override async fetch(request: Request) {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket")
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    const ticket = parseTicket(request.headers.get(PREVIEW_TICKET_HEADER));

    if (!ticket) return new Response("Not found", { status: 404 });
    let id: DurableObjectId;

    try {
                                                                                      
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
