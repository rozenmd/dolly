
import { defineDoc, type EntryRecord } from "@earendil-works/pi-durable";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { parseSessionMessage } from "./child-report-message";
import type { SlackSenderRule } from "./slack-message";

export const SLACK_ENTRY_KIND = "app.slack";

export const SlackEntryData = Schema.Struct({
  channel: Schema.String,
  threadTs: Schema.String,
  ts: Schema.String,
  userId: Schema.String,
                                                              
  name: Schema.NullOr(Schema.String),
                                                                                
  place: Schema.String,
});

export type SlackEntryData = typeof SlackEntryData.Type;

export const decodeSlackEntry = (data: EntryRecord["data"]) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(SlackEntryData)(data));

export const SLACK_THREAD_QUIET_MS = 7 * 24 * 60 * 60 * 1000;

export type ChiefThread = { channel: string; threadTs: string; at: number };

export type SlackOrigin = {
                                                                              
  channel: string;
  threadTs: string;
                                                                                                
  message: string;
  at: number;
                                                                                                 
  child?: boolean;
};

export const SLACK_ORIGINS_PER_SOURCE = 8;

export type CarriedThread = { channel: string; threadTs: string; messages: string[]; at: number };

export type SlackChiefState = {
                                                                     
  threads: Record<string, ChiefThread>;
                                                                                               
  events: Record<string, number>;

  origins: Record<string, SlackOrigin[]>;
                                                                                              
  replied: Record<string, number>;

  carried: Record<string, CarriedThread>;
};

export const SlackChiefThreads = defineDoc<SlackChiefState>({
  kind: "app.slack-chief-threads",
  version: 2,
  scope: "session",
  initial: () => ({ threads: {}, events: {}, origins: {}, replied: {}, carried: {} }),

  // SAFETY: the stored value is this document's own version 1 state; only the shape of `origins`
  // changed, and it is replaced here rather than read. Every other field is unchanged in version 2.
  migrate: (value) => ({ ...(value as SlackChiefState), origins: {} }),
  checkpointWhen: () => false,
});

export const originThread = (origin: SlackOrigin) => ({
  channel: origin.channel,
  threadTs: origin.threadTs,
});

export function slackOriginOf(
  messages: readonly { channel: string; threadTs: string; ts: string }[],
) {
  if (!messages.length) return undefined;

  const [first] = messages;

  if (!messages.every((one) => one.channel === first.channel && one.threadTs === first.threadTs))
    return undefined;

  return messages.reduce((newest, one) => (Number(one.ts) > Number(newest.ts) ? one : newest));
}

export function pruneSlackChief(state: SlackChiefState, now: number) {
  for (const [key, thread] of Object.entries(state.threads))
    if (now - thread.at >= SLACK_THREAD_QUIET_MS) delete state.threads[key];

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
                                                               
  members: readonly string[];
                                                                          
  sharedChannel: boolean;
                                                               
  knownThread: boolean;
};

export type SlackSenderDecision =
  | { ok: true }
  | { ok: false; reason: "no_members" | "not_listed" | "shared_channel" };

export type SlackSenderFacts = {
  listed: boolean;
  noMembers: boolean;
  sharedChannel: boolean;
  knownThread: boolean;
};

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
