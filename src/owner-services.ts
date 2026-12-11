import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import { ModelsError } from "@earendil-works/pi-ai/utils/models-error";
import type { AutomationToolInput, AutomationToolResult } from "./automation-tool";
import type { ClaudeTransport } from "./claude-code";
import { OAUTH_MINIMUM_VALIDITY_MS } from "./credential-refresh";
import type { GitIdentity } from "./git-identity";
import type { GitHubAppState } from "./github-borrowed";
import type { BorrowedMcpState } from "./mcp-borrowed";
import type { McpGrant, McpServerBinding } from "./mcp";
import type { StoredDefaults } from "./model-defaults";
import type { Connected } from "./models";
import type { StoredGoModels } from "./opencode-go";
import type { RowPull, RowPullRef } from "./pull-summary";
import type { RowOrigin } from "./session-facts";

/** What a session object asks `owner` for and gets no answer to yet. */
export const NOT_IN_A_SESSION = "Not available in a session object yet";

/** The owner's model settings a session object runs on, in one answer (`Agent.ownerDefaults`). */
export type OwnerDefaults = {
  /** The owner's model defaults (model-defaults.ts `readDefaults`). */
  defaults: StoredDefaults;
  /** The account's Go model list as `owner` stored it (opencode-go.ts `readGoModels`). */
  goModels: StoredGoModels | undefined;
  /** How Claude requests go out (claude-code.ts `CLAUDE_TRANSPORT_KEY`). */
  claudeTransport: ClaudeTransport;
};

/**
 * The little a session object borrows from `owner` to run a model and reach GitHub: the
 * credentials, the model settings, the redaction secrets and the GitHub App state. Implemented in
 * role `owner` by the calls today's code already makes, and in role `session` by RPC to
 * `env.AGENT.getByName("owner")`. Secrets and App state are read through this seam at the moment of
 * use and never copied into a session object's own storage.
 *
 * Everything a session object cannot read for itself belongs here: `owner` is the only object that
 * holds the credentials, the account-wide OpenCode Go allowlist and the connections' static headers
 * and OAuth tokens, so a title, a row or a model choice made in a session object is checked against
 * `owner`'s answer rather than against storage the session object never writes.
 */
export interface OwnerServices {
  /** The credential Pi sends with a model request for `providerId`, as its store keeps it. */
  credential(providerId: string): Promise<Credential | undefined>;
  /**
   * Pi's `CredentialStore.modify` refresh, run in `owner` (credential-refresh.ts) and returned
   * fresh: a token close to expiry is refreshed there, never written into a session object.
   */
  refresh(providerId: string): Promise<Credential | undefined>;
  /** Which subscriptions are connected: model access refuses a model that cannot run. */
  connected(): Promise<Connected>;
  /** The owner's model defaults, its Go model list and its Claude transport. */
  defaults(): Promise<OwnerDefaults>;
  /**
   * The owner's current Claude transport, read before each model request a session object makes:
   * the setting promises to apply to every session's next request, and a warm worker would
   * otherwise keep the value it started with.
   */
  claudeTransport(): Promise<ClaudeTransport>;
  /** Secrets to keep out of transcripts and session tails (credentials.ts `Credentials.secrets`). */
  secrets(): Promise<readonly string[]>;
  /**
   * The GitHub App state `owner` holds (github-borrowed.ts `GitHubAppState`), for a session object
   * to read the App with and never write a copy of.
   */
  github(): Promise<GitHubAppState>;
  /**
   * The `automations` tool's one call (automation-tool.ts), run against the store every automation
   * lives in: `owner` holds it and fires from it, so a session object forwards there instead of
   * reading or writing its own empty per-object store. In role `owner` this is the store's own
   * method, called directly and with nothing added; a session object's call is
   * `owner.ownerAutomations` with the public id it was spawned under, whose records `owner` checks
   * before it acts (agent.ts). A claim it cannot confirm is tagged in that answer, and the
   * forwarding seam raises it as the tool's own refusal, so the call fails rather than succeeding
   * with an `{error}` result.
   */
  automations(input: AutomationToolInput): Promise<AutomationToolResult>;
  /**
   * The MCP servers and grants `owner` holds, reduced for the session object that asks
   * (mcp-borrowed.ts): only the servers that session may use, each with its static headers, and
   * each grant with its access token but never its refresh token or OAuth registration. Kept in
   * memory for a short window, never stored.
   *
   * Which session is asking is not an argument. `remoteOwnerServices` names the id this object
   * adopted (`this.callerName()`), and `owner` checks that claim against its own records; a caller
   * has no way to name a session, so no tool input can reach the id `owner` is asked about.
   */
  mcp(): Promise<BorrowedMcpState>;
  /**
   * Refresh the grant of the very server `binding` names, for the session making the call, close
   * to expiry, in `owner` — the only object that holds the refresh token, where the refresh runs
   * under its existing per-server lock — and return the fresh grant without that token. Undefined
   * when there is nothing usable to answer with, including a server outside that session's scope
   * and one that was removed or replaced under the same name.
   *
   * As `mcp`, the session is the calling object's own adopted id, never an argument.
   */
  mcpRefresh(name: string, binding: McpServerBinding): Promise<McpGrant | undefined>;
  /**
   * The signed-in owner's public commit identity (git-identity.ts `githubNoreplyIdentity`), so a
   * session object credits the same person on its commits. Null before anyone has signed in.
   */
  coauthor(): Promise<GitIdentity | null>;
  /**
   * The half of this session's sidebar row only `owner` can decide (session-facts.ts's `RowOrigin`):
   * the parent it recorded when it minted the session's home, whether that parent is the chief of
   * staff, and the workspace a row under any other parent joins. Read once per session-object
   * instance and kept in memory, never stored: it is not a secret, and it is `owner`'s record to
   * answer, so nothing but the answer travels.
   *
   * The session is the calling object's own adopted id (`this.callerName()`), passed by
   * `remoteOwnerServices` and never by a caller: an object cannot ask about another session's row.
   */
  rowOrigin(): Promise<RowOrigin>;
  /**
   * The pull-request half of this session's sidebar row (`pull-summary.ts`'s `RowPull`) for the ref
   * the row it just built names: the cached GitHub read `owner` holds for that ref, and the instant
   * a fresh read found it ready. `owner` answers only when its own `pr-owner:` record names this
   * session for that ref, from one batched get of that record and that ref's cached read; an
   * unclaimed ref answers `claimed: false` and the row drops the reference, exactly as the list
   * drops one, so a route never shows a pull request the list would not. Asked per row request,
   * and only when
   * the row names a pull request — never for one that names none — and never kept: a readiness
   * expires (`READY_FRESH_MS`), so a copy held for the instance's life would outlive the badge it
   * decides. The session object applies the answer to the row it built from its own conversation,
   * so its route shows what the list does (once the facts push naming that ref has landed).
   *
   * Only the ref is an argument: the session is the calling object's own adopted id
   * (`this.callerName()`), so a row cannot ask about a pull request claimed for another session.
   */
  rowPull(pull: RowPullRef): Promise<RowPull>;
}

/**
 * How long a session object reuses one borrow of `owner`'s credential for a provider. Pi reads the
 * credential through this store once per model request, and `owner` is CPU-bound, so this is the
 * call worth keeping off the hot path: an ordinary turn reads it once per request, and one read a
 * minute serves the turn, its tool rounds and its title. A cached OAuth credential is never served
 * into the window Pi refreshes it in ({@link OAUTH_MINIMUM_VALIDITY_MS}), so that margin caps the
 * minute; an API key has no expiry, so the minute alone caps it.
 *
 * This is a serving bound: a credential is returned from memory for at most this long, and an
 * entry past it is dropped when it is next read. A credential `owner` replaces or removes is
 * served here for up to this long — the accepted trade-off for removing the call — and is dropped
 * at once when the provider rejects it (a 401, `BorrowedCredentials.forget`) or a refresh replaces
 * it. Nothing is written to a session object's storage: it is a plain field, so an eviction drops
 * it.
 */
const BORROWED_CREDENTIAL_MS = 60_000;

/** One provider's borrowed credential, and the instant it stops being served. */
type BorrowedCredential = { readonly until: number; readonly value: Credential };

/**
 * Pi's credential store over `OwnerServices`: reads come from the owner, and the one write Pi
 * makes on its own — refreshing a stored OAuth token close to expiry — happens in `owner` and
 * comes back as the fresh credential. Nothing is written to a session object's storage; logging
 * out stays in Settings, where `owner` performs it.
 *
 * A credential read is served from memory for at most {@link BORROWED_CREDENTIAL_MS} per provider,
 * so a turn's model requests do not each send `ownerCredential` to `owner`; a credential inside
 * Pi's refresh window is returned for the request that asked for it but never kept.
 */
export class BorrowedCredentials implements CredentialStore {
  /** Per provider, in memory only: never written to a session object's storage. */
  private readonly borrowed = new Map<string, BorrowedCredential>();

  /**
   * The borrow in flight per provider, with the version it answers for: callers in one window
   * share one RPC, but a read that arrives *after* an invalidation must not join the RPC the
   * invalidation was about — it would be handed the credential that was just dropped.
   */
  private readonly borrowing = new Map<
    string,
    { readonly version: number; readonly promise: Promise<Credential | undefined> }
  >();

  /**
   * Bumped by every invalidation. A borrow only fills this store when nothing invalidated it
   * while the RPC ran: a refresh writes `owner`'s new credential while an earlier read may still
   * be in the air, and that read's older answer must not be kept after it.
   */
  private version = 0;

  constructor(private readonly services: OwnerServices) {}

  /**
   * The provider's credential: from memory while it is fresh, otherwise from `owner`. A credential
   * already due Pi's refresh is returned for the request that asked (Pi refreshes it right after)
   * but not kept, so it can never be served again.
   */
  read = async (providerId: string): Promise<Credential | undefined> => {
    const now = Date.now();
    const cached = this.borrowed.get(providerId);

    if (cached !== undefined) {
      if (now < cached.until) return cached.value;

      // Past its serving window: it is not served again, and not kept in memory either.
      this.borrowed.delete(providerId);
    }

    const running = this.borrowing.get(providerId);

    if (running !== undefined && running.version === this.version) return await running.promise;

    const version = this.version;

    const promise = this.services.credential(providerId).then((value) => {
      if (this.version === version) this.remember(providerId, value);

      return value;
    });

    const borrowing = { version, promise };

    this.borrowing.set(providerId, borrowing);

    try {
      return await promise;
    } finally {
      // A later borrow may have replaced this one after an invalidation: only drop our own.
      if (this.borrowing.get(providerId) === borrowing) this.borrowing.delete(providerId);
    }
  };

  /** Display and status only; the session object's own views are served by `owner`. */
  list = async (): Promise<readonly CredentialInfo[]> => [];

  /**
   * Pi's refresh: `owner` runs it and returns the credential after it, as `modify` resolves. What
   * this object held for the provider is dropped first — `owner` is about to store a different
   * credential, and the answer is the only copy worth using — so the next read borrows again.
   */
  modify = async (providerId: string) => {
    this.forget(providerId);

    try {
      return await this.services.refresh(providerId);
    } catch (cause) {
      // Surface why the refresh failed (the owner has already redacted it). Pi's refresh wrapper
      // re-wraps any *other* error into a generic "Credential store modify failed for <id>" whose
      // cause nothing walks, so the reason must travel as Pi's own error type to reach the worker.
      const reason = cause instanceof Error ? cause.message : String(cause);

      throw new ModelsError(
        "oauth",
        `Could not refresh the ${providerId} credential in owner: ${reason}`,
        {
          cause,
        },
      );
    }
  };

  delete = async (): Promise<void> => {
    throw new Error(NOT_IN_A_SESSION);
  };

  /**
   * Drop a provider's borrowed credential — every provider's when none is named — so the next
   * read asks `owner` again. `Agent.rejectBorrowedCredential` (the provider-stream guard) calls
   * this when the provider rejects the credential it was sent (a 401), and `modify` calls it for
   * a refresh. A credential `owner` replaces or removes is seen when the serving bound (or its
   * expiry cap) runs out.
   */
  forget(providerId?: string) {
    this.version++;

    if (providerId === undefined) {
      this.borrowed.clear();
      this.borrowing.clear();
    } else {
      this.borrowed.delete(providerId);
      this.borrowing.delete(providerId);
    }
  }

  /** Keep a borrowed credential until the minute or its expiry margin runs out, whichever is first. */
  private remember(providerId: string, value: Credential | undefined) {
    // Nothing borrowed is not a credential to reuse: a sign-in in `owner` is read at once.
    if (value === undefined) return;

    const now = Date.now();

    const until = Math.min(
      now + BORROWED_CREDENTIAL_MS,
      value.type === "oauth" ? value.expires - OAUTH_MINIMUM_VALIDITY_MS : Number.POSITIVE_INFINITY,
    );

    // Never kept past its own bound: already due Pi's refresh, or an unreadable expiry (`NaN`).
    // This answer is used for the request that asked; the next one asks `owner` again.
    if (!(until > now)) return;

    this.borrowed.set(providerId, { until, value });
  }
}
