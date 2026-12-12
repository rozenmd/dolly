import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { ACCESS_COOKIE, RENEWAL_COOKIE } from "../src/auth-cookie";

const token = "test-session-token";
const owner = { id: 1, login: "octocat" };

export const headers = { Cookie: "" };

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
