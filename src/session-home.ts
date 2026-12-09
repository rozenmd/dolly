import type { Agent } from "./agent";
import type { Env } from "./env";

/**
 * The Worker's half of one Durable Object per session (agent.ts): `owner` stays the control plane
 * and a session that has a home is served by its own object instead.
 *
 * Nothing records a home yet, so this is off: `agentFor` answers with `owner` and makes no request
 * at all, and every request is served exactly as today. A later change that records a home writes
 * one storage key and turns the switch on.
 */

/** The programme's switch. Off until something records a home (a later PR). */
export const SESSION_OBJECTS = false;

const OWNER = "owner";

const SESSION_PREFIX = "session-";

/** Where `owner` records a session's home object name (`homeOf` in agent.ts reads this key). */
export const homeKey = (publicId: string) => `home:${publicId}`;

/** The object name a session's own Durable Object answers to. */
export const sessionObjectName = (publicId: string) => `${SESSION_PREFIX}${publicId}`;

/** The public session id an object name carries, or undefined when it names no session object. */
export function publicIdOf(objectName: string) {
  if (!objectName.startsWith(SESSION_PREFIX)) return undefined;

  const publicId = objectName.slice(SESSION_PREFIX.length);

  return publicId.length > 0 ? publicId : undefined;
}

/**
 * A session's home never changes once it is set, so it is remembered for the isolate's lifetime.
 * "No home" is not permanent: `owner` records one when it creates a session's object, so an id that
 * had none can gain one later — a session created now, or an alias resolved then. Trust a negative
 * only briefly, and only for reading: long enough that a page polling one session doesn't ask
 * `owner` on every request, short enough that a freshly created session is not misrouted for long.
 */
const NO_HOME_TTL_MS = 5_000;

/** Public id → object name recorded for it. */
const homes = new Map<string, string>();

/** Public id → when its "no home" answer stops being trusted. Reads only (see `agentFor`). */
const noHome = new Map<string, number>();

/**
 * An isolate can outlive many sessions, and a dropped entry only costs one `homeOf` call. Favour a
 * small cache over unbounded memory.
 */
const CACHE_LIMIT = 1_024;

function boundCaches() {
  if (homes.size + noHome.size < CACHE_LIMIT) return;

  const now = Date.now();

  for (const [publicId, until] of noHome) if (until <= now) noHome.delete(publicId);

  if (homes.size + noHome.size < CACHE_LIMIT) return;

  homes.clear();
  noHome.clear();
}

let routed = SESSION_OBJECTS;

/**
 * Tests only, as access.ts's `resetAccessKeyCache` is: start from a cold cache, and optionally with
 * the programme's switch on, so routing can be exercised before production records a home. The
 * cache holds settled answers only, never a promise owned by another request; production never
 * clears it, because an isolate's lifetime is the cache's lifetime.
 */
export const resetSessionHomesForTests = (objects = SESSION_OBJECTS) => {
  routed = objects;
  homes.clear();
  noHome.clear();
};

/**
 * The Durable Object that serves one session's requests.
 *
 * `sessionId` is whatever the URL carries: a public id or its UUID alias. Resolving an alias stays
 * in `owner` (`homeOf` in agent.ts), so this module never needs to tell the two apart.
 *
 * A `write` is a call the control plane cannot absorb — a new message, or an abort: sending one to
 * the wrong object loses it. It therefore never trusts a cached "no home", while a read does, so a
 * page polling one session costs nothing while nothing has a home.
 */
export async function agentFor(
  env: Env,
  sessionId: string,
  options: { write?: boolean } = {},
): Promise<DurableObjectStub<Agent>> {
  const owner = env.AGENT.getByName(OWNER);

  if (!routed) return owner;

  boundCaches();

  const home = homes.get(sessionId);

  if (home !== undefined) return env.AGENT.getByName(home);

  const trustedUntil = noHome.get(sessionId);

  if (!options.write && trustedUntil !== undefined && trustedUntil > Date.now()) return owner;

  const recorded = await owner.homeOf(sessionId);

  if (recorded === undefined) {
    if (!options.write) noHome.set(sessionId, Date.now() + NO_HOME_TTL_MS);

    return owner;
  }

  homes.set(sessionId, recorded);
  noHome.delete(sessionId);

  return env.AGENT.getByName(recorded);
}
