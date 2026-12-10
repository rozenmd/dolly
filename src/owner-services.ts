import type { Credential, CredentialInfo, CredentialStore } from "@earendil-works/pi-ai";
import type { GitIdentity } from "./git-identity";
import type { GitHubAppState } from "./github-borrowed";
import type { StoredDefaults } from "./model-defaults";
import type { Connected } from "./models";

/** What a session object asks `owner` for and gets no answer to yet. */
export const NOT_IN_A_SESSION = "Not available in a session object yet";

/**
 * The little a session object borrows from `owner` to run a model and reach GitHub: the
 * credentials, the model settings, the redaction secrets and the GitHub App state. Implemented in
 * role `owner` by the calls today's code already makes, and in role `session` by RPC to
 * `env.AGENT.getByName("owner")`. Secrets and App state are read through this seam at the moment of
 * use and never copied into a session object's own storage.
 */
export interface OwnerServices {
  /** The credential Pi sends with a model request for `providerId`, as its store keeps it. */
  credential(providerId: string): Promise<Credential | undefined>;
  /** Which subscriptions are connected: model access refuses a model that cannot run. */
  connected(): Promise<Connected>;
  /** The owner's model defaults (model-defaults.ts `readDefaults`). */
  defaults(): Promise<StoredDefaults>;
  /** Secrets to keep out of transcripts and session tails (credentials.ts `Credentials.secrets`). */
  secrets(): Promise<readonly string[]>;
  /**
   * The GitHub App state `owner` holds (github-borrowed.ts `GitHubAppState`), for a session object
   * to read the App with and never write a copy of.
   */
  github(): Promise<GitHubAppState>;
  /**
   * The signed-in owner's public commit identity (git-identity.ts `githubNoreplyIdentity`), so a
   * session object credits the same person on its commits. Null before anyone has signed in.
   */
  coauthor(): Promise<GitIdentity | null>;
}

/**
 * Pi's credential store over `OwnerServices`: reads come from the owner, and everything that would
 * write has no home in a session object yet. A token refresh is the first thing that needs one.
 */
export class BorrowedCredentials implements CredentialStore {
  constructor(private readonly services: OwnerServices) {}

  read = (providerId: string) => this.services.credential(providerId);

  /** Display and status only; the session object's own views are served by `owner`. */
  list = async (): Promise<readonly CredentialInfo[]> => [];

  modify = async (): Promise<Credential | undefined> => {
    throw new Error(NOT_IN_A_SESSION);
  };

  delete = async (): Promise<void> => {
    throw new Error(NOT_IN_A_SESSION);
  };
}
