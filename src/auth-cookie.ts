import type { Env } from "./env";
import { SID } from "./auth-contract";
import { keyListCache } from "./signing-keys";

/**
 * The signed access cookie, and the isolate-side trust anchored in the `auth` object's key list.
 *
 * Value: `base64url(payload) "." base64url(HMAC-SHA256(utf8(payload)))`, where `payload` is the
 * canonical `v1|kid|sid|ownerId|loginB64|exp` (versioned, fixed field order, `|`-delimited, so what
 * is signed is never ambiguous). Every length and character check runs before any crypto, and
 * `crypto.subtle.verify` is the constant-time comparison. The key list is the only thing this
 * isolate asks the `auth` object for, once per isolate and again only on a key id it does not know.
 */

/** Ten minutes: a renewal mints a new one, and a copied one stops working soon after sign-out. */
export const ACCESS_TTL_MS = 10 * 60_000;

/** The renewal credential's lifetime, unchanged from the single opaque cookie this replaces. */
export const RENEWAL_TTL_MS = 30 * 24 * 60 * 60 * 1000;

/** How long one signing key signs before the `auth` object starts using a new one. */
export const SIGNING_PERIOD_MS = 7 * 24 * 60 * 60 * 1000;

/** Refresh the revocation list every minute at most, whatever a request presents. */
export const KEY_LIST_MAX_AGE_MS = 60_000;

/** A failed refresh may reuse the last list only until it is two minutes old. */
const KEY_LIST_MAX_STALE_AGE_MS = 2 * KEY_LIST_MAX_AGE_MS;

/**
 * The access cookie: `__Host-`, so it must be Secure, Path=/ and carry no Domain. The renewal
 * credential keeps the name the single 30-day cookie had, so browsers already holding one keep
 * working without signing in again.
 */
export const ACCESS_COOKIE = "__Host-dolly-access";
export const RENEWAL_COOKIE = "__Host-dolly-session";

const VERSION = "v1";
const MAX_VALUE_LENGTH = 512;
const PAYLOAD_PART = /^[A-Za-z0-9_-]{1,384}$/;
const SIGNATURE_PART = /^[A-Za-z0-9_-]{43}$/;
const KID = /^[A-Za-z0-9_-]{16}$/;
const OWNER_ID = /^[1-9][0-9]{0,14}$/;
const EXPIRY = /^[1-9][0-9]{12}$/;

/** Base64url of a GitHub login: GitHub allows letters, digits and hyphens, up to 39 characters. */
const LOGIN = /^[A-Za-z0-9-]{1,64}$/;

const BASE64URL = /^[A-Za-z0-9_-]+$/;

const encoder = new TextEncoder();

/** Who the request is signed in as. The owner id is the identity; the login is for display. */
export type Identity = {
  readonly login: string;
  readonly ownerId: number;
  /** One per sign-in record, carried across its renewals. */
  readonly sid: string;
};

export type AccessClaim = Identity & { readonly kid: string; readonly exp: number };

/** What `auth.keyList` answers: the newest key id, the write-once owner, and every key that verifies. */
export type SigningKeyList = {
  readonly current: string;
  readonly owner: { readonly id: number; readonly login: string } | null;
  readonly keys: readonly {
    readonly kid: string;
    readonly secret: string;
    readonly verifyUntil: number;
  }[];
  /**
   * Sign-ins revoked somewhere else, refused until their entry expires (auth-contract.ts). Absent
   * from an `auth` object older than this field: an absent list means none, never "refuse all".
   */
  readonly revoked?: readonly string[];
};

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Undefined unless the value is strict base64url that re-encodes byte for byte. */
function decodeBase64url(value: string): Uint8Array | undefined {
  if (!BASE64URL.test(value)) return undefined;

  try {
    const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));

    return base64url(bytes) === value ? bytes : undefined;
  } catch {
    return undefined;
  }
}

/** The canonical string a signature covers. Never reorder these fields. */
export function accessPayload(claim: AccessClaim) {
  return [
    VERSION,
    claim.kid,
    claim.sid,
    String(claim.ownerId),
    base64url(encoder.encode(claim.login)),
    String(claim.exp),
  ].join("|");
}

function hmacKey(secret: string, usages: ("sign" | "verify")[]) {
  const bytes = decodeBase64url(secret);

  if (!bytes) throw new Error("Invalid signing key");

  return crypto.subtle.importKey("raw", bytes, { name: "HMAC", hash: "SHA-256" }, false, usages);
}

/** Mints an access cookie from a key the `auth` object generated. Only that object signs. */
export async function signAccess(secret: string, claim: AccessClaim) {
  const payload = accessPayload(claim);

  const signature = await crypto.subtle.sign(
    "HMAC",
    await hmacKey(secret, ["sign"]),
    encoder.encode(payload),
  );

  return `${base64url(encoder.encode(payload))}.${base64url(new Uint8Array(signature))}`;
}

type ParsedAccess = {
  readonly claim: AccessClaim;
  readonly payload: string;
  readonly signature: Uint8Array;
};

/**
 * Format checks only: no crypto and no object call. A malformed value, an unknown version or a
 * payload that does not re-encode exactly is dropped here, before `crypto.subtle` sees it.
 */
export function parseAccess(value: string): ParsedAccess | undefined {
  if (!value || value.length > MAX_VALUE_LENGTH) return undefined;

  const parts = value.split(".");

  if (parts.length !== 2) return undefined;

  const [encoded, signaturePart] = parts;

  if (!PAYLOAD_PART.test(encoded) || !SIGNATURE_PART.test(signaturePart)) return undefined;

  const bytes = decodeBase64url(encoded);
  const signature = decodeBase64url(signaturePart);

  if (!bytes || !signature || signature.length !== 32) return undefined;

  let payload: string;

  try {
    payload = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    return undefined;
  }

  const fields = payload.split("|");

  if (fields.length !== 6) return undefined;

  const [version, kid, sid, ownerId, login, exp] = fields;

  if (
    version !== VERSION ||
    !KID.test(kid) ||
    !SID.test(sid) ||
    !OWNER_ID.test(ownerId) ||
    !EXPIRY.test(exp)
  )
    return undefined;

  const loginBytes = decodeBase64url(login);

  if (!loginBytes) return undefined;

  let name: string;

  try {
    name = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(loginBytes);
  } catch {
    return undefined;
  }

  if (!LOGIN.test(name) || base64url(encoder.encode(name)) !== login) return undefined;

  return {
    claim: { kid, sid, ownerId: Number(ownerId), login: name, exp: Number(exp) },
    payload,
    signature,
  };
}

type VerificationKeys = {
  readonly current: string;
  readonly owner: { readonly id: number; readonly login: string } | null;
  readonly keys: ReadonlyMap<
    string,
    { readonly cryptoKey: CryptoKey; readonly verifyUntil: number }
  >;
  /** Sign-ins revoked elsewhere: an in-memory check on every request, never another storage read. */
  readonly revoked: ReadonlySet<string>;
};

/** Read the key list from the `auth` object and import every key it offers for verification. */
async function fetchKeySet(env: Env, now: number): Promise<VerificationKeys | undefined> {
  try {
    const list: SigningKeyList = await env.AUTH.getByName("auth").keyList(now);
    const keys = new Map<string, { cryptoKey: CryptoKey; verifyUntil: number }>();

    for (const key of list.keys) {
      try {
        keys.set(key.kid, {
          cryptoKey: await hmacKey(key.secret, ["verify"]),
          verifyUntil: key.verifyUntil,
        });
      } catch {
        // A malformed key cannot verify anything; drop it rather than the whole list.
      }
    }

    // An `auth` object one deploy behind answers no `revoked` at all: that is an empty list, never
    // every sign-in. Only a well-formed sid is worth remembering.
    const revoked = new Set<string>();

    for (const sid of list.revoked ?? []) if (SID.test(sid)) revoked.add(sid);

    return { current: list.current, owner: list.owner, keys, revoked };
  } catch (cause) {
    console.error(
      JSON.stringify({
        event: "auth_key_list_failed",
        operation: "auth.keyList",
        error: cause instanceof Error ? cause.message : String(cause),
      }),
    );

    return undefined;
  }
}

/** One cache per isolate: its lifetime is a Worker isolate's lifetime. Tests start cold. */
const keyCache = keyListCache<VerificationKeys, Env>(
  fetchKeySet,
  KEY_LIST_MAX_AGE_MS,
  KEY_LIST_MAX_STALE_AGE_MS,
);

/**
 * The cached key set. A cold isolate reads it once; a list older than the window is re-read before
 * it answers, which is what bounds how long a revoked sign-in keeps verifying here.
 */
export const resetAuthKeyCache = () => keyCache.reset();

/**
 * What an access cookie proves.
 *
 * `unavailable` is the key list this isolate could not read at all: the cookie was never checked,
 * so the caller must not call that a sign-out. `revoked` is a valid cookie for a sign-in that was
 * signed out somewhere else: a sign-out, not an outage, and it has an answer of its own.
 */
export type Verification =
  | { readonly state: "ok"; readonly identity: Identity }
  | { readonly state: "none" }
  | { readonly state: "revoked" }
  | { readonly state: "unavailable" };

/**
 * The signed-in identity an access cookie proves. No object call once this isolate holds the key
 * list. The cookie's owner id must be the write-once owner's, so a cookie minted for a different
 * owner — even with a valid signature — is invalid, and a sid the cached list names as revoked is
 * a sign-out that happened elsewhere.
 */
export async function verifyAccess(value: string, env: Env, now: number): Promise<Verification> {
  const parsed = parseAccess(value);

  if (!parsed) return { state: "none" };

  let list = await keyCache.read(env, now);

  if (!list) return { state: "unavailable" };

  let key = list.value.keys.get(parsed.claim.kid);

  if (!key || key.verifyUntil <= now) {
    list = await keyCache.read(env, Date.now(), true);
    key = list?.value.keys.get(parsed.claim.kid);
  }

  if (!list) return { state: "unavailable" };

  if (!key || key.verifyUntil <= now) return { state: "none" };

  const valid = await crypto.subtle
    .verify("HMAC", key.cryptoKey, parsed.signature, encoder.encode(parsed.payload))
    .catch(() => false);

  const at = Date.now();

  if (!keyCache.isUsable(list, at)) return { state: "unavailable" };

  if (!valid || parsed.claim.exp <= at || key.verifyUntil <= at) return { state: "none" };

  const owner = list.value.owner;

  if (!owner || owner.id !== parsed.claim.ownerId) return { state: "none" };

  // In memory: the list came with the keys, so this adds no object call and no storage read.
  if (list.value.revoked.has(parsed.claim.sid)) return { state: "revoked" };

  return {
    state: "ok",
    identity: { login: parsed.claim.login, ownerId: parsed.claim.ownerId, sid: parsed.claim.sid },
  };
}

/** One cookie from a raw request, without decoding: every name dolly sets is a `__Host-` cookie. */
export function cookieValue(request: Request, name: string): string | undefined {
  const header = request.headers.get("Cookie");

  if (!header) return undefined;

  for (const part of header.split(";")) {
    const separator = part.indexOf("=");

    if (separator === -1 || part.slice(0, separator).trim() !== name) continue;

    const value = part.slice(separator + 1).trim();

    return value.length > 0 ? value : undefined;
  }

  return undefined;
}

/** Tokens dolly hands out and accepts are opaque base64url; bound the input before hashing it. */
export const TOKEN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * One serializer for both cookies, used by the API routes and the page-load path alike, so the
 * attributes a test pins are the attributes every response carries. `__Host-` requires Secure,
 * Path=/ and no Domain; neither value can contain a delimiter (the guard below is the last check).
 */
const COOKIE_VALUE = /^[A-Za-z0-9._-]*$/;

function setCookieHeader(name: string, value: string, maxAge: number, sameSite: string) {
  if (!COOKIE_VALUE.test(value)) throw new Error("Invalid cookie value");

  return `${name}=${value}; Max-Age=${maxAge}; Path=/; Secure; HttpOnly; SameSite=${sameSite}`;
}

/** A freshly minted access cookie. Strict is stricter than the renewal credential's Lax. */
export const accessCookieHeader = (value: string) =>
  setCookieHeader(ACCESS_COOKIE, value, ACCESS_TTL_MS / 1_000, "Strict");

/** The opaque renewal credential: the 30-day cookie dolly has always set, unchanged. */
export const renewalCookieHeader = (value: string) =>
  setCookieHeader(RENEWAL_COOKIE, value, RENEWAL_TTL_MS / 1_000, "Lax");

/** Both cookies, expired, for sign-out: one browser loses both at once. */
export const clearedCookieHeaders = () => [
  setCookieHeader(ACCESS_COOKIE, "", 0, "Strict"),
  setCookieHeader(RENEWAL_COOKIE, "", 0, "Lax"),
];
