import * as Effect from "effect/Effect";
import {
  ACCESS_COOKIE,
  RENEWAL_COOKIE,
  cookieValue,
  verifyAccess,
  type Identity,
} from "./auth-cookie";
import { SIGN_IN_FRESH_MS, waitForSignIn } from "./auth-contract";
import { DEV_OWNER, devSignedIn } from "./dev-seed";
import type { Env } from "./env";
import { rpc } from "./operations";

export type Resolution =
  | { readonly state: "signed-in"; readonly identity: Identity }
  | { readonly state: "renewed"; readonly identity: Identity; readonly access: string }
  | { readonly state: "signed-out" }
  | { readonly state: "revoked" }
  | { readonly state: "failed" };

export function sameOrigin(request: Request) {
  const origin = request.headers.get("Origin");
  const site = request.headers.get("Sec-Fetch-Site");
  const own = new URL(request.url).origin;

  if (origin !== null && origin !== own) return false;

  if (site !== null && site !== "same-origin") return false;

  return true;
}

async function devIdentity(env: Env): Promise<Identity> {
  const { login } = await Effect.runPromise(
    rpc("auth.dev", async () => await env.AGENT.getByName("owner").devSeed()),
  );

  return { login, ownerId: DEV_OWNER.id, sid: "dev-seed" };
}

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
    const startedAt = Date.now();

    const renewed = await waitForSignIn(
      env.AUTH.getByName("auth").renew(startedAt, renewal),
      SIGN_IN_FRESH_MS,
    );

    const at = Date.now();

    if (
      !renewed ||
      at < startedAt ||
      at - startedAt >= SIGN_IN_FRESH_MS ||
      renewed.state === "unavailable"
    )
      return { state: "failed" };

    if (renewed.state !== "ok")
      return revoked ? { state: "revoked" } : { state: unchecked ? "failed" : "signed-out" };

    return {
      state: "renewed",
      access: renewed.access,
      identity: { login: renewed.login, ownerId: renewed.ownerId, sid: renewed.sid },
    };
  } catch (cause) {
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
