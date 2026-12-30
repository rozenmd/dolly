const RETIRED_MODELS = new Map([["claude-opus-5-5", "claude-opus-5-6"]]);

export const canonicalModel = (id: string): string => RETIRED_MODELS.get(id) ?? id;
