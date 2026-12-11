import { sessionAttention } from "./attention";
import { redact } from "./diagnostics";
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

/** What a row's pull request contributes to it, from the cached GitHub read. */
export type PullRow = {
  /**
   * The cached read's summary fields, to merge over the row's own reference. The reference itself
   * is always the row's: a cached read never replaces, drops or swaps it.
   */
  summary?: PullRequestSummary | undefined;
  /** When a fresh read first found it ready, for the row's `pr_ready` attention. */
  readySince?: number | undefined;
  /** When that readiness expires (`pullReadyDeadline`), for the list's rebuild clock. */
  expiresAt?: number | undefined;
};

/**
 * The pull-request half of a sidebar row: the cached GitHub read's summary fields, whether a
 * `pr_ready` badge is due, and when the badge's read stops being trusted.
 *
 * One function for every path that builds a row — `buildSessionRow` for a session in `owner`, the
 * list's remote-row merge and `owner`'s row route for a session in its own object — so the paths
 * cannot describe different pull states from the same cached read. It is pure: the caller reads the
 * cache (`pullSummaryKey`) and passes the one clock its build uses.
 *
 * The badge is only for a pull request the session itself opened (`created`), only once it no
 * longer waits on CI or another session (`waitingOn` is "owner" or "schedule"), and never while
 * it runs: its run may still settle the pull request. Whether the owner has already seen it is
 * the caller's comparison (`rowWithPull`, `sessionAttention`), because a remote row's `seenAt`
 * comes from the facts its object pushed.
 */
export function pullRow(input: {
  /** Whether the row names a pull request at all: with none there is nothing to add. */
  namesPull: boolean;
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
  const { cached, namesPull } = input;

  const readySince =
    input.created &&
    !input.running &&
    (input.waitingOn === "owner" || input.waitingOn === "schedule")
      ? pullReadySince(cached, input.now)
      : undefined;

  const expiresAt = namesPull ? pullReadyDeadline(cached, input.now) : undefined;

  return {
    ...(namesPull && cached !== undefined && { summary: cached.summary }),
    ...(readySince !== undefined && { readySince }),
    ...(expiresAt !== undefined && { expiresAt }),
  };
}

/**
 * What a session object sends `owner` with its row request: the pull request the row it just built
 * names. `owner` keys its own `pr-owner:` and `pull-summary:` records by the same repository and
 * number, so a route can never be answered from a different pull request's cached read.
 */
export type RowPullRef = { repository: string; number: number };

/**
 * What `owner` answers a session object's `OwnerServices.rowPull` (owner-services.ts): whether its
 * own `pr-owner:` record claims the ref the route asked about, and, when it does, the cached GitHub
 * read's summary fields and the instant a fresh read found it ready. The object compares
 * `readySince` with its own `seenAt`.
 *
 * `claimed` is the ownership gate the list applies (`sessionFacts` drops a pushed ref no record
 * claims): `false` means this session's row must not show the reference at all — no record yet, or
 * another session's — exactly as the list would not. `true` keeps the reference the route built
 * (never the stored facts' one) and merges the summary over it, so a claimed ref shows even before
 * the facts push that names it lands.
 */
export type RowPull = { claimed: boolean } & Pick<PullRow, "summary" | "readySince">;

/** The row's reference with a cached summary applied; the reference's own fields never move. */
function withSummary(
  live: NonNullable<SavedSession["pullRequest"]>,
  summary: PullRequestSummary,
): NonNullable<SavedSession["pullRequest"]> {
  return {
    ...live,
    state: summary.state,
    ...(summary.title !== undefined && { title: summary.title }),
    ...(summary.additions !== undefined && { additions: summary.additions }),
    ...(summary.deletions !== undefined && { deletions: summary.deletions }),
    ...(summary.changedFiles !== undefined && { changedFiles: summary.changedFiles }),
  };
}

/**
 * A row with what its pull request contributes to it: the summary fields merged over the row's own
 * reference, and the `pr_ready` badge the answer earns when the owner has not seen it. A `failed`
 * or `question` badge the row already carries outranks it and is kept (attention.ts).
 *
 * The reference is always the row's own: never the stored facts' one, never another pull request's.
 * An unclaimed reference (`pull.claimed` false) is dropped rather than shown without a summary,
 * because the list drops it too (`sessionFacts`): a route must not show a pull request the list
 * would not, or the two would disagree for exactly the refs `owner` refused. A claimed one keeps
 * its own fields exactly — the summary only adds state/title/diff, it cannot replace, drop or swap
 * them. `secrets` masks the cached GitHub title the way the push that carried the row was masked,
 * so a secret in a PR title cannot reach the browser through the merge.
 */
export function rowWithPull(
  row: SavedSession,
  pull: RowPull,
  seenAt: number,
  secrets: readonly string[] = [],
): SavedSession {
  const { attention: carried, pullRequest: live, ...rest } = row;

  const pullRequest =
    live === undefined || !pull.claimed
      ? undefined
      : pull.summary === undefined
        ? live
        : withSummary(live, {
            ...pull.summary,
            ...(pull.summary.title !== undefined && {
              title: redact(pull.summary.title, secrets),
            }),
          });

  // Only `pr_ready` is this function's to recompute: any other reason came from the session's own
  // state and stands as it was. A pushed `pr_ready` is stripped at intake (`Agent.sessionFacts`);
  // a value stored before that stripping existed may still carry one, and the fresh read decides
  // again rather than keeping it.
  const attention = carried?.reason === "pr_ready" ? undefined : carried;

  const badge =
    attention ?? sessionAttention({ running: false, pullReadySince: pull.readySince, seenAt });

  return {
    ...rest,
    ...(pullRequest !== undefined && { pullRequest }),
    ...(badge !== undefined && { attention: badge }),
  };
}
