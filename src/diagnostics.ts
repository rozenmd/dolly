import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

/**
 * `NAME=` where the name may say it holds a credential (an env file, an `export`, a command's
 * inline variable); `==` and `=>` are comparisons and arrows, not assignments. Only the name and
 * `=` are matched: the value is taken ({@link ASSIGNED_VALUE}) only for a credential name
 * ({@link CREDENTIAL_NAME}), so a value such as `Environment="DB_PASSWORD=…"` is still scanned for
 * the assignment inside it. A match starts only where a name can start, so a long run of name
 * characters is scanned once, not once per position (quadratic on a 48 KB separator line).
 */
const ASSIGNMENT = /(?<![A-Za-z0-9_.-])([A-Za-z0-9_.-]+)\s*=(?![=>])\s*/g;

/** An assigned value: a quoted string or the run of characters up to whitespace. */
const ASSIGNED_VALUE = /"[^"\n]*"|'[^'\n]*'|[^\s"'`,;&|)]+/y;

const CREDENTIAL_NAME = /SECRET|TOKEN|PASSWORD|PASSWD|KEY/i;

/** `text` with the value of every credential assignment redacted. */
function redactAssignments(text: string) {
  let out = "";
  let from = 0;

  for (const match of text.matchAll(ASSIGNMENT)) {
    const end = match.index + match[0].length;

    if (match.index < from || !CREDENTIAL_NAME.test(match[1] ?? "")) continue;

    ASSIGNED_VALUE.lastIndex = end;
    const value = ASSIGNED_VALUE.exec(text)?.[0];

    if (!value || value.startsWith("[redacted")) continue;

    out += `${text.slice(from, end)}[redacted]`;
    from = end + value.length;
  }

  return out + text.slice(from);
}

/** OAuth fields whose values are credentials whatever they look like. */
export const OAUTH_FIELD =
  /^(?:access_token|refresh_token|id_token|code_verifier|device_auth_id|user_code|authorization_code)$/i;

/** JSON keys whose string values are credentials: the OAuth fields, and secret-named keys. */
const CREDENTIAL_KEY = /secret|password|passwd|token$|api_?key|access_?key|private_?key/i;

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
    .replace(
      /((?:access_token|refresh_token|id_token|code_verifier|device_auth_id|user_code|authorization_code)["'\\\s]*[:=]["'\\\s]*)([^"'\\\s,}]+)/gi,
      "$1[redacted]",
    )
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]");

  safe = redactAssignments(safe);

  for (const secret of secrets) {
    if (secret) safe = safe.split(secret).join("[redacted]");
  }

  return safe;
}

/** JSON with each string value redacted before it is encoded, so escaping can't hide a secret. */
export function redactedJson(value: Schema.Json, secrets: readonly string[] = []) {
  return JSON.stringify(value, (key, item) => {
    if (!Predicate.isString(item)) return item;

    // The key says it's a credential even when the value looks like nothing in particular.
    if (OAUTH_FIELD.test(key) || CREDENTIAL_KEY.test(key)) return "[redacted]";

    return redact(item, secrets);
  });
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
