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
import {
  REVOKED_SID_TTL_MS,
  SID,
  SOCKET_HOST,
  type AuthDevice,
  type AuthDeviceList,
  type AuthLegacyCursor,
  type SocketHostPurpose,
} from "./auth-contract";
import { signingKeyRing, type SigningKeyPolicy } from "./signing-keys";

/**
 * The `auth` object: the one place a browser's sign-in lives.
 *
 * It owns the signing keys the Worker isolates verify access cookies with (they fetch the key list
 * and nothing else), the renewal records behind the opaque 30-day cookie, the sign-ins that were
 * revoked somewhere else, the sockets each sign-in opened, and a copy of the write-once owner
 * record. It is touched only at sign-in, sign-out, renewal and the device list — about every ten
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

/** A sign-in revoked from another browser: refused by the key list for its short lifetime. */
const REVOKED_SID_PREFIX = "auth:revoked-sid:";

/**
 * Sign-out everywhere happened at `at`. A legacy `auth:session:` record carries no sid and no
 * creation time, so it cannot be matched against the tombstones above: this key is what stops one
 * from being adopted back after the owner asked every browser to sign out.
 */
const REVOKED_ALL_KEY = "auth:revoked-all";

/** The objects holding a socket for one sign-in, so a sign-out elsewhere can close them. */
const SOCKETS_PREFIX = "auth:sockets:";

/** When this object last pruned, so the sweeps run hourly whatever traffic it sees. */
const PRUNED_KEY = "auth:pruned";

const AUTH_KEYS: SigningKeyPolicy = {
  prefix: "auth:signing:",
  periodMs: SIGNING_PERIOD_MS,
  // A cookie signed a moment before rotation is still valid for one access lifetime.
  retentionMs: ACCESS_TTL_MS,
};

const Instant = Schema.Finite.check(Schema.isGreaterThan(0));

const Token = Schema.String.check(Schema.isPattern(TOKEN));

/** A "Chrome on macOS" label is one short line of text; anything longer is cut, never rejected. */
const LABEL_MAX = 120;

const Owner = Schema.Struct({
  id: Schema.Finite.check(Schema.isInt(), Schema.isGreaterThan(0)),
  login: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9-]{1,64}$/)),
});

const Tombstone = Schema.Struct({
  at: Instant,
  expires: Instant,
});

/**
 * One sign-in: the record a live renewal credential reads.
 *
 * `label`, `country`, `lastUsedAt` and `adopted` arrived after the first version of this record, so
 * every one of them is optional: a record an older build wrote decodes with them absent, and a
 * value a newer build writes is only ever for display.
 */
const Renewal = Schema.Struct({
  signInId: Schema.String.check(Schema.isPattern(SID)),
  ownerId: Owner.fields.id,
  expires: Instant,
  createdAt: Instant,
  label: Schema.optional(Schema.String),
  country: Schema.optional(Schema.String),
  lastUsedAt: Schema.optional(Instant),
  adopted: Schema.optional(Schema.Boolean),
});

/** A revoked sign-in: its sid is refused by every key list until `until`. */
const RevokedSid = Schema.Struct({
  until: Instant,
});

/**
 * How many hosts one sign-in's registration keeps. Past it the oldest host that owes no close is
 * evicted: its socket is not closed at once by a revoke, but the send-time guard stops it at its
 * next frame, so the cost of the bound is one frame's delay and never a refused upgrade.
 */
const SOCKET_HOSTS_MAX = 64;

/** The socket hosts holding one sign-in's sockets, and the closes still owed to them. */
const Sockets = Schema.Struct({
  hosts: Schema.Array(Schema.String),
  until: Instant,
  /**
   * The renewal record this sign-in was found behind at its last upgrade (`auth:renewal:<hash>`).
   * A send-time re-check reads it directly instead of scanning the prefix; a registration written
   * before this field existed has none and falls back to the scan.
   */
  record: Schema.optional(Schema.String),
  /** Hosts a close was asked for and has not confirmed: retried by the alarm, never dropped. */
  pending: Schema.optional(Schema.Array(Schema.String)),
  /** Pending hosts still unattempted in a retry split by the call cap (at the front). */
  deferred: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  /** Retry rounds so far, which is what indexes the backoff. */
  attempts: Schema.optional(Schema.Finite),
  /** When the next retry pass is due: an alarm earlier than this keeps its hands off. */
  nextAt: Schema.optional(Instant),
});

const Pruned = Schema.Struct({
  at: Instant,
  /** Where the legacy prune in `owner` stopped, so the next hourly pass resumes instead of rescanning. */
  legacy: Schema.optional(
    Schema.Struct({
      session: Schema.optional(Schema.String),
      device: Schema.optional(Schema.String),
    }),
  ),
});

/** The hourly maintenance window: pruning is not a per-request cost, so it keeps its own clock. */
const PRUNE_INTERVAL_MS = 60 * 60_000;

/** How many records one hourly pass deletes per category: a long sweep catches up over hours. */
const PRUNE_DELETIONS = 32;

/** How long the owner-side prune may hold the background pass that carries it. */
const LEGACY_PRUNE_TIMEOUT_MS = 5_000;

/** How often a renewal refreshes a sign-in's last-used time: at most once an hour, never per use. */
const LAST_USED_INTERVAL_MS = 60 * 60_000;

/**
 * A socket close that failed is retried, never dropped: 30 s, then doubling to a 15-minute cap, for
 * as long as the registration lives. A revoked sign-in's socket must not keep streaming because a
 * host is down, so the registration outlives every failed attempt (the socket hosts enforce their
 * own send-time check besides, auth-contract.ts).
 */
const SOCKET_RETRY_STEPS_MS = [30_000, 60_000, 120_000, 240_000, 480_000, 15 * 60_000];

/** One alarm pass touches at most this many registrations and host calls: the rest wait their turn. */
const SOCKET_RETRY_SIDS = 15;
const SOCKET_RETRY_CALLS = 30;

/** The backoff before the next pass, after a registration has failed this many times. */
function retryDelay(attempts: number) {
  const step =
    SOCKET_RETRY_STEPS_MS[Math.min(Math.max(attempts, 1) - 1, SOCKET_RETRY_STEPS_MS.length - 1)];

  return step ?? 15 * 60_000;
}

const Registration = Schema.Struct({
  token: Token,
  ownerId: Owner.fields.id,
  login: Owner.fields.login,
  /** "Chrome on macOS", written by the Worker from the request's User-Agent. */
  label: Schema.optional(Schema.String),
  /** The request's two-letter country, when Cloudflare named one. */
  country: Schema.optional(Schema.String),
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

type RevokedSid = typeof RevokedSid.Type;

type Sockets = typeof Sockets.Type;

type Pruned = typeof Pruned.Type;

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

/**
 * The socket half of a sign-out, as one seam: the objects that host WebSockets implement
 * `closeSocketsFor(sid)`, so `auth` asks each host registered for the sid to close its socket and
 * publishes the feed's last frame. Tests replace this with a fake; production always calls a host.
 */
export type SocketClose = (host: string, sid: string) => Promise<void>;

/**
 * Ask one host to close the sockets of one sign-in. A host that throws here — a broken object, or
 * one that predates `closeSocketsFor` — takes the same path: the close stays owed and the alarm
 * retries it. The sign-out itself has already happened either way.
 */
async function closeOnHost(env: Env, host: string, sid: string) {
  // A host this build cannot address is refused here, before any object exists under that name: a
  // junk name must never instantiate an Agent (or a projects object) that reports a close it never
  // made. An old object without `closeSocketsFor` still throws, which the retry keeps as pending.
  if (!SOCKET_HOST.test(host))
    throw new Error("The socket host is not an object this build addresses");

  const [namespace, name] = host.split(":");

  if (name === undefined) throw new Error("The socket host has no object name");

  // Both hosts declare `closeSocketsFor` (the socket half), so the call needs no view of the stub.
  // An object one deploy behind does not declare it: the call throws, which `closeSockets` keeps
  // as `pending` and the alarm retries until the sign-in's own window ends.
  const stub = namespace === "projects" ? env.PROJECTS.getByName(name) : env.AGENT.getByName(name);

  await stub.closeSocketsFor(sid);
}

let socketCloseOverride: SocketClose | undefined;

/**
 * Tests only: replace the socket-host call, or restore the real one with no argument. It is only
 * honoured while the test binding is set (`DOLLY_TEST`), so a production build that exported this
 * name still closes sockets: nothing outside a test run can switch closes off.
 */
export const socketCloseForTests = (next?: SocketClose) => {
  socketCloseOverride = next;
};

/** The closer to use here: the test override only where the test binding says so. */
function socketCloser(env: Env): SocketClose {
  const override = env.DOLLY_TEST === "1" ? socketCloseOverride : undefined;

  return override ?? ((host, sid) => closeOnHost(env, host, sid));
}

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

/**
 * What this object stores for a display label: one line, no control characters, at most 120
 * characters. The label comes from a User-Agent header, so it is untrusted text everywhere.
 */
function cleanLabel(value: string | undefined) {
  if (value === undefined) return undefined;

  const text = value
    .replace(/\p{Cc}/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, LABEL_MAX);

  return text.length > 0 ? text : undefined;
}

/** A country is two letters Cloudflare reported, or nothing at all. */
function cleanCountry(value: string | undefined) {
  if (value === undefined) return undefined;

  const country = value.trim().toUpperCase();

  return /^[A-Z]{2}$/.test(country) ? country : undefined;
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
   * The Worker isolate's whole trust root: the newest key id, every key that still verifies, the
   * write-once owner a cookie's owner id must match, and the sign-ins revoked elsewhere — which is
   * what lets an isolate refuse a sign-out with no object call of its own.
   */
  async keyList(now: number): Promise<SigningKeyList> {
    // The caller's `now` is checked and then ignored: this object's clock is the only one a
    // deletion, an expiry or a rotation may come from (a caller could hand in any moment).
    instant(now);

    const at = Date.now();

    await this.maintain(at);

    const ring = await this.ring(at);
    const owner = await this.ownerCopy();
    const revoked = await this.revokedSids(at);

    return {
      current: ring.current.kid,
      owner,
      keys: ring.keys.map((key) => ({
        kid: key.kid,
        secret: key.secret,
        verifyUntil: key.verifyUntil,
      })),
      revoked,
    };
  }

  /** The sids a key list must refuse: the ones revoked somewhere else, still inside their window. */
  private async revokedSids(now: number) {
    const revoked: string[] = [];

    for (const [key, raw] of await this.ctx.storage.list({ prefix: REVOKED_SID_PREFIX })) {
      const record = Schema.decodeUnknownOption(RevokedSid)(raw);
      const sid = key.slice(REVOKED_SID_PREFIX.length);

      if (Option.isSome(record) && record.value.until > now && SID.test(sid)) revoked.push(sid);
    }

    return revoked;
  }

  /**
   * Hourly maintenance, at most once an hour whatever traffic this object sees: expired renewal
   * records, expired tombstones, expired revoked sids, and socket registrations whose sign-in is
   * gone. Never a live record: every delete below is behind a stored expiry or the absence of the
   * record the entry depends on, and a corrupt record is left where it is.
   *
   * Bounded: one page of at most `PRUNE_DELETIONS` records per category, so a long backlog is
   * caught up over the following hours instead of costing one request an unbounded sweep. The
   * renewal prefix is read whole, because its size is the number of signed-in browsers and it is
   * also what decides which socket registrations are orphaned.
   */
  private async maintain(now: number) {
    const stamp = Schema.decodeUnknownOption(Pruned)(await this.ctx.storage.get(PRUNED_KEY));

    if (Option.isSome(stamp) && now - stamp.value.at < PRUNE_INTERVAL_MS) return;

    // Stamped before the sweeps: a failure skips to the next hour rather than being retried by
    // every key list in between, and nothing here is urgent enough to retry sooner. The legacy
    // cursor survives the stamp, so a failed call resumes where the last good one stopped.
    await this.ctx.storage.put(PRUNED_KEY, {
      at: now,
      legacy: Option.isSome(stamp) ? stamp.value.legacy : undefined,
    } satisfies Pruned);

    try {
      const live = new Set<string>();
      let unreadable = 0;

      for (const [key, raw] of await this.ctx.storage.list<Renewal>({ prefix: RENEWAL_PREFIX })) {
        const record = Schema.decodeUnknownOption(Renewal)(raw);

        // A record this build cannot read is left where it is: looking odd is never a sign-out.
        if (Option.isNone(record)) {
          unreadable += 1;
          continue;
        }

        if (record.value.expires <= now) await this.ctx.storage.delete(key);
        else live.add(record.value.signInId);
      }

      // The prefix only: a renewal key is a credential's fingerprint, never a log line.
      if (unreadable > 0)
        console.error(
          JSON.stringify({
            event: "auth_prune_unreadable_renewal",
            operation: "auth.maintain",
            prefix: RENEWAL_PREFIX,
            records: unreadable,
          }),
        );

      const sweep = async <A, I>(
        prefix: string,
        schema: Schema.Codec<A, I>,
        over: (value: A) => boolean,
      ) => {
        let deleted = 0;

        for (const [key, raw] of await this.ctx.storage.list({
          prefix,
          limit: PRUNE_DELETIONS,
        })) {
          const value = Schema.decodeUnknownOption(schema)(raw);

          if (deleted >= PRUNE_DELETIONS) break;

          if (Option.isSome(value) && over(value.value)) {
            await this.ctx.storage.delete(key);
            deleted += 1;
          }
        }
      };

      await sweep(REVOKED_PREFIX, Tombstone, (tombstone) => tombstone.expires <= now);
      await sweep(REVOKED_SID_PREFIX, RevokedSid, (record) => record.until <= now);
      await sweep(SOCKETS_PREFIX, Sockets, (entry) => entry.until <= now);

      for (const [key, raw] of await this.ctx.storage.list({ prefix: SOCKETS_PREFIX })) {
        const entry = Schema.decodeUnknownOption(Sockets)(raw);

        if (Option.isNone(entry)) continue;

        // A close already owed to a host is never dropped by a sweep: the retry owns it.
        if ((entry.value.pending ?? []).length > 0) continue;

        // A registration for a sign-in with no record left: no socket of this object can belong to
        // it any more, so the entry goes.
        if (entry.value.until > now && !live.has(key.slice(SOCKETS_PREFIX.length)))
          await this.ctx.storage.delete(key);
      }
    } catch (cause) {
      // Never the cause's details: storage errors must not carry a key or a record to a log.
      console.error(
        JSON.stringify({
          event: "auth_prune_failed",
          operation: "auth.maintain",
          error: cause instanceof Error ? cause.message : String(cause),
        }),
      );
    }

    // Off this answer's path: a restarting `owner` must not delay the key list a cold isolate is
    // waiting for. The call is bounded, and a failure is simply the next hour's problem.
    this.ctx.waitUntil(
      this.pruneLegacy(now, Option.isSome(stamp) ? stamp.value.legacy : undefined),
    );
  }

  /**
   * The one owner-side prune: the legacy `auth:session:*` / `auth:device:*` records past their own
   * stored expiry. `owner` decides what is expired with its own clock; this only carries the cursor
   * from one hourly pass to the next, and a call that fails is skipped until the next pass — the
   * stamp was already written, and the cursor stays where it was.
   */
  private async pruneLegacy(now: number, cursor: AuthLegacyCursor | undefined) {
    try {
      // The bound is a platform timeout, not a JS timer: this can run while a test has timers
      // fake, and a timer that never fires would hold the object's event open with it.
      const expiry = AbortSignal.timeout(LEGACY_PRUNE_TIMEOUT_MS);

      const expired = new Promise<never>((_, reject) =>
        expiry.addEventListener("abort", () =>
          reject(new Error("The owner object did not answer in time")),
        ),
      );

      const pruned = await Promise.race([
        this.env.AGENT.getByName("owner").authPruneLegacy(cursor),
        expired,
      ]);

      await this.ctx.storage.put(PRUNED_KEY, {
        at: now,
        legacy: pruned.next ?? undefined,
      } satisfies Pruned);
    } catch (cause) {
      console.error(
        JSON.stringify({
          event: "auth_legacy_prune_failed",
          operation: "auth.authPruneLegacy",
          error: cause instanceof Error ? cause.message : String(cause),
        }),
      );
    }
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
   * its first access cookie. A tombstone from an earlier sign-out of the same token is not cleared:
   * offering it again is refused, and nothing is recorded.
   *
   * The label and country are the request's own (User-Agent and `request.cf.country`), kept for the
   * device list. They are display text: nothing reads them to decide anything.
   */
  async register(now: number, value: typeof Registration.Type) {
    instant(now);

    const at = Date.now();
    const input = Schema.decodeUnknownOption(Registration)(value);

    if (Option.isNone(input)) throw new Error(`Invalid sign-in (${failedFields(value)})`);

    const remembered = await this.rememberOwner({
      id: input.value.ownerId,
      login: input.value.login,
    });

    if (remembered.state !== "ok") return remembered;

    const hash = await tokenHash(input.value.token);

    // A sign-out tombstoned this token: recording it again would put a row in the device list for a
    // credential that no longer works, and hand the browser an access cookie for a dead sign-in.
    // A new sign-in gets a new token from GitHub, so nothing legitimate needs a revival.
    const tombstone = Schema.decodeUnknownOption(Tombstone)(
      await this.ctx.storage.get(`${REVOKED_PREFIX}${hash}`),
    );

    if (Option.isSome(tombstone) && tombstone.value.expires > at)
      return { state: "refused" as const };

    const renewal: Renewal = {
      signInId: base64url(crypto.getRandomValues(new Uint8Array(16))),
      ownerId: input.value.ownerId,
      expires: at + RENEWAL_TTL_MS,
      createdAt: at,
      label: cleanLabel(input.value.label),
      country: cleanCountry(input.value.country),
      lastUsedAt: at,
    };

    await this.ctx.storage.put(`${RENEWAL_PREFIX}${hash}`, renewal);

    return this.issue(at, renewal, input.value.login);
  }

  /**
   * One renewal: a live record buys a fresh access cookie. A sign-in adopted from `owner`'s legacy
   * record is copied here first, so the second use of that browser never reads `owner` again.
   * The renewal record's own 30-day expiry does not slide.
   *
   * A renewal also refreshes the record's last-used time, at most once an hour: the device list
   * shows when a browser last used its credential, not the record's every touch.
   */
  async renew(now: number, value: string): Promise<Renewed> {
    instant(now);

    const at = Date.now();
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

      // In one transaction with the read, so a revoke that deleted the record between the two
      // cannot leave a phantom renewal record behind.
      if (at - (stored.value.lastUsedAt ?? 0) >= LAST_USED_INTERVAL_MS)
        await this.ctx.storage.transaction(async (tx) => {
          const current = Schema.decodeUnknownOption(Renewal)(
            await tx.get(`${RENEWAL_PREFIX}${hash}`),
          );

          if (Option.isNone(current) || current.value.signInId !== stored.value.signInId) return;

          await tx.put(`${RENEWAL_PREFIX}${hash}`, {
            ...current.value,
            lastUsedAt: at,
          } satisfies Renewal);
        });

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
    // A legacy record of this browser may predate the migration, so no tombstone names it. Once the
    // owner has signed out everywhere, no legacy credential may come back: signing in again writes
    // a new record, which is a new browser as far as this object is concerned.
    if (await this.ctx.storage.get(REVOKED_ALL_KEY)) return { state: "none" };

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
      lastUsedAt: now,
      adopted: true,
    };

    await this.ctx.storage.put(`${RENEWAL_PREFIX}${hash}`, renewal);

    return this.issue(now, renewal, legacy.value.login);
  }

  /**
   * Sign-out: tombstone the token, drop its record, close the sockets this sign-in opened, then
   * delete the legacy record in `owner` as sign-out always has. The tombstone comes first so a
   * failure after it can never leave a record that adopt would take back.
   *
   * The access cookie this browser already holds keeps working until it expires, which is the
   * behaviour sign-out has always had; a copied one is bounded by nothing else.
   */
  async signOut(now: number, value: string) {
    instant(now);

    const at = Date.now();
    const token = Schema.decodeUnknownOption(Token)(value);

    if (Option.isSome(token)) {
      const hash = await tokenHash(token.value);

      const stored = Schema.decodeUnknownOption(Renewal)(
        await this.ctx.storage.get(`${RENEWAL_PREFIX}${hash}`),
      );

      await this.ctx.storage.put(`${REVOKED_PREFIX}${hash}`, {
        at,
        expires: at + RENEWAL_TTL_MS,
      } satisfies Tombstone);
      await this.ctx.storage.delete(`${RENEWAL_PREFIX}${hash}`);

      // The sid joins the key list for the same short window a revocation from another browser
      // gets, so a copy of the access cookie this browser just dropped stops working inside it.
      if (Option.isSome(stored))
        await this.ctx.storage.put(`${REVOKED_SID_PREFIX}${stored.value.signInId}`, {
          until: at + REVOKED_SID_TTL_MS,
        } satisfies RevokedSid);

      await this.env.AGENT.getByName("owner").authSignOut(token.value);

      // The browser closes its own socket; this is what makes the socket of a copied cookie or a
      // second tab close too.
      if (Option.isSome(stored)) await this.closeSockets(at, stored.value.signInId);
    }

    return { signedIn: false };
  }

  /**
   * The signed-in browsers: one record per live sign-in, the caller's own marked. One storage read
   * of the renewal prefix and nothing else — no token and no hash leaves this object.
   */
  async listDevices(now: number, currentSid: string): Promise<AuthDeviceList> {
    instant(now);

    const at = Date.now();
    const devices: AuthDevice[] = [];

    for (const [, raw] of await this.ctx.storage.list<Renewal>({ prefix: RENEWAL_PREFIX })) {
      const decoded = Schema.decodeUnknownOption(Renewal)(raw);

      // An expired record is a sign-in that can no longer renew, so it is not listed; the hourly
      // prune deletes it.
      if (Option.isNone(decoded) || decoded.value.expires <= at) continue;

      const record = decoded.value;

      devices.push({
        id: record.signInId,
        label: cleanLabel(record.label) ?? "",
        country: cleanCountry(record.country) ?? null,
        createdAt: record.createdAt,
        lastUsedAt: record.lastUsedAt ?? record.createdAt,
        adopted: record.adopted === true,
        current: record.signInId === currentSid,
      });
    }

    // Newest first, so the browser that just signed in heads the list; the sid breaks ties so two
    // sign-ins in the same millisecond still have a stable order.
    devices.sort((left, right) =>
      right.createdAt === left.createdAt
        ? left.id < right.id
          ? -1
          : 1
        : right.createdAt - left.createdAt,
    );

    return { devices };
  }

  /**
   * Revoke one sign-in, whoever is asking: one transaction writes a tombstone for the record's
   * token, deletes every record of that sid, and publishes the sid to the key list for the access
   * cookie's window. Then the socket hosts that hold a socket for it are asked to close it; a host
   * that cannot be reached is retried by the alarm, never by the caller.
   */
  async revokeSid(now: number, sid: string) {
    instant(now);

    const at = Date.now();

    if (!SID.test(sid)) return { state: "unknown" as const };

    const revoked = await this.ctx.storage.transaction(async (tx) => {
      const records = await tx.list<Renewal>({ prefix: RENEWAL_PREFIX });

      const own = [...records].filter(([, record]) =>
        Schema.decodeUnknownOption(Renewal)(record).pipe(
          Option.map((decoded) => decoded.signInId === sid),
          Option.getOrElse(() => false),
        ),
      );

      if (own.length === 0) return false;

      for (const [key] of own) {
        await tx.put(`${REVOKED_PREFIX}${key.slice(RENEWAL_PREFIX.length)}`, {
          at,
          expires: at + RENEWAL_TTL_MS,
        } satisfies Tombstone);
        await tx.delete(key);
      }

      await tx.put(`${REVOKED_SID_PREFIX}${sid}`, {
        until: at + REVOKED_SID_TTL_MS,
      } satisfies RevokedSid);

      return true;
    });

    if (!revoked) return { state: "unknown" as const };

    await this.closeSockets(at, sid);

    return { state: "ok" as const };
  }

  /**
   * Revoke every sign-in, this object's own storage in one transaction: every renewal record is
   * tombstoned and deleted, every sid it named joins the key list for the access cookie's window,
   * and every registered socket is closed afterwards.
   */
  async revokeAll(now: number) {
    instant(now);

    const at = Date.now();

    const sids = await this.ctx.storage.transaction(async (tx) => {
      const revoked: string[] = [];

      // Recorded in the same transaction as the tombstones: a legacy `auth:session:` record that
      // this pass never saw can never be adopted back afterwards.
      await tx.put(REVOKED_ALL_KEY, { at });

      for (const [key, raw] of await tx.list<Renewal>({ prefix: RENEWAL_PREFIX })) {
        const decoded = Schema.decodeUnknownOption(Renewal)(raw);

        await tx.put(`${REVOKED_PREFIX}${key.slice(RENEWAL_PREFIX.length)}`, {
          at,
          expires: at + RENEWAL_TTL_MS,
        } satisfies Tombstone);
        await tx.delete(key);

        if (Option.isSome(decoded)) revoked.push(decoded.value.signInId);
      }

      // A socket registered for a sign-in whose record is already gone is revoked with the rest.
      for (const [key] of await tx.list({ prefix: SOCKETS_PREFIX }))
        revoked.push(key.slice(SOCKETS_PREFIX.length));

      for (const sid of new Set(revoked)) {
        if (!SID.test(sid)) continue;

        await tx.put(`${REVOKED_SID_PREFIX}${sid}`, {
          until: at + REVOKED_SID_TTL_MS,
        } satisfies RevokedSid);
      }

      return [...new Set(revoked)].filter((sid) => SID.test(sid));
    });

    for (const sid of sids) await this.closeSockets(at, sid);

    return { state: "ok" as const, revoked: sids.length };
  }

  /**
   * One WebSocket upgrade, and a socket host's own send-time check: the Worker names the sign-in
   * and the object holding the socket, and this answers whether that sign-in may still have one.
   *
   * `refused` while a socket of this sign-in could still exist: a revoked marker that has not
   * expired, or no live record at all (signed out, expired, or pruned). A socket host that cannot
   * get an answer must not send: it withholds frames and lets the browser re-upgrade.
   *
   * `host` is the qualified object name of `auth-contract.ts` (`agent:<name>`, `projects:<name>`);
   * anything else is refused, so no object is ever instantiated for a junk name. One read when the
   * host is already registered — the send-time path writes nothing — and one write at most for a
   * new host. The renewal list is read because a sign-in is keyed by the hash of its token, not by
   * its sid: its size is the number of signed-in browsers.
   */
  async socketHost(now: number, sid: string, host: string, purpose: SocketHostPurpose = "upgrade") {
    instant(now);

    const at = Date.now();

    if (!SID.test(sid)) return { state: "refused" as const };

    // A name that addresses no object is a failure, not a refusal: a refusal clears the browser's
    // cookies as "signed out elsewhere", and this browser is signed in perfectly well.
    if (!SOCKET_HOST.test(host))
      throw new Error("The socket host is not an object this build addresses");

    const revoked = Schema.decodeUnknownOption(RevokedSid)(
      await this.ctx.storage.get(`${REVOKED_SID_PREFIX}${sid}`),
    );

    if (Option.isSome(revoked) && revoked.value.until > at) return { state: "refused" as const };

    const key = `${SOCKETS_PREFIX}${sid}`;
    const existing = Schema.decodeUnknownOption(Sockets)(await this.ctx.storage.get(key));

    // A send-time re-check is a fixed number of reads: the registration names the record it was
    // registered behind, so nothing lists a prefix. A registration written before that field
    // existed has none and pays one scan, without a write.
    if (purpose === "recheck" && Option.isSome(existing) && existing.value.record !== undefined) {
      // The sign-in, not this host's place in the list: an evicted host still serves a live one.
      if (!(await this.liveRecord(existing.value.record, sid, at)))
        return { state: "refused" as const };

      return { state: "ok" as const };
    }

    const found = await this.signInRecord(sid, at);

    if (found === undefined) return { state: "refused" as const };

    // A re-check of a registration written before `record` existed: one scan, still no write.
    if (purpose === "recheck") return { state: "ok" as const };

    if (Option.isSome(existing) && existing.value.hosts.includes(host)) {
      // A send-time re-check reads and nothing more: an upgrade of a host that is already newest
      // does not write either, so one open socket costs one read a minute and no writes.
      const position = existing.value.hosts.indexOf(host);
      const newest = position === existing.value.hosts.length - 1;

      if (newest) return { state: "ok" as const };

      // An upgrade moves its host to the newest end: the list is ordered by last registration,
      // which is what decides who is evicted first.
      const hosts = [
        ...existing.value.hosts.slice(0, position),
        ...existing.value.hosts.slice(position + 1),
        host,
      ];

      await this.ctx.storage.put(key, {
        ...existing.value,
        hosts,
        record: found.key,
      } satisfies Sockets);

      return { state: "ok" as const };
    }

    const registered = Option.isSome(existing) ? [...existing.value.hosts, host] : [host];
    const owed = new Set(Option.isSome(existing) ? (existing.value.pending ?? []) : []);

    // Past the bound the oldest host that owes no close goes: an owed close is retried until the
    // host confirms or the sign-in ends, so it is never the one dropped.
    while (registered.length > SOCKET_HOSTS_MAX) {
      const oldest = registered.findIndex((name) => name !== host && !owed.has(name));

      if (oldest === -1) break;

      registered.splice(oldest, 1);
    }

    await this.ctx.storage.put(key, {
      hosts: registered,
      until: at + RENEWAL_TTL_MS,
      record: found.key,
      attempts: Option.isSome(existing) ? existing.value.attempts : undefined,
      deferred: Option.isSome(existing) ? existing.value.deferred : undefined,
      pending: Option.isSome(existing) ? existing.value.pending : undefined,
      nextAt: Option.isSome(existing) ? existing.value.nextAt : undefined,
    } satisfies Sockets);

    return { state: "ok" as const };
  }

  /**
   * Whether this sid's own sign-in can still renew: a record of it that has not expired and whose
   * token is not tombstoned. A revoked sign-in, an expired one, a signed-out one and one whose
   * record was pruned all answer no — which is what keeps a socket from streaming after its
   * sign-in is over, whatever state a marker is in.
   */
  /**
   * The live renewal record behind a sign-in, or undefined when there is none. This is the scan a
   * registration does once, at its upgrade: the key it finds is what a re-check reads directly.
   */
  private async signInRecord(sid: string, now: number) {
    for (const [key, raw] of await this.ctx.storage.list<Renewal>({ prefix: RENEWAL_PREFIX })) {
      const record = Schema.decodeUnknownOption(Renewal)(raw);

      if (Option.isNone(record) || record.value.signInId !== sid || record.value.expires <= now)
        continue;

      const tombstone = Schema.decodeUnknownOption(Tombstone)(
        await this.ctx.storage.get(`${REVOKED_PREFIX}${key.slice(RENEWAL_PREFIX.length)}`),
      );

      if (Option.isSome(tombstone) && tombstone.value.expires > now) continue;

      return { key, record: record.value };
    }

    return undefined;
  }

  /**
   * Whether the record named by `key` is still a live sign-in for `sid`: no scan, two reads. The
   * sid is checked here, not only at upgrade: one token can be registered twice (a replayed
   * exchange), and the older sid must not read the newer record as its own.
   */
  private async liveRecord(key: string, sid: string, now: number) {
    const record = Schema.decodeUnknownOption(Renewal)(await this.ctx.storage.get(key));

    if (Option.isNone(record) || record.value.signInId !== sid || record.value.expires <= now)
      return false;

    const tombstone = Schema.decodeUnknownOption(Tombstone)(
      await this.ctx.storage.get(`${REVOKED_PREFIX}${key.slice(RENEWAL_PREFIX.length)}`),
    );

    return !(Option.isSome(tombstone) && tombstone.value.expires > now);
  }

  /**
   * Ask every host that holds a socket for this sign-in to close it. A host that fails is left in
   * the registration's `pending` list for the alarm, and the registration goes once the last host
   * has confirmed: the retry state lives here and nowhere else.
   */
  private async closeSockets(now: number, sid: string) {
    const key = `${SOCKETS_PREFIX}${sid}`;
    const existing = Schema.decodeUnknownOption(Sockets)(await this.ctx.storage.get(key));

    if (Option.isNone(existing)) return;

    const closed: string[] = [];
    const failed: string[] = [];

    for (const host of existing.value.hosts) {
      try {
        await socketCloser(this.env)(host, sid);
        closed.push(host);
      } catch {
        failed.push(host);
      }
    }

    const remaining = existing.value.hosts.filter((host) => !closed.includes(host));

    if (remaining.length === 0) {
      await this.ctx.storage.delete(key);

      return;
    }

    const attempts = (existing.value.attempts ?? 0) + 1;
    const nextAt = now + retryDelay(attempts);

    // The registration stays until every host confirms, or until the sign-in itself is over: a
    // close that never lands is retried, never dropped.
    await this.ctx.storage.transaction(async (tx) => {
      await tx.put(key, {
        ...existing.value,
        hosts: remaining,
        pending: failed,
        attempts,
        deferred: undefined,
        nextAt,
      } satisfies Sockets);
      await this.armSocketCloses(tx);
    });

    console.error(
      JSON.stringify({
        event: "auth_socket_close_failed",
        operation: "auth.closeSocketsFor",
        hosts: failed.length,
      }),
    );
  }

  /** Auth has one alarm. Use all pending work, not just the registrations last attempted. */
  private async armSocketCloses(tx: DurableObjectTransaction) {
    const now = Date.now();
    let earliest: number | undefined;

    for (const raw of (await tx.list({ prefix: SOCKETS_PREFIX })).values()) {
      const decoded = Schema.decodeUnknownOption(Sockets)(raw);

      if (Option.isNone(decoded) || !decoded.value.pending?.length) continue;

      const due = Math.max(now, Math.min(decoded.value.nextAt ?? now, decoded.value.until));

      earliest = earliest === undefined ? due : Math.min(earliest, due);
    }

    if (earliest === undefined) return;

    const armed = await tx.getAlarm();

    // A concurrent close can only bring an existing wake forward, never push one back.
    if (armed === null || earliest < armed) await tx.setAlarm(earliest);
  }

  /** The alarm and the RPC share one bounded retry pass if they overlap. */
  private socketRetry: Promise<void> | undefined;

  async retrySocketCloses(now: number) {
    instant(now);

    this.socketRetry ??= this.retryDueSocketCloses().finally(() => {
      this.socketRetry = undefined;
    });
    await this.socketRetry;
    await this.ctx.storage.transaction((tx) => this.armSocketCloses(tx));

    return { ok: true };
  }

  /** Retry due closes in bounded rounds, re-arming promptly for hosts the caps did not reach. */
  private async retryDueSocketCloses() {
    const at = Date.now();
    let touched = 0;
    let calls = 0;

    for (const [key, raw] of await this.ctx.storage.list({ prefix: SOCKETS_PREFIX })) {
      if (touched >= SOCKET_RETRY_SIDS || calls >= SOCKET_RETRY_CALLS) break;

      const decoded = Schema.decodeUnknownOption(Sockets)(raw);

      if (Option.isNone(decoded)) continue;

      const entry = decoded.value;
      const pending = entry.pending ?? [];

      if (entry.until <= at) {
        touched += 1;
        await this.ctx.storage.delete(key);

        continue;
      }

      if (pending.length === 0 || (entry.nextAt ?? 0) > at) continue;

      touched += 1;

      // If the cap split this round, the deferred hosts are first; the rest already failed and
      // back off once this round finishes. A failed host cannot crowd out the unattempted ones.
      const unattempted = pending.slice(0, entry.deferred ?? pending.length);
      const failed = entry.deferred === undefined ? [] : pending.slice(entry.deferred);
      const batch = unattempted.splice(0, SOCKET_RETRY_CALLS - calls);
      const closed = new Set<string>();

      for (const host of batch) {
        calls += 1;

        try {
          await socketCloser(this.env)(host, key.slice(SOCKETS_PREFIX.length));
          closed.add(host);
        } catch {
          failed.push(host);
        }
      }

      const hosts = entry.hosts.filter((host) => !closed.has(host));
      const owed = [...unattempted, ...failed];

      if (hosts.length === 0 && owed.length === 0) {
        await this.ctx.storage.delete(key);

        continue;
      }

      const deferred = unattempted.length || undefined;
      const attempts = (entry.attempts ?? 0) + (deferred === undefined ? 1 : 0);

      await this.ctx.storage.put(key, {
        ...entry,
        hosts,
        pending: owed,
        attempts,
        deferred,
        nextAt: deferred === undefined ? at + retryDelay(attempts) : at,
      } satisfies Sockets);
    }
  }

  /** A storage failure must reject the alarm so the platform retries it. */
  async alarm() {
    await this.retrySocketCloses(Date.now());
  }
}
