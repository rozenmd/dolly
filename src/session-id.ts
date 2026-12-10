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
 * - a public id is a NanoID over `0-9a-z` (lower case, URL-safe) and is never all digits (an
 *   all-digit string is a local conversation id everywhere). Its length says where the session it
 *   names lives: a 12-character id is minted for a session hosted in `owner` (`mintPublicId`), a
 *   16-character id for one hosted in its own object (`mintObjectSessionId`). Length is the only
 *   mark — `isObjectSessionId` answers it from the shape alone — and the Worker's routing
 *   (`destination` in session-home.ts) answers a 16-character id with its own object without asking
 *   `owner` anything; authorisation never reads it;
 * - a session created before the NanoID rule has a UUID public id: legacy links and stored aliases
 *   are still accepted, normalised to lower case, and nothing stored is rewritten (`isLegacyUuid`
 *   tells the two forms apart). Every id of that cohort, and every 12-character one, names a
 *   session in `owner`: the 16-character form did not exist while the setting that hosts a session
 *   in its own object was introduced, and it has never been on in production;
 * - a session object's name is `session-<public id>` of either NanoID length, or a legacy
 *   `session-<uuid>`: no new object is named after a UUID, so that form only ever reads;
 * - a conversation id is a canonical decimal integer (no leading zeros), local to the object that
 *   hands it out: it is never a public id, and the same number names different conversations in
 *   different objects.
 *
 * Storage keys are written from these forms and compared byte-exactly, so a public id arriving in a
 * URL in another case is normalised (`canonicalSessionId`) before it is used as a key. Nothing here
 * reads storage or makes a request.
 */

declare const publicSessionId: unique symbol;

/** A public session id in its canonical form. Only `parsePublicId` and the mints make one. */
export type PublicSessionId = string & { readonly [publicSessionId]: true };

/** A public id minted for a session hosted in `owner`: 12 characters over `0-9a-z`. */
const OWNER_ID_LENGTH = 12;

/** A public id minted for a session hosted in its own object: 16 characters over `0-9a-z`. */
const OBJECT_ID_LENGTH = 16;

const OWNER_ID = /^[0-9a-z]{12}$/;

const OBJECT_ID = /^[0-9a-z]{16}$/;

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

/**
 * The canonical form of `text` when it is a public session id, otherwise undefined. Three shapes are
 * accepted: a NanoID minted for a session in `owner` (12 characters over `0-9a-z`, not all digits),
 * a NanoID minted for a session in its own object (the same alphabet, 16 characters, not all
 * digits), and a legacy UUID (8-4-4-4-12), which older links and stored aliases carry. All are
 * answered lower-case, so the same id in another case names one session; a decimal id, empty text,
 * `session-`, a NanoID-shaped string of any other length and anything else name none.
 */
export function parsePublicId(text: string): PublicSessionId | undefined {
  return canonicalPublicId(text.toLowerCase());
}

/** Whether a public id is the legacy UUID form (a session created before NanoIDs). */
export function isLegacyUuid(id: PublicSessionId): boolean {
  return LEGACY_UUID.test(id);
}

/**
 * Whether `text`, in its canonical lower-case form, has the shape of an id minted for a session
 * hosted in its own Durable Object: exactly 16 characters over `0-9a-z`, never all digits (an
 * all-digit string is a local conversation id, so no mint ever hands one out).
 *
 * This is the shape alone: it is not a parse, so it says nothing about whether the id exists, where
 * it lives or who may read it, and it does not read storage. Length is the one mark that tells the
 * two hosts apart, and it is a door that only opens one way: once a session exists under a
 * 16-character id — its object `session-<id>`, its `home:` record, its pushed row — that id is that
 * session's name for good, so no later change can mint the same shape for anything else or reuse it
 * for the 12-character form. A build from before the 16-character form cannot parse such an id.
 *
 * `destination` (session-home.ts) is the one caller that routes on this: for this shape it answers
 * `session-<id>` without asking `owner`'s `hasHomes` gate or its `homeOf` record, because `owner`
 * mints this length only in `createSessionObjectNow`, which records `home:<id>` as `session-<id>` in
 * the same write that creates the object, so the shape and the record cannot disagree. Authorisation
 * never reads it: Cloudflare Access and the signed-in owner are checked before any route asks where
 * a session lives. `homeOf` and the `home:` key stay the record for every other shape.
 */
export function isObjectSessionId(text: string): boolean {
  return OBJECT_ID.test(text) && !ALL_DIGITS.test(text);
}

/**
 * A NanoID: `length` symbols drawn uniformly from `ALPHABET`. Bytes are drawn in batches and
 * rejected above `UNBIASED_LIMIT`, so no symbol is likelier than another.
 */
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

/**
 * Mint the public id of a new session hosted in `owner`: 12 characters. `owner` is the only caller
 * (a web session, a locally spawned worker, the dev seed): it records the id (and the home that
 * names the object) before the object is asked to host the session, so the id is the one name both
 * sides agree on for good.
 *
 * The space is 36^12 ≈ 4.7 × 10^18 ids, so the birthday bound is far above any number of sessions
 * this repository will ever create (a million sessions collide with probability ≈ 1.1 × 10^-7).
 * An all-digit draw is thrown away and drawn again: it would read as a local conversation id.
 */
export function mintPublicId(): PublicSessionId {
  for (;;) {
    const id = parsePublicId(randomNanoId(OWNER_ID_LENGTH));

    if (id !== undefined) return id;
  }
}

/**
 * Mint the public id of a new session that will live in its own object: 16 characters, the same
 * alphabet and the same never-all-digits rule as `mintPublicId`, so that the id's length alone says
 * where it lives (`isObjectSessionId`). `owner` mints it before the object exists: the object's name
 * `session-<id>`, its `home:` record and the spawn record that makes a retry converge all carry it.
 *
 * The space is 36^16 ≈ 7.9 × 10^24 ids, ~1.7 million times `mintPublicId`'s, so the birthday bound
 * is further away still; an all-digit draw is thrown away and drawn again, as there.
 */
export function mintObjectSessionId(): PublicSessionId {
  for (;;) {
    const id = parsePublicId(randomNanoId(OBJECT_ID_LENGTH));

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
 * Every public form is accepted, but only a `session-<NanoID>` is ever created from now on.
 */
export function publicIdOf(objectName: string): PublicSessionId | undefined {
  if (!objectName.startsWith(SESSION_PREFIX)) return undefined;

  return canonicalPublicId(objectName.slice(SESSION_PREFIX.length));
}

/**
 * Whether `text` is a conversation id inside the object doing the asking. Conversation ids are the
 * library's decimal integers, written by `String(id)`, so `007` names nothing (it is not 7's
 * canonical form) and no public id — NanoID of either length, or legacy UUID — is ever one.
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
