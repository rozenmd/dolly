
declare const publicSessionId: unique symbol;

export type PublicSessionId = string & { readonly [publicSessionId]: true };

const OWNER_ID_LENGTH = 12;

const OBJECT_ID_LENGTH = 16;

const OWNER_ID = /^[0-9a-z]{12}$/;

const OBJECT_ID = /^[0-9a-z]{16}$/;

const ALL_DIGITS = /^[0-9]+$/;

const LEGACY_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const CANONICAL_DECIMAL = /^(?:0|[1-9][0-9]*)$/;

const SESSION_PREFIX = "session-";

const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

const UNBIASED_LIMIT = 252;

function canonicalPublicId(text: string): PublicSessionId | undefined {
  if ((OWNER_ID.test(text) || OBJECT_ID.test(text)) && !ALL_DIGITS.test(text)) {
    // SAFETY: the patterns admit only 12 or 16 lower-case `[0-9a-z]` characters, so a match is
    // canonical in the form it was written.
    return text as PublicSessionId;
  }

  if (LEGACY_UUID.test(text)) {
    // SAFETY: the pattern admits only a fixed, lower-case 8-4-4-4-12 hex UUID, so a match is too.
    return text as PublicSessionId;
  }

  return undefined;
}

export function parsePublicId(text: string): PublicSessionId | undefined {
  return canonicalPublicId(text.toLowerCase());
}

export function isLegacyUuid(id: PublicSessionId): boolean {
  return LEGACY_UUID.test(id);
}

export function isObjectSessionId(text: string): boolean {
  return OBJECT_ID.test(text) && !ALL_DIGITS.test(text);
}

function randomNanoId(length: number): string {
  const chars: string[] = [];

  while (chars.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(length))) {
      if (byte >= UNBIASED_LIMIT) continue;

      chars.push(ALPHABET[byte % ALPHABET.length]);

      if (chars.length === length) break;
    }
  }

  return chars.join("");
}

export function mintPublicId(): PublicSessionId {
  for (;;) {
    const id = parsePublicId(randomNanoId(OWNER_ID_LENGTH));

    if (id !== undefined) return id;
  }
}

export function mintObjectSessionId(): PublicSessionId {
  for (;;) {
    const id = parsePublicId(randomNanoId(OBJECT_ID_LENGTH));

    if (id !== undefined) return id;
  }
}

export function sessionObjectName(id: PublicSessionId): string {
  return `${SESSION_PREFIX}${id}`;
}

export function publicIdOf(objectName: string): PublicSessionId | undefined {
  if (!objectName.startsWith(SESSION_PREFIX)) return undefined;

  return canonicalPublicId(objectName.slice(SESSION_PREFIX.length));
}

export function isLocalConversationId(text: string): boolean {
  return CANONICAL_DECIMAL.test(text);
}

export function canonicalSessionId(text: string): string {
  return parsePublicId(text) ?? text;
}
