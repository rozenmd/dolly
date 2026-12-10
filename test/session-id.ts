import { parsePublicId, sessionObjectName, type PublicSessionId } from "../src/session-id";

/**
 * The canonical public id for an id a test got back at runtime — a spawn's answer, a link, a stored
 * row — proving it really is one instead of casting it (session-id.ts is the boundary). A test that
 * mints an id itself uses `mintPublicId()` (a session in `owner`) or `mintObjectSessionId()` (a
 * session in its own object) directly.
 */
export function asPublicId(text: string): PublicSessionId {
  const id = parsePublicId(text);

  if (id === undefined) throw new Error(`not a public session id: ${JSON.stringify(text)}`);

  return id;
}

/** The object name a public id minted at runtime answers to, for a test that only has the string. */
export const sessionObjectNameOf = (text: string) => sessionObjectName(asPublicId(text));
