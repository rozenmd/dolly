import * as Effect from "effect/Effect";
import {
  ACCESS_COOKIE,
  RENEWAL_COOKIE,
  cookieValue,
  verifyAccess,
  type Identity,
} from "./auth-cookie";
import { DEV_OWNER, devSignedIn } from "./dev-seed";
import type { Env } from "./env";
import { rpc } from "./operations";

/**
 * What a request is signed in as, resolved once per request.
 *
 * A valid access cookie is verified in this isolate with no object call at all, and a sign-in the
 * cached key list names as revoked is refused in memory the same way. Anything else asks the `auth`
 * object once, which answers with a fresh access cookie when the renewal credential is live
 * (including a copy adopted from a pre-existing sign-in). Every failure is closed: a request
 * without a proven identity is signed out, never signed in by default.
 */

export type Resolution =
  | { readonly state: "signed-in"; readonly identity: Identity }
  | { readonly state: "renewed"; readonly identity: Identity; readonly access: string }
  | { readonly state: "signed-out" }
  /** A valid access cookie for a sign-in revoked somewhere else: a sign-out with an answer of its own. */
  | { readonly state: "revoked" }
  /** The auth object could not answer: not a sign-out, and never a sign-in. */
  | { readonly state: "failed" };

/**
 * Cross-site protection for state-changing requests. A browser sends `Origin` on every non-GET and
 * `Sec-Fetch-Site` on every request, so a request with neither comes from a non-browser client (a
 * test, curl, another Worker), which cannot be tricked into carrying the owner's cookies. Those are
 * allowed; a browser request must be same-origin by both headers.
 */
export function sameOrigin(request: Request) {
  const origin = request.headers.get("Origin");
  const site = request.headers.get("Sec-Fetch-Site");
  const own = new URL(request.url).origin;

  if (origin !== null && origin !== own) return false;

  if (site !== null && site !== "same-origin") return false;

  return true;
}

/** Local development signs in without a cookie (dev-seed.ts); everything else needs one. */
async function devIdentity(env: Env): Promise<Identity> {
  const { login } = await Effect.runPromise(
    rpc("auth.dev", async () => await env.AGENT.getByName("owner").devSeed()),
  );

  return { login, ownerId: DEV_OWNER.id, sid: "dev-seed" };
}

/**
 * One request is resolved once, however many layers ask: the sign-in middleware answers first and a
 * handler that needs the identity (the devices routes) reads the same answer instead of repeating
 * the object calls. The answer depends only on the cookies this request carries and the clock.
 */
const resolutions = new WeakMap<Request, Promise<Resolution>>();

export function resolveSignIn(request: Request, env: Env): Promise<Resolution> {
  const answered = resolutions.get(request);

  if (answered !== undefined) return answered;

  const resolution = resolveOnce(request, env);

  resolutions.set(request, resolution);

  return resolution;
}

async function resolveOnce(request: Request, env: Env): Promise<Resolution> {
  if (devSignedIn(env)) return { state: "signed-in", identity: await devIdentity(env) };

  const now = Date.now();
  const access = cookieValue(request, ACCESS_COOKIE);

  // A key list this isolate could not read leaves the access cookie unchecked. That is an outage,
  // not a sign-out — unless a renewal still proves who is asking.
  let unchecked = false;
  let revoked = false;

  if (access) {
    const verified = await verifyAccess(access, env, now);

    if (verified.state === "ok") return { state: "signed-in", identity: verified.identity };

    unchecked = verified.state === "unavailable";
    revoked = verified.state === "revoked";
  }

  const renewal = cookieValue(request, RENEWAL_COOKIE);

  if (!renewal)
    return revoked ? { state: "revoked" } : { state: unchecked ? "failed" : "signed-out" };

  try {
    const renewed = await env.AUTH.getByName("auth").renew(now, renewal);

    // An answer this version cannot read (an `auth` object one deploy behind on which owner record
    // shape it knows) is an outage to retry, not a sign-out: the credential is still good.
    if (renewed.state === "unavailable") return { state: "failed" };

    // A revoked sign-in answers as revoked even with no credential left: it is the answer a client
    // shows instead of the sign-in screen. The renewal is tried first, because a browser can hold
    // a stale revoked access cookie beside the renewal credential of a newer sign-in.
    if (renewed.state !== "ok")
      return revoked ? { state: "revoked" } : { state: unchecked ? "failed" : "signed-out" };

    return {
      state: "renewed",
      access: renewed.access,
      identity: { login: renewed.login, ownerId: renewed.ownerId, sid: renewed.sid },
    };
  } catch (cause) {
    // Never the cause's details: an auth error must not carry a cookie, token or key to a log.
    console.error(
      JSON.stringify({
        event: "auth_renewal_failed",
        operation: "auth.renew",
        error: cause instanceof Error ? cause.message : String(cause),
      }),
    );

    return { state: "failed" };
  }
}
