import * as Schema from "effect/Schema";
import { WorkspaceInput } from "./workspace";
import { SPEEDS } from "./model-capabilities";
import { GO_CATALOG, OPENCODE_GO_FALLBACK_ID, OPENCODE_GO_PREFIX } from "./opencode-go-catalog";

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

const anthropicIds = [
  "claude-opus-5-5",
  "claude-fable-5-2",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
];

export const AnthropicModel = Schema.Literals(anthropicIds);

export { OPENCODE_GO_PREFIX };

export const opencodeGoCatalogIds = [...GO_CATALOG.keys()];

export const opencodeGoIds = opencodeGoCatalogIds.map((id) => `${OPENCODE_GO_PREFIX}${id}`);

export const OpenCodeGoModel = Schema.Literals(opencodeGoIds);

export const SessionModel = Schema.Union([OpenAIModel, AnthropicModel, OpenCodeGoModel]);
export const DEFAULT_CLAUDE_MODEL = "claude-sonnet-5-5";
export const DEFAULT_OPENAI_MODEL = "gpt-6-luna";

export const DEFAULT_OPENCODE_GO_MODEL = `${OPENCODE_GO_PREFIX}${OPENCODE_GO_FALLBACK_ID}`;

export const OPENCODE_GO_FALLBACK_MODELS: readonly string[] = [DEFAULT_OPENCODE_GO_MODEL];

export const MODEL_PROVIDERS = ["openai", "anthropic", "opencode-go"] as const;

export type ModelProvider = (typeof MODEL_PROVIDERS)[number];

export type Connected = Record<ModelProvider, boolean>;

export const CHEAPEST_MODEL = {
  anthropic: "claude-haiku-5-5",
  openai: "gpt-6-luna",
  "opencode-go": DEFAULT_OPENCODE_GO_MODEL,
} as const satisfies Record<ModelProvider, string>;

export const modelProvider = (model: string): ModelProvider =>
  model.startsWith(OPENCODE_GO_PREFIX)
    ? "opencode-go"
    : model.startsWith("claude-")
      ? "anthropic"
      : "openai";

export const PROVIDER_NAMES = {
  openai: "ChatGPT",
  anthropic: "your Claude subscription",
  "opencode-go": "OpenCode Go",
} as const satisfies Record<ModelProvider, string>;

export const connectFirst = (provider: ModelProvider) =>
  `Connect ${PROVIDER_NAMES[provider]} first`;

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const ThinkingLevel = Schema.Literals(THINKING_LEVELS);
export const DEFAULT_THINKING_LEVEL = "medium";

export const Speed = Schema.Literals(SPEEDS);

export type Speed = typeof Speed.Type;

export const DEFAULT_SPEED: Speed = "standard";

export const DEFAULT_AUTO_FALLBACK = true;

export const DefaultModelSetting = Schema.Struct({
  model: Schema.optional(Schema.NullOr(SessionModel)),
  thinkingLevel: Schema.optional(Schema.NullOr(ThinkingLevel)),
  speed: Schema.optional(Schema.NullOr(Speed)),
  autoFallback: Schema.optional(Schema.NullOr(Schema.Boolean)),
                                                                                             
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

export const SessionSettings = Schema.Struct({
  model: Schema.optional(SessionModel),
  thinkingLevel: Schema.optional(ThinkingLevel),
  speed: Schema.optional(Speed),
  autoFallback: Schema.optional(Schema.Boolean),
  workerModel: Schema.optional(Schema.NullOr(SessionModel)),
  workerThinkingLevel: Schema.optional(Schema.NullOr(ThinkingLevel)),
  workerSpeed: Schema.optional(Schema.NullOr(Speed)),
  workerAutoFallback: Schema.optional(Schema.NullOr(Schema.Boolean)),
                                                                                         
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
                                                                                              
  workerModel: Schema.optional(SessionModel),
                                                                                                    
  workerThinkingLevel: Schema.optional(ThinkingLevel),
  workerSpeed: Schema.optional(Speed),
  workerAutoFallback: Schema.optional(Schema.Boolean),
                                                                                            
  workerFallbackModel: Schema.optional(SessionModel),
  workerFallbackThinkingLevel: Schema.optional(ThinkingLevel),
  workerFallbackSpeed: Schema.optional(Speed),
  workspace: Schema.optional(WorkspaceInput),
                                                                           
  workspaceId: Schema.optional(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(100))),
                                                                                        
  orchestrator: Schema.optional(Schema.Boolean),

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
