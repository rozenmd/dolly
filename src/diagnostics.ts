import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * `NAME=value` where the name says it holds a credential (an env file, an `export`, a command's
 * inline variable). The value is a quoted string or the run of characters up to whitespace; `==`
 * and `=>` are comparisons and arrows, not assignments.
 */
const CREDENTIAL_ASSIGNMENT =
  /(?<![A-Za-z0-9_])([A-Za-z0-9_.-]*(?:SECRET|TOKEN|PASSWORD|PASSWD|KEY)[A-Za-z0-9_.-]*\s*=(?![=>])\s*)("[^"\n]*"|'[^'\n]*'|[^\s"'`,;&|)]+)/gi;

/** Preserve exception details while removing OAuth credentials from provider response errors. */
export function redact(text: string, secrets: readonly string[] = []): string {
  let safe = text
    .replace(
      /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g,
      "[redacted private key]",
    )
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, "[redacted Anthropic token]")
    .replace(/\bsk-[A-Za-z0-9_-]{20,}/g, "[redacted API key]")
    .replace(
      /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
      "[redacted GitHub token]",
    )
    .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[redacted AWS key]")
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted JWT]")
    .replace(CREDENTIAL_ASSIGNMENT, (match, name: string, value: string) =>
      value.startsWith("[redacted") ? match : `${name}[redacted]`,
    )
    .replace(
      /((?:access_token|refresh_token|id_token|code_verifier|device_auth_id|user_code|authorization_code)["'\\\s]*[:=]["'\\\s]*)([^"'\\\s,}]+)/gi,
      "$1[redacted]",
    )
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]");

  for (const secret of secrets) {
    if (secret) safe = safe.split(secret).join("[redacted]");
  }

  return safe;
}

export function exceptionDetails(cause: unknown, secrets: readonly string[] = []) {
  return cause instanceof Error
    ? {
        name: cause.name,
        message: redact(
          Option.getOrElse(Schema.decodeUnknownOption(Schema.String)(cause.message), () =>
            String(cause),
          ),
          secrets,
        ),
        stack: redact(
          Option.getOrElse(Schema.decodeUnknownOption(Schema.String)(cause.stack), () => ""),
          secrets,
        ),
      }
    : { message: redact(String(cause), secrets) };
}
