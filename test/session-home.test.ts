import { env as bindings } from "cloudflare:workers";
import { SELF, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import app from "../src/index";
import {
  agentFor,
  homeKey,
  publicIdOf,
  resetSessionHomesForTests,
  sessionObjectName,
} from "../src/session-home";
import type { Env } from "../src/env";
import { signIn } from "./session";

/**
 * The routing seam: one Durable Object per session, with `owner` as the control plane. Nothing
 * records a home yet, so these tests hand the Worker a fake AGENT namespace — the seam's boundary —
 * and drive the real Hono app to prove which object a request reaches. `owner.homeOf` is real code
 * in agent.ts; here it is the fake that stands in for the storage a later change writes.
 */

const TOKEN = "test-session-token";

const headers = { Cookie: `__Host-dolly-session=${TOKEN}` };

/** The control plane, as the Worker addresses it. */
const owner = () => bindings.AGENT.getByName("owner");

type Served = { object: string; operation: string };

/** One object's answers to the calls these routes make, recorded for the assertions below. */
function answers(name: string, homes: Map<string, string>, lookups: string[], served: Served[]) {
  const record = (operation: string) => served.push({ object: name, operation });

  return {
    homeOf: async (publicId: string) => {
      lookups.push(publicId);

      return homes.get(publicId);
    },
    authSession: async (token: string) => (token === TOKEN ? { login: "octocat" } : null),
    transcript: async (id: string) => {
      record("transcript");

      return JSON.stringify({ object: name, id });
    },
    history: async (id: string) => {
      record("history");

      return JSON.stringify({ object: name, id });
    },
    prompts: async (id: string) => {
      record("prompts");

      return JSON.stringify({ object: name, id });
    },
    prompt: async (id: string) => {
      record("prompt");

      return { accepted: id };
    },
    abort: async (id: string) => {
      record("abort");

      return { aborted: id };
    },
    // Left on `owner` for now: these need state a session object doesn't serve yet.
    children: async () => {
      record("children");

      return undefined;
    },
    configureSession: async () => {
      record("configureSession");

      return undefined;
    },
    workspace: async () => {
      record("workspace");

      return { error: "Not now" };
    },
    fetch: async (request: Request) => {
      record("fetch");

      return Response.json({ object: name, url: request.url });
    },
  };
}

/**
 * A fake AGENT namespace: a real owner stub per object name, with the calls these routes make
 * replaced by recorders. The Agent is exactly the boundary these tests replace; every other binding
 * is the real one from this test Worker.
 */
function fakeAgent(homes: Map<string, string>) {
  const served: Served[] = [];
  const lookups: string[] = [];

  const getByName = (name: string) =>
    Object.assign(bindings.AGENT.getByName("owner"), answers(name, homes, lookups, served));

  const agent = new Proxy(bindings.AGENT, {
    get: (_target, property) => (property === "getByName" ? getByName : undefined),
  });

  const env: Env = { ...bindings, ACCESS_LOCAL_DEV: "true", AGENT: agent };

  return { env, served, lookups };
}

const call = (env: Env, path: string, init: RequestInit = {}) => {
  // SAFETY: no route under test reads the execution context.
  const context = {} as ExecutionContext;

  return app.fetch(
    new Request(`https://worker${path}`, { ...init, headers: { ...headers, ...init.headers } }),
    env,
    context,
  );
};

afterEach(() => {
  resetSessionHomesForTests();
  vi.useRealTimers();
});

describe("session object names", () => {
  it("round-trips a public id through an object name", () => {
    expect(sessionObjectName("90001")).toBe("session-90001");
    expect(publicIdOf(sessionObjectName("90001"))).toBe("90001");

    const alias = crypto.randomUUID();
    expect(publicIdOf(sessionObjectName(alias))).toBe(alias);
  });

  it("names no session for the owner or an empty session id", () => {
    expect(publicIdOf("owner")).toBeUndefined();
    expect(publicIdOf("session-")).toBeUndefined();
    expect(publicIdOf("sessions-90001")).toBeUndefined();
  });

  it("keys a home by the public id the URL carries", () => {
    expect(homeKey("90001")).toBe("home:90001");
  });
});

describe("agentFor", () => {
  beforeEach(() => resetSessionHomesForTests(true));

  it("returns the object owner recorded, or owner when it recorded none", async () => {
    const { env } = fakeAgent(new Map([["90001", "session-90001"]]));

    const hosted = await agentFor(env, "90001");
    const ownerless = await agentFor(env, "90002");

    // The stubs are the fake namespace's own objects: their authSession answer names the object.
    expect(await hosted.authSession(TOKEN)).toEqual({ login: "octocat" });
    expect(await hosted.transcript("90001")).toContain("session-90001");
    expect(await ownerless.transcript("90002")).toContain('"object":"owner"');
  });

  it("remembers a home for the isolate's life and a missing one only briefly", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const homes = new Map([["90001", "session-90001"]]);
    const { env, lookups } = fakeAgent(homes);

    expect(await (await agentFor(env, "90001")).transcript("90001")).toContain("session-90001");
    expect(await (await agentFor(env, "90001")).transcript("90001")).toContain("session-90001");
    expect(lookups).toEqual(["90001"]);

    // A home is permanent: it is still trusted an hour later.
    vi.setSystemTime(new Date("2026-01-01T01:00:00.000Z"));
    expect(await (await agentFor(env, "90001")).transcript("90001")).toContain("session-90001");
    expect(lookups).toEqual(["90001"]);

    // "No home" is not: owner may record one at any moment, so it is retrusted after a few seconds.
    expect(await (await agentFor(env, "90002")).transcript("90002")).toContain('"object":"owner"');
    expect(await (await agentFor(env, "90002")).transcript("90002")).toContain('"object":"owner"');
    expect(lookups).toEqual(["90001", "90002"]);

    homes.set("90002", "session-90002");

    vi.setSystemTime(new Date("2026-01-01T01:00:06.000Z"));
    expect(await (await agentFor(env, "90002")).transcript("90002")).toContain("session-90002");
    expect(lookups).toEqual(["90001", "90002", "90002"]);
  });
});

describe("Worker routes through a session's home", () => {
  beforeEach(() => resetSessionHomesForTests(true));

  const homes = () =>
    new Map([
      ["90001", "session-90001"],
      ["90003", "session-90003"],
    ]);

  it("serves transcript, history, prompts, a message and abort from the session's object", async () => {
    const { env, served } = fakeAgent(homes());

    const transcript = await call(env, "/api/sessions/90001");
    expect(transcript.status).toBe(200);
    expect(await transcript.json()).toEqual({ object: "session-90001", id: "90001" });

    for (const [path, init, operation, status] of [
      ["/api/sessions/90001/history?through=0", {}, "history", 200],
      ["/api/sessions/90001/prompts?through=0", {}, "prompts", 200],
      [
        "/api/sessions/90001/messages",
        {
          method: "POST",
          body: JSON.stringify({ content: "hello", requestId: crypto.randomUUID() }),
        },
        "prompt",
        202,
      ],
      ["/api/sessions/90001/abort", { method: "POST" }, "abort", 200],
    ] as const) {
      const response = await call(env, path, init);
      expect(response.status).toBe(status);
      expect(served).toContainEqual({ object: "session-90001", operation });
    }
  });

  it("opens the session's events WebSocket on its own object", async () => {
    const { env, served } = fakeAgent(homes());

    const response = await call(env, "/api/sessions/90001/events", {
      headers: { Upgrade: "websocket" },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      object: "session-90001",
      url: "https://agent/?session=90001",
    });
    expect(served).toContainEqual({ object: "session-90001", operation: "fetch" });
  });

  it("keeps a session without a home, and every control-plane route, on owner", async () => {
    const { env, served } = fakeAgent(homes());

    const transcript = await call(env, "/api/sessions/90002");
    expect(transcript.status).toBe(200);
    expect(await transcript.json()).toEqual({ object: "owner", id: "90002" });

    const events = await call(env, "/api/sessions/90002/events", {
      headers: { Upgrade: "websocket" },
    });

    expect(await events.json()).toEqual({ object: "owner", url: "https://agent/?session=90002" });

    const feed = await call(env, "/api/events", { headers: { Upgrade: "websocket" } });
    expect(await feed.json()).toEqual({ object: "owner", url: "https://agent/sessions" });

    expect(served).toEqual([
      { object: "owner", operation: "transcript" },
      { object: "owner", operation: "fetch" },
      { object: "owner", operation: "fetch" },
    ]);
  });

  it("leaves routes that need owner-side state there even when the session has a home", async () => {
    const { env, served } = fakeAgent(homes());

    // The list row and `session-meta:<id>` (settings), and the child registry.
    expect((await call(env, "/api/sessions/90001/children")).status).toBe(404);
    expect(
      (
        await call(env, "/api/sessions/90001/settings", {
          method: "PUT",
          body: JSON.stringify({ speed: "fast" }),
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(env, "/api/sessions/90001/workspace", {
          method: "POST",
          body: JSON.stringify({ action: "status" }),
        })
      ).status,
    ).toBe(409);

    expect(served).toEqual([
      { object: "owner", operation: "children" },
      { object: "owner", operation: "configureSession" },
      { object: "owner", operation: "workspace" },
    ]);
  });

  it("asks owner for a session's home once, not once per request", async () => {
    const { env, lookups } = fakeAgent(homes());

    for (let i = 0; i < 3; i++) expect((await call(env, "/api/sessions/90003")).status).toBe(200);

    for (let i = 0; i < 3; i++) expect((await call(env, "/api/sessions/90004")).status).toBe(200);

    // One lookup per session, not one per request: the positive is permanent, the negative fresh.
    expect(lookups).toEqual(["90003", "90004"]);
  });
});

describe("Worker routes through a real Agent object", () => {
  beforeEach(() => resetSessionHomesForTests(true));

  /** A model connection, so creating a session over HTTP succeeds (as test/chief.test.ts does). */
  const connectOpenAI = () =>
    runInDurableObject(owner(), (_, state) =>
      state.storage.put("credential:openai", {
        type: "oauth",
        access: `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`,
        refresh: "test-refresh",
        expires: Date.now() + 3_600_000,
      }),
    );

  it("serves a session from owner until owner records a home, then from that object", async () => {
    await signIn();
    await connectOpenAI();

    const created = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
    expect(created.status).toBe(201);

    const { id } = await created.json<{ id: string }>();
    const transcript = () => SELF.fetch(`https://worker/api/sessions/${id}`, { headers });

    // No home recorded: this is the control plane's copy, exactly as today.
    expect((await transcript()).status).toBe(200);

    // A later change records the home when it creates the session's object; nothing else moves the
    // session. Writing the key here is what that change writes.
    await runInDurableObject(owner(), (_, state) =>
      state.storage.put(homeKey(id), sessionObjectName(id)),
    );

    // The answer "no home" is cached briefly, so the request still reaches owner for a moment.
    expect((await transcript()).status).toBe(200);

    // The object named `session-<id>` hosts nothing yet, so the route's own 404 proves the request
    // stopped going to owner's copy.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + 6_000));

    expect((await transcript()).status).toBe(404);
  });
});

describe("with the programme's switch off", () => {
  it("answers with owner and asks it nothing", async () => {
    // resetSessionHomesForTests with no argument is the production default: nothing records a home yet.
    resetSessionHomesForTests();

    const { env, lookups } = fakeAgent(new Map([["90001", "session-90001"]]));

    expect(await (await agentFor(env, "90001")).transcript("90001")).toContain('"object":"owner"');
    expect(await (await agentFor(env, "90001", { write: true })).transcript("90001")).toContain(
      '"object":"owner"',
    );

    // Not even a lookup: an inert seam costs nothing.
    expect(lookups).toEqual([]);
  });

  it("serves every session route from owner, with no home lookup", async () => {
    resetSessionHomesForTests();

    const { env, served, lookups } = fakeAgent(new Map([["90001", "session-90001"]]));

    expect((await call(env, "/api/sessions/90001")).status).toBe(200);
    expect(
      (
        await call(env, "/api/sessions/90001/messages", {
          method: "POST",
          body: JSON.stringify({ content: "hello", requestId: crypto.randomUUID() }),
        })
      ).status,
    ).toBe(202);

    expect(lookups).toEqual([]);
    expect(served).toEqual([
      { object: "owner", operation: "transcript" },
      { object: "owner", operation: "prompt" },
    ]);
  });
});

describe('a cached "no home" gates reads only', () => {
  beforeEach(() => resetSessionHomesForTests(true));

  it("sends a message and an abort to a home recorded a moment ago", async () => {
    const homes = new Map<string, string>();
    const { env, served, lookups } = fakeAgent(homes);

    // A read records "no home" for a few seconds.
    expect((await call(env, "/api/sessions/90005")).status).toBe(200);
    expect(lookups).toEqual(["90005"]);

    // The session now has a home: a read may still reach owner for a moment, but a write may not,
    // because a message sent to owner would never reach the session.
    homes.set("90005", "session-90005");

    const message = await call(env, "/api/sessions/90005/messages", {
      method: "POST",
      body: JSON.stringify({ content: "hello", requestId: crypto.randomUUID() }),
    });

    expect(message.status).toBe(202);
    expect(served).toContainEqual({ object: "session-90005", operation: "prompt" });

    expect((await call(env, "/api/sessions/90005/abort", { method: "POST" })).status).toBe(200);
    expect(served).toContainEqual({ object: "session-90005", operation: "abort" });

    // The write found the home, so reads are routed correctly from now on without asking again.
    expect((await call(env, "/api/sessions/90005")).status).toBe(200);
    expect(served.at(-1)).toEqual({ object: "session-90005", operation: "transcript" });
  });
});
