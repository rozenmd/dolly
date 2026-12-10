/**
 * `owner`'s redaction list, held in memory between the writes that change it.
 *
 * Every path that redacts with `Agent.titleSecrets` in role `owner` — the receipt-side redaction
 * of a session object's facts, report and failed-run notice, a forwarded papercut, `ownerSecrets`
 * for a session object's borrow, and the title paths — needs the same list: the model credentials
 * and the MCP header values and tokens. `owner` is the only object that writes any of those, and
 * it is single-threaded, so its writers invalidate this exactly: there is no lifetime here, and
 * nothing is stored. An eviction drops it with the rest of the object's memory and the next read
 * loads it again.
 *
 * A load is shared by every caller that arrives while it runs and no write has begun since. A
 * failed load is not kept — it rejects its callers, and the next call reads again — while an
 * empty list is a complete answer and is kept like any other, so a failure is never served as
 * "no secrets".
 *
 * `invalidate` bumps a version, and a load is only kept if no write began or ended while it ran:
 * a writer invalidates on both sides of its storage write, so a load that read the old value
 * after a write began cannot leave a stale list behind.
 */
export class RedactionSecrets {
  private value: readonly string[] | undefined;
  private loading: Promise<readonly string[]> | undefined;
  private version = 0;

  constructor(private readonly read: () => Promise<readonly string[]>) {}

  /**
   * Drop the list; the next caller loads it again. Called by every writer of a secret.
   *
   * A load already running may predate this write, so it is also unshared: a caller that arrives
   * now starts a fresh load instead of being handed the older one (which still answers the
   * callers already waiting on it, and is never kept because its version no longer matches).
   */
  invalidate() {
    this.version++;
    this.value = undefined;
    this.loading = undefined;
  }

  /** The current list, from memory, or one load shared by every concurrent caller. */
  async current(): Promise<readonly string[]> {
    const cached = this.value;

    if (cached !== undefined) return cached;

    const running = this.loading;

    if (running !== undefined) return running;

    const version = this.version;

    const loading = this.read().then((value) => {
      // A write began while this load was in flight: its answer may predate the secret that
      // write stored, so it is returned but never kept; the next caller loads again.
      if (this.version === version) this.value = value;

      return value;
    });

    this.loading = loading;

    try {
      return await loading;
    } finally {
      if (this.loading === loading) this.loading = undefined;
    }
  }
}
