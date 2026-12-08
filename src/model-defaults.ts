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
import {
  goModelInfo,
  nextFallbackModel,
  serviceTier,
  usageExhausted,
  type Effort,
} from "./model-capabilities";

/** Owner defaults for new sessions, one storage key per setting so each can be reset alone. */
const KEYS = {
  model: "settings:default-model",
  thinkingLevel: "settings:default-effort",
  speed: "settings:default-speed",
  autoFallback: "settings:auto-fallback",
} as const;

export const DEFAULT_MODEL_KEY = KEYS.model;

/**
 * Where the model for automatic reviews was saved before the review automation had its own.
 * Only read once, to give the automation that model (Agent.migrateReviews).
 */
export const LEGACY_REVIEW_MODEL_KEY = "settings:review-model";

const DECODERS = {
  model: Schema.decodeUnknownOption(SessionModel),
  thinkingLevel: Schema.decodeUnknownOption(ThinkingLevel),
  speed: Schema.decodeUnknownOption(Speed),
  autoFallback: Schema.decodeUnknownOption(Schema.Boolean),
};

/** The owner's saved choices; `null` follows the built-in default. */
export type StoredDefaults = {
  model: typeof SessionModel.Type | null;
  thinkingLevel: typeof ThinkingLevel.Type | null;
  speed: Speed | null;
  autoFallback: boolean | null;
};

export async function readDefaults(storage: DurableObjectStorage): Promise<StoredDefaults> {
  const values = await storage.get(Object.values(KEYS));

  // A saved value dropped from the catalog (a retired model) reads as unset.
  return {
    model: Option.getOrNull(DECODERS.model(values.get(KEYS.model))),
    thinkingLevel: Option.getOrNull(DECODERS.thinkingLevel(values.get(KEYS.thinkingLevel))),
    speed: Option.getOrNull(DECODERS.speed(values.get(KEYS.speed))),
    autoFallback: Option.getOrNull(DECODERS.autoFallback(values.get(KEYS.autoFallback))),
  };
}

/** Saves the given settings; `null` clears one back to its built-in default, absent leaves it. */
export async function writeDefaults(
  storage: DurableObjectStorage,
  setting: typeof DefaultModelSetting.Type,
) {
  const changes = [
    [KEYS.model, setting.model],
    [KEYS.thinkingLevel, setting.thinkingLevel],
    [KEYS.speed, setting.speed],
    [KEYS.autoFallback, setting.autoFallback],
  ] as const;

  await storage.transaction(async (tx) => {
    for (const [key, value] of changes) {
      if (value === null) await tx.delete(key);
      else if (value !== undefined) await tx.put(key, value);
    }
  });
}

/**
 * Whether a session may run on `model` now: its subscription is connected and, on OpenCode Go,
 * the account's model list (`goModels`, Dolly's prefixed ids) includes it. Without a list
 * Dolly offers only DeepSeek (OPENCODE_GO_FALLBACK_MODELS).
 */
export const modelAvailable = (
  model: string,
  connected: Connected,
  goModels: readonly string[] = OPENCODE_GO_FALLBACK_MODELS,
) =>
  connected[modelProvider(model)] &&
  (modelProvider(model) !== "opencode-go" || goModels.includes(model));

/** Why a session can't run on `model`, or undefined when it can. */
export function modelUnavailable(
  model: string,
  connected: Connected,
  goModels: readonly string[] = OPENCODE_GO_FALLBACK_MODELS,
) {
  const provider = modelProvider(model);

  if (!connected[provider]) return connectFirst(provider);

  return modelAvailable(model, connected, goModels)
    ? undefined
    : `${model} isn't in your OpenCode Go models. Choose another model, or refresh the list in Settings > Models.`;
}

/**
 * The Go model new conversations default to: the strongest the account allows (fallback tier,
 * then Pi's output price as a proxy for capability), so DeepSeek while there is no list.
 */
export const defaultGoModel = (goModels: readonly string[] = OPENCODE_GO_FALLBACK_MODELS) =>
  [...goModels].sort(
    (a, b) =>
      (goModelInfo(b)?.tier ?? 0) - (goModelInfo(a)?.tier ?? 0) ||
      (goModelInfo(b)?.cost.output ?? 0) - (goModelInfo(a)?.cost.output ?? 0) ||
      a.localeCompare(b),
  )[0];

/**
 * The owner's default applies while its subscription is connected (and, on Go, the account's
 * list allows it); otherwise new conversations use the built-in default for whichever
 * subscription is connected, ChatGPT first, then Claude, then OpenCode Go.
 */
export function effectiveDefaultModel(
  stored: string | null,
  connected: Connected,
  goModels: readonly string[] = OPENCODE_GO_FALLBACK_MODELS,
) {
  if (stored && modelAvailable(stored, connected, goModels)) return stored;

  if (connected.openai) return DEFAULT_OPENAI_MODEL;

  if (connected.anthropic) return DEFAULT_CLAUDE_MODEL;

  const go = connected["opencode-go"] ? defaultGoModel(goModels) : undefined;

  if (go) return go;

  return stored ?? DEFAULT_OPENAI_MODEL;
}

/**
 * The model for a tool-less one-shot (a session title) on `provider`: its cheapest model. On
 * OpenCode Go that is the cheapest model the account allows by Pi's price (input plus output
 * per million tokens), unless another connected subscription's cheapest model costs less by
 * the same measure, as Haiku and GPT-6 Luna do against DeepSeek V4.1 Flash. `cost` gives Pi's
 * price for a model id, undefined when the catalog has none.
 */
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

/** The model and effort GitHub and Slack intake give a session they start. */
export type IntakeAgent = {
  model: { provider: ModelProvider; modelId: string };
  thinkingLevel: Effort;
};

/** What `GET /api/settings/model` reports: saved choices and what a new session uses now. */
export function defaultsView(
  stored: StoredDefaults,
  connected: Connected,
  goModels: readonly string[] = OPENCODE_GO_FALLBACK_MODELS,
) {
  return {
    model: stored.model,
    effective: effectiveDefaultModel(stored.model, connected, goModels),
    thinkingLevel: stored.thinkingLevel ?? DEFAULT_THINKING_LEVEL,
    speed: stored.speed ?? DEFAULT_SPEED,
    autoFallback: stored.autoFallback ?? DEFAULT_AUTO_FALLBACK,
  };
}

/** Per-session record beside Pi's conversation: sidebar state and model options Pi doesn't keep. */
export type SessionMetadata = {
  createdAt?: number;
  /** The workspace this session belongs to; absent before workspaces were recorded. */
  workspaceId?: string;
  archived?: boolean;
  kept?: boolean;
  /** When the owner pinned this session's workspace to the top of the sidebar; absent if unpinned. */
  pinnedAt?: number;
  speed?: Speed;
  autoFallback?: boolean;
  /** The model an automatic fallback last switched to; it never falls back again from there. */
  fellBackTo?: string;
  /** A generated title (session-title.ts); replaces the first line of the first prompt. */
  title?: string;
  /** The automatic title after the first run was tried, so a failure doesn't retry every run. */
  autoTitled?: boolean;
  /** Started as an orchestrator (orchestrator.ts): its system prompt carries the briefing. */
  orchestrator?: boolean;
  /**
   * When the owner last sent this session a message (Agent `prompt`, steers included, or the
   * owner's follow-up to a worker). Schedules, CI and session wakes, other sessions' messages and
   * Slack or GitHub items never set it. Sessions from before it was recorded get it once, frozen
   * at the time the sidebar ordered them by then (session-list.ts).
   */
  promptedAt?: number;
  /** The model new children spawn on, the owner's worker model; absent inherits this session's. */
  workerModel?: string;
  /**
   * When the owner last opened this session: needs-attention reasons (attention.ts) from before
   * then, or before `promptedAt`, are seen and no longer shown.
   */
  attentionSeenAt?: number;
  /**
   * The effort new children start with, normalised for each child's model when it spawns; absent,
   * a child keeps the owner's default effort for new sessions, as before worker settings. A spawned
   * worker with none of its own hands its own current effort down instead (Coordination.spawn).
   */
  workerThinkingLevel?: Effort;
  /** New children's speed; absent, standard (a spawned worker passes its own down instead). */
  workerSpeed?: Speed;
  /** New children's auto-fallback; absent, the owner's default (a spawned worker passes its own). */
  workerAutoFallback?: boolean;
};

/** Transcript entry recording an automatic model switch: `{ from, to, reason }`. */
export const FALLBACK_ENTRY = "dolly.fallback";

export const sessionMetadataKey = (conversationId: ConversationId) =>
  `session-meta:${conversationId}`;

/** Whether Pi retries this failure itself; then the retry simply runs on the new model. */
export const retriedByPi = (message: AssistantMessage) => isRetryableAssistantError(message);

/** Whether a failed response means `message.model`'s subscription ran out. */
export const quotaExhausted = (message: AssistantMessage) =>
  message.stopReason === "error" &&
  usageExhausted(modelProvider(message.model), message.errorMessage ?? "");

/**
 * The model a session moves to when `from` runs out (opensession's fallback routing). Dolly
 * has one account per subscription, so a model running out exhausts its whole subscription;
 * candidates are on the other, connected one, and on Go only models the account allows.
 * Undefined when nothing qualifies.
 */
export const fallbackModel = (
  from: string,
  connected: Connected,
  goModels: readonly string[] = OPENCODE_GO_FALLBACK_MODELS,
) =>
  nextFallbackModel(
    from,
    (model) =>
      Schema.is(SessionModel)(model) &&
      modelProvider(model) !== modelProvider(from) &&
      modelAvailable(model, connected, goModels),
  );

/** Pi hands provider hooks the request body untyped; Responses API bodies are JSON objects. */
export const RequestBody = Schema.Record(Schema.String, Schema.Unknown);

/**
 * Ask ChatGPT for a faster service tier on a fast or ultrafast session (opensession's
 * `enableOpenaiFastMode`). Other APIs and standard sessions are left untouched.
 */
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

/** The ChatGPT plan claim in an access token (`chatgpt_plan_type`), lowercased. */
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
