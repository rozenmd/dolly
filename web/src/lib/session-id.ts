/**
 * The case fold both public id forms need at the browser boundary.
 *
 * `src/session-id.ts` is the one definition of a public session id (a 12-character lower-case id,
 * or the legacy lower-case UUID older links carry). Both forms are lower case, so a link or a
 * stored choice typed in another case names the same session; a decimal conversation id has no
 * case and is unchanged. This is that one step, not a second rule.
 */
export function canonicalSessionId(id: string) {
  return id.toLowerCase();
}
