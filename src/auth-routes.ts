import { Hono, type Context } from "hono";
import * as Schema from "effect/Schema";
import { clearedCookieHeaders } from "./auth-cookie";
import { AUTH_DEVICES_PATH, SID } from "./auth-contract";
import { resolveSignIn } from "./auth-request";
import type { Env } from "./env";

export const authRoutes = new Hono<{ Bindings: Env }>();

const SIGN_IN = { error: "Sign in with GitHub" } as const;
const UNKNOWN = { error: "Unknown sign-in" } as const;
const FAILED = { error: "Request failed; check Worker logs" } as const;

function logFailure(event: string, operation: string, cause: unknown) {
  console.error(
    JSON.stringify({
      event,
      operation,
      error: cause instanceof Error ? cause.message : String(cause),
    }),
  );
}

async function caller(c: Context<{ Bindings: Env }>) {
  const signedIn = await resolveSignIn(c.req.raw, c.env);

  return signedIn.state === "signed-in" || signedIn.state === "renewed"
    ? signedIn.identity.sid
    : undefined;
}

function clearCookies(c: Context<{ Bindings: Env }>) {
  for (const header of clearedCookieHeaders()) c.header("Set-Cookie", header, { append: true });
}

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
    logFailure("auth_devices_failed", "auth.listDevices", cause);

    return c.json(FAILED, 502);
  }
});

authRoutes.delete(`${AUTH_DEVICES_PATH}/:id`, async (c) => {
  const sid = await caller(c);

  if (!sid) return c.json(SIGN_IN, 401);

  const id = c.req.param("id");

  if (!SID.test(id)) return c.json(UNKNOWN, 404);

  let revoked;

  try {
    revoked = await c.env.AUTH.getByName("auth").revokeSid(Date.now(), id);
  } catch (cause) {
    logFailure("auth_device_revoke_failed", "auth.revokeSid", cause);

    return c.json(FAILED, 502);
  }

  if (revoked.state !== "ok") return c.json(UNKNOWN, 404);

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

  clearCookies(c);

  return c.json({ ok: true });
});
