
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  type CatalogTool,
  catalogPrompt,
  CODE_LIMITS,
  decodeJsonObject,
  MCP_CODE_DESCRIPTION,
  resultOutput,
  runCode,
} from "./mcp-codemode";
import {
  type ListedTool,
  McpHttpError,
  type McpSession,
  openMcpSession,
  type PriorDiscovery,
  withUserAgent,
} from "./mcp-client";
import type { McpStore } from "./mcp-borrowed";
import { discoverMcpOauth, OauthDiscoveryError } from "./mcp-oauth-discovery";

export const MCP_SERVERS_KEY = "mcp:servers";
export const mcpAuthKey = (name: string) => `mcp:auth:${name}`;
export const mcpToolsKey = (name: string) => `mcp:tools:${name}`;
const pendingKey = (state: string) => `mcp:pending:${state}`;

export function mcpKeyName(key: string): { kind: "auth" | "tools"; name: string } | undefined {
  for (const kind of ["auth", "tools"] as const) {
    const prefix = `mcp:${kind}:`;

    if (key.startsWith(prefix)) return { kind, name: key.slice(prefix.length) };
  }

  return undefined;
}

export const MCP_NAME = /^[a-z0-9][a-z0-9_-]{0,40}$/i;

export const MCP_TOOL_NAME = "mcp";

export interface McpServerEntry {
  type: "http";
                                                                                              
  id: string;

  epoch?: number;
  url: string;
                                                                      
  headers?: Record<string, string>;
}

export interface McpConnection {
  name: string;
  transport: "http";
                                                                               
  target: string;
                                                     
  headerKeys: string[];
  status: "connected" | "needs-auth" | "unreachable";
  detail?: string;
}

export interface McpOauthStatus {
  shared?: { connectedBy?: string; updatedAt: string };
                                                                           
  users: string[];
  manualToken: boolean;
}

export interface McpGrant {
  tokens: { accessToken: string; refreshToken?: string; expiresAt?: number };
  updatedAt: string;
  connectedBy?: string;

  refreshable?: true;
}

export interface McpServerAuth {
                                                                     
  serverId: string;
                                                                                          
  epoch: number;
  serverUrl: string;
  shared?: McpGrant;
}

interface ServerAuth extends McpServerAuth {
  redirectUri: string;
  resource?: string;
  scopes?: string[];
  endpoints: { authorize: string; token: string; register?: string };
  clientId: string;
}

export interface ToolList {
  serverId: string;
  url: string;
  epoch: number;
  fetchedAt: number;
                                                                                             
  complete: boolean;
  tools: CatalogTool[];
}

interface PendingFlow {
  name: string;
  serverId: string;
  epoch: number;
  verifier: string;
  redirectUri: string;
  connectedBy?: string;
  createdAt: number;
}

const PENDING_TTL_MS = 10 * 60_000;
const STATUS_TTL_MS = 60_000;
const CAPABLE_TTL_MS = 60 * 60_000;
const CAPABLE_ERROR_TTL_MS = 60_000;
const REFRESH_AHEAD_MS = 5 * 60_000;

const MAX_TOOL_PAGES = 20;

const MAX_CATALOG_CHARS = 512 * 1024;

const MAX_TOOLS = 500;

const BASE_TOOL_DESCRIPTION = 2_000;

const MAX_TOOL_DESCRIPTION = 6_000;

const descriptionCut = (kept: number) => `\n[description cut at ${kept} characters]`;

const MAX_SCHEMA_CHARS = 16 * 1024;

const TOOLS_TTL_MS = 60 * 60_000;

const DISCOVERY_TIMEOUT_MS = 15_000;

export const AddMcpServer = Schema.Struct({
  name: Schema.String,
  transport: Schema.optional(Schema.Literal("http")),
  url: Schema.String,
  headers: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

export const McpTokenInput = Schema.Struct({
  token: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(4096)),
});

export const McpToolInput = Schema.Struct({
  code: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(20_000)),
});

export const MCP_REFUSAL =
  "MCP servers use the owner's credentials, so they are only available in writable sessions the owner starts from the web app. Slack and GitHub sessions can be steered by other people, automatic reviews are read-only, and automation runs may use only the servers their automation lists.";

export type InheritedMcpScope = false | { allow?: readonly string[] };

export type McpServerBinding = Pick<McpServerAuth, "serverId" | "epoch" | "serverUrl">;

export const McpServerBindingSchema = Schema.Struct({
  serverId: Schema.String,
  epoch: Schema.Number,
  serverUrl: Schema.String,
});

export const MCP_SETTINGS_READ_ONLY =
  "MCP servers are read-only in a session object: add, remove and connect them in Settings > Connections (or in a session the owner starts), where the owner signs in";

export const MCP_UNAVAILABLE_PROMPT =
  "MCP servers are not available in this session: they use the owner's credentials and work only in writable sessions started from the web app, and in automation runs only for the servers their automation lists. Don't call the mcp tool here.";

export const mcpToolDescription = MCP_CODE_DESCRIPTION;

const KNOWN_NAMES = new Map([
  ["github", "GitHub"],
  ["posthog", "PostHog"],
  ["workos", "WorkOS"],
  ["incident", "incident.io"],
]);

export function mcpDisplayName(name: string) {
  return (
    KNOWN_NAMES.get(name.toLowerCase()) ??
    name
      .split(/[-_]/)
      .filter(Boolean)
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join(" ")
  );
}

function sanitizedTarget(url: string) {
  try {
    const parsed = new URL(url);

    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "";
  }
}

function b64url(bytes: Uint8Array) {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function randomToken(length: number) {
  return b64url(crypto.getRandomValues(new Uint8Array(length)));
}

async function sha256(text: string) {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

type Validation = { ok: true } | { ok: false; error: string };

function initializeValidator(url: string, provider: string, rejected: string) {
  return async (token: string): Promise<Validation> => {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
      body: JSON.stringify(initializeMessage(1)),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });

    void res.body?.cancel().catch(() => {});

    if (res.status === 401 || res.status === 403) return { ok: false, error: rejected };

    if (!res.ok)
      return { ok: false, error: `Could not check the key with ${provider} (HTTP ${res.status})` };

    return { ok: true };
  };
}

const TOKEN_PROVIDERS = new Map<
  string,
  { origin: string; validate: (token: string) => Promise<Validation> }
>([
  [
    "vercel",
    {
      origin: "https://mcp.vercel.com",
      validate: async (token) => {
        const res = await fetch("https://api.vercel.com/v2/user", {
          headers: { Authorization: `Bearer ${token}` },
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        });

        void res.body?.cancel().catch(() => {});

        if (res.status === 401 || res.status === 403)
          return {
            ok: false,
            error:
              "Vercel rejected that token. Create a new one at vercel.com/account/settings/tokens and paste it again.",
          };

        if (!res.ok)
          return { ok: false, error: `Could not check the token with Vercel (HTTP ${res.status})` };

        return { ok: true };
      },
    },
  ],
  [
    "vero",
    {
      origin: "https://api.getvero.com",
      validate: initializeValidator(
        "https://api.getvero.com/mcp",
        "Vero",
        "Vero rejected that key. Create a Campaigns API secret key in Vero and paste it again.",
      ),
    },
  ],
  [
    "oneleet",
    {
      origin: "https://api.oneleet.com",
      validate: initializeValidator(
        "https://api.oneleet.com/mcp",
        "Oneleet",
        "Oneleet rejected that key. Create a service key in Oneleet's workspace settings and paste it again.",
      ),
    },
  ],
]);

function tokenProvider(name: string, url: string) {
  const provider = TOKEN_PROVIDERS.get(name);

  if (!provider) return undefined;

  try {
    return new URL(url).origin === provider.origin ? provider : undefined;
  } catch {
    return undefined;
  }
}

export function supportsManualToken(name: string, url: string) {
  return tokenProvider(name, url) !== undefined;
}

function initializeMessage(id: number) {
  return {
    jsonrpc: "2.0",
    id,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "Dolly", version: "1" },
    },
  };
}

function compactTool(tool: ListedTool): CatalogTool {
  const compact: CatalogTool = { name: tool.name };

  if (tool.description) compact.description = tool.description.slice(0, BASE_TOOL_DESCRIPTION);
  const schema = Option.getOrUndefined(decodeJsonObject(tool.inputSchema));

  if (schema && JSON.stringify(schema).length <= MAX_SCHEMA_CHARS) compact.inputSchema = schema;

  return compact;
}

function longerDescriptions(full: string) {
  const longest =
    full.length > MAX_TOOL_DESCRIPTION
      ? full.slice(0, MAX_TOOL_DESCRIPTION) + descriptionCut(MAX_TOOL_DESCRIPTION)
      : full;

  return [longest, full.slice(0, BASE_TOOL_DESCRIPTION) + descriptionCut(BASE_TOOL_DESCRIPTION)];
}

const epochOf = (entry: McpServerEntry) => entry.epoch ?? 0;

export function currentMcpRecord<T extends McpServerAuth>(
  record: T | undefined,
  entry: McpServerEntry | undefined,
): T | undefined {
  return record &&
    entry !== undefined &&
    record.serverId === entry.id &&
    record.serverUrl === entry.url &&
    record.epoch === epochOf(entry)
    ? record
    : undefined;
}

export function sameServer(
  record: Pick<McpServerAuth, "serverId" | "epoch" | "serverUrl">,
  binding: McpServerBinding,
) {
  return (
    record.serverId === binding.serverId &&
    record.serverUrl === binding.serverUrl &&
    record.epoch === binding.epoch
  );
}

export function borrowableGrant(grant: McpGrant): McpGrant {
  return {
    tokens: {
      accessToken: grant.tokens.accessToken,
      ...(grant.tokens.expiresAt !== undefined && { expiresAt: grant.tokens.expiresAt }),
    },
    updatedAt: grant.updatedAt,
    ...(grant.connectedBy !== undefined && { connectedBy: grant.connectedBy }),
    ...(grant.tokens.refreshToken !== undefined && { refreshable: true as const }),
  };
}

function unchanged(before: McpServerEntry, after: McpServerEntry | undefined) {
  return (
    after !== undefined &&
    after.id === before.id &&
    after.url === before.url &&
    epochOf(after) === epochOf(before)
  );
}

export class McpConnections {
  private statusCache: { data: McpConnection[]; ts: number } | null = null;
  private readonly capable = new Map<string, { capable: boolean; ts: number; soft: boolean }>();
  private readonly refreshing = new Map<string, Promise<void>>();
                                                                                     
  private readonly listing = new Map<string, Promise<ToolList>>();

  private readonly eras = new Map<string, PriorDiscovery>();

  constructor(

    private readonly store: McpStore,
    private readonly discoveryTimeoutMs = DISCOVERY_TIMEOUT_MS,
    private readonly programTimeoutMs = CODE_LIMITS.timeoutMs,

    private readonly changed: () => void = () => {},
  ) {}

  private writable() {
    if (this.store.writable === false) throw new Error(MCP_SETTINGS_READ_ONLY);
  }

  private async write<A>(write: () => Promise<A>): Promise<A> {
    this.changed();

    try {
      return await write();
    } finally {
      this.changed();
    }
  }

  async servers(): Promise<Record<string, McpServerEntry>> {
    return (await this.store.get<Record<string, McpServerEntry>>(MCP_SERVERS_KEY)) ?? {};
  }

  private async writeServers(servers: Record<string, McpServerEntry>) {
    this.writable();
    this.statusCache = null;
    await this.write(() => this.store.put(MCP_SERVERS_KEY, servers));
  }

  private async writeAuth(name: string, auth: ServerAuth) {
    await this.write(() => this.store.put(mcpAuthKey(name), auth));
  }

  private async removeAuth(name: string) {
    await this.write(() => this.store.delete([mcpAuthKey(name), mcpToolsKey(name)]));
  }

  private async current<T extends McpServerAuth = McpServerAuth>(
    name: string,
  ): Promise<{ entry: McpServerEntry | undefined; auth: T | undefined }> {
    const entry = (await this.servers())[name];

    if (!entry) return { entry: undefined, auth: undefined };

    return { entry, auth: currentMcpRecord(await this.store.get<T>(mcpAuthKey(name)), entry) };
  }

  async add(input: typeof AddMcpServer.Type): Promise<{ ok: true } | { error: string }> {
    this.writable();

    const name = (input.name || "").trim();

    if (!MCP_NAME.test(name))
      return { error: "Name must be alphanumeric (dashes/underscores allowed)" };
    const servers = await this.servers();

    if (servers[name]) return { error: `Server "${name}" already exists — remove it first` };
    let parsed: URL;

    try {
      parsed = new URL(input.url.trim());
    } catch {
      return { error: "Invalid URL" };
    }

    if (parsed.protocol !== "https:") return { error: "URL must use https://" };

    if (parsed.username || parsed.password)
      return { error: "Put credentials in a header, not the URL" };
    const entry: McpServerEntry = { type: "http", id: randomToken(12), url: parsed.href };
    const headers = new Map<string, string>();

    for (const [key, value] of Object.entries(input.headers ?? {})) {
      const header = key.trim();

      if (!header) continue;

      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(header))
        return { error: `Invalid header name "${header}"` };

      if (/[\r\n]/.test(value)) return { error: `Header "${header}" has a line break` };
      headers.set(header, value.trim());
    }

    if (headers.size) entry.headers = Object.fromEntries(headers);
    servers[name] = entry;
                                                                                           
    await this.removeAuth(name);
    await this.writeServers(servers);

    return { ok: true };
  }

  async remove(name: string): Promise<{ ok: true } | { error: string }> {
    this.writable();
    const servers = await this.servers();

    if (!servers[name]) return { error: `Server "${name}" not found` };
    delete servers[name];
    await this.writeServers(servers);
    await this.removeAuth(name);

    return { ok: true };
  }

  async connections(force = false): Promise<McpConnection[]> {
    if (!force && this.statusCache && Date.now() - this.statusCache.ts < STATUS_TTL_MS)
      return this.statusCache.data;
    const servers = await this.servers();

    const data = await Promise.all(
      Object.entries(servers).map(([name, entry]) => this.check(name, entry)),
    );

    this.statusCache = { data, ts: Date.now() };

    return data;
  }

  private async check(name: string, entry: McpServerEntry): Promise<McpConnection> {
    const base = {
      name,
      transport: "http" as const,
      target: sanitizedTarget(entry.url),
      headerKeys: Object.keys(entry.headers ?? {}),
    };

    try {

      const secure = new URL(entry.url).protocol === "https:";
      const statics = secure ? (entry.headers ?? {}) : {};

      const res = await fetch(entry.url, {
        method: "GET",
        headers: withUserAgent(statics),
        redirect: "manual",
        signal: AbortSignal.timeout(4_000),
      });

      void res.body?.cancel().catch(() => {});
      const { auth } = await this.current(name);

      if (!auth?.shared && Object.keys(statics).length && [401, 403].includes(res.status))
        return {
          ...base,
          status: "needs-auth",
          detail: `The server refused the configured headers (HTTP ${res.status}). Check their names and values, then remove and re-add the server`,
        };

      if (!hasHeader(entry.headers, "authorization")) {
        if (!auth?.shared) {
          if (supportsManualToken(name, entry.url))
            return {
              ...base,
              status: "needs-auth",
              detail: "API token required. Connect from this card's menu",
            };

          if (await this.oauthCapable(entry.url))
            return {
              ...base,
              status: "needs-auth",
              detail: "OAuth sign-in required — Connect from this card's menu",
            };
        }
      }

      return { ...base, status: "connected", detail: `HTTP ${res.status}` };
    } catch (error) {
      return {
        ...base,
        status: "unreachable",
        detail:
          error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError")
            ? "timeout"
            : (error instanceof Error ? error.message : "fetch failed").slice(0, 80),
      };
    }
  }

  private async oauthCapable(serverUrl: string) {
    const hit = this.capable.get(serverUrl);

    if (hit && Date.now() - hit.ts < (hit.soft ? CAPABLE_ERROR_TTL_MS : CAPABLE_TTL_MS))
      return hit.capable;
    let capable = false;
    let soft = false;

    try {
      await discoverMcpOauth(serverUrl);
      capable = true;
    } catch (error) {
      soft = !(error instanceof OauthDiscoveryError) || error.transient;
    }

    this.capable.set(serverUrl, { capable, ts: Date.now(), soft });

    return capable;
  }

  async oauthStatus(name: string): Promise<McpOauthStatus> {
    const { entry, auth } = await this.current(name);

    const status: McpOauthStatus = {
      users: [],
      manualToken: entry !== undefined && supportsManualToken(name, entry.url),
    };

    if (auth?.shared)
      status.shared = { connectedBy: auth.shared.connectedBy, updatedAt: auth.shared.updatedAt };

    return status;
  }

  private async ensureServerAuth(
    name: string,
    entry: McpServerEntry,
    redirectUri: string,
  ): Promise<ServerAuth> {
    const { auth: current } = await this.current<ServerAuth>(name);

    if (current?.clientId && current.endpoints.authorize && current.redirectUri === redirectUri)
      return current;

    let discovered;

    try {
      discovered = await discoverMcpOauth(entry.url);
    } catch (error) {
      if (error instanceof OauthDiscoveryError)
        throw new Error(
          `${name} does not advertise OAuth. Add it with an Authorization header instead.`,
          { cause: error },
        );

      throw error;
    }

    const { resource, scopes, endpoints } = discovered;

    if (!endpoints.register)
      throw new Error(`${name}: authorization server offers no dynamic client registration`);
    const clientId = await registerClient(name, endpoints.register, redirectUri);

    const { entry: after, auth: fresh } = await this.current<ServerAuth>(name);

    if (!unchanged(entry, after))
      throw new Error(
        `Server "${name}" changed or was disconnected while connecting. Start again.`,
      );

    const next: ServerAuth = {
      serverId: entry.id,
      epoch: epochOf(entry),
      serverUrl: entry.url,
      redirectUri,
      resource,
      scopes,
      endpoints,
      clientId,
    };

    if (fresh?.shared) next.shared = fresh.shared;

    await this.writeAuth(name, next);

    return next;
  }

  async startOauth(name: string, origin: string, connectedBy?: string): Promise<{ url: string }> {
    this.writable();
    const entry = (await this.servers())[name];

    if (!entry) throw new Error(`Server "${name}" not found`);
    const redirectUri = `${origin}/api/connections/mcp-oauth/callback`;
    const auth = await this.ensureServerAuth(name, entry, redirectUri);
    const verifier = randomToken(32);
    const challenge = b64url(await sha256(verifier));
    const state = randomToken(24);

    await this.store.put(pendingKey(state), {
      name,
      serverId: entry.id,
      epoch: epochOf(entry),
      verifier,
      redirectUri,
      connectedBy,
      createdAt: Date.now(),
    } satisfies PendingFlow);

    const url = new URL(auth.endpoints.authorize);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", auth.clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    url.searchParams.set("code_challenge", challenge);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("state", state);

    if (auth.scopes?.length) url.searchParams.set("scope", auth.scopes.join(" "));
    url.searchParams.set("prompt", "consent");

    if (auth.resource) url.searchParams.set("resource", auth.resource);

    return { url: url.toString() };
  }

  private async flowCurrent(flow: PendingFlow) {
    const { entry, auth } = await this.current<ServerAuth>(flow.name);

    return entry?.id === flow.serverId && entry && epochOf(entry) === flow.epoch ? auth : undefined;
  }

  async completeOauth(state: string, code: string): Promise<{ name: string }> {
    this.writable();
    const flow = await this.store.get<PendingFlow>(pendingKey(state));
    await this.store.delete(pendingKey(state));

    if (!flow || Date.now() - flow.createdAt > PENDING_TTL_MS)
      throw new Error("This connect link expired. Start again from Connections.");
    const auth = await this.flowCurrent(flow);

    if (!auth)
      throw new Error(
        `${flow.name} was removed or disconnected after this sign-in started. Start again from Connections.`,
      );

    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: flow.redirectUri,
      client_id: auth.clientId,
      code_verifier: flow.verifier,
    });

    if (auth.resource) body.set("resource", auth.resource);

    const response = await fetch(auth.endpoints.token, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(15_000),
    });

    const res = await tokenResponse(response);

    if (!response.ok || !res.access_token)
      throw new Error(
        `Token exchange failed: ${res.error_description || res.error || `HTTP ${response.status}`}`,
      );

    const fresh = await this.flowCurrent(flow);

    if (!fresh)
      throw new Error(
        `${flow.name} was removed or disconnected while signing in. Start again from Connections.`,
      );
    fresh.shared = grant(res.access_token, res.refresh_token, res.expires_in);

    if (flow.connectedBy) fresh.shared.connectedBy = flow.connectedBy;
    await this.writeAuth(flow.name, fresh);
    this.statusCache = null;

    return { name: flow.name };
  }

  async disconnect(name: string): Promise<boolean> {
    this.writable();
    const servers = await this.servers();
    const entry = servers[name];

    if (!entry) return false;
    const { auth } = await this.current<ServerAuth>(name);
    const had = auth?.shared !== undefined;

    entry.epoch = epochOf(entry) + 1;
    await this.writeServers(servers);

    if (auth) {
      delete auth.shared;
      auth.epoch = entry.epoch;
      await this.writeAuth(name, auth);
    }

    return had;
  }

  async saveToken(name: string, token: string, connectedBy?: string) {
    this.writable();
    const entry = (await this.servers())[name];

    if (!entry) throw new Error(`Server "${name}" not found`);
    const provider = tokenProvider(name, entry.url);

    if (!provider)
      throw new Error(
        `${name} has no token connect flow for ${sanitizedTarget(entry.url)}; add the key as a header instead`,
      );
    const checked = await provider.validate(token);

    if (!checked.ok) throw new Error(checked.error);
                                                                                      
    const { entry: after, auth } = await this.current<ServerAuth>(name);

    if (!unchanged(entry, after))
      throw new Error(
        `Server "${name}" changed or was disconnected while checking the token. Start again.`,
      );

    const next: ServerAuth = auth ?? {
      serverId: entry.id,
      epoch: epochOf(entry),
      serverUrl: entry.url,
      redirectUri: "",
      endpoints: { authorize: "", token: "" },
      clientId: "manual-token",
    };

    next.shared = grant(token);

    if (connectedBy) next.shared.connectedBy = connectedBy;
    await this.writeAuth(name, next);
    this.statusCache = null;
  }

  private async grantHeader(name: string, entry: McpServerEntry): Promise<string | undefined> {
    let { auth } = await this.current(name);

    if (!auth?.shared) return undefined;

    if (needsRefresh(auth.shared)) {
      await this.refreshGrant(name, auth);
      ({ auth } = await this.current(name));
    }

    if (auth?.serverId !== entry.id || auth.serverUrl !== entry.url) return undefined;
    const stored = auth.shared;

    if (!stored || isExpired(stored)) return undefined;

    return `Bearer ${stored.tokens.accessToken}`;
  }

  private refresh(name: string): Promise<void> {
    this.writable();

    const running = this.refreshing.get(name);

    if (running) return running;

    const run = (async () => {
      const { auth } = await this.current<ServerAuth>(name);
      const stored = auth?.shared;

      if (!auth || !stored?.tokens.refreshToken || !needsRefresh(stored)) return;
      const spent = stored.tokens.refreshToken;

      const body = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: spent,
        client_id: auth.clientId,
      });

      if (auth.resource) body.set("resource", auth.resource);

      const response = await fetch(auth.endpoints.token, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          Accept: "application/json",
        },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(15_000),
      });

      const res = await tokenResponse(response);

      if (!response.ok || !res.access_token)
        throw new Error(`Token refresh for ${name} failed (HTTP ${response.status})`);
      const { auth: current } = await this.current<ServerAuth>(name);

      if (
        current?.serverId !== auth.serverId ||
        current.epoch !== auth.epoch ||
        current.shared?.tokens.refreshToken !== spent
      )
        return;
      const next = grant(res.access_token, res.refresh_token || spent, res.expires_in);

      if (current.shared.connectedBy) next.connectedBy = current.shared.connectedBy;
      current.shared = next;
      await this.writeAuth(name, current);
    })()
      .catch((error) =>
        console.error(`[mcp] ${error instanceof Error ? error.message : "token refresh failed"}`),
      )
      .finally(() => this.refreshing.delete(name));

    this.refreshing.set(name, run);

    return run;
  }

  private async refreshGrant(name: string, auth: McpServerAuth) {
    if (this.store.refreshGrant === undefined) return await this.refresh(name);

    await this.store.refreshGrant(name, {
      serverId: auth.serverId,
      epoch: auth.epoch,
      serverUrl: auth.serverUrl,
    });
  }

  async refreshBorrowed(name: string, binding: McpServerBinding): Promise<McpGrant | undefined> {
    const { auth } = await this.current<ServerAuth>(name);

    if (auth === undefined || !sameServer(auth, binding)) return undefined;

    await this.refresh(name);
    const { auth: fresh } = await this.current<ServerAuth>(name);

    if (fresh === undefined || !sameServer(fresh, binding)) return undefined;
    const grant = fresh.shared;

    return grant && !isExpired(grant) ? borrowableGrant(grant) : undefined;
  }

  private async requestHeaders(name: string, entry: McpServerEntry) {
                                                                                         
    if (new URL(entry.url).protocol !== "https:")
      throw new Error(`${name} uses plain HTTP. Remove it and add it again with an https:// URL.`);
    const headers = { ...entry.headers };
    const grant = await this.grantHeader(name, entry);

    if (grant) {
      for (const key of Object.keys(headers))
        if (key.toLowerCase() === "authorization") delete headers[key];
      headers.Authorization = grant;
    }

    return headers;
  }

  async scope(): Promise<InheritedMcpScope> {
    return this.store.scope === undefined ? {} : await this.store.scope();
  }

  async secrets(): Promise<string[]> {

    if (this.store.secrets !== undefined) return await this.store.secrets();

    const servers = await this.servers();
    const secrets: string[] = [];

    for (const [name, entry] of Object.entries(servers)) {
      secrets.push(...Object.values(entry.headers ?? {}).filter((value) => value.length >= 8));
      const auth = await this.store.get<ServerAuth>(mcpAuthKey(name));

      if (auth?.shared) {
        secrets.push(auth.shared.tokens.accessToken);

        if (auth.shared.tokens.refreshToken) secrets.push(auth.shared.tokens.refreshToken);
      }
    }

    return secrets;
  }

  private forget(error: Error) {
    if (error instanceof McpHttpError && (error.status === 401 || error.status === 403))
      this.store.invalidate?.();
  }

  private async refusing<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      if (error instanceof Error) this.forget(error);

      throw error;
    }
  }

  private async open(name: string, entry: McpServerEntry, headers: Record<string, string>) {
    const key = `${entry.id}:${epochOf(entry)}:${entry.url}`;

    try {
      const session: McpSession = await openMcpSession(entry.url, headers, this.eras.get(key), () =>
        this.eras.delete(key),
      );

      this.eras.set(key, session.prior);

      return session;
    } catch (error) {
      this.eras.delete(key);

      if (error instanceof Error) this.forget(error);

      throw error;
    }
  }

  private async cachedTools(name: string, entry: McpServerEntry) {
    const cached = await this.store.get<ToolList>(mcpToolsKey(name));

    return cached &&
      cached.serverId === entry.id &&
      cached.url === entry.url &&
      cached.epoch === epochOf(entry)
      ? cached
      : undefined;
  }

  private listTools(name: string, entry: McpServerEntry) {
    const key = `${name}:${entry.id}:${epochOf(entry)}`;
    const running = this.listing.get(key);

    if (running) return running;

    const run = this.fetchTools(name, entry).finally(() => this.listing.delete(key));
    this.listing.set(key, run);

    return run;
  }

  private async fetchTools(name: string, entry: McpServerEntry): Promise<ToolList> {
    const session = await this.open(name, entry, await this.requestHeaders(name, entry));
    const tools: CatalogTool[] = [];
    const cut: { tool: CatalogTool; full: string }[] = [];
    const cursors = new Set<string>();
    let chars = 0;
    let cursor: string | undefined;
    let complete = false;

    try {
                                                                                   
      for (let page = 0; page < MAX_TOOL_PAGES; page++) {
                                                                                              
        if (page > 0 && !unchanged(entry, (await this.servers())[name]))
          throw new Error(`${name} was disconnected, removed or changed while listing its tools`);

        const result = await this.refusing(() => session.listTools(cursor));

        for (const tool of result.tools ?? []) {
          const compact = compactTool(tool);
          chars += JSON.stringify(compact).length;

          if (chars > MAX_CATALOG_CHARS || tools.length >= MAX_TOOLS) break;
          tools.push(compact);

          if (tool.description && tool.description.length > BASE_TOOL_DESCRIPTION)
            cut.push({ tool: compact, full: tool.description.slice(0, MAX_TOOL_DESCRIPTION + 1) });
        }

        cursor = result.nextCursor;
        const full = chars > MAX_CATALOG_CHARS || tools.length >= MAX_TOOLS;

        if (cursor === undefined && !full) {
          complete = true;
          break;
        }

        if (cursor === undefined || full || cursors.has(cursor)) break;
        cursors.add(cursor);
      }
    } finally {
      session.close();
    }

    let left = MAX_CATALOG_CHARS - chars;

    for (const { tool, full } of cut) {
      const base = JSON.stringify(tool.description).length;

      for (const description of longerDescriptions(full)) {
        const extra = JSON.stringify(description).length - base;

        if (extra > left) continue;
        tool.description = description;
        left -= extra;
        break;
      }
    }

    const list: ToolList = {
      serverId: entry.id,
      url: entry.url,
      epoch: epochOf(entry),
      fetchedAt: Date.now(),
      complete,
      tools,
    };

    if (unchanged(entry, (await this.servers())[name]))
      await this.store.put(mcpToolsKey(name), list);

    return list;
  }

  private async toolsFor(name: string, entry: McpServerEntry): Promise<CatalogTool[]> {
    const cached = await this.cachedTools(name, entry);

    if (cached) {
      if (Date.now() - cached.fetchedAt >= TOOLS_TTL_MS)
        void this.listTools(name, entry).catch(() => {});

      return cached.tools;
    }

    const listing = this.listTools(name, entry);
    let timer: ReturnType<typeof setTimeout> | undefined;

    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new Error(
              `still listing tools after ${this.discoveryTimeoutMs / 1000} s; callTool reaches it by exact name`,
            ),
          ),
        this.discoveryTimeoutMs,
      );
    });

    void listing.catch(() => {});

    try {
      return (await Promise.race([listing, deadline])).tools;
    } finally {
      clearTimeout(timer);
    }
  }

  private async allowed(allow?: readonly string[]) {
    const servers = await this.servers();

    return allow
      ? Object.fromEntries(Object.entries(servers).filter(([name]) => allow.includes(name)))
      : servers;
  }

  async promptSection(allow?: readonly string[]): Promise<string> {
    const servers = await this.allowed(allow);

    if (!Object.keys(servers).length)
      return "No MCP servers are connected. The owner can add them in Settings > Connections, or give you a URL to save with the connections tool.";

    const catalog = await Promise.all(
      Object.entries(servers).map(async ([name, entry]) => {
        const cached = await this.cachedTools(name, entry);

        return {
          name,
          label: `${mcpDisplayName(name)}, ${sanitizedTarget(entry.url)}`,
          tools: cached?.tools,
          complete: cached?.complete ?? false,
        };
      }),
    );

    return catalogPrompt(catalog);
  }

  async execute(code: string, allow?: readonly string[]) {
    const servers = await this.allowed(allow);
    const sessions = new Map<string, Promise<McpSession>>();
    const unavailable = new Map<string, string>();
    const usable = new Map<string, CatalogTool[]>();
    const sent: string[] = [];
    let ended = false;

    const session = (name: string, entry: McpServerEntry) => {
      const open = sessions.get(name);

      if (open) return open;

      const opened = this.requestHeaders(name, entry).then((headers) =>
        this.open(name, entry, headers),
      );

      sessions.set(name, opened);

      return opened;
    };

    try {
      await Promise.all(
        Object.entries(servers).map(async ([name, entry]) => {
          try {
            usable.set(name, await this.toolsFor(name, entry));
          } catch (error) {
            unavailable.set(
              name,
              (error instanceof Error ? error.message : "tools/list failed").slice(0, 200),
            );
          }
        }),
      );

      const mayCall = async (name: string, entry: McpServerEntry) => {
        const current = (await this.servers())[name];

        if (ended) throw new Error("The program already ended; this call was not sent");

        if (!unchanged(entry, current))
          throw new Error(
            `${name} was disconnected, removed or changed while this program ran; nothing more was sent to it`,
          );
      };

      const { result, images } = await runCode(
        code,
        usable,
        async (name, tool, args) => {
          const entry = servers[name];

          if (!entry) throw new Error(`No MCP server named "${name}"`);
          await mayCall(name, entry);
          const open = await session(name, entry);

          await mayCall(name, entry);
          sent.push(`${name}.${tool}`);

          return this.refusing(() =>
            open.callTool(
              tool,
              args,
              usable.get(name)?.find((listed) => listed.name === tool),
            ),
          );
        },
        this.programTimeoutMs,
      );

      ended = true;

      return resultOutput(result, images, unavailable, sent);
    } finally {
      ended = true;

      for (const opened of sessions.values())
        void opened.then((open) => open.close()).catch(() => {});
    }
  }
}

const TokenResponse = Schema.Struct({
  access_token: Schema.optional(Schema.String),
  refresh_token: Schema.optional(Schema.String),
  expires_in: Schema.optional(Schema.Number),
  error: Schema.optional(Schema.String),
  error_description: Schema.optional(Schema.String),
});

async function tokenResponse(response: Response): Promise<typeof TokenResponse.Type> {
  const text = await response.text().catch(() => "");

  return Option.getOrElse(
    Schema.decodeUnknownOption(Schema.fromJsonString(TokenResponse))(text),
    () => ({}),
  );
}

function grant(accessToken: string, refreshToken?: string, expiresIn?: number): McpGrant {
  const tokens: McpGrant["tokens"] = { accessToken };

  if (refreshToken) tokens.refreshToken = refreshToken;

  if (expiresIn) tokens.expiresAt = Date.now() + expiresIn * 1000;

  return { tokens, updatedAt: new Date().toISOString() };
}

function hasHeader(headers: Record<string, string> | undefined, name: string) {
  return Object.keys(headers ?? {}).some((key) => key.toLowerCase() === name);
}

function refreshAheadMs(grant: McpGrant) {
  const { expiresAt } = grant.tokens;
  const issuedAt = Date.parse(grant.updatedAt);

  if (!expiresAt || !Number.isFinite(issuedAt)) return REFRESH_AHEAD_MS;
  const lifetime = expiresAt - issuedAt;

  return lifetime > 0 ? Math.min(REFRESH_AHEAD_MS, lifetime / 2) : REFRESH_AHEAD_MS;
}

function needsRefresh(grant: McpGrant) {
  const { expiresAt, refreshToken } = grant.tokens;

  const renewable = !!refreshToken || grant.refreshable === true;

  return renewable && !!expiresAt && expiresAt - Date.now() < refreshAheadMs(grant);
}

function isExpired(grant: McpGrant) {
  const { expiresAt } = grant.tokens;

  return !!expiresAt && expiresAt < Date.now();
}

async function registerClient(name: string, register: string, redirectUri: string) {
  const response = await fetch(register, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify({
      client_name: "Dolly",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }),
    redirect: "manual",
    signal: AbortSignal.timeout(10_000),
  });

  const text = await response.text();

  if (!response.ok) {
    const host = new URL(register).hostname;

    if (response.status === 403 && host === "api.figma.com")
      throw new Error(
        "Figma does not currently allow Dolly to connect. Its remote MCP server accepts only clients listed in the Figma MCP Catalog.",
      );

    if (response.status === 400 && text.includes("invalid_redirect_uri") && host === "vercel.com")
      throw new Error(
        "Vercel MCP only connects to AI clients Vercel has approved, so it rejects Dolly's callback URL. Use Connect with API token instead.",
      );
    const detail = text.trim().slice(0, 200);

    throw new Error(
      `${name}: client registration failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`,
    );
  }

  const decoded = Schema.decodeUnknownOption(
    Schema.fromJsonString(
      Schema.Struct({
        client_id: Schema.optional(Schema.String),
        error_description: Schema.optional(Schema.String),
      }),
    ),
  )(text);

  if (Option.isNone(decoded)) throw new Error(`${name}: client registration returned invalid JSON`);
  const registration = decoded.value;

  if (!registration.client_id)
    throw new Error(
      `${name}: client registration failed (${registration.error_description || "no client_id"})`,
    );

  return registration.client_id;
}
