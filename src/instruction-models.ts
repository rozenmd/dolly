import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type DeferredHandle,
  type Message,
  type Model,
} from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { withClientIdentity } from "@earendil-works/pi-ai/utils/identity";
import * as Schema from "effect/Schema";
import * as Result from "effect/Result";

const DeferredEpoch = Schema.Struct({
  instructionProviderSession: Schema.String,
  providerData: Schema.optional(Schema.Json),
});

const changed = "Context changed before the model could complete. Send a new prompt to continue.";

function failure(
  model: Model<Api>,
  errorMessage: string,
  original?: AssistantMessage,
): AssistantMessage {
  return {
    role: "assistant",
    model: model.id,
    provider: model.provider,
    api: model.api,
    content: [],
    timestamp: Date.now(),
    stopReason: "error",
    errorMessage,
    usage: original?.usage ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

function pin(handle: DeferredHandle, session: string): DeferredHandle {
  const data: typeof DeferredEpoch.Type =
    handle.data === undefined
      ? { instructionProviderSession: session }
      : { instructionProviderSession: session, providerData: handle.data };

  return { ...handle, data };
}

function unpin(handle: DeferredHandle) {
  const checked = Schema.decodeUnknownResult(DeferredEpoch)(handle.data);

  if (Result.isFailure(checked)) return undefined;
  const { data: _data, ...rest } = handle;

  return {
    session: checked.success.instructionProviderSession,
    handle:
      checked.success.providerData === undefined
        ? rest
        : { ...rest, data: checked.success.providerData },
  };
}

export class InstructionRequests {
  private readonly approvals = new WeakMap<
    Message,
    { error?: string; fullPrompt?: boolean; unscoped?: boolean }
  >();
  private readonly unscopedSummaries = new Map<string, number>();

  allowUnscoped(messages: Message[]) {
    if (messages[0] !== undefined) this.approvals.set(messages[0], { unscoped: true });

    return messages;
  }

  hasUnscopedSummary(conversation: number) {
    for (const id of this.unscopedSummaries.values()) if (id === conversation) return true;

    return false;
  }

  allowUnscopedSummary(conversation: number, session: string) {
    if (session.startsWith("dolly:")) return;
    this.unscopedSummaries.delete(session);
    this.unscopedSummaries.set(session, conversation);

    if (this.unscopedSummaries.size > 256) {
      const oldest = this.unscopedSummaries.keys().next().value;

      if (oldest !== undefined) this.unscopedSummaries.delete(oldest);
    }
  }

  allow(messages: Message[], fullPrompt = false) {
    if (messages[0] !== undefined) this.approvals.set(messages[0], { fullPrompt });

    return messages;
  }

  refuse(error: string): Message[] {
    const marker = { role: "system" as const, content: "", timestamp: Date.now() };
    this.approvals.set(marker, { error });

    return [marker];
  }

  wrap(
    models: Models,
    check: (session: string, purpose: "summary" | "deferred") => Promise<string | null>,
    isExcludedHost: () => boolean = () => false,
    hasStoredExclusion: () => boolean = () => false,
    prepareSummary?: (
      session: string,
      messages: readonly Message[],
      conversation?: number,
    ) => Promise<readonly Message[]>,
  ): Models {
    const compatible = withClientIdentity(models, {});

    return {
      ...compatible,
      streamSimple: (model, context, options) => {
        const first = context.messages[0];
        const approval = first && this.approvals.get(first);
        const session = options?.sessionId;

        if (approval === undefined || approval.error !== undefined) {
          const output = createAssistantMessageEventStream();
          output.push({
            type: "error",
            reason: "error",
            error: failure(
              model,
              approval?.error ??
                "Instruction policy could not be resolved. No model request was made.",
            ),
          });

          return output;
        }

        const stream = compatible.streamSimple(model, context, {
          ...options,
          ...(approval.fullPrompt && { disableContinuation: true }),
        });

        if (session === undefined || (approval.unscoped && hasStoredExclusion())) return stream;
        const fence = approval.unscoped ? "unscoped" : session;
        const output = createAssistantMessageEventStream();
        void (async () => {
          try {
            for await (const event of stream)
              output.push(
                event.type === "done" && event.message.deferred !== undefined
                  ? {
                      ...event,
                      message: { ...event.message, deferred: pin(event.message.deferred, fence) },
                    }
                  : event,
              );
            const result = await stream.result();
            output.end(
              result.deferred === undefined
                ? result
                : { ...result, deferred: pin(result.deferred, fence) },
            );
          } catch {
            output.end(failure(model, "The model stream could not be read."));
          }
        })();

        return output;
      },
      completeSimple: async (model, context, options) => {
        const session = options?.sessionId;

        if (session === undefined) return failure(model, changed);

        const unscoped = this.unscopedSummaries.get(session);

        if (isExcludedHost() || unscoped !== undefined) {
          const messages = await prepareSummary?.(session, context.messages, unscoped);

          return compatible.completeSimple(
            model,
            messages === undefined ? context : { ...context, messages: [...messages] },
            options,
          );
        }

        const refused = await check(session, "summary");

        if (refused !== null) return failure(model, refused);

        const messages =
          prepareSummary === undefined
            ? context.messages
            : await prepareSummary(session, context.messages);

        const result = await compatible.completeSimple(
          model,
          { ...context, messages: [...messages] },
          {
            ...options,
            sessionId: crypto.randomUUID(),
          },
        );

        const stale = await check(session, "summary");

        return stale === null ? result : failure(model, stale, result);
      },
      fetchDeferred: async (model, handle, options) => {
        const bound = unpin(handle);

        if (bound === undefined)
          return hasStoredExclusion()
            ? compatible.fetchDeferred(model, handle, options)
            : failure(model, changed);

        if (bound.session === "unscoped") {
          const result = await compatible.fetchDeferred(model, bound.handle, options);

          return result.deferred === undefined
            ? result
            : { ...result, deferred: pin(result.deferred, bound.session) };
        }

        const refused = await check(bound.session, "deferred");

        if (refused !== null) {
          void compatible.cancelDeferred(model, bound.handle).catch(() => undefined);

          return failure(model, refused);
        }

        const result = await compatible.fetchDeferred(model, bound.handle, options);
        const stale = await check(bound.session, "deferred");

        if (stale !== null) return failure(model, stale, result);

        return result.deferred === undefined
          ? result
          : { ...result, deferred: pin(result.deferred, bound.session) };
      },
      cancelDeferred: (model, handle, options) =>
        compatible.cancelDeferred(model, unpin(handle)?.handle ?? handle, options),
    };
  }
}
