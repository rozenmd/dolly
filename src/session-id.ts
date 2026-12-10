/**
 * The one definition of a public session id, and of the two names derived from it: the object a
 * session lives in and the numeric id a conversation has inside one object.
 *
 * A session's public id is how it is named outside the Durable Object that hosts it: a link in the
 * web app, `home:<public id>` in `owner`, the pushed row (`remote-facts:<public id>`) and the suffix
 * of a session object's name. `owner` mints one before the object exists, and an object's name can
 * never be changed once a session exists under it, so the format has to be settled here rather than
 * guessed from the shape of a string at each call site:
 *
 * - a newly minted public id is a 12-character NanoID over `0-9a-z` (lower case, URL-safe), and is
 *   never all digits (an all-digit string is a local conversation id everywhere);
 * - a session created before that rule has a UUID public id: legacy links and stored aliases are
 *   still accepted, normalised to lower case, and nothing stored is rewritten (`isLegacyUuid`
 *   tells the two forms apart);
 * - a session object's name is `session-<public id>` of either form, though new objects are always
 *   `session-<NanoID>`: a `session-<uuid>` object has never been created and is not part of the
 *   programme;
 * - a conversation id is a canonical decimal integer (no leading zeros), local to the object that
 *   hands it out: it is never a public id, and the same number names different conversations in
 *   different objects.
 *
 * Storage keys are written from these forms and compared byte-exactly, so a public id arriving in a
 * URL in another case is normalised (`canonicalSessionId`) before it is used as a key. Nothing here
 * reads storage or makes a request.
 */

declare const publicSessionId: unique symbol;

/** A public session id in its canonical form. Only `parsePublicId` and `mintPublicId` make one. */
export type PublicSessionId = string & { readonly [publicSessionId]: true };

/** A new public id: 12 characters over `0-9a-z`. */
const NANOID_LENGTH = 12;

const NANOID = /^[0-9a-z]{12}$/;

const ALL_DIGITS = /^[0-9]+$/;

/** A legacy public id: the canonical lower-case UUID that URLs and stored aliases may still carry. */
const LEGACY_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A canonical decimal integer: digits only, and no leading zero (`0` itself is canonical). */
const CANONICAL_DECIMAL = /^(?:0|[1-9][0-9]*)$/;

const SESSION_PREFIX = "session-";

/** The alphabet a minted id is drawn from: 36 symbols, every one URL-safe and lower case. */
const ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyz";

/**
 * The largest multiple of 36 a byte holds (36 × 7 = 252). Bytes at or above it are rejected, so
 * every symbol is equally likely: `byte % 36` over `0..251` is a uniform draw, never a modulo bias.
 */
const UNBIASED_LIMIT = 252;

function canonicalPublicId(text: string): PublicSessionId | undefined {
  if (NANOID.test(text) && !ALL_DIGITS.test(text)) {
    // SAFETY: the pattern admits only 12 lower-case `[0-9a-z]` characters, so a match is canonical.
    return text as PublicSessionId;
  }

  if (LEGACY_UUID.test(text)) {
    // SAFETY: the pattern admits only a fixed, lower-case 8-4-4-4-12 hex UUID, so a match is too.
    return text as PublicSessionId;
  }

  return undefined;
}

/**
 * The canonical form of `text` when it is a public session id, otherwise undefined. Two forms are
 * accepted: a newly minted NanoID (12 characters over `0-9a-z`, not all digits), and a legacy UUID
 * (8-4-4-4-12), which older links and stored aliases carry. Both are answered lower-case, so the
 * same id in another case names one session; a decimal id, empty text, `session-` and anything else
 * name none.
 */
export function parsePublicId(text: string): PublicSessionId | undefined {
  return canonicalPublicId(text.toLowerCase());
}

/** Whether a public id is the legacy UUID form (a session created before NanoIDs). */
export function isLegacyUuid(id: PublicSessionId): boolean {
  return LEGACY_UUID.test(id);
}

/**
 * A NanoID: `NANOID_LENGTH` symbols drawn uniformly from `ALPHABET`. Bytes are drawn in batches and
 * rejected above `UNBIASED_LIMIT`, so no symbol is likelier than another.
 */
function randomNanoId(): string {
  const chars: string[] = [];

  while (chars.length < NANOID_LENGTH) {
    for (const byte of crypto.getRandomValues(new Uint8Array(NANOID_LENGTH))) {
      if (byte >= UNBIASED_LIMIT) continue;

      chars.push(ALPHABET[byte % ALPHABET.length]);

      if (chars.length === NANOID_LENGTH) break;
    }
  }

  return chars.join("");
}

/**
 * Mint the public id of a new session. `owner` is the only caller: it records the id (and the home
 * that names the object) before the object is asked to host the session, so the id is the one name
 * both sides agree on for good.
 *
 * The space is 36^12 ≈ 4.7 × 10^18 ids, so the birthday bound is far above any number of sessions
 * this repository will ever create (a million sessions collide with probability ≈ 1.1 × 10^-7).
 * An all-digit draw is thrown away and drawn again: it would read as a local conversation id.
 */
export function mintPublicId(): PublicSessionId {
  for (;;) {
    const id = parsePublicId(randomNanoId());

    if (id !== undefined) return id;
  }
}

/** The object name a session answers to: `session-<public id>`. */
export function sessionObjectName(id: PublicSessionId): string {
  return `${SESSION_PREFIX}${id}`;
}

/**
 * The public id a session object's name carries, or undefined for any other name. The exact
 * inverse of `sessionObjectName`: `owner`, an unnamed object, `session-`, `session-12`,
 * `session-<upper-case id>` and every name this programme does not mint name no session object, so
 * the object keeps the control plane's behaviour (the role in `agent.ts` is derived from here).
 * Both public forms are accepted, but only a `session-<NanoID>` is ever created from now on.
 */
export function publicIdOf(objectName: string): PublicSessionId | undefined {
  if (!objectName.startsWith(SESSION_PREFIX)) return undefined;

  return canonicalPublicId(objectName.slice(SESSION_PREFIX.length));
}

/**
 * Whether `text` is a conversation id inside the object doing the asking. Conversation ids are the
 * library's decimal integers, written by `String(id)`, so `007` names nothing (it is not 7's
 * canonical form) and no public id — NanoID or legacy UUID — is ever one.
 */
export function isLocalConversationId(text: string): boolean {
  return CANONICAL_DECIMAL.test(text);
}

/**
 * A session reference from a request — a public id, or a conversation id and its alias — in the
 * form stored keys use: a public id lower-cased, anything else unchanged. A key lookup must never
 * be handed an id whose case the caller happened to choose.
 */
export function canonicalSessionId(text: string): string {
  return parsePublicId(text) ?? text;
}
