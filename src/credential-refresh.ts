import type { OAuthCredential } from "@earendil-works/pi-ai";
import * as Effect from "effect/Effect";
import { ChatGPTProtocol, refreshCredential } from "./chatgpt-login";
import type { Credentials } from "./credentials";

/**
 * Pi refreshes a stored OAuth credential once it has less than five minutes left (`auth/resolve`'s
 * `DEFAULT_OAUTH_MINIMUM_VALIDITY_MS`), through `CredentialStore.modify`. A session object holds no
 * credential of its own to write, so `owner` — the only object that stores one — runs that refresh
 * here, under its credential lock, and hands the fresh credential back.
 */
const REFRESH_WINDOW_MS = 5 * 60 * 1000;

/** Whether `credential` is inside the window Pi refreshes in. */
export const oauthDue = (credential: OAuthCredential, now = Date.now()) =>
  now + REFRESH_WINDOW_MS >= credential.expires;

/**
 * The providers whose OAuth token Dolly can refresh in the Worker. Pi keeps the refresh hook on
 * the provider's auth config; `openai` is the one provider Dolly registers OAuth for
 * (`chatgptProvider` in chatgpt-login.ts). Any other stored OAuth type is left as stored.
 */
const refreshable = (providerId: string) => providerId === "openai";

/**
 * Refresh `providerId`'s stored OAuth credential where it lives, and return it: Pi's `modify`
 * refresh, moved off a session object. The store's lock is held throughout and the credential is
 * re-read under it, so a concurrent refresh, login or logout is seen rather than overwritten.
 * Returns the current credential untouched when it is not due (or has no refresh hook here).
 */
export const refreshStoredCredential = (credentials: Credentials, providerId: string) =>
  credentials.modify(providerId, async (current) => {
    if (current?.type !== "oauth" || !oauthDue(current) || !refreshable(providerId))
      return undefined;

    return Effect.runPromise(
      refreshCredential(current).pipe(Effect.provide(ChatGPTProtocol.layer)),
    );
  });
