import { DurableObject } from "cloudflare:workers";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Env } from "./env";
import {
  ACCESS_TTL_MS,
  RENEWAL_TTL_MS,
  SIGNING_PERIOD_MS,
  TOKEN,
  signAccess,
  type SigningKeyList,
} from "./auth-cookie";
import { signingKeyRing, type SigningKeyPolicy } from "./signing-keys";

/**
 * The `auth` object: the one place a browser's sign-in lives.
 *
 * It owns the signing keys the Worker isolates verify access cookies with (they fetch the key list
 * and nothing else), the renewal records behind the opaque 30-day cookie, and a copy of the
 * write-once owner record. It is touched only at sign-in, sign-out and renewal — about every ten
 * minutes per browser — never on a request that presents a valid access cookie.
 *
 * Every method takes `now` from its caller, so the Worker's clock is the only clock in the auth
 * path and a test can place any moment in time without waiting for it.
 */

/** Who signs in: the owner record `owner` holds, copied once so renewals read no other object. */
const OWNER_KEY = "auth:owner";

/** One record per live renewal credential, keyed by the hash of its token. */
const RENEWAL_PREFIX = "auth:renewal:";

/** Sign-out leaves a tombstone so a still-present legacy record cannot be adopted again. */
const REVOKED_PREFIX = "auth:revoked:";

const AUTH_KEYS: SigningKeyPolicy = {
  prefix: "auth:signing:",
  periodMs: SIGNING_PERIOD_MS,
  // A cookie signed a moment before rotation is still valid for one access lifetime.
  retentionMs: ACCESS_TTL_MS,
};

const Instant = Schema.Finite.check(Schema.isGreaterThan(0));

const Token = Schema.String.check(Schema.isPattern(TOKEN));

const Owner = Schema.Struct({
  id: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThan(0)),
  login: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,64}$/)),
});

const Tombstone = Schema.Struct({
  at: Instant,
  expires: Instant,
});

const Renewal = Schema.Struct({
  signInId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{22}$/)),
  ownerId: Owner.fields.id,
  expires: Instant,
  createdAt: Instant,
});

const Registration = Schema.Struct({
  token: Token,
  ownerId: Owner.fields.id,
  login: Owner.fields.login,
});

/** Which fields of a sign-in payload fail their own schema: names only, never a token or a login. */
function failedFields(value: Partial<typeof Registration.Encoded>) {
  const { token, ownerId, login } = Registration.fields;

  const failed = [
    Option.isNone(Schema.decodeUnknownOption(token)(value.token)) ? "token" : "",
    Option.isNone(Schema.decodeUnknownOption(ownerId)(value.ownerId)) ? "ownerId" : "",
    Option.isNone(Schema.decodeUnknownOption(login)(value.login)) ? "login" : "",
  ].filter((name) => name !== "");

  return failed.length > 0 ? failed.join(", ") : "unknown";
}

type Owner = typeof Owner.Type;

type Renewal = typeof Renewal.Type;

type Tombstone = typeof Tombstone.Type;

export type Renewed =
  | {
      readonly state: "ok";
      readonly access: string;
      readonly login: string;
      readonly ownerId: number;
      readonly sid: string;
      readonly expiresAt: number;
    }
  | { readonly state: "none" }
  | { readonly state: "owner-mismatch" }
  /** `owner` answered in a shape this object does not understand: could not check, not a no. */
  | { readonly state: "unavailable" };

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** Renewal credentials are stored only as hashes, so storage never holds a usable cookie. */
async function tokenHash(token: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));

  return base64url(new Uint8Array(digest));
}

/** Every entry point passes a clock; nothing here trusts an argument that is not a real instant. */
function instant(now: number) {
  const decoded = Schema.decodeUnknownOption(Instant)(now);

  if (Option.isNone(decoded)) throw new Error("Expected the current time");

  return decoded.value;
}

export class Auth extends DurableObject<Env> {
  /**
   * The key ring at `now` (signing-keys.ts), plus the sign-out tombstones that expire on the same
   * schedule: a tombstone only has to outlive the 30-day record it revoked.
   */
  private async ring(now: number) {
    const ring = await signingKeyRing(this.ctx.storage, AUTH_KEYS, now);

    if (ring.rotated)
      for (const [key] of await this.ctx.storage.list({ prefix: REVOKED_PREFIX })) {
        const tombstone = Schema.decodeUnknownOption(Tombstone)(await this.ctx.storage.get(key));

        if (Option.isSome(tombstone) && tombstone.value.expires <= now)
          await this.ctx.storage.delete(key);
      }

    return ring;
  }

  /**
   * The Worker isolate's whole trust root: the newest key id, every key that still verifies, and
   * the write-once owner a cookie's owner id must match.
   */
  async keyList(now: number): Promise<SigningKeyList> {
    const at = instant(now);
    const ring = await this.ring(at);
    const owner = await this.ownerCopy();

    return {
      current: ring.current.kid,
      owner,
      keys: ring.keys.map((key) => ({
        kid: key.kid,
        secret: key.secret,
        verifyUntil: key.verifyUntil,
      })),
    };
  }

  /**
   * This object's copy of the write-once owner record. A copy that is missing is re-read from
   * `owner` once (this object's storage can be lost on its own), and a copy that cannot be read as
   * an owner record is a failure: a corrupt record must never look like a sign-out.
   */
  private async ownerCopy(): Promise<Owner | null> {
    const raw = await this.ctx.storage.get(OWNER_KEY);

    if (raw !== undefined) {
      const decoded = Schema.decodeUnknownOption(Owner)(raw);

      if (Option.isNone(decoded)) throw new Error("Invalid owner record");

      return decoded.value;
    }

    const decoded = Schema.decodeUnknownOption(Owner)(
      await this.env.AGENT.getByName("owner").authOwner(),
    );

    // Nobody has claimed dolly yet: there is no owner record to copy, and no cookie can exist.
    if (Option.isNone(decoded)) return null;

    await this.ctx.storage.put(OWNER_KEY, decoded.value);

    return decoded.value;
  }

  /** Copy the owner record in, once. It is write-once in `owner` and never changes here either. */
  private async rememberOwner(owner: Owner) {
    const existing = await this.ctx.storage.get(OWNER_KEY);

    if (existing === undefined) {
      await this.ctx.storage.put(OWNER_KEY, owner);

      return { state: "ok" as const };
    }

    const decoded = Schema.decodeUnknownOption(Owner)(existing);

    if (Option.isNone(decoded)) throw new Error("Invalid owner record");

    return decoded.value.id === owner.id
      ? { state: "ok" as const }
      : { state: "owner-mismatch" as const };
  }

  private async issue(now: number, renewal: Renewal, login: string) {
    const key = (await this.ring(now)).current;
    const exp = now + ACCESS_TTL_MS;

    const access = await signAccess(key.secret, {
      kid: key.kid,
      sid: renewal.signInId,
      ownerId: renewal.ownerId,
      login,
      exp,
    });

    return {
      state: "ok" as const,
      access,
      login,
      ownerId: renewal.ownerId,
      sid: renewal.signInId,
      expiresAt: exp,
    };
  }

  /**
   * A finished GitHub sign-in: record the renewal credential the browser is about to hold and mint
   * its first access cookie. A tombstone from an earlier sign-out of the same token is cleared: a
   * sign-in is authoritative.
   */
  async register(now: number, value: typeof Registration.Type) {
    const at = instant(now);
    const input = Schema.decodeUnknownOption(Registration)(value);

    if (Option.isNone(input)) throw new Error(`Invalid sign-in (${failedFields(value)})`);

    const remembered = await this.rememberOwner({
      id: input.value.ownerId,
      login: input.value.login,
    });

    if (remembered.state !== "ok") return remembered;

    const hash = await tokenHash(input.value.token);

    const renewal: Renewal = {
      signInId: base64url(crypto.getRandomValues(new Uint8Array(16))),
      ownerId: input.value.ownerId,
      expires: at + RENEWAL_TTL_MS,
      createdAt: at,
    };

    await this.ctx.storage.put(`${RENEWAL_PREFIX}${hash}`, renewal);
    await this.ctx.storage.delete(`${REVOKED_PREFIX}${hash}`);

    return this.issue(at, renewal, input.value.login);
  }

  /**
   * One renewal: a live record buys a fresh access cookie. A sign-in adopted from `owner`'s legacy
   * record is copied here first, so the second use of that browser never reads `owner` again.
   * The renewal record's own 30-day expiry does not slide.
   */
  async renew(now: number, value: string): Promise<Renewed> {
    const at = instant(now);
    const token = Schema.decodeUnknownOption(Token)(value);

    if (Option.isNone(token)) return { state: "none" };

    const hash = await tokenHash(token.value);

    const tombstone = await this.ctx.storage.get(`${REVOKED_PREFIX}${hash}`);

    if (tombstone !== undefined) {
      const revoked = Schema.decodeUnknownOption(Tombstone)(tombstone);

      if (Option.isSome(revoked) && revoked.value.expires <= at)
        await this.ctx.storage.delete(`${REVOKED_PREFIX}${hash}`);
      else return { state: "none" };
    }

    const stored = Schema.decodeUnknownOption(Renewal)(
      await this.ctx.storage.get(`${RENEWAL_PREFIX}${hash}`),
    );

    if (Option.isSome(stored)) {
      if (stored.value.expires <= at) {
        await this.ctx.storage.delete(`${RENEWAL_PREFIX}${hash}`);

        return { state: "none" };
      }

      const owner = await this.ownerCopy();

      // A live record with no owner to check it against is an inconsistency, not a sign-out.
      if (!owner) throw new Error("The owner object has no owner record");

      if (owner.id !== stored.value.ownerId) return { state: "none" };

      return this.issue(at, stored.value, owner.login);
    }

    return this.adopt(at, token.value, hash);
  }

  /**
   * A browser that signed in before this object existed: copy its record from `owner` once. The
   * legacy read also refuses a legacy record that is expired or belongs to another owner, exactly
   * as the per-request check used to.
   *
   * `owner` answers `null` for a sign-in it does not have — a credential that really is unknown.
   * An answer that is neither that nor the record this reads is an `owner` object still running the
   * version before this one, whose `authSession` returned the login alone: that is "could not
   * check", so it fails the request with nothing written, deleted or tombstoned and the browser
   * keeps its credential for the next one.
   */
  private async adopt(now: number, token: string, hash: string): Promise<Renewed> {
    const raw = await this.env.AGENT.getByName("owner").authSession(token);

    if (raw === null) return { state: "none" };

    const legacy = Schema.decodeUnknownOption(
      Schema.Struct({
        login: Owner.fields.login,
        ownerId: Owner.fields.id,
        expires: Instant,
      }),
    )(raw);

    // Never the value: it is a sign-in record.
    if (Option.isNone(legacy)) return { state: "unavailable" };

    if (legacy.value.expires <= now) return { state: "none" };

    const remembered = await this.rememberOwner({
      id: legacy.value.ownerId,
      login: legacy.value.login,
    });

    if (remembered.state !== "ok") return remembered;

    const renewal: Renewal = {
      signInId: base64url(crypto.getRandomValues(new Uint8Array(16))),
      ownerId: legacy.value.ownerId,
      expires: legacy.value.expires,
      createdAt: now,
    };

    await this.ctx.storage.put(`${RENEWAL_PREFIX}${hash}`, renewal);

    return this.issue(now, renewal, legacy.value.login);
  }

  /**
   * Sign-out: tombstone the token, drop its record, then delete the legacy record in `owner` as
   * sign-out always has. The tombstone comes first so a failure after it can never leave a record
   * that adopt would take back.
   */
  async signOut(now: number, value: string) {
    const at = instant(now);
    const token = Schema.decodeUnknownOption(Token)(value);

    if (Option.isSome(token)) {
      const hash = await tokenHash(token.value);

      await this.ctx.storage.put(`${REVOKED_PREFIX}${hash}`, {
        at,
        expires: at + RENEWAL_TTL_MS,
      } satisfies Tombstone);
      await this.ctx.storage.delete(`${RENEWAL_PREFIX}${hash}`);
      await this.env.AGENT.getByName("owner").authSignOut(token.value);
    }

    return { signedIn: false };
  }
}
