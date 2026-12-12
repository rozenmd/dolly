export type SigningKeyPolicy = {
  readonly prefix: string;

  readonly periodMs: number;

  readonly retentionMs: number;
};

export type SigningKey = {
  readonly kid: string;
  readonly secret: string;
  readonly createdAt: number;
  readonly signUntil: number;
  readonly verifyUntil: number;
};

export type SigningKeyRing = {
  readonly current: SigningKey;
  readonly keys: readonly SigningKey[];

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
  read(context: C, now: number, refresh?: boolean): Promise<CachedList<T> | undefined>;
  isUsable(list: CachedList<T>, now: number): boolean;

  reset(): void;
};

export function keyListCache<T, C>(
  load: (context: C, now: number) => Promise<T | undefined>,
  maxAgeMs: number,
): KeyListCache<T, C> {
  let cached: CachedList<T> | undefined;
  let observedAt = Number.NEGATIVE_INFINITY;
  let generation = 0;
  let attemptedAt = Number.NEGATIVE_INFINITY;
  let loading: Promise<void> | undefined;

  function usable(now: number) {
    if (now < observedAt) {
      cached = undefined;
      generation += 1;
      attemptedAt = Math.min(attemptedAt, now);
    }

    observedAt = now;

    if (cached && now - cached.loadedAt >= maxAgeMs) cached = undefined;

    return cached;
  }

  return {
    async read(context, now, refresh = false) {
      const current = usable(now);

      if (current && !refresh && now - current.loadedAt < maxAgeMs) return current;

      if (loading === undefined) {
        if (now - attemptedAt < maxAgeMs) return current;

        attemptedAt = now;
        const startedIn = generation;

        const pending = load(context, now)
          .then((loaded) => {
            const at = Date.now();

            usable(at);

            if (loaded !== undefined && generation === startedIn && at - now < maxAgeMs)
              cached = { value: loaded, loadedAt: now };
          })
          .finally(() => {
            if (loading === pending) loading = undefined;
          });

        loading = pending;
      }

      await loading;

      return usable(Date.now());
    },
    isUsable(list, now) {
      return usable(now) === list;
    },
    reset() {
      cached = undefined;
      observedAt = Number.NEGATIVE_INFINITY;
      generation += 1;
      attemptedAt = Number.NEGATIVE_INFINITY;
      loading = undefined;
    },
  };
}
