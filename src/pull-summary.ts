import { sessionAttention } from "./attention";
import { redact } from "./diagnostics";
import type { PullRequestSummary, SavedSession } from "./session-contracts";

export type PullRef = { repository: string; number: number };

export type CachedPullSummary = {
  summary: PullRequestSummary;
  checked: number;
  ready?: { head: string; since: number };
};

export const READY_FRESH_MS = 5 * 60_000;

export function pullSummaryKey(pull: PullRef) {
  return `pull-summary:${pull.repository.toLowerCase()}#${pull.number}`;
}

export function pullReadySince(cached: CachedPullSummary | undefined, now: number) {
  return cached?.ready && cached.checked > 0 && now - cached.checked <= READY_FRESH_MS
    ? cached.ready.since
    : undefined;
}

export function pullReadyDeadline(cached: CachedPullSummary | undefined, now: number) {
  if (!cached?.ready || cached.checked <= 0) return undefined;
  const deadline = cached.checked + READY_FRESH_MS;

  return deadline > now ? deadline : undefined;
}

export type PullRow = {

  summary?: PullRequestSummary | undefined;
                                                                                    
  readySince?: number | undefined;
                                                                                         
  expiresAt?: number | undefined;
};

export function pullRow(input: {
                                                                                        
  namesPull: boolean;
                                                                             
  cached?: CachedPullSummary | undefined;
                                                                                              
  now: number;
                                                                                             
  created: boolean;
                                                                                                  
  waitingOn?: string | undefined;
                                                                                     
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

export type RowPullRef = { repository: string; number: number };

export type RowPull = { claimed: boolean } & Pick<PullRow, "summary" | "readySince">;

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

  const attention = carried?.reason === "pr_ready" ? undefined : carried;

  const badge =
    attention ?? sessionAttention({ running: false, pullReadySince: pull.readySince, seenAt });

  return {
    ...rest,
    ...(pullRequest !== undefined && { pullRequest }),
    ...(badge !== undefined && { attention: badge }),
  };
}
