import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SessionApp } from "./github-app";

export const GITHUB_APP_KEYS = [
  "github:connected",
  "github:accounts",
  "github:webhook",
  "github:ingress",
  "github:repositories",
] as const;

export type GitHubAppKey = (typeof GITHUB_APP_KEYS)[number];

export type GitHubAppState = Readonly<Partial<Record<GitHubAppKey, Schema.Json>>>;

export const GITHUB_APP_READ_ONLY = "The GitHub App is read-only in a session object";

export const BORROWED_GITHUB_TTL_MS = 120_000;

const APP_KEYS: ReadonlySet<string> = new Set(GITHUB_APP_KEYS);

const SessionWebhook = Schema.Struct({
  senders: Schema.Array(Schema.String),
  reviews: Schema.optional(Schema.Boolean),
});

function withoutSecrets(state: GitHubAppState): GitHubAppState {
  const connected = Schema.decodeUnknownOption(Schema.Struct({ app: SessionApp }))(
    state["github:connected"],
  );

  const webhook = Schema.decodeUnknownOption(SessionWebhook)(state["github:webhook"]);
  const reduced: Partial<Record<GitHubAppKey, Schema.Json>> = {};

  for (const key of GITHUB_APP_KEYS) {
    const value = state[key];

    if (value === undefined) continue;

    if (key === "github:connected") {
      if (Option.isSome(connected)) {
        // SAFETY: decoded from JSON storage, and every field of the reduced App is JSON.
        reduced[key] = connected.value as Schema.Json;
      } else {
        console.warn(`github-borrowed: dropping ${key}, which no longer decodes`);
      }

      continue;
    }

    if (key === "github:webhook") {
      if (Option.isSome(webhook)) {
        // SAFETY: decoded from JSON storage, and every field of the reduced profile is JSON.
        reduced[key] = webhook.value as Schema.Json;
      } else {
        console.warn(`github-borrowed: dropping ${key}, which no longer decodes`);
      }

      continue;
    }

    reduced[key] = value;
  }

  return reduced;
}

export async function readGitHubAppState(storage: DurableObjectStorage): Promise<GitHubAppState> {

  const values = await storage.get<Schema.Json>([...GITHUB_APP_KEYS]);
  const state: Partial<Record<GitHubAppKey, Schema.Json>> = {};

  for (const key of GITHUB_APP_KEYS) {
    const value = values.get(key);

    if (value !== undefined) state[key] = value;
  }

  return withoutSecrets(state);
}

export class BorrowedGitHubState {
  private cached: { at: number; state: GitHubAppState } | undefined;
  private loading: Promise<GitHubAppState> | undefined;

  constructor(
    private readonly load: () => Promise<GitHubAppState>,
    private readonly now: () => number = Date.now,
  ) {}

  async read(): Promise<GitHubAppState> {
    const cached = this.cached;

    if (cached !== undefined && this.now() - cached.at < BORROWED_GITHUB_TTL_MS)
      return cached.state;

    if (this.loading !== undefined) return this.loading;

    return this.reload();
  }

  async refresh(): Promise<GitHubAppState> {
    this.cached = undefined;

    return this.reload();
  }

  private reload(): Promise<GitHubAppState> {
    const loading = this.load()
      .then((state) => {
        this.cached = { at: this.now(), state };

        return state;
      })
      .finally(() => {
                                                                                                 
        if (this.loading === loading) this.loading = undefined;
      });

    this.loading = loading;

    return loading;
  }
}

export interface GitHubStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  put<T>(entries: Record<string, T>): Promise<void>;
  delete(key: string): Promise<boolean>;

  readonly refreshBorrowed?: () => Promise<GitHubAppState>;
}

class BorrowedGitHubStore implements GitHubStore {
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly state: BorrowedGitHubState,
  ) {}

  async get<T = unknown>(key: string): Promise<T | undefined> {
    if (APP_KEYS.has(key)) {
      const state = await this.state.read();

      // SAFETY: `APP_KEYS` is built from `GITHUB_APP_KEYS`, so only those members reach here.
      const borrowed = state[key as GitHubAppKey];

      // SAFETY: `github.ts` decodes each borrowed value with the schema for its key; this store
      // carries the stored value to that decode and never interprets it itself.
      return borrowed as T | undefined;
    }

    return this.storage.get<T>(key);
  }

  put = async (): Promise<void> => {
    throw new Error(GITHUB_APP_READ_ONLY);
  };

  delete = async (): Promise<boolean> => {
    throw new Error(GITHUB_APP_READ_ONLY);
  };

  readonly refreshBorrowed = () => this.state.refresh();
}

export function githubStore(
  storage: DurableObjectStorage,
  borrowed?: BorrowedGitHubState,
): GitHubStore {
  return borrowed === undefined ? storage : new BorrowedGitHubStore(storage, borrowed);
}
