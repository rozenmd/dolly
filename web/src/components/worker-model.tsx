import { DEFAULT_EFFORT, ModelControl, normalizeEffort, type Speed } from "./model-select";
import { useGoModels } from "../lib/opencode-go-models";

/** Which subscriptions are connected; `null` while not known, which counts as connected. */
export type Connected = { openai: boolean | null; anthropic: boolean };

/**
 * Whether new workers can run on `model` now, as the server decides (Agent.workerSettings): its
 * subscription is connected and, on OpenCode Go, the account's list has it.
 */
function usable(model: string, connected: Connected, go: readonly { id: string }[]) {
  if (go.some((item) => item.id === model)) return true;

  if (model.startsWith("claude-")) return connected.anthropic;

  if (model.startsWith("opencode-go/")) return false;

  return connected.openai !== false;
}

/** An orchestrator's worker settings as saved; an absent field leaves children as before. */
export type WorkerSettings = {
  workerModel?: string | undefined;
  workerThinkingLevel?: string | undefined;
  workerSpeed?: Speed | undefined;
  workerAutoFallback?: boolean | undefined;
};

/** A change to them; `null` clears a field back to Inherit. */
export type WorkerChange = {
  workerModel?: string | null;
  workerThinkingLevel?: string | null;
  workerSpeed?: Speed | null;
  workerAutoFallback?: boolean | null;
};

/**
 * What an orchestrator's (or the chief of staff's) new workers start on: the session model
 * control, reused, for the worker model, effort, speed and auto-fallback. spawn_task uses the
 * model when the call names none; effort, speed and auto-fallback apply to every new worker.
 *
 * Unset fields show what a worker gets without them: the session's own model (`inherited`), the
 * owner's default effort for new sessions normalised for that model (`defaultEffort`), standard
 * speed and the owner's auto-fallback default. Changes affect new spawns only.
 */
export function WorkerModelControl({
  id,
  settings,
  inherited,
  defaultEffort = DEFAULT_EFFORT,
  defaultAutoFallback = true,
  ultrafastAvailable = false,
  connected = { openai: null, anthropic: true },
  disabled,
  onChange,
}: {
  id?: string;
  settings: WorkerSettings;
  /** The model "Inherit" resolves to now; "" when not known yet. */
  inherited: string;
  /** The owner's default effort for new sessions, which workers get when none is set here. */
  defaultEffort?: string;
  defaultAutoFallback?: boolean;
  ultrafastAvailable?: boolean;
  /** Which subscriptions are connected, to tell whether the worker model is usable now. */
  connected?: Connected;
  disabled?: boolean;
  onChange: (change: WorkerChange) => void;
}) {
  const go = useGoModels();
  const model = settings.workerModel ?? "";

  // The model new workers get now: a saved one whose subscription is gone gives way to the
  // inherited one, as at spawn, and the Effort and Speed lists follow it.
  const resolved = model && usable(model, connected, go) ? model : inherited;

  // A chosen effort is normalised for that model, as at spawn. Unset, a worker keeps the owner's
  // default effort as every new conversation starts with it, so show that as it is.
  const effort =
    settings.workerThinkingLevel === undefined
      ? defaultEffort
      : normalizeEffort(resolved, settings.workerThinkingLevel);

  const unset =
    settings.workerModel === undefined &&
    settings.workerThinkingLevel === undefined &&
    settings.workerSpeed === undefined &&
    settings.workerAutoFallback === undefined;

  return (
    <div
      className="worker-model"
      title="What the new workers this session spawns start on. Workers already started keep theirs."
    >
      <ModelControl
        id={id}
        name="Workers"
        inheritLabel="Inherit"
        resetLabel="Reset to inherit"
        model={model}
        effortModel={resolved}
        defaultModel={inherited || null}
        effort={effort}
        speed={settings.workerSpeed ?? "standard"}
        autoFallback={settings.workerAutoFallback ?? defaultAutoFallback}
        placement="above"
        disabled={disabled}
        atDefault={unset}
        ultrafastAvailable={ultrafastAvailable}
        onModel={(next) => {
          // A chosen effort follows the new model as the session control's does.
          const level =
            settings.workerThinkingLevel === undefined
              ? undefined
              : normalizeEffort(
                  next && usable(next, connected, go) ? next : inherited,
                  settings.workerThinkingLevel,
                );

          onChange({
            workerModel: next || null,
            ...(level !== undefined &&
              level !== settings.workerThinkingLevel && { workerThinkingLevel: level }),
          });
        }}
        onEffort={(level) => onChange({ workerThinkingLevel: level })}
        onSpeed={(speed) => onChange({ workerSpeed: speed })}
        onAutoFallback={(enabled) => onChange({ workerAutoFallback: enabled })}
        onReset={() =>
          onChange({
            workerModel: null,
            workerThinkingLevel: null,
            workerSpeed: null,
            workerAutoFallback: null,
          })
        }
      />
    </div>
  );
}
