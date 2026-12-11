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

/** Slack thread (`channel:threadTs`) → its Dolly conversation and the messages delivered to it. */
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
  /** The input's entry data: where and from whom, for the transcript's label. */
  entry: SlackEntryData;
};

/** The phases every reply passes through once its answer is known: claimed, then posted. */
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
  /** Name the sender, download images and build the chief's input. Runs once per message. */
  prepare(input: SlackDelivery): Effect.Effect<SlackPrepared, OperationError>;
  /** Post one already-formatted message in the thread. */
  post(thread: SlackThread, text: string): Effect.Effect<void, OperationError>;
  /** Post a Markdown answer in the thread, every chunk (review notices of older Slack sessions). */
  reply(thread: SlackThread, text: string): Effect.Effect<void, OperationError>;
  /** Whether Slack is configured and enabled now; Settings can turn it off with the token kept. */
  enabled(): Effect.Effect<boolean, OperationError>;
  /** Add or remove the :eyes: reaction that shows a message has been picked up. */
  working(message: SlackMessage, on: boolean): Effect.Effect<void, OperationError>;
}

/** Reactions are courtesy signals: a failure is logged, never retried into a duplicate. */
const bestEffort = (event: string, effect: Effect.Effect<void, OperationError>) =>
  effect.pipe(
    Effect.catchTag("OperationError", (error) =>
      Effect.logWarning({ event, error: exceptionDetails(error), details: error.details }),
    ),
  );

/** A Slack thread a session answers in. */
export type SlackThread = { channel: string; threadTs: string };

/** One Slack message, for its :eyes: reaction. */
export type SlackMessage = { channel: string; ts: string };

/** What a settled turn posts back to Slack: only the text after the last tool call. */
async function answerText(tx: Tx, settled: SettledSubmissionRecord) {
  if (settled.status === "unanswered" || settled.type !== "input")
    return "Run failed: the request ended without an answer.";

  return entryAnswer(tx, settled.answer);
}

/** An answer entry's text: its last assistant message's text, or why that run failed. */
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

/**
 * Claim an answer for a thread, once: the direct reply to a Slack message and a relayed later
 * answer can name the same answer and thread, and two messages from one thread can share a run.
 * Returns the chunks to post, or undefined when the thread already has (or needs no) answer.
 */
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

/**
 * Post the next claimed chunk. Each accepted chunk is checkpointed before the next, so a retry
 * resumes after the last one Slack accepted instead of posting it again.
 */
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

/** The task state a posting step leads to (a retry sleeps instead). */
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

/**
 * One Slack message to the chief: :eyes: on receipt, its input submitted to the chief as a web
 * prompt is (folded into a running turn), and the answer to that input posted in its thread.
 */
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
                  // As a web prompt: a running turn takes it at its next step boundary.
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
                // Nothing to say, as when a steer cut the run short before the model said
                // anything or the model's answer had no text: the chief's run-end relay answers
                // for the message instead (slackRelay), carrying the thread to the work it routed
                // or posting Dolly's own line, so this task posts nothing and leaves the :eyes:.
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

            // :eyes: comes off once the answer is posted, or posting has finally failed.
            if (step.kind !== "next")
              yield* bestEffort("slack_working_failed", host.working(task.input, false));

            yield* attempt("slack.posted", () => runtime.commit(() => afterStep(step), context));
          }),
          { signal: context.abortSignal },
        ),
      // Already answered in this thread (or nothing to say): only :eyes: comes off.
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

/** The chief's input when preparing failed (Slack unreachable for the name or images). */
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

/**
 * The line a Slack thread gets when the turn answering its message ended with nothing to post and
 * no work was routed from it, so nothing else will ever be posted there. Two things reach it: a
 * steer cut the turn short before the model said anything, or the model's final answer had no
 * text. It stays neutral about which. Dolly's own words: no model text reaches a thread this way.
 */
export const SLACK_NO_ANSWER_TEXT =
  "I didn't get to an answer for this. Send it again and I'll pick it up.";

/**
 * What one later post into a Slack thread carries: the run's answer (a routed result, or the
 * reply a carried thread was owed), Dolly's own line for a message whose turn ended with nothing
 * to post, or nothing at all (a thread gone quiet, whose messages only lose their :eyes:).
 */
export type SlackChiefReplyInput = SlackThread & {
  /** The run's answer entry, the Slack message a turn ended without answering, or nothing. */
  source: { answer: EntryId } | { unanswered: string } | "none";
  /** The thread's messages whose :eyes: come off with this post. */
  messages: string[];
};

/** The input a reply task stored before it had a `source`: the run's answer, and its messages. */
export type LegacySlackChiefReplyInput = SlackThread & { answer: EntryId; messages?: string[] };

/** The input a relay task stored before it said which of a run's messages routed work. */
export type LegacySlackChiefRelayInput = {
  answer: EntryId;
  threads: SlackThread[];
  direct: (SlackThread & { ts: string })[];
};

/**
 * Posts the one later answer a Slack message is owed: the chief's reply to the report of work it
 * routed from that message, or the line saying it did not get to an answer. It is only ever given
 * a thread whose recorded link (or carry) the same relay run deleted, so a thread gets this answer
 * at most once. No reactions on the thread: the messages it names are the ones that had :eyes:.
 * Skipped when Slack has been turned off since.
 */
export function slackChiefReply(host: Pick<SlackHost, "post" | "enabled" | "working">) {
  /** :eyes: off the carried messages this answer closes. */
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
    /**
     * Version 1 stored the answer entry as `answer`, with `messages` optional. A task live across
     * that change is migrated to `source`, so it posts the answer it was created for; the phases
     * and their checkpoints are unchanged.
     */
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

                // Gone quiet before this answer arrived: nothing is posted, only :eyes: comes off.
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
      // Already answered in this thread (the steered message's own reply): only :eyes: comes off.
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

/** What the chief's run-end relay is given: the run's answer and the Slack threads it concerns. */
export type SlackRelayInput = {
  answer: EntryId;
  /** Threads the answer reaches through a recorded origin, beyond the run's own Slack messages. */
  threads: SlackThread[];
  /**
   * The run's own Slack messages, which their delivery tasks answer when there is text. `routed`
   * says the turn handed work on for that thread, so its first report is the thread's answer.
   */
  direct: (SlackThread & { ts: string; routed: boolean })[];
};

/**
 * Asked for by the chief's `afterRun` when a run concerns Slack. It only starts one background
 * reply per thread, so the chief isn't held busy while Slack is posted, and runs before the next
 * run starts. The links the run used are deleted before this task starts (agent.ts), so a Slack
 * message gets its own reply and at most one answer to the work it routed, never a second one.
 *
 * Every Slack message gets a definite outcome. A run that ended with text leaves nothing to do: its
 * delivery answers each of its messages. A run that ended with nothing to post (a steer cut it short
 * before the model said anything, or the model's final answer had no text) either routed work from
 * the message, and then carries the thread to that work's report, keeping its :eyes: (claim), or
 * routed nothing, and then says so in one line of Dolly's own: no model text is posted that way,
 * and no carry is left to go quiet. The result of the work a message routed is the thread's answer,
 * so posting it closes a carry too. A carry past the quiet window is never answered: its messages
 * only lose their :eyes:.
 */
export function slackRelay(reply: ReturnType<typeof slackChiefReply>) {
  return defineTask<SlackRelayInput, { phase: "relay" }, null>({
    name: "app.slack-chief-relay",
    version: 2,
    initial: () => ({ phase: "relay" }),
    /**
     * Version 1 did not say whether the turn routed work from a message, and every message a run
     * ended without text on was carried. A task live across that change keeps that behaviour.
     */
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

          // Read before any task is created: a commit cannot read tables after its first write.
          const text = await entryAnswer(tx, answer);

          const create = (input: SlackChiefReplyInput) =>
            tx.createTask(reply, input, {
              conversationId: task.conversationId,
              ownership: { kind: "conversation" },
              background: true,
            });

          // Past the quiet window a thread is not owed anything: nothing is posted there, and its
          // messages stop showing :eyes: instead of keeping them forever.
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

              // Work this thread's messages routed answers it, and a thread already owed that
              // report is still owed it: that one post is the thread's answer, so this message
              // joins the carry rather than being answered by Dolly's line now.
              if (thread.routed || carried !== undefined) {
                state.carried[key] = {
                  channel: thread.channel,
                  threadTs: thread.threadTs,
                  messages: [...new Set([...(carried?.messages ?? []), String(thread.ts)])],
                  at: now,
                };

                continue;
              }

              // Nothing is coming: say so once, and take the :eyes: off the message.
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

          // A carried thread is owed to the Slack message its silent run answered, so only a run
          // that answers a message in that same thread, or the result of the work that message
          // routed, may claim it: it posts this answer there and takes its :eyes: off. Any other
          // run leaves it for the one that does, however soon it answers: a web turn, a check-back
          // or an unrelated report is not the reply that message is owed.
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

/** Where a notice's answer goes, for the model writing it. */
const SLACK_NOTICE_NOTE =
  "This session's Slack thread gets your final reply automatically; do not post it yourself. Only the text after your last tool call is posted, so write a short, complete update there for someone who wasn't watching.";

/** A turn nobody typed in Slack, such as a review handoff: what to run and where to answer. */
export type SlackNoticeInput = SlackThread & { content: string; requestId: string };

type NoticeCheckpoint = { phase: "deliver" } | { phase: "reply"; text: string; attempts: number };

/**
 * Runs one system turn in a session a Slack thread owns and posts its answer in that thread, so
 * work the session does unasked (a review handoff) is seen where the person talks to it. No
 * reactions: there is no Slack message to react to.
 */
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
                  // Queued behind whatever the person is doing in that thread, never steering it.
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

            // Nobody asked for this message, so it is never sent once Slack is turned off.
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

/**
 * The smallest file entry the delivery's schema accepts, serialised with the comma before it:
 * `{"id":"","name":"","mimetype":"","size":0,"url":""}` is 51 bytes, 52 with its comma.
 */
const MIN_SLACK_FILE_ENTRY_BYTES = 52;

/**
 * How many files one event may carry into the chief's object. Slack documents no limit on the files
 * a message event carries, so this is not a policy boundary: it is a number an ADMITTED event can
 * never reach, derived from the body `owner`'s ingress already accepts (`MAX_SLACK_BYTES`, 1 MiB)
 * and the smallest entry above. 1 MiB admits at most `floor(1,048,576 / 52)` = 20,164 entries, and
 * this cap is the ceiling of that division (20,165), so it is strictly larger than any body the
 * ingress lets through. Every file of every event `owner` admits is therefore carried and named,
 * exactly as main's intake names them; the slice in `slackDeliver` only bounds an object that hands
 * itself a made-up event.
 */
export const MAX_SLACK_FILES = Math.ceil(MAX_SLACK_BYTES / MIN_SLACK_FILE_ENTRY_BYTES);

/** The longest text one event may carry, the slice `owner`'s own intake takes (`handleSlackEvent`). */
export const MAX_SLACK_TEXT = 16_384;

/**
 * What `owner` sends a session object to deliver one Slack event: the message, and the facts about
 * its sender that live in `owner` (Slack's settings). The object decides with the same rule
 * `owner` uses for the chief it hosts, from those facts and the threads it holds itself — so no
 * member list, no token and no secret reaches the object, and one event is one call.
 *
 * The event is the shape `owner`'s own intake admits, and the object bounds it again at the
 * boundary (`slackDeliver`): the text is cut to `MAX_SLACK_TEXT`, the slice that intake takes, and
 * the files to the first `MAX_SLACK_FILES` — before a task exists.
 */
export const SlackDeliverInput = Schema.Struct({
  event: SlackDelivery,
  sender: Schema.Struct({
    /** The sender is on the members list (Settings > Slack). */
    listed: Schema.Boolean,
    /** The members list is empty. */
    noMembers: Schema.Boolean,
    /** The message came from an externally shared (Slack Connect) channel. */
    sharedChannel: Schema.Boolean,
  }),
});

export type SlackDeliverInput = typeof SlackDeliverInput.Type;

/**
 * What a session object answers for one event:
 *
 * - `accepted`: the receipt and the task are committed together;
 * - `duplicate`: the receipt was already there, so this is Slack retrying or a second copy;
 * - `refused`: the sender rule said no. Logged and answered 200 — the same as an intake that
 *   decided the sender may not drive the chief;
 * - `unavailable`: this object cannot take the event yet (it has adopted no session, or it does not
 *   host the chief). `owner` answers Slack the retryable error for it, so a message that arrives
 *   while the record exists but the object has not begun — the crash/repair window — is retried
 *   instead of consumed.
 */
export type SlackDeliverAnswer =
  | { status: "accepted" }
  | { status: "duplicate" }
  | { status: "refused"; reason: string }
  | { status: "unavailable"; reason: string };

/**
 * The sender rule, decided where the threads are: `owner` for the chief it hosts, the object that
 * hosts the chief otherwise (its own `SlackChiefThreads` says whether the thread is known).
 */
export function slackDeliverDecision(
  knownThread: boolean,
  sender: SlackDeliverInput["sender"],
): SlackSenderDecision {
  return slackSenderRule(SLACK_SENDER_RULE, { ...sender, knownThread });
}

/**
 * Durably admit one Slack message to a chief whose conversation `conversation` names: a delivery
 * task in it, recorded once per Slack message so Slack's retries are not admitted again. A carry
 * that has gone quiet on the way is dropped here, and its messages lose their :eyes:.
 *
 * One commit: the receipt, the thread and the task are written together, so a delivery that exists
 * is a delivery that is recorded, and a retry of it finds the receipt.
 */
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

      // A thread that went quiet is never answered: nothing is posted there, and the messages it
      // was waiting for stop showing :eyes: rather than keeping them forever.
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

/**
 * Admit one Slack message to the chief `owner` hosts. The record names that conversation
 * (chief.ts); a record without one refuses here, typed and logged, before any task is created.
 * `owner` routes a chief in an object of its own to that object instead (`slackDeliver`), so this
 * refusal is what an older `owner` reading such a record still answers — Slack retries it — and a
 * guard for a record that names neither.
 */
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
