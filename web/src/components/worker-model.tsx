import { ModelPicker, modelName, shortModelName } from "./model-select";

/**
 * The model an orchestrator's (or the chief of staff's) new workers run on: spawn_task uses it
 * when the call names no model. "Inherit" (the empty value) gives them the session's own model,
 * `inherited`. Changing it affects new spawns only; workers already started keep their model.
 */
export function WorkerModelPicker({
  id,
  value,
  inherited,
  disabled,
  onChange,
}: {
  id?: string;
  /** The chosen worker model, or "" to inherit. */
  value: string;
  /** The model "Inherit" resolves to now; "" when not known yet. */
  inherited: string;
  disabled?: boolean;
  onChange: (model: string) => void;
}) {
  return (
    <div
      className="worker-model"
      title="Model for the new workers this session spawns. Workers already started keep theirs."
    >
      <ModelPicker
        id={id}
        label="Worker model"
        value={value}
        disabled={disabled}
        defaultLabel={inherited ? `Inherit (${modelName(inherited)})` : "Inherit"}
        triggerLabel={`Workers: ${value ? shortModelName(value) : "Inherit"}`}
        onChange={onChange}
      />
    </div>
  );
}
