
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

export const BORROWED_MCP_TTL_MS = 120_000;

export interface McpStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(keys: string | string[]): Promise<boolean | number>;

  readonly writable?: boolean;

  refreshGrant?(name: string, binding: McpServerBinding): Promise<McpGrant | undefined>;

  scope?(): Promise<InheritedMcpScope>;

  invalidate?(): void;

  secrets?(): Promise<string[]>;
}

export type BorrowedMcpState = {
  scope: InheritedMcpScope;
  servers: Record<string, McpServerEntry>;
  auth: Record<string, McpServerAuth>;
};

export const NOTHING_BORROWED: BorrowedMcpState = { scope: false, servers: {}, auth: {} };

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

const MIN_SECRET_LENGTH = 8;

export class BorrowedMcpStore implements McpStore {
  readonly writable = false;
  private cached: { at: number; state: BorrowedMcpState } | undefined;
  private loading: Promise<BorrowedMcpState> | undefined;
                                                                                             
  private generation = 0;
                                                                                                   
  private readonly catalog = new Map<string, ToolList>();
                                                                                                  
  private readonly seen = new Set<string>();

  constructor(
    private readonly load: () => Promise<BorrowedMcpState>,
    private readonly refreshInOwner: (
      name: string,
      binding: McpServerBinding,
    ) => Promise<McpGrant | undefined>,
                                                                                 
    private readonly now: () => number = () => Date.now(),
  ) {}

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

  async put<T>(key: string, value: T): Promise<void> {
    const named = mcpKeyName(key);

    if (named?.kind === "tools") {
      // SAFETY: `mcp.ts` writes this key with exactly `ToolList`.
      this.catalog.set(named.name, value as ToolList);

      return;
    }

    throw new Error(MCP_SETTINGS_READ_ONLY);
  }

  async delete(_keys: string | string[]): Promise<never> {
    throw new Error(MCP_SETTINGS_READ_ONLY);
  }

  async read(): Promise<BorrowedMcpState> {
    const cached = this.cached;

    if (cached !== undefined && this.now() - cached.at < BORROWED_MCP_TTL_MS) return cached.state;

    if (this.loading !== undefined) return this.loading;

    return this.reload();
  }

  invalidate(): void {
    this.generation += 1;
    this.cached = undefined;
  }

  async refreshGrant(name: string, binding: McpServerBinding): Promise<McpGrant | undefined> {
    const borrowed = this.cached?.state.auth[name];

    if (borrowed === undefined || !sameServer(borrowed, binding)) {
      this.invalidate();

      return undefined;
    }

    const grant = await this.refreshInOwner(name, binding);

    if (grant === undefined) {
      this.invalidate();

      return undefined;
    }

    const cached = this.cached?.state.auth[name];

    if (cached === undefined || !sameServer(cached, binding)) {
      this.invalidate();

      return undefined;
    }

    const state = this.cached?.state;

    if (state !== undefined) state.auth[name] = { ...cached, shared: grant };

    this.remember(grant);

    return grant;
  }

  async scope(): Promise<InheritedMcpScope> {
    return (await this.read()).scope;
  }

  async secrets(): Promise<string[]> {
    return [...this.seen];
  }

  private reload(): Promise<BorrowedMcpState> {
    const generation = this.generation;

    const loading = this.load()
      .then((state) => {
        this.rememberState(state);

        if (generation === this.generation) this.cached = { at: this.now(), state };

        return state;
      })
      .finally(() => {
                                                                                                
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

    this.seen.add(grant.tokens.accessToken);

    if (grant.tokens.refreshToken !== undefined) this.seen.add(grant.tokens.refreshToken);
  }

  private rememberValue(value: string | undefined) {
    if (value !== undefined && value.length >= MIN_SECRET_LENGTH) this.seen.add(value);
  }
}
