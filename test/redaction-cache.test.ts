import { env } from "cloudflare:workers";
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { mockFetch } from "./titles";
import { remoteFactsKey, remoteParentKey, type SessionFacts } from "../src/session-facts";
import { sessionObjectName } from "../src/session-home";

/**
 * `owner`'s in-memory redaction list (redaction-secrets.ts), through real Durable Objects and
 * storage: the receipt paths that used to re-read the credentials and every MCP server's auth
 * record on every push, report and borrow, and the writers that must invalidate it.
 *
 * Every writer here is one `owner` really exposes — `Credentials.put`/`refreshStoredCredential`
 * (what saving and rotating a credential call), `McpConnections.add` and `McpConnections.saveToken`
 * (what Settings > Connections calls) — and every read is a real `storage.get`. Only outbound
 * fetches (the OAuth token endpoint and Vercel's token check) are simulated.
 */

const owner = () => env.AGENT.getByName("owner");

/** Values no generic pattern in `redact` catches, so only the redaction list can mask them. */
const SAVED = "cache-probe-saved-credential";
const ROTATED_ACCESS = "cache-probe-rotated-access";
const ROTATED_REFRESH = "cache-probe-rotated-refresh";
const HEADER = "cache-probe-mcp-header-value";
const TOKEN = "cache-probe-mcp-oauth-token";

/** The storage keys the redaction list is made of: the credential batch, servers and their auth. */
const isRedactionKey = (key: string) =>
  key.startsWith("credential:") || key === "mcp:servers" || key.startsWith("mcp:auth:");

/**
 * Count the storage reads that make up the redaction list on this object's instance. A batched
 * get of credential keys counts once, as storage counts it; the MCP server map and each server's
 * auth record are one each.
 */
function instrumentRedactionReads(state: DurableObjectState) {
  const storage = state.storage;
  const original = storage.get.bind(storage);
  const reads: string[] = [];

  storage.get = (async (...args: never[]) => {
    const first: unknown = args[0];
    const requested = Array.isArray(first) ? first : [first];

    if (requested.some((key) => typeof key === "string" && isRedactionKey(key))) reads.push("list");

    // SAFETY: the instrumented get forwards exactly the arguments the caller passed.
    return (original as (...forwarded: never[]) => Promise<unknown>)(...args);
  }) as typeof storage.get;

  return reads;
}

/** Record a home for `publicId`, as `owner`'s spawn does, so a facts push is accepted. */
async function recordHome(publicId: string, parent = "90001") {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [`home:${publicId}`]: sessionObjectName(publicId),
      [remoteParentKey(publicId)]: parent,
      "homes:any": true,
    }),
  );
}

function factsFor(publicId: string, seq: number, title = "A worker in its own object"): SessionFacts {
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

/** One accepted push, and the facts `owner` stored for it. */
async function push(publicId: string, seq: number, title = "A worker in its own object") {
  expect(await owner().sessionFacts(factsFor(publicId, seq, title))).toEqual({ stored: true });

  return runInDurableObject(owner(), (_, state) =>
    state.storage.get<SessionFacts>(remoteFactsKey(publicId)),
  );
}

/** The secret list `ownerSecrets` serves a session object, read on `owner` itself. */
const ownerSecrets = () => runInDurableObject(owner(), (agent) => agent["ownerSecrets"]());

afterEach(() => {
  vi.restoreAllMocks();
});

it("redacts N accepted facts pushes with one load of the list, not one per push", async () => {
  const publicId = crypto.randomUUID();

  await recordHome(publicId);

  const reads = await runInDurableObject(owner(), (_, state) =>
    instrumentRedactionReads(state),
  );

  // The list's first read: the batched credential get and the server map. There are no MCP
  // servers yet, so no auth record is read.
  await push(publicId, 1);
  expect(reads).toHaveLength(2);

  // Every later push is a cache hit: `owner` re-redacts each one, and reads nothing.
  for (let seq = 2; seq <= 6; seq++) await push(publicId, seq);

  expect(reads).toHaveLength(2);
  expect((await push(publicId, 7))?.seq).toBe(7);
  expect(reads).toHaveLength(2);
}, 20_000);

it("redacts with a credential saved after the list was loaded", async () => {
  const publicId = crypto.randomUUID();

  await recordHome(publicId);

  // Prime the list, then save the credential through the same store every sign-in uses.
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

  // Prime the list with the old tokens.
  expect(await ownerSecrets()).toContain("cache-probe-old-access");

  // `ownerRefreshCredential` is Pi's refresh path in `owner`: it rotates the stored token.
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

  // Adding a server writes the server map, headers included.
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

  // The server's own token check: the pasted token is validated live, then stored as its grant.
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
    const reads = instrumentRedactionReads(state);
    const mcp = agent["mcp"];
    const original = mcp.secrets.bind(mcp);
    let failures = 2;

    // Two loads fail at the MCP half, after the credentials half was read; then it works again.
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

    // The failure is an error, never a list: a title saved now would not be persisted unredacted.
    const titleError = await agent["titleSecrets"]().then(
      () => undefined,
      (cause: unknown) => String(cause),
    );

    // Neither failure was kept: this load reads the real list, with the stored secret.
    const beforeRetry = reads.length;
    const list = await agent["ownerSecrets"]();
    const afterRetry = reads.length - beforeRetry;
    const cachedAt = reads.length;
    const again = await agent["ownerSecrets"]();

    return { error, titleError, list, afterRetry, again, afterAgain: reads.length - cachedAt };
  });

  expect(result.error).toContain("cache-probe-load-failed");
  expect(result.titleError).toContain("cache-probe-load-failed");
  expect(result.list).toContain(SAVED);
  expect(result.afterRetry).toBe(2);

  // And the successful load is kept: the next read costs nothing.
  expect(result.again).toContain(SAVED);
  expect(result.afterAgain).toBe(0);
}, 20_000);

it("loads the list again after an eviction", async () => {
  const secret = "cache-probe-evicted-credential";

  await runInDurableObject(owner(), (agent) =>
    Effect.runPromise(agent["credentials"].put("opencode-go", { type: "api_key", key: secret })),
  );
  expect(await ownerSecrets()).toContain(secret);

  await evictDurableObject(owner());

  const read = await runInDurableObject(owner(), async (agent, state) => {
    const reads = instrumentRedactionReads(state);
    const first = await agent["ownerSecrets"]();
    const afterFirst = reads.length;
    const second = await agent["ownerSecrets"]();

    return { first, afterFirst, afterSecond: reads.length, second };
  });

  // The evicted object's memory is gone: the first read loads the list, and the second keeps it.
  expect(read.first).toContain(secret);
  expect(read.afterFirst).toBe(2);
  expect(read.second).toContain(secret);
  expect(read.afterSecond).toBe(2);
}, 20_000);
