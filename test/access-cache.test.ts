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
  respond: (call: number) => Response = () => Response.json({ keys: [first.public] }),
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

  expect(await verify(await token())).toBe("denied");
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
  expect(await verify(assertion)).toBe("denied");
  expect(calls.fetches).toBe(2);

  expect(await verify(assertion)).toBe("denied");
  expect(calls.fetches).toBe(3);
});

it("keeps cached trust when a rotation refetch fails", async () => {
  const calls = certificates((call) =>
    call === 1 ? Response.json({ keys: [first.public] }) : new Response(null, { status: 500 }),
  );

  const assertion = await token();

  expect(await verify(assertion)).toBe("allowed");
  expect(calls.fetches).toBe(1);

  expect(await verify(await token({}, rotated.private))).toBe("denied");
  expect(calls.fetches).toBe(2);

  // The failed refetch left the fresh, unextended key set alone: the original key still verifies.
  expect(await verify(assertion)).toBe("allowed");
  expect(calls.fetches).toBe(2);
});

it("shares one in-flight fetch between concurrent verifications", async () => {
  const calls = { fetches: 0 };
  let release = () => {};

  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(String(input)).toBe(certsUrl);
    expect(init?.redirect).toBe("manual");

    calls.fetches += 1;
    await gate;

    return Response.json({ keys: [first.public] });
  });

  const assertion = await token();
  const verifications = Array.from({ length: 8 }, () => verify(assertion));

  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(calls.fetches).toBe(1);

  release();

  expect(await Promise.all(verifications)).toEqual(Array(8).fill("allowed"));
  expect(calls.fetches).toBe(1);
});

it("lets a waiter retry when another request's timeout aborts the shared fetch", async () => {
  await signIn();

  const keysAvailable = new Promise<void>((resolve) => setTimeout(resolve, 5_500));
  const calls = { fetches: 0 };

  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(String(input)).toBe(certsUrl);
    expect(init?.redirect).toBe("manual");

    calls.fetches += 1;

    const aborted = new Promise<never>((_, reject) => {
      init?.signal?.addEventListener(
        "abort",
        () => reject(new DOMException("Aborted", "AbortError")),
        { once: true },
      );
    });

    await Promise.race([keysAvailable, aborted]);

    return Response.json({ keys: [first.public] });
  });

  const assertion = await token();
  const headers = { ...signedIn, "Cf-Access-Jwt-Assertion": assertion };

  const bindings = {
    ...env,
    ACCESS_LOCAL_DEV: "false",
    ACCESS_TEAM_DOMAIN: team,
    ACCESS_AUD: audience,
  };

  // The first request starts the shared fetch and times out at five seconds. The second arrives
  // with 1.75 s elapsed, still has time left, and must not inherit the first request's abort.
  const earlier = app.request("https://worker/api/sessions/missing", { headers }, bindings);

  await new Promise((resolve) => setTimeout(resolve, 1_750));

  const later = app.request("https://worker/api/sessions/missing", { headers }, bindings);
  const [earlierResponse, laterResponse] = await Promise.all([earlier, later]);

  expect(earlierResponse.status).toBe(401);
  expect(laterResponse.status).toBe(404);
  expect(calls.fetches).toBe(2);
}, 15_000);
