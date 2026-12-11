import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import { ModelsError } from "@earendil-works/pi-ai/utils/models-error";
import type { ClaudeTransport } from "./claude-code";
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
   * The MCP servers and grants `owner` holds, reduced for the session object `publicId` (mcp-borrowed.ts):
   * only the servers that session may use, each with its static headers, and each grant with its
   * access token but never its refresh token or OAuth registration. Kept in memory for a short
   * window, never stored.
   */
  mcp(publicId: string): Promise<BorrowedMcpState>;
  /**
   * Refresh the grant of the very server `binding` names, for session `publicId`, close to expiry,
   * in `owner` — the only object that holds the refresh token, where the refresh runs under its
   * existing per-server lock — and return the fresh grant without that token. Undefined when there
   * is nothing usable to answer with, including a server outside that session's scope and one that
   * was removed or replaced under the same name.
   */
  mcpRefresh(
    publicId: string,
    name: string,
    binding: McpServerBinding,
  ): Promise<McpGrant | undefined>;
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
   */
  rowOrigin(publicId: string): Promise<RowOrigin>;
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
   */
  rowPull(publicId: string, pull: RowPullRef): Promise<RowPull>;
}

/**
 * Pi's credential store over `OwnerServices`: reads come from the owner, and the one write Pi
 * makes on its own — refreshing a stored OAuth token close to expiry — happens in `owner` and
 * comes back as the fresh credential. Nothing is written to a session object's storage; logging
 * out stays in Settings, where `owner` performs it.
 */
export class BorrowedCredentials implements CredentialStore {
  constructor(private readonly services: OwnerServices) {}

  read = (providerId: string) => this.services.credential(providerId);

  /** Display and status only; the session object's own views are served by `owner`. */
  list = async (): Promise<readonly CredentialInfo[]> => [];

  /** Pi's refresh: `owner` runs it and returns the credential after it, as `modify` resolves. */
  modify = async (providerId: string) => {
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
}
