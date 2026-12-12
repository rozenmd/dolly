import { env } from "cloudflare:workers";
import { evictDurableObject, runDurableObjectAlarm, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi, type MockInstance } from "vite-plus/test";
import { Agent } from "../src/agent";
import type { ProjectsEvent } from "../src/projects";
import { DIRECTORY, projectObjectName, Projects } from "../src/projects";
import { headers, signIn } from "./session";

/**
 * The tracker's own live updates (`GET /api/projects/events` and `Projects.fetch`,
 * src/projects-routes.ts): a real WebSocket accepted by the DIRECTORY object, and one event per
 * successful tracker write naming the project that changed.
 *
 * `owner` is deliberately not on this path. These tests prove it from the outside: no request here
 * touches `owner`'s class, non-tracker requests touch no `Projects` object at all, and every event
 * travels from a route write over the directory's own hibernatable socket. The switch is the
 * directory's own too, so a client whose tracker is off has no socket and writes made while off
 * announce nothing.
 */

const uuid = () => crypto.randomUUID();

const directory = () => env.PROJECTS.getByName(DIRECTORY);

beforeEach(signIn);

beforeEach(async () => {
  await directory().setSettings({ enabled: false });
});

afterEach(() => vi.restoreAllMocks());

type Event = ProjectsEvent;

/** A JSON body as a test spells it: the fields a route reads, and ones it must ignore. */
type SentBody = { readonly [field: string]: string | number | boolean | null | undefined };

/** The answer fields these tests read; a response missing one fails the assertion that reads it. */
type Body = {
  error?: string;
  enabled?: boolean;
  project?: { code: string; title: string };
  code?: string;
  issue?: { number: number; key: string; status: string };
  comment?: { id: number; body: string } | null;
};

/** One tracker request, signed in as the owner, with a JSON body when it carries one. */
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

/** Turn the tracker on the way the directory's setter does, without a route (and so an event). */
async function trackerOn() {
  await directory().setSettings({ enabled: true });
}

/** A live tracker feed, opened the way the web app opens it. */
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

/** Let anything a request left in the background run, then read the feed as it stands. */
async function settle() {
  await new Promise((resolve) => setTimeout(resolve, 100));
}

/**
 * Every method a Durable Object class declares, counted together: "was this object called at all?".
 * Durable Object RPC dispatches to these prototype methods, so a call from the Worker is counted
 * here whatever its name — which is what lets a test say "no request touched this object".
 */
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

  // Keep the two delivery attempts pending until this test drives the real project alarm.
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

    // A read is not a change: no event, however many pages it asks for.
    expect((await call("GET", "/api/projects/ACME/issues")).status).toBe(200);
    expect((await call("GET", "/api/projects/ACME/issues/1")).status).toBe(200);
    await settle();
    expect(feed.events.length).toBe(5);

    // ACME has no session: the alarm terminally fails each reply and the open feed sees both.
    expect(await runDurableObjectAlarm(env.PROJECTS.getByName(projectObjectName("ACME")))).toBe(
      true,
    );
    await expect.poll(() => feed.events.length, { timeout: 3000 }).toBe(7);
    expect(feed.events.slice(5)).toEqual([
      { type: "projects", version: expect.any(Number), codes: ["ACME"] },
      { type: "projects", version: expect.any(Number), codes: ["ACME"] },
    ]);

    // Archive and unarchive are writes to the directory's own row.
    await call("POST", "/api/projects/ACME/archive", { requestId: uuid() });
    await expect.poll(() => feed.events.length, { timeout: 3000 }).toBe(8);

    await call("POST", "/api/projects/ACME/unarchive", { requestId: uuid() });
    await expect.poll(() => feed.events.length, { timeout: 3000 }).toBe(9);

    // Every version moves forward: a client may compare two events it received.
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

    // The retired code still resolves, and the write names the current one.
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
  // Off: the route answers exactly what an unknown path does, and accepts nothing.
  const off = await request("GET", "/api/projects/events", undefined, { Upgrade: "websocket" });

  expect(off.status).toBe(404);
  expect(off.webSocket).toBeFalsy();

  // A write made while off is the same 404 and announces nothing (there is nowhere to announce).
  expect(
    (await request("POST", "/api/projects", { code: "ACME", title: "x", requestId: uuid() }))
      .status,
  ).toBe(404);

  await trackerOn();

  const feed = await openFeed();

  try {
    // A read-only settings call does not announce. The write that turns the tracker off closes
    // the socket instead: a client whose tracker is off holds none, so there is no feed left to
    // send an event to.
    expect((await call("GET", "/api/settings/projects")).status).toBe(200);
    await settle();
    expect(feed.events).toEqual([]);

    const saved = await call("PUT", "/api/settings/projects", { enabled: false });

    expect(saved.status).toBe(200);
    await expect.poll(() => feed.closed(), { timeout: 3000 }).toBe(true);
    expect(feed.events).toEqual([]);

    // Off again: a new upgrade is the unmatched-path 404.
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
    // A bad body (400), a missing project (404) and a missing issue (404): none is a write.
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
    // Nine projects is more than one event names; junk is not a code at all. Both mean "refetch".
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

    // Hibernate the directory: its instance is torn down, the accepted socket is kept by the
    // runtime, and the next write must wake it and still reach the tab.
    await evictDurableObject(directory());

    await call("POST", "/api/projects", { code: "ZENO", title: "Zeno", requestId: uuid() });
    await expect.poll(() => feed.events.length, { timeout: 3000 }).toBe(2);
    expect(feed.events[1]).toMatchObject({ codes: ["ZENO"] });
    expect(feed.events[1]!.version).toBeGreaterThan(feed.events[0]!.version);
  } finally {
    feed.close();
  }

  // A reconnecting tab gets a new socket and the events written after it opened.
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

  // Everything that is not a tracker route: the session list, which `owner` answers itself.
  projects.clear();
  owner.clear();

  expect((await request("GET", "/api/sessions")).status).toBe(200);
  expect((await request("GET", "/api/sessions?scope=all")).status).toBe(200);

  // The counter is not vacuous: those requests did reach `owner`, and none reached the tracker.
  expect(owner.total()).toBeGreaterThan(0);
  expect(projects.total()).toBe(0);

  // A tracker write wakes the directory and nothing else: no `owner` method is called at all.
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
