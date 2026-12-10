/**
 * A session id from a URL or from storage, in the canonical form the API and the sidebar use.
 *
 * `src/session-id.ts` is the one definition: a public session id is a 12-character lower-case id,
 * or the legacy lower-case UUID that older links carry, and a conversation id is decimal. Both
 * public forms are lower case, so a link typed in another case names the same session; a decimal
 * id is unchanged. This is that normalisation at the browser boundary, not a second rule.
 */
export function canonicalSessionId(id: string) {
  return id.toLowerCase();
}
