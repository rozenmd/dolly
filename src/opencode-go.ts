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
import { withOpenCodeSessionHeader } from "@earendil-works/pi-ai/providers/opencode-headers";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { Credentials } from "./credentials";
import { exceptionDetails, redact } from "./diagnostics";
import { goModelInfo } from "./model-capabilities";
import { DEFAULT_OPENCODE_GO_MODEL, OPENCODE_GO_FALLBACK_MODELS, OpenCodeGoModel } from "./models";
import { GO_CATALOG, OPENCODE_GO_PREFIX } from "./opencode-go-catalog";
import { attempt } from "./operations";
import {
  OPENCODE_GO_BASE_URL,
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
 * Every Go model Dolly can run (opencode-go-catalog.ts), with Dolly's prefixed ids, from Pi's
 * `opencode-go` catalog. Each keeps its catalog API, base URL (under opencode.ai/inference/go),
 * inputs and costs: Pi turns images into a placeholder for a text-only model, and attached PDFs
 * go out as files only on the Anthropic Messages and Responses APIs (documents.ts), so models
 * on Chat Completions see only the PDF's one-line reference. Which of them a session may use is
 * the account's list (`goModelList`), checked before a model is chosen or run.
 */
export const opencodeGoModels = (): Model<Api>[] =>
  [...GO_CATALOG].map(([id, model]) => ({ ...model, id: `${OPENCODE_GO_PREFIX}${id}` }));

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
 * The OpenCode Go provider, authenticated by the Console API key saved in Settings
 * (`credential:opencode-go`) rather than `OPENCODE_API_KEY`. Like Pi's own `opencodeGoProvider`,
 * each API is wrapped by Pi's `withOpenCodeSessionHeader`; Gemini's isn't loaded (see
 * opencode-go-catalog.ts).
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

/** Where the account's model list is kept, beside the key it was read with. */
export const OPENCODE_GO_MODELS_KEY = "opencode-go:models";

/**
 * The account's last model list: Go's ids from the last read that worked (`ids`, `fetchedAt`),
 * and the last read's failure if the read after it failed (`error`, `failedAt`). Absent `ids`
 * means no read has worked for the key saved now.
 */
export const StoredGoModels = Schema.Struct({
  ids: Schema.optional(Schema.Array(Schema.String)),
  fetchedAt: Schema.optional(Schema.Number),
  error: Schema.optional(Schema.String),
  failedAt: Schema.optional(Schema.Number),
});

export type StoredGoModels = typeof StoredGoModels.Type;

/** A list older than this is read again in the background when it's next used. */
export const GO_MODELS_STALE_MS = 24 * 60 * 60 * 1000;

/** Without a list, a failed read is retried this long after it failed. */
export const GO_MODELS_RETRY_MS = 60 * 60 * 1000;

/**
 * The Go models a session may use, as Dolly's prefixed ids. With a list the account's ids that
 * Dolly can run (Pi's catalog, opencode-go-catalog.ts) in Go's order; an id Pi doesn't know is
 * hidden, since its API, inputs and limits would be a guess. Without one (never read, or every
 * id unknown), DeepSeek only.
 */
export function goModelList(stored: StoredGoModels | undefined) {
  const live = (stored?.ids ?? [])
    .filter((id) => GO_CATALOG.has(id))
    .map((id) => `${OPENCODE_GO_PREFIX}${id}`);

  const hidden = (stored?.ids ?? []).filter((id) => !GO_CATALOG.has(id));

  return {
    models: live.length > 0 ? live : [...OPENCODE_GO_FALLBACK_MODELS],
    source: live.length > 0 ? ("live" as const) : ("fallback" as const),
    fetchedAt: stored?.fetchedAt ?? null,
    error: stored?.error ?? null,
    hidden,
  };
}

/** Whether the stored list should be read again: stale, or never read and the retry is due. */
export const goModelsDue = (stored: StoredGoModels | undefined, now = Date.now()) =>
  stored?.fetchedAt === undefined
    ? now - (stored?.failedAt ?? 0) >= GO_MODELS_RETRY_MS
    : now - Math.max(stored.fetchedAt, stored.failedAt ?? 0) >= GO_MODELS_STALE_MS;

export const readGoModels = (storage: DurableObjectStorage) =>
  attempt("opencode-go.models.read", () => storage.get(OPENCODE_GO_MODELS_KEY)).pipe(
    Effect.map((value) => Option.getOrUndefined(Schema.decodeUnknownOption(StoredGoModels)(value))),
  );

/** The account's Go models (`goModelList`) as stored now, without reading Go. */
export const opencodeGoAllowed = (storage: DurableObjectStorage) =>
  readGoModels(storage).pipe(Effect.map(goModelList));

/** GET /inference/go/v1/models: the OpenAI list shape, `{ data: [{ id }] }`. */
const GoModelsResponse = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.String })),
});

/**
 * Read the models `key`'s Go workspace may use (opencode.ai/docs/console/api/models: "with
 * [a key], the models its workspace can use"). Free: not an inference request.
 */
export async function fetchOpenCodeGoModels(key: string, signal?: AbortSignal) {
  const response = await fetch(`${OPENCODE_GO_BASE_URL}/v1/models`, {
    headers: { authorization: `Bearer ${key}`, "user-agent": OPENCODE_GO_USER_AGENT },
    redirect: "manual",
    signal: signal ?? AbortSignal.timeout(10_000),
  });

  const text = await response.text();

  if (!response.ok)
    throw new Error(`OpenCode Go models returned HTTP ${response.status}: ${text.slice(0, 200)}`);

  const body = Schema.decodeUnknownOption(Schema.fromJsonString(GoModelsResponse))(text);

  if (Option.isNone(body)) throw new Error("OpenCode Go returned a model list Dolly can't read");

  return [...new Set(body.value.data.map((model) => model.id))];
}

/**
 * Read the account's model list with the saved key and store it. A failed read keeps the last
 * list that worked and records why; a read that finishes after the key changed is dropped, so
 * one account's list never lands on another's key.
 */
export const refreshOpenCodeGoModels = (credentials: Credentials) =>
  Effect.gen(function* () {
    const credential = Option.getOrUndefined(yield* credentials.get(OPENCODE_GO));

    if (credential?.type !== "api_key" || !credential.key) return undefined;

    const key = credential.key;

    const read = yield* Effect.tryPromise({
      try: (signal) =>
        fetchOpenCodeGoModels(key, AbortSignal.any([signal, AbortSignal.timeout(15_000)])),
      catch: (cause) => exceptionDetails(cause, [key]).message,
    }).pipe(
      Effect.map((ids) => ({ ids })),
      Effect.catch((message) => Effect.succeed({ error: redact(message, [key]).slice(0, 512) })),
    );

    return yield* credentials.locked(
      Effect.gen(function* () {
        const current = Option.getOrUndefined(yield* credentials.get(OPENCODE_GO));

        if (current?.type !== "api_key" || current.key !== key)
          return goModelList(yield* readGoModels(credentials.storage));

        const previous = yield* readGoModels(credentials.storage);
        const now = Date.now();

        const next: StoredGoModels =
          "ids" in read
            ? { ids: read.ids, fetchedAt: now }
            : { ...previous, error: read.error, failedAt: now };

        yield* attempt("opencode-go.models.write", () =>
          credentials.storage.put(OPENCODE_GO_MODELS_KEY, next),
        );

        return goModelList(next);
      }),
    );
  });

/**
 * What Settings and the model pickers read: whether a key is saved and, if so, the Go models it
 * may use with what Dolly knows about each (model-capabilities.ts `GoModelInfo`), whether that
 * list is the account's (`live`) or DeepSeek alone (`fallback`), when it was read, the last
 * read's error, and ids the account allows that Dolly hides because Pi doesn't know them.
 */
export const opencodeGoStatus = (credentials: Credentials) =>
  Effect.gen(function* () {
    const connected = Option.isSome(yield* credentials.get(OPENCODE_GO));

    if (!connected) return { connected };

    const list = goModelList(yield* readGoModels(credentials.storage));

    return {
      connected,
      ...list,
      models: list.models.flatMap((id) => {
        const info = goModelInfo(id);

        return info ? [info] : [];
      }),
    };
  });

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

    // A new key may belong to another workspace: its list replaces the old key's, and
    // until it is read Dolly offers DeepSeek only.
    yield* credentials.locked(
      credentials
        .put(OPENCODE_GO, { type: "api_key", key })
        .pipe(
          Effect.andThen(
            attempt("opencode-go.models.clear", () =>
              credentials.storage.delete(OPENCODE_GO_MODELS_KEY),
            ),
          ),
        ),
    );

    // The key's first usage report is written before the model list's network wait, so a key
    // saved meanwhile in another tab can't have its meters overwritten by this one's.
    if (checked.windows.length > 0)
      yield* Effect.promise(() =>
        onUsage({
          providerId: OPENCODE_GO,
          windows: checked.windows,
          observedAt: Date.now(),
          source: "live",
        }).catch(() => {}),
      );

    const models = yield* refreshOpenCodeGoModels(credentials);

    return { connected: true, ...(models?.error && { modelsError: models.error }) };
  });

/** Explicit, bounded, real inference probe, by default on the account's cheapest Go model. No retries or tools. */
export const testOpenCodeGo = (credentials: Credentials, input: typeof OpenCodeGoProbe.Type) =>
  Effect.gen(function* () {
    const credential = Option.getOrUndefined(yield* credentials.get(OPENCODE_GO));

    if (credential?.type !== "api_key" || !credential.key)
      return { error: "Connect OpenCode Go first" };
    const key = credential.key;
    const models = createModels({ credentials });
    const provider = opencodeGoProvider();
    models.setProvider(provider);
    const allowed = yield* opencodeGoAllowed(credentials.storage);

    const price = (id: string) =>
      (goModelInfo(id)?.cost.input ?? 0) + (goModelInfo(id)?.cost.output ?? 0);

    const wanted =
      input.model ??
      [...allowed.models].sort((a, b) => price(a) - price(b))[0] ??
      DEFAULT_OPENCODE_GO_MODEL;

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
