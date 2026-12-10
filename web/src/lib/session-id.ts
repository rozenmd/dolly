/**
 * The case fold both public id forms need at the browser boundary.
 *
 * `src/session-id.ts` is the one definition of a public session id: a lower-case NanoID — 12
 * characters for a session hosted in `owner`, 16 for one in its own object — or the legacy
 * lower-case UUID older links carry. All forms are lower case, so a link or a stored choice typed
 * in another case names the same session; a decimal conversation id has no case and is unchanged.
 * This is that one step, not a second rule.
 */
export function canonicalSessionId(id: string) {
  return id.toLowerCase();
}
