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

export type PullWatchStage = "session" | "parent" | "owner";

export type PullWatchState = {
  repository: string;
  number: number;
                                                  
  opener: string;
  stage: PullWatchStage;
                                           
  head?: string;
                                                                      
  problems: readonly string[];
                                                                                
  stuckSince?: number;
};

export type PullWatchRecord = {
  repository: string;
  number: number;
  opener: string;
  stage: PullWatchStage;
  head?: string;
                                                                                   
  problems: string[];
  stuckSince?: number;
                                                                                       
  headSince?: number;
                                                                                       
  evaluatedAt?: number;
                                                                           
  failures?: number;
                                                                                      
  pausedForQuestion?: boolean;
                                                                                      
  submission?: SubmissionId;

  nudged?: { stage: PullWatchStage; head?: string; at: number };

  remote?: true;

  epoch?: number;
};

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

export const pullWatchKey = (repository: string, number: number) =>
  `${repository.toLowerCase()}#${number}`;

type Pull = Pick<PullWatchRecord, "repository" | "number" | "opener" | "remote">;

type Read = { head: string; problems: string[]; awaitingReview: boolean };

export type RemoteWatch = {

  parent(publicId: string): Promise<RemoteParent | undefined>;
                                                                                                 
  available(publicId: string): Promise<"available" | "busy" | "unavailable">;

  deliver(
    publicId: string,
    message: { requestId: string; content: string },
  ): Promise<"delivered" | "retry" | "refused">;
};

export type RemoteParent =
  | { kind: "local"; id: ConversationId }
  | { kind: "remote"; publicId: string };

export const DRAFT_WATCH_INTERVAL = 120_000;

const rungMessage = (key: string, stage: PullWatchStage) =>
  `[Draft pull request watch] ${key} is still a draft. ${stage === "parent" ? "The session that opened it could not finish; you are its parent." : "This session opened it."} Read the current PR, checks and trusted review findings. Finish the requested change and verify it before marking it ready with github mark_pull_request_ready. If blocked on an owner decision, raise the specific blocker.`;

export class DraftWatch {
  constructor(
    private readonly harness: Harness,
    private readonly storage: DurableObjectStorage,
    private readonly read: (pull: Pull) => Promise<Read | undefined>,
    private readonly availability: (
      id: ConversationId,
      pull: Pull,
    ) => Promise<"available" | "busy" | "question" | "unavailable">,
                                                                                                 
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

            ...(Schema.is(Schema.String)(opener) && { remote: true as const }),
          };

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

  private async askRemote(key: string, now: number, stage: "session" | "parent", publicId: string) {
    const remote = this.remote;

    if (!remote) return;

    const state = await this.harness.snapshot(PullWatches, BACKGROUND_CONTEXT);
    const watch = state?.watches[key];

    if (!watch || watch.stage !== stage || watch.evaluatedAt !== now) return;

    const available = await remote.available(publicId);

    if (available === "busy") return;

    if (available === "available" && watch.nudged === undefined) {
      const delivered = await remote.deliver(publicId, {
        requestId: `draft-watch:${key}:${stage}:${watch.epoch ?? 0}:${watch.head ?? "none"}`,
        content: rungMessage(key, stage),
      });

      if (delivered === "retry") return;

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

export function stuckReason(state: PullWatchState) {
  return state.problems.length === 0
    ? "nothing blocks it but nobody marked it ready"
    : state.problems.join("; ");
}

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
