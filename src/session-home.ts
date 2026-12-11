import type { Agent } from "./agent";
import type { Env } from "./env";
import {
  canonicalSessionId,
  isLocalConversationId,
  isObjectSessionId,
  parsePublicId,
  sessionObjectName,
} from "./session-id";

/**
 * The Worker's half of one Durable Object per session (agent.ts): `owner` stays the control plane
 * and a session that has a home is served by its own object instead.
 *
 * `owner.hasHomes()` (agent.ts) is the programme's gate: false until something records a home, and
 * true for the rest of the object's life once one exists. Recording is behind the stored
 * `settings:session-objects` setting, which defaults to off and may name an allowlist of parent
 * sessions (`sessionObjects()` / `setSessionObjects()` on `owner`, exposed as
 * `GET|PUT /api/settings/session-objects` in index.ts); turning it off again only stops new homes
 * for sessions that start in `owner`, so existing ones keep routing here — and a session already in
 * an object of its own keeps spawning new sessions elsewhere (`owner` decides that from its own
 * records, never from the setting).
 *
 * The gate and `homeOf` are paid by the id shapes that cannot say where they live: a 12-character
 * NanoID, a legacy UUID, a conversation id and its alias. A 16-character id is minted only for a
 * session `owner` spawned into its own object (`mintObjectSessionId`, `createSessionObject`), so its
 * length alone names its object and `destination` answers it without asking `owner` anything.
 */

const OWNER = "owner";

/** The reply a per-session route that had to stay on `owner` would send (see `sessionHasHome`). */
export const SESSION_NOT_HOME = "Not available for this session yet";

/** `owner`'s prefix for the home it recorded: every session object `owner` spawned has one. */
export const HOME_KEY_PREFIX = "home:";

/** Where `owner` records a session's home object name (`homeOf` in agent.ts reads this key). */
export const homeKey = (publicId: string) => `${HOME_KEY_PREFIX}${publicId}`;

/**
 * How long "no session has a home" is trusted, so an isolate serves a page polling sessions with at
 * most one tiny `hasHomes` request a minute and no `homeOf` call at all. Short enough that a home
 * recorded after the setting was turned on starts being used without an isolate restart.
 */
const NO_HOMES_TTL_MS = 60_000;

/**
 * How long a write trusts the same "no homes" answer. A message or abort must not pay an owner
 * request on every send while the setting is off, but a longer window would leave a message sent
 * just after the first home was recorded going to `owner`. Five seconds bounds that: `owner` has no
 * conversation for a spawned session's public id, so it answers not-found (the sender sees "Session
 * not found") and can never append the message to another conversation. Once any home exists the
 * gate answers true for the isolate's life, so no write asks again.
 */
const NO_HOMES_WRITE_TTL_MS = 5_000;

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
 * kept for a minute of reads and five seconds of writes (see `NO_HOMES_WRITE_TTL_MS`).
 */
let anyHomes: { answer: boolean; askedAt: number } | undefined;

/** The gate's failure is logged once an isolate, not once a request while `owner` is unhealthy. */
let gateFailureLogged = false;

/** `owner.homeOf` failing is logged the same way: once an isolate, then failed closed to `owner`. */
let homeLookupFailureLogged = false;

/** When a not-found last forced the gate to be re-asked; bounds what a flood of bad ids costs. */
let lastGateRecheckAt = 0;

/** Ask `owner` and remember the answer. A rejection keeps the last answer and fails closed. */
async function askGate(owner: DurableObjectStub<Agent>) {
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

type GateAnswer = {
  /** True once any session has a home. */
  any: boolean;
  /** True when the answer is a cached false, not one this call asked for. */
  cached: boolean;
};

async function homesExist(owner: DurableObjectStub<Agent>, write: boolean): Promise<GateAnswer> {
  if (anyHomes?.answer === true) return { any: true, cached: false };

  const ttl = write ? NO_HOMES_WRITE_TTL_MS : NO_HOMES_TTL_MS;

  if (anyHomes && Date.now() < anyHomes.askedAt + ttl) return { any: false, cached: true };

  return { any: await askGate(owner), cached: false };
}

type Destination = {
  /** The object that serves the session. */
  stub: DurableObjectStub<Agent>;
  /** True when that object is the session's own, not `owner`. */
  homed: boolean;
  /** True when `owner` was chosen from a cached "no homes", without asking it this time. */
  cachedNoHomes: boolean;
};

/**
 * Which object serves a session, and whether it is a session object. Shared by `agentFor` (which
 * needs the stub) and `sessionHasHome` (which needs the classification), so both read one gate and
 * one per-session cache.
 *
 * `sessionId` is whatever the URL carries: a public id (a 12-character NanoID for a session hosted
 * in `owner`, a 16-character one for a session hosted in its own object, or a legacy UUID), or a
 * conversation id alias, in any case (a public id is normalised first). Resolving an alias stays in
 * `owner` (`homeOf` in agent.ts), so this module never needs to tell the two apart — except for the
 * 16-character shape, which names its own object and is answered without asking `owner` anything.
 */
async function destination(
  env: Env,
  sessionId: string,
  options: { write?: boolean },
): Promise<Destination> {
  // A public id may arrive in any case (a hand-typed URL): every stored key and object name carries
  // the canonical form (session-id.ts), so normalise before it is used as one.
  const id = canonicalSessionId(sessionId);
  const publicId = parsePublicId(id);

  // An id minted for a session in its own object names that object directly: `sessionObjectName` is
  // `session-<id>`, which is exactly what `owner` records under `home:<id>` when it mints one, and
  // it mints this length nowhere else (agent.ts `createSessionObjectNow`). The length is the whole
  // record (`isObjectSessionId`), so this is the answer `hasHomes` plus `homeOf` would give, given
  // without either call: the control plane is not on the request path of a session it does not
  // host. Every other id shape — a 12-character NanoID, a legacy UUID, a conversation id and its
  // alias — takes the path below, unchanged.
  if (publicId !== undefined && isObjectSessionId(publicId))
    return {
      stub: env.AGENT.getByName(sessionObjectName(publicId)),
      homed: true,
      cachedNoHomes: false,
    };

  const owner = env.AGENT.getByName(OWNER);
  const gate = await homesExist(owner, options.write === true);

  if (!gate.any) return { stub: owner, homed: false, cachedNoHomes: gate.cached };

  boundCaches();

  const home = homes.get(id);

  if (home !== undefined)
    return { stub: env.AGENT.getByName(home), homed: true, cachedNoHomes: false };

  const trustedUntil = noHome.get(id);

  if (!options.write && trustedUntil !== undefined && trustedUntil > Date.now())
    return { stub: owner, homed: false, cachedNoHomes: false };

  let recorded: string | undefined;

  try {
    recorded = await owner.homeOf(id);
  } catch (error) {
    // Fail closed to today's behaviour, like the gate: a broken lookup serves `owner`, never a 502.
    if (!homeLookupFailureLogged) {
      homeLookupFailureLogged = true;
      console.warn("session_home.lookup", error);
    }

    return { stub: owner, homed: false, cachedNoHomes: false };
  }

  if (recorded === undefined) {
    if (!options.write) noHome.set(id, Date.now() + NO_HOME_TTL_MS);

    return { stub: owner, homed: false, cachedNoHomes: false };
  }

  // A recorded home is trusted only when it names exactly this session's object. A typo, `owner` or
  // another session's name would answer about the wrong conversation, so it is treated as no home:
  // never route one session's request to an object that hosts a different one. (A request naming a
  // conversation-id alias is not a public id, so it never matches a home: a spawned session's only
  // unique name is its public id, and `owner`'s alias table only names `owner`'s own sessions.)
  if (publicId === undefined || recorded !== sessionObjectName(publicId)) {
    warnMisrecorded(id, recorded);

    if (!options.write) noHome.set(id, Date.now() + NO_HOME_TTL_MS);

    return { stub: owner, homed: false, cachedNoHomes: false };
  }

  homes.set(id, recorded);
  noHome.delete(id);

  return { stub: env.AGENT.getByName(recorded), homed: true, cachedNoHomes: false };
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
  homeLookupFailureLogged = false;
  lastGateRecheckAt = 0;
  homes.clear();
  noHome.clear();
  warned.clear();
};

/**
 * The Durable Object that serves one session's requests.
 *
 * A `write` is a call the control plane cannot absorb — a new message, or an abort: sending one to
 * the wrong object loses it. A read may trust "no homes" for a minute; a write trusts it for five
 * seconds, so write traffic costs at most one gate request per isolate per five seconds while
 * nothing is homed. The window that leaves is a message sent within five seconds of the very first
 * home ever recorded: it reaches `owner`, which has no conversation for a spawned session's public
 * id and answers not-found (the sender sees "Session not found"), never another session's
 * conversation. A read has no such window: `routedRead` re-asks the gate once and retries on the
 * home when `owner` answers not-found after a cached "no homes" (bounded to one re-ask per five
 * seconds). Once the gate is true, a write also skips the per-session "no home" cache and asks
 * `homeOf`, so a session whose home was recorded under a fresh negative is still found. (A spawned
 * worker's first prompt does not come through here at all: `owner` delivers it object to object.)
 */
export async function agentFor(
  env: Env,
  sessionId: string,
  options: { write?: boolean } = {},
): Promise<DurableObjectStub<Agent>> {
  return (await destination(env, sessionId, options)).stub;
}

/**
 * Whether a not-found is worth retrying on a home: only when the request reached `owner` from a
 * cached "no homes" (an answer asked for this request is authoritative), and only for a public id.
 * A decimal id names a conversation in `owner` (a legacy alias), never a session hosted elsewhere,
 * so its not-found is final and must cost no request.
 */
const retryable = (first: Destination, sessionId: string) =>
  first.cachedNoHomes && !isLocalConversationId(sessionId);

/**
 * Re-ask the gate once after a not-found and answer the session's home when the freshness check
 * finds one. Bounded to one re-ask per `NO_HOMES_WRITE_TTL_MS`, whichever unknown ids ask, so a
 * flood cannot hammer `owner`; undefined means "keep the not-found you have".
 */
async function reaskForHome(env: Env, sessionId: string) {
  if (Date.now() - lastGateRecheckAt < NO_HOMES_WRITE_TTL_MS) return undefined;

  lastGateRecheckAt = Date.now();

  if (!(await askGate(env.AGENT.getByName(OWNER)))) return undefined;

  const retried = await destination(env, sessionId, {});

  return retried.homed ? retried.stub : undefined;
}

/**
 * Run one call through the object that serves the session, retrying once when a cached "no homes"
 * made `owner` answer not-found for a session whose home was recorded since.
 *
 * A freshly spawned worker's page can arrive on an isolate that asked the gate shortly before the
 * spawn: the cached false sends the request to `owner`, which answers not-found, and nothing would
 * retry. For a public id this drops the cached false, asks the gate once, and retries the call on
 * the home when it turns true (see `retryable`/`reaskForHome`). A message or an abort keeps the
 * five-second window in `agentFor` instead: those are not safe to replay blind, and `owner`
 * answering not-found is an error the sender can see.
 *
 * It is the gate TTL the caller's wrapper implies that decides the window, not this function:
 * `routedRead` and `routedWrite` differ only in what they promise about replaying.
 */
async function routed<Call>(
  env: Env,
  sessionId: string,
  call: (agent: DurableObjectStub<Agent>) => Call,
): Promise<Awaited<Call> | undefined> {
  const first = await destination(env, sessionId, {});
  const result = await call(first.stub);

  if (result !== undefined || !retryable(first, sessionId)) return result;

  const home = await reaskForHome(env, sessionId);

  return home === undefined ? result : await call(home);
}

/**
 * Run one read through the object that serves the session, retrying once when a cached "no homes"
 * made `owner` answer not-found for a session whose home was recorded since (see `routed`).
 */
export function routedRead<Call>(
  env: Env,
  sessionId: string,
  read: (agent: DurableObjectStub<Agent>) => Call,
): Promise<Awaited<Call> | undefined> {
  return routed(env, sessionId, read);
}

/**
 * Run one sidebar choice through the object that serves the session: an archive, "keep in sidebar",
 * a pin, a seen mark, a title or a model setting. Each is a setter, so applying it twice is the
 * same state, and not-found means the object that was asked wrote nothing — which is what makes the
 * one retry `routed` makes safe here. It costs what the read gate costs (at most one tiny
 * `hasHomes` request a minute per isolate while nothing is homed), not the write gate a message
 * pays: nothing is lost by the answer being not-found, so there is no reason to trust "no homes"
 * for less time.
 */
export function routedWrite<Call>(
  env: Env,
  sessionId: string,
  write: (agent: DurableObjectStub<Agent>) => Call,
): Promise<Awaited<Call> | undefined> {
  return routed(env, sessionId, write);
}

/**
 * Open one live stream through the object that serves the session, retrying once when a cached "no
 * homes" made `owner` answer not-found for a session whose home was recorded since.
 *
 * `/api/sessions/:id/events` cannot be replayed once it is open, so this retries the *upgrade*
 * instead of the stream: an object that knows no such conversation answers 404 before it pairs the
 * socket (`acceptSocket` in agent.ts), so a not-found reply means nothing was opened and nothing is
 * lost by asking again. Any other answer — the 101 itself included — is final. The retry is bounded
 * exactly like `routedRead`'s: one re-ask per write TTL per isolate, and no request at all while
 * `owner` answers for the session.
 */
export async function routedStream(
  env: Env,
  sessionId: string,
  open: (agent: DurableObjectStub<Agent>) => Promise<Response>,
): Promise<Response> {
  const first = await destination(env, sessionId, {});
  const response = await open(first.stub);

  if (response.status !== 404 || !retryable(first, sessionId)) return response;

  const home = await reaskForHome(env, sessionId);

  return home === undefined ? response : await open(home);
}

/**
 * Whether this session is served by its own object.
 *
 * Every per-session route is served where the session lives (`agentFor`/`routedRead`/`routedWrite`),
 * so nothing needs a refusal any more — `refusedRoutes` and `factsRoutes` in index.ts are both empty
 * and keep this gate only as the seam that test walks. What still asks is the owner-only
 * `GET /api/debug/rows/:id` route, which answers a homed session's counters from the object that
 * hosts it and 404s every other id. A 16-character id is answered from its shape with no request at
 * all; every other shape costs no request while nothing is homed (the gate answers false), and
 * otherwise reuses `agentFor`'s per-session cache.
 */
export async function sessionHasHome(env: Env, sessionId: string) {
  return (await destination(env, sessionId, {})).homed;
}

/**
 * Whether `owner` recorded a home for `sessionId` that names exactly that session's object: the
 * existence check `/api/debug/rows/:id` makes before it reads a session object's own row meter.
 *
 * Routing no longer needs a record for a 16-character id (`destination` answers the shape), but this
 * diagnostic route must keep answering not-found for an id no spawn minted: every object can report
 * a row meter, so the recorded home is the only thing that says a session is there. It therefore
 * asks `homeOf` for any shape and validates the answer exactly as `destination` does — one `owner`
 * RPC on a diagnostic route, and it never routes a request. Failure answers false, as the routing
 * path fails closed to `owner`.
 */
export async function homeRecorded(env: Env, sessionId: string): Promise<boolean> {
  const id = canonicalSessionId(sessionId);
  const publicId = parsePublicId(id);

  if (publicId === undefined) return false;

  let recorded: string | undefined;

  try {
    recorded = await env.AGENT.getByName(OWNER).homeOf(id);
  } catch (error) {
    if (!homeLookupFailureLogged) {
      homeLookupFailureLogged = true;
      console.warn("session_home.lookup", error);
    }

    return false;
  }

  return recorded === sessionObjectName(publicId);
}
