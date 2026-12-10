/**
 * The MCP state a session object borrows from `owner`.
 *
 * Servers, their OAuth registrations, their grants and their tool catalogues live in `owner`'s
 * storage (`mcp:servers`, `mcp:auth:<name>`, `mcp:tools:<name>` — src/mcp.ts). A session object is
 * a different Durable Object and cannot read those keys, so `owner` lends it a reduced, read-only
 * copy over one owner-only RPC (`OwnerServices.mcp`, owner-services.ts): every saved server with
 * its static header values, and each server's grant with its access token but **never** its refresh
 * token or its client registration. The copy is held in memory for {@link BORROWED_MCP_TTL_MS} and
 * never written to a session object's storage, so the refresh token never leaves `owner`, and a
 * server removed or a grant revoked in Settings stops working here within one window.
 *
 * A grant close to expiry is refreshed by one more owner RPC (`OwnerServices.mcpRefresh`), which is
 * the only place an OAuth refresh runs: `owner` does it under the per-server lock it already holds,
 * so two objects can never race a refresh-token rotation. The answer carries the fresh access token
 * and nothing else.
 *
 * Tool catalogues are not borrowed: a session object lists a server's tools itself (it makes the
 * calls anyway) and keeps the listing in memory, so a fresh object's first prompt says "tools not
 * loaded yet" — the text `owner` shows before its own first listing — and no catalogue of a few
 * hundred kilobytes rides one RPC.
 */
import {
  borrowableGrant,
  currentMcpRecord,
  MCP_SETTINGS_READ_ONLY,
  MCP_SERVERS_KEY,
  mcpAuthKey,
  mcpKeyName,
  type InheritedMcpScope,
  type McpGrant,
  type McpServerAuth,
  type McpServerBinding,
  type McpServerEntry,
  sameServer,
  type ToolList,
} from "./mcp";

/**
 * How long a session object keeps a borrowed MCP state before asking `owner` again: a server
 * removed, a grant disconnected or a token replaced in Settings stays usable by an already-running
 * session object for at most this long, the same window the GitHub App borrow uses.
 */
export const BORROWED_MCP_TTL_MS = 120_000;

/**
 * The MCP storage `McpConnections` works over: in role `owner` the object's own storage, which
 * satisfies this as it stands, and in role `session` a borrowed, memory-only view
 * ({@link BorrowedMcpStore}). The keys are the ones `mcp.ts` keeps its state under.
 */
export interface McpStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(keys: string | string[]): Promise<boolean | number>;
  /**
   * False where Settings is the only writer: a session object keeps no MCP state to change, so
   * every server, grant and sign-in write is refused before it touches anything. Absent (owner)
   * means the store is the object's own storage.
   */
  readonly writable?: boolean;
  /**
   * Refresh one server's grant close to expiry, in `owner`, and answer with the fresh grant — but
   * only for the very server `binding` names, never for one that took its place. Present only on a
   * borrowed store: `owner` runs its own refresh in-process (`McpConnections`).
   */
  refreshGrant?(name: string, binding: McpServerBinding): Promise<McpGrant | undefined>;
  /**
   * What this object may use of the owner's MCP servers, as `owner` answered it: a session object
   * asks when it builds its prompt and when the tool runs, so the two can never disagree.
   */
  scope?(): Promise<InheritedMcpScope>;
  /**
   * Forget what was borrowed so the next read asks `owner` again: a refused request, or a refresh
   * that produced nothing, means the copy may no longer be the owner's.
   */
  invalidate?(): void;
  /**
   * The secret values this store holds right now, for redaction. `owner` reads its storage; a
   * borrowed store answers from memory only — never a load, never an RPC — so a token or header
   * value a fresh borrow (or a refresh) brought in is masked at once.
   */
  secrets?(): Promise<string[]>;
}

/**
 * `owner`'s answer to one borrow: what this session may use of the owner's servers (`scope`, `false`
 * when it may use none), the servers it may reach, and each one's reduced record. `owner` applies
 * the allowlist, so a server this session may not use is not on this side of the wire at all.
 */
export type BorrowedMcpState = {
  scope: InheritedMcpScope;
  servers: Record<string, McpServerEntry>;
  auth: Record<string, McpServerAuth>;
};

/** An answer with nothing in it: a session that may use no server, or one not adopted yet. */
export const NOTHING_BORROWED: BorrowedMcpState = { scope: false, servers: {}, auth: {} };

/**
 * What `owner` lends a session object: every saved server with its static header values, and each
 * server's record with its grant reduced to the access token (`borrowableGrant`), in one batched
 * storage read however many servers there are. A record left by a removed or replaced server is
 * left out, as `owner`'s own reads ignore it.
 */
export async function readBorrowedMcp(
  storage: DurableObjectStorage,
  scope: InheritedMcpScope,
): Promise<BorrowedMcpState> {
  if (scope === false) return NOTHING_BORROWED;

  const stored = (await storage.get<Record<string, McpServerEntry>>(MCP_SERVERS_KEY)) ?? {};

  const servers = scope.allow
    ? Object.fromEntries(
        Object.entries(stored).filter(([name]) => scope.allow?.includes(name) ?? false),
      )
    : stored;

  const names = Object.keys(servers);

  const records = names.length
    ? await storage.get<McpServerAuth>(names.map(mcpAuthKey))
    : new Map<string, McpServerAuth>();

  const auth: Record<string, McpServerAuth> = {};

  for (const [name, entry] of Object.entries(servers)) {
    const record = currentMcpRecord(records.get(mcpAuthKey(name)), entry);

    if (record === undefined) continue;
    auth[name] = {
      serverId: record.serverId,
      epoch: record.epoch,
      serverUrl: record.serverUrl,
      ...(record.shared && { shared: borrowableGrant(record.shared) }),
    };
  }

  return { scope, servers, auth };
}

/** Header values shorter than this are not treated as secrets, as `owner`'s own list does not. */
const MIN_SECRET_LENGTH = 8;

/**
 * A short-lived, in-memory copy of `owner`'s MCP state, and the store `McpConnections` reads it
 * through in a session object. Nothing here is written anywhere: `get` serves `mcp:servers`,
 * `mcp:auth:<name>` and `mcp:tools:<name>` from memory, `put` keeps a tool listing in memory, and
 * every other write is refused ({@link MCP_SETTINGS_READ_ONLY}).
 */
export class BorrowedMcpStore implements McpStore {
  readonly writable = false;
  private cached: { at: number; state: BorrowedMcpState } | undefined;
  private loading: Promise<BorrowedMcpState> | undefined;
  /** Bumped by `invalidate`, so a load that started before it cannot cache an older copy. */
  private generation = 0;
  /** Tool listings this object listed itself: memory only, expired by `TOOLS_TTL_MS` in mcp.ts. */
  private readonly catalog = new Map<string, ToolList>();
  /** Header values and tokens this object has held, for redaction: memory only, never cleared. */
  private readonly seen = new Set<string>();

  constructor(
    private readonly load: () => Promise<BorrowedMcpState>,
    private readonly refreshInOwner: (
      name: string,
      binding: McpServerBinding,
    ) => Promise<McpGrant | undefined>,
    // Read at every call, so a test can move the clock across the borrow window.
    private readonly now: () => number = () => Date.now(),
  ) {}

  /** One server's record, or its stored tool listing, as `owner` last answered. */
  async get<T = unknown>(key: string): Promise<T | undefined> {
    if (key === MCP_SERVERS_KEY) {
      // SAFETY: `mcp:servers` holds exactly `McpServerEntry` records; `mcp.ts` reads it by that type.
      return (await this.read()).servers as T;
    }

    const named = mcpKeyName(key);

    if (named?.kind === "auth") {
      const auth = (await this.read()).auth[named.name];

      // SAFETY: `mcp:auth:<name>` holds exactly this record; `mcp.ts` reads it back by that type.
      return auth as T | undefined;
    }

    if (named?.kind === "tools") {
      const listed = this.catalog.get(named.name);

      // SAFETY: `mcp:tools:<name>` holds exactly this listing; `mcp.ts` reads it back by that type.
      return listed as T | undefined;
    }

    return undefined;
  }

  /** A tool listing stays here: a session object writes no `mcp:` key. Anything else is refused. */
  async put<T>(key: string, value: T): Promise<void> {
    const named = mcpKeyName(key);

    if (named?.kind === "tools") {
      // SAFETY: `mcp.ts` writes this key with exactly `ToolList`.
      this.catalog.set(named.name, value as ToolList);

      return;
    }

    throw new Error(MCP_SETTINGS_READ_ONLY);
  }

  /** Nothing borrowed is deleted: Settings is the only writer, and it writes in `owner`. */
  async delete(_keys: string | string[]): Promise<never> {
    throw new Error(MCP_SETTINGS_READ_ONLY);
  }

  /**
   * The state, refetched from `owner` when the cached copy is older than the window. Concurrent
   * reads in one object share the request in flight; a failed one is not cached, so the next read
   * asks `owner` again rather than serving a stale or empty copy.
   */
  async read(): Promise<BorrowedMcpState> {
    const cached = this.cached;

    if (cached !== undefined && this.now() - cached.at < BORROWED_MCP_TTL_MS) return cached.state;

    if (this.loading !== undefined) return this.loading;

    return this.reload();
  }

  /** Drop the copy, so the next read asks `owner` again: nothing stale is served or re-sent. */
  invalidate(): void {
    this.generation += 1;
    this.cached = undefined;
  }

  /** One owner RPC: `owner` refreshes under its own lock and answers with the fresh access token. */
  async refreshGrant(name: string, binding: McpServerBinding): Promise<McpGrant | undefined> {
    const borrowed = this.cached?.state.auth[name];

    // The copy no longer holds the server the caller borrowed: ask `owner` again rather than
    // attach a grant to a record that is not the one in hand.
    if (borrowed === undefined || !sameServer(borrowed, binding)) {
      this.invalidate();

      return undefined;
    }

    const grant = await this.refreshInOwner(name, binding);

    // A failed or empty refresh means `owner` could not produce a token (removed, disconnected, or
    // the token endpoint refused): drop the copy, so the next call re-borrows instead of re-sending
    // what is here for the rest of the window.
    if (grant === undefined) {
      this.invalidate();

      return undefined;
    }

    const cached = this.cached?.state.auth[name];

    // `owner` answered for another server (it was replaced while this copy was alive): drop the
    // copy, so that grant is never sent to the server this object borrowed.
    if (cached === undefined || !sameServer(cached, binding)) {
      this.invalidate();

      return undefined;
    }

    const state = this.cached?.state;

    if (state !== undefined) state.auth[name] = { ...cached, shared: grant };

    this.remember(grant);

    return grant;
  }

  /** What `owner` allows this session, from the copy it holds (a load if it has none yet). */
  async scope(): Promise<InheritedMcpScope> {
    return (await this.read()).scope;
  }

  /** The values this object must keep out of anything it writes or serves, from memory only. */
  async secrets(): Promise<string[]> {
    return [...this.seen];
  }

  private reload(): Promise<BorrowedMcpState> {
    const generation = this.generation;

    const loading = this.load()
      .then((state) => {
        this.rememberState(state);

        // A copy dropped while this load was in flight (a refused token, a failed refresh) is
        // not cached again: the next read asks `owner` rather than trusting what came back.
        if (generation === this.generation) this.cached = { at: this.now(), state };

        return state;
      })
      .finally(() => {
        // A newer reload may have replaced this request; only the current one clears the field.
        if (this.loading === loading) this.loading = undefined;
      });

    this.loading = loading;

    return loading;
  }

  private rememberState(state: BorrowedMcpState) {
    for (const entry of Object.values(state.servers)) this.rememberValues(entry.headers);

    for (const auth of Object.values(state.auth)) if (auth.shared) this.remember(auth.shared);
  }

  private rememberValues(values: Record<string, string> | undefined) {
    for (const value of Object.values(values ?? {})) this.rememberValue(value);
  }

  private remember(grant: McpGrant) {
    // A token is a secret whatever its length; the length floor only keeps one-character header
    // values from masking ordinary text.
    this.seen.add(grant.tokens.accessToken);

    if (grant.tokens.refreshToken !== undefined) this.seen.add(grant.tokens.refreshToken);
  }

  private rememberValue(value: string | undefined) {
    if (value !== undefined && value.length >= MIN_SECRET_LENGTH) this.seen.add(value);
  }
}
