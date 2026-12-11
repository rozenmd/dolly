/**
 * Slack reaches Dolly through the chief of staff (chief.ts) only: every admitted mention or DM is
 * an input to the chief's one conversation, and the chief's answers go back to the thread or DM
 * the message came from.
 *
 * The chief stays a web-origin session. It is never written into `SlackThreads` (slack-inbox.ts),
 * which would reclassify it as Slack-rooted and strip its tools; its Slack state lives in
 * `SlackChiefThreads` below instead.
 *
 * Later answers (a worker's report) reach the thread through recorded origins, never by reading
 * the model's text: when the chief, in a run answering a Slack message, spawns a task or messages
 * a session, agent.ts records that message as the origin of the work it handed over (`originKey`).
 * The report the work sends back is matched by the server-written request id it carries, the run
 * it starts posts its answer to that message's thread, and the record is deleted as it is used:
 * one Slack message, at most one later answer.
 */
import { defineDoc, type EntryRecord } from "@earendil-works/pi-durable";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { parseSessionMessage } from "./child-report-message";
import type { SlackSenderRule } from "./slack-message";

/** The entry kind a Slack message is placed as in the chief's transcript. */
export const SLACK_ENTRY_KIND = "app.slack";

/** Where and from whom a Slack message came: the entry's data, which the web transcript labels. */
export const SlackEntryData = Schema.Struct({
  channel: Schema.String,
  threadTs: Schema.String,
  ts: Schema.String,
  userId: Schema.String,
  /** The sender's Slack display name, when Slack gave one. */
  name: Schema.NullOr(Schema.String),
  /** "DM", or the channel as "#name" ("a channel" when its name is unknown). */
  place: Schema.String,
});

export type SlackEntryData = typeof SlackEntryData.Type;

export const decodeSlackEntry = (data: EntryRecord["data"]) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(SlackEntryData)(data));

/**
 * How long what Dolly knows about a Slack thread outlives its last message or post: which threads
 * are known, a thread carried to the next answer, receipts, and a recorded origin that was never
 * used. It is not how long the chief keeps posting there: a later answer needs a recorded origin,
 * and that is used once (agent.ts, slack-inbox.ts).
 */
export const SLACK_THREAD_QUIET_MS = 7 * 24 * 60 * 60 * 1000;

export type ChiefThread = { channel: string; threadTs: string; at: number };

/** A source of later input (a spawned task, a session it messaged) → the Slack message it serves. */
export type SlackOrigin = {
  /** The Slack channel and thread of the message the work was routed from. */
  channel: string;
  threadTs: string;
  /** The ts of that Slack message: the link's identity, consumed by the one answer it sends. */
  message: string;
  at: number;
  /** A task the chief spawned: the origin ends if it is no longer among the chief's children. */
  child?: boolean;
};

/**
 * How many Slack messages one source may have waiting for an answer. A report answers the oldest
 * first; a source asked for more than this stops linking the oldest, so those messages get no
 * later answer instead of an answer meant for another message.
 */
export const SLACK_ORIGINS_PER_SOURCE = 8;

/** A Slack thread whose run ended with nothing to say, and the messages still showing :eyes:. */
export type CarriedThread = { channel: string; threadTs: string; messages: string[]; at: number };

export type SlackChiefState = {
  /** `channel:threadTs` → the thread and when it was last active. */
  threads: Record<string, ChiefThread>;
  /** `channel:ts` of each admitted Slack message → when, so a Slack retry is admitted once. */
  events: Record<string, number>;
  /**
   * `session:<id>` of work the chief handed over → the Slack messages that asked for it, oldest
   * first. A report answers the oldest, the message whose work is the one reporting.
   */
  origins: Record<string, SlackOrigin[]>;
  /** `answer:thread` → when that answer was claimed for that thread, so it is posted once. */
  replied: Record<string, number>;
  /**
   * `channel:threadTs` → a thread whose run ended without text, as one a steer cut short before
   * the model said anything: the steered message starts the next run, and that run's answer is
   * this thread's too.
   */
  carried: Record<string, CarriedThread>;
};

export const SlackChiefThreads = defineDoc<SlackChiefState>({
  kind: "app.slack-chief-threads",
  version: 2,
  scope: "session",
  initial: () => ({ threads: {}, events: {}, origins: {}, replied: {}, carried: {} }),
  /**
   * Version 1 remembered every live thread of a Slack turn against a source and never used the
   * link up, so any later answer of the chief could reach Slack. Those links are dropped, not
   * migrated: a thread receives only what was routed to it after this version, which is safer
   * than guessing which old link was still meant for one more answer. Everything else is kept,
   * including a carried thread: version 1 already stored those in the shape version 2 reads, and
   * clearing them would leave a message with no direct reply and its :eyes: reaction forever.
   */
  // SAFETY: the stored value is this document's own version 1 state; only the shape of `origins`
  // changed, and it is replaced here rather than read. Every other field is unchanged in version 2.
  migrate: (value) => ({ ...(value as SlackChiefState), origins: {} }),
  checkpointWhen: () => false,
});

/** The Slack thread a recorded origin answers. */
export const originThread = (origin: SlackOrigin) => ({
  channel: origin.channel,
  threadTs: origin.threadTs,
});

/**
 * The Slack message a turn's routed work belongs to: the newest message of the turn's Slack
 * inputs, when they all came from one thread. A turn that answered several threads at once does
 * not say which one asked for the work, so it records none: a thread never receives an answer
 * that a different thread's message caused.
 */
export function slackOriginOf(
  messages: readonly { channel: string; threadTs: string; ts: string }[],
) {
  if (!messages.length) return undefined;

  const [first] = messages;

  if (!messages.every((one) => one.channel === first.channel && one.threadTs === first.threadTs))
    return undefined;

  return messages.reduce((newest, one) => (Number(one.ts) > Number(newest.ts) ? one : newest));
}

/**
 * Drop quiet threads, stale origins and carries, and old receipts and claims. Returns the carries
 * it dropped: a thread that went quiet is never answered, so its messages lose their :eyes:.
 */
export function pruneSlackChief(state: SlackChiefState, now: number) {
  for (const [key, thread] of Object.entries(state.threads))
    if (now - thread.at >= SLACK_THREAD_QUIET_MS) delete state.threads[key];

  // An origin is used once and deleted when it is; an unused one still stops being live, so a
  // report that arrives long after its Slack message cannot reopen the thread.
  for (const [key, waiting] of Object.entries(state.origins)) {
    const live = waiting.filter((origin) => now - origin.at < SLACK_THREAD_QUIET_MS);

    if (live.length) state.origins[key] = live;
    else delete state.origins[key];
  }

  const expired: CarriedThread[] = [];

  for (const [key, carried] of Object.entries(state.carried))
    if (now - carried.at >= SLACK_THREAD_QUIET_MS) {
      expired.push(carried);
      delete state.carried[key];
    }

  for (const map of [state.events, state.replied])
    for (const [key, at] of Object.entries(map))
      if (now - at >= SLACK_THREAD_QUIET_MS) delete map[key];

  return expired;
}

/**
 * Whether the work a Slack message routed is still to come: the turn answering it recorded a live
 * origin link naming it, and the report that starts answers the thread (agent.ts). A turn that
 * ended with nothing to post and recorded no link has no report coming, so nothing will ever post
 * there. The link names the newest message a turn answered, so callers ask by thread.
 */
export function slackMessageRouted(
  state: SlackChiefState | undefined,
  message: { channel: string; threadTs: string; ts: string },
  now: number,
) {
  return Object.values(state?.origins ?? {}).some((waiting) =>
    waiting.some(
      (origin) =>
        origin.channel === message.channel &&
        origin.threadTs === message.threadTs &&
        origin.message === message.ts &&
        now - origin.at < SLACK_THREAD_QUIET_MS,
    ),
  );
}

/**
 * The source a later input came from, by its submission's request id (which only the server
 * writes): a session's report, or its failure notice. A report is attributed by the fixed header
 * the server wrote above it, and only under coordination's `session-message:` request id, so text
 * typed elsewhere can't claim a sender. Other inputs (a scheduled prompt, a wait, an automation)
 * have no source a Slack message asked for, and never answer a thread.
 */
export function originKey(requestId: string | undefined, text: string) {
  if (!requestId) return undefined;

  const failure = /^worker-failure:([^:]+):/.exec(requestId);

  if (failure) return `session:${failure[1]}`;

  if (requestId.startsWith("session-message:")) {
    const sender = parseSessionMessage(text)?.session;

    return sender ? `session:${sender}` : undefined;
  }

  return undefined;
}

export { SLACK_SENDER_RULE, type SlackSenderRule } from "./slack-message";

export type SlackSenderCheck = {
  user: string;
  /** Slack user ids on the members list (Settings > Slack). */
  members: readonly string[];
  /** The event came from an externally shared (Slack Connect) channel. */
  sharedChannel: boolean;
  /** The message replies in a thread the chief already has. */
  knownThread: boolean;
};

export type SlackSenderDecision =
  | { ok: true }
  | { ok: false; reason: "no_members" | "not_listed" | "shared_channel" };

/**
 * The facts the rule is decided from, whichever object holds them: `owner` keeps the settings (the
 * member list and the shared-channel flag), and the object that hosts the chief keeps the threads it
 * already has. A chief in an object of its own is handed these by the object that owns the Slack
 * app, so the rule reads the same fields wherever the chief lives and nothing else travels.
 */
export type SlackSenderFacts = {
  listed: boolean;
  noMembers: boolean;
  sharedChannel: boolean;
  knownThread: boolean;
};

/**
 * May this Slack user drive the chief? Runs after the signature and home-team checks, which are
 * unchanged: a sender from another workspace never gets here.
 *
 * Pure on purpose: the caller deciding for a chief in an object of its own has the same four facts
 * (some from `owner`, the thread from its own storage), and both decisions are this function.
 */
export function slackSenderRule(
  rule: SlackSenderRule,
  facts: SlackSenderFacts,
): SlackSenderDecision {
  if (rule === "listed") {
    if (facts.sharedChannel) return { ok: false, reason: "shared_channel" };

    if (facts.noMembers) return { ok: false, reason: "no_members" };

    return facts.listed ? { ok: true } : { ok: false, reason: "not_listed" };
  }

  return facts.knownThread || facts.noMembers || facts.listed
    ? { ok: true }
    : { ok: false, reason: "not_listed" };
}

/** The rule, for a caller that holds the settings in `owner`'s own shape (the chief it hosts). */
export function slackSenderAllowed(
  rule: SlackSenderRule,
  check: SlackSenderCheck,
): SlackSenderDecision {
  const listed = check.members.includes(check.user);

  return slackSenderRule(rule, {
    listed,
    noMembers: check.members.length === 0,
    sharedChannel: check.sharedChannel,
    knownThread: check.knownThread,
  });
}
