import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

/**
 * The GitHub App state a session object borrows from `owner`.
 *
 * The App lives in `owner`'s storage — `github:connected`, `github:accounts`, `github:webhook`,
 * `github:ingress` — beside the enrolled-repository cache under `github:repositories`. A session
 * object is a different Durable Object and cannot read those keys, so `owner` lends it a reduced
 * snapshot over one owner-only RPC (`OwnerServices.github`, owner-services.ts): the values below,
 * with the webhook signing secret and the App's client id removed, held in memory for a short while
 * and never written to the session object's storage. `github.ts` decodes the borrowed values with
 * the same schemas and takes the same paths as when it reads them from its own storage.
 */

/** The App keys a session object borrows from `owner`, exactly as `owner` stores them. */
export const GITHUB_APP_KEYS = [
  "github:connected",
  "github:accounts",
  "github:webhook",
  "github:ingress",
  "github:repositories",
] as const;

export type GitHubAppKey = (typeof GITHUB_APP_KEYS)[number];

/** One snapshot of `owner`'s App state: the values under the keys `owner` keeps them at. */
export type GitHubAppState = Readonly<Partial<Record<GitHubAppKey, Schema.Json>>>;

/** What a session object is told when it tries to change the App it only borrows. */
export const GITHUB_APP_READ_ONLY = "The GitHub App is read-only in a session object";

/**
 * How long a session object keeps a borrowed snapshot before asking `owner` again. Two minutes
 * halves the cost of a GitHub-active session (at most half a wake per minute) while a change made
 * in Settings still reaches it within two; a cached comment cursor, which may serve a private
 * conversation, re-reads the policy itself (`github.ts`) rather than waiting the window out.
 */
export const BORROWED_GITHUB_TTL_MS = 120_000;

const APP_KEYS: ReadonlySet<string> = new Set(GITHUB_APP_KEYS);

/** The App a session object can use: the key that signs its JWTs, never its client id. */
const SessionApp = Schema.Struct({
  id: Schema.Number,
  slug: Schema.String,
  pem: Schema.String,
  owner: Schema.Struct({ login: Schema.String, type: Schema.optional(Schema.String) }),
});

/** The webhook profile a session object can use: who may command dolly, never the signing secret. */
const SessionWebhook = Schema.Struct({
  senders: Schema.Array(Schema.String),
  reviews: Schema.optional(Schema.Boolean),
});

/** The snapshot a session object gets: no client id and no webhook signing secret. */
function withoutSecrets(state: GitHubAppState): GitHubAppState {
  const connected = Schema.decodeUnknownOption(Schema.Struct({ app: SessionApp }))(
    state["github:connected"],
  );

  const webhook = Schema.decodeUnknownOption(SessionWebhook)(state["github:webhook"]);
  const reduced: Partial<Record<GitHubAppKey, Schema.Json>> = {};

  for (const key of GITHUB_APP_KEYS) {
    const value = state[key];

    if (value === undefined) continue;

    // A key that no longer decodes is dropped rather than passed through: a value this function
    // cannot reduce is exactly the one that may still carry the secret it removes.
    if (key === "github:connected") {
      if (Option.isSome(connected)) {
        // SAFETY: decoded from JSON storage, and every field of the reduced App is JSON.
        reduced[key] = connected.value as Schema.Json;
      }

      continue;
    }

    if (key === "github:webhook") {
      if (Option.isSome(webhook)) {
        // SAFETY: decoded from JSON storage, and every field of the reduced profile is JSON.
        reduced[key] = webhook.value as Schema.Json;
      }

      continue;
    }

    reduced[key] = value;
  }

  return reduced;
}

/** The App state `owner` holds, read in one batched storage call for the RPC that lends it. */
export async function readGitHubAppState(storage: DurableObjectStorage): Promise<GitHubAppState> {
  // Stored App state is JSON (the connect flow writes plain objects and strings); `github.ts`
  // decodes each value with its own schema before use, so this read only carries it.
  const values = await storage.get<Schema.Json>([...GITHUB_APP_KEYS]);
  const state: Partial<Record<GitHubAppKey, Schema.Json>> = {};

  for (const key of GITHUB_APP_KEYS) {
    const value = values.get(key);

    if (value !== undefined) state[key] = value;
  }

  return withoutSecrets(state);
}

/**
 * A short-lived, in-memory copy of `owner`'s App state. A session object builds one
 * (`agent.ts`), and both the GitHub layer and the preview WebSocket tickets that read
 * `github:ingress` share it, so the object holds no copy anywhere else and asks `owner` once per
 * cache window however many reads it makes.
 */
export class BorrowedGitHubState {
  private cached: { at: number; state: GitHubAppState } | undefined;
  private loading: Promise<GitHubAppState> | undefined;

  constructor(
    private readonly load: () => Promise<GitHubAppState>,
    private readonly now: () => number = Date.now,
  ) {}

  /** The App state, refetched from `owner` when the cached copy is older than the TTL. */
  async read(): Promise<GitHubAppState> {
    const cached = this.cached;

    if (cached !== undefined && this.now() - cached.at < BORROWED_GITHUB_TTL_MS)
      return cached.state;

    // Concurrent reads of one object share the request in flight; a failed one is not cached, so
    // the next read asks `owner` again rather than serving a stale or empty App.
    if (this.loading !== undefined) return this.loading;

    return this.reload();
  }

  /** Read the App state now, ignoring the cached copy: a borrowed policy can be revoked at any time. */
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
        // `refresh` may have replaced this request with a newer one; only the current clears it.
        if (this.loading === loading) this.loading = undefined;
      });

    this.loading = loading;

    return loading;
  }
}

/**
 * The slice of storage `github.ts` uses. In role `owner` it is the object's own storage; in role
 * `session` it is `ctx.storage` for whatever this object owns, with the App state served read-only
 * from the borrowed snapshot.
 */
export interface GitHubStore {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  put<T>(entries: Record<string, T>): Promise<void>;
  delete(key: string): Promise<boolean>;
  /**
   * Read a borrowed App state now, ignoring the cache window; absent in role `owner`, whose own
   * settings writes already clear the caches built under its policy.
   */
  readonly refreshBorrowed?: () => Promise<GitHubAppState>;
}

/** A session object's view of GitHub's storage: App state from `owner`, everything else local. */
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

  /** App state belongs to `owner`: a session object has no copy to change. */
  put = async (): Promise<void> => {
    throw new Error(GITHUB_APP_READ_ONLY);
  };

  delete = async (): Promise<boolean> => {
    throw new Error(GITHUB_APP_READ_ONLY);
  };

  /** `owner`'s App state, fetched now rather than from the cache window. */
  readonly refreshBorrowed = () => this.state.refresh();
}

/**
 * The storage `github.ts` gets for this object: `owner`'s own storage unchanged, or a session
 * object's borrowed view. No read happens here; the first GitHub read after the cache expires does
 * the one RPC.
 */
export function githubStore(
  storage: DurableObjectStorage,
  borrowed?: BorrowedGitHubState,
): GitHubStore {
  return borrowed === undefined ? storage : new BorrowedGitHubStore(storage, borrowed);
}
