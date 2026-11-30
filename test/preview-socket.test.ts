import { createExecutionContext, env } from "cloudflare:test";
import { expect, it } from "vite-plus/test";
import { ingress } from "../src/ingress";
import {
  PREVIEW_TICKET_HEADER,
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
