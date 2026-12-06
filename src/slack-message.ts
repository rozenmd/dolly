/**
 * The text a Slack message reaches the chief of staff as (slack-chief.ts), and how the web
 * transcript reads it back. No dependencies, so the web app can import it.
 */

const HEADER = /^\[Slack message from .+ in (?:a DM|#\S+|a channel)\]$/;

/** Said under the header when the message came from a channel rather than a DM. */
export const SLACK_CHANNEL_NOTE = "Other people in this channel can read your reply.";

const SKIPPED = "Not attached (only images are supported): ";

/** The model-visible text of a Slack message: a one-line header, the message, then notes. */
export function slackChiefText(input: {
  text: string;
  name: string | null;
  user: string;
  place: string;
  skipped: readonly string[];
}) {
  const sender = input.name ? `${input.name} (<@${input.user}>)` : `<@${input.user}>`;
  const where = input.place === "DM" ? "a DM" : input.place;

  return [
    `[Slack message from ${sender} in ${where}]`,
    ...(input.place === "DM" ? [] : [SLACK_CHANNEL_NOTE]),
    "",
    input.text,
    ...(input.skipped.length ? ["", `${SKIPPED}${input.skipped.join(", ")}`] : []),
  ].join("\n");
}

/** The person's words of a Slack message's text, without the header and channel note. */
export function slackMessageBody(text: string) {
  const lines = text.split("\n");

  if (!HEADER.test(lines[0] ?? "")) return text;

  let start = 1;

  if (lines[start] === SLACK_CHANNEL_NOTE) start++;

  if (lines[start] === "") start++;

  return lines.slice(start).join("\n");
}

/**
 * Which rule decides who may drive the chief from Slack (`slackSenderAllowed`):
 * - "listed": only Slack user ids on the configured members list, for new threads and replies
 *   alike; an empty list admits nobody; messages in externally shared channels are not routed.
 * - "workspace": the rule of the per-thread Slack sessions: an empty list admits any
 *   home-workspace member, and anyone in the home workspace may reply in a thread the chief has
 *   already taken.
 */
export type SlackSenderRule = "listed" | "workspace";

export const SLACK_SENDER_RULE: SlackSenderRule = "listed";

/** Settings > Slack's line on who may message the chief from Slack, under the rule in force. */
export function slackSenderHelp(rule: SlackSenderRule, hasMembers: boolean) {
  if (rule === "listed")
    return hasMembers
      ? "Only teammates with a Slack member ID can message your chief of staff from Slack, in a DM or by mentioning the bot, and it sees who asked. Messages from anyone else, and in channels shared with other organizations, are ignored."
      : "Nobody can message your chief of staff from Slack yet. Add a Slack member ID to each teammate who may.";

  return hasMembers
    ? "Only teammates with a Slack member ID can start a conversation with your chief of staff from Slack, and it sees who asked. Anyone in your workspace can reply in a thread it has already answered."
    : "Anyone in your workspace can message your chief of staff from Slack. Add a Slack member ID to a teammate to limit it to them.";
}
