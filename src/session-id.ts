/**
 * The one definition of a public session id, and of the two names derived from it: the object a
 * session lives in and the numeric id a conversation has inside one object.
 *
 * A session's public id is how it is named outside the Durable Object that hosts it: a link in the
 * web app, `home:<public id>` in `owner`, the pushed row (`remote-facts:<public id>`) and the suffix
 * of a session object's name. `owner` mints one with `crypto.randomUUID()` before the object exists,
 * and an object's name can never be changed once a session exists under it, so the format has to be
 * settled here rather than guessed from the shape of a string at each call site:
 *
 * - a public id is a canonical lower-case UUID (8-4-4-4-12), and nothing else is one;
 * - a session object's name is `session-<public id>`, and only that name is a session object;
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

/** The canonical form: lower-case UUID, 8-4-4-4-12. */
const CANONICAL_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A canonical decimal integer: digits only, and no leading zero (`0` itself is canonical). */
const CANONICAL_DECIMAL = /^(?:0|[1-9][0-9]*)$/;

const SESSION_PREFIX = "session-";

function canonicalPublicId(text: string): PublicSessionId | undefined {
  // SAFETY: the pattern admits only `[0-9a-f]` and dashes, so a match is canonical by definition.
  return CANONICAL_UUID.test(text) ? (text as PublicSessionId) : undefined;
}

/**
 * The canonical form of `text` when it is a public session id, otherwise undefined: the same UUID
 * in any case names one session, while a decimal id, an empty string, `session-` and anything else
 * name none. This is the boundary: a public id never comes from anywhere else.
 */
export function parsePublicId(text: string): PublicSessionId | undefined {
  return canonicalPublicId(text.toLowerCase());
}

/**
 * Mint the public id of a new session. `owner` is the only caller: it records the id (and the home
 * that names the object) before the object is asked to host the session, so the id is the one name
 * both sides agree on for good. `crypto.randomUUID()` answers a canonical lower-case UUID by
 * specification; the check proves it rather than assuming it.
 */
export function mintPublicId(): PublicSessionId {
  const id = parsePublicId(crypto.randomUUID());

  if (id === undefined) throw new Error("crypto.randomUUID() answered a non-canonical UUID");

  return id;
}

/** The object name a session answers to: `session-<public id>`. */
export function sessionObjectName(id: PublicSessionId): string {
  return `${SESSION_PREFIX}${id}`;
}

/**
 * The public id a session object's name carries, or undefined for any other name. The exact
 * inverse of `sessionObjectName`: `owner`, an unnamed object, `session-`, `session-12`,
 * `session-<upper-case uuid>` and every name this programme does not mint name no session object,
 * so the object keeps the control plane's behaviour (the role in `agent.ts` is derived from here).
 */
export function publicIdOf(objectName: string): PublicSessionId | undefined {
  if (!objectName.startsWith(SESSION_PREFIX)) return undefined;

  return canonicalPublicId(objectName.slice(SESSION_PREFIX.length));
}

/**
 * Whether `text` is a conversation id inside the object doing the asking. Conversation ids are the
 * library's decimal integers, written by `String(id)`, so `007` names nothing (it is not 7's
 * canonical form) and no UUID — a public id or a session's alias — is ever one.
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
