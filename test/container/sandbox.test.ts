import { env, exports as entrypoints } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { Files } from "@cloudflare/sandbox";
import * as Effect from "effect/Effect";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Env as WorkerEnv } from "../../src/env";
import { workspaceConfig } from "../../src/workspace";
import type { PreviewOutbound } from "../../src/preview";
import type { PreviewSocketIngress } from "../../src/preview-socket";
import { ingress } from "../../src/ingress";
import type { SandboxOutbound } from "../../src/browser-workspace";

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {}
  }
}

const TimingLog = Schema.Struct({
  event: Schema.String,
  phase: Schema.String,
  initializationId: Schema.String,
  operation: Schema.optional(Schema.String),
  executionId: Schema.optional(Schema.String),
  elapsedMs: Schema.optional(Schema.Number),
  exitCode: Schema.optional(Schema.Number),
});

it("times real initialization steps, process launch and live-container reconnection", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  const config = workspaceConfig({ repository: "fixture/timings" }, "timings");

  try {
    await runInDurableObject(sandbox, async (instance, state) => {
      await state.storage.put("workspace", config);
      const logs: (typeof TimingLog.Type)[] = [];

      let duringStartup:
        | Promise<Awaited<ReturnType<typeof instance.diagnostics>>["initialization"]>
        | undefined;

      const logger = Logger.make((options) => {
        const parsed = Schema.decodeUnknownOption(Schema.Array(TimingLog))(options.message);

        if (Option.isSome(parsed)) {
          logs.push(...parsed.value);

          if (parsed.value.some((log) => log.operation === "total" && log.phase === "started"))
            duringStartup = instance
              .diagnostics()
              .then((diagnostics) => structuredClone(diagnostics.initialization));
        }
      });

      const result = await Effect.runPromise(
        instance["execute"]("printf timing-proof", "/workspace").pipe(
          Effect.provide(Logger.layer([logger])),
        ),
      );

      expect(result).toMatchObject({ exitCode: 0, stdout: "timing-proof" });
      expect(await duringStartup).toMatchObject({ state: "running" });
      const diagnostics = await instance.diagnostics();
      const initialization = diagnostics.initialization;

      expect(initialization).toMatchObject({
        id: expect.any(String),
        wasRunning: false,
        restoringSnapshot: false,
        state: "succeeded",
        elapsedMs: expect.any(Number),
      });

      if (!initialization) throw new Error("Missing initialization timings");

      expect(initialization.steps.map((step) => step.operation)).toEqual([
        "workspace.read",
        "workspace.snapshot.read",
        "workspace.dependencies.cleanup",
        "workspace.start",
        "workspace.restore.record",
        "workspace.network.http",
        "workspace.network.https",
        "sandbox.inactivity",
      ]);

      for (const step of initialization.steps) {
        expect(step.state).toBe("succeeded");
        expect(step.startedAt).toBeGreaterThanOrEqual(initialization.startedAt);
        expect(step.elapsedMs).toBeGreaterThanOrEqual(0);
        const events = logs.filter((log) => log.operation === step.operation);

        expect(events.map((log) => log.phase)).toEqual(["started", "succeeded"]);
        expect(events[1]?.elapsedMs).toBe(step.elapsedMs);
      }

      expect(initialization.elapsedMs).toBeGreaterThanOrEqual(
        initialization.steps.reduce((total, step) => total + (step.elapsedMs ?? 0), 0),
      );
      const execution = logs.filter((log) => log.event === "sandbox_execution");

      expect(execution.map((log) => log.phase)).toEqual([
        "started",
        "process_started",
        "completed",
      ]);
      expect(new Set(logs.map((log) => log.initializationId))).toEqual(
        new Set([initialization.id]),
      );
      expect(new Set(execution.map((log) => log.executionId)).size).toBe(1);
      expect(execution[1]?.elapsedMs).toBeGreaterThanOrEqual(0);
      expect(execution[2]?.elapsedMs).toBeGreaterThanOrEqual(execution[1]?.elapsedMs ?? 0);
      expect(execution[2]?.exitCode).toBe(0);
      const beforeWarm = structuredClone(initialization);

      // Warm commands must not replace or append to the last startup report.
      await Effect.runPromise(instance["execute"]("true", "/workspace"));
      expect((await instance.diagnostics()).initialization).toEqual(beforeWarm);

      let timedOut = false;

      try {
        await Effect.runPromise(
          instance["execute"]("sleep 120", "/workspace", 0.1).pipe(
            Effect.provide(Logger.layer([logger])),
          ),
        );
      } catch (error) {
        expect(error).toHaveProperty("_tag", "TimeoutError");
        timedOut = true;
      }

      expect(timedOut).toBe(true);
      expect(logs.at(-1)).toMatchObject({
        event: "sandbox_execution",
        phase: "failed",
        elapsedMs: expect.any(Number),
      });
      expect(logs.at(-1)?.elapsedMs).toBeGreaterThanOrEqual(100);
    });

    await evictDurableObject(sandbox);
    await runInDurableObject(sandbox, async (instance) => {
      await Effect.runPromise(instance["execute"]("true", "/workspace"));
      const initialization = (await instance.diagnostics()).initialization;

      expect(initialization).toMatchObject({ wasRunning: true, state: "succeeded" });
      expect(initialization?.steps.map((step) => step.operation)).toEqual([
        "workspace.read",
        "workspace.snapshot.read",
        "workspace.network.http",
        "workspace.network.https",
        "workspace.setup.read",
        "workspace.restore.probe",
        "sandbox.inactivity",
      ]);
    });
  } finally {
    await sandbox.restart();
  }
});

it("privately previews without an image-provided runtime directory and preserves workspace files", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());

  try {
    await sandbox.run("printf preserved > /workspace/preview-proof.txt");
    // Older/restored containers need not have the current image's runtime directory.
    await runInDurableObject(sandbox, async (_, state) => {
      if (!state.container) throw new Error("Missing test container");
      await new Files(state.container).remove("/run/sandbox", {
        recursive: true,
        force: true,
        user: "0:0",
      });
    });
    expect(await sandbox.run("test ! -e /run/sandbox")).toMatchObject({ exitCode: 0 });
    await sandbox.previewStart(
      `node -e 'require("http").createServer((req,res)=>res.end("preview:"+req.url)).listen(3000,"0.0.0.0")'`,
      3000,
    );
    expect(await sandbox.previewStatus()).toMatchObject({ running: true, port: 3000 });
    const { token } = await sandbox.previewCapability();
    expect(
      (await sandbox.previewFetch(new Request("http://private.test/hello"), "wrong")).status,
    ).toBe(404);
    expect(
      await (
        await sandbox.previewFetch(new Request("http://private.test/hello?a=1"), token)
      ).text(),
    ).toBe("preview:/hello?a=1");
    expect(await sandbox.previewStart("sleep 60", 3001)).toEqual({
      ok: false,
      code: "preview_running",
      message: "A preview is already running; stop it first",
    });
    await sandbox.previewStop();
    expect((await sandbox.previewFetch(new Request("http://private.test/"), token)).status).toBe(
      404,
    );
    expect(await sandbox.readFile("/workspace/preview-proof.txt")).toBe("preserved");
    // The port is released, so a new preview can reuse it.
    await sandbox.previewStart(
      `node -e 'require("http").createServer((req,res)=>res.end("again")).listen(3000,"0.0.0.0")'`,
      3000,
    );
    expect((await sandbox.previewCapability()).token).not.toBe(token);
    expect((await sandbox.previewFetch(new Request("http://private.test/"), token)).status).toBe(
      404,
    );
  } finally {
    await sandbox.previewStop();
    await sandbox.restart();
  }
});

/**
 * A dependency-free HTTP and WebSocket server: answers each request with its path, the Host,
 * Origin and Referer it saw and its cookies; /login sets cookies a secure origin would need.
 */
const WEBSOCKET_SERVER = `node -e '
const http = require("http"), crypto = require("crypto");
const seen = (prefix, req) => prefix + req.url + " host:" + req.headers.host + " origin:" + (req.headers.origin || "none") + " referer:" + (req.headers.referer || "none") + " cookie:" + (req.headers.cookie || "none");
const server = http.createServer((req, res) => {
  if (req.url === "/login") res.setHeader("Set-Cookie", ["__Host-session=abc; Path=/; Secure; HttpOnly; SameSite=Lax", "theme=dark; Domain=localhost; Secure; SameSite=None"]);
  res.end(seen("http:", req));
});
server.on("upgrade", (req, socket) => {
  const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n");
  const text = Buffer.from(seen("ws:", req));
  socket.write(Buffer.concat([Buffer.from(text.length < 126 ? [0x81, text.length] : [0x81, 126, text.length >> 8, text.length & 255]), text]));
});
server.listen(3000, "0.0.0.0");
'`;

async function firstMessage(response: Response) {
  const socket = response.webSocket;

  if (!socket) throw new Error(`Expected a WebSocket, got HTTP ${response.status}`);

  const message = new Promise<string>((resolve, reject) => {
    socket.addEventListener("message", (event) => resolve(String(event.data)));
    socket.addEventListener("close", () => reject(new Error("closed before a message")));
  });

  socket.accept();

  try {
    return await message;
  } finally {
    socket.close();
  }
}

// Browser Run never sends a page's upgrade to PreviewOutbound (outboundByHost carries HTTP only),
// so a real page's WebSockets take the ingress ticket route tested below; this covers the
// Sandbox's own upgrade handling, which that route shares, and the brokered browser's host.
it("carries a page's WebSocket upgrades, same-origin headers and cookies to the dev server with the preview's access checks", async () => {
  const name = crypto.randomUUID();
  const sandbox = env.SANDBOX.getByName(name);

  // SAFETY: src/index.ts exports both outbound entrypoints.
  const loopback = entrypoints as Cloudflare.Exports & {
    PreviewOutbound: LoopbackForExport<typeof PreviewOutbound>;
    SandboxOutbound: LoopbackForExport<typeof SandboxOutbound>;
  };

  const page = (origin: string, headers: Record<string, string> = {}) => ({
    Origin: origin,
    Referer: `${origin}/sessions/1`,
    Cookie: "dolly-host--session=abc; theme=dark",
    Authorization: "Bearer app-secret",
    ...headers,
  });

  const upgrade = (url: string, headers: Record<string, string> = {}) =>
    new Request(url, { headers: { Upgrade: "websocket", ...headers } });

  try {
    await sandbox.previewStart(WEBSOCKET_SERVER, 3000);
    const { token } = await sandbox.previewCapability();
    const hostname = "preview-websocket.test";
    const own = `http://${hostname}`;

    const outbound = (token: string) =>
      loopback.PreviewOutbound({ props: { sandboxId: name, token, hostname } });

    // The dev server's Secure and __Host- cookies come back in a form the http origin keeps.
    const login = await outbound(token).fetch(`${own}/login`);
    expect(login.headers.getSetCookie()).toEqual([
      "dolly-host--session=abc; Path=/; HttpOnly; SameSite=Lax",
      "theme=dark; SameSite=Lax",
    ]);

    // A real upgrade reached the server, with the page's own Origin matching the Host it saw
    // and the preview's cookies under the names the server set, but no other credentials.
    const live = await outbound(token).fetch(upgrade(`${own}/api/events?x=1`, page(own)));
    expect(live.status).toBe(101);
    expect(await firstMessage(live)).toBe(
      "ws:/api/events?x=1 host:localhost origin:http://localhost referer:http://localhost/sessions/1 cookie:__Host-session=abc; theme=dark",
    );
    expect(await (await outbound(token).fetch(`${own}/page`, { headers: page(own) })).text()).toBe(
      "http:/page host:localhost origin:http://localhost referer:http://localhost/sessions/1 cookie:__Host-session=abc; theme=dark",
    );
    // Another origin is passed through untouched, so the server can still refuse it.
    expect(
      await firstMessage(
        await outbound(token).fetch(
          upgrade(`${own}/ws`, { Origin: "http://evil.test", Referer: "http://evil.test/" }),
        ),
      ),
    ).toBe("ws:/ws host:localhost origin:http://evil.test referer:http://evil.test/ cookie:none");
    // The same checks as HTTP: a wrong token or host gets nothing.
    expect((await outbound("forged").fetch(upgrade(`${own}/ws`))).status).toBe(404);
    expect((await outbound(token).fetch(upgrade("http://other.test/ws"))).status).toBe(404);

    // The brokered browser's sandbox host carries upgrades, origins and cookies too.
    const browser = loopback.SandboxOutbound({
      props: { sandbox: sandbox.id.toString(), port: 3000 },
    });

    expect(
      await firstMessage(
        await browser.fetch(
          upgrade("http://sandbox.workspace/socket", page("http://sandbox.workspace")),
        ),
      ),
    ).toBe(
      "ws:/socket host:localhost origin:http://localhost referer:http://localhost/sessions/1 cookie:__Host-session=abc; theme=dark",
    );
    expect((await browser.fetch("http://sandbox.workspace/login")).headers.getSetCookie()).toEqual([
      "dolly-host--session=abc; Path=/; HttpOnly; SameSite=Lax",
      "theme=dark; SameSite=Lax",
    ]);

    await sandbox.previewStop();
    expect((await outbound(token).fetch(upgrade(`${own}/ws`))).status).toBe(404);
  } finally {
    await sandbox.previewStop();
    await sandbox.restart();
  }
});

/**
 * A dependency-free WebSocket echo server for the port given as its argument: its first message
 * says what the upgrade saw, including any proxy or CDN header (`edge:`); it echoes text as
 * `echo:<text>` and binary as is, closes with code N when sent `close:N`, and echoes a client's
 * close code. Like the Cloudflare Vite plugin, it takes its own origin's scheme from
 * X-Forwarded-Proto and refuses (403) an upgrade whose Origin is not that origin; it drops an
 * upgrade to /drop without answering.
 */
const ECHO_SERVER = `
const http = require("http"), crypto = require("crypto");
const port = Number(process.argv[2]);
const frame = (opcode, payload) => Buffer.concat([
  Buffer.from(payload.length < 126 ? [0x80 | opcode, payload.length] : [0x80 | opcode, 126, payload.length >> 8, payload.length & 255]),
  payload,
]);
const server = http.createServer((req, res) => res.end("http:" + req.url + " port:" + port));
server.on("upgrade", (req, socket) => {
  if (req.url === "/drop") return socket.destroy();
  const own = (req.headers["x-forwarded-proto"] || "http") + "://" + req.headers.host;
  if (req.headers.origin && req.headers.origin !== own)
    return socket.end("HTTP/1.1 403 Forbidden\\r\\nContent-Length: 0\\r\\nConnection: close\\r\\n\\r\\n");
  const edge = Object.keys(req.headers).filter((name) => /^(cf-|x-forwarded-|forwarded$|via$|x-real-ip$|true-client-ip$|cdn-loop$)/.test(name));
  const accept = crypto.createHash("sha1").update(req.headers["sec-websocket-key"] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
  const asked = req.headers["sec-websocket-protocol"];
  const protocol = asked ? "Sec-WebSocket-Protocol: " + asked.split(",")[0].trim() + "\\r\\n" : "";
  socket.write("HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n" + protocol + "\\r\\n");
  socket.write(frame(1, Buffer.from("ws:" + req.url + " host:" + req.headers.host + " origin:" + (req.headers.origin || "none") + " cookie:" + (req.headers.cookie || "none") + " protocol:" + (asked || "none") + " edge:" + (edge.join(",") || "none") + " port:" + port)));
  let buffer = Buffer.alloc(0);
  socket.on("error", () => {});
  socket.on("data", (data) => {
    buffer = Buffer.concat([buffer, data]);
    while (buffer.length >= 2) {
      const opcode = buffer[0] & 15, masked = buffer[1] & 128;
      let length = buffer[1] & 127, offset = 2;
      if (length === 127) return socket.destroy();
      if (length === 126) { if (buffer.length < 4) return; length = buffer.readUInt16BE(2); offset = 4; }
      const mask = masked ? buffer.subarray(offset, offset + 4) : undefined;
      offset += masked ? 4 : 0;
      if (buffer.length < offset + length) return;
      const payload = Buffer.from(buffer.subarray(offset, offset + length));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      buffer = buffer.subarray(offset + length);
      const text = payload.toString(), close = /^close:(\\d+)$/.exec(text);
      if (opcode === 1 && close) {
        const code = Buffer.alloc(2);
        code.writeUInt16BE(Number(close[1]));
        return socket.end(frame(8, Buffer.concat([code, Buffer.from("server")])));
      }
      if (opcode === 1) socket.write(frame(1, Buffer.from("echo:" + text)));
      else if (opcode === 2) socket.write(frame(2, payload));
      else if (opcode === 8) return socket.end(frame(8, payload));
      else if (opcode === 9) socket.write(frame(10, payload));
    }
  });
});
server.listen(port, "0.0.0.0");
`;

/** A live WebSocket's messages in order, as text or bytes, and how it closed. */
function openSocket(response: Response) {
  const socket = response.webSocket;

  if (!socket) throw new Error(`Expected a WebSocket, got HTTP ${response.status}`);
  const messages: (string | number[])[] = [];
  const waiting: (() => void)[] = [];
  const closed = Promise.withResolvers<{ code: number; reason: string }>();

  // Blobs are read asynchronously, so chain the reads to keep messages in order.
  let received = Promise.resolve();

  socket.addEventListener("message", (event) => {
    const data: unknown = event.data;

    received = received.then(async () => {
      if (data instanceof Blob) messages.push([...new Uint8Array(await data.arrayBuffer())]);
      else if (data instanceof ArrayBuffer) messages.push([...new Uint8Array(data)]);
      else messages.push(String(data));
      waiting.splice(0).forEach((wake) => wake());
    });
  });
  socket.addEventListener("close", (event) => closed.resolve(event));
  // Binary messages arrive as Blobs by default; read them as bytes.
  socket.binaryType = "arraybuffer";
  socket.accept();

  return {
    socket,
    closed: closed.promise,
    async next() {
      while (!messages.length) await new Promise<void>((resolve) => waiting.push(resolve));

      return messages.shift();
    },
  };
}

it("carries a preview page's WebSockets through a single-use ingress ticket, both ways, only to a live preview's port", async () => {
  const name = crypto.randomUUID();
  const sandbox = env.SANDBOX.getByName(name);

  // SAFETY: src/index.ts exports both entrypoints.
  const loopback = entrypoints as Cloudflare.Exports & {
    PreviewOutbound: LoopbackForExport<typeof PreviewOutbound>;
    PreviewSocketIngress: LoopbackForExport<typeof PreviewSocketIngress>;
  };

  const hostname = "preview-sockets.test";
  const own = `http://${hostname}`;
  const socketKey = "key-test";

  const marked = (path: string, key = socketKey) =>
    `${own}${path}${path.includes("?") ? "&" : "?"}__dolly_preview_socket=${key}`;

  const outbound = (token: string, socketOrigin: string | undefined = "wss://ingress.test") =>
    loopback.PreviewOutbound({
      props: { sandboxId: name, token, hostname, socketKey, socketOrigin },
    });

  // What the shim does: POST at the WebSocket's own path, marked with this screenshot's key, so
  // the browser attaches the cookies it would send with the socket.
  const ticket = (token: string, path: string, socketOrigin?: string) =>
    outbound(token, socketOrigin).fetch(marked(path), {
      method: "POST",
      headers: { Cookie: "dolly-host--session=abc; theme=dark", Origin: own },
    });

  // What the browser then does: open the ticket's URL on the public ingress Worker. Its own
  // cookies for that host, and any capability header it forges, must not reach the sandbox;
  // nor must the headers Cloudflare's edge adds on the way to wss://ingress, or the dev server
  // would take its origin to be https://localhost and refuse the page's http://localhost.
  const connect = (url: string, headers: Record<string, string> = {}) =>
    ingress.request(
      url.replace(/^wss:/, "https:"),
      {
        headers: {
          Upgrade: "websocket",
          Origin: own,
          Cookie: "ingress=1",
          "Sec-WebSocket-Protocol": "chat, other",
          "X-Forwarded-Proto": "https",
          "X-Forwarded-For": "203.0.113.7",
          "X-Forwarded-Host": "ingress.test",
          Forwarded: "for=203.0.113.7;proto=https",
          "X-Real-IP": "203.0.113.7",
          "True-Client-IP": "203.0.113.7",
          "CF-Visitor": '{"scheme":"https"}',
          "CF-Ray": "8f0000000000000-SYD",
          "CF-Connecting-IP": "203.0.113.7",
          "CF-IPCountry": "AU",
          "CDN-Loop": "cloudflare",
          ...headers,
        },
      },
      { PREVIEWS: { fetch: (request: Request) => loopback.PreviewSocketIngress.fetch(request) } },
    );

  try {
    await sandbox.writeFile("/workspace/echo.js", ECHO_SERVER);
    // Another server in the same container: no preview WebSocket may reach it.
    await sandbox.run("setsid node /workspace/echo.js 3001 > /dev/null 2>&1 < /dev/null &");
    await sandbox.previewStart("node /workspace/echo.js 3000", 3000);
    const { token } = await sandbox.previewCapability();

    const minted = await ticket(token, "/api/events?x=1");
    expect(minted.status).toBe(200);
    const url = await minted.text();
    expect(url).toMatch(/^wss:\/\/ingress\.test\/preview\/socket\?ticket=[0-9a-f]{64}\.[\w-]{43}$/);

    const upgraded = await connect(url, {
      "X-Dolly-Browser-Port": "3001",
      "X-Dolly-Preview-Token": token,
    });

    // The server's chosen subprotocol reaches the browser (Vite's HMR client requires it).
    expect(upgraded.headers.get("Sec-WebSocket-Protocol")).toBe("chat");
    const live = openSocket(upgraded);

    // The preview's port, with the page's own Origin matching the Host the server saw (so its
    // X-Forwarded-Proto guard passed), the cookies the page sent to its own origin under the
    // names the server set, the subprotocols it asked for, and none of the edge's headers.
    expect(await live.next()).toBe(
      "ws:/api/events?x=1 host:localhost origin:http://localhost cookie:__Host-session=abc; theme=dark protocol:chat, other edge:none port:3000",
    );
    live.socket.send("ping");
    expect(await live.next()).toBe("echo:ping");
    live.socket.send(new Uint8Array([0, 1, 2, 255]));
    expect(await live.next()).toEqual([0, 1, 2, 255]);
    // The server's close code reaches the page.
    live.socket.send("close:4123");
    expect(await live.closed).toMatchObject({ code: 4123, reason: "server" });

    // And the page's close code reaches the server, which echoes it back.
    const second = openSocket(await connect(await (await ticket(token, "/second")).text()));
    expect(await second.next()).toMatch(/^ws:\/second .* port:3000$/);
    second.socket.close(4321, "bye");
    expect(await second.closed).toMatchObject({ code: 4321, reason: "bye" });

    // When the dev server refuses an upgrade or drops it unanswered, the shim's question gets
    // the reason, once, instead of blaming the ingress Worker.
    const why = (url: string) =>
      outbound(token).fetch(`${own}/?__dolly_preview_socket_failure=${socketKey}`, {
        method: "POST",
        body: new URL(url).searchParams.get("ticket"),
      });

    const foreign = await (await ticket(token, "/foreign")).text();
    expect((await connect(foreign, { Origin: "http://evil.test" })).status).toBe(403);
    expect(await (await why(foreign)).text()).toBe(
      "the dev server refused the WebSocket upgrade (HTTP 403)",
    );
    expect((await why(foreign)).status).toBe(404);
    const drop = await (await ticket(token, "/drop")).text();
    expect((await connect(drop)).status).toBe(502);
    expect(await (await why(drop)).text()).toBe(
      "the dev server closed the connection without answering the WebSocket upgrade",
    );
    // An opened WebSocket, or one whose ticket never reached the Sandbox, has no reason.
    expect((await why(url)).status).toBe(404);
    expect((await why(await (await ticket(token, "/never")).text())).status).toBe(404);

    // A ticket opens one WebSocket; a wrong, forged or missing one opens none.
    expect((await connect(url)).status).toBe(404);
    const secret = /\.([\w-]{43})$/.exec(url)?.[1] ?? "";
    expect((await connect(url.replace(secret, "A".repeat(43)))).status).toBe(404);
    expect(
      (await connect(url.replace(/ticket=[0-9a-f]{64}/, `ticket=${"0".repeat(64)}`))).status,
    ).toBe(404);
    expect((await connect("wss://ingress.test/preview/socket")).status).toBe(404);
    expect(
      (await connect("wss://ingress.test/preview/socket", { "X-Dolly-Browser-Port": "3001" }))
        .status,
    ).toBe(404);

    // An expired ticket opens nothing either.
    const stale = await (await ticket(token, "/stale")).text();

    await runInDurableObject(sandbox, (instance) => {
      for (const entry of instance["preview"]?.tickets.values() ?? []) entry.expiresAt = 0;
    });
    expect((await connect(stale)).status).toBe(404);

    // Tickets are only for the preview origin's own paths, from this preview's capability.
    expect((await ticket(token, "//localhost:3001/")).status).toBe(400);
    // Without this screenshot's key, a request is the page's own and goes to the dev server.
    expect(
      await (await outbound(token).fetch(marked("/ws", "wrong"), { method: "POST" })).text(),
    ).toBe("http:/ws?__dolly_preview_socket=wrong port:3000");
    expect((await ticket("forged", "/ws")).status).toBe(404);
    expect((await outbound(token).fetch(marked("/ws"), { method: "GET" })).status).toBe(405);
    // Without an ingress URL, the shim is told why.
    const unset = await ticket(token, "/ws", "");
    expect(unset.status).toBe(503);
    expect(await unset.text()).toContain("ingress URL");

    // Stopping the preview revokes unused tickets and refuses new ones.
    const unused = await (await ticket(token, "/unused")).text();
    await sandbox.previewStop();
    expect((await connect(unused)).status).toBe(404);
    expect((await ticket(token, "/ws")).status).toBe(404);
  } finally {
    await sandbox.previewStop();
    await sandbox.restart();
  }
});

it("stops failed preview commands and retains bounded failure logs", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());

  try {
    // Bash-only syntax: preview commands run in bash, like shell commands.
    const failure = await sandbox.previewStart(
      'a=(deliberate preview failure); IFS=-; echo "${a[*]}"; exit 1',
      3000,
    );

    // Guidance, not a thrown error: the command is the agent's to fix (guidance.ts). It carries
    // the log tail, so the agent need not call status to see why.
    expect(failure).toMatchObject({
      ok: false,
      code: "dev_server_exited",
      message: expect.stringContaining("Dev server exited before it answered on port 3000"),
    });
    expect(JSON.stringify(failure)).toContain("deliberate-preview-failure");
    expect(await sandbox.previewStatus()).toMatchObject({
      running: false,
      logs: expect.stringContaining("deliberate-preview-failure"),
      message: expect.stringContaining("The last preview start on port 3000 failed at"),
    });

    // The current supervisor bounds the file itself, but status must also handle a longer
    // on-disk log, including one left behind by an older server after it exited.
    const written = await sandbox.run(
      "printf 'startup%65536sBearer fixture-only\\nlast error' '' > /workspace/.dolly-preview/preview.log",
    );

    expect(written.exitCode).toBe(0);
    const { logs } = await sandbox.previewStatus();
    expect(logs).not.toContain("startup");
    expect(logs).toContain("bytes omitted]");
    expect(logs.endsWith("Bearer [redacted]\nlast error")).toBe(true);
  } finally {
    await sandbox.restart();
  }
});

it("leaves a slow dev server starting, and screenshot capability waits for it", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());

  try {
    // Slower than start's 30-second wait, like a large monorepo's first compile.
    const started = await sandbox.previewStart(
      `echo compiling; sleep 40; node -e 'require("http").createServer((req,res)=>res.end("slow")).listen(3000,"0.0.0.0")'`,
      3000,
    );

    expect(started).toMatchObject({
      ready: false,
      state: "starting",
      port: 3000,
      message: expect.stringContaining("left starting"),
      logTail: expect.stringContaining("compiling"),
    });
    expect(await sandbox.previewStatus()).toMatchObject({
      running: true,
      ready: false,
      state: "starting",
    });
    const { token } = await sandbox.previewCapability();
    expect(await sandbox.previewStatus()).toMatchObject({ running: true, ready: true });
    expect(
      await (await sandbox.previewFetch(new Request("http://private.test/"), token)).text(),
    ).toBe("slow");
  } finally {
    await sandbox.previewStop();
    await sandbox.restart();
  }
});

it("enforces preview supervisor TTL and bounds logs independently of the Durable Object", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());

  try {
    const result = await sandbox.run(
      `DOLLY_COMMAND="python3 -c 'import time; print(\\"x\\"*40000, flush=True); time.sleep(60)'" python3 /usr/local/lib/dolly-preview.py 1 /run/sandbox/ttl.log; wc -c < /run/sandbox/ttl.log`,
    );

    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("32768");
  } finally {
    await sandbox.restart();
  }
});

it("executes commands and uses Sandbox 1.0 Files in isolated containers", async () => {
  const first = env.SANDBOX.getByName(crypto.randomUUID());
  expect(await first.run("printf 'sandbox proof' > proof.txt; cat proof.txt")).toMatchObject({
    stdout: "sandbox proof",
    exitCode: 0,
  });
  expect(await first.readFile("/workspace/proof.txt")).toBe("sandbox proof");
  expect(await first.run("exit 7")).toMatchObject({ exitCode: 7 });
  const environment = await first.run("env; id -u");
  expect(environment.stdout).not.toContain("API_TOKEN");
  expect(environment.stdout).not.toContain("OPENAI");
  expect(environment.stdout).toContain("1000");
  expect(await first.run("test -w /run/sandbox && test -x /run/sandbox")).toMatchObject({
    exitCode: 0,
  });
  const second = env.SANDBOX.getByName(crypto.randomUUID());
  expect(await second.run("test ! -e /workspace/proof.txt")).toMatchObject({ exitCode: 0 });
});

it("keeps a live container alive for a running turn without ever starting one", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());

  try {
    expect(await sandbox.keepAlive()).toBe(false);
    expect(await sandbox.diagnostics()).toMatchObject({ running: false });
    expect(await sandbox.run("printf live")).toMatchObject({ stdout: "live", exitCode: 0 });
    expect(await sandbox.keepAlive()).toBe(true);
    // A second call within the interval is a no-op, and the container keeps working.
    expect(await sandbox.keepAlive()).toBe(true);
    expect(await sandbox.run("printf still")).toMatchObject({ stdout: "still", exitCode: 0 });
  } finally {
    await sandbox.restart();
  }
});

it("runs commands with bash, keeps the command out of argv and preserves exits and timeouts", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());

  try {
    expect(
      await sandbox.run(
        [
          "a=(x y z); echo ${#a[@]} ${a[1]}",
          "x=banana; echo ${x//a/o}",
          "false | true; echo ${PIPESTATUS[0]}",
          "echo pre{a,b}post",
        ].join("\n"),
      ),
    ).toMatchObject({ exitCode: 0, stdout: "3 y\nbonono\n1\npreapost prebpost\n", stderr: "" });
    // Exit codes, stderr and the login shell's `exit` stay exactly as before.
    expect(await sandbox.run("printf out; printf err >&2; exit 3")).toMatchObject({
      exitCode: 3,
      stdout: "out",
      stderr: "err",
    });
    expect(await sandbox.run("kill -TERM $$")).toMatchObject({ exitCode: 143 });
    expect(await sandbox.run("pwd")).toMatchObject({ stdout: "/workspace\n" });
    const marker = `dolly-marker-${crypto.randomUUID()}`;
    // The command used to be in the wrapper's argv, so this loop killed the wrapper (exit 143).
    expect(
      await sandbox.run(
        `pgrep -af "${marker}" && exit 9
for p in $(pgrep -f "${marker}"); do kill $p; done
grep -l "[d]${marker.slice(1)}" /proc/[0-9]*/cmdline 2>/dev/null && exit 8
test -z "\${DOLLY_COMMAND+set}" || exit 7
echo survived`,
      ),
    ).toMatchObject({ exitCode: 0, stdout: "survived\n" });
    expect(await sandbox.run("echo early; sleep 120", {}, { timeout: 1 })).toMatchObject({
      exitCode: 124,
      timedOut: true,
      stdout: "early\n",
    });
  } finally {
    await sandbox.restart();
  }
});

it("moves a shell command to the background at its timeout, lets other tools run and reports how it ended", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());

  const until = async (id: string, state: string) => {
    for (let tries = 0; tries < 60; tries++) {
      const status = await sandbox.shellJobStatus(id);

      if (status.state === state) return status;
      await scheduler.wait(500);
    }

    throw new Error(`${id} never reached ${state}`);
  };

  try {
    // A command that finishes in time is an ordinary result, with no job left behind.
    expect(await sandbox.shell("printf out; printf err >&2; exit 3")).toMatchObject({
      exitCode: 3,
      stdout: "out",
      stderr: "err",
    });

    // One that doesn't moves to the background, its output so far in the result.
    const moved = await sandbox.shell(
      "echo early; touch go-wait; while [ -e go-wait ]; do sleep 0.2; done; echo late; exit 4",
      {},
      { timeout: 2 },
    );

    expect(moved).toMatchObject({ exitCode: null, stdout: "early\n" });

    if (!("background" in moved)) throw new Error("Expected a background job");
    expect(moved.background.movedAfterSeconds).toBe(2);

    // The sandbox is free meanwhile: this command releases the one still running.
    expect(await sandbox.run("rm go-wait && printf free")).toMatchObject({ stdout: "free" });
    expect(await until(moved.background.id, "exited")).toMatchObject({
      exitCode: 4,
      stdout: "early\nlate\n",
    });
    expect(await sandbox.run(`cat ${moved.background.outputFiles.stdout}`)).toMatchObject({
      stdout: "early\nlate\n",
    });

    // background: true returns at once; stop ends it and says so.
    const started = await sandbox.shell("sleep 100", {}, { background: true });

    if (!("background" in started)) throw new Error("Expected a background job");
    expect(await sandbox.shellJobStatus(started.background.id)).toMatchObject({ state: "running" });
    // A recreated Durable Object still follows jobs in the container that outlived it. Eviction
    // waits on the job's process handle, so reset the in-memory state a fresh instance starts with.
    await runInDurableObject(sandbox, (instance) => {
      Object.assign(instance, { initialized: false, prepared: false });
      instance["jobProcesses"].clear();
    });
    expect(await sandbox.shellJobStatus(started.background.id)).toMatchObject({ state: "running" });
    expect(await sandbox.shellJobs()).toMatchObject({
      jobs: [
        { id: started.background.id, command: "sleep 100", state: "running" },
        { id: moved.background.id, state: "exited", exitCode: 4 },
      ],
    });
    expect(await sandbox.shellJobStop(started.background.id)).toMatchObject({
      state: "exited",
      stopped: true,
    });
    expect(await sandbox.shellJobStatus("job-missing")).toMatchObject({ state: "unknown" });

    // A restart takes running jobs with it: they report as lost, not running forever.
    const doomed = await sandbox.shell("sleep 100", {}, { background: true });

    if (!("background" in doomed)) throw new Error("Expected a background job");
    await sandbox.restart();
    expect(await sandbox.shellJobStatus(doomed.background.id)).toMatchObject({ state: "lost" });
  } finally {
    await sandbox.restart();
  }
});

it("writes and edits files through Sandbox Files with line diff stats and clear failures", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());

  try {
    expect(await sandbox.writeFile("/workspace/notes/new/todo.md", "one\ntwo\nthree\n")).toEqual({
      change: { path: "/workspace/notes/new/todo.md", created: true, added: 3, removed: 0 },
    });
    expect(await sandbox.run("stat -c %U notes/new/todo.md; cat notes/new/todo.md")).toMatchObject({
      stdout: "node\none\ntwo\nthree\n",
      exitCode: 0,
    });
    expect(
      await sandbox.writeFile("/workspace/notes/new/todo.md", "one\n2\nthree\nfour\n"),
    ).toEqual({
      change: { path: "/workspace/notes/new/todo.md", created: false, added: 2, removed: 1 },
    });
    expect(
      await sandbox.editFile("/workspace/notes/new/todo.md", {
        old_string: "2\nthree\n",
        new_string: "two\n",
      }),
    ).toEqual({
      change: { path: "/workspace/notes/new/todo.md", replacements: 1, added: 1, removed: 2 },
    });
    expect(await sandbox.readFile("/workspace/notes/new/todo.md")).toBe("one\ntwo\nfour\n");

    await sandbox.writeFile("/workspace/repeat.txt", "x = 1\nx = 1\n");
    expect(
      await sandbox.editFile("/workspace/repeat.txt", { old_string: "x = 1", new_string: "x = 2" }),
    ).toEqual({
      refused: expect.stringContaining("old_string matches 2 places in /workspace/repeat.txt"),
    });
    expect(
      await sandbox.editFile("/workspace/repeat.txt", { old_string: "y", new_string: "z" }),
    ).toEqual({
      refused: expect.stringContaining("old_string was not found in /workspace/repeat.txt"),
    });
    expect(
      await sandbox.editFile("/workspace/missing.txt", { old_string: "a", new_string: "b" }),
    ).toEqual({ refused: "/workspace/missing.txt does not exist; use write_file to create it" });
    expect(
      await sandbox.editFile("/workspace/notes", { old_string: "a", new_string: "b" }),
    ).toEqual({
      refused: expect.stringContaining("/workspace/notes is a directory, not a regular file"),
    });
    expect(await sandbox.readFile("/workspace/repeat.txt")).toBe("x = 1\nx = 1\n");
    expect(
      await sandbox.editFile("/workspace/repeat.txt", {
        old_string: "x = 1",
        new_string: "x = 2",
        replace_all: true,
      }),
    ).toEqual({ change: { path: "/workspace/repeat.txt", replacements: 2, added: 2, removed: 2 } });

    expect(await sandbox.run("printf '\\377\\376' > binary.bin")).toMatchObject({ exitCode: 0 });
    expect(
      await sandbox.editFile("/workspace/binary.bin", { old_string: "a", new_string: "b" }),
    ).toEqual({ refused: expect.stringContaining("/workspace/binary.bin is not UTF-8 text") });
  } finally {
    await sandbox.restart();
  }
});

it("keeps repository-less workspaces ephemeral", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());

  try {
    expect(await sandbox.run("printf ephemeral > local.txt")).toMatchObject({ exitCode: 0 });
    expect(await sandbox.readFile("/workspace/local.txt")).toBe("ephemeral");
    await sandbox.restart();
    expect(await sandbox.diagnostics()).toMatchObject({ running: false });
    expect(await sandbox.run("test ! -e local.txt")).toMatchObject({ exitCode: 0 });
  } finally {
    await sandbox.restart();
  }
});

it("fails closed on a missing saved snapshot rather than cloning over lost work", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());
  const config = workspaceConfig({ repository: "owner/project" }, "snapshot-fixture");
  const id = "missing-native-snapshot";
  await runInDurableObject(sandbox, async (_, state) => {
    await state.storage.put("workspace", config);
    await state.storage.put("snapshot:checkpoint", { id });
  });
  let failure: unknown;

  try {
    await sandbox.prepare(config);
  } catch (error) {
    failure = error;
  }

  expect(String(failure)).toContain(id);
  expect(await sandbox.diagnostics()).toMatchObject({ running: false });
  const initialization = (await sandbox.diagnostics()).initialization;

  expect(initialization).toMatchObject({
    state: "failed",
    restoringSnapshot: true,
    elapsedMs: expect.any(Number),
  });
  expect(initialization?.steps).toContainEqual(
    expect.objectContaining({
      operation: "workspace.restore.probe",
      state: "failed",
      elapsedMs: expect.any(Number),
    }),
  );
  await runInDurableObject(sandbox, async (_, state) => {
    expect(await state.storage.get("snapshot:checkpoint")).toEqual({ id });
  });
});

it("timeout kills command descendants, reaps them, and leaves detached services running", async () => {
  const sandbox = env.SANDBOX.getByName(crypto.randomUUID());

  try {
    await runInDurableObject(sandbox, async (instance) => {
      // Exercise the real executor with a short deadline, not a mocked timeout.
      const runtime: object = instance;

      // SAFETY: runInDurableObject supplies Sandbox; execute is TS-private, not a JS #private field.
      const executor = runtime as {
        execute(command: string, cwd: string, timeout: number): Effect.Effect<unknown, unknown>;
      };

      let failure: unknown;

      try {
        await Effect.runPromise(
          executor.execute(
            `setsid sleep 120 >/dev/null 2>&1 </dev/null &
echo $! > detached.pid
python3 -c 'import os,signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); open("child.pid", "w").write(str(os.getpid())); time.sleep(120)' &
wait`,
            "/workspace",
            2,
          ),
        );
      } catch (error) {
        failure = error;
      }

      expect(failure).toHaveProperty("_tag", "TimeoutError");
    });
    await expect
      .poll(
        async () =>
          (await sandbox.run('test ! -e /proc/$(cat child.pid) && kill -0 "$(cat detached.pid)"'))
            .exitCode,
        { timeout: 5000 },
      )
      .toBe(0);
  } finally {
    await sandbox.restart();
  }
});
