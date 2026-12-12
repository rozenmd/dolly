import api from "../src/index";
import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { DEV_SESSION_TITLE } from "../src/dev-seed";
import { Snapshot } from "../src/transcript";
import { DIRECTORY } from "../src/projects";

const dev = { ...env, DEV_SIGNED_IN: "true" };

it("signs in without a cookie and serves a seeded transcript only with both dev bindings", async () => {
  // Without DEV_SIGNED_IN, or without the local Access bypass, nothing is seeded or signed in.
  expect((await api.request("https://worker/api/sessions", {}, env)).status).toBe(401);
  expect(
    (await api.request("https://worker/api/sessions", {}, { ...dev, ACCESS_LOCAL_DEV: "false" }))
      .status,
  ).toBe(503);

  const auth = await api.request("https://worker/api/auth", {}, dev);
  // Settings gets a display-only App. The following non-seeded request reads the same owner
  // storage and must not find a connected App.
  expect(await auth.json()).toMatchObject({
    user: { login: "octocat" },
    github: { connected: true, owner: "octocat", appSlug: "dolly-dev" },
    ownerClaimed: true,
  });

  // Without DEV_SIGNED_IN the real status stands: no App, so /settings sends the browser home.
  expect(await (await api.request("https://worker/api/auth", {}, env)).json()).toMatchObject({
    user: null,
    github: { connected: false },
  });

  const list = await api.request("https://worker/api/sessions", {}, dev);
  expect(list.status).toBe(200);
  const sessions = await list.json<{ id: string; title: string }[]>();
  expect(sessions).toEqual([expect.objectContaining({ title: DEV_SESSION_TITLE })]);

  // Seeding happens once: later requests reuse the same session.
  const again = await (await api.request("https://worker/api/sessions", {}, dev)).json();
  expect(again).toEqual(sessions);

  // The transcript streams over the real session WebSocket.
  const upgrade = await api.request(
    `https://worker/api/sessions/${sessions[0]!.id}/events`,
    { headers: { Upgrade: "websocket" } },
    dev,
  );

  expect(upgrade.status).toBe(101);

  // Both feeds also accept the seeded upgrade, which carries the marker but has no sid.
  await env.PROJECTS.getByName(DIRECTORY).setSettings({ enabled: true });

  for (const path of ["/api/events", "/api/projects/events"]) {
    const feed = await api.request(
      `https://worker${path}`,
      { headers: { Upgrade: "websocket" } },
      dev,
    );

    expect(feed.status).toBe(101);
    feed.webSocket?.accept();
    feed.webSocket?.close();
  }

  const socket = upgrade.webSocket!;

  const first = new Promise<string>((resolve) =>
    socket.addEventListener("message", (event) => resolve(String(event.data)), { once: true }),
  );

  socket.accept();
  const snapshot = Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot))(await first);
  socket.close();

  expect(snapshot.entries.map((entry) => entry.kind)).toEqual([
    "pi.user",
    "pi.assistant",
    "pi.tool-result",
    "pi.assistant",
    "pi.user",
    "pi.assistant",
  ]);
});

it("serves seeded and legacy untagged host sockets with real seed bindings and no test seam", async () => {
  const host = env.PROJECTS.getByName(DIRECTORY);

  await host.setSettings({ enabled: true });
  await evictDurableObject(host);

  await runInDurableObject(host, (projects) => {
    Object.defineProperty(projects, "env", {
      value: {
        ...projects["env"],
        ACCESS_LOCAL_DEV: "true",
        DEV_SIGNED_IN: "true",
        DOLLY_TEST: "0",
      },
      configurable: true,
    });
  });

  const sockets: WebSocket[] = [];
  const frames: string[][] = [];

  try {
    for (const seeded of [true, false]) {
      const headers = new Headers({ Upgrade: "websocket" });

      if (seeded) headers.set("X-Dolly-Dev-Seed", "1");

      const response = await host.fetch(new Request("https://projects/events", { headers }));

      expect(response.status).toBe(101);
      const socket = response.webSocket!;
      const received: string[] = [];

      socket.addEventListener("message", (event) => {
        received.push(String(event.data));
      });
      socket.accept();
      sockets.push(socket);
      frames.push(received);
    }

    await host.announceProjects({ codes: ["GENERAL"] });
    await expect.poll(() => frames.map((received) => received.length)).toEqual([1, 1]);
    expect(frames[0]).toEqual(frames[1]);
  } finally {
    for (const socket of sockets) socket.close();

    await evictDurableObject(host);
  }
});
