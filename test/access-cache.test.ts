import { env } from "cloudflare:workers";
import { sign } from "hono/jwt";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { authorizeAccess, resetAccessKeyCache } from "../src/access";
import app from "../src/index";
import { headers as signedIn, signIn } from "./session";

const team = "cache-team.cloudflareaccess.com";
const certsUrl = `https://${team}/cdn-cgi/access/certs`;
const audience = "cache-test-audience";

type SigningKey = JsonWebKey & { kid: string; alg: "RS256" };

let first: { private: SigningKey; public: SigningKey };
let rotated: { private: SigningKey; public: SigningKey };

beforeAll(async () => {
  const generate = async (kid: string) => {
    const pair = await crypto.subtle.generateKey(
      {
        name: "RSASSA-PKCS1-v1_5",
        modulusLength: 2048,
        publicExponent: new Uint8Array([1, 0, 1]),
        hash: "SHA-256",
      },
      true,
      ["sign", "verify"],
    );

    if (!("privateKey" in pair)) throw new Error("Expected an RSA key pair");

    const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    const publicJwk = await crypto.subtle.exportKey("jwk", pair.publicKey);

    if (privateJwk instanceof ArrayBuffer || publicJwk instanceof ArrayBuffer)
      throw new Error("Expected exported JWKs");

    // SAFETY: these are the JWK fields Web Crypto just exported; the kid and alg are set here.
    return {
      private: { ...privateJwk, kid, alg: "RS256" } as SigningKey,
      public: { ...publicJwk, kid, alg: "RS256" } as SigningKey,
    };
  };

  first = await generate("first-key");
  rotated = await generate("rotated-key");
});

beforeEach(resetAccessKeyCache);

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Claims = { iss: string; aud: string[]; exp: number };

function claims(overrides: Partial<Claims> = {}): Claims {
  return {
    iss: `https://${team}`,
    aud: [audience],
    exp: Math.floor(Date.now() / 1_000) + 3_600,
    ...overrides,
  };
}

function token(overrides: Partial<Claims> = {}, key: SigningKey = first.private) {
  return sign(claims(overrides), key, "RS256");
}

function verify(assertion: string) {
  return Effect.runPromise(
    authorizeAccess(
      new Request("https://worker/api/sessions", {
        headers: { "Cf-Access-Jwt-Assertion": assertion },
      }),
      {
        ...env,
        ACCESS_LOCAL_DEV: "false",
        ACCESS_TEAM_DOMAIN: team,
        ACCESS_AUD: audience,
      },
    ),
  );
}

/** Serves a certificate set and counts how often verification actually fetches it. */
function certificates(
  respond: (call: number) => Response | Promise<Response> = () =>
    Response.json({ keys: [first.public] }),
) {
  const calls = { fetches: 0 };

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(String(input)).toBe(certsUrl);
    expect(init?.redirect).toBe("manual");

    calls.fetches += 1;

    return respond(calls.fetches);
  });

  return calls;
}

it("fetches the key set once across many verifications", async () => {
  const calls = certificates();
  const assertion = await token();

  for (let i = 0; i < 100; i++) expect(await verify(assertion)).toBe("allowed");

  expect(calls.fetches).toBe(1);
});

it("reuses the key set for ten minutes and refetches once it expires", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

  const calls = certificates();
  const assertion = await token();

  expect(await verify(assertion)).toBe("allowed");
  expect(calls.fetches).toBe(1);

  vi.setSystemTime(new Date("2026-01-01T00:09:59.000Z"));
  expect(await verify(assertion)).toBe("allowed");
  expect(calls.fetches).toBe(1);

  vi.setSystemTime(new Date("2026-01-01T00:10:01.000Z"));
  expect(await verify(assertion)).toBe("allowed");
  expect(calls.fetches).toBe(2);
});

it("honours a shorter Cache-Control max-age than the ten minute default", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

  const calls = certificates(
    () =>
      new Response(JSON.stringify({ keys: [first.public] }), {
        headers: { "Cache-Control": "public, max-age=60" },
      }),
  );

  const assertion = await token();

  expect(await verify(assertion)).toBe("allowed");
  expect(calls.fetches).toBe(1);

  vi.setSystemTime(new Date("2026-01-01T00:00:59.000Z"));
  expect(await verify(assertion)).toBe("allowed");
  expect(calls.fetches).toBe(1);

  vi.setSystemTime(new Date("2026-01-01T00:01:01.000Z"));
  expect(await verify(assertion)).toBe("allowed");
  expect(calls.fetches).toBe(2);
});

it("refetches once for an unknown kid and then verifies with the rotated key", async () => {
  const calls = certificates((call) =>
    Response.json({ keys: call === 1 ? [first.public] : [rotated.public] }),
  );

  expect(await verify(await token())).toBe("allowed");
  expect(calls.fetches).toBe(1);

  const rotatedAssertion = await token({}, rotated.private);
  expect(await verify(rotatedAssertion)).toBe("allowed");
  expect(calls.fetches).toBe(2);

  expect(await verify(rotatedAssertion)).toBe("allowed");
  expect(calls.fetches).toBe(2);
});

it("does not roll back a newer key set when an older cold fetch completes last", async () => {
  const started = Promise.withResolvers<void>();
  const stalled = Promise.withResolvers<Response>();

  const calls = certificates((call) => {
    if (call === 1) {
      started.resolve();

      return stalled.promise;
    }

    return Response.json({ keys: [rotated.public] });
  });

  const oldAssertion = await token();
  const newAssertion = await token({}, rotated.private);
  const older = verify(oldAssertion);
  await started.promise;

  try {
    expect(await verify(newAssertion)).toBe("allowed");
  } finally {
    stalled.resolve(Response.json({ keys: [first.public] }));
  }

  expect(await older).toBe("denied");
  expect(await verify(newAssertion)).toBe("allowed");
  expect(calls.fetches).toBe(2);
});

it.each(["healthy", "stalled", "failed"] as const)(
  "allows concurrent rotated-key requests when the first refresh is %s",
  async (state) => {
    const started = Promise.withResolvers<void>();
    const stalled = Promise.withResolvers<Response>();
    const fresh = () => Response.json({ keys: [rotated.public] });

    const calls = certificates((call) => {
      if (call === 1) return Response.json({ keys: [first.public] });

      if (call === 2) {
        started.resolve();

        return stalled.promise;
      }

      return fresh();
    });

    expect(await verify(await token())).toBe("allowed");
    const assertion = await token({}, rotated.private);
    const earlier = verify(assertion);
    await started.promise;
    const followers = Array.from({ length: 6 }, () => verify(assertion));

    if (state === "healthy") stalled.resolve(fresh());

    if (state === "failed") stalled.resolve(new Response(null, { status: 503 }));

    try {
      expect(await Promise.all(followers)).toEqual(Array(6).fill("allowed"));
    } finally {
      stalled.resolve(fresh());
    }

    expect(await earlier).toBe(state === "failed" ? "unavailable" : "allowed");
    expect(calls.fetches).toBe(state === "healthy" ? 2 : 3);
  },
);

it("bounds rotation recovery attempts during a sustained key service outage", async () => {
  const calls = certificates((call) =>
    call === 1 ? Response.json({ keys: [first.public] }) : new Response(null, { status: 503 }),
  );

  expect(await verify(await token())).toBe("allowed");
  const assertion = await token({}, rotated.private);

  for (let i = 0; i < 8; i++) expect(await verify(assertion)).toBe("unavailable");
  expect(calls.fetches).toBe(3); // warm-up, refresh, recovery
});

it("allows overlapping non-cacheable cert responses without making them reusable", async () => {
  const started = Promise.withResolvers<void>();
  const stalled = Promise.withResolvers<Response>();

  const fresh = () =>
    Response.json({ keys: [first.public] }, { headers: { "Cache-Control": "max-age=0" } });

  const calls = certificates((call) => {
    if (call !== 1) return fresh();
    started.resolve();

    return stalled.promise;
  });

  const assertion = await token();
  const earlier = verify(assertion);
  await started.promise;

  try {
    expect(await verify(assertion)).toBe("allowed");
  } finally {
    stalled.resolve(fresh());
  }

  expect(await earlier).toBe("allowed");
  const completed = calls.fetches;
  expect(completed).toBeLessThanOrEqual(3);
  expect(await verify(assertion)).toBe("allowed");
  expect(calls.fetches).toBe(completed + 1);
});

it("denies an already-expired assertion without consulting an unavailable cert service", async () => {
  const calls = certificates(() => new Response(null, { status: 503 }));
  expect(await verify(await token({ exp: Math.floor(Date.now() / 1_000) }))).toBe("denied");
  expect(calls.fetches).toBe(0);
});

it("does not refetch repeated unknown kids within the floor", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

  const calls = certificates();
  const rotatedAssertion = await token({}, rotated.private);

  expect(await verify(await token())).toBe("allowed");
  expect(calls.fetches).toBe(1);

  expect(await verify(rotatedAssertion)).toBe("denied");
  expect(calls.fetches).toBe(2);

  for (let i = 0; i < 10; i++) expect(await verify(rotatedAssertion)).toBe("denied");
  expect(calls.fetches).toBe(2);

  vi.setSystemTime(new Date("2026-01-01T00:00:31.000Z"));
  expect(await verify(rotatedAssertion)).toBe("denied");
  expect(calls.fetches).toBe(3);
});

it("still rejects expired, wrong-audience, wrong-issuer and badly signed tokens with a warm cache", async () => {
  const calls = certificates();
  const valid = await token();

  expect(await verify(valid)).toBe("allowed");
  expect(calls.fetches).toBe(1);

  const tampered = valid.split(".");
  tampered[1] = btoa(JSON.stringify({ ...claims(), sub: "forged" })).replaceAll("=", "");

  for (const invalid of [
    await token({ exp: 1 }),
    await token({ aud: ["other-application"] }),
    await token({ iss: "https://other.cloudflareaccess.com" }),
    await sign(claims(), "attacker-controlled-key", "HS256"),
    tampered.join("."),
  ]) {
    expect(await verify(invalid)).toBe("denied");
  }

  expect(calls.fetches).toBe(1);
});

it("rejects when certificates cannot be fetched and nothing is cached", async () => {
  const calls = certificates(() => new Response("unavailable", { status: 503 }));

  expect(await verify(await token())).toBe("unavailable");
  expect(calls.fetches).toBe(1);
});

it("does not fall back to stale keys when refreshing them fails", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

  const calls = certificates((call) =>
    call === 1
      ? Response.json({ keys: [first.public] })
      : new Response("unavailable", { status: 503 }),
  );

  const assertion = await token();

  expect(await verify(assertion)).toBe("allowed");
  expect(calls.fetches).toBe(1);

  vi.setSystemTime(new Date("2026-01-01T00:10:01.000Z"));
  expect(await verify(assertion)).toBe("unavailable");
  expect(calls.fetches).toBe(2);

  expect(await verify(assertion)).toBe("unavailable");
  expect(calls.fetches).toBe(3);
});

it("keeps cached trust when a rotation refetch fails", async () => {
  const calls = certificates((call) =>
    call === 1 ? Response.json({ keys: [first.public] }) : new Response(null, { status: 500 }),
  );

  const assertion = await token();

  expect(await verify(assertion)).toBe("allowed");
  expect(calls.fetches).toBe(1);

  expect(await verify(await token({}, rotated.private))).toBe("unavailable");
  expect(calls.fetches).toBe(2);

  // The failed refetch left the fresh, unextended key set alone: the original key still verifies.
  expect(await verify(assertion)).toBe("allowed");
  expect(calls.fetches).toBe(2);
});

// app.request exercises the HTTP handler in workerd. Both requests run in the test's
// execution context: this fixture models a stalled cert service, not a client disconnect.
it.each(["failure", "timeout"] as const)(
  "serves a later valid request without waiting for an earlier key load (%s)",
  async (outcome) => {
    await signIn();
    const assertion = await token();
    const started = Promise.withResolvers<void>();
    const stalled = Promise.withResolvers<Response>();

    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe(certsUrl);

      if (fetch.mock.calls.length === 1) {
        init?.signal?.addEventListener(
          "abort",
          () => stalled.reject(new DOMException("Aborted", "AbortError")),
          { once: true },
        );
        started.resolve();

        return stalled.promise;
      }

      return Response.json({ keys: [first.public] });
    });

    const request = async () =>
      app.request(
        "https://worker/api/sessions/missing",
        {
          headers: { ...signedIn, "Cf-Access-Jwt-Assertion": assertion },
        },
        { ...env, ACCESS_LOCAL_DEV: "false", ACCESS_TEAM_DOMAIN: team, ACCESS_AUD: audience },
      );

    const earlier = request();
    await started.promise;
    const later = request();

    try {
      expect(await Promise.race([earlier.then(() => "earlier"), later.then(() => "later")])).toBe(
        "later",
      );
      expect((await later).status).toBe(404);

      if (outcome === "failure") stalled.reject(new Error("Fixture key service disconnected"));
      expect((await earlier).status).toBe(503);
      expect((await request()).status).toBe(404);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      stalled.reject(new Error("Fixture cleanup"));
      await Promise.all([earlier, later]);
    }
  },
  15_000,
);
