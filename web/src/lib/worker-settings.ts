import { normalizeEffort, type Speed } from "../../../src/model-capabilities";

export type Connected = { openai: boolean | null; anthropic: boolean };

export type WorkerSettings = {
  workerModel?: string | undefined;
  workerThinkingLevel?: string | undefined;
  workerSpeed?: Speed | undefined;
  workerAutoFallback?: boolean | undefined;
                                                                                                     
  workerFallbackModel?: string | undefined;
  workerFallbackThinkingLevel?: string | undefined;
  workerFallbackSpeed?: Speed | undefined;
};

export type WorkerChange = {
  workerModel?: string | null;
  workerThinkingLevel?: string | null;
  workerSpeed?: Speed | null;
  workerAutoFallback?: boolean | null;
  workerFallbackModel?: string | null;
  workerFallbackThinkingLevel?: string | null;
  workerFallbackSpeed?: Speed | null;
};

export const WORKER_RESET = {
  workerModel: null,
  workerThinkingLevel: null,
  workerSpeed: null,
  workerAutoFallback: null,
  workerFallbackModel: null,
  workerFallbackThinkingLevel: null,
  workerFallbackSpeed: null,
} as const satisfies WorkerChange;

export function usableWorkerModel(
  model: string,
  connected: Connected,
  go: readonly { id: string }[],
) {
  if (go.some((item) => item.id === model)) return true;

  if (model.startsWith("claude-")) return connected.anthropic;

  if (model.startsWith("opencode-go/")) return false;

  return connected.openai !== false;
}

export function resolveWorkers(
  settings: WorkerSettings,
  inherited: string,
  defaultEffort: string,
  connected: Connected,
  go: readonly { id: string }[],
) {
  const model = settings.workerModel ?? "";
  const resolved = model && usableWorkerModel(model, connected, go) ? model : inherited;

  const effort =
    settings.workerThinkingLevel === undefined
      ? defaultEffort
      : normalizeEffort(resolved, settings.workerThinkingLevel);

  const unset =
    settings.workerModel === undefined &&
    settings.workerThinkingLevel === undefined &&
    settings.workerSpeed === undefined &&
    settings.workerAutoFallback === undefined &&
    settings.workerFallbackModel === undefined &&
    settings.workerFallbackThinkingLevel === undefined &&
    settings.workerFallbackSpeed === undefined;

  return { model, resolved, effort, unset };
}

export function workerModelChange(
  next: string,
  settings: WorkerSettings,
  inherited: string,
  connected: Connected,
  go: readonly { id: string }[],
): WorkerChange {
  const level =
    settings.workerThinkingLevel === undefined
      ? undefined
      : normalizeEffort(
          next && usableWorkerModel(next, connected, go) ? next : inherited,
          settings.workerThinkingLevel,
        );

  return {
    workerModel: next || null,
    ...(level !== undefined &&
      level !== settings.workerThinkingLevel && { workerThinkingLevel: level }),
  };
}
