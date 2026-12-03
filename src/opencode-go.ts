import type {
  Api,
  Model,
  ProviderStreams,
  SimpleStreamOptions,
  StreamFunction,
  StreamOptions,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { createModels, createProvider } from "@earendil-works/pi-ai/models";
import { OPENCODE_GO_MODELS } from "@earendil-works/pi-ai/providers/opencode-go.models";
import { withOpenCodeSessionHeader } from "@earendil-works/pi-ai/providers/opencode-headers";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Credentials } from "./credentials";
import { exceptionDetails, redact } from "./diagnostics";
import {
  CHEAPEST_MODEL,
  OPENCODE_GO_PREFIX,
  opencodeGoCatalogIds,
  OpenCodeGoModel,
} from "./models";
import { attempt } from "./operations";
import {
  OPENCODE_GO_USER_AGENT,
  OpenCodeGoUsageError,
  fetchOpenCodeGoUsage,
  observeUsage,
  type ProviderUsage,
} from "./usage";

export const OPENCODE_GO = "opencode-go";

/** The catalog id Go knows a Dolly model id by: `opencode-go/glm-5.3` → `glm-5.3`. */
export const wireModelId = (id: string) =>
  id.startsWith(OPENCODE_GO_PREFIX) ? id.slice(OPENCODE_GO_PREFIX.length) : id;

/**
 * The curated Go models, with Dolly's prefixed ids, from Pi's `opencode-go` catalog. Each keeps
 * its catalog API, base URL (under opencode.ai/inference/go), inputs and costs: Pi turns images
 * into a placeholder for a text-only model (GLM-5.3), and attached PDFs go out as files only on
 * the Anthropic Messages and Responses APIs (documents.ts), so Kimi and GLM, on Chat Completions,
 * see only the PDF's one-line reference.
 */
export const opencodeGoModels = (): Model<Api>[] =>
  opencodeGoCatalogIds.map((id) => ({
    ...OPENCODE_GO_MODELS[id],
    id: `${OPENCODE_GO_PREFIX}${id}`,
  }));

/**
 * Every Go request names Dolly in its User-Agent and Go attribution header, and sends the bare
 * catalog id: Dolly's ids are prefixed, Go's aren't. The prefix is swapped in the request body
 * after every other payload hook ran, so the transcript and usage keep Dolly's id. Pi's own
 * wrapper (opencode-headers.js) adds `x-opencode-session` from the conversation's stable
 * provider session id.
 */
function forGo<TApi extends Api, TOptions extends StreamOptions>(
  fn: StreamFunction<TApi, TOptions>,
): StreamFunction<TApi, TOptions> {
  return (model, context, options) => {
    const wire = wireModelId(model.id);

    const onPayload: NonNullable<TOptions["onPayload"]> = async (payload, payloadModel) => {
      const next = (await options?.onPayload?.(payload, payloadModel)) ?? payload;
      const body = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Unknown))(next);

      return Option.isSome(body) && body.value.model === model.id
        ? { ...body.value, model: wire }
        : next;
    };

    const sent = Object.assign({}, options, {
      identity: {
        ...options?.identity,
        userAgent: { custom: OPENCODE_GO_USER_AGENT },
        attribution: { name: "dolly", url: "https://github.com/rozenmd/dolly" },
      },
      onPayload,
    });

    return fn(model, context, sent);
  };
}

type GoStream = StreamFunction<Api, SimpleStreamOptions>;

/**
 * The OpenCode Go provider, limited to the curated models and authenticated by the Console API
 * key saved in Settings (`credential:opencode-go`) rather than `OPENCODE_API_KEY`. Like Pi's own
 * `opencodeGoProvider`, each API is wrapped by Pi's `withOpenCodeSessionHeader`; only the APIs
 * the curated models use are loaded (Pi's also carries Gemini's, which none of them need).
 */
export function opencodeGoProvider(
  onHeaders?: (headers: Record<string, string>) => void,
  wrapStream: (fn: GoStream) => GoStream = (fn) => fn,
) {
  const go = (api: ProviderStreams) => {
    const streams = withOpenCodeSessionHeader(api);
    const stream = forGo<Api, StreamOptions>((...args) => streams.stream(...args));

    const streamSimple = forGo<Api, SimpleStreamOptions>((...args) =>
      streams.streamSimple(...args),
    );

    return onHeaders
      ? {
          stream: observeUsage(stream, onHeaders),
          streamSimple: wrapStream(observeUsage(streamSimple, onHeaders)),
        }
      : { stream, streamSimple: wrapStream(streamSimple) };
  };

  return createProvider({
    id: OPENCODE_GO,
    name: "OpenCode Go",
    models: opencodeGoModels(),
    auth: {
      apiKey: {
        name: "OpenCode Go API key",
        resolve: async ({ credential }) =>
          credential?.type === "api_key" && credential.key
            ? { auth: { apiKey: credential.key }, source: "OpenCode Go settings" }
            : undefined,
      },
    },
    api: {
      "anthropic-messages": go(anthropicMessagesApi()),
      "openai-completions": go(openAICompletionsApi()),
      "openai-responses": go(openAIResponsesApi()),
    },
  });
}

/** What the probe's request got back: enough to tell an edge block from a model answer. */
type ProbeObservation = { value: { status: number; contentType: string } | null };

export const OpenCodeGoSetup = Schema.Struct({
  key: Schema.String.check(Schema.isMaxLength(1024)),
});

export const OpenCodeGoProbe = Schema.Struct({ model: Schema.optional(OpenCodeGoModel) });

export const opencodeGoStatus = (credentials: Credentials) =>
  credentials
    .get(OPENCODE_GO)
    .pipe(Effect.map((credential) => ({ connected: Option.isSome(credential) })));

/**
 * Save a Console API key once Go accepts it. The check reads Go's usage meters, which costs no
 * inference: 401 means the key is wrong, 403 that Go doesn't cover it (no active subscription).
 * The meters it returns become the first usage report.
 */
export const saveOpenCodeGo = (
  credentials: Credentials,
  input: typeof OpenCodeGoSetup.Type,
  onUsage: (usage: ProviderUsage) => Promise<void>,
) =>
  Effect.gen(function* () {
    const key = input.key.trim();

    if (!/^[\x21-\x7e]{16,512}$/.test(key))
      return { error: "Paste an OpenCode Console API key (oc_sk_…)." };

    const checked = yield* Effect.tryPromise({
      try: (signal) =>
        fetchOpenCodeGoUsage(key, AbortSignal.any([signal, AbortSignal.timeout(15_000)])),
      // Keep Go's status: it says whether the key or the subscription is the problem.
      catch: (cause) =>
        cause instanceof OpenCodeGoUsageError
          ? cause
          : new OpenCodeGoUsageError(0, exceptionDetails(cause, [key]).message),
    }).pipe(
      Effect.map((windows) => ({ windows })),
      Effect.catch((cause) => {
        const message = Match.value(cause.status).pipe(
          Match.when(
            401,
            () => "OpenCode rejected this key. Create a new API key in the OpenCode Console.",
          ),
          Match.when(
            403,
            () => `OpenCode Go doesn't cover this key: ${redact(cause.message, [key])}`,
          ),
          Match.orElse(
            () => `Could not check the key with OpenCode Go: ${redact(cause.message, [key])}`,
          ),
        );

        return Effect.succeed({ error: message.slice(0, 512) });
      }),
    );

    if ("error" in checked) return checked;

    yield* credentials.locked(credentials.put(OPENCODE_GO, { type: "api_key", key }));

    if (checked.windows.length > 0)
      yield* Effect.promise(() =>
        onUsage({
          providerId: OPENCODE_GO,
          windows: checked.windows,
          observedAt: Date.now(),
          source: "live",
        }).catch(() => {}),
      );

    return { connected: true };
  });

/** Explicit, bounded, real inference probe on the cheapest Go model. No retries or tools. */
export const testOpenCodeGo = (credentials: Credentials, input: typeof OpenCodeGoProbe.Type) =>
  Effect.gen(function* () {
    const credential = Option.getOrUndefined(yield* credentials.get(OPENCODE_GO));

    if (credential?.type !== "api_key" || !credential.key)
      return { error: "Connect OpenCode Go first" };
    const key = credential.key;
    const models = createModels({ credentials });
    const provider = opencodeGoProvider();
    models.setProvider(provider);
    const wanted = input.model ?? CHEAPEST_MODEL[OPENCODE_GO];
    const model = provider.getModels().find((candidate) => candidate.id === wanted);

    if (!model) return { error: "Unknown OpenCode Go model" };
    const upstream: ProbeObservation = { value: null };
    const started = Date.now();

    const response = yield* attempt("opencode-go.probe", (signal) =>
      models.completeSimple(
        model,
        { messages: [{ role: "user", content: "Reply with OK.", timestamp: Date.now() }] },
        {
          signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
          maxTokens: 32,
          maxRetries: 0,
          sessionId: crypto.randomUUID(),
          fetch: async (url, init) => {
            const response = await fetch(url, { ...init, redirect: "manual" });

            upstream.value = {
              status: response.status,
              contentType: (response.headers.get("content-type") ?? "").slice(0, 256),
            };

            return response;
          },
        },
      ),
    ).pipe(
      Effect.map((message) => ({ message })),
      Effect.catchTag("OperationError", (error) =>
        Effect.succeed({ error: redact(error.message, [key]) }),
      ),
    );

    const ok =
      "message" in response &&
      response.message.stopReason !== "error" &&
      response.message.stopReason !== "aborted" &&
      response.message.content.some((block) => block.type === "text" && block.text.trim());

    const error = "error" in response ? response.error : response.message.errorMessage;

    return {
      ok,
      model: model.id,
      durationMs: Date.now() - started,
      upstream: upstream.value,
      message: ok
        ? "OpenCode Go returned a live inference response from this Worker."
        : redact(error ?? "No text response was returned", [key]).slice(0, 1024),
    };
  });
