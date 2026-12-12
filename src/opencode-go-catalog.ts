import type { Api, Model } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai/models";
import { OPENCODE_GO_MODELS } from "@earendil-works/pi-ai/providers/opencode-go.models";
import { registerGoModels, type GoModelInfo } from "./model-capabilities";

export const OPENCODE_GO_PREFIX = "opencode-go/";

const GO_APIS = new Set<Api>(["anthropic-messages", "openai-completions", "openai-responses"]);

export const GO_CATALOG: ReadonlyMap<string, Model<Api>> = new Map(
  Object.entries(OPENCODE_GO_MODELS).filter(([, model]) => GO_APIS.has(model.api)),
);

export const OPENCODE_GO_FALLBACK_ID = "deepseek-v4.1-flash";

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
