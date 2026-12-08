import type { Api, Model } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { OPENCODE_GO_MODELS } from "@earendil-works/pi-ai/providers/opencode-go.models";
import { registerGoModels, type GoModelInfo } from "./model-capabilities";

/** Dolly's ids for Go models: `opencode-go/<catalog id>`, since Go also serves Claude and GPT ids. */
export const OPENCODE_GO_PREFIX = "opencode-go/";

/**
 * The APIs Dolly loads for Go (opencode-go.ts). Pi's catalog also has Gemini on Google's
 * Generative AI API, which names the model in the request URL rather than the body, where
 * Dolly swaps its prefixed id for Go's; Gemini models are left out rather than sent wrong.
 */
const GO_APIS = new Set<Api>(["anthropic-messages", "openai-completions", "openai-responses"]);

/** Every Go model Dolly can run, in Pi's catalog order, keyed by Go's own (bare) id. */
export const GO_CATALOG: ReadonlyMap<string, Model<Api>> = new Map(
  Object.entries(OPENCODE_GO_MODELS).filter(([, model]) => GO_APIS.has(model.api)),
);

/**
 * The model Dolly offers while it has no list from the account: it has never been read, or
 * the last key saved couldn't read it. DeepSeek V4.1 Flash is the newest general DeepSeek in
 * Pi's catalog (V4 Pro is the other). DeepSeek serves only once the Go workspace allows it
 * (OpenCode Console > Privacy > Regions > Global), which Settings says while this is in use.
 */
export const OPENCODE_GO_FALLBACK_ID = "deepseek-v4.1-flash";

/**
 * A rough strength tier from Pi's output price, as the default Go model ranks them (higher is
 * smarter): $4 or more per million output tokens is 2, $1 or more is 1, cheaper is 0. Go's
 * open models never reach the subscriptions' flagships (3).
 */
export function goTier(model: Model<Api>) {
  if (model.cost.output >= 4) return 2;

  return model.cost.output >= 1 ? 1 : 0;
}

export const goModelInfoFrom = (id: string, model: Model<Api>): GoModelInfo => ({
  id: `${OPENCODE_GO_PREFIX}${id}`,
  name: model.name,
  efforts: getSupportedThinkingLevels(model),
  tier: goTier(model),
  cost: { input: model.cost.input, output: model.cost.output },
  keepsFiles: model.api !== "openai-completions" && model.input.includes("image"),
});

registerGoModels([...GO_CATALOG].map(([id, model]) => goModelInfoFrom(id, model)));
