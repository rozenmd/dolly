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

type CachedList<T> = { readonly value: T; readonly loadedAt: number };

export type KeyListCache<T, C> = {
  /** The cached list, read once when cold and again only when it is older than the window. */
  read(context: C, now: number, refresh?: boolean): Promise<CachedList<T> | undefined>;
  /** Re-check the exact list after asynchronous verification, without I/O. */
  isUsable(list: CachedList<T>, now: number): boolean;
  /** Start cold (tests do this; a Worker isolate's lifetime is the cache's lifetime). */
  reset(): void;
};

/**
 * One cached list per isolate, read at most once per `maxAgeMs`. That number is both how long a
 * cached list counts as current and how often a refresh may ask again, so whatever a request
 * presents — a forged key id included — an isolate asks the object at most once a window.
 *
 * A list older than the window is re-read before it answers. A failed read still counts as
 * the window's attempt; it may fall back to a previous list only while that list is younger than
 * `maxStaleAgeMs`, measured from the start of its successful read. Concurrent readers share the
 * one in-flight read. `undefined` means there is no list fresh enough to trust.
 */
export function keyListCache<T, C>(
  load: (context: C, now: number) => Promise<T | undefined>,
  maxAgeMs: number,
  maxStaleAgeMs: number,
): KeyListCache<T, C> {
  let cached: CachedList<T> | undefined;
  let highestAt = Number.NEGATIVE_INFINITY;
  let attemptedAt = Number.NEGATIVE_INFINITY;
  let loading: Promise<void> | undefined;

  function usable(now: number) {
    highestAt = Math.max(highestAt, now);

    // Discard, rather than just refusing for one request: a rollback must never revive this list.
    if (cached && (now < cached.loadedAt || highestAt - cached.loadedAt >= maxStaleAgeMs))
      cached = undefined;

    return cached;
  }

  return {
    async read(context, now, refresh = false) {
      const current = usable(now);

      if (current && !refresh && highestAt - current.loadedAt < maxAgeMs) return current;

      if (loading === undefined) {
        // Never ask the object twice in one window, even if the last refresh failed.
        if (highestAt - attemptedAt < maxAgeMs) return current;

        attemptedAt = highestAt;
        loading = load(context, now)
          .then((loaded) => {
            if (loaded !== undefined) cached = { value: loaded, loadedAt: now };
          })
          .finally(() => {
            loading = undefined;
          });
      }

      await loading;

      // A refresh may have been slow. Never serve an expired fallback after waiting for it.
      return usable(Date.now());
    },
    isUsable(list, now) {
      return usable(now) === list;
    },
    reset() {
      cached = undefined;
      highestAt = Number.NEGATIVE_INFINITY;
      attemptedAt = Number.NEGATIVE_INFINITY;
      loading = undefined;
    },
  };
}
