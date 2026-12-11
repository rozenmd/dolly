import { env } from "cloudflare:workers";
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

/**
 * Seed the owner, one legacy session record and the `auth` object a completed GitHub device sign-in
 * would leave behind. `owner`'s legacy record is what a browser signed in before the `auth` object
 * existed still holds; the auth record is what every later request uses.
 */
export async function signIn() {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)),
  );

  const key = btoa(String.fromCharCode(...digest))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("auth:owner", owner);
    await state.storage.put(`auth:session:${key}`, {
      ownerId: owner.id,
      expires: Date.now() + 86_400_000,
    });
  });

  const issued = await env.AUTH.getByName("auth").register(Date.now(), {
    token,
    ownerId: owner.id,
    login: owner.login,
  });

  if (issued.state !== "ok")
    throw new Error(`signIn could not register a session: ${issued.state}`);

  headers.Cookie = `${ACCESS_COOKIE}=${issued.access}; ${RENEWAL_COOKIE}=${token}`;
}
