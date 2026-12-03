import { DEFAULT_EFFORT, ModelControl, normalizeEffort, type Speed } from "./model-select";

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
  disabled?: boolean;
  onChange: (change: WorkerChange) => void;
}) {
  const model = settings.workerModel ?? "";
  const resolved = model || inherited;
  const effort = normalizeEffort(resolved, settings.workerThinkingLevel ?? defaultEffort);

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
              : normalizeEffort(next || inherited, settings.workerThinkingLevel);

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
