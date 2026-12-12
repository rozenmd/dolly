import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { attempt } from "./operations";

export const MAX_SLACK_BYTES = 1_048_576;

const MAX_SKEW_SECONDS = 300;

export const SlackId = Schema.String.check(Schema.isPattern(/^[A-Z0-9]{2,32}$/));
const Ts = Schema.String.check(Schema.isPattern(/^\d{1,12}\.\d{1,9}$/));

const SlackFile = Schema.Struct({
  id: Schema.String,
  name: Schema.optional(Schema.String),
  mimetype: Schema.optional(Schema.String),
  size: Schema.optional(Schema.Number),
  url_private: Schema.optional(Schema.String),
});

const MessageEvent = Schema.Struct({
  type: Schema.String,
  subtype: Schema.optional(Schema.String),
  bot_id: Schema.optional(Schema.String),
  channel: Schema.optional(SlackId),
  channel_type: Schema.optional(Schema.String),
  user: Schema.optional(Schema.String),
  text: Schema.optional(Schema.String),
  ts: Schema.optional(Ts),
  thread_ts: Schema.optional(Ts),
  team: Schema.optional(Schema.String),
  user_team: Schema.optional(Schema.String),
  user_profile: Schema.optional(Schema.Struct({ team: Schema.optional(Schema.String) })),
  files: Schema.optional(Schema.Array(SlackFile)),
});

const Envelope = Schema.Union([
  Schema.Struct({ type: Schema.Literal("url_verification"), challenge: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("event_callback"),
    team_id: Schema.optional(Schema.String),
    event_id: Schema.optional(Schema.String),
    is_ext_shared_channel: Schema.optional(Schema.Boolean),
    event: MessageEvent,
  }),
]);

export type SlackMessageEvent = typeof MessageEvent.Type;

export const SlackDelivery = Schema.Struct({
  kind: Schema.Literals(["direct_message", "mention"]),
  channel: SlackId,
  ts: Ts,
  threadTs: Ts,
  user: SlackId,
  text: Schema.String,
                                                                              
  reply: Schema.Boolean,
  files: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      mimetype: Schema.String,
      size: Schema.Number,
      url: Schema.String,
    }),
  ),
});

export type SlackDelivery = typeof SlackDelivery.Type;

export function shouldHandleAppMention(event: SlackMessageEvent) {
  return event.type === "app_mention" && !event.subtype && !event.bot_id;
}

export function shouldHandleDirectMessage(event: SlackMessageEvent) {
  return (
    event.type === "message" &&
    event.channel_type === "im" &&
    event.user !== "USLACK" &&
    !event.bot_id
  );
}

export function isExternalSlackSender(check: {
  senderTeamId: string | null;
  homeTeamId: string | null;
  sharedChannel: boolean;
}) {
  if (check.senderTeamId && check.homeTeamId) return check.senderTeamId !== check.homeTeamId;

  return check.sharedChannel;
}

export function slackEventSenderTeam(event: SlackMessageEvent) {
  for (const value of [event.user_team, event.user_profile?.team, event.team])
    if (value) return value;

  return null;
}

const hex = (bytes: ArrayBuffer) =>
  Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");

export const verifySlackSignature = Effect.fn("Slack.verifySignature")(function* (
  secret: string,
  body: ArrayBuffer,
  timestamp: string,
  signature: string,
  now: number,
) {
  if (!/^\d{1,12}$/.test(timestamp) || !/^v0=[a-f0-9]{64}$/.test(signature)) return false;

  if (Math.abs(now / 1000 - Number(timestamp)) > MAX_SKEW_SECONDS) return false;

  const key = yield* attempt("slack.signature.key", () =>
    crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    ),
  );

  const prefix = new TextEncoder().encode(`v0:${timestamp}:`);
  const message = new Uint8Array(prefix.byteLength + body.byteLength);
  message.set(prefix);
  message.set(new Uint8Array(body), prefix.byteLength);

  const expected = `v0=${hex(yield* attempt("slack.signature.sign", () => crypto.subtle.sign("HMAC", key, message)))}`;
  let difference = expected.length ^ signature.length;

  for (let index = 0; index < expected.length; index++)
    difference |= expected.charCodeAt(index) ^ signature.charCodeAt(index);

  return difference === 0;
});

export type ParsedSlackEvent =
  | { type: "challenge"; challenge: string }
  | { type: "ignored" }
  | {
      type: "event";
      kind: "direct_message" | "mention";
      eventId: string | null;
      sharedChannel: boolean;
      event: SlackMessageEvent & { channel: string; ts: string; user: string };
    };

export const parseSlackEvent = (body: ArrayBuffer): ParsedSlackEvent => {
  const parsed = Schema.decodeUnknownOption(Schema.fromJsonString(Envelope))(
    new TextDecoder().decode(body),
  );

  if (Option.isNone(parsed)) return { type: "ignored" };
  const envelope = parsed.value;

  if (envelope.type === "url_verification")
    return { type: "challenge", challenge: envelope.challenge };
  const event = envelope.event;

  const kind = shouldHandleDirectMessage(event)
    ? "direct_message"
    : shouldHandleAppMention(event)
      ? "mention"
      : null;

  if (
    !kind ||
    (event.subtype && event.subtype !== "file_share") ||
    !event.channel ||
    !event.ts ||
    !event.user ||
    !/^[A-Z0-9]{2,32}$/.test(event.user)
  )
    return { type: "ignored" };

  return {
    type: "event",
    kind,
    eventId: envelope.event_id ?? null,
    sharedChannel: envelope.is_ext_shared_channel === true,
    event: { ...event, channel: event.channel, ts: event.ts, user: event.user },
  };
};

export function slackPromptText(text: string, botUserId: string | null) {
  const cleaned = botUserId ? text.replaceAll(`<@${botUserId}>`, "") : text;

  return cleaned
    .replace(/<@([A-Z0-9]+)(?:\|[^>]*)?>/g, "@$1")
    .replace(/<(https?:[^|>]+)\|([^>]+)>/g, "$2 ($1)")
    .replace(/<(https?:[^>]+)>/g, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .trim();
}

function tableCells(line: string) {
  const trimmed = line.trim();

  if (!trimmed.startsWith("|") || trimmed.length < 2) return undefined;

  return trimmed
    .replace(/^\||\|$/g, "")
    .split("|")
    .map((cell) =>
      cell
        .trim()
        .replace(/\*\*(.+?)\*\*/g, "$1")
        .replace(/`([^`]+)`/g, "$1"),
    );
}

const isSeparator = (cells: readonly string[]) =>
  cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell));

function tablesToCode(markdown: string) {
  const lines = markdown.split("\n");
  const out: string[] = [];
  let fenced = false;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";

    if (line.trimStart().startsWith("```")) fenced = !fenced;

    const header = fenced ? undefined : tableCells(line);
    const separator = header && tableCells(lines[index + 1] ?? "");

    if (!header || !separator || !isSeparator(separator)) {
      out.push(line);
      continue;
    }

    const rows = [header];
    let next = index + 2;

    for (; next < lines.length; next++) {
      const cells = tableCells(lines[next] ?? "");

      if (!cells) break;
      rows.push(cells);
    }

    index = next - 1;
    const columns = Math.max(...rows.map((row) => row.length));

    const widths = Array.from({ length: columns }, (_, column) =>
      Math.max(...rows.map((row) => [...(row[column] ?? "")].length)),
    );

    const render = (row: readonly string[]) =>
      widths
        .map((width, column) => {
          const cell = row[column] ?? "";

          return cell + " ".repeat(width - [...cell].length);
        })
        .join("  ")
        .trimEnd();

    out.push(
      "```",
      render(header),
      widths.map((width) => "-".repeat(width)).join("  "),
      ...rows.slice(1).map(render),
      "```",
    );
  }

  return out.join("\n");
}

const indent = (spaces: string) =>
  "\u2003".repeat(Math.ceil(spaces.replace(/\t/g, "  ").length / 2));

export function markdownToSlack(markdown: string) {
  return tablesToCode(markdown)
    .split(/(```[\s\S]*?```|`[^`\n]+`)/g)
    .map((part, index) =>
      index % 2
        ? part
        : part
            .replace(/&/g, "&amp;")
            .replace(/</g, "&lt;")
            .replace(/>/g, "&gt;")
            .replace(/^#{1,6}\s+(.+)$/gm, "*$1*")
            .replace(/\*\*(.+?)\*\*/g, "*$1*")
            .replace(/__(.+?)__/g, "*$1*")
            .replace(/~~(.+?)~~/g, "~$1~")
            .replace(/!?\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "<$2|$1>")
            .replace(/^([ \t]*)[-*+]\s+/gm, (_, spaces: string) => `${indent(spaces)}• `)
            .replace(
              /^([ \t]+)(\d+[.)]\s+)/gm,
              (_, spaces: string, marker: string) => `${indent(spaces)}${marker}`,
            ),
    )
    .join("");
}

export const SLACK_CHUNK = 3_900;

function cut(line: string, size: number) {
  const out: string[] = [];

  const step = Math.max(1, size);

  for (let offset = 0; offset < line.length; offset += step)
    out.push(line.slice(offset, offset + step));

  return out;
}

function packLines(lines: readonly string[], room: number) {
  const out: string[] = [];
  let current: string | undefined;

  for (const line of lines)
    for (const piece of line.length > room ? cut(line, room) : [line]) {
      if (current !== undefined && current.length + 1 + piece.length > room) {
        out.push(current);
        current = undefined;
      }

      current = current === undefined ? piece : `${current}\n${piece}`;
    }

  if (current !== undefined) out.push(current);

  return out;
}

export function splitSlackMessage(text: string, limit = SLACK_CHUNK) {
  const pieces: string[] = [];

  for (const [index, part] of text.split(/(```[\s\S]*?```)/g).entries()) {
    if (index % 2) {
      if (part.length <= limit) {
        pieces.push(part);
        continue;
      }

      const newline = part.indexOf("\n");
      const first = newline < 0 ? "```" : part.slice(0, newline + 1);

      const opener = first.length <= 32 ? first : "```\n";
      const body = part.slice(first.length <= 32 ? first.length : 3, -3).replace(/\n$/, "");
      const room = limit - opener.length - 4;

      for (const run of packLines(body.split("\n"), room))
        pieces.push(`${opener}${opener.endsWith("\n") ? "" : "\n"}${run}\n\`\`\``);

      continue;
    }

    for (const paragraph of part.split(/\n{2,}/)) {
      const trimmed = paragraph.replace(/^\n+|\n+$/g, "");

      if (trimmed.trim()) pieces.push(...packLines(trimmed.split("\n"), limit));
    }
  }

  const messages: string[] = [];

  for (const piece of pieces) {
    const last = messages.at(-1);

    if (last !== undefined && last.length + 2 + piece.length <= limit)
      messages[messages.length - 1] = `${last}\n\n${piece}`;
    else messages.push(piece);
  }

  return messages;
}

export const slackChunks = (markdown: string) => splitSlackMessage(markdownToSlack(markdown));
