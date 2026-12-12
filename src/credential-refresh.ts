import type { OAuthCredential } from "@earendil-works/pi-ai";
import * as Effect from "effect/Effect";
import { ChatGPTProtocol, refreshCredential } from "./chatgpt-login";
import type { Credentials } from "./credentials";
import { exceptionDetails, redact } from "./diagnostics";
import { OperationError } from "./operations";

export const OAUTH_MINIMUM_VALIDITY_MS = 5 * 60 * 1000;

export const oauthDue = (credential: OAuthCredential, now = Date.now()) =>
  now + OAUTH_MINIMUM_VALIDITY_MS >= credential.expires;

const refreshable = (providerId: string) => providerId === "openai";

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

export const refreshStoredCredential = (credentials: Credentials, providerId: string) =>
  credentials.modify(providerId, async (current) => {
    if (current?.type !== "oauth" || !oauthDue(current) || !refreshable(providerId))
      return undefined;

    return refresh(current);
  });

const REJECTED =
  /(?<!\d)401(?!\d)|unauthori[sz]ed|authentication[_ ]error|invalid[_ ]?(?:x-)?api[-_ ]?key|incorrect api key|invalid[_ ]?(?:access[_ ]?)?token|token (?:has )?expired|expired token/;

export const credentialRejected = (errorMessage: string) =>
  REJECTED.test(errorMessage.toLowerCase());
