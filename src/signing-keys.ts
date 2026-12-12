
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

export type KeyListCache<T, C> = {
                                                                                                   
  read(context: C, now: number, refresh?: boolean): Promise<T | undefined>;
                                                                                         
  reset(): void;
};

export function keyListCache<T, C>(
  load: (context: C, now: number) => Promise<T | undefined>,
  floorMs: number,
): KeyListCache<T, C> {
  let cached: T | undefined;
  let loading: Promise<T | undefined> | undefined;
  let attemptedAt = 0;

  return {
    async read(context, now, refresh = false) {

      if (cached !== undefined && !refresh) return cached;

      if (loading === undefined) {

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
