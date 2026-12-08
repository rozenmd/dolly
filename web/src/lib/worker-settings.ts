import { normalizeEffort, type Speed } from "../../../src/model-capabilities";

/** Which subscriptions are connected; `null` while not known, which counts as connected. */
export type Connected = { openai: boolean | null; anthropic: boolean };

/** An orchestrator's worker settings as saved; an absent field leaves children as before. */
export type WorkerSettings = {
  workerModel?: string | undefined;
  workerThinkingLevel?: string | undefined;
  workerSpeed?: Speed | undefined;
  workerAutoFallback?: boolean | undefined;
  /** What the workers run on when their model can't run, with the effort and speed saved with it. */
  workerFallbackModel?: string | undefined;
  workerFallbackThinkingLevel?: string | undefined;
  workerFallbackSpeed?: Speed | undefined;
};

/** A change to them; `null` clears a field back to Inherit. */
export type WorkerChange = {
  workerModel?: string | null;
  workerThinkingLevel?: string | null;
  workerSpeed?: Speed | null;
  workerAutoFallback?: boolean | null;
  workerFallbackModel?: string | null;
  workerFallbackThinkingLevel?: string | null;
  workerFallbackSpeed?: Speed | null;
};

/** Clears every worker setting: new workers start as they did before any was set. */
export const WORKER_RESET = {
  workerModel: null,
  workerThinkingLevel: null,
  workerSpeed: null,
  workerAutoFallback: null,
  workerFallbackModel: null,
  workerFallbackThinkingLevel: null,
  workerFallbackSpeed: null,
} as const satisfies WorkerChange;

/**
 * Whether new workers can run on `model` now, as the server decides (Agent.workerSettings): its
 * subscription is connected and, on OpenCode Go, the account's list has it.
 */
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

/**
 * What a session's worker settings give its new workers now, as at spawn:
 * - `model` is the saved worker model, "" for Inherit;
 * - `resolved` is the model they run on: the saved one while it is usable, else `inherited`;
 * - `effort` is a chosen effort normalised for `resolved`, or, unset, the owner's default effort
 *   as every new conversation starts with it (spawn leaves it alone, so it isn't normalised);
 * - `unset` says nothing is saved.
 */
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

/** Choosing worker model `next` ("" for Inherit): a chosen effort follows it, as the server does. */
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
