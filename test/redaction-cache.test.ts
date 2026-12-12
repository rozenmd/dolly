import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { mockFetch } from "./titles";
import { remoteFactsKey, remoteParentKey, type SessionFacts } from "../src/session-facts";
import { sessionObjectNameOf } from "./session-id";

const owner = () => env.AGENT.getByName("owner");

const SAVED = "cache-probe-saved-credential";
const ROTATED_ACCESS = "cache-probe-rotated-access";
const ROTATED_REFRESH = "cache-probe-rotated-refresh";
const HEADER = "cache-probe-mcp-header-value";
const TOKEN = "cache-probe-mcp-oauth-token";

const isRedactionKey = (key: string) =>
  key.startsWith("credential:") || key === "mcp:servers" || key.startsWith("mcp:auth:");

function recordStorageGets(state: DurableObjectState) {
  // SAFETY: the spy records each overload's arguments as the values the caller passed; the
  // helper reads only the first, whatever its shape.
  return vi.spyOn(state.storage, "get").mock.calls as unknown[][];
}

function redactionReads(calls: readonly unknown[][]) {
  return calls.filter(([first]) => {
    const keys = Array.isArray(first) ? first : [first];

    return keys.some((key) => Schema.is(Schema.String)(key) && isRedactionKey(key));
  }).length;
}

async function recordHome(publicId: string, parent = "90001") {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [`home:${publicId}`]: sessionObjectNameOf(publicId),
      [remoteParentKey(publicId)]: parent,
      "homes:any": true,
    }),
  );
}

function factsFor(
  publicId: string,
  seq: number,
  title = "A worker in its own object",
): SessionFacts {
  return {
    publicId,
    seq,
    row: {
      id: publicId,
      model: "gpt-6-sol",
      title,
      repository: "",
      updatedAt: Date.now(),
    },
    running: false,
    at: Date.now(),
  };
}

async function push(publicId: string, seq: number, title = "A worker in its own object") {
                                                                                          
  expect(await owner().sessionFacts(factsFor(publicId, seq, title))).toEqual({
    stored: true,
    woke: true,
  });

  return runInDurableObject(owner(), (_, state) =>
    state.storage.get<SessionFacts>(remoteFactsKey(publicId)),
  );
}

const ownerSecrets = () => runInDurableObject(owner(), (agent) => agent["ownerSecrets"]());

afterEach(() => {
  vi.restoreAllMocks();
});

it("redacts N accepted facts pushes with one load of the list, not one per push", async () => {
  const publicId = crypto.randomUUID();

  await recordHome(publicId);
  await evictDurableObject(owner());

  const calls = await runInDurableObject(owner(), (_, state) => recordStorageGets(state));

  await push(publicId, 1);
  expect(redactionReads(calls)).toBe(2);

  for (let seq = 2; seq <= 6; seq++) await push(publicId, seq);

  expect(redactionReads(calls)).toBe(2);
  expect((await push(publicId, 7))?.seq).toBe(7);
  expect(redactionReads(calls)).toBe(2);
}, 20_000);

it("redacts with a credential saved after the list was loaded", async () => {
  const publicId = crypto.randomUUID();

  await recordHome(publicId);

  expect(await ownerSecrets()).not.toContain(SAVED);
  await runInDurableObject(owner(), (agent) =>
    Effect.runPromise(agent["credentials"].put("opencode-go", { type: "api_key", key: SAVED })),
  );

  const stored = await push(publicId, 1, `before ${SAVED} after`);

  expect(stored?.row.title).toBe("before [redacted] after");
}, 20_000);

it("redacts with a credential rotated after the list was loaded", async () => {
  const publicId = crypto.randomUUID();

  await recordHome(publicId);
  await runInDurableObject(owner(), (agent) =>
    Effect.runPromise(
      agent["credentials"].put("openai", {
        type: "oauth",
        access: "cache-probe-old-access",
        refresh: "cache-probe-old-refresh",
        expires: 0,
        clientId: "cache-probe-client",
        scopes: [],
      }),
    ),
  );

  expect(await ownerSecrets()).toContain("cache-probe-old-access");

  mockFetch(async () =>
    Response.json({
      access_token: ROTATED_ACCESS,
      refresh_token: ROTATED_REFRESH,
      expires_in: 3_600,
      scope: "openid chatgpt.tokens.use.direct",
    }),
  );

  expect(await owner().ownerRefreshCredential("openai")).toMatchObject({
    access: ROTATED_ACCESS,
    refresh: ROTATED_REFRESH,
  });

  const stored = await push(publicId, 1, `access ${ROTATED_ACCESS} refresh ${ROTATED_REFRESH}`);

  expect(stored?.row.title).toBe("access [redacted] refresh [redacted]");
}, 20_000);

it("redacts with an MCP header stored after the list was loaded", async () => {
  const publicId = crypto.randomUUID();

  await recordHome(publicId);
  expect(await ownerSecrets()).not.toContain(HEADER);

  expect(
    await owner().mcpAdd({
      name: "probe",
      url: "https://mcp.example.test",
      headers: { "X-Api-Key": HEADER },
    }),
  ).toEqual({ ok: true });

  const stored = await push(publicId, 1, `header ${HEADER}`);

  expect(stored?.row.title).toBe("header [redacted]");
}, 20_000);

it("redacts with an MCP OAuth token written after the list was loaded", async () => {
  const publicId = crypto.randomUUID();

  await recordHome(publicId);

  mockFetch(async (input) => {
    expect(String(input)).toBe("https://api.vercel.com/v2/user");

    return Response.json({ user: { id: "example" } });
  });

  expect(await owner().mcpAdd({ name: "vercel", url: "https://mcp.vercel.com" })).toEqual({
    ok: true,
  });
  expect(await ownerSecrets()).not.toContain(TOKEN);
  expect(await owner().mcpToken("vercel", TOKEN)).toEqual({ ok: true });

  const stored = await push(publicId, 1, `token ${TOKEN}`);

  expect(stored?.row.title).toBe("token [redacted]");
}, 20_000);

it("retries a failed load instead of keeping an empty list", async () => {
  await runInDurableObject(owner(), (agent) =>
    Effect.runPromise(agent["credentials"].put("opencode-go", { type: "api_key", key: SAVED })),
  );

  const result = await runInDurableObject(owner(), async (agent, state) => {
    const calls = recordStorageGets(state);
    const mcp = agent["mcp"];
    const original = mcp.secrets.bind(mcp);
    let failures = 2;

    mcp.secrets = async () => {
      if (failures > 0) {
        failures--;

        throw new Error("cache-probe-load-failed");
      }

      return original();
    };

    const error = await agent["ownerSecrets"]().then(
      () => undefined,
      (cause: unknown) => String(cause),
    );

    const titleError = await agent["titleSecrets"]().then(
      () => undefined,
      (cause: unknown) => String(cause),
    );

    const beforeRetry = redactionReads(calls);
    const list = await agent["ownerSecrets"]();
    const afterRetry = redactionReads(calls) - beforeRetry;
    const cachedAt = redactionReads(calls);
    const again = await agent["ownerSecrets"]();

    return {
      error,
      titleError,
      list,
      afterRetry,
      again,
      afterAgain: redactionReads(calls) - cachedAt,
    };
  });

  expect(result.error).toContain("cache-probe-load-failed");
  expect(result.titleError).toContain("cache-probe-load-failed");
  expect(result.list).toContain(SAVED);
  expect(result.afterRetry).toBe(2);

  expect(result.again).toContain(SAVED);
  expect(result.afterAgain).toBe(0);
}, 20_000);

it("starts a fresh load for a caller that arrives after a secret was written", async () => {
  const result = await runInDurableObject(owner(), async (agent) => {
    let release: () => void = () => {};
    let reached: () => void = () => {};
    let reachedSecond: () => void = () => {};

    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    const firstReached = new Promise<void>((resolve) => {
      reached = resolve;
    });

    const secondReached = new Promise<void>((resolve) => {
      reachedSecond = resolve;
    });

    const mcp = agent["mcp"];
    const original = mcp.secrets.bind(mcp);
    let calls = 0;

    mcp.secrets = async () => {
      const call = ++calls;

      if (call === 1) {
        reached();

        await held;
      } else if (call === 2) reachedSecond();

      return original();
    };

    const before = agent["ownerSecrets"]();

    await firstReached;
    await Effect.runPromise(
      agent["credentials"].put("opencode-go", { type: "api_key", key: SAVED }),
    );

    const after = agent["ownerSecrets"]();

    await Promise.race([secondReached, new Promise<void>((resolve) => setTimeout(resolve, 100))]);
    release();

    const afterList = await after;
    await before;

    const later = await agent["ownerSecrets"]();

    return { after: afterList.includes(SAVED), later: later.includes(SAVED) };
  });

  expect(result.after).toBe(true);
  expect(result.later).toBe(true);
}, 20_000);

it("loads the list again after an eviction", async () => {
  const secret = "cache-probe-evicted-credential";

  await runInDurableObject(owner(), (agent) =>
    Effect.runPromise(agent["credentials"].put("opencode-go", { type: "api_key", key: secret })),
  );
  expect(await ownerSecrets()).toContain(secret);

  await evictDurableObject(owner());

  const read = await runInDurableObject(owner(), async (agent, state) => {
    const calls = recordStorageGets(state);
    const first = await agent["ownerSecrets"]();
    const afterFirst = redactionReads(calls);
    const second = await agent["ownerSecrets"]();

    return { first, afterFirst, afterSecond: redactionReads(calls), second };
  });

  expect(read.first).toContain(secret);
  expect(read.afterFirst).toBe(2);
  expect(read.second).toContain(secret);
  expect(read.afterSecond).toBe(2);
}, 20_000);
