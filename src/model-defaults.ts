import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { ConversationId } from "@earendil-works/pi-durable";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  DEFAULT_AUTO_FALLBACK,
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_OPENAI_MODEL,
  CHEAPEST_MODEL,
  MODEL_PROVIDERS,
  OPENCODE_GO_FALLBACK_MODELS,
  DEFAULT_SPEED,
  DEFAULT_THINKING_LEVEL,
  DefaultModelSetting,
  SessionModel,
  Speed,
  ThinkingLevel,
  connectFirst,
  modelProvider,
  type Connected,
  type ModelProvider,
} from "./models";
import { goModelInfo, serviceTier, type Effort } from "./model-capabilities";

const KEYS = {
  model: "settings:default-model",
  thinkingLevel: "settings:default-effort",
  speed: "settings:default-speed",
  autoFallback: "settings:auto-fallback",
  fallbackModel: "settings:fallback-model",
  fallbackThinkingLevel: "settings:fallback-effort",
  fallbackSpeed: "settings:fallback-speed",
} as const;

export const DEFAULT_MODEL_KEY = KEYS.model;

export const LEGACY_REVIEW_MODEL_KEY = "settings:review-model";

const DECODERS = {
  thinkingLevel: Schema.decodeUnknownOption(ThinkingLevel),
  speed: Schema.decodeUnknownOption(Speed),
  autoFallback: Schema.decodeUnknownOption(Schema.Boolean),
};

export type StoredDefaults = {
  model: string | null;
  thinkingLevel: typeof ThinkingLevel.Type | null;
  speed: Speed | null;
  autoFallback: boolean | null;
                                                                                     
  fallbackModel: string | null;
                                                                                                            
  fallbackThinkingLevel: typeof ThinkingLevel.Type | null;
  fallbackSpeed: Speed | null;
};

export async function readDefaults(storage: DurableObjectStorage): Promise<StoredDefaults> {
  const values = await storage.get(Object.values(KEYS));

  return defaultsFrom(values);
}

export function defaultsFrom(values: ReadonlyMap<string, unknown>): StoredDefaults {
  const text = (key: string) =>
    Option.getOrNull(
      Option.filter(
        Schema.decodeUnknownOption(Schema.String)(values.get(key)),
        (value) => value !== "",
      ),
    );

  return {
    model: text(KEYS.model),
    thinkingLevel: Option.getOrNull(DECODERS.thinkingLevel(values.get(KEYS.thinkingLevel))),
    speed: Option.getOrNull(DECODERS.speed(values.get(KEYS.speed))),
    autoFallback: Option.getOrNull(DECODERS.autoFallback(values.get(KEYS.autoFallback))),
    fallbackModel: text(KEYS.fallbackModel),
    fallbackThinkingLevel: Option.getOrNull(
      DECODERS.thinkingLevel(values.get(KEYS.fallbackThinkingLevel)),
    ),
    fallbackSpeed: Option.getOrNull(DECODERS.speed(values.get(KEYS.fallbackSpeed))),
  };
}

export const DEFAULTS_KEYS: readonly string[] = Object.values(KEYS);

export async function writeDefaults(
  storage: DurableObjectStorage,
  setting: typeof DefaultModelSetting.Type,
) {
  const changes = [
    [KEYS.model, setting.model],
    [KEYS.thinkingLevel, setting.thinkingLevel],
    [KEYS.speed, setting.speed],
    [KEYS.autoFallback, setting.autoFallback],
    [KEYS.fallbackModel, setting.fallbackModel],
    [KEYS.fallbackThinkingLevel, setting.fallbackThinkingLevel],
    [KEYS.fallbackSpeed, setting.fallbackSpeed],
  ] as const;

  await storage.transaction(async (tx) => {
    for (const [key, value] of changes) {
      if (value === null) await tx.delete(key);
      else if (value !== undefined) await tx.put(key, value);
    }
  });
}

export const modelAvailable = (
  model: string,
  connected: Connected,
  goModels: readonly string[] = OPENCODE_GO_FALLBACK_MODELS,
) =>
  Schema.is(SessionModel)(model) &&
  connected[modelProvider(model)] &&
  (modelProvider(model) !== "opencode-go" || goModels.includes(model));

export function modelUnavailable(
  model: string,
  connected: Connected,
  goModels: readonly string[] = OPENCODE_GO_FALLBACK_MODELS,
) {
  if (!Schema.is(SessionModel)(model)) return `${model} isn't in Dolly's model catalogue`;

  const provider = modelProvider(model);

  if (!connected[provider]) return connectFirst(provider);

  return modelAvailable(model, connected, goModels)
    ? undefined
    : `${model} isn't in your OpenCode Go models. Choose another model, or refresh the list in Settings > Models.`;
}

export const defaultGoModel = (goModels: readonly string[] = OPENCODE_GO_FALLBACK_MODELS) =>
  [...goModels].sort(
    (a, b) =>
      (goModelInfo(b)?.tier ?? 0) - (goModelInfo(a)?.tier ?? 0) ||
      (goModelInfo(b)?.cost.output ?? 0) - (goModelInfo(a)?.cost.output ?? 0) ||
      a.localeCompare(b),
  )[0];

export function effectiveDefaultModel(
  stored: string | null,
  connected: Connected,
  goModels: readonly string[] = OPENCODE_GO_FALLBACK_MODELS,
) {
  if (stored !== null) return stored;

  if (connected.openai) return DEFAULT_OPENAI_MODEL;

  if (connected.anthropic) return DEFAULT_CLAUDE_MODEL;

  const go = connected["opencode-go"] ? defaultGoModel(goModels) : undefined;

  if (go) return go;

  return DEFAULT_OPENAI_MODEL;
}

export type FallbackChoice = {
  model: string;
  thinkingLevel?: Effort | null;
  speed?: Speed | null;
};

export type StartModel =
  | { model: string; fallback?: undefined }
  | { model: string; fallback: { from: string; reason: string } }
  | { error: string };

export function startModel(
  configured: string,
  fallback: FallbackChoice | undefined,
  connected: Connected,
  goModels: readonly string[],
  where: string,
  autoFallback: boolean,
): StartModel {
  const reason = modelUnavailable(configured, connected, goModels);

  if (!reason) return { model: configured };

  if (fallback && fallback.model === configured)
    return {
      error: `${configured} can't run: ${reason}. Its fallback is that same model, so the run stops here. Choose a different fallback in ${where}, or choose another model.`,
    };

  if (fallback && !autoFallback)
    return {
      error: `${configured} can't run: ${reason}. Auto-fallback is off, so it doesn't move onto its fallback, ${fallback.model}. Turn auto-fallback on, or choose another model.`,
    };

  if (fallback && modelAvailable(fallback.model, connected, goModels))
    return { model: fallback.model, fallback: { from: configured, reason } };

  const fallbackReason = fallback
    ? modelUnavailable(fallback.model, connected, goModels)
    : undefined;

  return {
    error: fallback
      ? `${configured} can't run: ${reason}. Its fallback, ${fallback.model}, can't run either: ${fallbackReason}. Connect one of them, or choose another model in ${where}.`
      : `${configured} can't run: ${reason}. Set a fallback model in ${where}, or choose another model.`,
  };
}

export type IntakeAgent = {
  model: { provider: ModelProvider; modelId: string };
  thinkingLevel: Effort;

  startedOn?: FallbackState;
};

export function defaultsView(
  stored: StoredDefaults,
  connected: Connected,
  goModels: readonly string[] = OPENCODE_GO_FALLBACK_MODELS,
) {
  return {
    model: stored.model,
    effective: effectiveDefaultModel(stored.model, connected, goModels),
    usable: stored.model === null || modelAvailable(stored.model, connected, goModels),
    thinkingLevel: stored.thinkingLevel ?? DEFAULT_THINKING_LEVEL,
    speed: stored.speed ?? DEFAULT_SPEED,
    autoFallback: stored.autoFallback ?? DEFAULT_AUTO_FALLBACK,
    fallback: {
      model: stored.fallbackModel,
                                                                                         
      thinkingLevel: stored.fallbackThinkingLevel,
                                      
      speed: stored.fallbackSpeed,
      usable:
        stored.fallbackModel === null || modelAvailable(stored.fallbackModel, connected, goModels),
    },
  };
}

export type FallbackState = {
                                                     
  from: string;
                                 
  to: string;
                                                                                                 
  reason: "usage" | "unavailable";
                                              
  at: number;
                                                                          
  returnAt: number;
                                                                                   
  returnThinkingLevel: Effort;
                                                                                             
  speed: Speed;
};

export type SessionMetadata = {
  createdAt?: number;
                                                                                       
  workspaceId?: string;
  archived?: boolean;
  kept?: boolean;
                                                                                                      
  pinnedAt?: number;
  speed?: Speed;
  autoFallback?: boolean;
                                                                                                         
  fallback?: FallbackState;
                                                                                           
  title?: string;
                                                                                                 
  autoTitled?: boolean;
                                                                                              
  orchestrator?: boolean;

  chief?: boolean;

  promptedAt?: number;
                                                                                                   
  workerModel?: string;

  spawned?: boolean;
  fallbackTarget?: { model: string; thinkingLevel?: Effort; speed?: Speed };

  workerFallbackModel?: string;
  workerFallbackThinkingLevel?: Effort;
  workerFallbackSpeed?: Speed;

  attentionSeenAt?: number;

  workerThinkingLevel?: Effort;
                                                                                               
  workerSpeed?: Speed;
                                                                                                     
  workerAutoFallback?: boolean;
};

export const FALLBACK_ENTRY = "dolly.fallback";

export const MODEL_NOTICE_ENTRY = "dolly.model-notice";

export const USAGE_RETURN_MS = 60 * 60_000;

export const UNAVAILABLE_RETURN_MS = 15 * 60_000;

export const TRANSIENT_RETRIES = 3;

export const SESSION_METADATA_PREFIX = "session-meta:";

export const sessionMetadataKey = (conversationId: ConversationId) =>
  `${SESSION_METADATA_PREFIX}${conversationId}`;

export const retriedByPi = (message: AssistantMessage) => isRetryableAssistantError(message);

export const providerOf = (model: string): ModelProvider | undefined =>
  Schema.is(SessionModel)(model) ? modelProvider(model) : undefined;

export const fallbackChoice = (stored: StoredDefaults): FallbackChoice | undefined =>
  stored.fallbackModel === null
    ? undefined
    : {
        model: stored.fallbackModel,
        thinkingLevel: stored.fallbackThinkingLevel,
        speed: stored.fallbackSpeed,
      };

export const workerFallbackChoice = (
  metadata: SessionMetadata | undefined,
): FallbackChoice | undefined =>
  metadata?.workerFallbackModel
    ? {
        model: metadata.workerFallbackModel,
        thinkingLevel: metadata.workerFallbackThinkingLevel ?? null,
        speed: metadata.workerFallbackSpeed ?? null,
      }
    : undefined;

export function fallbackStart(
  from: string,
  to: string,
  reason: FallbackState["reason"],
  returnThinkingLevel: Effort,
  speed: Speed | null | undefined,
  now = Date.now(),
): FallbackState {
  return {
    from,
    to,
    reason,
    at: now,
    returnAt: now + (reason === "usage" ? USAGE_RETURN_MS : UNAVAILABLE_RETURN_MS),
    returnThinkingLevel,
    speed: speed ?? DEFAULT_SPEED,
  };
}

const SPEED_WORDS: Record<Speed, string> = {
  standard: "standard speed",
  fast: "Fast",
  ultrafast: "Ultrafast",
};

const becauseOf = (state: FallbackState) =>
  state.reason === "usage"
    ? `${state.from} reached its usage limit`
    : `${state.from} was unavailable after its retries`;

export const switchEntry = (state: FallbackState, effort: Effort) => ({
  from: state.from,
  to: state.to,
  reason: state.reason,
  thinkingLevel: effort,
  speed: state.speed,
  returned: false,
  text: `Switched from ${state.from} to ${state.to} at ${effort} effort and ${SPEED_WORDS[state.speed]}, because ${becauseOf(state)}. It returns to ${state.from} at the first run after ${new Date(state.returnAt).toISOString()}.`,
});

export const returnEntry = (state: FallbackState) => ({
  from: state.to,
  to: state.from,
  reason: state.reason,
  thinkingLevel: state.returnThinkingLevel,
  returned: true,
  text: `Returned from ${state.to} to ${state.from} at ${state.returnThinkingLevel} effort, the model you chose, because ${
    state.reason === "usage"
      ? "the usage limit's reset time has passed"
      : "the wait before retrying it has passed"
  }.`,
});

export const RequestBody = Schema.Record(Schema.String, Schema.Unknown);

export function withServiceTier(
  payload: typeof RequestBody.Type,
  api: string,
  model: string,
  speed: Speed | undefined,
  plan: string | undefined,
) {
  const tier = api.startsWith("openai-") ? serviceTier(speed, model, plan) : undefined;

  return tier ? { ...payload, service_tier: tier } : undefined;
}

export function titleModel(
  provider: ModelProvider,
  connected: Connected,
  goModels: readonly string[],
  cost: (model: string) => number | undefined,
) {
  if (provider !== "opencode-go") return CHEAPEST_MODEL[provider];

  const price = (model: string) => cost(model) ?? Number.POSITIVE_INFINITY;
  const go = [...goModels].sort((a, b) => price(a) - price(b) || a.localeCompare(b))[0];

  const others = MODEL_PROVIDERS.filter((other) => other !== "opencode-go" && connected[other]).map(
    (other) => CHEAPEST_MODEL[other],
  );

  const [cheapest] = [...(go ? [go] : []), ...others].sort((a, b) => price(a) - price(b));

  return cheapest ?? CHEAPEST_MODEL["opencode-go"];
}

export function chatgptPlan(accessToken: string) {
  const claims = Schema.decodeUnknownOption(
    Schema.fromJsonString(
      Schema.Struct({
        "https://api.openai.com/auth": Schema.optional(
          Schema.Struct({ chatgpt_plan_type: Schema.optional(Schema.String) }),
        ),
      }),
    ),
  )(base64UrlDecode(accessToken.split(".")[1] ?? ""));

  return Option.getOrUndefined(claims)?.[
    "https://api.openai.com/auth"
  ]?.chatgpt_plan_type?.toLowerCase();
}

function base64UrlDecode(segment: string) {
  try {
    return atob(segment.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return "";
  }
}
