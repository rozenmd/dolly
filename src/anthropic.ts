import type { Model, StreamFunction, StreamOptions } from "@earendil-works/pi-ai";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { stream, streamSimple } from "@earendil-works/pi-ai/api/anthropic-messages";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Credentials } from "./credentials";
import { AnthropicModel, modelInput } from "./models";
import { redact } from "./diagnostics";
import { attempt } from "./operations";
import { observeUsage } from "./usage";
import { CLAUDE_CODE_API_KEY, CLAUDE_CODE_BASE_URL } from "./claude-code";

type AnthropicStream = typeof streamSimple;

export type ClaudeCodeRoute = {
  readonly active: () => boolean;
  readonly fetch: (request: Request) => Promise<Response>;
};

function viaClaudeCode<TOptions extends StreamOptions>(
  fn: StreamFunction<"anthropic-messages", TOptions>,
  route: ClaudeCodeRoute,
): StreamFunction<"anthropic-messages", TOptions> {
  return (model, context, options) => {
    if (!route.active()) return fn(model, context, options);

    const headers = new Headers();

    for (const [name, value] of Object.entries(options?.headers ?? {}))
      if (value !== null) headers.set(name, value);

    headers.set("x-dolly-context-window", String(model.contextWindow));

    if (options?.sessionId) headers.set("x-dolly-session", options.sessionId);

    const bridged = Object.assign({}, options, {
      apiKey: CLAUDE_CODE_API_KEY,
      headers: Object.fromEntries(headers),
      disableContinuation: true,
      fetch: options?.fetch ?? claudeCodeFetch(route),
    });

    return fn(
      {
        ...model,
        baseUrl: CLAUDE_CODE_BASE_URL,

        compat: {
          ...model.compat,
          supportsMessageThreads: false,
          supportsMidConvoEffort: false,
          supportsMidConvoSystemMessages: false,
        },
      },
      context,
      bridged,
    );
  };
}

export const claudeCodeFetch =
  (route: ClaudeCodeRoute): typeof fetch =>
  (input, init) =>
    route.fetch(new Request(input, init));

type ProbeObservation = {
  value: {
    status: number;
    contentType: string;
    requestId: string | null;
    rayId: string | null;
  } | null;
};

export const AnthropicSetup = Schema.Struct({
  token: Schema.String.check(Schema.isMaxLength(8192)),
});

export const AnthropicProbe = Schema.Struct({ model: Schema.optional(modelInput(AnthropicModel)) });

const OPUS_5_6 = {
  id: "claude-opus-5-6",
  name: "Claude Opus 5.6",
  api: "anthropic-messages",
  provider: "anthropic",
  baseUrl: "https://api.anthropic.com",
  reasoning: true,
  input: ["text", "image"],
  cost: {
    input: 4,
    output: 20,
    cacheRead: 0.2,
    cacheWrite: 5,
  },
  contextWindow: 1000000,
  maxTokens: 128000,
  thinkingLevelMap: {
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: "xhigh",
    max: "max",
    off: null,
  },
  compat: {
    forceAdaptiveThinking: true,
    supportsTemperature: false,
    supportsMidConvoEffort: true,
    supportsMidConvoSystemMessages: true,
    supportsMidConvoToolChanges: true,
    supportsStrictTools: true,
  },
  promptCache: {
    short: 300,
    long: 3600,
  },
  inputLimits: {
    maxRequestBytes: 33554432,
    images: {
      maxPerRequest: 600,
      resize: {
        maxWidth: 2000,
        maxHeight: 2000,
        maxBytes: 4718592,
        jpegQuality: 80,
      },
    },
  },
  type: "chat",
} satisfies Model<"anthropic-messages">;

export function claudeProvider(
  onHeaders?: (headers: Record<string, string>) => void,
  wrapStream: (fn: AnthropicStream) => AnthropicStream = (fn) => fn,
  claudeCode?: ClaudeCodeRoute,
) {
  const provider = anthropicProvider();
  const models = provider.getModels();
  const routed = claudeCode ? viaClaudeCode(stream, claudeCode) : stream;
  const routedSimple = claudeCode ? viaClaudeCode(streamSimple, claudeCode) : streamSimple;

  return createProvider({
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    models: models.some(({ id }) => id === OPUS_5_6.id) ? models : [...models, OPUS_5_6],
    auth: { apiKey: provider.auth.apiKey },
    api: onHeaders
      ? {
          stream: observeUsage(routed, onHeaders),
          streamSimple: wrapStream(observeUsage(routedSimple, onHeaders)),
        }
      : { stream: routed, streamSimple: wrapStream(routedSimple) },
  });
}

export const anthropicStatus = (credentials: Credentials) =>
  credentials
    .get("anthropic")
    .pipe(Effect.map((credential) => ({ connected: Option.isSome(credential) })));

export const saveAnthropic = (credentials: Credentials, input: typeof AnthropicSetup.Type) =>
  credentials.locked(
    Effect.gen(function* () {
      const token = input.token.replace(/\s+/g, "");

      if (!/^sk-ant-oat01-[A-Za-z0-9_-]{20,}$/.test(token))
        return {
          error:
            "Paste a Claude subscription token generated by claude setup-token, not an API key.",
        };
      yield* credentials.put("anthropic", { type: "api_key", key: token });

      return { connected: true };
    }),
  );

export const testAnthropic = (
  credentials: Credentials,
  input: typeof AnthropicProbe.Type,
  claudeCode?: ClaudeCodeRoute,
) =>
  Effect.gen(function* () {
    const credential = Option.getOrUndefined(yield* credentials.get("anthropic"));

    if (credential?.type !== "api_key" || !credential.key) return { error: "Connect Claude first" };
    const token = credential.key;
    const models = createModels({ credentials });
    const provider = claudeProvider(undefined, undefined, claudeCode);
    models.setProvider(provider);
    const viaClaudeCode = claudeCode?.active() === true;

    const model = provider
      .getModels()
      .find((candidate) => candidate.id === (input.model ?? "claude-haiku-5-5"));

    if (!model) return { error: "Unknown Claude model" };
    const upstream: ProbeObservation = { value: null };
    const started = Date.now();

    const response = yield* attempt("anthropic.probe", (signal) =>
      models.completeSimple(
        model,
        {
          messages: [{ role: "user", content: "Reply with OK.", timestamp: Date.now() }],
        },
        {
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
          maxTokens: 32,
          maxRetries: 0,
          fetch: async (url, init) => {
            const response =
              viaClaudeCode && claudeCode
                ? await claudeCode.fetch(new Request(url, init))
                : await fetch(url, { ...init, redirect: "manual" });

            const header = (name: string) => {
              const value = response.headers.get(name);

              return value === null ? null : redact(value, [token]).slice(0, 256);
            };

            upstream.value = {
              status: response.status,
              contentType: header("content-type") ?? "",
              requestId: header("request-id"),
              rayId: header("cf-ray"),
            };

            return response;
          },
        },
      ),
    ).pipe(
      Effect.map((message) => ({ message })),
      Effect.catchTag("OperationError", (error) =>
        Effect.succeed({ error: redact(error.message, [token]) }),
      ),
    );

    const ok =
      "message" in response &&
      response.message.stopReason !== "error" &&
      response.message.stopReason !== "aborted" &&
      response.message.content.some((block) => block.type === "text" && block.text.trim());

    const error = "error" in response ? response.error : response.message.errorMessage;
    const diagnostic = upstream.value;

    return {
      ok,
      model: model.id,
      durationMs: Date.now() - started,
      upstream: diagnostic,
      message: ok
        ? viaClaudeCode
          ? "Claude returned a live inference response through Claude Code."
          : "Claude returned a live inference response from this Worker."
        : diagnostic?.contentType.includes("text/html")
          ? `Anthropic returned HTTP ${diagnostic.status} HTML instead of a model response. This may be an upstream edge block.`
          : redact(error ?? "No text response was returned", [token]).slice(0, 1024),
    };
  });

export const claudeCodeUpstream = (credentials: Credentials, request: Request) =>
  Effect.gen(function* () {
    const credential = Option.getOrUndefined(yield* credentials.get("anthropic"));

    if (credential?.type !== "api_key" || !credential.key)
      return Response.json(
        { type: "error", error: { type: "authentication_error", message: "Connect Claude first" } },
        { status: 401 },
      );

    const headers = new Headers(request.headers);

    for (const name of ["authorization", "x-api-key", "cookie", "proxy-authorization", "host"])
      headers.delete(name);
    headers.set("authorization", `Bearer ${credential.key}`);
    const key = credential.key;

    return yield* attempt("claude-code.upstream", (signal) =>
      fetch(request.url, {
        method: request.method,
        headers,
        body: request.body,
        redirect: "manual",
        signal: AbortSignal.any([signal, request.signal]),
      }),
    ).pipe(
      Effect.catchTag("OperationError", (error) =>
        Effect.succeed(
          Response.json(
            { type: "error", error: { type: "api_error", message: redact(error.message, [key]) } },
            { status: 502 },
          ),
        ),
      ),
    );
  });
