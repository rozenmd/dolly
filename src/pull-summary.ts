import type { PullRequestSummary } from "./session-contracts";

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
