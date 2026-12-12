import { env } from "cloudflare:workers";
import * as Predicate from "effect/Predicate";
import { runInDurableObject } from "cloudflare:test";
import { ACCESS_COOKIE, RENEWAL_COOKIE } from "../src/auth-cookie";

const token = "test-session-token";
const owner = { id: 1, login: "octocat" };

/**
 * Request headers for a browser signed in with GitHub as the owner. Call `signIn` first: it fills
 * this object's `Cookie` with a valid signed access cookie and the renewal credential, so a request
 * is authenticated in the Worker isolate without touching an object.
 */
export const headers = { Cookie: "" };

function base64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

export async function tokenHash(value: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));

  return base64url(new Uint8Array(digest));
}

export type Browser = { readonly sid: string; readonly cookie: string };

/**
 * Seed the owner, one legacy session record and the `auth` object a completed GitHub device sign-in
 * would leave behind. `owner`'s legacy record is what a browser signed in before the `auth` object
 * existed still holds; the auth record is what every later request uses.
 */
export async function signIn(value?: string): Promise<Browser> {
  const browser = await signInBrowser(Predicate.isString(value) ? value : token);

  headers.Cookie = browser.cookie;

  return browser;
}

export async function signInBrowser(
  value: string,
  device: { readonly label?: string; readonly country?: string } = {},
): Promise<Browser> {
  const key = await tokenHash(value);

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("auth:owner", owner);
    await state.storage.put(`auth:session:${key}`, {
      ownerId: owner.id,
      expires: Date.now() + 86_400_000,
    });
  });

  const issued = await env.AUTH.getByName("auth").register(Date.now(), {
    token: value,
    ownerId: owner.id,
    login: owner.login,
    label: device.label,
    country: device.country,
  });

  if (issued.state !== "ok")
    throw new Error(`signIn could not register a session: ${issued.state}`);

  return {
    sid: issued.sid,
    cookie: `${ACCESS_COOKIE}=${issued.access}; ${RENEWAL_COOKIE}=${value}`,
  };
}
