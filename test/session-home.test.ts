import { env as bindings } from "cloudflare:workers";
import { SELF, runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import app, {
  factsRoutes as ownerFactsRoutes,
  refusedRoutes as ownerRefusedRoutes,
} from "../src/index";
import { agentFor, homeKey, resetSessionHomesForTests, sessionHasHome } from "../src/session-home";
import {
  isLocalConversationId,
  isObjectSessionId,
  mintObjectSessionId,
  mintPublicId,
  parsePublicId,
  publicIdOf,
  sessionObjectName,
  type PublicSessionId,
} from "../src/session-id";
import type { Env } from "../src/env";
import { remoteParentKey } from "../src/session-facts";
import { asPublicId } from "./session-id";
import { signIn } from "./session";

/**
 * The routing seam: one Durable Object per session, with `owner` as the control plane. `owner`'s
 * `hasHomes()` is the gate: until something records a home every request is served by `owner` and
 * costs no `homeOf` call. These tests hand the Worker a fake AGENT namespace — the seam's boundary
 * — and drive the real Hono app to prove which object a request reaches. `owner.homeOf` and
 * `owner.hasHomes` are real code in agent.ts; here the fake stands in for the storage a spawn writes.
 */

const TOKEN = "test-session-token";

const headers = { Cookie: `__Host-dolly-session=${TOKEN}` };

/**
 * A canonical public id for these tests, numbered so a failure still names the session it is about.
 * Only a canonical UUID is a public id (session-id.ts), so the sessions that get a home use these;
 * the decimal ids left on `owner` below stay decimal conversation ids, which is the rule under test.
 */
const pub = (n: number) => {
  // A legacy UUID, the public id form a session created before NanoIDs still carries: these
  // fixtures are old links, and they keep working. Hex letters, so the id really has a case.
  const id = parsePublicId(`aaaaaaaa-aaaa-4aaa-8aaa-${String(n).padStart(12, "0")}`);

  if (id === undefined) throw new Error(`not a public id: ${n}`);

  return id;
};

const S90001 = pub(90001);
const S90002 = pub(90002);
const S90003 = pub(90003);
const S90004 = pub(90004);
const S90005 = pub(90005);
const S90007 = pub(90007);

/** The control plane, as the Worker addresses it. */
const owner = () => bindings.AGENT.getByName("owner");

type Served = { object: string; operation: string };

/**
 * The homes `owner` would have recorded, plus the calls these tests count. `anyHome` is derived
 * from the map, exactly as `hasHomes()` answers: true once any home was ever recorded.
 */
class Homes {
  readonly recorded = new Map<string, string>();

  get anyHome() {
    return this.recorded.size > 0;
  }

  /** How many times the gate was asked. */
  gateAsked = 0;

  /** Set to make `hasHomes()` reject, as an unhealthy owner would. */
  gateFails = false;

  /** Set to make `homeOf()` reject, as an unhealthy owner would. */
  homeOfFails = false;

  /** Public ids `owner` has no conversation for: its routes answer not-found. */
  readonly unknownAtOwner = new Set<string>();

  /**
   * Public ids whose session object answers no row (it has adopted no session under that id): the
   * route's 404 for a homed session, which is never `owner`'s row for the id it collides with.
   */
  readonly rowless = new Set<string>();

  /** Public ids `homeOf` was asked about. */
  lookups: string[] = [];

  /** Conversation id → public alias, as `owner` records it when it mints a session's public id. */
  readonly aliases = new Map<string, string>();

  record(publicId: PublicSessionId, objectName = sessionObjectName(publicId)) {
    this.recorded.set(publicId, objectName);

    return this;
  }

  /** Record that `owner`'s conversation `id` is known outside by `publicId`. */
  alias(id: string, publicId: PublicSessionId) {
    this.aliases.set(id, publicId);

    return this;
  }

  /** Record a home whose session object answers no row. */
  withoutRow(publicId: PublicSessionId) {
    this.rowless.add(publicId);

    return this;
  }
}

/** One object's answers to the calls these routes make, recorded for the assertions below. */
function answers(name: string, homes: Homes, served: Served[]) {
  const record = (operation: string) => served.push({ object: name, operation });

  return {
    hasHomes: async () => {
      homes.gateAsked++;

      if (homes.gateFails) throw new Error("owner is unavailable");

      return homes.anyHome;
    },
    homeOf: async (id: string) => {
      homes.lookups.push(id);

      if (homes.homeOfFails) throw new Error("owner is unavailable");

      // `Agent.homeOf` resolves a conversation id to the public alias it minted, then reads the home
      // recorded for that public id: a numeric id never names a home of its own.
      return homes.recorded.get(homes.aliases.get(id) ?? id);
    },
    authSession: async (token: string) => (token === TOKEN ? { login: "octocat" } : null),
    transcript: async (id: string) => {
      record("transcript");

      if (name === "owner" && homes.unknownAtOwner.has(id)) return undefined;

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

      // `owner` has no conversation for a public id it never minted (a spawned session's), so its
      // prompt answers not-found and the route returns 404; a session object hosts the one it
      // adopted. A message never lands in a different conversation.
      return name === "owner" ? undefined : { accepted: id };
    },
    abort: async (id: string) => {
      record("abort");

      return { aborted: id };
    },
    // The sidebar's own choices: the object that hosts the session writes them into its own
    // metadata and answers what it applied. `owner` has no conversation for a public id it never
    // minted, so its answer is not-found and nothing is written.
    updateSession: async (
      id: string,
      patch: { archived?: boolean; kept?: boolean; pinned?: boolean; seen?: number },
    ) => {
      record("updateSession");

      return name === "owner" ? undefined : { ...patch };
    },
    renameSession: async (id: string, title: string) => {
      record("renameSession");

      return name === "owner" ? undefined : { title };
    },
    configureSession: async (id: string, settings: { speed?: string }) => {
      record("configureSession");

      return name === "owner" ? undefined : settings;
    },
    // The child registry is the parent's own document, so these answer in whichever object hosts
    // the parent: a homed session's routes reach its home, and a session without one reaches
    // `owner`, exactly as before.
    children: async () => {
      record("children");

      return { children: [], total: 0, running: 0 };
    },
    spawnChild: async () => {
      record("spawnChild");

      return { id: "90003", model: "openai/gpt", url: "/session/90003" };
    },
    sendChild: async () => {
      record("sendChild");

      return { id: "90003", status: "sent" };
    },
    childStatus: async () => {
      record("childStatus");

      return { id: "90003", state: "done", title: "A child", text: "…" };
    },
    sessionRow: async (id: string) => {
      record("sessionRow");

      // `owner`'s own row for a conversation it hosts. A homed session's id also names a local
      // conversation there (the collision the routed row exists to avoid), so its row must never
      // answer for one: that object builds the row from the conversation it adopted instead.
      if (name === "owner") return { id: "owner-row", local: true };

      // Nor does an object that hosts no session answer for one: `hubless` is the not-found.
      return homes.rowless.has(id) ? undefined : { id, object: name };
    },
    // The queue, the scheduler, the CI wait and the workspace: each answers for the conversation
    // its own object hosts, so the answer names the object that served it.
    steerQueued: async () => {
      record("steerQueued");

      return { state: "steering", object: name };
    },
    interruptQueued: async () => {
      record("interruptQueued");

      return { state: "interrupted", object: name };
    },
    withdrawQueued: async () => {
      record("withdrawQueued");

      return { state: "withdrawn", object: name };
    },
    editQueued: async () => {
      record("editQueued");

      return { content: "edited", object: name };
    },
    reorderQueue: async () => {
      record("reorderQueue");

      return { state: "reordered", object: name };
    },
    scheduledPrompts: async () => {
      record("scheduledPrompts");

      return { now: new Date(0).toISOString(), scheduled: [], object: name };
    },
    schedulePrompt: async () => {
      record("schedulePrompt");

      return {
        id: "future",
        at: new Date(0).toISOString(),
        now: new Date(0).toISOString(),
        object: name,
      };
    },
    cancelScheduledPrompt: async () => {
      record("cancelScheduledPrompt");

      return { id: "future", state: "cancelled", object: name };
    },
    ciWait: async () => {
      record("ciWait");

      return { wait: null, object: name };
    },
    cancelCiWait: async () => {
      record("cancelCiWait");

      return { id: "1", state: "cancelled", object: name };
    },
    workspace: async () => {
      record("workspace");

      return { object: name };
    },
    fetch: async (request: Request) => {
      record("fetch");

      const session = new URL(request.url).searchParams.get("session");

      // `owner` has no conversation for a public id it never minted (a spawned session's), so a
      // stream for it answers not-found before any socket is paired, as `acceptSocket` does.
      if (name === "owner" && session !== null && homes.unknownAtOwner.has(session))
        return new Response("Session not found", { status: 404 });

      return Response.json({ object: name, url: request.url });
    },
  };
}

/**
 * A fake AGENT namespace: a real owner stub per object name, with the calls these routes make
 * replaced by recorders. The Agent is exactly the boundary these tests replace; every other binding
 * is the real one from this test Worker.
 */
function fakeAgent(homes: Homes) {
  const served: Served[] = [];

  const getByName = (name: string) =>
    Object.assign(bindings.AGENT.getByName("owner"), answers(name, homes, served));

  const agent = new Proxy(bindings.AGENT, {
    get: (_target, property) => (property === "getByName" ? getByName : undefined),
  });

  const env: Env = { ...bindings, ACCESS_LOCAL_DEV: "true", AGENT: agent };

  return { env, served };
}

/** The message a refusal threw, or undefined when the call resolved. */
async function refusal(call: Promise<unknown>) {
  try {
    await call;

    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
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
  vi.restoreAllMocks();
});

describe("session object names", () => {
  it("round-trips a minted public id through an object name", () => {
    const id = mintPublicId();

    expect(sessionObjectName(id)).toBe(`session-${id}`);
    expect(publicIdOf(sessionObjectName(id))).toBe(id);
    expect(sessionObjectName(S90001)).toBe(`session-${S90001}`);
    expect(publicIdOf(sessionObjectName(S90001))).toBe(S90001);
  });

  it("names no session object for anything but session-<canonical uuid>", () => {
    // `owner`, an unnamed object and every other name are the control plane.
    expect(publicIdOf("owner")).toBeUndefined();
    expect(publicIdOf(`rows-meter-${S90001}`)).toBeUndefined();
    expect(publicIdOf(`sessions-${S90001}`)).toBeUndefined();

    // A decimal suffix is a conversation id, never a public id: `session-12` names no session.
    expect(publicIdOf("session-12")).toBeUndefined();
    expect(publicIdOf("session-90001")).toBeUndefined();
    expect(publicIdOf(`session-${S90001.toUpperCase()}`)).toBeUndefined();

    // No suffix at all is not a session either.
    expect(publicIdOf("session-")).toBeUndefined();
  });

  it("keys a home by the canonical public id", () => {
    expect(homeKey(S90001)).toBe(`home:${S90001}`);
  });

  it("tells a local conversation id from a public id", () => {
    expect(isLocalConversationId("7")).toBe(true);
    expect(isLocalConversationId("0")).toBe(true);

    // Not the canonical decimal form of any conversation id.
    expect(isLocalConversationId("007")).toBe(false);
    expect(isLocalConversationId("")).toBe(false);
    expect(isLocalConversationId("-1")).toBe(false);
    expect(isLocalConversationId("1.5")).toBe(false);
    expect(isLocalConversationId(S90001)).toBe(false);
  });
});

describe("an object is a session object only when its name says so", () => {
  it("keeps session-, session-12 and an upper-case uuid on the control plane", async () => {
    for (const name of ["session-", "session-12", `session-${S90001.toUpperCase()}`]) {
      const object = bindings.AGENT.getByName(name);

      // `adopt` is the one call only a session object serves: every other role refuses it with
      // "session object only", before it reads or writes anything.
      expect(
        await refusal(object.adopt({ publicId: S90001, spawnKey: "spawn", model: "gpt-6-sol" })),
      ).toContain("session object only");
    }
  });
});

describe("the gate", () => {
  beforeEach(() => resetSessionHomesForTests());

  it("serves from owner and asks no homeOf while no home exists", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const homes = new Homes();
    const { env } = fakeAgent(homes);

    for (const id of [S90001, S90002, S90003])
      expect(await (await agentFor(env, id)).transcript(id)).toContain('"object":"owner"');

    // One tiny request for the whole isolate, and none of the per-session lookups.
    expect(homes.gateAsked).toBe(1);
    expect(homes.lookups).toEqual([]);

    // Still inside the minute: no second request.
    vi.setSystemTime(new Date("2026-01-01T00:00:30.000Z"));
    expect(await (await agentFor(env, S90004)).transcript(S90004)).toContain('"object":"owner"');
    expect(homes.gateAsked).toBe(1);

    // A minute on, the answer is asked again: a home may have been recorded since.
    vi.setSystemTime(new Date("2026-01-01T00:01:01.000Z"));
    expect(await (await agentFor(env, S90005)).transcript(S90005)).toContain('"object":"owner"');
    expect(homes.gateAsked).toBe(2);
    expect(homes.lookups).toEqual([]);
  });

  it("asks once, ever, once a home exists and keeps routing after the setting is turned off", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const homes = new Homes().record(S90001);
    const { env } = fakeAgent(homes);

    expect(await (await agentFor(env, S90001)).transcript(S90001)).toContain(`session-${S90001}`);
    expect(homes.gateAsked).toBe(1);

    // An hour later, still no second gate request — turning the spawn setting off cannot remove a
    // recorded home, so the gate stays true for the isolate's life.
    vi.setSystemTime(new Date("2026-01-01T01:00:00.000Z"));

    expect(await (await agentFor(env, S90001)).transcript(S90001)).toContain(`session-${S90001}`);
    expect(await (await agentFor(env, S90002)).transcript(S90002)).toContain('"object":"owner"');

    expect(homes.gateAsked).toBe(1);
  });

  it("fails closed to owner when the gate rejects, without failing the request", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const homes = new Homes().record(S90001);
    homes.gateFails = true;

    const { env } = fakeAgent(homes);

    expect(await (await agentFor(env, S90001)).transcript(S90001)).toContain('"object":"owner"');
    expect(await (await agentFor(env, S90001, { write: true })).transcript(S90001)).toContain(
      '"object":"owner"',
    );

    // Today's behaviour, logged once: no `homeOf` request, and no route error.
    expect(homes.lookups).toEqual([]);
    expect(warn.mock.calls.filter(([event]) => event === "session_home.gate")).toHaveLength(1);
  });

  it("serves from owner when homeOf rejects, logged once, instead of failing the request", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const homes = new Homes().record(S90001);
    homes.homeOfFails = true;

    const { env } = fakeAgent(homes);

    // A read, a write and the route all fall back to owner rather than answering 502.
    expect(await (await agentFor(env, S90001)).transcript(S90001)).toContain('"object":"owner"');
    expect(await (await agentFor(env, S90001, { write: true })).transcript(S90001)).toContain(
      '"object":"owner"',
    );
    expect((await call(env, `/api/sessions/${S90001}`)).status).toBe(200);

    expect(warn.mock.calls.filter(([event]) => event === "session_home.lookup")).toHaveLength(1);
  });

  it("reports whether a session has a home without asking homeOf while nothing is homed", async () => {
    const homes = new Homes();
    const { env } = fakeAgent(homes);

    expect(await sessionHasHome(env, S90001)).toBe(false);
    expect(homes.gateAsked).toBe(1);
    expect(homes.lookups).toEqual([]);
  });
});

describe("agentFor", () => {
  beforeEach(() => resetSessionHomesForTests());

  it("returns the object owner recorded, or owner when it recorded none", async () => {
    const { env } = fakeAgent(new Homes().record(S90001));

    const hosted = await agentFor(env, S90001);
    const ownerless = await agentFor(env, S90002);

    // The stubs are the fake namespace's own objects: their transcript answer names the object.
    expect(await hosted.transcript(S90001)).toContain(`session-${S90001}`);
    expect(await ownerless.transcript(S90002)).toContain('"object":"owner"');
  });

  it("remembers a home for the isolate's life and a missing one only briefly", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const homes = new Homes().record(S90001);
    const { env } = fakeAgent(homes);

    expect(await (await agentFor(env, S90001)).transcript(S90001)).toContain(`session-${S90001}`);
    expect(await (await agentFor(env, S90001)).transcript(S90001)).toContain(`session-${S90001}`);
    expect(homes.lookups).toEqual([S90001]);

    // A home is permanent: it is still trusted an hour later.
    vi.setSystemTime(new Date("2026-01-01T01:00:00.000Z"));
    expect(await (await agentFor(env, S90001)).transcript(S90001)).toContain(`session-${S90001}`);
    expect(homes.lookups).toEqual([S90001]);

    // "No home" is not: owner may record one at any moment, so it is retrusted after a few seconds.
    expect(await (await agentFor(env, S90002)).transcript(S90002)).toContain('"object":"owner"');
    expect(await (await agentFor(env, S90002)).transcript(S90002)).toContain('"object":"owner"');
    expect(homes.lookups).toEqual([S90001, S90002]);

    homes.record(S90002);

    vi.setSystemTime(new Date("2026-01-01T01:00:06.000Z"));
    expect(await (await agentFor(env, S90002)).transcript(S90002)).toContain(`session-${S90002}`);
    expect(homes.lookups).toEqual([S90001, S90002, S90002]);
  });

  it("treats a mis-recorded home as no home, and warns about it once", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const homes = new Homes()
      .record(S90001, "owner")
      .record(S90002, sessionObjectName(S90003))
      .record(S90003, `session${S90003}`)
      .record(S90004, `session-${S90004}`);

    const { env } = fakeAgent(homes);

    for (const id of [S90001, S90002, S90003])
      expect(await (await agentFor(env, id)).transcript(id)).toContain('"object":"owner"');

    // The valid record still routes, and stays cached.
    expect(await (await agentFor(env, S90004)).transcript(S90004)).toContain(`session-${S90004}`);
    expect(await (await agentFor(env, S90004)).transcript(S90004)).toContain(`session-${S90004}`);
    expect(homes.lookups).toEqual([S90001, S90002, S90003, S90004]);

    const warnings = warn.mock.calls.filter(([event]) => event === "session_home.misrecorded");
    expect(warnings.map(([, details]) => details)).toEqual([
      { session: S90001, home: "owner" },
      { session: S90002, home: `session-${S90003}` },
      { session: S90003, home: `session${S90003}` },
    ]);
  });

  it("never lets a cached negative misroute a write", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    // Another session has a home, so the gate is already true; this one gains one later.
    const homes = new Homes().record(S90001);
    const { env, served } = fakeAgent(homes);

    // A read records "no home": a write cannot trust that for a session spawned a moment later.
    expect((await call(env, `/api/sessions/${S90005}`)).status).toBe(200);
    expect(homes.lookups).toEqual([S90005]);

    homes.record(S90005);

    // The per-session "no home" answer is still fresh: a write must not trust it either.
    const message = await call(env, `/api/sessions/${S90005}/messages`, {
      method: "POST",
      body: JSON.stringify({ content: "hello", requestId: crypto.randomUUID() }),
    });

    expect(message.status).toBe(202);
    expect(served).toContainEqual({ object: `session-${S90005}`, operation: "prompt" });

    expect((await call(env, `/api/sessions/${S90005}/abort`, { method: "POST" })).status).toBe(200);
    expect(served).toContainEqual({ object: `session-${S90005}`, operation: "abort" });

    // Reads are routed correctly from now on too: the write found and cached the home.
    expect((await call(env, `/api/sessions/${S90005}`)).status).toBe(200);
    expect(served.at(-1)).toEqual({ object: `session-${S90005}`, operation: "transcript" });
  });

  it("asks the gate at most once per five seconds while nothing is homed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const homes = new Homes();
    const { env } = fakeAgent(homes);

    // A read while nothing is homed caches "no homes" for a minute and asks no per-session lookup.
    expect((await call(env, "/api/sessions/90006")).status).toBe(200);
    expect(homes.gateAsked).toBe(1);
    expect(homes.lookups).toEqual([]);

    const message = () =>
      call(env, "/api/sessions/90006/messages", {
        method: "POST",
        body: JSON.stringify({ content: "hello", requestId: crypto.randomUUID() }),
      });

    // A write inside five seconds trusts the cached answer: owner answers not-found, no gate call.
    vi.setSystemTime(new Date("2026-01-01T00:00:04.000Z"));
    expect((await message()).status).toBe(404);
    expect(homes.gateAsked).toBe(1);

    // Five seconds on, one write asks again (still false), and the next seconds trust that answer.
    vi.setSystemTime(new Date("2026-01-01T00:00:05.001Z"));
    expect((await message()).status).toBe(404);
    expect(homes.gateAsked).toBe(2);

    vi.setSystemTime(new Date("2026-01-01T00:00:09.000Z"));
    expect((await message()).status).toBe(404);
    expect(homes.gateAsked).toBe(2);
  });

  it("sends a message recorded inside the window to owner's not-found, never another conversation", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const homes = new Homes();
    const { env, served } = fakeAgent(homes);

    // The gate is asked false by a read, and the deployment's first home is recorded afterwards.
    expect((await call(env, `/api/sessions/${S90007}`)).status).toBe(200);
    expect(homes.gateAsked).toBe(1);

    homes.record(S90007);

    // Inside five seconds the write still reaches owner, which answers not-found: the sender sees an
    // error and no conversation accepts the message.
    vi.setSystemTime(new Date("2026-01-01T00:00:04.000Z"));

    const early = await call(env, `/api/sessions/${S90007}/messages`, {
      method: "POST",
      body: JSON.stringify({ content: "hello", requestId: crypto.randomUUID() }),
    });

    expect(early.status).toBe(404);
    expect(await early.json()).toEqual({ error: "Session not found" });
    expect(served.at(-1)).toEqual({ object: "owner", operation: "prompt" });
    expect(homes.gateAsked).toBe(1);

    // Once the cached answer expires, the same write reaches the session's object instead.
    vi.setSystemTime(new Date("2026-01-01T00:00:05.001Z"));

    const late = await call(env, `/api/sessions/${S90007}/messages`, {
      method: "POST",
      body: JSON.stringify({ content: "hello", requestId: crypto.randomUUID() }),
    });

    expect(late.status).toBe(202);
    expect(served.at(-1)).toEqual({ object: `session-${S90007}`, operation: "prompt" });
    expect(homes.gateAsked).toBe(2);
  });

  it("retries a read on the home when a cached 'no homes' made owner answer not-found", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const homes = new Homes();
    const { env, served } = fakeAgent(homes);

    // A public id is a UUID; a decimal id would be an owner conversation id (see the next test).
    const id = mintPublicId();

    // A read while nothing is homed caches "no homes" for a minute.
    expect((await call(env, `/api/sessions/${id}`)).status).toBe(200);
    expect(homes.gateAsked).toBe(1);

    // The session is spawned: its home is recorded, and `owner` knows no conversation for its id.
    homes.record(id);
    homes.unknownAtOwner.add(id);

    // Ten seconds later the page load still starts from the cached false, so owner answers
    // not-found; the route re-asks the gate once and retries the read on the home.
    vi.setSystemTime(new Date("2026-01-01T00:00:10.000Z"));

    const page = await call(env, `/api/sessions/${id}`);
    expect(page.status).toBe(200);
    expect(await page.json()).toEqual({ object: sessionObjectName(id), id });
    expect(homes.gateAsked).toBe(2);
    expect(served).toEqual([
      { object: "owner", operation: "transcript" },
      { object: "owner", operation: "transcript" },
      { object: sessionObjectName(id), operation: "transcript" },
    ]);

    // The gate is true for the isolate from then on: the next page load goes straight to the home.
    expect((await call(env, `/api/sessions/${id}`)).status).toBe(200);
    expect(homes.gateAsked).toBe(2);
    expect(served.at(-1)).toEqual({ object: sessionObjectName(id), operation: "transcript" });
  });

  it("does not re-ask the gate for a decimal id's not-found", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const homes = new Homes();
    const { env } = fakeAgent(homes);

    expect((await call(env, "/api/sessions/90009")).status).toBe(200);
    expect(homes.gateAsked).toBe(1);

    // A decimal id names a conversation in owner (a legacy alias): its not-found is final.
    homes.unknownAtOwner.add("12345");

    expect((await call(env, "/api/sessions/12345")).status).toBe(404);
    expect(homes.gateAsked).toBe(1);
    expect(homes.lookups).toEqual([]);
  });

  it("re-asks the gate at most once per five seconds for not-found public ids", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const homes = new Homes();
    const { env } = fakeAgent(homes);

    expect((await call(env, "/api/sessions/90010")).status).toBe(200);
    expect(homes.gateAsked).toBe(1);

    const [first, second] = [mintPublicId(), mintPublicId()];
    homes.unknownAtOwner.add(first);
    homes.unknownAtOwner.add(second);

    // The first not-found re-asks once.
    expect((await call(env, `/api/sessions/${first}`)).status).toBe(404);
    expect(homes.gateAsked).toBe(2);

    // A second one seconds later does not: the re-ask is bounded to one per write TTL.
    vi.setSystemTime(new Date("2026-01-01T00:00:02.000Z"));
    expect((await call(env, `/api/sessions/${second}`)).status).toBe(404);
    expect(homes.gateAsked).toBe(2);

    // Five seconds after that re-ask, the next not-found may ask again.
    vi.setSystemTime(new Date("2026-01-01T00:00:05.001Z"));
    expect((await call(env, `/api/sessions/${second}`)).status).toBe(404);
    expect(homes.gateAsked).toBe(3);
  });
});

describe("Worker routes through a session's home", () => {
  beforeEach(() => resetSessionHomesForTests());

  const homes = () =>
    new Homes().record(S90001, `session-${S90001}`).record(S90003, `session-${S90003}`);

  it("serves transcript, history, prompts, a message and abort from the session's object", async () => {
    const { env, served } = fakeAgent(homes());

    const transcript = await call(env, `/api/sessions/${S90001}`);
    expect(transcript.status).toBe(200);
    expect(await transcript.json()).toEqual({ object: `session-${S90001}`, id: S90001 });

    for (const [path, init, operation, status] of [
      [`/api/sessions/${S90001}/history?through=0`, {}, "history", 200],
      [`/api/sessions/${S90001}/prompts?through=0`, {}, "prompts", 200],
      [
        `/api/sessions/${S90001}/messages`,
        {
          method: "POST",
          body: JSON.stringify({ content: "hello", requestId: crypto.randomUUID() }),
        },
        "prompt",
        202,
      ],
      [`/api/sessions/${S90001}/abort`, { method: "POST" }, "abort", 200],
    ] as const) {
      const response = await call(env, path, init);
      expect(response.status).toBe(status);
      expect(served).toContainEqual({ object: `session-${S90001}`, operation });
    }
  });

  it("serves a session's archive, kept, pin, seen, title and model settings from its own object", async () => {
    const { env, served } = fakeAgent(homes());

    for (const [method, path, body] of choiceRoutes) {
      // A public id: an all-digit id is a conversation id in `owner`, never a session's home.
      const response = await call(env, path.replace(":id", S90001), {
        method,
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json" },
      });

      expect(response.status, `${method} ${path}`).toBe(200);
      // The object that hosts the session applied it, not `owner`'s copy of the id.
      expect(served.at(-1)?.object).toBe(`session-${S90001}`);
    }

    expect(
      await (
        await call(env, `/api/sessions/${S90001}`, {
          method: "PUT",
          body: JSON.stringify({
            archived: true,
            kept: true,
            pinned: true,
            seen: 1_700_000_000_000,
          }),
          headers: { "Content-Type": "application/json" },
        })
      ).json(),
    ).toEqual({ archived: true, kept: true, pinned: true, seen: 1_700_000_000_000 });

    expect(served.map(({ operation }) => operation)).toEqual([
      "updateSession",
      "renameSession",
      "configureSession",
      "updateSession",
    ]);
  });

  it("serves the same choices from owner, unchanged, for a session without a home", async () => {
    const { env, served } = fakeAgent(homes());

    for (const [method, path, body] of choiceRoutes) {
      const concrete = path.replace(":id", "90002");

      const response = await call(env, concrete, {
        method,
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json" },
      });

      // `owner` hosts this session and has no record of the id the fake was given: the route is
      // `owner`'s own, answered exactly as before session objects existed (its own not-found).
      expect(response.status, `${method} ${concrete}`).toBe(404);
      expect(served.at(-1)?.object).toBe("owner");
    }
  });

  it("retries a sidebar choice on the home after a cached 'no homes'", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const homes = new Homes();
    const { env, served } = fakeAgent(homes);
    const id = asPublicId(crypto.randomUUID());

    // A read while nothing is homed caches "no homes" for a minute.
    expect((await call(env, `/api/sessions/${id}`)).status).toBe(200);
    expect(homes.gateAsked).toBe(1);

    // The worker is spawned in that minute: its home exists, and `owner` knows no conversation for
    // its public id, so `owner` answers not-found and wrote nothing.
    homes.record(id);
    homes.unknownAtOwner.add(id);

    vi.setSystemTime(new Date("2026-01-01T00:00:10.000Z"));

    const archived = await call(env, `/api/sessions/${id}`, {
      method: "PUT",
      body: JSON.stringify({ archived: true }),
      headers: { "Content-Type": "application/json" },
    });

    expect(archived.status).toBe(200);
    expect(await archived.json()).toEqual({ archived: true });
    expect(served).toEqual([
      { object: "owner", operation: "transcript" },
      { object: "owner", operation: "updateSession" },
      { object: sessionObjectName(id), operation: "updateSession" },
    ]);
    expect(homes.gateAsked).toBe(2);
  });

  it("costs one gate answer a minute and no lookup for those choices while nothing is homed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const homes = new Homes();
    const { env } = fakeAgent(homes);

    const title = () =>
      call(env, "/api/sessions/90002/title", {
        method: "PUT",
        body: JSON.stringify({ title: "Renamed" }),
        headers: { "Content-Type": "application/json" },
      });

    // The same cached answer the refusal middleware used to ask for: no `homeOf`, and the owner's
    // own session is served by owner exactly as before.
    for (let i = 0; i < 3; i++) expect((await title()).status).toBe(404);

    expect(homes.gateAsked).toBe(1);
    expect(homes.lookups).toEqual([]);
  });

  it("normalises a public id's case, so an upper-case URL reaches the same session", async () => {
    const homes = new Homes().record(S90001);
    const { env, served } = fakeAgent(homes);
    const upper = S90001.toUpperCase();

    expect(upper).not.toBe(S90001);

    const transcript = await call(env, `/api/sessions/${upper}`);

    expect(transcript.status).toBe(200);
    // The object the canonical id names, and the id the URL carried through to its method.
    expect(await transcript.json()).toEqual({ object: sessionObjectName(S90001), id: upper });
    expect(homes.lookups).toEqual([S90001]);
    expect(served).toEqual([{ object: sessionObjectName(S90001), operation: "transcript" }]);
  });

  it("routes a minted NanoID of either length to the object its home names", async () => {
    // A 12-character id with a home record is the fixture shape only: production has never hosted
    // an object session under one (the setting has never been on). Both lengths route the same way,
    // because the gate asks `owner` for the home rather than reading the id's shape.
    for (const id of [mintPublicId(), mintObjectSessionId()]) {
      const homes = new Homes().record(id);
      const { env, served } = fakeAgent(homes);

      const transcript = await call(env, `/api/sessions/${id}`);

      expect(transcript.status).toBe(200);
      expect(await transcript.json()).toEqual({ object: sessionObjectName(id), id });
      expect(homes.lookups).toEqual([id]);
      expect(served).toEqual([{ object: sessionObjectName(id), operation: "transcript" }]);
    }
  });

  it("opens the session's events WebSocket on its own object", async () => {
    const { env, served } = fakeAgent(homes());

    const response = await call(env, `/api/sessions/${S90001}/events`, {
      headers: { Upgrade: "websocket" },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      object: `session-${S90001}`,
      url: `https://agent/?session=${S90001}`,
    });
    expect(served).toContainEqual({ object: `session-${S90001}`, operation: "fetch" });
  });

  it("retries a stream upgrade after a cached 'no homes', and only the upgrade", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const homes = new Homes();
    const { env, served } = fakeAgent(homes);
    const id = mintPublicId();

    // A read while nothing is homed caches "no homes" for a minute.
    expect((await call(env, "/api/sessions/90011")).status).toBe(200);
    expect(homes.gateAsked).toBe(1);

    // The worker is spawned in that minute: its home exists, and `owner` knows no conversation for
    // its public id, so a stream there answers not-found before it opens anything.
    homes.record(id);
    homes.unknownAtOwner.add(id);

    const stream = await call(env, `/api/sessions/${id}/events`, {
      headers: { Upgrade: "websocket" },
    });

    // The not-found opened nothing, so the retry loses no event: the stream opens on the home.
    expect(stream.status).toBe(200);
    expect(await stream.json()).toEqual({
      object: sessionObjectName(id),
      url: `https://agent/?session=${id}`,
    });
    expect(served.filter(({ operation }) => operation === "fetch")).toEqual([
      { object: "owner", operation: "fetch" },
      { object: sessionObjectName(id), operation: "fetch" },
    ]);
    expect(homes.gateAsked).toBe(2);

    // A second unknown id seconds later is not asked again: the retry is one per write TTL.
    const other = mintPublicId();
    homes.unknownAtOwner.add(other);
    vi.setSystemTime(new Date("2026-01-01T00:00:02.000Z"));

    const bounded = await call(env, `/api/sessions/${other}/events`, {
      headers: { Upgrade: "websocket" },
    });

    expect(bounded.status).toBe(404);
    expect(homes.gateAsked).toBe(2);
  });

  it("never retries a stream upgrade that got any answer but not-found", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const homes = new Homes();
    const { env, served } = fakeAgent(homes);
    const id = mintPublicId();

    // A read while nothing is homed caches "no homes" for a minute.
    expect((await call(env, "/api/sessions/90012")).status).toBe(200);
    expect(homes.gateAsked).toBe(1);

    // The home is recorded, but `owner` answers this id (a stream that opened, or any other
    // answer): an opened stream is final, so nothing is asked again or opened twice.
    homes.record(id);

    const stream = await call(env, `/api/sessions/${id}/events`, {
      headers: { Upgrade: "websocket" },
    });

    expect(stream.status).toBe(200);
    expect(await stream.json()).toEqual({ object: "owner", url: `https://agent/?session=${id}` });
    expect(served.filter(({ operation }) => operation === "fetch")).toEqual([
      { object: "owner", operation: "fetch" },
    ]);
    expect(homes.gateAsked).toBe(1);
  });

  it("keeps a session without a home, and every control-plane route, on owner", async () => {
    const { env, served } = fakeAgent(homes());

    const transcript = await call(env, `/api/sessions/${S90002}`);
    expect(transcript.status).toBe(200);
    expect(await transcript.json()).toEqual({ object: "owner", id: S90002 });

    const events = await call(env, `/api/sessions/${S90002}/events`, {
      headers: { Upgrade: "websocket" },
    });

    expect(await events.json()).toEqual({
      object: "owner",
      url: `https://agent/?session=${S90002}`,
    });

    const feed = await call(env, "/api/events", { headers: { Upgrade: "websocket" } });
    expect(await feed.json()).toEqual({ object: "owner", url: "https://agent/sessions" });

    expect(served).toEqual([
      { object: "owner", operation: "transcript" },
      { object: "owner", operation: "fetch" },
      { object: "owner", operation: "fetch" },
    ]);
  });

  it("asks owner for a session's home once, not once per request", async () => {
    const owned = homes();
    const { env } = fakeAgent(owned);

    for (let i = 0; i < 3; i++)
      expect((await call(env, `/api/sessions/${S90003}`)).status).toBe(200);

    for (let i = 0; i < 3; i++)
      expect((await call(env, `/api/sessions/${S90004}`)).status).toBe(200);

    // One lookup per session, not one per request: the positive is permanent, the negative fresh.
    expect(owned.lookups).toEqual([S90003, S90004]);
  });
});

describe("the row a homed session reads", () => {
  beforeEach(() => resetSessionHomesForTests());

  it("is built by the session's own object, not owner's row for the same id", async () => {
    const { env, served } = fakeAgent(new Homes().record(S90001));

    const response = await call(env, `/api/sessions/${S90001}/row`);

    expect(response.status).toBe(200);
    // The object that hosts the session answered from the conversation it adopted.
    expect(await response.json()).toEqual({ id: S90001, object: sessionObjectName(S90001) });
    // `owner`'s own row names the local conversation that shares the id; it is never read.
    expect(served).toEqual([{ object: sessionObjectName(S90001), operation: "sessionRow" }]);
  });

  it("is not-found when the object that hosts the session answers no row", async () => {
    const { env, served } = fakeAgent(new Homes().record(S90001).withoutRow(S90001));

    const response = await call(env, `/api/sessions/${S90001}/row`);

    // The one object that owes the row answered nothing: never `owner`'s row for the id it shares.
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: "Session not found" });
    expect(served).toEqual([{ object: sessionObjectName(S90001), operation: "sessionRow" }]);
  });

  it("is owner's own row, unchanged, for a session without a home", async () => {
    const { env, served } = fakeAgent(new Homes().record(S90001));

    const response = await call(env, `/api/sessions/${S90002}/row`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: "owner-row", local: true });
    expect(served).toEqual([{ object: "owner", operation: "sessionRow" }]);
  });

  it("costs one gate answer and no lookup while nothing is homed", async () => {
    const homes = new Homes();
    const { env } = fakeAgent(homes);

    for (let i = 0; i < 3; i++)
      expect((await call(env, `/api/sessions/${S90002}/row`)).status).toBe(200);

    // The same tiny gate ask the refusal middleware made, cached for the isolate's minute, and no
    // `homeOf` at all.
    expect(homes.gateAsked).toBe(1);
    expect(homes.lookups).toEqual([]);
  });
});

/**
 * Nothing: every per-session route is served where the session lives (`servedRoutes`), so no route
 * is left for `owner` to refuse. The list is kept as the table the route-walk test pins, and it must
 * match `index.ts`'s.
 */
const refusedRoutes: readonly (readonly [string, string, unknown, number])[] = [];

/**
 * The per-session routes this change moved to the object that hosts the session: the queue (steer,
 * interrupt, withdraw, edit, reorder), the scheduler, the CI wait and the workspace. Each reads and
 * writes only the session's own conversation, tasks, documents and sandbox, so the object that
 * hosts it answers for it. The bodies and statuses are the object's own answers, spelled by
 * `answers()` above with the object's name in them.
 */
const homedRoutes = [
  ["POST", "/api/sessions/:id/workspace", { action: "status" }, 200],
  ["POST", "/api/sessions/:id/queue/:submissionId/steer", undefined, 202],
  ["POST", "/api/sessions/:id/queue/:submissionId/interrupt", undefined, 202],
  ["DELETE", "/api/sessions/:id/queue/:submissionId", undefined, 200],
  ["POST", "/api/sessions/:id/queue/:submissionId/edit", undefined, 200],
  ["PUT", "/api/sessions/:id/queue", { order: [1] }, 200],
  ["GET", "/api/sessions/:id/scheduled", undefined, 200],
  [
    "POST",
    "/api/sessions/:id/scheduled",
    { content: "later", requestId: crypto.randomUUID(), at: "2026-01-01T00:00:00.000Z" },
    201,
  ],
  ["DELETE", "/api/sessions/:id/scheduled/:scheduleId", undefined, 200],
  ["GET", "/api/sessions/:id/wait", undefined, 200],
  ["DELETE", "/api/sessions/:id/wait", undefined, 200],
] as const;

/** The per-session routes a session object serves itself. */
const servedRoutes = [
  ["GET", "/api/sessions/:id"],
  ["GET", "/api/sessions/:id/row"],
  ["PUT", "/api/sessions/:id"],
  ["PUT", "/api/sessions/:id/title"],
  ["PUT", "/api/sessions/:id/settings"],
  ["GET", "/api/sessions/:id/history"],
  ["GET", "/api/sessions/:id/prompts"],
  ["POST", "/api/sessions/:id/messages"],
  ["POST", "/api/sessions/:id/abort"],
  ["GET", "/api/sessions/:id/events"],
  ["GET", "/api/sessions/:id/children"],
  ["POST", "/api/sessions/:id/children"],
  ["POST", "/api/sessions/:id/children/:childId/messages"],
  ["GET", "/api/sessions/:id/children/:childId"],
  ...homedRoutes.map(([method, path]) => [method, path] as const),
] as const;

/**
 * The sidebar's own choices, with the body that asks for each: the session's own metadata, so the
 * object that hosts the session applies them (index.ts's `PUT /api/sessions/:id…` routes).
 */
const choiceRoutes = [
  [
    "PUT",
    "/api/sessions/:id",
    { archived: true, kept: true, pinned: true, seen: 1_700_000_000_000 },
  ],
  ["PUT", "/api/sessions/:id/title", { title: "Renamed" }],
  ["PUT", "/api/sessions/:id/settings", { speed: "fast" }],
] as const;

/**
 * Nothing: the row route was the last one `owner` answered from the facts a homed session pushed to
 * it, and the object that hosts the session answers it itself now (as every route above). The list
 * is kept as the table the route-walk test pins, and it must match `index.ts`'s.
 */
const factsRoutes: readonly (readonly [string, string])[] = [];

/** A route pattern with concrete params, for the behaviour tests. */
const ownerRoute = (path: string) =>
  path
    .replace(":id", S90002)
    .replace(":childId", S90003)
    .replace(":submissionId", "1")
    .replace(":scheduleId", "future");

describe("every per-session route is classified", () => {
  const key = ([method, path]: readonly [string, string]) => `${method} ${path}`;

  it("has no /api/sessions/:id route outside the served, facts and refused tables", () => {
    const registered = app.routes
      .filter(({ path }) => path === "/api/sessions/:id" || path.startsWith("/api/sessions/:id/"))
      .map(({ method, path }) => `${method} ${path}`);

    expect(new Set(registered)).toEqual(
      new Set([
        ...servedRoutes.map(([method, path]) => `${method} ${path}`),
        ...factsRoutes.map(key),
        ...refusedRoutes.map(([method, path]) => `${method} ${path}`),
      ]),
    );
  });

  it("puts every one of them in exactly one table", () => {
    const tables = {
      served: servedRoutes.map(key),
      facts: factsRoutes.map(key),
      refused: refusedRoutes.map(([method, path]) => `${method} ${path}`),
    };

    // No route may sit in two tables: the refusal middleware would answer before the route, or the
    // facts path and `owner`'s own row would both claim it.
    for (const [name, routes] of Object.entries(tables))
      for (const [other, others] of Object.entries(tables))
        if (name !== other)
          expect(
            routes.filter((route) => others.includes(route)),
            `${name} and ${other}`,
          ).toEqual([]);
  });

  it("pins the tables to the middleware the Worker actually registers", () => {
    // The local tables carry the bodies and statuses the behaviour tests need; this proves the
    // refused one is the list index.ts installs, so a route cannot be added or moved on one side.
    expect(refusedRoutes.map(([method, path]) => `${method} ${path}`)).toEqual(
      ownerRefusedRoutes.map(([method, path]) => `${method} ${path}`),
    );
    expect(factsRoutes.map(key)).toEqual(
      ownerFactsRoutes.map(([method, path]) => `${method} ${path}`),
    );
  });
});

describe("nothing per-session still refuses on owner", () => {
  beforeEach(() => resetSessionHomesForTests());

  it("has no refused route left, because the session's own object serves them all", async () => {
    // This change moves the child registry to the parent's home, #309 moves the queue, scheduler, CI
    // wait and workspace, #310 the sidebar choices, and #311 the transcript the `dolly` tool reads:
    // there is no per-session route left on `owner` to refuse a homed session from.
    expect(refusedRoutes).toEqual([]);

    const { env, served } = fakeAgent(new Homes().record(S90001));
    const home = sessionObjectName(S90001);
    const statuses: number[] = [];

    // Every one of them reaches the object that hosts the session instead, never `owner`. A route
    // whose body or query is only a placeholder here answers 400 before it routes, so the count is
    // the routes that got past validation — each of those reaches exactly one object, the home.
    for (const [method, path] of servedRoutes) {
      const init: RequestInit = { method };

      if (method === "POST" || method === "PUT")
        init.body = JSON.stringify({ content: "hello", requestId: crypto.randomUUID() });

      // The events route checks the upgrade before it routes a request: a plain GET answers 426
      // without ever asking where the session lives.
      if (path.endsWith("/events")) init.headers = { Upgrade: "websocket" };

      statuses.push((await call(env, ownerRoute(path).replaceAll(S90002, S90001), init)).status);
    }

    expect(served.map(({ object }) => object)).not.toContain("owner");
    expect(new Set(served.map(({ object }) => object))).toEqual(new Set([home]));
    expect(served).toHaveLength(statuses.filter((status) => status < 400).length);
  });
});

describe("the child registry is served where the parent lives", () => {
  beforeEach(() => resetSessionHomesForTests());

  const spawn = () => ({
    method: "POST",
    body: JSON.stringify({ content: "hello", requestId: crypto.randomUUID() }),
    headers: { "Content-Type": "application/json" },
  });

  it("serves a homed session's children from its own object", async () => {
    const { env, served } = fakeAgent(new Homes().record(S90001));
    const home = sessionObjectName(S90001);

    expect((await call(env, `/api/sessions/${S90001}/children`)).status).toBe(200);
    expect((await call(env, `/api/sessions/${S90001}/children`, spawn())).status).toBe(202);
    expect(
      (await call(env, `/api/sessions/${S90001}/children/${S90003}/messages`, spawn())).status,
    ).toBe(202);
    expect((await call(env, `/api/sessions/${S90001}/children/${S90003}`)).status).toBe(200);

    // The parent's registry is its own document: every one of them reached the object that hosts
    // the parent, never `owner`'s conversations.
    expect(served.map(({ object }) => object)).toEqual([home, home, home, home]);
    expect(served.map(({ operation }) => operation)).toEqual([
      "children",
      "spawnChild",
      "sendChild",
      "childStatus",
    ]);
  });

  it("serves them from owner, unchanged, for a session without a home", async () => {
    const { env, served } = fakeAgent(new Homes());

    expect((await call(env, "/api/sessions/90001/children")).status).toBe(200);
    expect((await call(env, "/api/sessions/90001/children", spawn())).status).toBe(202);
    expect((await call(env, "/api/sessions/90001/children/90003/messages", spawn())).status).toBe(
      202,
    );
    expect((await call(env, "/api/sessions/90001/children/90003")).status).toBe(200);

    expect(new Set(served.map(({ object }) => object))).toEqual(new Set(["owner"]));
  });
});

describe("routes the object that hosts the session serves itself", () => {
  beforeEach(() => resetSessionHomesForTests());

  it("serves every one of them from the session's own object, for a homed session", async () => {
    const { env, served } = fakeAgent(new Homes().record(S90002));

    for (const [method, path, body, status] of homedRoutes) {
      const request: RequestInit = { method };

      if (body !== undefined) {
        request.body = JSON.stringify(body);
        request.headers = { "Content-Type": "application/json" };
      }

      const concrete = ownerRoute(path);
      const response = await call(env, concrete, request);

      expect(response.status, `${method} ${concrete}`).toBe(status);
      // The object that hosts the session answered, not `owner`'s conversation of the same number.
      expect(served.at(-1)?.object).toBe(sessionObjectName(S90002));
      expect(await response.text()).toContain(sessionObjectName(S90002));
    }

    expect(served.map(({ object }) => object)).not.toContain("owner");
  });

  it("serves every one of them from owner, unchanged, for a session without a home", async () => {
    // A home exists somewhere, so the gate is true and every route asks for a lookup: this session
    // still has none of its own, and `owner` serves it exactly as it does today.
    const { env, served } = fakeAgent(new Homes().record(S90001));

    for (const [method, path, body, status] of homedRoutes) {
      const request: RequestInit = { method };

      if (body !== undefined) {
        request.body = JSON.stringify(body);
        request.headers = { "Content-Type": "application/json" };
      }

      const concrete = ownerRoute(path);
      const response = await call(env, concrete, request);

      expect(response.status, `${method} ${concrete}`).toBe(status);
      expect(served.at(-1)?.object).toBe("owner");
      expect(await response.text()).toContain('"owner"');
    }

    expect(new Set(served.map(({ object }) => object))).toEqual(new Set(["owner"]));
  });

  it("costs one gate answer and no lookup for each of them while nothing is homed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const homes = new Homes();
    const { env } = fakeAgent(homes);

    for (const [method, path, body] of homedRoutes) {
      const init: RequestInit = { method };

      if (body !== undefined) {
        init.body = JSON.stringify(body);
        init.headers = { "Content-Type": "application/json" };
      }

      await call(env, ownerRoute(path), init);
    }

    // Every route reused the one cached answer, exactly as the refusal middleware did: no `homeOf`
    // and no gate request of its own while nothing is homed. (A read trusts "no homes" for a
    // minute and a write for five seconds; both are cached, so one ask covers them all.)
    expect(homes.lookups).toEqual([]);
    expect(homes.gateAsked).toBe(1);
  });

  it("never serves a numeric conversation id from a session object", async () => {
    // `owner` has a conversation 90001 whose public alias is a homed worker's public id: a home
    // exists for the alias, so `homeOf("90001")` answers that worker's object name.
    const publicId = S90001;
    const homes = new Homes().record(publicId).alias("90001", publicId);
    const { env, served } = fakeAgent(homes);

    // Silence the one log line a mis-recorded answer writes: a recorded name that does not match the
    // id the URL carries is no home (the next test covers that warning).
    vi.spyOn(console, "warn").mockImplementation(() => {});

    // The numeric id names the conversation in `owner`: the request is served there, never by the
    // object its alias is homed in.
    expect((await call(env, "/api/sessions/90001/scheduled")).status).toBe(200);
    expect(served.at(-1)).toEqual({ object: "owner", operation: "scheduledPrompts" });

    // The public id the home was recorded for is served by that object.
    expect((await call(env, `/api/sessions/${publicId}/scheduled`)).status).toBe(200);
    expect(served.at(-1)).toEqual({
      object: sessionObjectName(publicId),
      operation: "scheduledPrompts",
    });

    // The numeric id never reached it.
    expect(served.filter(({ object }) => object === sessionObjectName(publicId))).toHaveLength(1);
  });

  it("finds a home recorded after a cached 'no homes' for a write, never for a read's window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const homes = new Homes();
    const { env, served } = fakeAgent(homes);

    // Nothing homed yet: a read caches "no homes" for a minute.
    expect((await call(env, `/api/sessions/${S90001}/scheduled`)).status).toBe(200);
    expect(homes.gateAsked).toBe(1);

    // The session is spawned into its own object a moment later.
    homes.record(S90001);

    // Six seconds on, a write does not trust the read's minute: it finds the home and the queue
    // action reaches the object that hosts the session.
    vi.setSystemTime(new Date("2026-01-01T00:00:06.000Z"));
    expect(
      (await call(env, `/api/sessions/${S90001}/queue/1/steer`, { method: "POST" })).status,
    ).toBe(202);
    expect(served.at(-1)?.object).toBe(sessionObjectName(S90001));
  });
});

describe("Worker routes through a real Agent object", () => {
  beforeEach(() => resetSessionHomesForTests());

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

  /**
   * Record a remote session's home and its first facts, as a spawn does: the home, the parent it
   * reports to and the gate's flag in one write, then the push its object makes from its own
   * conversation (agent.ts's `createRemoteChild` and `sessionFacts`). Used by the row test, whose id
   * also names a local conversation here: the push is what `owner`'s list shows for the session,
   * and the route must answer from the object instead.
   */
  const recordHome = async (
    publicId: PublicSessionId,
    options: { title?: string; running?: boolean; activity?: string } = {},
  ) => {
    await runInDurableObject(owner(), (_, state) =>
      state.storage.put({
        [homeKey(publicId)]: sessionObjectName(publicId),
        [remoteParentKey(publicId)]: "parent-session",
        "homes:any": true,
      }),
    );

    const stored = await owner().sessionFacts({
      publicId,
      seq: 1,
      row: {
        id: publicId,
        model: "gpt-6-sol",
        title: options.title ?? "Pushed by the worker",
        repository: "",
        updatedAt: Date.now(),
      },
      running: options.running ?? false,
      ...(options.activity !== undefined && { activity: options.activity }),
      at: Date.now(),
    });

    // A stopped push also answers whether the wake step ran; a running one owes no wake.
    expect(stored).toEqual(
      options.running === true ? { stored: true } : { stored: true, woke: true },
    );
  };

  it("serves a session from owner until owner records a home, then from that object", async () => {
    await signIn();
    await connectOpenAI();

    const created = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
    expect(created.status).toBe(201);

    const { id } = await created.json<{ id: string }>();
    const transcript = () => SELF.fetch(`https://worker/api/sessions/${id}`, { headers });

    // No home recorded: this is the control plane's copy, exactly as today.
    expect((await transcript()).status).toBe(200);

    // `createRemoteSession` records the home and the gate's flag in one write; nothing else moves
    // the session. Writing both keys here is what that spawn writes.
    await runInDurableObject(owner(), (_, state) =>
      state.storage.put({
        [homeKey(id)]: sessionObjectName(asPublicId(id)),
        "homes:any": true,
      }),
    );

    // The gate's "no homes" answer is cached briefly, so the request still reaches owner for a
    // moment. (A write inside five seconds would too; this is a read, trusted for a minute.)
    expect((await transcript()).status).toBe(200);

    // The object named `session-<id>` hosts nothing yet, so the route's own 404 proves the request
    // stopped going to owner's copy.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + 61_000));

    expect((await transcript()).status).toBe(404);
  });

  it("serves a legacy UUID session, in either case the link was typed", async () => {
    await signIn();

    // The storage a session created before NanoIDs has: a UUID alias under `session:` and its
    // reverse. Fixture setup only; production still never rewrites an id, and nothing is migrated.
    const legacy = crypto.randomUUID();

    await runInDurableObject(owner(), async (agent) => {
      const conversation = await agent["harness"].createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: { model: { provider: "openai", modelId: "gpt-6-sol" } },
        },
        BACKGROUND_CONTEXT,
      );

      await agent["ctx"].storage.put({
        [`session:${legacy}`]: conversation.id,
        [`session-alias:${conversation.id}`]: legacy,
      });
    });

    const lower = await SELF.fetch(`https://worker/api/sessions/${legacy}`, { headers });
    expect(lower.status).toBe(200);

    // Every stored alias key is canonical, so the same UUID in another case must name the same
    // session: not a second one, and not nothing.
    const upper = await SELF.fetch(`https://worker/api/sessions/${legacy.toUpperCase()}`, {
      headers,
    });

    expect(upper.status).toBe(200);
    expect(await upper.text()).toBe(await lower.text());
  });

  it("mints a 12-character NanoID for a new web session, whose conversation lives in owner", async () => {
    await signIn();
    await connectOpenAI();

    const created = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
    expect(created.status).toBe(201);

    const { id } = await created.json<{ id: string }>();

    expect(id).toMatch(/^[0-9a-z]{12}$/);
    expect(id).not.toMatch(/^[0-9]+$/);
    // The object-hosted shape (16 characters) is minted only for a session in its own object.
    expect(isObjectSessionId(id)).toBe(false);
  });

  it("answers /row for an upper-case id the same cold and after a list build", async () => {
    await signIn();
    await connectOpenAI();

    const created = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
    expect(created.status).toBe(201);

    const { id } = await created.json<{ id: string }>();
    const upper = id.toUpperCase();

    expect(upper).not.toBe(id);

    // Cold row store: the route answers from the live list.
    const cold = await SELF.fetch(`https://worker/api/sessions/${upper}/row`, { headers });
    expect(cold.status).toBe(200);

    const coldBody = await cold.text();

    // A list read builds and stores the rows; the same question now takes the stored path. Both
    // paths must name the same session, not merely both answer something.
    const list = await SELF.fetch("https://worker/api/sessions", { headers });
    expect(list.status).toBe(200);

    const warm = await SELF.fetch(`https://worker/api/sessions/${upper}/row`, { headers });
    expect(warm.status).toBe(200);
    expect(await warm.text()).toBe(coldBody);

    // The canonical id is the same row too.
    const canonical = await SELF.fetch(`https://worker/api/sessions/${id}/row`, { headers });
    expect(await canonical.text()).toBe(coldBody);
  });

  it("answers a homed session's row from its own object, never owner's row for the same id", async () => {
    await signIn();
    await connectOpenAI();

    const created = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
    expect(created.status).toBe(201);

    const { id } = await created.json<{ id: string }>();

    const other = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
    expect(other.status).toBe(201);

    const { id: noFacts } = await other.json<{ id: string }>();

    // The home is recorded for an id `owner` also has a conversation for, which is the collision
    // this route must not fall into: `owner`'s row is a different session's.
    const publicId = asPublicId(id);

    await recordHome(publicId, {
      title: "Moved the fixtures",
      running: true,
      activity: "Editing test/session-home.test.ts",
    });

    // The id really does name a local conversation here, with a row of its own.
    expect((await owner().sessionRow(id))?.id).toBe(id);

    // The object named `session-<id>` hosts no session, so the route answers not-found rather than
    // that local row: the row comes from the object that serves the session, or from nowhere.
    const shared = await SELF.fetch(`https://worker/api/sessions/${publicId}/row`, { headers });

    expect(shared.status).toBe(404);
    expect(await shared.json()).toEqual({ error: "Session not found" });

    // The same for a home with no adoption at all: never the local row.
    await runInDurableObject(owner(), (_, state) =>
      state.storage.put({
        [homeKey(noFacts)]: sessionObjectName(asPublicId(noFacts)),
        [remoteParentKey(noFacts)]: "parent-session",
        "homes:any": true,
      }),
    );

    const missing = await SELF.fetch(`https://worker/api/sessions/${noFacts}/row`, { headers });

    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: "Session not found" });
  });

  it("answers a row from an adopted object before it has pushed any facts", async () => {
    await signIn();
    await connectOpenAI();

    const publicId = mintPublicId();
    const name = sessionObjectName(publicId);

    // The records a spawn writes, and nothing else: the home, the parent it reports to and the
    // gate's flag. No `remote-facts:` — the object has not pushed, so `owner` has no row at all.
    await runInDurableObject(owner(), (_, state) =>
      state.storage.put({
        [homeKey(publicId)]: name,
        [remoteParentKey(publicId)]: "parent-session",
        "homes:any": true,
      }),
    );

    // `adopt` is the object's own entry point; the facts push starts at `published`, which this
    // does not call.
    await bindings.AGENT.getByName(name).adopt({
      publicId,
      spawnKey: crypto.randomUUID(),
      model: "gpt-6-luna",
    });

    expect(await owner().remoteFact(publicId)).toBeUndefined();

    const response = await SELF.fetch(`https://worker/api/sessions/${publicId}/row`, { headers });

    // The object answers from the conversation it adopted: the 404 the route gave until the first
    // push is gone the moment the session is adopted, and `owner`'s copy of the id (a local
    // conversation, if any) is still never the answer.
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: publicId });

    // ...and it answered nothing from `owner`'s stored facts: there still are none.
    expect(await owner().remoteFact(publicId)).toBeUndefined();
  });

  it("answers not-found for a write inside the gate's five-second window, touching no conversation", async () => {
    await signIn();
    await connectOpenAI();

    // The owner's own session, whose transcript must not gain the message below.
    const created = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
    expect(created.status).toBe(201);

    const { id: ownerSession } = await created.json<{ id: string }>();
    const transcript = () => SELF.fetch(`https://worker/api/sessions/${ownerSession}`, { headers });

    // Pin the clock at real now, then ask the gate (false) with a read: the write lands four seconds
    // later, inside the window a write may still trust the cached "no homes".
    const t0 = Date.now();

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);

    const before = await (await transcript()).text();

    // The deployment's first home, as `createRemoteSession` records it: a spawned session's UUID.
    const spawned = mintPublicId();

    await runInDurableObject(owner(), (_, state) =>
      state.storage.put({
        [homeKey(spawned)]: sessionObjectName(spawned),
        "homes:any": true,
      }),
    );

    vi.setSystemTime(t0 + 4_000);

    // Inside the window the message reaches owner, which knows no such session: the sender sees a
    // 404, and the owner's own conversation is untouched — it is never another conversation's input.
    const message = await SELF.fetch(`https://worker/api/sessions/${spawned}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: "must not land", requestId: crypto.randomUUID() }),
    });

    expect(message.status).toBe(404);
    expect(await message.json()).toEqual({ error: "Session not found" });
    expect(await (await transcript()).text()).toBe(before);
  });
});
