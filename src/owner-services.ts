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

export const NOT_IN_A_SESSION = "Not available in a session object yet";

export type OwnerDefaults = {
                                                                       
  defaults: StoredDefaults;
                                                                                          
  goModels: StoredGoModels | undefined;
                                                                            
  claudeTransport: ClaudeTransport;
};

export interface OwnerServices {
                                                                                              
  credential(providerId: string): Promise<Credential | undefined>;

  refresh(providerId: string): Promise<Credential | undefined>;
                                                                                         
  connected(): Promise<Connected>;
                                                                                
  defaults(): Promise<OwnerDefaults>;

  claudeTransport(): Promise<ClaudeTransport>;
                                                                                                     
  secrets(): Promise<readonly string[]>;

  github(): Promise<GitHubAppState>;

  automations(input: AutomationToolInput): Promise<AutomationToolResult>;

  mcp(): Promise<BorrowedMcpState>;

  mcpRefresh(name: string, binding: McpServerBinding): Promise<McpGrant | undefined>;

  coauthor(): Promise<GitIdentity | null>;

  rowOrigin(): Promise<RowOrigin>;

  rowPull(pull: RowPullRef): Promise<RowPull>;
}

const BORROWED_CREDENTIAL_MS = 60_000;

type BorrowedCredential = { readonly until: number; readonly value: Credential };

export class BorrowedCredentials implements CredentialStore {
                                                                                   
  private readonly borrowed = new Map<string, BorrowedCredential>();

  private readonly borrowing = new Map<
    string,
    { readonly version: number; readonly promise: Promise<Credential | undefined> }
  >();

  private version = 0;

  constructor(private readonly services: OwnerServices) {}

  read = async (providerId: string): Promise<Credential | undefined> => {
    const now = Date.now();
    const cached = this.borrowed.get(providerId);

    if (cached !== undefined) {
      if (now < cached.until) return cached.value;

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
                                                                                            
      if (this.borrowing.get(providerId) === borrowing) this.borrowing.delete(providerId);
    }
  };

  list = async (): Promise<readonly CredentialInfo[]> => [];

  modify = async (providerId: string) => {
    this.forget(providerId);

    try {
      return await this.services.refresh(providerId);
    } catch (cause) {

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

  private remember(providerId: string, value: Credential | undefined) {
                                                                                           
    if (value === undefined) return;

    const now = Date.now();

    const until = Math.min(
      now + BORROWED_CREDENTIAL_MS,
      value.type === "oauth" ? value.expires - OAUTH_MINIMUM_VALIDITY_MS : Number.POSITIVE_INFINITY,
    );

    if (!(until > now)) return;

    this.borrowed.set(providerId, { until, value });
  }
}
