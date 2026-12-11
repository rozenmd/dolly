import * as Schema from "effect/Schema";
import { WorkspaceInput } from "./workspace";
import { SPEEDS } from "./model-capabilities";
import { GO_CATALOG, OPENCODE_GO_FALLBACK_ID, OPENCODE_GO_PREFIX } from "./opencode-go-catalog";

/**
 * Models that Sign in with ChatGPT tokens may call on api.openai.com. Pi's OpenAI catalog owns
 * their definitions; this list matches the models other connected agents offer.
 */
export const openaiIds = [
  "gpt-6.3-astra",
  "gpt-6.2-astra",
  "gpt-6.2-sol",
  "gpt-6.1-sol",
  "gpt-6.1-terra",
  "gpt-6-sol",
  "gpt-6-luna",
  "gpt-6-astra",
  "gpt-5.6-sol",
  "gpt-5.6-terra",
  "gpt-5.6-luna",
  "gpt-5.5",
];

export const OpenAIModel = Schema.Literals(openaiIds);

/** Only the newest Claude models are offered; older catalog models are intentionally excluded. */
const anthropicIds = [
  "claude-opus-5-5",
  "claude-fable-5-2",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
];

export const AnthropicModel = Schema.Literals(anthropicIds);

/**
 * OpenCode Go: Pi's `opencode-go` catalog, served by opencode.ai/inference/go with a Console API
 * key. Its ids overlap Dolly's own (`claude-haiku-5-5`, `gpt-6-luna`), so Dolly names each one
 * `opencode-go/<catalog id>`; opencode-go.ts sends the bare catalog id on the wire. Every model
 * Dolly can run is a valid id here; which ones an account may use comes from its own model list
 * (opencode-go.ts `goModelList`), checked where a model is chosen or run.
 */
export { OPENCODE_GO_PREFIX };

export const opencodeGoCatalogIds = [...GO_CATALOG.keys()];

export const opencodeGoIds = opencodeGoCatalogIds.map((id) => `${OPENCODE_GO_PREFIX}${id}`);

export const OpenCodeGoModel = Schema.Literals(opencodeGoIds);

export const SessionModel = Schema.Union([OpenAIModel, AnthropicModel, OpenCodeGoModel]);
export const DEFAULT_CLAUDE_MODEL = "claude-sonnet-5-5";
export const DEFAULT_OPENAI_MODEL = "gpt-6-luna";

/** The Go model offered while the account's list hasn't been read (opencode-go-catalog.ts). */
export const DEFAULT_OPENCODE_GO_MODEL = `${OPENCODE_GO_PREFIX}${OPENCODE_GO_FALLBACK_ID}`;

/** The Go models offered while the account's list hasn't been read: DeepSeek only. */
export const OPENCODE_GO_FALLBACK_MODELS: readonly string[] = [DEFAULT_OPENCODE_GO_MODEL];

/** The model subscriptions Dolly connects, by Pi provider id (and `credential:<id>` key). */
export const MODEL_PROVIDERS = ["openai", "anthropic", "opencode-go"] as const;

export type ModelProvider = (typeof MODEL_PROVIDERS)[number];

/** Which subscriptions are connected. */
export type Connected = Record<ModelProvider, boolean>;

/**
 * Each provider's cheapest catalog model, for tool-less one-shots such as session titles.
 * opensession runs those on Haiku and crosses to GPT-6 Luna, its OpenAI peer. OpenCode Go's
 * depends on the account's list (model-defaults.ts `titleModel`); this is the no-list fallback.
 */
export const CHEAPEST_MODEL = {
  anthropic: "claude-haiku-5-5",
  openai: "gpt-6-luna",
  "opencode-go": DEFAULT_OPENCODE_GO_MODEL,
} as const satisfies Record<ModelProvider, string>;

/**
 * Call only after validating against SessionModel. OpenCode Go ids carry their prefix; every
 * other id keeps its original routing, so saved sessions and settings read as before.
 */
export const modelProvider = (model: string): ModelProvider =>
  model.startsWith(OPENCODE_GO_PREFIX)
    ? "opencode-go"
    : model.startsWith("claude-")
      ? "anthropic"
      : "openai";

/** The subscription's name, for messages such as "Connect … first". */
export const PROVIDER_NAMES = {
  openai: "ChatGPT",
  anthropic: "your Claude subscription",
  "opencode-go": "OpenCode Go",
} as const satisfies Record<ModelProvider, string>;

/** What a request on an unconnected subscription answers. */
export const connectFirst = (provider: ModelProvider) =>
  `Connect ${PROVIDER_NAMES[provider]} first`;

/** Pi's thinking levels; providers clamp unsupported levels to the nearest supported one. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const ThinkingLevel = Schema.Literals(THINKING_LEVELS);
export const DEFAULT_THINKING_LEVEL = "medium";

/** Session speeds (model-capabilities.ts): Fast and Ultrafast are ChatGPT service tiers. */
export const Speed = Schema.Literals(SPEEDS);

export type Speed = typeof Speed.Type;

export const DEFAULT_SPEED: Speed = "standard";

/**
 * Sessions move onto the owner's fallback model when their own can't run, unless the owner turns
 * this off. It only enables the fallback: with none chosen, nothing switches (model-defaults.ts).
 */
export const DEFAULT_AUTO_FALLBACK = true;

/**
 * Owner-chosen defaults for new conversations. Each field is optional so one setting can change
 * alone; `null` clears that setting back to the built-in default.
 */
export const DefaultModelSetting = Schema.Struct({
  model: Schema.optional(Schema.NullOr(SessionModel)),
  thinkingLevel: Schema.optional(Schema.NullOr(ThinkingLevel)),
  speed: Schema.optional(Schema.NullOr(Speed)),
  autoFallback: Schema.optional(Schema.NullOr(Schema.Boolean)),
  /** The model a session moves onto when its own can't run; null clears it (no fallback). */
  fallbackModel: Schema.optional(Schema.NullOr(SessionModel)),
  fallbackThinkingLevel: Schema.optional(Schema.NullOr(ThinkingLevel)),
  fallbackSpeed: Schema.optional(Schema.NullOr(Speed)),
}).check(
  Schema.makeFilter((setting) =>
    Object.values(setting).some((value) => value !== undefined)
      ? undefined
      : "Expected model, thinkingLevel, speed, autoFallback or a fallback setting",
  ),
);

/**
 * Per-session changes from the composer; each applies from the next model request.
 * The `worker*` fields are what this session's new children (spawn_task) start with: `workerModel` as
 * their model, and the worker effort, speed and auto-fallback for every child. `null` clears
 * one, so children get what they did before it was set.
 */
export const SessionSettings = Schema.Struct({
  model: Schema.optional(SessionModel),
  thinkingLevel: Schema.optional(ThinkingLevel),
  speed: Schema.optional(Speed),
  autoFallback: Schema.optional(Schema.Boolean),
  workerModel: Schema.optional(Schema.NullOr(SessionModel)),
  workerThinkingLevel: Schema.optional(Schema.NullOr(ThinkingLevel)),
  workerSpeed: Schema.optional(Schema.NullOr(Speed)),
  workerAutoFallback: Schema.optional(Schema.NullOr(Schema.Boolean)),
  /** The worker fallback: what new children run on when their worker model can't run. */
  workerFallbackModel: Schema.optional(Schema.NullOr(SessionModel)),
  workerFallbackThinkingLevel: Schema.optional(Schema.NullOr(ThinkingLevel)),
  workerFallbackSpeed: Schema.optional(Schema.NullOr(Speed)),
}).check(
  Schema.makeFilter((settings) =>
    Object.values(settings).some((value) => value !== undefined)
      ? undefined
      : "Expected model, thinkingLevel, speed, autoFallback or a worker setting",
  ),
);

export const NewSession = Schema.Struct({
  model: Schema.optional(SessionModel),
  thinkingLevel: Schema.optional(ThinkingLevel),
  speed: Schema.optional(Speed),
  autoFallback: Schema.optional(Schema.Boolean),
  /** The model this session's new children (spawn_task) start on; absent inherits its own. */
  workerModel: Schema.optional(SessionModel),
  /** Effort, speed and auto-fallback for its new children; absent keeps what children get today. */
  workerThinkingLevel: Schema.optional(ThinkingLevel),
  workerSpeed: Schema.optional(Speed),
  workerAutoFallback: Schema.optional(Schema.Boolean),
  /** The worker fallback: what the new workers run on when their worker model can't run. */
  workerFallbackModel: Schema.optional(SessionModel),
  workerFallbackThinkingLevel: Schema.optional(ThinkingLevel),
  workerFallbackSpeed: Schema.optional(Speed),
  workspace: Schema.optional(WorkspaceInput),
  /** Start the session in this existing workspace instead of a new one. */
  workspaceId: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100))),
  /** Start it as an orchestrator (orchestrator.ts), listed under the chief of staff. */
  orchestrator: Schema.optional(Schema.Boolean),
  /**
   * An idempotency key for the start, minted by the caller (the web app's composer, per submit): a
   * retried request that carries the same one is the same session, never a second one. A session
   * started in its own object claims on it (`create:<requestId>`, agent.ts `webClaimKey`); a
   * session `owner` hosts mints its own id and accepts the field without using it, exactly as
   * `POST /api/sessions` behaved before it existed. Bounded like every other creation path's
   * request id (1 to 256 characters), so a caller cannot name an unbounded confirmation key.
   */
  requestId: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256))),
});

export const ChildMessage = Schema.Struct({
  content: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(32_768)),
  requestId: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
});

export const ChildRequest = Schema.Struct({
  ...ChildMessage.fields,
  model: Schema.optional(SessionModel),
  mode: Schema.optional(Schema.Literals(["ask", "code", "scratch"])),
  repo: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(201))),
  branch: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  isolatedWorktree: Schema.optional(Schema.Boolean),
});
