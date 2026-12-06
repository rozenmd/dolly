import { Buffer } from "node:buffer";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { PromptImage, storeImages } from "./images";
import { OperationError } from "./operations";
import {
  downloadSlackFile,
  MAX_SLACK_IMAGES,
  postSlackReply,
  readSlackProfile,
  setSlackReaction,
  slackApi,
  slackUserName,
} from "./slack";
import { slackChiefText } from "./slack-message";
import { slackChunks, type SlackDelivery } from "./slack-events";
import type { SlackHost, SlackMessage, SlackPrepared, SlackThread } from "./slack-inbox";

const ImageType = PromptImage.fields.mimeType;
const isImageType = Schema.is(ImageType);

const ChannelInfo = Schema.Struct({
  channel: Schema.Struct({ name: Schema.optional(Schema.String) }),
});

function makeSlackHost(deps: { storage: DurableObjectStorage; screenshots: R2Bucket }): SlackHost {
  const profile = readSlackProfile(deps.storage).pipe(
    Effect.flatMap((value) =>
      value
        ? Effect.succeed(value)
        : Effect.fail(
            new OperationError({
              operation: "slack.profile",
              message: "Slack is not configured",
              details: null,
            }),
          ),
    ),
  );

  const images = (
    token: string,
    files: readonly { url: string; mimetype: typeof ImageType.Type }[],
  ) =>
    Effect.forEach(files, (file) =>
      downloadSlackFile(token, file.url).pipe(
        Effect.map((bytes): PromptImage | null => ({
          mimeType: file.mimetype,
          data: Buffer.from(bytes).toString("base64"),
        })),
        // Skip an image that cannot be inlined rather than failing the message.
        Effect.orElseSucceed(() => null),
      ),
    ).pipe(
      Effect.map((list) => list.filter((image) => image !== null)),
      Effect.flatMap((list) =>
        Effect.tryPromise({
          try: () => storeImages(deps.screenshots, list),
          catch: (cause) =>
            new OperationError({
              operation: "slack.images",
              message: String(cause),
              details: null,
            }),
        }),
      ),
    );

  const prepare = Effect.fn("Slack.prepare")(function* (input: SlackDelivery) {
    const slack = yield* profile;

    const name = yield* slackUserName(slack.botToken, input.user).pipe(
      Effect.orElseSucceed(() => null),
    );

    const channelName =
      input.kind === "direct_message"
        ? null
        : yield* slackApi(slack.botToken, "conversations.info", { channel: input.channel }).pipe(
            Effect.flatMap(Schema.decodeUnknownEffect(ChannelInfo)),
            Effect.map((info) => info.channel.name ?? null),
            Effect.orElseSucceed(() => null),
          );

    const place =
      input.kind === "direct_message" ? "DM" : channelName ? `#${channelName}` : "a channel";

    // Images reach the chief as attachments, at most six; other files are named, not attached.
    const pictures = input.files
      .flatMap((file) => (isImageType(file.mimetype) ? [{ ...file, mimetype: file.mimetype }] : []))
      .slice(0, MAX_SLACK_IMAGES);

    const skipped = input.files
      .filter((file) => !pictures.some((picture) => picture.id === file.id))
      .map((file) => file.name);

    const text = slackChiefText({ text: input.text, name, user: input.user, place, skipped });
    const blocks = pictures.length ? yield* images(slack.botToken, pictures) : [];

    return {
      content: blocks.length ? [{ type: "text" as const, text }, ...blocks] : text,
      entry: {
        channel: input.channel,
        threadTs: input.threadTs,
        ts: input.ts,
        userId: input.user,
        name,
        place,
      },
    } satisfies SlackPrepared;
  });

  const post = Effect.fn("Slack.post")(function* (thread: SlackThread, text: string) {
    const slack = yield* profile;
    yield* postSlackReply(slack.botToken, thread.channel, thread.threadTs, text);
  });

  const reply = Effect.fn("Slack.replyThread")(function* (thread: SlackThread, text: string) {
    for (const chunk of slackChunks(text)) yield* post(thread, chunk);
  });

  const working = Effect.fn("Slack.working")(function* (input: SlackMessage, on: boolean) {
    const slack = yield* profile;
    yield* setSlackReaction(slack.botToken, input.channel, input.ts, "eyes", on);
  });

  const enabled = () =>
    readSlackProfile(deps.storage).pipe(Effect.map((value) => value?.enabled === true));

  return { prepare, post, reply, working, enabled };
}

/** Slack names, attachments and thread replies for the durable delivery tasks. */
export class SlackHostService extends Context.Service<SlackHostService, SlackHost>()(
  "dolly/SlackHost",
) {
  static readonly layer = (deps: { storage: DurableObjectStorage; screenshots: R2Bucket }) =>
    Layer.succeed(SlackHostService, makeSlackHost(deps));
}
