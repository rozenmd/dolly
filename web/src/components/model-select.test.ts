import { describe, expect, it } from "vite-plus/test";
import { SUBSCRIPTION_MODELS, modelName, shortModelName } from "./model-select";

/**
 * The model menu's subscription choices: the one list the session control, Settings' model rows
 * and an automation's picker all read (model-select.tsx `useModels`). GPT-6.3 Astra is an option
 * added ahead of the generation it follows; nothing else in the list moves, and the empty
 * "Default" choice stays first, so no default changes.
 */

const CHATGPT = "ChatGPT subscription";
const CLAUDE = "Claude subscription";

describe("the model menu's subscription choices", () => {
  it("offers GPT-6.3 Astra first among the ChatGPT models, with the 6.2 entries unchanged", () => {
    const chatgpt = SUBSCRIPTION_MODELS.filter((option) => option.group === CHATGPT);

    expect(chatgpt.map((option) => option.value)).toEqual([
      "gpt-6.3-astra",
      "gpt-6.2-astra",
      "gpt-6.2-sol",
      "gpt-6.1-terra",
      "gpt-6-luna",
    ]);

    // One row each: the new option is added, not swapped in for the model it follows.
    expect(new Set(SUBSCRIPTION_MODELS.map((option) => option.value)).size).toBe(
      SUBSCRIPTION_MODELS.length,
    );
  });

  it("names the new option as OpenAI documents it, and leaves the others as they read", () => {
    expect(modelName("gpt-6.3-astra")).toBe("GPT-6.3 Astra");
    expect(shortModelName("gpt-6.3-astra")).toBe("GPT-6.3 Astra");
    expect(modelName("gpt-6.2-astra")).toBe("GPT-6.2 Astra");
    expect(modelName("gpt-6.2-sol")).toBe("GPT-6.2 Sol");

    expect(SUBSCRIPTION_MODELS.find((option) => option.value === "gpt-6.3-astra")?.label).toBe(
      "GPT-6.3 Astra",
    );
  });

  it("keeps Default first and the Claude choices as they were", () => {
    expect(SUBSCRIPTION_MODELS[0]).toMatchObject({ value: "", label: "Default" });
    expect(
      SUBSCRIPTION_MODELS.filter((option) => option.group === CLAUDE).map((option) => option.value),
    ).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2"]);
  });
});
