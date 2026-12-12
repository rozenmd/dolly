import { env as bindings } from "cloudflare:workers";
import { SELF, listDurableObjectIds, runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import app, {
  factsRoutes as ownerFactsRoutes,
  refusedRoutes as ownerRefusedRoutes,
} from "../src/index";
import { agentFor, homeKey, resetSessionHomesForTests, sessionHasHome } from "../src/session-home";
import { reportTotals, type RowsReport } from "../src/rows-meter";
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
import { CLAUDE_TRANSPORT_KEY } from "../src/claude-code";
import { asPublicId } from "./session-id";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";

const TOKEN = "test-session-token";

const pub = (n: number) => {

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

const owner = () => bindings.AGENT.getByName("owner");

type Served = { object: string; operation: string };

class Homes {
  readonly recorded = new Map<string, string>();

  get anyHome() {
    return this.recorded.size > 0;
  }

  gateAsked = 0;

  gateFails = false;

  homeOfFails = false;

  readonly unknownAtOwner = new Set<string>();

  readonly rowless = new Set<string>();

  lookups: string[] = [];

  readonly aliases = new Map<string, string>();

  record(publicId: PublicSessionId, objectName = sessionObjectName(publicId)) {
    this.recorded.set(publicId, objectName);

    return this;
  }

  alias(id: string, publicId: PublicSessionId) {
    this.aliases.set(id, publicId);

    return this;
  }

  withoutRow(publicId: PublicSessionId) {
    this.rowless.add(publicId);

    return this;
  }
}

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

      return homes.recorded.get(homes.aliases.get(id) ?? id);
    },

    authSession: async (token: string) =>
      token === TOKEN ? { login: "octocat", ownerId: 1, expires: Date.now() + 86_400_000 } : null,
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

      return name === "owner" ? undefined : { accepted: id };
    },
    abort: async (id: string) => {
      record("abort");

      return { aborted: id };
    },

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

      if (name === "owner") return { id: "owner-row", local: true };

      return homes.rowless.has(id) ? undefined : { id, object: name };
    },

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

      if (name === "owner" && session !== null && homes.unknownAtOwner.has(session))
        return new Response("Session not found", { status: 404 });

      return Response.json({ object: name, url: request.url });
    },
  };
}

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

beforeEach(signIn);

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
                                                                             
    expect(publicIdOf("owner")).toBeUndefined();
    expect(publicIdOf(`rows-meter-${S90001}`)).toBeUndefined();
    expect(publicIdOf(`sessions-${S90001}`)).toBeUndefined();

    expect(publicIdOf("session-12")).toBeUndefined();
    expect(publicIdOf("session-90001")).toBeUndefined();
    expect(publicIdOf(`session-${S90001.toUpperCase()}`)).toBeUndefined();

    expect(publicIdOf("session-")).toBeUndefined();
  });

  it("keys a home by the canonical public id", () => {
    expect(homeKey(S90001)).toBe(`home:${S90001}`);
  });

  it("tells a local conversation id from a public id", () => {
    expect(isLocalConversationId("7")).toBe(true);
    expect(isLocalConversationId("0")).toBe(true);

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

    expect(homes.gateAsked).toBe(1);
    expect(homes.lookups).toEqual([]);

    vi.setSystemTime(new Date("2026-01-01T00:00:30.000Z"));
    expect(await (await agentFor(env, S90004)).transcript(S90004)).toContain('"object":"owner"');
    expect(homes.gateAsked).toBe(1);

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

    expect(homes.lookups).toEqual([]);
    expect(warn.mock.calls.filter(([event]) => event === "session_home.gate")).toHaveLength(1);
  });

  it("serves from owner when homeOf rejects, logged once, instead of failing the request", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const homes = new Homes().record(S90001);
    homes.homeOfFails = true;

    const { env } = fakeAgent(homes);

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

    vi.setSystemTime(new Date("2026-01-01T01:00:00.000Z"));
    expect(await (await agentFor(env, S90001)).transcript(S90001)).toContain(`session-${S90001}`);
    expect(homes.lookups).toEqual([S90001]);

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

    const homes = new Homes().record(S90001);
    const { env, served } = fakeAgent(homes);

    expect((await call(env, `/api/sessions/${S90005}`)).status).toBe(200);
    expect(homes.lookups).toEqual([S90005]);

    homes.record(S90005);

    const message = await call(env, `/api/sessions/${S90005}/messages`, {
      method: "POST",
      body: JSON.stringify({ content: "hello", requestId: crypto.randomUUID() }),
    });

    expect(message.status).toBe(202);
    expect(served).toContainEqual({ object: `session-${S90005}`, operation: "prompt" });

    expect((await call(env, `/api/sessions/${S90005}/abort`, { method: "POST" })).status).toBe(200);
    expect(served).toContainEqual({ object: `session-${S90005}`, operation: "abort" });

    expect((await call(env, `/api/sessions/${S90005}`)).status).toBe(200);
    expect(served.at(-1)).toEqual({ object: `session-${S90005}`, operation: "transcript" });
  });

  it("asks the gate at most once per five seconds while nothing is homed", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const homes = new Homes();
    const { env } = fakeAgent(homes);

    expect((await call(env, "/api/sessions/90006")).status).toBe(200);
    expect(homes.gateAsked).toBe(1);
    expect(homes.lookups).toEqual([]);

    const message = () =>
      call(env, "/api/sessions/90006/messages", {
        method: "POST",
        body: JSON.stringify({ content: "hello", requestId: crypto.randomUUID() }),
      });

    vi.setSystemTime(new Date("2026-01-01T00:00:04.000Z"));
    expect((await message()).status).toBe(404);
    expect(homes.gateAsked).toBe(1);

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

    expect((await call(env, `/api/sessions/${S90007}`)).status).toBe(200);
    expect(homes.gateAsked).toBe(1);

    homes.record(S90007);

    vi.setSystemTime(new Date("2026-01-01T00:00:04.000Z"));

    const early = await call(env, `/api/sessions/${S90007}/messages`, {
      method: "POST",
      body: JSON.stringify({ content: "hello", requestId: crypto.randomUUID() }),
    });

    expect(early.status).toBe(404);
    expect(await early.json()).toEqual({ error: "Session not found" });
    expect(served.at(-1)).toEqual({ object: "owner", operation: "prompt" });
    expect(homes.gateAsked).toBe(1);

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

    const id = mintPublicId();

    expect((await call(env, `/api/sessions/${id}`)).status).toBe(200);
    expect(homes.gateAsked).toBe(1);

    homes.record(id);
    homes.unknownAtOwner.add(id);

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

    expect((await call(env, `/api/sessions/${first}`)).status).toBe(404);
    expect(homes.gateAsked).toBe(2);

    vi.setSystemTime(new Date("2026-01-01T00:00:02.000Z"));
    expect((await call(env, `/api/sessions/${second}`)).status).toBe(404);
    expect(homes.gateAsked).toBe(2);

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
                                                                                              
      const response = await call(env, path.replace(":id", S90001), {
        method,
        body: JSON.stringify(body),
        headers: { "Content-Type": "application/json" },
      });

      expect(response.status, `${method} ${path}`).toBe(200);
                                                                                    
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

    expect((await call(env, `/api/sessions/${id}`)).status).toBe(200);
    expect(homes.gateAsked).toBe(1);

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
                                                                                           
    expect(await transcript.json()).toEqual({ object: sessionObjectName(S90001), id: upper });
    expect(homes.lookups).toEqual([S90001]);
    expect(served).toEqual([{ object: sessionObjectName(S90001), operation: "transcript" }]);
  });

  it("routes a 12-character NanoID to the object its home names", async () => {

    const id = mintPublicId();
    const homes = new Homes().record(id);
    const { env, served } = fakeAgent(homes);

    const transcript = await call(env, `/api/sessions/${id}`);

    expect(transcript.status).toBe(200);
    expect(await transcript.json()).toEqual({ object: sessionObjectName(id), id });
    expect(homes.lookups).toEqual([id]);
    expect(served).toEqual([{ object: sessionObjectName(id), operation: "transcript" }]);
  });

  it("routes a 16-character NanoID to `session-<id>` from its shape, asking owner nothing", async () => {

    const id = mintObjectSessionId();
    const homes = new Homes();
    const { env, served } = fakeAgent(homes);

    const transcript = await call(env, `/api/sessions/${id}`);

    expect(transcript.status).toBe(200);
    expect(await transcript.json()).toEqual({ object: sessionObjectName(id), id });
    expect(homes.gateAsked).toBe(0);
    expect(homes.lookups).toEqual([]);
    expect(served).toEqual([{ object: sessionObjectName(id), operation: "transcript" }]);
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

    expect((await call(env, "/api/sessions/90011")).status).toBe(200);
    expect(homes.gateAsked).toBe(1);

    homes.record(id);
    homes.unknownAtOwner.add(id);

    const stream = await call(env, `/api/sessions/${id}/events`, {
      headers: { Upgrade: "websocket" },
    });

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

    expect((await call(env, "/api/sessions/90012")).status).toBe(200);
    expect(homes.gateAsked).toBe(1);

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

    expect(owned.lookups).toEqual([S90003, S90004]);
  });
});

describe("the row a homed session reads", () => {
  beforeEach(() => resetSessionHomesForTests());

  it("is built by the session's own object, not owner's row for the same id", async () => {
    const { env, served } = fakeAgent(new Homes().record(S90001));

    const response = await call(env, `/api/sessions/${S90001}/row`);

    expect(response.status).toBe(200);
                                                                                   
    expect(await response.json()).toEqual({ id: S90001, object: sessionObjectName(S90001) });
                                                                                           
    expect(served).toEqual([{ object: sessionObjectName(S90001), operation: "sessionRow" }]);
  });

  it("is not-found when the object that hosts the session answers no row", async () => {
    const { env, served } = fakeAgent(new Homes().record(S90001).withoutRow(S90001));

    const response = await call(env, `/api/sessions/${S90001}/row`);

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

    expect(homes.gateAsked).toBe(1);
    expect(homes.lookups).toEqual([]);
  });
});

const refusedRoutes: readonly (readonly [string, string, unknown, number])[] = [];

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

const choiceRoutes = [
  [
    "PUT",
    "/api/sessions/:id",
    { archived: true, kept: true, pinned: true, seen: 1_700_000_000_000 },
  ],
  ["PUT", "/api/sessions/:id/title", { title: "Renamed" }],
  ["PUT", "/api/sessions/:id/settings", { speed: "fast" }],
] as const;

const factsRoutes: readonly (readonly [string, string])[] = [];

const meterRoutes = [["GET", "/api/debug/rows/:id"]] as const;

const ownerRoute = (path: string) =>
  path
    .replace(":id", S90002)
    .replace(":childId", S90003)
    .replace(":submissionId", "1")
    .replace(":scheduleId", "future");

const routeFor = (path: string, id: string) => {
  const concrete = path
    .replace(":id", id)
    .replace(":childId", S90003)
    .replace(":submissionId", "1")
    .replace(":scheduleId", "future");

  if (path.endsWith("/history") || path.endsWith("/prompts")) return `${concrete}?through=999999`;

  return path === "/api/debug/rows/:id" ? `${concrete}?hours=1` : concrete;
};

const routeBodies: readonly (readonly [string, () => object])[] = [
  ["PUT /api/sessions/:id", () => ({ archived: true })],
  ["PUT /api/sessions/:id/title", () => ({ title: "Renamed" })],
  ["PUT /api/sessions/:id/settings", () => ({ speed: "fast" })],
  ["PUT /api/sessions/:id/queue", () => ({ order: [1] })],
  ["POST /api/sessions/:id/messages", () => ({ content: "hello", requestId: crypto.randomUUID() })],
  ["POST /api/sessions/:id/children", () => ({ content: "hello", requestId: crypto.randomUUID() })],
  [
    "POST /api/sessions/:id/children/:childId/messages",
    () => ({ content: "hello", requestId: crypto.randomUUID() }),
  ],
  ["POST /api/sessions/:id/workspace", () => ({ action: "status" })],
  [
    "POST /api/sessions/:id/scheduled",
    () => ({ content: "later", requestId: crypto.randomUUID(), at: "2026-01-01T00:00:00.000Z" }),
  ],
];

function routeInit(method: string, path: string): RequestInit {
  const body = routeBodies.find(([key]) => key === `${method} ${path}`)?.[1]();

  const init: RequestInit = { method, headers: { ...headers } };

  if (body !== undefined) {
    init.body = JSON.stringify(body);
    init.headers = { ...headers, "Content-Type": "application/json" };
  }

  if (path.endsWith("/events")) init.headers = { ...headers, Upgrade: "websocket" };

  return init;
}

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

    for (const [name, routes] of Object.entries(tables))
      for (const [other, others] of Object.entries(tables))
        if (name !== other)
          expect(
            routes.filter((route) => others.includes(route)),
            `${name} and ${other}`,
          ).toEqual([]);
  });

  it("pins the tables to the middleware the Worker actually registers", () => {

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

    expect(refusedRoutes).toEqual([]);

    const { env, served } = fakeAgent(new Homes().record(S90001));
    const home = sessionObjectName(S90001);
    const statuses: number[] = [];

    for (const [method, path] of servedRoutes) {
      const init: RequestInit = { method };

      if (method === "POST" || method === "PUT")
        init.body = JSON.stringify({ content: "hello", requestId: crypto.randomUUID() });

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

describe("a 16-character id names its own object", () => {
  beforeEach(() => resetSessionHomesForTests());

  it("routes every served route there without asking owner which object serves it", async () => {

    const homes = new Homes();
    const { env, served } = fakeAgent(homes);
    const id = mintObjectSessionId();
    const home = sessionObjectName(id);
    const statuses: number[] = [];

    for (const [method, path] of [...servedRoutes, ...factsRoutes])
      statuses.push((await call(env, routeFor(path, id), routeInit(method, path))).status);

    expect(homes.gateAsked).toBe(0);
    expect(homes.lookups).toEqual([]);

    expect(served.map(({ object }) => object)).not.toContain("owner");
    expect(new Set(served.map(({ object }) => object))).toEqual(new Set([home]));

    expect(statuses.filter((status) => status >= 400)).toEqual([]);
  });

  it("normalises the case before it reads the shape", async () => {
    const homes = new Homes();
    const { env, served } = fakeAgent(homes);
    const id = mintObjectSessionId();
    const upper = id.toUpperCase();

    expect(upper).not.toBe(id);

    const transcript = await call(env, `/api/sessions/${upper}`);

    expect(transcript.status).toBe(200);
                                                                                           
    expect(await transcript.json()).toEqual({ object: sessionObjectName(id), id: upper });
    expect(homes.gateAsked).toBe(0);
    expect(served).toEqual([{ object: sessionObjectName(id), operation: "transcript" }]);
  });

  it("keeps a 12-character, UUID and decimal id on exactly today's path", async () => {
                                                                                                
    const cold = new Homes();
    const { env } = fakeAgent(cold);
    const twelve = mintPublicId();
    const uuid = crypto.randomUUID();

    for (const id of [twelve, uuid, "90001", "1234567890123456"])
      expect(await (await agentFor(env, id)).transcript(id)).toContain('"object":"owner"');

    expect(cold.gateAsked).toBe(1);
    expect(cold.lookups).toEqual([]);

    resetSessionHomesForTests();

    const warm = new Homes().record(twelve);
    const second = fakeAgent(warm);

    expect(await (await agentFor(second.env, twelve)).transcript(twelve)).toContain(
      sessionObjectName(twelve),
    );

    for (const id of [uuid, "90002", "1234567890123456"])
      expect(await (await agentFor(second.env, id)).transcript(id)).toContain('"object":"owner"');

    expect(warm.gateAsked).toBe(1);
    expect(warm.lookups).toEqual([twelve, uuid, "90002", "1234567890123456"]);

    const objectId = mintObjectSessionId();

    expect(await (await agentFor(second.env, objectId)).transcript(objectId)).toContain(
      sessionObjectName(objectId),
    );
    expect(warm.gateAsked).toBe(1);
    expect(warm.lookups).toEqual([twelve, uuid, "90002", "1234567890123456"]);
  });
});

describe("the access gates run before a 16-character id is routed", () => {
  beforeEach(() => resetSessionHomesForTests());

  it("answers the Access refusal before any object is addressed", async () => {
    const homes = new Homes();
    const { env, served } = fakeAgent(homes);
    const id = mintObjectSessionId();

    const response = await app.fetch(
      new Request(`https://worker/api/sessions/${id}`, { headers }),
      {
        ...env,
        ACCESS_LOCAL_DEV: "false",
        ACCESS_TEAM_DOMAIN: "example-team.cloudflareaccess.com",
        ACCESS_AUD: "test-access-application-audience",
      },
      // SAFETY: no route under test reads the execution context.
      {} as ExecutionContext,
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Cloudflare Access authentication required" });
    expect(served).toEqual([]);
    expect(homes.gateAsked).toBe(0);
    expect(homes.lookups).toEqual([]);
  });

  it("answers the sign-in refusal before any object is addressed", async () => {
    const homes = new Homes();
    const { env, served } = fakeAgent(homes);
    const id = mintObjectSessionId();

    const response = await app.fetch(
      new Request(`https://worker/api/sessions/${id}`),
      env,
      // SAFETY: no route under test reads the execution context.
      {} as ExecutionContext,
    );

    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: "Sign in with GitHub" });
    expect(served).toEqual([]);
    expect(homes.gateAsked).toBe(0);
    expect(homes.lookups).toEqual([]);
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
                                                                                                   
      expect(served.at(-1)?.object).toBe(sessionObjectName(S90002));
      expect(await response.text()).toContain(sessionObjectName(S90002));
    }

    expect(served.map(({ object }) => object)).not.toContain("owner");
  });

  it("serves every one of them from owner, unchanged, for a session without a home", async () => {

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

    expect(homes.lookups).toEqual([]);
    expect(homes.gateAsked).toBe(1);
  });

  it("never serves a numeric conversation id from a session object", async () => {

    const publicId = S90001;
    const homes = new Homes().record(publicId).alias("90001", publicId);
    const { env, served } = fakeAgent(homes);

    vi.spyOn(console, "warn").mockImplementation(() => {});

    expect((await call(env, "/api/sessions/90001/scheduled")).status).toBe(200);
    expect(served.at(-1)).toEqual({ object: "owner", operation: "scheduledPrompts" });

    expect((await call(env, `/api/sessions/${publicId}/scheduled`)).status).toBe(200);
    expect(served.at(-1)).toEqual({
      object: sessionObjectName(publicId),
      operation: "scheduledPrompts",
    });

    expect(served.filter(({ object }) => object === sessionObjectName(publicId))).toHaveLength(1);
  });

  it("finds a home recorded after a cached 'no homes' for a write, never for a read's window", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

    const homes = new Homes();
    const { env, served } = fakeAgent(homes);

    expect((await call(env, `/api/sessions/${S90001}/scheduled`)).status).toBe(200);
    expect(homes.gateAsked).toBe(1);

    homes.record(S90001);

    vi.setSystemTime(new Date("2026-01-01T00:00:06.000Z"));
    expect(
      (await call(env, `/api/sessions/${S90001}/queue/1/steer`, { method: "POST" })).status,
    ).toBe(202);
    expect(served.at(-1)?.object).toBe(sessionObjectName(S90001));
  });
});

describe("Worker routes through a real Agent object", () => {
  beforeEach(() => resetSessionHomesForTests());

  const connectOpenAI = () =>
    runInDurableObject(owner(), (_, state) =>
      state.storage.put("credential:openai", {
        type: "oauth",
        access: `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`,
        refresh: "test-refresh",
        expires: Date.now() + 3_600_000,
      }),
    );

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

    expect((await transcript()).status).toBe(200);

    await runInDurableObject(owner(), (_, state) =>
      state.storage.put({
        [homeKey(id)]: sessionObjectName(asPublicId(id)),
        "homes:any": true,
      }),
    );

    expect((await transcript()).status).toBe(200);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + 61_000));

    expect((await transcript()).status).toBe(404);
  });

  it("serves a legacy UUID session, in either case the link was typed", async () => {
    await signIn();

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

    const cold = await SELF.fetch(`https://worker/api/sessions/${upper}/row`, { headers });
    expect(cold.status).toBe(200);

    const coldBody = await cold.text();

    const list = await SELF.fetch("https://worker/api/sessions", { headers });
    expect(list.status).toBe(200);

    const warm = await SELF.fetch(`https://worker/api/sessions/${upper}/row`, { headers });
    expect(warm.status).toBe(200);
    expect(await warm.text()).toBe(coldBody);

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

    const publicId = asPublicId(id);

    await recordHome(publicId, {
      title: "Moved the fixtures",
      running: true,
      activity: "Editing test/session-home.test.ts",
    });

    expect((await owner().sessionRow(id))?.id).toBe(id);

    const shared = await SELF.fetch(`https://worker/api/sessions/${publicId}/row`, { headers });

    expect(shared.status).toBe(404);
    expect(await shared.json()).toEqual({ error: "Session not found" });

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

    await runInDurableObject(owner(), (_, state) =>
      state.storage.put({
        [homeKey(publicId)]: name,
        [remoteParentKey(publicId)]: "parent-session",
        "homes:any": true,
      }),
    );

    await bindings.AGENT.getByName(name).adopt({
      publicId,
      spawnKey: crypto.randomUUID(),
      model: "gpt-6-luna",
    });

    expect(await owner().remoteFact(publicId)).toBeUndefined();

    const response = await SELF.fetch(`https://worker/api/sessions/${publicId}/row`, { headers });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: publicId });

    expect(await owner().remoteFact(publicId)).toBeUndefined();
  });

  it("answers not-found for a write inside the gate's five-second window, touching no conversation", async () => {
    await signIn();
    await connectOpenAI();

    const created = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
    expect(created.status).toBe(201);

    const { id: ownerSession } = await created.json<{ id: string }>();
    const transcript = () => SELF.fetch(`https://worker/api/sessions/${ownerSession}`, { headers });

    const t0 = Date.now();

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(t0);

    const before = await (await transcript()).text();

    const spawned = mintPublicId();

    await runInDurableObject(owner(), (_, state) =>
      state.storage.put({
        [homeKey(spawned)]: sessionObjectName(spawned),
        "homes:any": true,
      }),
    );

    vi.setSystemTime(t0 + 4_000);

    const message = await SELF.fetch(`https://worker/api/sessions/${spawned}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: "must not land", requestId: crypto.randomUUID() }),
    });

    expect(message.status).toBe(404);
    expect(await message.json()).toEqual({ error: "Session not found" });
    expect(await (await transcript()).text()).toBe(before);
  });

  const answer = (text: string) =>
    new Response(
      [
        {
          type: "response.created",
          response: { id: "resp_spawn", status: "in_progress", output: [] },
        },
        {
          type: "response.output_item.done",
          output_index: 0,
          item: {
            type: "message",
            id: "msg_spawn",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text, annotations: [] }],
          },
        },
        {
          type: "response.completed",
          response: { id: "resp_spawn", status: "completed", output: [] },
        },
      ]
        .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
        .join(""),
      { headers: { "Content-Type": "text/event-stream" } },
    );

  it("answers a guessed 16-character id as owner answers an unknown id, and writes no session record", async () => {
    await signIn();

    await runInDurableObject(owner(), (_, state) =>
      state.storage.put(CLAUDE_TRANSPORT_KEY, "claude-code"),
    );

    const guessed = mintObjectSessionId();
    const unknown = mintPublicId();
    const home = bindings.AGENT.getByName(sessionObjectName(guessed));

    const calls = async () => {
      await runInDurableObject(owner(), (agent) => agent["rows"].flush());

      const report = await SELF.fetch("https://worker/api/debug/rows?hours=1", { headers });

      expect(report.status).toBe(200);

      // SAFETY: the body is the debug route's own `RowsReport` (rows-meter.ts).
      return reportTotals((await report.json()) as RowsReport).calls;
    };

    const before = await calls();

    for (const [method, path] of [...servedRoutes, ...factsRoutes, ...meterRoutes]) {
      const routed = await SELF.fetch(
        `https://worker${routeFor(path, guessed)}`,
        routeInit(method, path),
      );

      const today = await SELF.fetch(
        `https://worker${routeFor(path, unknown)}`,
        routeInit(method, path),
      );

      expect({ path, status: routed.status, body: await routed.text() }).toEqual({
        path,
        status: today.status,
        body: await today.text(),
      });
    }

    const after = await calls();
    const delta = (key: string) => (after[key] ?? 0) - (before[key] ?? 0);

    expect(delta("ownerServices.defaults")).toBeGreaterThanOrEqual(1);
    expect(delta("ownerServices.secrets")).toBe(0);
    expect(delta("ownerServices.rowOrigin")).toBe(0);

    expect(
      (await listDurableObjectIds(bindings.AGENT)).some((objectId) => objectId.equals(home.id)),
    ).toBe(true);

    expect(
      await runInDurableObject(home, async (_, state) => ({
        keys: [...(await state.storage.list()).keys()],
        sessions: state.storage.sql
          .exec<{ n: number }>("select count(*) as n from session_list")
          .one().n,
        conversations: state.storage.sql
          .exec<{ n: number }>("select count(*) as n from conversations")
          .one().n,
      })),
    ).toEqual({ keys: [], sessions: 0, conversations: 0 });

    const started = await runInDurableObject(home, async (agent, state) => ({
      schema: [
        ...state.storage.sql.exec<{ name: string }>(
          "select name from sqlite_master where type = 'table'",
        ),
      ].map((row) => row.name),
      seeds: state.storage.sql.exec<{ n: number }>("select count(*) as n from durable_schema").one()
        .n,
      alarm: await state.storage.getAlarm(),
      transport: agent["claudeTransport"],
    }));

    expect(started).toMatchObject({
                                                                                   
      schema: expect.arrayContaining(["session_list", "conversations", "durable_schema"]),

      alarm: null,
                                                                       
      transport: "claude-code",
    });

    expect(started.seeds).toBeGreaterThan(0);

    expect(await owner().homeOf(guessed)).toBeUndefined();
    expect(await owner().hasHomes()).toBe(false);
  });

  it("routes a spawned worker's 16-character id to the object home:<id> names", async () => {
    mockFetch(async () => answer("Working in my own object"));

    await signIn();
    await connectOpenAI();

    const created = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
    expect(created.status).toBe(201);

    const { id: parent } = await created.json<{ id: string }>();

    await owner().setSessionObjects(true);

    const spawned = await owner().spawnChild(parent, {
      content: "Own object, own id",
      requestId: crypto.randomUUID(),
    });

    if (!spawned || "error" in spawned)
      throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

    const publicId = asPublicId(spawned.id);
    const home = sessionObjectName(publicId);

    expect(isObjectSessionId(publicId)).toBe(true);
    expect(await owner().homeOf(publicId)).toBe(home);

    const recorded = await runInDurableObject(owner(), (_, state) =>
      state.storage.get<string>(homeKey(publicId)),
    );

    expect(recorded).toBe(home);

    expect((await agentFor(bindings, spawned.id)).id.name).toBe(recorded);
    expect(await sessionHasHome(bindings, spawned.id)).toBe(true);

    const transcript = await SELF.fetch(`https://worker/api/sessions/${spawned.id}`, { headers });

    expect(transcript.status).toBe(200);
    expect(await transcript.text()).toContain("Own object, own id");

    expect((await agentFor(bindings, parent)).id.name).toBe("owner");
  }, 30_000);
});
