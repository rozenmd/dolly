import { decode, verifyWithJwks } from "hono/jwt";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { attempt } from "./operations";
import { exceptionDetails } from "./diagnostics";
import type { Env } from "./env";

const AccessConfig = Schema.Struct({
  team: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9-]*\.cloudflareaccess\.com$/)),
  audience: Schema.String.check(Schema.isMinLength(1)),
});

const AccessClaims = Schema.Struct({
  exp: Schema.Finite,
  iss: Schema.String,
  aud: Schema.Union([Schema.String, Schema.Array(Schema.String)]),
});

/** The public JWK fields Web Crypto reads when verifying RS256; unknown extras are not needed. */
const AccessKey = Schema.Struct({
  kty: Schema.String,
  use: Schema.optional(Schema.String),
  key_ops: Schema.optional(Schema.Array(Schema.String)),
  alg: Schema.optional(Schema.String),
  ext: Schema.optional(Schema.Boolean),
  crv: Schema.optional(Schema.String),
  x: Schema.optional(Schema.String),
  y: Schema.optional(Schema.String),
  d: Schema.optional(Schema.String),
  n: Schema.optional(Schema.String),
  e: Schema.optional(Schema.String),
  p: Schema.optional(Schema.String),
  q: Schema.optional(Schema.String),
  dp: Schema.optional(Schema.String),
  dq: Schema.optional(Schema.String),
  qi: Schema.optional(Schema.String),
  oth: Schema.optional(
    Schema.Array(
      Schema.Struct({
        r: Schema.optional(Schema.String),
        d: Schema.optional(Schema.String),
        t: Schema.optional(Schema.String),
      }),
    ),
  ),
  k: Schema.optional(Schema.String),
  pub: Schema.optional(Schema.String),
  priv: Schema.optional(Schema.String),
  kid: Schema.optional(Schema.String),
});

const AccessCertificates = Schema.Struct({ keys: Schema.Array(AccessKey) });

/** Schema output is deeply readonly; Hono and Web Crypto type JWK arrays as mutable. */
function signingKey(key: typeof AccessKey.Type): AccessSigningKey {
  return {
    ...key,
    key_ops: key.key_ops === undefined ? undefined : [...key.key_ops],
    oth: key.oth?.map((prime) => ({ ...prime })),
  };
}

const AccessTokenHeader = Schema.Struct({
  alg: Schema.String,
  typ: Schema.optional(Schema.String),
  kid: Schema.optional(Schema.String),
  crit: Schema.optional(Schema.Unknown),
});

/**
 * How long a fetched Access certificate set is trusted. Hono's `verifyWithJwks` fetches the team's
 * certs on every call, and a Worker `fetch` has no implicit cache, so without this every API request
 * makes an outbound request. Signing keys are public, rotate rarely and are not per-request state.
 */
const ACCESS_KEY_TTL_MS = 10 * 60_000;

/**
 * An unknown `kid` may mean the team rotated keys, so one immediate refetch is worth it — but at
 * most once per window, so assertions with made-up `kid`s cannot turn into one fetch per request.
 */
const ACCESS_KEY_REFETCH_FLOOR_MS = 30_000;

type AccessSigningKey = JsonWebKey & { kid?: string };

type AccessKeySet = {
  keys: AccessSigningKey[];
  /** The key set is only used to verify while `Date.now() < expiresAt`. */
  expiresAt: number;
  /** When an unknown `kid` last forced a refetch, successful or not. */
  refetchedAt: number;
};

/** Keyed by the certs URL: the same isolate may in principle serve more than one Access team. */
const accessKeySets = new Map<string, AccessKeySet>();

type AccessKeyFetch = {
  promise: Promise<AccessSigningKey[]>;
  /** The request whose abort signal ends this shared fetch. */
  signal?: AbortSignal;
};

/** A fetch in progress, shared by every verification waiting on the same certs URL. */
const accessKeyFetches = new Map<string, AccessKeyFetch>();

/**
 * Tests start from a cold isolate cache so each scenario counts its own fetches. Production never
 * clears the cache: a Worker isolate's lifetime is the cache's lifetime.
 */
export const resetAccessKeyCache = () => {
  accessKeySets.clear();
  accessKeyFetches.clear();
};

/**
 * A response's `max-age` may shorten the default TTL (for example while keys rotate); it can never
 * extend it, and a missing or unparsable directive leaves the default.
 */
function keySetLifetimeMs(response: Response) {
  const maxAge = response.headers
    .get("cache-control")
    ?.match(/(?:^|,)\s*max-age\s*=\s*"?(\d+)"?/i)?.[1];

  return maxAge === undefined
    ? ACCESS_KEY_TTL_MS
    : Math.min(ACCESS_KEY_TTL_MS, Number(maxAge) * 1_000);
}

async function startAccessKeyFetch(certsUrl: string, init: RequestInit) {
  const promise = (async () => {
    const response = await fetch(certsUrl, init);

    if (!response.ok) throw new Error(`failed to fetch JWKS from ${certsUrl}`);

    const certificates = Schema.decodeUnknownOption(AccessCertificates)(await response.json());

    if (Option.isNone(certificates)) throw new Error(`invalid JWKS response from ${certsUrl}`);

    const keys = certificates.value.keys.map(signingKey);
    const cached = accessKeySets.get(certsUrl);

    // Only a successful fetch replaces the key set or extends its freshness: a failed refetch must
    // never make stale keys usable, and verification fails closed instead.
    accessKeySets.set(certsUrl, {
      keys,
      expiresAt: Date.now() + keySetLifetimeMs(response),
      refetchedAt: cached?.refetchedAt ?? 0,
    });

    return keys;
  })();

  const fetching: AccessKeyFetch = { promise, signal: init.signal ?? undefined };

  accessKeyFetches.set(certsUrl, fetching);

  try {
    return await promise;
  } finally {
    if (accessKeyFetches.get(certsUrl) === fetching) accessKeyFetches.delete(certsUrl);
  }
}

/**
 * A shared fetch runs with the signal of the request that started it. When that request times out
 * or disconnects first, its abort must not deny waiters that still have time left: such a waiter
 * retries once with its own signal instead.
 */
async function fetchAccessKeys(
  certsUrl: string,
  init: RequestInit,
  retried = false,
  failed?: AccessKeyFetch,
): Promise<AccessSigningKey[]> {
  const shared = accessKeyFetches.get(certsUrl);

  if (shared !== undefined && shared !== failed) {
    try {
      return await shared.promise;
    } catch (cause) {
      const signal = init.signal ?? undefined;

      if (!retried && signal?.aborted !== true && shared.signal?.aborted === true)
        return fetchAccessKeys(certsUrl, init, true, shared);

      throw cause;
    }
  }

  return startAccessKeyFetch(certsUrl, init);
}

/**
 * The cached keys to verify against, refreshing when they are stale or when a rotation may explain
 * an unknown `kid`. Returns no keys rather than throwing for a token that cannot even name a key:
 * Hono rejects it before it would have fetched certs, so invalid assertions never cause a fetch.
 */
async function accessSigningKeys(certsUrl: string, keyId: string | undefined, init: RequestInit) {
  const cached = accessKeySets.get(certsUrl);
  const fresh = cached !== undefined && cached.expiresAt > Date.now();
  const known = keyId !== undefined && cached?.keys.some((key) => key.kid === keyId);

  if (fresh && known) return cached.keys;

  if (keyId === undefined) return [];

  if (accessKeyFetches.has(certsUrl)) return fetchAccessKeys(certsUrl, init);

  if (fresh && cached) {
    const now = Date.now();

    if (now - cached.refetchedAt < ACCESS_KEY_REFETCH_FLOOR_MS) return cached.keys;

    // Record the attempt before fetching, so concurrent or repeated unknown kids share the floor
    // even when the refetch fails.
    cached.refetchedAt = now;
  }

  return fetchAccessKeys(certsUrl, init);
}

/**
 * The `kid` only decides whether cached keys should be refreshed; Hono still validates the header,
 * allowed algorithm, key, signature, issuer, audience and times. Its pre-fetch header checks are
 * mirrored here so a malformed or symmetric-algorithm assertion cannot force a certificate fetch.
 */
function assertionKeyId(assertion: string) {
  try {
    const header = Schema.decodeUnknownSync(AccessTokenHeader)(decode(assertion).header);

    return header.alg === "RS256" &&
      (header.typ === undefined || header.typ === "JWT") &&
      header.kid !== undefined &&
      header.kid.length > 0 &&
      header.crit === undefined
      ? header.kid
      : undefined;
  } catch {
    return undefined;
  }
}

/** A session cookie alone never grants deployed access. Missing Access configuration fails closed. */
export const authorizeAccess = Effect.fn("Access.authorize")(function* (
  request: Request,
  env: Env,
) {
  if (env.ACCESS_LOCAL_DEV === "true") return "allowed";

  const configured = yield* Schema.decodeUnknownEffect(AccessConfig)({
    team: env.ACCESS_TEAM_DOMAIN,
    audience: env.ACCESS_AUD,
  }).pipe(Effect.option);

  if (Option.isNone(configured)) return "unconfigured";

  const assertion = request.headers.get("Cf-Access-Jwt-Assertion");

  if (!assertion) return "denied";

  const { team, audience } = configured.value;
  const certsUrl = `https://${team}/cdn-cgi/access/certs`;

  return yield* attempt("access.verify", async (signal) => {
    const keys = await accessSigningKeys(certsUrl, assertionKeyId(assertion), {
      signal,
      redirect: "manual",
    });

    return verifyWithJwks(
      assertion,
      {
        keys,
        allowedAlgorithms: ["RS256"],
        verification: { iss: `https://${team}`, aud: audience },
      },
      { signal, redirect: "manual" },
    );
  }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(AccessClaims)),
    Effect.timeout("5 seconds"),
    Effect.tapError((cause) =>
      Effect.logWarning({
        event: "access_verification_failed",
        error: exceptionDetails(cause, [assertion]),
      }),
    ),
    Effect.match({ onSuccess: () => "allowed" as const, onFailure: () => "denied" as const }),
  );
});
