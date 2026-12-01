import { createExecutionContext, env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";
import { ingress } from "../src/ingress";
import type { PreviewOutbound } from "../src/preview";
import {
  isFailureRequest,
  PREVIEW_FAILURE_PARAM,
  PREVIEW_TICKET_HEADER,
  PREVIEW_TICKET_PARAM,
  PreviewSocketIngress,
  previewSocketOrigin,
  ticketRequestPath,
} from "../src/preview-socket";

it("forwards a preview WebSocket's ticket from the query to a header, so neither Worker logs it", async () => {
  const forwarded: Request[] = [];

  const previews = {
    fetch: async (request: Request) => {
      forwarded.push(request);

      return new Response("forwarded");
    },
  };

  const open = (path: string, headers: Record<string, string> = { Upgrade: "websocket" }) =>
    ingress.request(`https://ingress${path}`, { headers }, { PREVIEWS: previews });

  expect(await (await open("/preview/socket?ticket=abc.def")).text()).toBe("forwarded");
  expect(forwarded[0].url).toBe("https://ingress/preview/socket");
  expect(forwarded[0].headers.get(PREVIEW_TICKET_HEADER)).toBe("abc.def");

  // Without a ticket or an upgrade there is nothing here.
  expect((await open("/preview/socket")).status).toBe(404);
  expect((await open("/preview/socket?ticket=abc.def", {})).status).toBe(404);
  expect(forwarded).toHaveLength(1);
});

it("refuses public preview WebSockets without a well-formed ticket for this namespace", async () => {
  const entry = new PreviewSocketIngress(createExecutionContext(), env);

  const open = (ticket: string | undefined, upgrade = true) =>
    entry.fetch(
      new Request("https://ingress/preview/socket", {
        headers: {
          ...(upgrade && { Upgrade: "websocket" }),
          ...(ticket !== undefined && { [PREVIEW_TICKET_HEADER]: ticket }),
        },
      }),
    );

  const secret = "A".repeat(43);
  expect((await open(`${"a".repeat(64)}.${secret}`, false)).status).toBe(426);
  expect((await open(undefined)).status).toBe(404);
  expect((await open(`${"a".repeat(64)}.short`)).status).toBe(404);
  expect((await open(`sandbox-name.${secret}`)).status).toBe(404);
  // A well-formed id this namespace never issued wakes no Durable Object.
  expect((await open(`${"0".repeat(64)}.${secret}`)).status).toBe(404);
});

it("connects preview WebSockets to the ingress Worker named by the GitHub ingress URL", () => {
  expect(previewSocketOrigin("https://dolly-ingress.example.workers.dev/hooks/github")).toEqual({
    origin: "wss://dolly-ingress.example.workers.dev",
    hostname: "dolly-ingress.example.workers.dev",
  });
  expect(previewSocketOrigin("http://localhost:8788/hooks/github")).toEqual({
    origin: "ws://localhost:8788",
    hostname: "localhost",
  });
  expect(previewSocketOrigin(undefined)).toBeUndefined();
  expect(previewSocketOrigin("not a url")).toBeUndefined();
});

it("recognises the shim's ticket request at the socket's own path only by this screenshot's key", () => {
  const path = (url: string) => ticketRequestPath(new URL(url), "key-1");

  expect(path("http://one.test/settings/events?__dolly_preview_socket=key-1")).toBe(
    "/settings/events",
  );
  expect(path("http://one.test/ws?token=a%2Fb&x=1&__dolly_preview_socket=key-1")).toBe(
    "/ws?token=a%2Fb&x=1",
  );
  // Another key, or a marker that is not last, is the page's own request.
  expect(path("http://one.test/ws?__dolly_preview_socket=key-2")).toBeUndefined();
  expect(path("http://one.test/ws?__dolly_preview_socket=key-1&x=1")).toBeUndefined();
  expect(path("http://one.test/ws?x__dolly_preview_socket=key-1")).toBeUndefined();
});

it("reaches the dev server without edge headers, and tells the shim when the dev server refused the upgrade", async () => {
  const sandboxId = crypto.randomUUID();
  const sandbox = env.SANDBOX.getByName(sandboxId);
  const token = crypto.randomUUID();
  const hostname = "preview-refused.test";
  const socketKey = "key-refused";
  const seen: Request[] = [];
  // What the fake dev server answers next: a status, or a dropped connection.
  let answer: number | "drop" = 403;

  // SAFETY: src/index.ts exports both entrypoints.
  const loopback = exports as Cloudflare.Exports & {
    PreviewOutbound: LoopbackForExport<typeof PreviewOutbound>;
    PreviewSocketIngress: LoopbackForExport<typeof PreviewSocketIngress>;
  };

  const outbound = loopback.PreviewOutbound({
    props: { sandboxId, token, hostname, socketKey, socketOrigin: "wss://ingress.test" },
  });

  await runInDurableObject(sandbox, (instance, state) => {
    // A running container whose preview port is the fake dev server: the real portFetch runs.
    Object.defineProperty(state, "container", {
      configurable: true,
      value: {
        running: true,
        getTcpPort: () => ({
          fetch: async (request: Request) => {
            seen.push(request);

            if (answer === "drop") throw new Error("Network connection lost.");

            return new Response("refused", { status: answer });
          },
        }),
      },
    });
    Object.assign(instance, {
      preview: {
        token,
        port: 3000,
        startedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        exited: false,
        ready: true,
        tickets: new Map(),
        socketFailures: new Map(),
      },
    });
  });

  const ticket = async () => {
    const minted = await outbound.fetch(
      `http://${hostname}/api/events?${PREVIEW_TICKET_PARAM}=${socketKey}`,
      { method: "POST", headers: { Origin: `http://${hostname}` } },
    );

    return new URL(await minted.text()).searchParams.get("ticket") ?? "";
  };

  // What the browser's upgrade carries once it has crossed Cloudflare's edge to wss://ingress.
  const connect = (ticket: string) =>
    ingress.request(
      `https://ingress.test/preview/socket?ticket=${ticket}`,
      {
        headers: {
          Upgrade: "websocket",
          Origin: `http://${hostname}`,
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
          "Sec-WebSocket-Protocol": "chat",
        },
      },
      { PREVIEWS: { fetch: (request: Request) => loopback.PreviewSocketIngress.fetch(request) } },
    );

  const why = (ticket: string, key = socketKey, capability = token) =>
    loopback
      .PreviewOutbound({
        props: {
          sandboxId,
          token: capability,
          hostname,
          socketKey,
          socketOrigin: "wss://ingress.test",
        },
      })
      .fetch(`http://${hostname}/?${PREVIEW_FAILURE_PARAM}=${key}`, {
        method: "POST",
        body: ticket,
      });

  const refused = await ticket();
  expect((await connect(refused)).status).toBe(403);

  // The dev server saw the upgrade as if the browser had connected to http://localhost.
  const [upgrade] = seen;
  expect(upgrade.url).toBe("http://localhost/api/events");
  expect(upgrade.headers.get("host")).toBe("localhost");
  expect(upgrade.headers.get("origin")).toBe("http://localhost");
  expect(upgrade.headers.get("sec-websocket-protocol")).toBe("chat");
  expect(
    [...upgrade.headers.keys()].filter((name) =>
      /^(cf-|x-forwarded-|forwarded$|x-real-ip$|true-client-ip$|cdn-loop$)/.test(name),
    ),
  ).toEqual([]);

  // The shim asks why, once, with the ticket it used; another key's question is the page's own.
  expect((await why(refused, "other")).status).toBe(403);
  const answered = await why(refused);
  expect(answered.status).toBe(200);
  expect(await answered.text()).toBe("the dev server refused the WebSocket upgrade (HTTP 403)");
  expect((await why(refused)).status).toBe(404);

  // A dropped connection is the dev server's doing too, reported even once the server has exited.
  answer = "drop";
  const dropped = await ticket();
  expect((await connect(dropped)).status).toBe(502);
  await runInDurableObject(sandbox, (instance) => {
    Object.assign(instance["preview"] ?? {}, { exited: true });
  });
  expect((await why(dropped, socketKey, "forged")).status).toBe(404);
  expect(await (await why(dropped)).text()).toBe(
    "the dev server closed the connection without answering the WebSocket upgrade",
  );
  await runInDurableObject(sandbox, (instance) => {
    Object.assign(instance["preview"] ?? {}, { exited: false });
  });

  // A ticket that never reached the Sandbox, or one for another sandbox, has no answer: the
  // shim then suspects the ingress Worker.
  const unused = await ticket();
  expect((await why(unused)).status).toBe(404);
  expect((await why(`${"0".repeat(64)}.${unused.split(".")[1]}`)).status).toBe(404);
  expect((await why("garbage")).status).toBe(404);
  expect(
    (await outbound.fetch(`http://${hostname}/?${PREVIEW_FAILURE_PARAM}=${socketKey}`)).status,
  ).toBe(405);

  // Preview HTTP requests lose the edge headers too.
  answer = 200;
  await outbound.fetch(`http://${hostname}/page`, {
    headers: { "X-Forwarded-Proto": "https", "CF-Ray": "1", "X-Real-IP": "203.0.113.7" },
  });
  const page = seen.at(-1);
  expect(page?.url).toBe("http://localhost/page");
  expect(page?.headers.get("x-forwarded-proto")).toBeNull();
  expect(page?.headers.get("cf-ray")).toBeNull();
  expect(page?.headers.get("x-real-ip")).toBeNull();
});

it("recognises the shim's question about a failed WebSocket only at / with this screenshot's key", () => {
  const asks = (url: string) => isFailureRequest(new URL(url), "key-1");

  expect(asks("http://one.test/?__dolly_preview_socket_failure=key-1")).toBe(true);
  expect(asks("http://one.test/?__dolly_preview_socket_failure=key-2")).toBe(false);
  expect(asks("http://one.test/ws?__dolly_preview_socket_failure=key-1")).toBe(false);
  expect(asks("http://one.test/?x=1&__dolly_preview_socket_failure=key-1")).toBe(false);
});
