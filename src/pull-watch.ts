import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineDoc, type Harness } from "@earendil-works/pi-durable";

/**
 * A durable watch on a draft pull request a session opened, independent of any session's single
 * wait slot (ci-wait.ts). A draft may sit unfinished, its session's wait may have been replaced or
 * already delivered, and the automatic review has its own loop: this watch keeps someone acting on
 * it until it is marked ready, and when nobody will, it stops acting and records the pull request
 * as stuck so the owner is shown it. It never marks a pull request ready itself: that stays the
 * session's (or its parent's) act, with github mark_pull_request_ready's own gate.
 *
 * One record per pull request, in one session-scoped document. A record is created when a session
 * opens a pull request (agent.ts), or adopted by the periodic sweep for an existing `pr-owner`
 * entry whose pull request is still an open draft. It is deleted as soon as the pull request is no
 * longer an open draft: merged, closed, or marked ready by whoever got there first.
 *
 * The watch acts once per (stage, signature), where the signature is the head sha plus the gate's
 * sorted problems ("" when the gate passes). The ladder is `session` -> `parent` -> `owner`: at
 * each rung the session is asked once; when its run ends with the same signature and nothing in
 * flight, the watch moves up. A changed signature (a new head, or different problems) resets it to
 * the session. A session with an open ask_owner question has raised it to the owner already, so
 * the watch stays quiet at its rung until that question is answered.
 */

/** The rung a draft pull request's watch has reached. */
export type PullWatchStage = "session" | "parent" | "owner";

/** One draft pull request's watch, as the owner view reads it. */
export type PullWatchState = {
  repository: string;
  number: number;
  /** The session that opened the pull request. */
  opener: string;
  stage: PullWatchStage;
  /** The head the last evaluation read. */
  head?: string;
  /** The gate's problems on that head; empty when the gate passes. */
  problems: readonly string[];
  /** Set when stage is "owner": when nobody could be found to mark it ready. */
  stuckSince?: number;
};

/** What the watch remembers beyond what the owner view shows. */
export type PullWatchRecord = {
  repository: string;
  number: number;
  opener: string;
  stage: PullWatchStage;
  head?: string;
  /** Mutable in the document: the public PullWatchState exposes it as readonly. */
  problems: string[];
  stuckSince?: number;
  /** When the current head was first seen, for the automatic review's grace period. */
  headSince?: number;
  /** When the watch last read the pull request, for the sweep's oldest-first order. */
  evaluatedAt?: number;
  /** The message already delivered at a rung, and whether its run has ended since. */
  delivered?: Partial<
    Record<"session" | "parent", { signature: string; at: number; ended: boolean }>
  >;
  /** A session at the current rung whose run failed: it is unavailable, so the watch moves up. */
  failed?: string;
};

/** One watch document: every live watch plus when owner entries without one were last checked. */
export type PullWatchDocState = {
  watches: Record<string, PullWatchRecord>;
  /** `pr-owner` entries with no watch whose pull request was read, and when. */
  checked?: Record<string, number>;
};

export const PullWatches = defineDoc<PullWatchDocState>({
  kind: "app.pull-watches",
  version: 1,
  scope: "session",
  initial: () => ({ watches: {} }),
  checkpointWhen: () => false,
});

/** A pull request's key in the watch document: lowercased repository and its number. */
export const pullWatchKey = (repository: string, number: number) =>
  `${repository.toLowerCase()}#${number}`;

/** The one line the owner is shown for a watch that reached the terminal rung. */
export function stuckReason(state: PullWatchState) {
  const what =
    state.problems.length === 0
      ? "nothing blocks it but nobody marked it ready"
      : state.problems.join("; ");

  return `Draft pull request ${state.repository}#${state.number} is stuck: ${what}`;
}

/**
 * The watches at stage "owner": the pull requests that must be shown to the owner as stuck.
 * W3 renders them; nothing here writes to the owner.
 */
export async function stuckPulls(
  harness: Harness,
  context: Context = BACKGROUND_CONTEXT,
): Promise<readonly PullWatchState[]> {
  const state = await harness.snapshot(PullWatches, context);

  return Object.values(state?.watches ?? {})
    .filter((watch) => watch.stage === "owner")
    .map((watch) => {
      const shown: PullWatchState = {
        repository: watch.repository,
        number: watch.number,
        opener: watch.opener,
        stage: watch.stage,
        problems: watch.problems,
      };

      if (watch.head !== undefined) shown.head = watch.head;

      if (watch.stuckSince !== undefined) shown.stuckSince = watch.stuckSince;

      return shown;
    });
}
