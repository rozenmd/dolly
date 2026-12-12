import type { Env } from "./env";
import { SID, SIGN_IN_FRESH_MS, waitForSignIn } from "./auth-contract";
import { keyListCache } from "./signing-keys";

export const ACCESS_TTL_MS = 10 * 60_000;

export const RENEWAL_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export const SIGNING_PERIOD_MS = 7 * 24 * 60 * 60 * 1000;

export const KEY_LIST_MAX_AGE_MS = SIGN_IN_FRESH_MS;

const KEY_LIST_TIMEOUT_MS = 2_000;

export const ACCESS_COOKIE = "__Host-dolly-access";
export const RENEWAL_COOKIE = "__Host-dolly-session";

const VERSION = "v1";
const MAX_VALUE_LENGTH = 512;
const PAYLOAD_PART = /^[A-Za-z0-9_-]{1,384}$/;
const SIGNATURE_PART = /^[A-Za-z0-9_-]{43}$/;
const KID = /^[A-Za-z0-9_-]{16}$/;
const OWNER_ID = /^[1-9][0-9]{0,14}$/;
const EXPIRY = /^[1-9][0-9]{12}$/;

const LOGIN = /^[A-Za-z0-9-]{1,64}$/;

const BASE64URL = /^[A-Za-z0-9_-]+$/;

const encoder = new TextEncoder();

export type Identity = {
  readonly login: string;
  readonly ownerId: number;

  readonly sid: string;
};

export type AccessClaim = Identity & { readonly kid: string; readonly exp: number };

export type SigningKeyList = {
  readonly current: string;
  readonly owner: { readonly id: number; readonly login: string } | null;
  readonly keys: readonly {
    readonly kid: string;
    readonly secret: string;
    readonly verifyUntil: number;
  }[];
  readonly revoked?: readonly string[];
};

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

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
  readonly revoked: ReadonlySet<string>;
};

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
      } catch {}
    }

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

const keyCache = keyListCache<VerificationKeys, Env>(
  (env, now) => waitForSignIn(fetchKeySet(env, now), KEY_LIST_TIMEOUT_MS),
  KEY_LIST_MAX_AGE_MS,
);

export const resetAuthKeyCache = () => keyCache.reset();

export type Verification =
  | { readonly state: "ok"; readonly identity: Identity }
  | { readonly state: "none" }
  | { readonly state: "revoked" }
  | { readonly state: "unavailable" };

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

  if (list.value.revoked.has(parsed.claim.sid)) return { state: "revoked" };

  return {
    state: "ok",
    identity: { login: parsed.claim.login, ownerId: parsed.claim.ownerId, sid: parsed.claim.sid },
  };
}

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

export const TOKEN = /^[A-Za-z0-9_-]{1,128}$/;

const COOKIE_VALUE = /^[A-Za-z0-9._-]*$/;

function setCookieHeader(name: string, value: string, maxAge: number, sameSite: string) {
  if (!COOKIE_VALUE.test(value)) throw new Error("Invalid cookie value");

  return `${name}=${value}; Max-Age=${maxAge}; Path=/; Secure; HttpOnly; SameSite=${sameSite}`;
}

export const accessCookieHeader = (value: string) =>
  setCookieHeader(ACCESS_COOKIE, value, ACCESS_TTL_MS / 1_000, "Strict");

export const renewalCookieHeader = (value: string) =>
  setCookieHeader(RENEWAL_COOKIE, value, RENEWAL_TTL_MS / 1_000, "Lax");

export const clearedCookieHeaders = () => [
  setCookieHeader(ACCESS_COOKIE, "", 0, "Strict"),
  setCookieHeader(RENEWAL_COOKIE, "", 0, "Lax"),
];
