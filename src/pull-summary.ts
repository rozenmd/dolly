import { sessionAttention } from "./attention";
import type { PullRequestSummary, SavedSession } from "./session-contracts";

/** What a pull summary cache entry is keyed by, and what the list needs to find it again. */
export type PullRef = { repository: string; number: number };

/**
 * A pull request's cached summary. `ready` is set while it is ready to merge (attention.ts):
 * `since` is when a read first found it ready on `head`, so a new head starts over.
 */
export type CachedPullSummary = {
  summary: PullRequestSummary;
  checked: number;
  ready?: { head: string; since: number };
};

/** What one GitHub read of a pull request adds to a session's `pullRequest` (session-contracts). */
export type { PullRequestSummary } from "./session-contracts";

/** The pull request a row names: the reference a session records when it opens one. */
export type RowPullRequest = NonNullable<SavedSession["pullRequest"]>;

/** How old a pull request's last successful read may be for the sidebar to call it ready. */
export const READY_FRESH_MS = 5 * 60_000;

/** Where one pull request's cached summary lives (agent.ts refreshes it, the list reads it). */
export function pullSummaryKey(pull: PullRef) {
  return `pull-summary:${pull.repository.toLowerCase()}#${pull.number}`;
}

/**
 * When a cached read first found the pull request ready, while that read is still fresh: only a
 * recent, successful read says it is ready, so a webhook marking the entry stale (checked: 0), a
 * failed refresh leaving it stale, or a new head drops it. `undefined` otherwise.
 */
export function pullReadySince(cached: CachedPullSummary | undefined, now: number) {
  return cached?.ready && cached.checked > 0 && now - cached.checked <= READY_FRESH_MS
    ? cached.ready.since
    : undefined;
}

/**
 * When a row built from this cached read stops being trusted, so it must be rebuilt (its
 * `pr_ready` attention may no longer stand). `undefined` when no fresh ready read applies, and
 * once the cutoff has passed: the row rebuilding now is the last rebuild until a refresh writes.
 */
export function pullReadyDeadline(cached: CachedPullSummary | undefined, now: number) {
  if (!cached?.ready || cached.checked <= 0) return undefined;
  const deadline = cached.checked + READY_FRESH_MS;

  return deadline > now ? deadline : undefined;
}

/**
 * What a row's pull request contributes to it, from the ref and the cached GitHub read: the ref
 * with the read merged over it, the instant a `pr_ready` badge is due, and when that badge stops
 * being trusted.
 */
export type PullRow = {
  /** The row's `pullRequest`, or undefined when the row names none. */
  pullRequest?: RowPullRequest | undefined;
  /** When a fresh read first found it ready, for the row's `pr_ready` attention. */
  readySince?: number | undefined;
  /** When that readiness expires (`pullReadyDeadline`), for the list's rebuild clock. */
  expiresAt?: number | undefined;
};

/**
 * The pull-request half of a sidebar row: the cached GitHub read merged over the reference the
 * session shows, whether a `pr_ready` badge is due, and when the badge's read stops being trusted.
 *
 * One function for every path that builds a row — `buildSessionRow` for a session in `owner`, the
 * list's remote-row merge and `owner`'s row route for a session in its own object — so the three
 * cannot describe different pull states from the same cached read. It is pure: the caller reads
 * the cache (`pullSummaryKey`) and passes the one clock its build uses.
 *
 * The badge is only for a pull request the session itself opened (`created`), only once it no
 * longer waits on CI or another session (`waitingOn` is "owner" or "schedule"), and never while
 * it runs: its run may still settle the pull request. Whether the owner has already seen it is
 * the caller's comparison (`rowWithPull`, `sessionAttention`), because a remote row's `seenAt`
 * comes from the facts its object pushed.
 */
export function pullRow(input: {
  /** The pull request the row names (the one it opened, or one its transcript found). */
  pull?: RowPullRequest | undefined;
  /** The cached read `owner` stores, or undefined when none was read yet. */
  cached?: CachedPullSummary | undefined;
  /** The build's one clock: freshness is decided against it, so one build cannot disagree. */
  now: number;
  /** Whether this is the pull request the session opened: only that one earns `pr_ready`. */
  created: boolean;
  /** What the session waits on now; only `owner`/`schedule` mean it no longer waits on the PR. */
  waitingOn?: string | undefined;
  /** A running session shows no badge: its run may still settle the pull request. */
  running: boolean;
}): PullRow {
  const { pull, cached } = input;

  const readySince =
    input.created &&
    !input.running &&
    (input.waitingOn === "owner" || input.waitingOn === "schedule")
      ? pullReadySince(cached, input.now)
      : undefined;

  const expiresAt = pull !== undefined ? pullReadyDeadline(cached, input.now) : undefined;

  const pullRequest: RowPullRequest | undefined =
    pull === undefined ? undefined : cached === undefined ? pull : { ...pull, ...cached.summary };

  return {
    ...(pullRequest !== undefined && { pullRequest }),
    ...(readySince !== undefined && { readySince }),
    ...(expiresAt !== undefined && { expiresAt }),
  };
}

/**
 * What `owner` answers a session object's `OwnerServices.rowPull` (owner-services.ts): the row's
 * pull request with the cached GitHub read merged in, and the instant a fresh read found it ready.
 * The object applies the answer to the row it built from its own conversation, so its route shows
 * the same pull state the list does; it compares `readySince` with its own `seenAt`.
 */
export type RowPull = Pick<PullRow, "pullRequest" | "readySince">;

/**
 * A row with what its pull request contributes to it: the merged `pullRequest`, and the
 * `pr_ready` badge the answer earns when the owner has not seen it. A `failed` or `question`
 * badge the row already carries outranks it and is kept (attention.ts).
 */
export function rowWithPull(row: SavedSession, pull: RowPull, seenAt: number): SavedSession {
  const { attention: carried, pullRequest: _pullRequest, ...rest } = row;

  // Only `pr_ready` is this function's to recompute: any other reason came from the session's own
  // state and stands as it was. (A row built from facts never carries a stale `pr_ready`; a row
  // served from a cache might, and the fresh read decides it again.)
  const attention = carried?.reason === "pr_ready" ? undefined : carried;

  const badge =
    attention ?? sessionAttention({ running: false, pullReadySince: pull.readySince, seenAt });

  return {
    ...rest,
    ...(pull.pullRequest !== undefined && { pullRequest: pull.pullRequest }),
    ...(badge !== undefined && { attention: badge }),
  };
}
