import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type Model,
  type StreamFunction,
  type StreamOptions,
} from "@earendil-works/pi-ai";
import type { InboxState } from "@earendil-works/pi-durable";

export const STEER_TOOL_SKIP =
  "Skipped because the user sent new instructions. Read them before choosing the next tool.";

export function steerQueued(inbox: InboxState | undefined) {
  return inbox?.items.some((item) => item.mode === "steer") === true;
}

export function steerInterrupts(inbox: InboxState | undefined) {
  return steerQueued(inbox) && !inbox?.items.some((item) => item.mode === "followUp");
}

export function responseHasOutput(message: AssistantMessage | undefined) {
  return (
    message?.content.some(
      (block) =>
        block.type === "toolCall" || (block.type === "text" && block.text.trim().length > 0),
    ) === true
  );
}

type Request = {
  readonly conversationId: string;
  readonly controller: AbortController;
  partial?: AssistantMessage;
  interrupted: boolean;
};

type Binding = { readonly conversationId: string; steerPending: boolean };

export class SteerInterrupts {
  private readonly bindings = new Map<string, Binding>();
  private readonly requests = new Set<Request>();

  bind(sessionId: string, conversationId: string, steerPending: boolean) {
    this.bindings.set(sessionId, { conversationId, steerPending });
  }

  interrupt(conversationId: string) {
    let interrupted = false;

    for (const binding of this.bindings.values())
      if (binding.conversationId === conversationId) {
        binding.steerPending = true;
        interrupted = true;
      }

    for (const request of this.requests) {
      if (request.conversationId !== conversationId || request.interrupted) continue;

      if (responseHasOutput(request.partial)) continue;

      request.interrupted = true;
      request.controller.abort();
      interrupted = true;
    }

    return interrupted;
  }

  wrap<TApi extends Api, TOptions extends StreamOptions>(
    fn: StreamFunction<TApi, TOptions>,
  ): StreamFunction<TApi, TOptions> {
    return (model, context, options) => {
      const sessionId = options?.sessionId;
      const binding = sessionId === undefined ? undefined : this.bindings.get(sessionId);

      if (!binding || sessionId === undefined) return fn(model, context, options);
      this.bindings.delete(sessionId);

      const output = createAssistantMessageEventStream();

      if (binding.steerPending) {
        output.push({ type: "done", reason: "stop", message: interruptedMessage(model) });
        output.end();

        return output;
      }

      const controller = new AbortController();

      const request: Request = {
        conversationId: binding.conversationId,
        controller,
        interrupted: false,
      };

      const signal = options?.signal
        ? AbortSignal.any([options.signal, controller.signal])
        : controller.signal;

      this.requests.add(request);

      void (async () => {
        try {
          const upstream = fn(model, context, Object.assign({}, options, { signal }));

          for await (const event of upstream) {
            if (event.type === "done") {
              output.push(event);

              return;
            }

            if (event.type === "error") {
                                                                                                      
              output.push(
                request.interrupted && !options?.signal?.aborted
                  ? {
                      type: "done",
                      reason: "stop",
                      message: interruptedMessage(model, request.partial ?? event.error),
                    }
                  : event,
              );

              return;
            }

            request.partial = event.partial;

            if (!request.interrupted) output.push(event);
          }

          const result = await upstream.result();

          output.end(
            request.interrupted && result.stopReason === "aborted" && !options?.signal?.aborted
              ? interruptedMessage(model, result)
              : result,
          );
        } catch (cause) {
          output.push({
            type: "error",
            reason: options?.signal?.aborted ? "aborted" : "error",
            error: {
              ...interruptedMessage(model, request.partial),
              stopReason: options?.signal?.aborted ? "aborted" : "error",
              errorMessage: cause instanceof Error ? cause.message : String(cause),
            },
          });
        } finally {
          this.requests.delete(request);
          output.end();
        }
      })();

      return output;
    };
  }
}

function interruptedMessage(model: Model<Api>, from?: AssistantMessage): AssistantMessage {
  const { errorMessage: _error, ...base } = from ?? {
    role: "assistant" as const,
    content: [],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop" as const,
    timestamp: Date.now(),
  };

  return { ...base, content: [], stopReason: "stop" };
}
