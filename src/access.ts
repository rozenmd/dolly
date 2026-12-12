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

const ACCESS_KEY_TTL_MS = 10 * 60_000;

const ACCESS_KEY_REFETCH_FLOOR_MS = 30_000;
const ACCESS_KEY_RECOVERY_DELAY_MS = 500;

type AccessSigningKey = JsonWebKey & { kid?: string };

type Rotation = {
  at: number;
  state: "pending" | "failed" | "checked";
  recovery: boolean;
};

type AccessKeySet = {
  keys: AccessSigningKey[];
                                                                           
  expiresAt: number;
                                                                        
  rotation?: Rotation | undefined;
  generation: number;
};

const accessKeySets = new Map<string, AccessKeySet>();

let generation = 0;

export const resetAccessKeyCache = () => {
  accessKeySets.clear();
};

function keySetLifetimeMs(response: Response) {
  const maxAge = response.headers
    .get("cache-control")
    ?.match(/(?:^|,)\s*max-age\s*=\s*"?(\d+)"?/i)?.[1];

  return maxAge === undefined
    ? ACCESS_KEY_TTL_MS
    : Math.min(ACCESS_KEY_TTL_MS, Number(maxAge) * 1_000);
}

async function accessSigningKeys(certsUrl: string, kid: string, signal: AbortSignal) {
  let backoff = 25;

  while (true) {
    const cached = accessKeySets.get(certsUrl);
    const now = Date.now();

    if (!cached || cached.expiresAt <= now) return loadKeys(certsUrl, signal);

    if (cached.keys.some((key) => key.kid === kid)) return cached.keys;

    const rotation = cached.rotation;
    const withinFloor = rotation !== undefined && now - rotation.at < ACCESS_KEY_REFETCH_FLOOR_MS;

    if (withinFloor) {
      if (rotation.state === "checked") return cached.keys;

      if (rotation.state === "failed" && rotation.recovery)
        throw new Error("Access signing-key refresh unavailable");

      if (
        rotation.state === "pending" &&
        (rotation.recovery || now - rotation.at < ACCESS_KEY_RECOVERY_DELAY_MS)
      ) {
        await scheduler.wait(backoff, { signal });
        backoff = Math.min(250, 2 * backoff);
        continue;
      }
    }

    const attempt: Rotation = {
      at: withinFloor ? rotation.at : now,
      state: "pending",
      recovery: withinFloor,
    };

    cached.rotation = attempt;

    try {
      return await loadKeys(certsUrl, signal, attempt);
    } catch (cause) {
      attempt.state = "failed";
      throw cause;
    }
  }
}

async function loadKeys(
  certsUrl: string,
  signal: AbortSignal,
  rotation?: Rotation,
  retried = false,
): Promise<AccessSigningKey[]> {
  const started = ++generation;
  const response = await fetch(certsUrl, { signal, redirect: "manual" });

  if (!response.ok) throw new Error(`Access signing-key service returned ${response.status}`);
  const certificates = Schema.decodeUnknownOption(AccessCertificates)(await response.json());

  if (Option.isNone(certificates)) throw new Error("Invalid Access signing-key response");
  const keys = certificates.value.keys.map(signingKey);
  const latest = accessKeySets.get(certsUrl);

  if (!latest || latest.generation < started) {
    accessKeySets.set(certsUrl, {
      keys,
      expiresAt: Date.now() + keySetLifetimeMs(response),
      generation: started,
      rotation: rotation && { ...rotation, state: "checked" },
    });
  } else {
    if (latest.expiresAt > Date.now()) return latest.keys;

    if (!retried) return loadKeys(certsUrl, signal, latest.rotation, true);
    throw new Error("Superseding Access signing keys have expired");
  }

  return keys;
}

function assertionKeyId(assertion: string) {
  try {
    const { header: raw, payload } = decode(assertion);
    const header = Schema.decodeUnknownSync(AccessTokenHeader)(raw);

    if (!Schema.is(AccessClaims)(payload) || payload.exp <= Math.floor(Date.now() / 1_000))
      return undefined;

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

  const kid = assertionKeyId(assertion);

  if (kid === undefined) return "denied";

  return yield* attempt("access.verify", async (signal) => {
    const keys = await accessSigningKeys(certsUrl, kid, signal);

    try {
      await verifyWithJwks(assertion, {
        keys,
        allowedAlgorithms: ["RS256"],
        verification: { iss: `https://${team}`, aud: audience },
      });

      return "allowed" as const;
    } catch (cause) {
                                                                                               
      if (cause instanceof Error && cause.name.startsWith("Jwt")) return "denied" as const;
      throw cause;
    }
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.catch((cause) =>
      Effect.logWarning({
        event: "access_verification_failed",
        operation: "access.verify",
        error: exceptionDetails(cause, [assertion]),
      }).pipe(Effect.as("unavailable" as const)),
    ),
  );
});

export function accessFailure(result: "unconfigured" | "unavailable" | "denied", target = "API") {
  if (result === "unconfigured")
    return {
      status: 503,
      error: `Configure Cloudflare Access before using the ${target}`,
    } as const;

  if (result === "unavailable")
    return {
      status: 503,
      error: "Cloudflare Access verification is temporarily unavailable",
    } as const;

  return { status: 401, error: "Cloudflare Access authentication required" } as const;
}
