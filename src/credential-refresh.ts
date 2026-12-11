import type { OAuthCredential } from "@earendil-works/pi-ai";
import * as Effect from "effect/Effect";
import { ChatGPTProtocol, refreshCredential } from "./chatgpt-login";
import type { Credentials } from "./credentials";
import { exceptionDetails, redact } from "./diagnostics";
import { OperationError } from "./operations";

/**
 * Pi refreshes a stored OAuth credential once it has less than five minutes left (`auth/resolve`'s
 * `DEFAULT_OAUTH_MINIMUM_VALIDITY_MS`), through `CredentialStore.modify`. A session object holds no
 * credential of its own to write, so `owner` — the only object that stores one — runs that refresh
 * here, under its credential lock, and hands the fresh credential back.
 */
export const OAUTH_MINIMUM_VALIDITY_MS = 5 * 60 * 1000;

/** Whether `credential` is inside the window Pi refreshes in. */
export const oauthDue = (credential: OAuthCredential, now = Date.now()) =>
  now + OAUTH_MINIMUM_VALIDITY_MS >= credential.expires;

/**
 * The providers whose OAuth token Dolly can refresh in the Worker. Pi keeps the refresh hook on
 * the provider's auth config; `openai` is the one provider Dolly registers OAuth for
 * (`chatgptProvider` in chatgpt-login.ts). Any other stored OAuth type is left as stored.
 */
const refreshable = (providerId: string) => providerId === "openai";

/**
 * Refresh `credential` through the same hook the ChatGPT provider uses, with the provider's own
 * error mapping: a failed refresh can echo a token in its message or details, so both are redacted
 * against the credential being replaced before anything returns to a caller.
 */
const refresh = (credential: OAuthCredential) =>
  Effect.runPromise(
    refreshCredential(credential).pipe(
      Effect.provide(ChatGPTProtocol.layer),
      Effect.mapError(
        (error) =>
          new OperationError({
            operation: "chatgpt.refresh",
            message: redact(error.message, [credential.access, credential.refresh]),
            details: exceptionDetails(error, [credential.access, credential.refresh]),
          }),
      ),
    ),
  );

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

    return refresh(current);
  });

/**
 * Whether a failed model response says the provider rejected the credential the request was
 * signed with: an HTTP 401, or the wording the three providers use for a key that is invalid,
 * revoked or expired. It is the one signal a session object gets that the credential it borrowed
 * and cached is no longer good, so it drops its copy and the next request borrows again.
 *
 * A 403 is deliberately not matched: it is a permission (a model or project this credential may
 * not use), not a credential that changed, and re-borrowing would send the same one.
 */
const REJECTED =
  /(?<!\d)401(?!\d)|unauthori[sz]ed|authentication[_ ]error|invalid[_ ]?(?:x-)?api[-_ ]?key|incorrect api key|invalid[_ ]?(?:access[_ ]?)?token|token (?:has )?expired|expired token/;

/** Whether `errorMessage` says the provider rejected the credential the request carried. */
export const credentialRejected = (errorMessage: string) =>
  REJECTED.test(errorMessage.toLowerCase());
