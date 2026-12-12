import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vite-plus/test";
import { Agent } from "../src/agent";
import type { ProjectsEvent } from "../src/projects";
import { DIRECTORY, projectObjectName, Projects } from "../src/projects";
import { headers, signIn } from "./session";

const uuid = () => crypto.randomUUID();

const directory = () => env.PROJECTS.getByName(DIRECTORY);

beforeEach(signIn);

beforeEach(async () => {
  await directory().setSettings({ enabled: false });
});

afterEach(() => vi.restoreAllMocks());

type Event = ProjectsEvent;

type SentBody = { readonly [field: string]: string | number | boolean | null | undefined };

type Body = {
  error?: string;
  enabled?: boolean;
  project?: { code: string; title: string };
  code?: string;
  issue?: { number: number; key: string; status: string };
  comment?: { id: number; body: string } | null;
};

function request(
  method: string,
  path: string,
  body?: SentBody,
  extra: Record<string, string> = {},
) {
  if (body === undefined)
    return SELF.fetch(`https://worker${path}`, { method, headers: { ...headers, ...extra } });

  return SELF.fetch(`https://worker${path}`, {
    method,
    headers: { ...headers, ...extra, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function call(method: string, path: string, body?: SentBody) {
  const response = await request(method, path, body);

  // SAFETY: every field `Body` names is one the route's own answer schema carries (the schemas in
  // src/projects-routes.ts); a response that is not that shape fails the assertions, not this cast.
  return { status: response.status, body: (await response.json()) as Body };
}

async function trackerOn() {
  await directory().setSettings({ enabled: true });
}

async function openFeed() {
  const response = await request("GET", "/api/projects/events", undefined, {
    Upgrade: "websocket",
  });

  expect(response.status).toBe(101);

  const socket = response.webSocket;
  expect(socket).toBeDefined();

  const events: Event[] = [];
  let closedAt: number | undefined;

  socket!.addEventListener("message", (event) => events.push(JSON.parse(String(event.data))));
  socket!.addEventListener("close", () => {
    closedAt = Date.now();
  });
  socket!.accept();

  return {
    events,
    socket: socket!,
    closed: () => closedAt !== undefined,
    close: () => socket!.close(),
  };
}

async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 100));
}

function classCalls(target: typeof Projects | typeof Agent) {
  const prototype = target.prototype;

  const spies = Object.getOwnPropertyNames(prototype)
    .filter((name) => name !== "constructor")
    .flatMap((name) => {
      const descriptor = Object.getOwnPropertyDescriptor(prototype, name);

      if (descriptor === undefined || !("value" in descriptor)) return [];

      if (!(descriptor.value instanceof Function)) return [];

      // SAFETY: the name came from this prototype and its descriptor holds a function, so the spy
      // wraps a method the RPC layer dispatches to; every spy is restored after the test.
      const spy: MockInstance = vi.spyOn(prototype as never, name as never);

      return [spy];
    });

  return {
    clear: () => {
      for (const spy of spies) spy.mockClear();
    },
    total: () => spies.reduce((count, spy) => count + spy.mock.calls.length, 0),
  };
}

it("pushes one event per successful write or terminal delivery failure, and none for a read", async () => {
  await trackerOn();

  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
  const feed = await openFeed();

  try {
    const created = await call("POST", "/api/projects", {
      code: "ACME",
      title: "Acme work",
      requestId: uuid(),
    });

    expect(created.status).toBe(201);

    await expect.poll(() => feed.events.length, { timeout: 3000 }).toBe(1);
    expect(feed.events[0]).toEqual({
      type: "projects",
      version: expect.any(Number),
      codes: ["ACME"],
    });

    const issue = await call("POST", "/api/projects/ACME/issues", {
      title: "First issue",
      requestId: uuid(),
    });

    expect(issue.status).toBe(201);

    await expect.poll(() => feed.events.length, { timeout: 3000 }).toBe(2);
    expect(feed.events[1]).toMatchObject({ type: "projects", codes: ["ACME"] });

    await call("PATCH", "/api/projects/ACME/issues/1", {
      status: "needs you",
      comment: "Please look",
      requestId: uuid(),
    });

    await expect.poll(() => feed.events.length, { timeout: 3000 }).toBe(3);

    await call("POST", "/api/projects/ACME/issues/1/comments", {
      text: "A comment",
      requestId: uuid(),
    });

    await expect.poll(() => feed.events.length, { timeout: 3000 }).toBe(4);

    await call("PATCH", "/api/projects/ACME", {
      title: "Acme, renamed",
      requestId: uuid(),
    });

    await expect.poll(() => feed.events.length, { timeout: 3000 }).toBe(5);
    expect(feed.events[4]).toMatchObject({ codes: ["ACME"] });

    expect((await call("GET", "/api/projects/ACME/issues")).status).toBe(200);
    expect((await call("GET", "/api/projects/ACME/issues/1")).status).toBe(200);
    await settle();
    expect(feed.events.length).toBe(5);

    expect(await runDurableObjectAlarm(env.PROJECTS.getByName(projectObjectName("ACME")))).toBe(
      true,
    );
    await expect.poll(() => feed.events.length, { timeout: 3000 }).toBe(7);
    expect(feed.events.slice(5)).toEqual([
      { type: "projects", version: expect.any(Number), codes: ["ACME"] },
      { type: "projects", version: expect.any(Number), codes: ["ACME"] },
    ]);

    await call("POST", "/api/projects/ACME/archive", { requestId: uuid() });
    await expect.poll(() => feed.events.length, { timeout: 3000 }).toBe(8);

    await call("POST", "/api/projects/ACME/unarchive", { requestId: uuid() });
    await expect.poll(() => feed.events.length, { timeout: 3000 }).toBe(9);

    const versions = feed.events.map((event) => event.version);
    expect(versions.every((version, index) => index === 0 || version > versions[index - 1]!)).toBe(
      true,
    );
  } finally {
    feed.close();
  }
});

it("names both codes of a rename, under the new one afterwards", async () => {
  await trackerOn();
  await directory().createProject(Date.now(), {
    code: "ACME",
    title: "Acme work",
    requestId: uuid(),
  });

  const feed = await openFeed();

  try {
    const renamed = await call("POST", "/api/projects/ACME/rename", {
      newCode: "ZENO",
      requestId: uuid(),
    });

    expect(renamed.status).toBe(200);
    await expect.poll(() => feed.events.length, { timeout: 3000 }).toBe(1);
    expect(feed.events[0]).toEqual({
      type: "projects",
      version: expect.any(Number),
      codes: ["ACME", "ZENO"],
    });

    const issue = await call("POST", "/api/projects/ACME/issues", {
      title: "After the rename",
      requestId: uuid(),
    });

    expect(issue.status).toBe(201);
    await expect.poll(() => feed.events.length, { timeout: 3000 }).toBe(2);
    expect(feed.events[1]).toMatchObject({ codes: ["ZENO"] });
  } finally {
    feed.close();
  }
});

it("gives no socket and no event while the tracker is off, and closes a socket when it is turned off", async () => {
  const off = await request("GET", "/api/projects/events", undefined, { Upgrade: "websocket" });

  expect(off.status).toBe(404);
  expect(off.webSocket).toBeFalsy();

  expect(
    (await request("POST", "/api/projects", { code: "ACME", title: "x", requestId: uuid() }))
      .status,
  ).toBe(404);

  await trackerOn();

  const feed = await openFeed();

  try {
    expect((await call("GET", "/api/settings/projects")).status).toBe(200);
    await settle();
    expect(feed.events).toEqual([]);

    const saved = await call("PUT", "/api/settings/projects", { enabled: false });

    expect(saved.status).toBe(200);
    await expect.poll(() => feed.closed(), { timeout: 3000 }).toBe(true);
    expect(feed.events).toEqual([]);

    const again = await request("GET", "/api/projects/events", undefined, { Upgrade: "websocket" });

    expect(again.status).toBe(404);
  } finally {
    feed.close();
  }
});

it("announces nothing for a refused write or a failed request", async () => {
  await trackerOn();
  await directory().createProject(Date.now(), {
    code: "ACME",
    title: "Acme work",
    requestId: uuid(),
  });

  const feed = await openFeed();

  try {
    expect((await call("POST", "/api/projects", { code: "ACME" })).status).toBe(400);
    expect(
      (await call("PATCH", "/api/projects/NOPE", { title: "x", requestId: uuid() })).status,
    ).toBe(404);
    expect(
      (
        await call("PATCH", "/api/projects/ACME/issues/99", {
          title: "x",
          requestId: uuid(),
        })
      ).status,
    ).toBe(404);

    await settle();
    expect(feed.events).toEqual([]);
  } finally {
    feed.close();
  }
});

it("refuses a cross-origin upgrade before opening a socket", async () => {
  await trackerOn();

  const response = await request("GET", "/api/projects/events", undefined, {
    Origin: "https://evil.example",
    Upgrade: "websocket",
  });

  expect(response.status).toBe(403);
  await expect(response.json()).resolves.toEqual({
    error: "Cross-origin WebSocket connections are forbidden",
  });
});

it("keeps at most 64 feeds and refuses the next with 429", async () => {
  await trackerOn();

  const feeds = [];

  try {
    for (let index = 0; index < 64; index++) feeds.push(await openFeed());

    const refused = await request("GET", "/api/projects/events", undefined, {
      Upgrade: "websocket",
    });

    expect(refused.status).toBe(429);
  } finally {
    for (const feed of feeds) feed.close();
  }
});

it("falls back to refetch-everything for a change no bounded code list can name", async () => {
  await trackerOn();

  const feed = await openFeed();

  try {
    await directory().announceProjects({
      codes: ["AAA", "BBB", "CCC", "DDD", "EEE", "FFF", "GGG", "HHH", "III"],
    });
    await directory().announceProjects({ codes: ["not a code"] });

    await expect.poll(() => feed.events.length, { timeout: 3000 }).toBe(2);
    expect(feed.events[0]).toEqual({ type: "projects", version: expect.any(Number) });
    expect(feed.events[1]).toEqual({ type: "projects", version: expect.any(Number) });
  } finally {
    feed.close();
  }
});

it("keeps sending to a hibernated socket, and a fresh socket receives later events", async () => {
  await trackerOn();

  const feed = await openFeed();

  try {
    await call("POST", "/api/projects", { code: "ACME", title: "Acme", requestId: uuid() });
    await expect.poll(() => feed.events.length, { timeout: 3000 }).toBe(1);

    await evictDurableObject(directory());

    await call("POST", "/api/projects", { code: "ZENO", title: "Zeno", requestId: uuid() });
    await expect.poll(() => feed.events.length, { timeout: 3000 }).toBe(2);
    expect(feed.events[1]).toMatchObject({ codes: ["ZENO"] });
    expect(feed.events[1]!.version).toBeGreaterThan(feed.events[0]!.version);
  } finally {
    feed.close();
  }

  const again = await openFeed();

  try {
    await call("POST", "/api/projects/GEN/issues", { title: "in GEN", requestId: uuid() });
    await call("POST", "/api/projects", { code: "HALO", title: "Halo", requestId: uuid() });
    await expect.poll(() => again.events.length, { timeout: 3000 }).toBe(2);
    expect(again.events[0]).toMatchObject({ codes: ["GEN"] });
    expect(again.events[1]).toMatchObject({ codes: ["HALO"] });
  } finally {
    again.close();
  }
});

it("is not woken by non-tracker traffic, and tracker writes never call owner", async () => {
  const projects = classCalls(Projects);
  const owner = classCalls(Agent);

  projects.clear();
  owner.clear();

  expect((await request("GET", "/api/sessions")).status).toBe(200);
  expect((await request("GET", "/api/sessions?scope=all")).status).toBe(200);

  expect(owner.total()).toBeGreaterThan(0);
  expect(projects.total()).toBe(0);

  await trackerOn();
  projects.clear();
  owner.clear();

  expect(
    (await call("POST", "/api/projects", { code: "ACME", title: "Acme", requestId: uuid() }))
      .status,
  ).toBe(201);
  expect(projects.total()).toBeGreaterThan(0);
  expect(owner.total()).toBe(0);
});
