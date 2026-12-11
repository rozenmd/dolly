import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  defineDoc,
  InboxDoc,
  LiveDoc,
  type ConversationId,
  type Harness,
  type SubmissionId,
} from "@earendil-works/pi-durable";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { REVIEW_WAIT_MS } from "./ci-wait";
import { PullOwner } from "./github";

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
  /** Consecutive evaluations that could not read or deliver this watch. */
  failures?: number;
  /** The current recipient is waiting on the owner, possibly about a different PR. */
  pausedForQuestion?: boolean;
  /** The message already delivered at a rung, and whether its run has ended since. */
  submission?: SubmissionId;
  /**
   * The message this watch delivered to a session hosted in its own object, and the rung it was
   * sent for: that object's conversation is not readable here, so its `submission` receipt is not
   * either, and what the rung waits for is the session's own state (see `askRemote`).
   */
  nudged?: { stage: PullWatchStage; head?: string; at: number };
  /**
   * The opener runs in its own object, so `opener` is its public id: the same discriminator the
   * `pr-owner:` keys carry (a conversation id there is a number, a public id is a string), kept
   * here because this record's `opener` is always text.
   */
  remote?: true;
  /**
   * How many times this watch has been reset to the session rung: a new head, or different problems
   * on the same head. A rung's message carries it, so a reset asks again with a request id of its
   * own while a retry of one rung still dedupes.
   */
  epoch?: number;
};

/** Live watches and the resume point for the bounded scan of existing ownership keys. */
export type PullWatchDocState = {
  watches: Record<string, PullWatchRecord>;
  cursor?: string;
  nextScan?: number;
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

type Pull = Pick<PullWatchRecord, "repository" | "number" | "opener" | "remote">;

type Read = { head: string; problems: string[]; awaitingReview: boolean };

/**
 * A session that lives in its own object: no conversation of this object's to submit to, read a
 * receipt from or check for a question, so a rung is one message (idempotent on its request id)
 * and then the session's own state, asked of the object hosting it.
 */
export type RemoteWatch = {
  /**
   * The opener's parent, resolved from `owner`'s own `child-parent:` and `home:` records: a
   * conversation of this object when it is hosted here, a public id when it lives in an object of
   * its own, undefined when those records name no parent this object can reach (the rung is then
   * skipped, as it is for a missing local parent).
   */
  parent(publicId: string): Promise<RemoteParent | undefined>;
  /** Whether the session `publicId` names can take the message now, read from its own object. */
  available(publicId: string): Promise<"available" | "busy" | "unavailable">;
  /**
   * Deliver the rung's message there: "refused" when the object says it will never take it (a
   * read-only session and automation), which is the rung moving on rather than retrying.
   */
  deliver(
    publicId: string,
    message: { requestId: string; content: string },
  ): Promise<"delivered" | "retry" | "refused">;
};

/** Where a remote opener's parent lives: a conversation here, or a session in its own object. */
export type RemoteParent =
  | { kind: "local"; id: ConversationId }
  | { kind: "remote"; publicId: string };

export const DRAFT_WATCH_INTERVAL = 120_000;

/** What the watch asks the session at `stage`, in the words it has always used. */
const rungMessage = (key: string, stage: PullWatchStage) =>
  `[Draft pull request watch] ${key} is still a draft. ${stage === "parent" ? "The session that opened it could not finish; you are its parent." : "This session opened it."} Read the current PR, checks and trusted review findings. Finish the requested change and verify it before marking it ready with github mark_pull_request_ready. If blocked on an owner decision, raise the specific blocker.`;

/** GitHub reads happen outside Pi transactions. Admission of an input and the receipt for
 * that rung commit together, so a restart never loses or duplicates a delivery. */
export class DraftWatch {
  constructor(
    private readonly harness: Harness,
    private readonly storage: DurableObjectStorage,
    private readonly read: (pull: Pull) => Promise<Read | undefined>,
    private readonly availability: (
      id: ConversationId,
      pull: Pull,
    ) => Promise<"available" | "busy" | "question" | "unavailable">,
    /** Absent in an object that hosts no sessions of its own (a session object never sweeps). */
    private readonly remote?: RemoteWatch,
  ) {}

  async opened(pull: Pull) {
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(PullWatches);
      doc.watches[pullWatchKey(pull.repository, pull.number)] ??= {
        ...pull,
        stage: "session",
        problems: [],
      };
    }, BACKGROUND_CONTEXT);
  }

  async sweep(now: number) {
    const state = await this.harness.snapshot(PullWatches, BACKGROUND_CONTEXT);

    const candidates = Object.values(state?.watches ?? {})
      .sort((a, b) => (a.evaluatedAt ?? 0) - (b.evaluatedAt ?? 0))
      .slice(0, 3);

    // Reserve one slot per pass for old ownership keys, even when live watches are busy.
    // After a complete scan, give closed PRs six hours before checking for reopened drafts.
    if ((state?.nextScan ?? 0) <= now) {
      const entries = await this.storage.list<unknown>({
        prefix: "pr-owner:",
        limit: 1,
        ...(state?.cursor && { startAfter: state.cursor }),
      });

      const entry = entries.entries().next().value;

      if (entry) {
        const [key, value] = entry;
        const split = key.lastIndexOf("#");
        const repository = key.slice("pr-owner:".length, split);
        const number = Number(key.slice(split + 1));
        const opener = Option.getOrUndefined(Schema.decodeUnknownOption(PullOwner)(value));

        if (opener !== undefined && !state?.watches[pullWatchKey(repository, number)]) {
          const candidate: PullWatchRecord = {
            repository,
            number,
            opener: String(opener),
            stage: "session",
            problems: [],
            // The same discriminator the key carries: a conversation id is a number, a session
            // object's public id is a string.
            ...(Schema.is(Schema.String)(opener) && { remote: true as const }),
          };

          // Persist before moving the cursor. A failed first read or eviction must retry
          // on the regular watch interval, not after the next full ownership scan.
          await this.opened(candidate);
          candidates.push(candidate);
        }
      }

      await this.harness.commit(async (tx) => {
        const doc = await tx.doc(PullWatches);

        if (entry) doc.cursor = entry[0];
        else {
          delete doc.cursor;
          doc.nextScan = now + 6 * 3_600_000;
        }
      }, BACKGROUND_CONTEXT);
    }

    for (const pull of candidates) {
      const key = pullWatchKey(pull.repository, pull.number);

      try {
        const read = await this.read(pull);
        await this.evaluate(key, pull, read, now);
      } catch (error) {
        console.warn("draft_watch_evaluate_failed", { key, error: String(error) });
        // A failed read is not proof of closure or readiness. Rotate past it, retry later.
        await this.harness.commit(async (tx) => {
          const watch = (await tx.doc(PullWatches)).watches[key];

          if (!watch) return;
          watch.evaluatedAt = now;
          watch.failures = (watch.failures ?? 0) + 1;
        }, BACKGROUND_CONTEXT);
        continue;
      }

      if (pull.failures)
        await this.harness.commit(async (tx) => {
          const watch = (await tx.doc(PullWatches)).watches[key];

          if (watch) delete watch.failures;
        }, BACKGROUND_CONTEXT);
    }

    const updated = await this.harness.snapshot(PullWatches, BACKGROUND_CONTEXT);

    return Object.keys(updated?.watches ?? {}).length
      ? now + DRAFT_WATCH_INTERVAL
      : Math.max(now + DRAFT_WATCH_INTERVAL, updated?.nextScan ?? 0);
  }

  private async evaluate(key: string, pull: Pull, read: Read | undefined, now: number) {
    const stage = await this.harness.commit(async (tx) => {
      const doc = await tx.doc(PullWatches);

      if (!read) {
        delete doc.watches[key];

        return;
      }

      doc.watches[key] ??= { ...pull, stage: "session", problems: [] };
      // Re-read through the document proxy: on adoption the assignment returns its plain
      // initializer, whose subsequent mutations would not be recorded by the transaction.
      const watch = doc.watches[key];
      const newHead = watch.head !== read.head;

      if (newHead) watch.headSince = now;

      const problems = [
        ...read.problems,
        ...(read.awaitingReview ? ["the automatic review of this head has not posted"] : []),
      ];

      if (newHead || JSON.stringify(problems) !== JSON.stringify(watch.problems)) {
        watch.stage = "session";
        watch.epoch = (watch.epoch ?? 0) + 1;
        delete watch.stuckSince;
        delete watch.submission;
        delete watch.pausedForQuestion;
        delete watch.nudged;
      }

      watch.head = read.head;
      watch.problems = problems;
      watch.evaluatedAt = now;

      if (
        read.awaitingReview &&
        !read.problems.length &&
        now - (watch.headSince ?? now) < REVIEW_WAIT_MS
      )
        return;

      return watch.stage;
    }, BACKGROUND_CONTEXT);

    if (!stage || stage === "owner") return;

    // A session hosted in its own object is asked through that object, on either rung: its own
    // object when it opened the pull request, and its parent's object when the parent is itself
    // hosted, resolved from `owner`'s `child-parent:` and `home:` records. A parent those records
    // do not name is skipped, exactly as a missing local parent is.
    if (this.remote && pull.remote === true) {
      if (stage === "session") return this.askRemote(key, now, "session", pull.opener);

      const parent = await this.remote.parent(pull.opener);

      if (parent === undefined) {
        await this.advance(key, stage, now);

        return;
      }

      if (parent.kind === "remote") return this.askRemote(key, now, stage, parent.publicId);

      return this.askLocal(key, pull, stage, parent.id, now);
    }

    // SAFETY: opener comes from the durable pr-owner key, written with the conversation id.
    const opener = Number(pull.opener) as ConversationId;

    const target =
      stage === "session"
        ? opener
        : await this.harness.commit(
            async (tx) => (await tx.conversation(opener))?.owner?.conversationId,
            BACKGROUND_CONTEXT,
          );

    return this.askLocal(key, pull, stage, target, now);
  }

  /**
   * One rung for a session of this object: the message is admitted in the transaction that records
   * its receipt, so a restart neither loses nor duplicates it, and the rung moves up once that run
   * has ended with the same signature.
   */
  private async askLocal(
    key: string,
    pull: Pull,
    stage: PullWatchStage,
    target: ConversationId | undefined,
    now: number,
  ) {
    const conversation = target && (await this.harness.conversation(target, BACKGROUND_CONTEXT));
    const available = conversation ? await this.availability(conversation.id, pull) : "unavailable";

    await this.harness.commit(async (tx) => {
      const watch = (await tx.doc(PullWatches)).watches[key];

      if (!watch || watch.stage !== stage || watch.evaluatedAt !== now) return;

      if (available === "question") {
        watch.pausedForQuestion = true;

        return;
      }

      delete watch.pausedForQuestion;

      if (available === "busy") return;

      if (conversation && available === "available") {
        const live = await tx.doc(LiveDoc, conversation.id);
        const inbox = await tx.doc(InboxDoc, conversation.id);

        if (live.run || inbox.items.length) return;

        if (!watch.submission) {
          watch.submission = await conversation.submit(tx, {
            type: "input",
            content: rungMessage(key, stage),
          });

          return;
        }

        const receipt = await tx.submission(watch.submission);

        if (receipt?.status === "queued" || receipt?.status === "placed") return;
      }

      delete watch.submission;
      watch.stage = stage === "session" ? "parent" : "owner";

      if (watch.stage === "owner") watch.stuckSince = now;
    }, BACKGROUND_CONTEXT);
  }

  /**
   * One rung for a session hosted in its own object: its conversation, its live run and its receipt
   * are not readable here, so the rung is one message (deduped by its request id there) and then the
   * session's own state. A run that ended — or an object that is gone — moves the rung up, exactly
   * as a receipt that is no longer queued does for a session of this object. `stage` is the rung the
   * message is for, and `publicId` the session it goes to: the opener at the session rung, and the
   * parent at the parent rung, whether that parent is this session's or another object's.
   */
  private async askRemote(
    key: string,
    now: number,
    stage: "session" | "parent",
    publicId: string,
  ) {
    const remote = this.remote;

    if (!remote) return;

    const state = await this.harness.snapshot(PullWatches, BACKGROUND_CONTEXT);
    const watch = state?.watches[key];

    if (!watch || watch.stage !== stage || watch.evaluatedAt !== now) return;

    const available = await remote.available(publicId);

    // Asked once inside one run of the rung: wait for what it does with it.
    if (available === "busy") return;

    if (available === "available" && watch.nudged === undefined) {
      const delivered = await remote.deliver(publicId, {
        requestId: `draft-watch:${key}:${stage}:${watch.epoch ?? 0}:${watch.head ?? "none"}`,
        content: rungMessage(key, stage),
      });

      // Its object could not take it: leave the watch unasked, so the next pass tries again.
      if (delivered === "retry") return;

      // It never will (a read-only session and automation): escalate rather than ask forever.
      if (delivered === "refused") return this.advance(key, stage, now);

      await this.harness.commit(async (tx) => {
        const current = (await tx.doc(PullWatches)).watches[key];

        if (!current || current.stage !== stage || current.evaluatedAt !== now) return;

        current.nudged = {
          stage,
          ...(current.head !== undefined && { head: current.head }),
          at: now,
        };
      }, BACKGROUND_CONTEXT);

      return;
    }

    await this.advance(key, stage, now);
  }

  /** Move a watch up one rung, unless a newer evaluation or another rung got there first. */
  private advance(key: string, stage: PullWatchStage, now: number) {
    return this.harness.commit(async (tx) => {
      const watch = (await tx.doc(PullWatches)).watches[key];

      if (!watch || watch.stage !== stage || watch.evaluatedAt !== now) return;

      delete watch.nudged;
      delete watch.submission;
      delete watch.pausedForQuestion;
      watch.stage = stage === "session" ? "parent" : "owner";

      if (watch.stage === "owner") watch.stuckSince = now;
    }, BACKGROUND_CONTEXT);
  }
}

/** The one line the owner is shown for a watch that reached the terminal rung. */
export function stuckReason(state: PullWatchState) {
  return state.problems.length === 0
    ? "nothing blocks it but nobody marked it ready"
    : state.problems.join("; ");
}

/**
 * The watches at stage "owner": the pull requests that must be shown to the owner as stuck.
 * The owner Feed renders these even if the opening session has been archived.
 */
export async function stuckPulls(
  harness: Harness,
  context: Context = BACKGROUND_CONTEXT,
): Promise<readonly PullWatchState[]> {
  const state = await harness.snapshot(PullWatches, context);

  return Object.values(state?.watches ?? {})
    .filter(
      (watch) => watch.stage === "owner" || watch.pausedForQuestion || (watch.failures ?? 0) >= 3,
    )
    .map((watch) => {
      const shown: PullWatchState = {
        repository: watch.repository,
        number: watch.number,
        opener: watch.opener,
        stage: "owner",
        problems:
          (watch.failures ?? 0) >= 3
            ? [
                "Dolly could not verify this draft after repeated attempts. Check its current state and repository access.",
              ]
            : watch.pausedForQuestion
              ? [
                  `The ${watch.stage === "parent" ? "parent" : "opening"} session is waiting for your answer before it can follow up on this draft.`,
                  ...watch.problems,
                ]
              : watch.problems,
      };

      if (watch.head !== undefined) shown.head = watch.head;

      if (watch.stuckSince !== undefined) shown.stuckSince = watch.stuckSince;

      return shown;
    });
}
