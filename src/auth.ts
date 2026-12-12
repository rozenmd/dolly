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

const OWNER_KEY = "auth:owner";

const RENEWAL_PREFIX = "auth:renewal:";

const REVOKED_PREFIX = "auth:revoked:";

const AUTH_KEYS: SigningKeyPolicy = {
  prefix: "auth:signing:",
  periodMs: SIGNING_PERIOD_MS,
                                                                                     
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
                                                                                                
  | { readonly state: "unavailable" };

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function tokenHash(token: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));

  return base64url(new Uint8Array(digest));
}

function instant(now: number) {
  const decoded = Schema.decodeUnknownOption(Instant)(now);

  if (Option.isNone(decoded)) throw new Error("Expected the current time");

  return decoded.value;
}

export class Auth extends DurableObject<Env> {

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

    if (Option.isNone(decoded)) return null;

    await this.ctx.storage.put(OWNER_KEY, decoded.value);

    return decoded.value;
  }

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

      if (!owner) throw new Error("The owner object has no owner record");

      if (owner.id !== stored.value.ownerId) return { state: "none" };

      return this.issue(at, stored.value, owner.login);
    }

    return this.adopt(at, token.value, hash);
  }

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
