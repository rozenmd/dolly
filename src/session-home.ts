import type { Agent } from "./agent";
import type { Env } from "./env";

/**
 * The Worker's half of one Durable Object per session (agent.ts): `owner` stays the control plane
 * and a session that has a home is served by its own object instead.
 *
 * `owner.hasHomes()` (agent.ts) is the programme's gate: false until something records a home, and
 * true for the rest of the object's life once one exists. Recording is behind a stored setting that
 * defaults to off (`sessionObjects()` / `setSessionObjects()` on `owner`, exposed as
 * `GET|PUT /api/settings/session-objects` in index.ts); turning it off again only stops new homes,
 * so existing ones keep routing here.
 */

const OWNER = "owner";

const SESSION_PREFIX = "session-";

/** The reply for a per-session route that still lives on `owner` (see `sessionHasHome`). */
export const SESSION_NOT_HOME = "Not available for this session yet";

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
 * How long "no session has a home" is trusted, so an isolate serves a page polling sessions with at
 * most one tiny `hasHomes` request a minute and no `homeOf` call at all. Short enough that a home
 * recorded after the setting was turned on starts being used without an isolate restart.
 */
const NO_HOMES_TTL_MS = 60_000;

/**
 * A session's home never changes once it is set, so it is remembered for the isolate's lifetime.
 * "This session has no home" is not permanent: `owner` records one when it creates a session's
 * object, so an id that had none can gain one later. Trust a negative only briefly, and only for
 * reading: long enough that a page polling one session doesn't ask `owner` on every request.
 */
const NO_HOME_TTL_MS = 5_000;

/** Public id → object name recorded for it, once validated. */
const homes = new Map<string, string>();

/** Public id → when its "no home" answer stops being trusted. Reads only (see `agentFor`). */
const noHome = new Map<string, number>();

/** `session id → recorded name` already warned about, so a bad record is one log line, not one a request. */
const warned = new Set<string>();

/**
 * An isolate can outlive many sessions, and a dropped entry only costs one `homeOf` call. Favour a
 * small cache over unbounded memory.
 */
const CACHE_LIMIT = 1_024;

function boundCaches() {
  if (homes.size + noHome.size + warned.size < CACHE_LIMIT) return;

  const now = Date.now();

  for (const [publicId, until] of noHome) if (until <= now) noHome.delete(publicId);

  if (homes.size + noHome.size + warned.size < CACHE_LIMIT) return;

  homes.clear();
  noHome.clear();
  warned.clear();
}

/**
 * `owner`'s answer to "does any session have a home?", or undefined before it has been asked.
 *
 * `true` is kept for the isolate's life: a home is recorded once and never removed, so the gate
 * never has to be asked again and turning the setting off leaves existing homes routed. `false` is
 * kept for a minute of reads. A write never trusts it (see `agentFor`): that is what guarantees a
 * message sent just after `owner` recorded a home cannot be delivered to `owner` instead.
 */
let anyHomes: { answer: boolean; askedAt: number } | undefined;

/** The gate's failure is logged once an isolate, not once a request while `owner` is unhealthy. */
let gateFailureLogged = false;

async function homesExist(owner: DurableObjectStub<Agent>, write: boolean) {
  if (anyHomes?.answer === true) return true;

  if (!write && anyHomes && Date.now() < anyHomes.askedAt + NO_HOMES_TTL_MS) return false;

  let answer: boolean;

  try {
    answer = await owner.hasHomes();
  } catch (error) {
    // Fail closed to today's behaviour: a broken control plane must not break every session route.
    if (!gateFailureLogged) {
      gateFailureLogged = true;
      console.warn("session_home.gate", error);
    }

    return false;
  }

  anyHomes = { answer, askedAt: Date.now() };

  return answer;
}

type Destination = {
  /** The object that serves the session. */
  stub: DurableObjectStub<Agent>;
  /** True when that object is the session's own, not `owner`. */
  homed: boolean;
};

/**
 * Which object serves a session, and whether it is a session object. Shared by `agentFor` (which
 * needs the stub) and `sessionHasHome` (which needs the classification), so both read one gate and
 * one per-session cache.
 *
 * `sessionId` is whatever the URL carries: a public id or its UUID alias. Resolving an alias stays
 * in `owner` (`homeOf` in agent.ts), so this module never needs to tell the two apart.
 */
async function destination(
  env: Env,
  sessionId: string,
  options: { write?: boolean },
): Promise<Destination> {
  const owner = env.AGENT.getByName(OWNER);

  if (!(await homesExist(owner, options.write === true))) return { stub: owner, homed: false };

  boundCaches();

  const home = homes.get(sessionId);

  if (home !== undefined) return { stub: env.AGENT.getByName(home), homed: true };

  const trustedUntil = noHome.get(sessionId);

  if (!options.write && trustedUntil !== undefined && trustedUntil > Date.now())
    return { stub: owner, homed: false };

  const recorded = await owner.homeOf(sessionId);

  if (recorded === undefined) {
    if (!options.write) noHome.set(sessionId, Date.now() + NO_HOME_TTL_MS);

    return { stub: owner, homed: false };
  }

  // A recorded home is trusted only when it names exactly this session's object. A typo, `owner` or
  // another session's name would answer about the wrong conversation, so it is treated as no home:
  // never route one session's request to an object that hosts a different one. (A request naming a
  // conversation-id alias is not a public id, so it never matches a home: a spawned session's only
  // unique name is its public id, and `owner`'s alias table only names `owner`'s own sessions.)
  if (recorded !== sessionObjectName(sessionId)) {
    warnMisrecorded(sessionId, recorded);

    if (!options.write) noHome.set(sessionId, Date.now() + NO_HOME_TTL_MS);

    return { stub: owner, homed: false };
  }

  homes.set(sessionId, recorded);
  noHome.delete(sessionId);

  return { stub: env.AGENT.getByName(recorded), homed: true };
}

function warnMisrecorded(sessionId: string, recorded: string) {
  const key = `${sessionId}\u0000${recorded}`;

  if (warned.has(key)) return;

  warned.add(key);

  console.warn("session_home.misrecorded", { session: sessionId, home: recorded });
}

/**
 * Tests only, as access.ts's `resetAccessKeyCache` is: start from a cold gate and cache. The cache
 * holds settled answers only, never a promise owned by another request; production never clears it,
 * because an isolate's lifetime is the cache's lifetime.
 */
export const resetSessionHomesForTests = () => {
  anyHomes = undefined;
  gateFailureLogged = false;
  homes.clear();
  noHome.clear();
  warned.clear();
};

/**
 * The Durable Object that serves one session's requests.
 *
 * A `write` is a call the control plane cannot absorb — a new message, or an abort: sending one to
 * the wrong object loses it. A read may trust a cached "no home" for a few seconds, but a write
 * never trusts one: it asks `owner.hasHomes()` whenever the gate is not already known true, and then
 * `homeOf` as usual. Writes are rare (a user's message, an abort), so that costs one tiny owner call
 * each while nothing is homed — and it is what guarantees a session spawned a moment ago cannot have
 * its first message delivered to `owner`: `owner` records the home before it answers the spawn, so
 * any later write sees `hasHomes() === true` and routes to the recorded object. (A spawned worker's
 * first prompt does not come through here at all: `owner` delivers it object to object.)
 */
export async function agentFor(
  env: Env,
  sessionId: string,
  options: { write?: boolean } = {},
): Promise<DurableObjectStub<Agent>> {
  return (await destination(env, sessionId, options)).stub;
}

/**
 * Whether this session is served by its own object.
 *
 * The per-session routes that still live on `owner` (list row, rename, settings, children, queue,
 * scheduler, CI wait, workspace) ask this first: answering one for a homed session would describe a
 * different, colliding local conversation or 404. It costs no request while nothing is homed (the
 * gate answers false), and otherwise reuses `agentFor`'s per-session cache.
 */
export async function sessionHasHome(env: Env, sessionId: string) {
  return (await destination(env, sessionId, {})).homed;
}
