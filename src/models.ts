import * as Schema from "effect/Schema";
import { WorkspaceInput } from "./workspace";
import { SPEEDS } from "./model-capabilities";

/**
 * Models that Sign in with ChatGPT tokens may call on api.openai.com. Pi's OpenAI catalog owns
 * their definitions; this list matches the models other connected agents offer.
 */
export const openaiIds = [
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
 * `opencode-go/<catalog id>`; opencode-go.ts sends the bare catalog id on the wire. Only a
 * curated few are offered: a strong coding model or two, a mid-size one and a cheap one. Models
 * that need an opt-in under the workspace's privacy settings (DeepSeek: Global region) are left
 * out so a fresh Go subscription runs every model offered.
 */
export const OPENCODE_GO_PREFIX = "opencode-go/";

export const opencodeGoCatalogIds = [
  "kimi-k3.1-pro",
  "glm-5.3",
  "qwen3.8-max",
  "minimax-m3",
  "qwen3.8-flash",
] as const;

export const opencodeGoIds = opencodeGoCatalogIds.map((id) => `${OPENCODE_GO_PREFIX}${id}`);

export const OpenCodeGoModel = Schema.Literals(opencodeGoIds);

export const SessionModel = Schema.Union([OpenAIModel, AnthropicModel, OpenCodeGoModel]);
export const DEFAULT_CLAUDE_MODEL = "claude-sonnet-5-5";
export const DEFAULT_OPENAI_MODEL = "gpt-6-luna";
export const DEFAULT_OPENCODE_GO_MODEL = "opencode-go/kimi-k3.1-pro";

/** The model subscriptions Dolly connects, by Pi provider id (and `credential:<id>` key). */
export const MODEL_PROVIDERS = ["openai", "anthropic", "opencode-go"] as const;

export type ModelProvider = (typeof MODEL_PROVIDERS)[number];

/** Which subscriptions are connected. */
export type Connected = Record<ModelProvider, boolean>;

/**
 * Each provider's cheapest catalog model, for tool-less one-shots such as session titles.
 * opensession runs those on Haiku and crosses to GPT-6 Luna, its OpenAI peer. On OpenCode Go,
 * Qwen3.8 Flash is the cheapest model offered.
 */
export const CHEAPEST_MODEL = {
  anthropic: "claude-haiku-5-5",
  openai: "gpt-6-luna",
  "opencode-go": "opencode-go/qwen3.8-flash",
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

/** Sessions switch to the other subscription when theirs runs out unless the owner turns it off. */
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
}).check(
  Schema.makeFilter((setting) =>
    Object.values(setting).some((value) => value !== undefined)
      ? undefined
      : "Expected model, thinkingLevel, speed or autoFallback",
  ),
);

/** Per-session changes from the composer; each applies from the next model request. */
export const SessionSettings = Schema.Struct({
  model: Schema.optional(SessionModel),
  thinkingLevel: Schema.optional(ThinkingLevel),
  speed: Schema.optional(Speed),
  autoFallback: Schema.optional(Schema.Boolean),
}).check(
  Schema.makeFilter((settings) =>
    Object.values(settings).some((value) => value !== undefined)
      ? undefined
      : "Expected model, thinkingLevel, speed or autoFallback",
  ),
);

export const NewSession = Schema.Struct({
  model: Schema.optional(SessionModel),
  thinkingLevel: Schema.optional(ThinkingLevel),
  speed: Schema.optional(Speed),
  autoFallback: Schema.optional(Schema.Boolean),
  workspace: Schema.optional(WorkspaceInput),
  /** Start the session in this existing workspace instead of a new one. */
  workspaceId: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100))),
  /** Start it as an orchestrator (orchestrator.ts), listed under the chief of staff. */
  orchestrator: Schema.optional(Schema.Boolean),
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
