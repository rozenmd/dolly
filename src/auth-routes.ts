import { Hono, type Context } from "hono";
import * as Schema from "effect/Schema";
import { clearedCookieHeaders } from "./auth-cookie";
import { AUTH_DEVICES_PATH, SID } from "./auth-contract";
import { resolveSignIn } from "./auth-request";
import type { Env } from "./env";

/**
 * The device list: what a browser can see about its own sign-ins, and how it signs one out or all
 * of them. Mounted inside `/api/*`, so the sign-in gate and the same-origin check in index.ts run
 * before every handler here — a request that reaches one is signed in and, for a DELETE, same
 * origin.
 */
export const authRoutes = new Hono<{ Bindings: Env }>();

const SIGN_IN = { error: "Sign in with GitHub" } as const;
const UNKNOWN = { error: "Unknown sign-in" } as const;
const FAILED = { error: "Request failed; check Worker logs" } as const;

/** Event name and operation only: no cookie, token or hash ever reaches a log. */
function logFailure(event: string, operation: string, cause: unknown) {
  console.error(
    JSON.stringify({
      event,
      operation,
      error: cause instanceof Error ? cause.message : String(cause),
    }),
  );
}

/**
 * The sid of the browser asking. The sign-in gate already resolved this request, so this is the
 * same answer from the per-request cache (auth-request.ts) — no second object call.
 */
async function caller(c: Context<{ Bindings: Env }>) {
  const signedIn = await resolveSignIn(c.req.raw, c.env);

  return signedIn.state === "signed-in" || signedIn.state === "renewed"
    ? signedIn.identity.sid
    : undefined;
}

function clearCookies(c: Context<{ Bindings: Env }>) {
  for (const header of clearedCookieHeaders()) c.header("Set-Cookie", header, { append: true });
}

/**
 * A short "Browser on OS" label for the device list, from the request's User-Agent. Display text
 * only: it recognizes a handful of browsers and systems and says "Browser" for anything else, so
 * the header itself is never echoed back into an answer.
 */
export function deviceLabel(userAgent: string | undefined) {
  if (!userAgent) return "Browser";

  const browser = /Edg(e|A|iOS)?\//.test(userAgent)
    ? "Edge"
    : /OPR\/|Opera/.test(userAgent)
      ? "Opera"
      : /Firefox\/|FxiOS\//.test(userAgent)
        ? "Firefox"
        : /Chrome\/|CriOS\//.test(userAgent)
          ? "Chrome"
          : /Safari\//.test(userAgent)
            ? "Safari"
            : "Browser";

  const system = /iPhone|iPad|iPod/.test(userAgent)
    ? "iOS"
    : /Android/.test(userAgent)
      ? "Android"
      : /CrOS/.test(userAgent)
        ? "ChromeOS"
        : /Mac OS X|Macintosh/.test(userAgent)
          ? "macOS"
          : /Windows/.test(userAgent)
            ? "Windows"
            : /Linux/.test(userAgent)
              ? "Linux"
              : undefined;

  return system === undefined ? browser : `${browser} on ${system}`;
}

/** The request's two-letter country, when Cloudflare named one: display text, never trusted. */
export function requestCountry(request: Request) {
  const country: unknown = request.cf?.country;

  return Schema.is(Schema.String)(country) ? country : undefined;
}

authRoutes.get(AUTH_DEVICES_PATH, async (c) => {
  const sid = await caller(c);

  if (!sid) return c.json(SIGN_IN, 401);

  try {
    return c.json(await c.env.AUTH.getByName("auth").listDevices(Date.now(), sid));
  } catch (cause) {
    // An `auth` object that cannot answer — or one a deploy behind, without `listDevices` — is an
    // outage to retry. It must never read as "no browser is signed in".
    logFailure("auth_devices_failed", "auth.listDevices", cause);

    return c.json(FAILED, 502);
  }
});

authRoutes.delete(`${AUTH_DEVICES_PATH}/:id`, async (c) => {
  const sid = await caller(c);

  if (!sid) return c.json(SIGN_IN, 401);

  const id = c.req.param("id");

  // Never a token or a hash: an id that is not a sid names no sign-in this object can hold.
  if (!SID.test(id)) return c.json(UNKNOWN, 404);

  let revoked;

  try {
    revoked = await c.env.AUTH.getByName("auth").revokeSid(Date.now(), id);
  } catch (cause) {
    logFailure("auth_device_revoke_failed", "auth.revokeSid", cause);

    return c.json(FAILED, 502);
  }

  if (revoked.state !== "ok") return c.json(UNKNOWN, 404);

  // The caller signed itself out: both of its cookies are dead, so the answer clears them.
  if (id === sid) clearCookies(c);

  return c.json({ ok: true });
});

authRoutes.delete(AUTH_DEVICES_PATH, async (c) => {
  const sid = await caller(c);

  if (!sid) return c.json(SIGN_IN, 401);

  try {
    await c.env.AUTH.getByName("auth").revokeAll(Date.now());
  } catch (cause) {
    logFailure("auth_devices_revoke_failed", "auth.revokeAll", cause);

    return c.json(FAILED, 502);
  }

  // Signing out everywhere includes this browser, so its cookies go with the answer.
  clearCookies(c);

  return c.json({ ok: true });
});
