import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Repository } from "./github-contracts";
import { Login } from "./github-webhook";
import { integrationJson } from "./integration-http";
import { attempt, OperationError } from "./operations";
import { SlackId } from "./slack-events";
import {
  buildSlackManifest,
  SLACK_BOT_EVENTS,
  SLACK_SCOPE_GROUPS,
  slackCreateAppUrl,
} from "./slack-manifest";

const BotToken = Schema.String.check(Schema.isPattern(/^xoxb-[A-Za-z0-9-]{10,250}$/));
const SigningSecret = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32,64}$/));

/**
 * A teammate who may start sessions from Slack, by Slack member ID (the only thing a Slack
 * event proves about its sender), with the GitHub login the work is attributed to.
 */
export const SlackMember = Schema.Struct({
  slackId: SlackId,
  github: Schema.NullOr(Login),
});

export type SlackMember = typeof SlackMember.Type;

const MAX_SLACK_MEMBERS = 200;
const SlackMembers = Schema.Array(SlackMember).check(Schema.isMaxLength(MAX_SLACK_MEMBERS));

/** What the setup form sends. Omitted secrets keep their saved values; "" clears optional fields. */
export const SlackSetup = Schema.Struct({
  enabled: Schema.Boolean,
  botToken: Schema.optional(BotToken),
  signingSecret: Schema.optional(SigningSecret),
  /** No longer read (Slack messages go to the chief of staff); kept when omitted. */
  defaultRepository: Schema.optional(Schema.Union([Repository, Schema.Literal("")])),
});

/** The whole teammate list, saved on its own so editing one person never touches the credentials. */
export const SlackMembersUpdate = Schema.Struct({ members: SlackMembers });

export type SlackSetup = typeof SlackSetup.Type;

export const SlackProfile = Schema.Struct({
  enabled: Schema.Boolean,
  botToken: BotToken,
  signingSecret: SigningSecret,
  /** Who may message the chief of staff from Slack (SLACK_SENDER_RULE decides what empty means). */
  members: Schema.optional(SlackMembers),
  /** Profiles saved before `members` held a single allowed sender. */
  allowedUserId: Schema.optional(Schema.NullOr(SlackId)),
  /** Where the per-thread Slack sessions of older versions checked out; no longer read. */
  defaultRepository: Schema.NullOr(Repository),
  teamId: Schema.String,
  teamName: Schema.String,
  botUserId: Schema.String,
});

export type SlackProfile = typeof SlackProfile.Type;

/** The saved teammates, reading a single legacy allowed sender as a member without a login. */
export function slackMembers(profile: SlackProfile): readonly SlackMember[] {
  if (profile.members) return profile.members;

  return profile.allowedUserId ? [{ slackId: profile.allowedUserId, github: null }] : [];
}

const SlackResponse = Schema.Struct({ ok: Schema.Boolean, error: Schema.optional(Schema.String) });

const decodeProfile = Schema.decodeUnknownEffect(SlackProfile);

export const readSlackProfile = (storage: DurableObjectStorage) =>
  attempt("slack.read", () => storage.get("slack:profile")).pipe(
    Effect.flatMap((raw) =>
      raw === undefined
        ? Effect.succeed(null)
        : decodeProfile(raw).pipe(Effect.orElseSucceed(() => null)),
    ),
  );

/** Call a Slack Web API method with the bot token. Slack reports failures as `ok: false` with HTTP 200. */
export const slackApi = Effect.fn("Slack.api")(function* (
  token: string,
  method: string,
  body: Readonly<Record<string, string | number | boolean>>,
) {
  const json = yield* integrationJson(`https://slack.com/api/${method}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify(body),
  });

  const status = yield* Schema.decodeUnknownEffect(SlackResponse)(json).pipe(
    Effect.mapError(
      () =>
        new OperationError({
          operation: `slack.${method}`,
          message: "Slack returned an unexpected response",
          details: null,
        }),
    ),
  );

  if (!status.ok)
    return yield* new OperationError({
      operation: `slack.${method}`,
      message: `Slack ${method} failed: ${status.error ?? "unknown_error"}`,
      details: { error: status.error ?? null },
    });

  return json;
});

const AuthTest = Schema.Struct({
  team_id: Schema.String,
  team: Schema.String,
  user_id: Schema.String,
});

export const configureSlack = Effect.fn("Slack.configure")(function* (
  storage: DurableObjectStorage,
  input: typeof SlackSetup.Type,
) {
  const saved = yield* readSlackProfile(storage);
  const botToken = input.botToken ?? saved?.botToken;
  const signingSecret = input.signingSecret ?? saved?.signingSecret;

  if (!botToken || !signingSecret)
    return { error: "Paste the bot token (xoxb-…) and signing secret from your Slack app." };

  // auth.test proves the token works and names the workspace whose members are not external.
  const identity = yield* slackApi(botToken, "auth.test", {}).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(AuthTest)),
    Effect.map((value) => ({ ok: true as const, value })),
    Effect.catch((error) => Effect.succeed({ ok: false as const, message: error.message })),
  );

  if (!identity.ok) return { error: `Slack rejected the bot token: ${identity.message}` };

  const profile: SlackProfile = {
    enabled: input.enabled,
    botToken,
    signingSecret,
    // Reconnecting keeps the teammates; they are edited separately.
    members: saved ? slackMembers(saved) : [],
    defaultRepository:
      input.defaultRepository === undefined
        ? (saved?.defaultRepository ?? null)
        : input.defaultRepository || null,
    teamId: identity.value.team_id,
    teamName: identity.value.team,
    botUserId: identity.value.user_id,
  };

  yield* attempt("slack.save", () => storage.put("slack:profile", profile));

  return { configured: true };
});

/** Replace the teammate list. One entry per Slack member ID and per GitHub login; the last wins. */
export const saveSlackMembers = Effect.fn("Slack.saveMembers")(function* (
  storage: DurableObjectStorage,
  members: readonly SlackMember[],
) {
  const saved = yield* readSlackProfile(storage);

  if (!saved) return { error: "Connect Slack before adding teammates." };

  const byLogin = new Map<string, SlackMember>();

  for (const member of members)
    byLogin.set(member.github?.toLowerCase() ?? `slack:${member.slackId}`, member);

  const unique = [
    ...new Map([...byLogin.values()].map((member) => [member.slackId, member])).values(),
  ];

  const { allowedUserId: _legacy, ...rest } = saved;
  const profile: SlackProfile = { ...rest, members: unique };

  yield* attempt("slack.members.save", () => storage.put("slack:profile", profile));

  return { members: unique };
});

/** The web app's origin, recorded from signed-in requests so Slack replies can link to sessions. */
const PUBLIC_BASE_URL_KEY = "slack:public-base-url";

export const rememberPublicBaseUrl = Effect.fn("Slack.rememberPublicBaseUrl")(function* (
  storage: DurableObjectStorage,
  url: string,
) {
  if (!url.startsWith("https://")) return;

  const saved = yield* attempt("slack.base-url.read", () =>
    storage.get<string>(PUBLIC_BASE_URL_KEY),
  );

  if (saved !== url)
    yield* attempt("slack.base-url.save", () => storage.put(PUBLIC_BASE_URL_KEY, url));
});

export const readPublicBaseUrl = (storage: DurableObjectStorage) =>
  attempt("slack.base-url.read", () => storage.get<string>(PUBLIC_BASE_URL_KEY)).pipe(
    Effect.map((url) => url ?? null),
  );

const isRepeatedReaction = Schema.is(
  Schema.Struct({ error: Schema.Literals(["already_reacted", "no_reaction"]) }),
);

/** Add or remove a reaction. Repeats are not failures, so retries stay idempotent. */
export const setSlackReaction = Effect.fn("Slack.reaction")(function* (
  token: string,
  channel: string,
  ts: string,
  name: string,
  on: boolean,
) {
  yield* slackApi(token, on ? "reactions.add" : "reactions.remove", {
    channel,
    timestamp: ts,
    name,
  }).pipe(
    Effect.catchTag("OperationError", (error) =>
      isRepeatedReaction(error.details) ? Effect.void : Effect.fail(error),
    ),
  );
});

export const removeSlack = (storage: DurableObjectStorage) =>
  attempt("slack.delete", () => storage.delete("slack:profile")).pipe(
    Effect.as({ configured: false }),
  );

/** Public status: never the token or signing secret. */
export const slackStatus = Effect.fn("Slack.status")(function* (
  storage: DurableObjectStorage,
  urls: { ingress: string; publicBaseUrl: string },
) {
  const profile = yield* readSlackProfile(storage);
  const webhookBaseUrl = urls.ingress.replace(/\/hooks\/github$/, "");

  const manifestOptions =
    webhookBaseUrl && urls.publicBaseUrl
      ? { webhookBaseUrl, publicBaseUrl: urls.publicBaseUrl, appName: "Dolly" }
      : null;

  return {
    configured: profile !== null,
    enabled: profile?.enabled ?? false,
    members: profile ? slackMembers(profile) : [],
    defaultRepository: profile?.defaultRepository ?? null,
    teamName: profile?.teamName ?? null,
    botUserId: profile?.botUserId ?? null,
    eventsUrl: webhookBaseUrl ? `${webhookBaseUrl}/slack/events` : null,
    actionsUrl: webhookBaseUrl ? `${webhookBaseUrl}/slack/actions` : null,
    createAppUrl: manifestOptions ? slackCreateAppUrl(manifestOptions) : null,
    /** Pretty JSON for Slack's "From a manifest" box, when the pre-filled link is not used. */
    manifest: manifestOptions ? JSON.stringify(buildSlackManifest(manifestOptions), null, 2) : null,
    scopes: SLACK_SCOPE_GROUPS,
    events: SLACK_BOT_EVENTS,
  };
});

const UserInfo = Schema.Struct({
  user: Schema.Struct({
    real_name: Schema.optional(Schema.String),
    profile: Schema.optional(
      Schema.Struct({
        display_name: Schema.optional(Schema.String),
        real_name: Schema.optional(Schema.String),
      }),
    ),
  }),
});

/** A sender's Slack name, for reading only: authorization never depends on it. */
export const slackUserName = Effect.fn("Slack.userName")(function* (token: string, user: string) {
  const info = yield* slackApi(token, "users.info", { user }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(UserInfo)),
  );

  const name =
    info.user.profile?.display_name?.trim() ||
    info.user.profile?.real_name?.trim() ||
    info.user.real_name?.trim() ||
    "";

  // Names are user-controlled; keep them to one short line in the prompt.
  return name.replace(/\s+/g, " ").slice(0, 80) || null;
});

/** Post one message in a thread. Callers split long text first (slack-events.ts splitSlackMessage). */
export const postSlackReply = Effect.fn("Slack.reply")(function* (
  token: string,
  channel: string,
  threadTs: string,
  text: string,
) {
  yield* slackApi(token, "chat.postMessage", {
    channel,
    thread_ts: threadTs,
    text: text || " ",
    unfurl_links: false,
  });
});

/** Image attachments are read with the bot token: at most six, skipping any over 4 MiB. */
export const MAX_SLACK_IMAGES = 6;
export const MAX_SLACK_IMAGE_BYTES = 4 * 1024 * 1024;

export const downloadSlackFile = Effect.fn("Slack.download")(function* (
  token: string,
  url: string,
) {
  if (!url.startsWith("https://files.slack.com/"))
    return yield* new OperationError({
      operation: "slack.download",
      message: "Unexpected Slack file URL",
      details: null,
    });

  const response = yield* attempt("slack.download", (signal) =>
    fetch(url, { headers: { Authorization: `Bearer ${token}` }, redirect: "manual", signal }),
  );

  if (!response.ok)
    return yield* new OperationError({
      operation: "slack.download",
      message: `Slack file download returned HTTP ${response.status}`,
      details: { status: response.status },
    });
  const bytes = yield* attempt("slack.download.read", () => response.arrayBuffer());

  if (bytes.byteLength > MAX_SLACK_IMAGE_BYTES)
    return yield* new OperationError({
      operation: "slack.download",
      message: "Slack image exceeds 4 MiB",
      details: null,
    });

  return new Uint8Array(bytes);
});
