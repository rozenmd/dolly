import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

/**
 * `NAME=value` where the name says it holds a credential (an env file, an `export`, a command's
 * inline variable). The value is a quoted string or the run of characters up to whitespace; `==`
 * and `=>` are comparisons and arrows, not assignments. A match starts only where a name can
 * start and the name is a single run checked afterwards ({@link CREDENTIAL_NAME}), so a long run of
 * name characters is scanned once, not once per position (quadratic on a 48 KB separator line).
 */
const ASSIGNMENT =
  /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+\s*=(?![=>])\s*)("[^"\n]*"|'[^'\n]*'|[^\s"'`,;&|)]+)/g;

const CREDENTIAL_NAME = /SECRET|TOKEN|PASSWORD|PASSWD|KEY/i;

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
    .replace(ASSIGNMENT, (match, name: string, value: string) =>
      CREDENTIAL_NAME.test(name) && !value.startsWith("[redacted") ? `${name}[redacted]` : match,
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

/** JSON with each string value redacted before it is encoded, so escaping can't hide a secret. */
export function redactedJson(value: Schema.Json, secrets: readonly string[] = []) {
  return JSON.stringify(value, (_key, item) =>
    Predicate.isString(item) ? redact(item, secrets) : item,
  );
}

const JsonText = Schema.fromJsonString(Schema.Json);

/**
 * Redact text that may be JSON (a tool's serialized result): its string values before it is
 * encoded again, or the text itself when it isn't JSON.
 */
export function redactText(text: string, secrets: readonly string[] = []) {
  if (/^\s*[[{]/.test(text)) {
    const parsed = Schema.decodeUnknownOption(JsonText)(text);

    if (Option.isSome(parsed)) return redactedJson(parsed.value, secrets);
  }

  return redact(text, secrets);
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
