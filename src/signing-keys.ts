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
  /** The cached list, reading it once when cold and again only when asked and the floor allows. */
  read(context: C, now: number, refresh?: boolean): Promise<T | undefined>;
  /** Start cold (tests do this; a Worker isolate's lifetime is the cache's lifetime). */
  reset(): void;
};

/**
 * One cached list per isolate, read at most once per floor window whatever the last attempt did.
 * A loader failure is not cached as an answer — the caller stays unauthenticated — but it still
 * counts as the window's attempt, so a failing object is asked once per window rather than once
 * per request, and a request inside the window is answered from whatever the cache holds.
 * Concurrent readers share one in-flight read.
 */
export function keyListCache<T, C>(
  load: (context: C, now: number) => Promise<T | undefined>,
  floorMs: number,
): KeyListCache<T, C> {
  let cached: T | undefined;
  let loading: Promise<T | undefined> | undefined;
  let attemptedAt = 0;

  return {
    async read(context, now, refresh = false) {
      // A warm read never waits for someone else's refresh: the cached list still verifies, so the
      // common request path takes no object latency at all.
      if (cached !== undefined && !refresh) return cached;

      if (loading === undefined) {
        // Too soon after the last attempt — successful or not — answer from the cache, which may
        // be nothing at all. Fail closed either way, and never call the object per request.
        if (now - attemptedAt < floorMs) return cached;

        attemptedAt = now;
        loading = load(context, now).finally(() => {
          loading = undefined;
        });
      }

      const loaded = await loading;

      if (loaded !== undefined) cached = loaded;

      return loaded ?? cached;
    },
    reset() {
      cached = undefined;
      loading = undefined;
      attemptedAt = 0;
    },
  };
}
