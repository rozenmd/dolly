import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vite-plus/test";
import { ModelPicker, SUBSCRIPTION_MODELS, modelName, shortModelName } from "./model-select";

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
    ).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-6", "claude-fable-5-2"]);
  });
});

it("preserves the historical Opus 5.5 label but shows Opus 5.6 for a saved picker choice", () => {
  const saved = "claude-opus-5-5";

  expect(modelName(saved)).toBe("Claude Opus 5.5");
  expect(shortModelName(saved)).toBe("Opus 5.5");

  const picker = renderToStaticMarkup(
    createElement(ModelPicker, { value: saved, onChange: vi.fn() }),
  );

  expect(picker).toContain("<span>Claude Opus 5.6</span>");
  expect(SUBSCRIPTION_MODELS).toContainEqual({
    group: CLAUDE,
    value: "claude-opus-5-6",
    label: "Claude Opus 5.6",
  });
  expect(SUBSCRIPTION_MODELS.map((option) => option.value)).not.toContain("claude-opus-5-5");
});
