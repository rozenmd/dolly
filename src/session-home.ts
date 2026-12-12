import type { Agent } from "./agent";
import type { Env } from "./env";
import {
  canonicalSessionId,
  isLocalConversationId,
  isObjectSessionId,
  parsePublicId,
  sessionObjectName,
} from "./session-id";

const OWNER = "owner";

export const SESSION_NOT_HOME = "Not available for this session yet";

export const HOME_KEY_PREFIX = "home:";

export const homeKey = (publicId: string) => `${HOME_KEY_PREFIX}${publicId}`;

const NO_HOMES_TTL_MS = 60_000;

const NO_HOMES_WRITE_TTL_MS = 5_000;

const NO_HOME_TTL_MS = 5_000;

const homes = new Map<string, string>();

const noHome = new Map<string, number>();

const warned = new Set<string>();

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

let anyHomes: { answer: boolean; askedAt: number } | undefined;

let gateFailureLogged = false;

let homeLookupFailureLogged = false;

let lastGateRecheckAt = 0;

async function askGate(owner: DurableObjectStub<Agent>) {
  let answer: boolean;

  try {
    answer = await owner.hasHomes();
  } catch (error) {
                                                                                                   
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
                                          
  any: boolean;
                                                                             
  cached: boolean;
};

async function homesExist(owner: DurableObjectStub<Agent>, write: boolean): Promise<GateAnswer> {
  if (anyHomes?.answer === true) return { any: true, cached: false };

  const ttl = write ? NO_HOMES_WRITE_TTL_MS : NO_HOMES_TTL_MS;

  if (anyHomes && Date.now() < anyHomes.askedAt + ttl) return { any: false, cached: true };

  return { any: await askGate(owner), cached: false };
}

type Destination = {
                                            
  stub: DurableObjectStub<Agent>;
                                                                 
  homed: boolean;
                                                                                            
  cachedNoHomes: boolean;
};

async function destination(
  env: Env,
  sessionId: string,
  options: { write?: boolean },
): Promise<Destination> {

  const id = canonicalSessionId(sessionId);
  const publicId = parsePublicId(id);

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

export const resetSessionHomesForTests = () => {
  anyHomes = undefined;
  gateFailureLogged = false;
  homeLookupFailureLogged = false;
  lastGateRecheckAt = 0;
  homes.clear();
  noHome.clear();
  warned.clear();
};

export async function agentFor(
  env: Env,
  sessionId: string,
  options: { write?: boolean } = {},
): Promise<DurableObjectStub<Agent>> {
  return (await destination(env, sessionId, options)).stub;
}

const retryable = (first: Destination, sessionId: string) =>
  first.cachedNoHomes && !isLocalConversationId(sessionId);

async function reaskForHome(env: Env, sessionId: string) {
  if (Date.now() - lastGateRecheckAt < NO_HOMES_WRITE_TTL_MS) return undefined;

  lastGateRecheckAt = Date.now();

  if (!(await askGate(env.AGENT.getByName(OWNER)))) return undefined;

  const retried = await destination(env, sessionId, {});

  return retried.homed ? retried.stub : undefined;
}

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

export function routedRead<Call>(
  env: Env,
  sessionId: string,
  read: (agent: DurableObjectStub<Agent>) => Call,
): Promise<Awaited<Call> | undefined> {
  return routed(env, sessionId, read);
}

export function routedWrite<Call>(
  env: Env,
  sessionId: string,
  write: (agent: DurableObjectStub<Agent>) => Call,
): Promise<Awaited<Call> | undefined> {
  return routed(env, sessionId, write);
}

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

export async function sessionHasHome(env: Env, sessionId: string) {
  return (await destination(env, sessionId, {})).homed;
}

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
