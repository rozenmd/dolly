import { env } from "cloudflare:workers";
import * as Predicate from "effect/Predicate";
import { onTestFinished } from "vite-plus/test";
import { runInDurableObject } from "cloudflare:test";
import { ACCESS_COOKIE, RENEWAL_COOKIE } from "../src/auth-cookie";

const token = "test-session-token";
const owner = { id: 1, login: "octocat" };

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

export async function signIn(value?: string): Promise<Browser> {
  const browser = await signInBrowser(Predicate.isString(value) ? value : token);

  headers.Cookie = browser.cookie;
  onTestFinished(() => {
    headers.Cookie = "";
  });

  return browser;
}

export async function signInBrowser(
  value: string,
  device: { readonly label?: string; readonly country?: string } = {},
  ownerId = owner.id,
): Promise<Browser> {
  const key = await tokenHash(value);

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("auth:owner", { ...owner, id: ownerId });
    await state.storage.put(`auth:session:${key}`, {
      ownerId,
      expires: Date.now() + 86_400_000,
    });
  });

  const issued = await env.AUTH.getByName("auth").register(Date.now(), {
    token: value,
    ownerId,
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
