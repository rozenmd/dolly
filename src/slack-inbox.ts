import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ImageContent } from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  defineDoc,
  defineTask,
  type ConversationId,
  type EntryId,
  type Harness,
  type NextTaskState,
  type SettledSubmissionRecord,
  type TaskId,
  type Tx,
} from "@earendil-works/pi-durable";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import type { ChiefRecord } from "./chief";
import { exceptionDetails } from "./diagnostics";
import { attempt, OperationError } from "./operations";
import { MAX_SLACK_BYTES } from "./slack-events";
import {
  pruneSlackChief,
  SLACK_ENTRY_KIND,
  SLACK_SENDER_RULE,
  SLACK_THREAD_QUIET_MS,
  SlackChiefThreads,
  slackSenderRule,
  type SlackEntryData,
  type SlackSenderDecision,
} from "./slack-chief";
import { slackChiefText } from "./slack-message";
import { slackChunks, SlackDelivery } from "./slack-events";

export const SlackThreads = defineDoc<{
  threads: Record<string, { id: ConversationId; events: Record<string, TaskId<null>> }>;
}>({
  kind: "app.slack-threads",
  version: 1,
  scope: "session",
  initial: () => ({ threads: {} }),
  checkpointWhen: () => false,
});

export type SlackPrepared = {
  content: string | ({ type: "text"; text: string } | ImageContent)[];
                                                                                 
  entry: SlackEntryData;
};

type Posting =
  | { phase: "claim"; text: string; answer: string }
  | { phase: "reply"; chunks: string[]; sent: number; attempts: number };

type Checkpoint =
  | { phase: "acknowledge" }
  | { phase: "prepare" }
  | { phase: "deliver"; content: SlackPrepared["content"]; entry: SlackEntryData }
  | Posting
  | { phase: "done" };

export interface SlackHost {
                                                                                             
  prepare(input: SlackDelivery): Effect.Effect<SlackPrepared, OperationError>;
                                                          
  post(thread: SlackThread, text: string): Effect.Effect<void, OperationError>;
                                                                                                    
  reply(thread: SlackThread, text: string): Effect.Effect<void, OperationError>;
                                                                                                   
  enabled(): Effect.Effect<boolean, OperationError>;
                                                                                   
  working(message: SlackMessage, on: boolean): Effect.Effect<void, OperationError>;
}

const bestEffort = (event: string, effect: Effect.Effect<void, OperationError>) =>
  effect.pipe(
    Effect.catchTag("OperationError", (error) =>
      Effect.logWarning({ event, error: exceptionDetails(error), details: error.details }),
    ),
  );

export type SlackThread = { channel: string; threadTs: string };

export type SlackMessage = { channel: string; ts: string };

async function answerText(tx: Tx, settled: SettledSubmissionRecord) {
  if (settled.status === "unanswered" || settled.type !== "input")
    return "Run failed: the request ended without an answer.";

  return entryAnswer(tx, settled.answer);
}

async function entryAnswer(tx: Tx, answer: EntryId) {
  const entry = await tx.entry(AssistantEntry, answer);
  const messages = (entry?.model ?? []).filter((message) => message.role === "assistant");
  const last = messages.at(-1);

  const text = (last?.content ?? [])
    .flatMap((part) => (part.type === "text" ? [part.text] : []))
    .join("\n")
    .trim();

  const failure = last?.stopReason === "error" ? last.errorMessage : undefined;

  return failure ? `Run failed: ${failure}` : text;
}

const MAX_REPLY_ATTEMPTS = 4;

async function claim(tx: Tx, thread: SlackThread, answer: string, text: string, now: number) {
  const state = await tx.doc(SlackChiefThreads);
  const key = slackThreadKey(thread.channel, thread.threadTs);
  const claimKey = `${answer}:${key}`;

  if (state.replied[claimKey] !== undefined) return undefined;

  state.replied[claimKey] = now;
  state.threads[key] = { ...thread, at: now };

  return text.trim() ? slackChunks(text) : undefined;
}

type ReplyCheckpoint = Extract<Posting, { phase: "reply" }>;

const postStep = (host: Pick<SlackHost, "post">, thread: SlackThread, at: ReplyCheckpoint) =>
  Effect.gen(function* () {
    const chunk = at.chunks[at.sent];

    const result =
      chunk === undefined
        ? Result.succeed(undefined)
        : yield* host.post(thread, chunk).pipe(Effect.result);

    if (Result.isSuccess(result))
      return at.sent + 1 < at.chunks.length
        ? { kind: "next" as const, checkpoint: { ...at, sent: at.sent + 1, attempts: 0 } }
        : { kind: "done" as const };

    yield* Effect.logError({
      event: "slack_reply_failed",
      error: exceptionDetails(result.failure),
      details: result.failure.details,
    });

    if (at.attempts >= MAX_REPLY_ATTEMPTS)
      return { kind: "failed" as const, message: result.failure.message };

    return {
      kind: "retry" as const,
      at: Date.now() + 2 ** at.attempts * 5000,
      checkpoint: { ...at, attempts: at.attempts + 1 },
    };
  });

type Step = Effect.Success<ReturnType<typeof postStep>>;

function afterStep(step: Exclude<Step, { kind: "retry" }>): NextTaskState<ReplyCheckpoint, null> {
  switch (step.kind) {
    case "next":
      return { status: "running", checkpoint: step.checkpoint };

    case "done":
      return { status: "terminal", outcome: { status: "completed", result: null } };

    case "failed":
      return {
        status: "terminal",
        outcome: { status: "failed", error: { message: step.message } },
      };
  }
}

export function slackDelivery(host: Omit<SlackHost, "enabled" | "reply">) {
  return defineTask<SlackDelivery, Checkpoint, null>({
    name: "app.slack-chief-delivery",
    version: 1,
    initial: () => ({ phase: "acknowledge" }),
    phases: {
      acknowledge: (task, runtime, context) =>
        Effect.runPromise(
          Effect.gen(function* () {
            yield* bestEffort("slack_working_failed", host.working(task.input, true));
            yield* attempt("slack.acknowledged", () =>
              runtime.commit(
                () => ({ status: "running", checkpoint: { phase: "prepare" } }),
                context,
              ),
            );
          }),
          { signal: context.abortSignal },
        ),
      prepare: (task, runtime, context) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const prepared = yield* host.prepare(task.input).pipe(
              Effect.catchTag("OperationError", (error) =>
                Effect.logError({
                  event: "slack_prepare_failed",
                  error: exceptionDetails(error),
                }).pipe(Effect.as(fallbackPrepared(task.input))),
              ),
            );

            yield* attempt("slack.prepared", () =>
              runtime.commit(
                () => ({
                  status: "running",
                  checkpoint: {
                    phase: "deliver",
                    content: prepared.content,
                    entry: prepared.entry,
                  },
                }),
                context,
              ),
            );
          }),
          { signal: context.abortSignal },
        ),
      deliver: (task, runtime, context) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const conversation = yield* attempt("slack.conversation", () =>
              runtime.conversation(task.conversationId, context),
            );

            if (!conversation) return yield* Effect.die("Chief conversation missing");

            const { content, entry } = task.state.checkpoint;

            const submission = yield* attempt("slack.submit", () =>
              conversation.submit(
                {
                  type: "input",
                  content,
                  requestId: `slack:${task.input.channel}:${task.input.ts}`,
                                                                                        
                  whenBusy: "steer",
                  entry: { kind: SLACK_ENTRY_KIND, data: entry },
                },
                context,
              ),
            );

            const settled = yield* attempt("slack.wait", () => submission.wait(context));

            yield* attempt("slack.checkpoint", () =>
              runtime.commit(
                async (tx) => ({
                  status: "running",
                  checkpoint: {
                    phase: "claim",
                    text: await answerText(tx, settled),
                    answer:
                      settled.status === "done" && settled.type === "input"
                        ? String(settled.answer)
                        : `unanswered:${settled.id}`,
                  },
                }),
                context,
              ),
            );
          }),
          { signal: context.abortSignal },
        ),
      claim: (task, runtime, context) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const { text, answer } = task.state.checkpoint;

            yield* attempt("slack.claim", () =>
              runtime.commit(async (tx) => {

                if (!text.trim())
                  return {
                    status: "terminal",
                    outcome: { status: "completed", result: null },
                  } as const;

                const claimed = await claim(tx, task.input, answer, text, Date.now());

                return claimed
                  ? {
                      status: "running",
                      checkpoint: { phase: "reply", chunks: claimed, sent: 0, attempts: 0 },
                    }
                  : { status: "running", checkpoint: { phase: "done" } };
              }, context),
            );
          }),
          { signal: context.abortSignal },
        ),
      reply: (task, runtime, context) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const step = yield* postStep(host, task.input, task.state.checkpoint);

            if (step.kind === "retry")
              return yield* attempt("slack.retry", () =>
                runtime.sleepUntil(step.at, step.checkpoint, context),
              );

            if (step.kind !== "next")
              yield* bestEffort("slack_working_failed", host.working(task.input, false));

            yield* attempt("slack.posted", () => runtime.commit(() => afterStep(step), context));
          }),
          { signal: context.abortSignal },
        ),
                                                                                    
      done: (task, runtime, context) =>
        Effect.runPromise(
          Effect.gen(function* () {
            yield* bestEffort("slack_working_failed", host.working(task.input, false));
            yield* attempt("slack.done", () =>
              runtime.commit(
                () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
                context,
              ),
            );
          }),
          { signal: context.abortSignal },
        ),
    },
    abort: (_, runtime, context) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });
}

function fallbackPrepared(input: SlackDelivery): SlackPrepared {
  const place = input.kind === "direct_message" ? "DM" : "a channel";

  return {
    content: slackChiefText({ text: input.text, name: null, user: input.user, place, skipped: [] }),
    entry: {
      channel: input.channel,
      threadTs: input.threadTs,
      ts: input.ts,
      userId: input.user,
      name: null,
      place,
    },
  };
}

export const SLACK_NO_ANSWER_TEXT =
  "I didn't get to an answer for this. Send it again and I'll pick it up.";

export type SlackChiefReplyInput = SlackThread & {
                                                                                              
  source: { answer: EntryId } | { unanswered: string } | "none";
                                                                    
  messages: string[];
};

export type LegacySlackChiefReplyInput = SlackThread & { answer: EntryId; messages?: string[] };

export type LegacySlackChiefRelayInput = {
  answer: EntryId;
  threads: SlackThread[];
  direct: (SlackThread & { ts: string })[];
};

export function slackChiefReply(host: Pick<SlackHost, "post" | "enabled" | "working">) {
                                                            
  const unmark = (input: SlackChiefReplyInput) =>
    Effect.forEach(
      input.messages,
      (ts) =>
        bestEffort("slack_working_failed", host.working({ channel: input.channel, ts }, false)),
      { discard: true },
    );

  return defineTask<
    SlackChiefReplyInput,
    ReplyCheckpoint | { phase: "start" } | { phase: "unmark" },
    null
  >({
    name: "app.slack-chief-reply",
    version: 2,
    initial: () => ({ phase: "start" }),

    migrate: (input, checkpoint) => {
      // SAFETY: only a task stored at version 1 is migrated, and that version stored this input.
      const old = input as LegacySlackChiefReplyInput;

      return {
        input: {
          channel: old.channel,
          threadTs: old.threadTs,
          source: { answer: old.answer },
          messages: old.messages ?? [],
        },
        // SAFETY: a version 1 checkpoint already has one of this version's phase shapes; the
        // reply checkpoint keeps the fields it had.
        checkpoint: checkpoint as ReplyCheckpoint | { phase: "start" } | { phase: "unmark" },
      };
    },
    phases: {
      start: (task, runtime, context) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const enabled = yield* host.enabled().pipe(Effect.orElseSucceed(() => true));

            if (!enabled) {
              yield* Effect.logInfo({ event: "slack_chief_reply_skipped_disabled" });

              return yield* attempt("slack.chief.disabled", () =>
                runtime.commit(
                  () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
                  context,
                ),
              );
            }

            yield* attempt("slack.chief.claim", () =>
              runtime.commit(async (tx) => {
                const { source, channel, threadTs } = task.input;

                if (source === "none")
                  return { status: "running" as const, checkpoint: { phase: "unmark" as const } };

                const text =
                  "unanswered" in source
                    ? SLACK_NO_ANSWER_TEXT
                    : await entryAnswer(tx, source.answer);

                const chunks = await claim(
                  tx,
                  { channel, threadTs },
                  "unanswered" in source
                    ? `unanswered:${source.unanswered}`
                    : String(source.answer),
                  text,
                  Date.now(),
                );

                return chunks
                  ? {
                      status: "running" as const,
                      checkpoint: { phase: "reply" as const, chunks, sent: 0, attempts: 0 },
                    }
                  : { status: "running" as const, checkpoint: { phase: "unmark" as const } };
              }, context),
            );
          }),
          { signal: context.abortSignal },
        ),
      reply: (task, runtime, context) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const step = yield* postStep(host, task.input, task.state.checkpoint);

            if (step.kind === "retry")
              return yield* attempt("slack.chief.retry", () =>
                runtime.sleepUntil(step.at, step.checkpoint, context),
              );

            if (step.kind !== "next") yield* unmark(task.input);

            yield* attempt("slack.chief.posted", () =>
              runtime.commit(() => afterStep(step), context),
            );
          }),
          { signal: context.abortSignal },
        ),
                                                                                                  
      unmark: (task, runtime, context) =>
        Effect.runPromise(
          Effect.gen(function* () {
            yield* unmark(task.input);
            yield* attempt("slack.chief.unmarked", () =>
              runtime.commit(
                () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
                context,
              ),
            );
          }),
          { signal: context.abortSignal },
        ),
    },
    abort: (_, runtime, context) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });
}

export type SlackRelayInput = {
  answer: EntryId;
                                                                                                   
  threads: SlackThread[];

  direct: (SlackThread & { ts: string; routed: boolean })[];
};

export function slackRelay(reply: ReturnType<typeof slackChiefReply>) {
  return defineTask<SlackRelayInput, { phase: "relay" }, null>({
    name: "app.slack-chief-relay",
    version: 2,
    initial: () => ({ phase: "relay" }),

    migrate: (input, checkpoint) => {
      // SAFETY: only a task stored at version 1 is migrated, and that version stored this input.
      const old = input as LegacySlackChiefRelayInput;

      return {
        input: {
          answer: old.answer,
          threads: old.threads,
          direct: old.direct.map((thread) => ({ ...thread, routed: true })),
        },
        // SAFETY: version 1 had this single phase, with this checkpoint shape.
        checkpoint: checkpoint as { phase: "relay" },
      };
    },
    phases: {
      relay: (task, runtime, context) =>
        runtime.commit(async (tx) => {
          const { answer, threads, direct } = task.input;
          const state = await tx.doc(SlackChiefThreads);
          const now = Date.now();

          const text = await entryAnswer(tx, answer);

          const create = (input: SlackChiefReplyInput) =>
            tx.createTask(reply, input, {
              conversationId: task.conversationId,
              ownership: { kind: "conversation" },
              background: true,
            });

          for (const [key, carried] of Object.entries(state.carried)) {
            if (now - carried.at < SLACK_THREAD_QUIET_MS) continue;

            delete state.carried[key];
            await create({
              channel: carried.channel,
              threadTs: carried.threadTs,
              source: "none",
              messages: carried.messages,
            });
          }

          if (!text) {
            for (const thread of direct) {
              const key = slackThreadKey(thread.channel, thread.threadTs);
              const carried = state.carried[key];

              if (thread.routed || carried !== undefined) {
                state.carried[key] = {
                  channel: thread.channel,
                  threadTs: thread.threadTs,
                  messages: [...new Set([...(carried?.messages ?? []), String(thread.ts)])],
                  at: now,
                };

                continue;
              }

              await create({
                channel: thread.channel,
                threadTs: thread.threadTs,
                source: { unanswered: String(thread.ts) },
                messages: [String(thread.ts)],
              });
            }

            return { status: "terminal", outcome: { status: "completed", result: null } };
          }

          const targets = new Map<string, SlackChiefReplyInput>();

          for (const thread of threads)
            targets.set(slackThreadKey(thread.channel, thread.threadTs), {
              ...thread,
              source: { answer },
              messages: [],
            });

          const answered = new Set(
            direct.map((thread) => slackThreadKey(thread.channel, thread.threadTs)),
          );

          for (const [key, carried] of Object.entries(state.carried)) {
            const target = targets.get(key);

            if (!target && !answered.has(key)) continue;

            targets.set(key, {
              ...(target ?? { channel: carried.channel, threadTs: carried.threadTs }),
              source: { answer },
              messages: carried.messages,
            });
            delete state.carried[key];
          }

          for (const input of targets.values()) await create(input);

          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, context),
    },
    abort: (_, runtime, context) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });
}

const SLACK_NOTICE_NOTE =
  "This session's Slack thread gets your final reply automatically; do not post it yourself. Only the text after your last tool call is posted, so write a short, complete update there for someone who wasn't watching.";

export type SlackNoticeInput = SlackThread & { content: string; requestId: string };

type NoticeCheckpoint = { phase: "deliver" } | { phase: "reply"; text: string; attempts: number };

export function slackNotice(host: Pick<SlackHost, "reply" | "enabled">) {
  return defineTask<SlackNoticeInput, NoticeCheckpoint, null>({
    name: "app.slack-notice",
    version: 1,
    initial: () => ({ phase: "deliver" }),
    phases: {
      deliver: (task, runtime, context) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const conversation = yield* attempt("slack.notice.conversation", () =>
              runtime.conversation(task.conversationId, context),
            );

            if (!conversation) return yield* Effect.die("Slack conversation missing");

            const submission = yield* attempt("slack.notice.submit", () =>
              conversation.submit(
                {
                  type: "input",
                  content: `${task.input.content}\n\n${SLACK_NOTICE_NOTE}`,
                  requestId: task.input.requestId,
                                                                                                  
                  whenBusy: "followUp",
                },
                context,
              ),
            );

            const settled = yield* attempt("slack.notice.wait", () => submission.wait(context));
            yield* attempt("slack.notice.checkpoint", () =>
              runtime.commit(
                async (tx) => ({
                  status: "running",
                  checkpoint: { phase: "reply", text: await answerText(tx, settled), attempts: 0 },
                }),
                context,
              ),
            );
          }),
          { signal: context.abortSignal },
        ),
      reply: (task, runtime, context) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const { text, attempts } = task.state.checkpoint;

            const enabled = yield* host.enabled().pipe(Effect.result);

            if (Result.isSuccess(enabled) && !enabled.success) {
              yield* Effect.logInfo({ event: "slack_notice_skipped_disabled" });

              return yield* attempt("slack.notice.disabled", () =>
                runtime.commit(
                  () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
                  context,
                ),
              );
            }

            const result = Result.isFailure(enabled)
              ? Result.fail(enabled.failure)
              : text
                ? yield* host.reply(task.input, text).pipe(Effect.result)
                : Result.succeed(undefined);

            if (Result.isSuccess(result) || attempts >= 4) {
              if (Result.isFailure(result))
                yield* Effect.logError({
                  event: "slack_notice_reply_failed",
                  error: exceptionDetails(result.failure),
                  details: result.failure.details,
                });

              return yield* attempt("slack.notice.replied", () =>
                runtime.commit(
                  () =>
                    Result.isSuccess(result)
                      ? { status: "terminal", outcome: { status: "completed", result: null } }
                      : {
                          status: "terminal",
                          outcome: { status: "failed", error: { message: result.failure.message } },
                        },
                  context,
                ),
              );
            }

            yield* attempt("slack.notice.retry", () =>
              runtime.sleepUntil(
                Date.now() + 2 ** attempts * 5000,
                { phase: "reply", text, attempts: attempts + 1 },
                context,
              ),
            );
          }),
          { signal: context.abortSignal },
        ),
    },
    abort: (_, runtime, context) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });
}

export const slackThreadKey = (channel: string, threadTs: string) => `${channel}:${threadTs}`;

const MIN_SLACK_FILE_ENTRY_BYTES = 52;

export const MAX_SLACK_FILES = Math.ceil(MAX_SLACK_BYTES / MIN_SLACK_FILE_ENTRY_BYTES);

export const MAX_SLACK_TEXT = 16_384;

export const SlackDeliverInput = Schema.Struct({
  event: SlackDelivery,
  sender: Schema.Struct({
                                                                
    listed: Schema.Boolean,
                                     
    noMembers: Schema.Boolean,
                                                                              
    sharedChannel: Schema.Boolean,
  }),
});

export type SlackDeliverInput = typeof SlackDeliverInput.Type;

export type SlackDeliverAnswer =
  | { status: "accepted" }
  | { status: "duplicate" }
  | { status: "refused"; reason: string }
  | { status: "unavailable"; reason: string };

export function slackDeliverDecision(
  knownThread: boolean,
  sender: SlackDeliverInput["sender"],
): SlackSenderDecision {
  return slackSenderRule(SLACK_SENDER_RULE, { ...sender, knownThread });
}

export const admitSlack = Effect.fn("Slack.admit")(function* (
  harness: Harness,
  delivery: ReturnType<typeof slackDelivery>,
  reply: ReturnType<typeof slackChiefReply>,
  conversation: ConversationId,
  event: SlackDelivery,
) {
  return yield* attempt("slack.intake", () =>
    harness.commit(async (tx) => {
      const state = await tx.doc(SlackChiefThreads);
      const now = Date.now();
      const receipt = slackThreadKey(event.channel, event.ts);

      if (state.events[receipt] !== undefined) return { status: "duplicate" as const };

      for (const carried of pruneSlackChief(state, now))
        await tx.createTask(
          reply,
          {
            channel: carried.channel,
            threadTs: carried.threadTs,
            source: "none",
            messages: carried.messages,
          },
          { conversationId: conversation, ownership: { kind: "conversation" }, background: true },
        );

      const taskId = await tx.createTask(delivery, event, {
        conversationId: conversation,
        ownership: { kind: "conversation" },
        background: true,
      });

      state.events[receipt] = now;
      state.threads[slackThreadKey(event.channel, event.threadTs)] = {
        channel: event.channel,
        threadTs: event.threadTs,
        at: now,
      };

      return { status: "accepted" as const, taskId: String(taskId) };
    }, BACKGROUND_CONTEXT),
  );
});

export const admitSlackToChief = Effect.fn("Slack.admitToChief")(function* (
  harness: Harness,
  delivery: ReturnType<typeof slackDelivery>,
  reply: ReturnType<typeof slackChiefReply>,
  chief: ChiefRecord,
  event: SlackDelivery,
) {
  const conversation = chief.conversation;

  if (conversation === undefined) {
    yield* Effect.logError({
      event: "slack_chief_unreachable",
      reason: "chief-record-without-conversation",
      session: chief.session,
    });

    return yield* Effect.fail(
      new OperationError({
        operation: "slack.intake",
        message: `The chief of staff's record names no conversation, so a Slack message cannot be delivered to it: ${chief.session}`,
        details: { reason: "chief-record-without-conversation" },
      }),
    );
  }

  return yield* admitSlack(harness, delivery, reply, conversation, event);
});
