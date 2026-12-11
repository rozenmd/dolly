/**
 * The idempotency key of one `POST /sessions` (the web app's composer).
 *
 * A submit that has to be sent again — the browser lost the response, the user pressed Create
 * twice — must name the same session, and a changed request (another model, workspace or effort)
 * must never reuse the key of the one before it: the server answers a repeat with the session it
 * already made, so a key that outlived its request would hand back the wrong session.
 *
 * So the key is kept per composed request, and dropped when that request has been answered.
 */
export class SessionStartKey {
  private current?: { of: string; key: string };

  private readonly mint: () => string;

  constructor(mint: () => string = () => crypto.randomUUID()) {
    this.mint = mint;
  }

  /** The key for this composed request: the same one for as long as the request is unchanged. */
  for(composed: string): string {
    if (this.current?.of !== composed) this.current = { of: composed, key: this.mint() };

    return this.current.key;
  }

  /** The request it named has been answered: the next start is a new request, with a new key. */
  succeeded() {
    this.current = undefined;
  }
}
