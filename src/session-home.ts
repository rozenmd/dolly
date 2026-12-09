/**
 * Where a session lives. Nothing derives the name "owner" from storage: `owner` is the control
 * plane, and any other object name is a fresh, empty Durable Object. A session object is named
 * after the public session ID it hosts, so the name alone says which session it is.
 */

const SESSION_PREFIX = "session-";

/** The object name that hosts the session `id`: `session-<public id>`. */
export function sessionObjectName(id: string | number): string {
  return `${SESSION_PREFIX}${id}`;
}

/** The public session ID an object name hosts, for a name that is a session object's. */
export function publicIdOf(name: string | undefined): string | undefined {
  if (name === undefined || !name.startsWith(SESSION_PREFIX)) return undefined;

  const id = name.slice(SESSION_PREFIX.length);

  return id.length ? id : undefined;
}
