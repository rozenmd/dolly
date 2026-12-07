/**
 * Slack reaches Dolly through the chief of staff (chief.ts) only: every admitted mention or DM is
 * an input to the chief's one conversation, and the chief's answers go back to the thread or DM
 * the message came from.
 *
 * The chief stays a web-origin session. It is never written into `SlackThreads` (slack-inbox.ts),
 * which would reclassify it as Slack-rooted and strip its tools; its Slack state lives in
 * `SlackChiefThreads` below instead.
 *
 * Later answers (a worker's report, a scheduled prompt, a wait's wake-up) reach the thread through
 * recorded origins, never by reading the model's text: when the chief, in a run answering a Slack
 * thread, spawns a task, messages a session, schedules a prompt or registers a wait, agent.ts
 * records that thread against the source (`originKey`). A later input from that source is matched
 * by its submission's request id, which only the server writes, and the run it joins posts its
 * answer to the thread too.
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

/** How long a thread keeps receiving the chief's later answers after its last message or post. */
export const SLACK_THREAD_QUIET_MS = 7 * 24 * 60 * 60 * 1000;

export type ChiefThread = { channel: string; threadTs: string; at: number };

/** A source of later input (a spawned task, a session, a scheduled prompt, a wait) → its threads. */
export type SlackOrigin = {
  threads: string[];
  at: number;
  /** A task the chief spawned: the origin ends if it is no longer among the chief's children. */
  child?: boolean;
};

/** A Slack thread whose run ended with nothing to say, and the messages still showing :eyes:. */
export type CarriedThread = { channel: string; threadTs: string; messages: string[]; at: number };

export type SlackChiefState = {
  /** `channel:threadTs` → the thread and when it was last active. */
  threads: Record<string, ChiefThread>;
  /** `channel:ts` of each admitted Slack message → when, so a Slack retry is admitted once. */
  events: Record<string, number>;
  origins: Record<string, SlackOrigin>;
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
  version: 1,
  scope: "session",
  initial: () => ({ threads: {}, events: {}, origins: {}, replied: {}, carried: {} }),
  checkpointWhen: () => false,
});

/** Whether a thread may still receive later answers. */
export const threadLive = (state: SlackChiefState, key: string, now: number) => {
  const thread = state.threads[key];

  return thread !== undefined && now - thread.at < SLACK_THREAD_QUIET_MS;
};

/** Drop quiet threads, the origins left with none, and old receipts and claims. */
export function pruneSlackChief(state: SlackChiefState, now: number) {
  for (const [key, thread] of Object.entries(state.threads))
    if (now - thread.at >= SLACK_THREAD_QUIET_MS) delete state.threads[key];

  for (const [key, origin] of Object.entries(state.origins)) {
    const live = origin.threads.filter((thread) => threadLive(state, thread, now));

    if (live.length) origin.threads = live;
    else delete state.origins[key];
  }

  for (const [key, carried] of Object.entries(state.carried))
    if (now - carried.at >= SLACK_THREAD_QUIET_MS) delete state.carried[key];

  for (const map of [state.events, state.replied])
    for (const [key, at] of Object.entries(map))
      if (now - at >= SLACK_THREAD_QUIET_MS) delete map[key];
}

/**
 * The source a later input came from, by its submission's request id (which only the server
 * writes): a scheduled prompt, a wait's wake-up, or a session's message or failure notice. A
 * session's message is attributed by the fixed header the server wrote above it, and only under
 * coordination's `session-message:` request id, so text typed elsewhere can't claim a sender.
 */
export function originKey(requestId: string | undefined, text: string) {
  if (!requestId) return undefined;

  const scheduled = /^schedule:(.+)$/.exec(requestId);

  if (scheduled) return `schedule:${scheduled[1]}`;

  const wait = /^(?:ci-wait|session-wait):(.+)$/.exec(requestId);

  if (wait) return `wait:${wait[1]}`;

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
 * May this Slack user drive the chief? Runs after the signature and home-team checks, which are
 * unchanged: a sender from another workspace never gets here.
 */
export function slackSenderAllowed(
  rule: SlackSenderRule,
  check: SlackSenderCheck,
): SlackSenderDecision {
  const listed = check.members.includes(check.user);

  if (rule === "listed") {
    if (check.sharedChannel) return { ok: false, reason: "shared_channel" };

    if (!check.members.length) return { ok: false, reason: "no_members" };

    return listed ? { ok: true } : { ok: false, reason: "not_listed" };
  }

  return check.knownThread || !check.members.length || listed
    ? { ok: true }
    : { ok: false, reason: "not_listed" };
}
