/**
 * A key list with ids, and the isolate-side cache that reads one.
 *
 * The newest key signs; older keys keep verifying until everything they could have signed has
 * expired. Rotation happens on a schedule the caller sets, and every entry point takes `now` from
 * its caller, so the whole thing is deterministic under an injected clock. Nothing here knows what
 * the keys sign, so a second, unrelated key list (different material, different object) can use it
 * unchanged.
 */

/** How one list behaves: where its state lives, how long a key signs and for how long old keys verify. */
export type SigningKeyPolicy = {
  /** Storage prefix. The signing key is `<prefix>current`, each key `<prefix>key:<kid>`. */
  readonly prefix: string;
  /** How long one key signs before the next is minted. */
  readonly periodMs: number;
  /** Extra time an old key keeps verifying after its period: the longest lifetime of one signature. */
  readonly retentionMs: number;
};

export type SigningKey = {
  readonly kid: string;
  readonly secret: string;
  readonly createdAt: number;
  readonly signUntil: number;
  readonly verifyUntil: number;
};

/** The key signing now, plus every key that still verifies (the current one included). */
export type SigningKeyRing = {
  readonly current: SigningKey;
  readonly keys: readonly SigningKey[];
  /** A new key was minted for this ring, so whatever else expires on rotation may be swept. */
  readonly rotated: boolean;
};

type Rotation = { readonly kid: string; readonly createdAt: number; readonly signUntil: number };

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

const stored = (policy: SigningKeyPolicy, kid: string) => `${policy.prefix}key:${kid}`;

/**
 * The ring at `now`: keep signing with the current key while its period lasts, otherwise mint one,
 * and drop every key whose retention is over. One storage read in the common case.
 */
export async function signingKeyRing(
  storage: DurableObjectStorage,
  policy: SigningKeyPolicy,
  now: number,
): Promise<SigningKeyRing> {
  const rotation = await storage.get<Rotation>(`${policy.prefix}current`);

  const current =
    rotation && rotation.signUntil > now
      ? await storage.get<SigningKey>(stored(policy, rotation.kid))
      : undefined;

  if (current) return { current, keys: await verifyingKeys(storage, policy, now), rotated: false };

  const minted: SigningKey = {
    kid: base64url(crypto.getRandomValues(new Uint8Array(12))),
    secret: base64url(crypto.getRandomValues(new Uint8Array(32))),
    createdAt: now,
    signUntil: now + policy.periodMs,
    verifyUntil: now + policy.periodMs + policy.retentionMs,
  };

  await storage.put(stored(policy, minted.kid), minted);
  await storage.put(`${policy.prefix}current`, {
    kid: minted.kid,
    createdAt: minted.createdAt,
    signUntil: minted.signUntil,
  } satisfies Rotation);

  const keys = await verifyingKeys(storage, policy, now);

  for (const [key, value] of await storage.list<SigningKey>({ prefix: `${policy.prefix}key:` }))
    if (value.verifyUntil <= now) await storage.delete(key);

  return { current: minted, keys, rotated: true };
}

async function verifyingKeys(storage: DurableObjectStorage, policy: SigningKeyPolicy, now: number) {
  const keys: SigningKey[] = [];

  for (const [, key] of await storage.list<SigningKey>({ prefix: `${policy.prefix}key:` }))
    if (key.verifyUntil > now) keys.push(key);

  return keys;
}

export type KeyListCache<T, C> = {
  /** The cached list, read once when cold and again only when it is older than the window. */
  read(context: C, now: number, refresh?: boolean): Promise<T | undefined>;
  /** Start cold (tests do this; a Worker isolate's lifetime is the cache's lifetime). */
  reset(): void;
};

/**
 * One cached list per isolate, read at most once per `maxAgeMs`. That number is both how long a
 * cached list counts as current and how often a refresh may ask again, so whatever a request
 * presents — a forged key id included — an isolate asks the object at most once a window.
 *
 * A list older than the window is re-read before it answers, which is what bounds how long an
 * identity the list no longer vouches for keeps working: one window plus one call. A failed
 * re-read is not cached as an answer — the previous list keeps answering, so an outage does not
 * sign anyone out — and it still counts as the window's attempt, so a failing object is asked once
 * per window rather than once per request. Concurrent readers share the one in-flight read.
 */
export function keyListCache<T, C>(
  load: (context: C, now: number) => Promise<T | undefined>,
  maxAgeMs: number,
): KeyListCache<T, C> {
  let cached: T | undefined;
  let readAt = 0;
  let attemptedAt = Number.NEGATIVE_INFINITY;
  let loading: Promise<T | undefined> | undefined;

  return {
    async read(context, now, refresh = false) {
      if (cached !== undefined && !refresh && now - readAt < maxAgeMs) return cached;

      if (loading === undefined) {
        // Too soon after the last attempt — successful or not — answer from the cache, which may
        // be older than the window or nothing at all. Never ask the object twice in one window.
        if (now - attemptedAt < maxAgeMs) return cached;

        attemptedAt = now;
        loading = load(context, now)
          .then((loaded) => {
            if (loaded !== undefined) {
              cached = loaded;
              readAt = now;
            }

            return loaded;
          })
          .finally(() => {
            loading = undefined;
          });
      }

      const loaded = await loading;

      return loaded ?? cached;
    },
    reset() {
      cached = undefined;
      readAt = 0;
      attemptedAt = Number.NEGATIVE_INFINITY;
      loading = undefined;
    },
  };
}
