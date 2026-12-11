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

/** Owner defaults for new sessions, one storage key per setting so each can be reset alone. */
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

/**
 * Where the model for automatic reviews was saved before the review automation had its own.
 * Only read once, to give the automation that model (Agent.migrateReviews).
 */
export const LEGACY_REVIEW_MODEL_KEY = "settings:review-model";

const DECODERS = {
  thinkingLevel: Schema.decodeUnknownOption(ThinkingLevel),
  speed: Schema.decodeUnknownOption(Speed),
  autoFallback: Schema.decodeUnknownOption(Schema.Boolean),
};

/**
 * The owner's saved choices; `null` follows the built-in default. Models are kept as saved: one
 * that has left the catalogue stays saved, so it is refused where it is used, never silently
 * replaced by another provider's default.
 */
export type StoredDefaults = {
  model: string | null;
  thinkingLevel: typeof ThinkingLevel.Type | null;
  speed: Speed | null;
  autoFallback: boolean | null;
  /** The fallback a session moves onto when its own model can't run (startModel). */
  fallbackModel: string | null;
  /** The effort and speed the fallback runs at; `null` is the model's default effort and standard speed. */
  fallbackThinkingLevel: typeof ThinkingLevel.Type | null;
  fallbackSpeed: Speed | null;
};

export async function readDefaults(storage: DurableObjectStorage): Promise<StoredDefaults> {
  const values = await storage.get(Object.values(KEYS));

  return defaultsFrom(values);
}

/**
 * The owner's model defaults, decoded from a batched read that may also carry other settings
 * (Agent.borrowedDefaults reads this object's keys, the Go list and the Claude transport in one
 * `storage.get`).
 */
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

/** The storage keys {@link defaultsFrom} reads, for a caller batching them with other settings. */
export const DEFAULTS_KEYS: readonly string[] = Object.values(KEYS);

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

/**
 * Whether a session may run on `model` now: it is in the catalogue, its subscription is connected
 * and, on OpenCode Go, the account's model list (`goModels`, Dolly's prefixed ids) includes it.
 * Without a list Dolly offers only DeepSeek (OPENCODE_GO_FALLBACK_MODELS).
 */
export const modelAvailable = (
  model: string,
  connected: Connected,
  goModels: readonly string[] = OPENCODE_GO_FALLBACK_MODELS,
) =>
  Schema.is(SessionModel)(model) &&
  connected[modelProvider(model)] &&
  (modelProvider(model) !== "opencode-go" || goModels.includes(model));

/** Why a session can't run on `model`, or undefined when it can. */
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

/**
 * The Go model new conversations default to: the strongest the account allows (its strength,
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
 * The model new conversations start on. A saved default is returned as saved, even while it
 * can't run: startModel applies the owner's fallback or refuses, never another provider's
 * default. With none saved, the built-in default for whichever subscription is connected:
 * ChatGPT first, then Claude, then OpenCode Go.
 */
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

/** A fallback as the owner saved it: its model, and the effort and speed it runs at. */
export type FallbackChoice = {
  model: string;
  thinkingLevel?: Effort | null;
  speed?: Speed | null;
};

/** Where a session or worker starts, once its configured model is checked against what runs now. */
export type StartModel =
  | { model: string; fallback?: undefined }
  | { model: string; fallback: { from: string; reason: string } }
  | { error: string };

/**
 * Where a session or worker starts: its configured model while that runs now; otherwise the
 * owner's fallback when one is set, auto-fallback permits the switch and it runs now; otherwise an
 * error that names the model, why it can't run, and what to change. `where` names the place a
 * fallback is set for this kind of session.
 */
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

  // A fallback that is the model itself can't stand in for it: say so, rather than name it twice.
  if (fallback && fallback.model === configured)
    return {
      error: `${configured} can't run: ${reason}. Its fallback is that same model, so the run stops here. Choose a different fallback in ${where}, or choose another model.`,
    };

  // Auto-fallback only permits the switch: with it off, a set fallback is never used.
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

/** The model and effort GitHub and Slack intake give a session they start. */
export type IntakeAgent = {
  model: { provider: ModelProvider; modelId: string };
  thinkingLevel: Effort;
  /**
   * Set when the session starts on the owner's fallback because its configured model can't run:
   * the state it returns from, written with the switch by `Agent.startOnFallback`, so a start
   * records what a mid-run switch records.
   */
  startedOn?: FallbackState;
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
    usable: stored.model === null || modelAvailable(stored.model, connected, goModels),
    thinkingLevel: stored.thinkingLevel ?? DEFAULT_THINKING_LEVEL,
    speed: stored.speed ?? DEFAULT_SPEED,
    autoFallback: stored.autoFallback ?? DEFAULT_AUTO_FALLBACK,
    fallback: {
      model: stored.fallbackModel,
      /** `null` is the model's default effort: Medium, or the nearest level below it. */
      thinkingLevel: stored.fallbackThinkingLevel,
      /** `null` is standard speed. */
      speed: stored.fallbackSpeed,
      usable:
        stored.fallbackModel === null || modelAvailable(stored.fallbackModel, connected, goModels),
    },
  };
}

/** A fallback a session is on: it returns to `from` once `returnAt` has passed. */
export type FallbackState = {
  /** The configured model the session returns to. */
  from: string;
  /** The model it moved onto. */
  to: string;
  /** Why: the usage limit ran out, or the configured model was unavailable after its retries. */
  reason: "usage" | "unavailable";
  /** When it moved, in epoch milliseconds. */
  at: number;
  /** When it may return, at the start of the next run after this time. */
  returnAt: number;
  /** The effort `from` runs at when the session returns: the one it had before. */
  returnThinkingLevel: Effort;
  /** The speed the fallback runs at; the session's own speed is kept for when it returns. */
  speed: Speed;
};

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
  /** Set while the session runs on its fallback (Agent.fallBack); absent once it is on its own model. */
  fallback?: FallbackState;
  /** A generated title (session-title.ts); replaces the first line of the first prompt. */
  title?: string;
  /** The automatic title after the first run was tried, so a failure doesn't retry every run. */
  autoTitled?: boolean;
  /** Started as an orchestrator (orchestrator.ts): its system prompt carries the briefing. */
  orchestrator?: boolean;
  /**
   * The chief of staff, in an object of its own (chief.ts): the flag its creation wrote here, in
   * the session's own metadata, so being the chief costs it no read of `owner`. `owner`'s
   * `chief:session` record names the same session; this is the object's own copy, written once by
   * `begin` and never rewritten. A session `owner` hosts has none: its chief is that record's,
   * and a conversation-keyed reader never looks here.
   */
  chief?: boolean;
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
   * A spawned child (Coordination.spawn) has `spawned`, and its only fallback is the worker
   * fallback its parent had saved when it started (`fallbackTarget`), if any.
   */
  spawned?: boolean;
  fallbackTarget?: { model: string; thinkingLevel?: Effort; speed?: Speed };
  /**
   * This session's worker fallback: what its new children run on when their worker model can't
   * run, at the effort and speed saved with it. Absent, such children are refused.
   */
  workerFallbackModel?: string;
  workerFallbackThinkingLevel?: Effort;
  workerFallbackSpeed?: Speed;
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

/** Transcript entry recording an automatic switch onto a fallback, or the return: `{ from, to, reason, text }`. */
export const FALLBACK_ENTRY = "dolly.fallback";

/**
 * Transcript entry saying why a run could not go on: no fallback is set, the fallback can't run or
 * ran out too, or auto-fallback is off. `{ model, text }`.
 */
export const MODEL_NOTICE_ENTRY = "dolly.model-notice";

/** The usage limit's wait before a session tries its model again, when the provider gave no reset time. */
export const USAGE_RETURN_MS = 60 * 60_000;

/** The wait before a session that fell back as unavailable tries its model again. */
export const UNAVAILABLE_RETURN_MS = 15 * 60_000;

/** Pi's retries of a transient failure (overloaded, server, network) before the model counts as unavailable. */
export const TRANSIENT_RETRIES = 3;

/** The storage prefix session metadata is written under, one record per conversation. */
export const SESSION_METADATA_PREFIX = "session-meta:";

export const sessionMetadataKey = (conversationId: ConversationId) =>
  `${SESSION_METADATA_PREFIX}${conversationId}`;

/** Whether Pi retries this failure itself; then the retry simply runs on the new model. */
export const retriedByPi = (message: AssistantMessage) => isRetryableAssistantError(message);

/** The provider a failed response came from, when its model is one Dolly routes. */
export const providerOf = (model: string): ModelProvider | undefined =>
  Schema.is(SessionModel)(model) ? modelProvider(model) : undefined;

/** The session's own fallback as saved, or undefined when none is set. */
export const fallbackChoice = (stored: StoredDefaults): FallbackChoice | undefined =>
  stored.fallbackModel === null
    ? undefined
    : {
        model: stored.fallbackModel,
        thinkingLevel: stored.fallbackThinkingLevel,
        speed: stored.fallbackSpeed,
      };

/** A spawned worker's fallback: the worker fallback its parent had saved, or undefined. */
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

/** The state a session records when it starts on its fallback, rather than moving onto it mid-run. */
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

/** Why a session is on its fallback, in words the owner reads in the transcript. */
const becauseOf = (state: FallbackState) =>
  state.reason === "usage"
    ? `${state.from} reached its usage limit`
    : `${state.from} was unavailable after its retries`;

/** The transcript entry for a switch onto the fallback: from, to, effort, speed and reason, in words. */
export const switchEntry = (state: FallbackState, effort: Effort) => ({
  from: state.from,
  to: state.to,
  reason: state.reason,
  thinkingLevel: effort,
  speed: state.speed,
  returned: false,
  text: `Switched from ${state.from} to ${state.to} at ${effort} effort and ${SPEED_WORDS[state.speed]}, because ${becauseOf(state)}. It returns to ${state.from} at the first run after ${new Date(state.returnAt).toISOString()}.`,
});

/** The transcript entry for a return to the configured model. */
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
