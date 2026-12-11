import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import {
  ArrowUturnLeftIcon,
  BoltIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  RocketLaunchIcon,
  UsersIcon,
} from "@heroicons/react/16/solid";
import { Picker, type PickerOption } from "./picker";
import {
  SPEEDS,
  effectiveSpeed as speedOn,
  fastSupported,
  goModelInfo,
  modelEfforts,
  ultrafastSupported,
  type Speed,
} from "../../../src/model-capabilities";
import { useGoModels } from "../lib/opencode-go-models";
import {
  WORKER_RESET,
  resolveWorkers,
  workerModelChange,
  type Connected,
  type WorkerChange,
  type WorkerSettings,
} from "../lib/worker-settings";

const CHATGPT = "ChatGPT subscription";
const CLAUDE = "Claude subscription";
const OPENCODE_GO = "OpenCode Go";

const word = (part: string) =>
  /^(gpt|o\d)$/i.test(part) ? part.toUpperCase() : part.charAt(0).toUpperCase() + part.slice(1);

/**
 * Human name for an API model ID: "gpt-6.1-sol" → "GPT-6.1 Sol",
 * "claude-opus-5-5" → "Claude Opus 5.5". Unknown IDs are prettified, never hidden.
 */
export function modelName(id: string) {
  // OpenCode Go ids carry an `opencode-go/` prefix because Go also serves Claude and GPT ids.
  const go = goModelInfo(id)?.name;

  if (go) return go;

  if (id.startsWith("opencode-go/")) return modelName(id.slice("opencode-go/".length));

  const gpt = /^gpt-([\d.]+)(?:-(.+))?$/i.exec(id);

  if (gpt) return [`GPT-${gpt[1]}`, ...(gpt[2]?.split("-").map(word) ?? [])].join(" ");

  const claude = /^claude-([a-z]+)-(\d+)-(\d+)$/i.exec(id);

  if (claude) return `Claude ${word(claude[1])} ${claude[2]}.${claude[3]}`;

  return /^[a-z0-9.-]+$/i.test(id) && id.includes("-") ? id.split("-").map(word).join(" ") : id;
}

/** The compact name a pill has room for: "Claude Opus 5.5" → "Opus 5.5". */
export const shortModelName = (id: string) => modelName(id).replace(/^Claude /, "");

/**
 * The subscription models a picker offers, in menu order: the one list every menu, Settings' model
 * rows and an automation's model picker read. Newest first; a released model is added ahead of the
 * generation it replaces, never in place of one.
 */
export const SUBSCRIPTION_MODELS: PickerOption[] = [
  { value: "", label: "Default" },
  ...["gpt-6.3-astra", "gpt-6.2-astra", "gpt-6.2-sol", "gpt-6.1-terra", "gpt-6-luna"].map(
    (value) => ({
      value,
      label: modelName(value),
      group: CHATGPT,
    }),
  ),
  ...["claude-haiku-5-5", "claude-sonnet-5-5", "claude-opus-5-5", "claude-fable-5-2"].map(
    (value) => ({ value, label: modelName(value), group: CLAUDE }),
  ),
];

/**
 * Every model a picker offers: ChatGPT's and Claude's, then the OpenCode Go models the account's
 * own list allows (lib/opencode-go-models.ts), named as Pi's catalog names them.
 */
export function useModels(): PickerOption[] {
  const go = useGoModels();

  return [
    ...SUBSCRIPTION_MODELS,
    ...go.map((model) => ({ value: model.id, label: model.name, group: OPENCODE_GO })),
  ];
}

/** Pi thinking levels. Providers clamp levels a model doesn't support to the nearest one. */
export const EFFORTS: PickerOption[] = [
  { value: "off", label: "None" },
  { value: "minimal", label: "Minimal" },
  { value: "low", label: "Low" },
  { value: "medium", label: "Medium" },
  { value: "high", label: "High" },
  { value: "xhigh", label: "Extra high" },
  { value: "max", label: "Max" },
];

export const DEFAULT_EFFORT = "medium";

export const effortName = (level: string) =>
  EFFORTS.find((option) => option.value === level)?.label ?? level;

/** A single-choice model picker, for settings where only the model is chosen. */
export function ModelPicker({
  id,
  value,
  disabled,
  defaultLabel = "Default",
  label = "Model",
  triggerLabel,
  onChange,
}: {
  id?: string;
  value: string;
  disabled?: boolean;
  /** Label for the empty value, e.g. "Default (GPT-6 Luna)". */
  defaultLabel?: string;
  /** The picker's accessible name. */
  label?: string;
  /** What the closed pill reads, when not the chosen option's label. */
  triggerLabel?: string;
  onChange: (model: string) => void;
}) {
  const options = useModels().map((model) =>
    model.value === "" ? { ...model, label: defaultLabel } : model,
  );

  const current = options.find((model) => model.value === value);

  return (
    <Picker
      id={id}
      label={label}
      className="model-picker"
      align="end"
      value={value}
      options={options}
      disabled={disabled}
      onChange={onChange}
      trigger={
        <>
          <BoltIcon className="model-picker-bolt" aria-hidden="true" />
          <span>{triggerLabel ?? current?.label ?? modelName(value)}</span>
        </>
      }
    />
  );
}

export { SPEEDS, normalizeEffort, type Speed } from "../../../src/model-capabilities";

const SPEED_NAMES: Record<Speed, string> = {
  standard: "Standard",
  fast: "Fast",
  ultrafast: "Ultrafast",
};

export const speedName = (speed: Speed) => SPEED_NAMES[speed];

/** The efforts a model accepts, as picker options; every level for an unknown model. */
export const effortsFor = (model: string) =>
  EFFORTS.filter((option) => modelEfforts(model).some((level) => level === option.value));

type List = "model" | "effort" | "speed";

/** The worker lists: the same choices as the session's, for its new workers. */
type WorkerList = `workers-${List}`;

/** The root menu, the Workers view, or one list open in place. */
/** The Workers menu's fallback lists: what new workers run on when their worker model can't run. */
type WorkerFallbackList =
  | "workers-fallback-model"
  | "workers-fallback-effort"
  | "workers-fallback-speed";

type View = "root" | "workers" | List | WorkerList | WorkerFallbackList;

type Row =
  | {
      key: string;
      kind: "list";
      label: string;
      value: string;
      /** The view it opens: a list of choices, or the Workers menu. */
      target: View;
      popup: "listbox" | "menu";
      separated?: boolean;
    }
  | {
      key: string;
      kind: "toggle";
      label: string;
      hint: string;
      checked: boolean;
      toggle: () => void;
    }
  | {
      key: string;
      kind: "action";
      label: string;
      disabled: boolean;
      icon: "check" | "undo";
      run: () => void;
    };

/** One list's choices, where its back row returns to, and what choosing does. */
type ListView = {
  options: (PickerOption & { disabled?: boolean })[];
  selected: string;
  /** The back row's text and the listbox's name. */
  label: string;
  name: string;
  choose: (value: string) => void;
};

/** The worker settings an orchestrator's (or the chief of staff's) control also offers. */
export type WorkersControl = {
  settings: WorkerSettings;
  /** The model "Inherit" resolves to now: the session's own; "" when not known yet. */
  inherited: string;
  /** The owner's default effort for new sessions, which workers get when none is set. */
  defaultEffort?: string;
  defaultAutoFallback?: boolean;
  /** Which subscriptions are connected, to tell whether the worker model is usable now. */
  connected?: Connected;
  onChange: (change: WorkerChange) => void;
};

const FALLBACK_HINT = "Move onto the fallback when a model runs out of usage";

const parentOf = (view: View): View | null =>
  view === "root" ? null : view.startsWith("workers-") ? "workers" : "root";

/**
 * One control for everything about the model a session runs on. The pill reads
 * "Opus 5.5 Medium"; its menu lists Model, Effort and Speed with their current
 * values, each opening its choices in place (a back row returns), an
 * Auto-fallback switch, and Set as default / Reset to default. It works the same with a
 * pointer, a keyboard or a thumb.
 *
 * `model` may be "" when `defaultModel` names what the empty choice resolves to,
 * as in the new-session composer. Speed, auto-fallback and the default actions
 * appear only when their handlers are given.
 *
 * With `workers` (orchestrators and the chief of staff), the menu also has a Workers row
 * opening the same choices for the new workers the session spawns, with Inherit and Reset to
 * inherit; once any is saved, the pill adds a muted "· Workers: Sonnet 5.5 High" segment, a
 * users icon on narrow screens.
 */
export function ModelControl({
  id,
  model,
  effort,
  speed = "standard",
  autoFallback = true,
  defaultModel,
  disabled,
  placement = "below",
  isDefault = false,
  atDefault = false,
  ultrafastAvailable = false,
  onModel,
  onEffort,
  onSpeed,
  onAutoFallback,
  onSetDefault,
  onReset,
  workers,
}: {
  id?: string;
  model: string;
  effort: string;
  speed?: Speed;
  autoFallback?: boolean;
  /** What "" resolves to; offering it adds a "Default" choice. Omit to hide that choice. */
  defaultModel?: string | null;
  disabled?: boolean;
  placement?: "above" | "below";
  /** The current choices are already the defaults for new sessions. */
  isDefault?: boolean;
  /** Every setting already matches the defaults, so there is nothing to reset. */
  atDefault?: boolean;
  /** The ChatGPT login is on a plan that serves Ultrafast (Pro). */
  ultrafastAvailable?: boolean;
  onModel: (model: string) => void;
  onEffort: (level: string) => void;
  onSpeed?: (speed: Speed) => void;
  onAutoFallback?: (enabled: boolean) => void;
  onSetDefault?: () => void;
  onReset?: () => void;
  /** The session's worker settings, for orchestrators and the chief of staff. */
  workers?: WorkersControl;
}) {
  const [view, setView] = useState<View | null>(null);
  const [active, setActive] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const menuId = useId();
  const open = view !== null;
  const offersDefault = defaultModel !== undefined;
  const resolved = model || defaultModel || "";
  const modelLabel = resolved ? shortModelName(resolved) : "Default";
  const effectiveSpeed = speedOn(speed, resolved, ultrafastAvailable);
  const all = useModels();
  const go = useGoModels();

  const models = offersDefault
    ? all.map((option) =>
        option.value === ""
          ? {
              ...option,
              label: "Default",
              hint: defaultModel ? modelName(defaultModel) : undefined,
            }
          : option,
      )
    : all.filter((option) => option.value !== "");

  // Like opensession, a speed the model or plan can't use isn't offered.
  const speedsFor = (target: string): PickerOption[] => {
    const hints: Record<Speed, string | undefined> = {
      standard: fastSupported(target) ? undefined : "The only speed for this model",
      fast: "Priority, uses more of your limit",
      ultrafast: "ChatGPT Pro only",
    };

    const offered: Record<Speed, boolean> = {
      standard: true,
      fast: fastSupported(target),
      ultrafast: ultrafastSupported(target) && ultrafastAvailable,
    };

    return SPEEDS.filter((value) => offered[value]).map((value) => ({
      value,
      label: speedName(value),
      hint: hints[value],
    }));
  };

  // What new workers get now, as at spawn (lib/worker-settings.ts).
  const connected = workers?.connected ?? { openai: null, anthropic: true };

  const worker = workers && {
    ...resolveWorkers(
      workers.settings,
      workers.inherited,
      workers.defaultEffort ?? DEFAULT_EFFORT,
      connected,
      go,
    ),
    autoFallback: workers.settings.workerAutoFallback ?? workers.defaultAutoFallback ?? true,
  };

  const workerSpeed =
    worker && speedOn(workers?.settings.workerSpeed, worker.resolved, ultrafastAvailable);

  // "Sonnet 5.5 High", or "Inherit High" when only effort, speed or auto-fallback is saved.
  const workerSummary =
    worker &&
    `${worker.model ? shortModelName(worker.model) : "Inherit"} ${effortName(worker.effort)}`;

  const rootRows: Row[] = [
    {
      key: "model",
      kind: "list",
      label: "Model",
      value: model
        ? modelName(model)
        : defaultModel
          ? `Default · ${modelName(defaultModel)}`
          : "Default",
      target: "model",
      popup: "listbox",
    },
    {
      key: "effort",
      kind: "list",
      label: "Effort",
      value: effortName(effort),
      target: "effort",
      popup: "listbox",
    },
    ...(onSpeed
      ? [
          {
            key: "speed",
            kind: "list",
            label: "Speed",
            value: speedName(effectiveSpeed),
            target: "speed",
            popup: "listbox",
          } as const,
        ]
      : []),
    ...(onAutoFallback
      ? [
          {
            key: "fallback",
            kind: "toggle",
            label: "Auto-fallback",
            hint: FALLBACK_HINT,
            checked: autoFallback,
            toggle: () => onAutoFallback(!autoFallback),
          } as const,
        ]
      : []),
    ...(worker
      ? [
          {
            key: "workers",
            kind: "list",
            label: "Workers",
            value: worker.unset ? "Inherit" : (workerSummary ?? "Inherit"),
            target: "workers",
            popup: "menu",
            separated: true,
          } as const,
        ]
      : []),
    ...(onSetDefault
      ? [
          {
            key: "set-default",
            kind: "action",
            label: "Set as default",
            disabled: isDefault,
            icon: "check",
            run: onSetDefault,
          } as const,
        ]
      : []),
    ...(onReset
      ? [
          {
            key: "reset",
            kind: "action",
            label: "Reset to default",
            disabled: atDefault,
            icon: "undo",
            run: onReset,
          } as const,
        ]
      : []),
  ];

  const workerRows: Row[] =
    worker && workers && workerSpeed
      ? [
          {
            key: "workers-model",
            kind: "list",
            label: "Model",
            value: worker.model
              ? modelName(worker.model)
              : workers.inherited
                ? `Inherit · ${modelName(workers.inherited)}`
                : "Inherit",
            target: "workers-model",
            popup: "listbox",
          },
          {
            key: "workers-effort",
            kind: "list",
            label: "Effort",
            value: effortName(worker.effort),
            target: "workers-effort",
            popup: "listbox",
          },
          {
            key: "workers-speed",
            kind: "list",
            label: "Speed",
            value: speedName(workerSpeed),
            target: "workers-speed",
            popup: "listbox",
          },
          {
            key: "workers-fallback-model",
            kind: "list",
            label: "Fallback",
            value: workers.settings.workerFallbackModel
              ? modelName(workers.settings.workerFallbackModel)
              : "None",
            target: "workers-fallback-model",
            popup: "listbox",
          },
          {
            key: "workers-fallback-effort",
            kind: "list",
            label: "Fallback effort",
            value: effortName(workers.settings.workerFallbackThinkingLevel ?? "medium"),
            target: "workers-fallback-effort",
            popup: "listbox",
          },
          {
            key: "workers-fallback-speed",
            kind: "list",
            label: "Fallback speed",
            value: speedName(workers.settings.workerFallbackSpeed ?? "standard"),
            target: "workers-fallback-speed",
            popup: "listbox",
          },
          {
            key: "workers-fallback",
            kind: "toggle",
            label: "Auto-fallback",
            hint: FALLBACK_HINT,
            checked: worker.autoFallback,
            toggle: () => workers.onChange({ workerAutoFallback: !worker.autoFallback }),
          },
          {
            key: "workers-reset",
            kind: "action",
            label: "Reset to inherit",
            disabled: worker.unset,
            icon: "undo",
            run: () => workers.onChange(WORKER_RESET),
          },
        ]
      : [];

  const chooseSpeed = (value: string, set?: (speed: Speed) => void) => {
    const next = SPEEDS.find((item) => item === value);

    if (next) set?.(next);
  };

  function listFor(list: List | WorkerList | WorkerFallbackList): ListView {
    if (list === "model")
      return { options: models, selected: model, label: "Model", name: "Model", choose: onModel };

    if (list === "effort")
      return {
        options: effortsFor(resolved),
        selected: effort,
        label: "Effort",
        name: "Thinking effort",
        choose: onEffort,
      };

    if (list === "speed")
      return {
        options: speedsFor(resolved),
        selected: effectiveSpeed,
        label: "Speed",
        name: "Speed",
        choose: (value) => chooseSpeed(value, onSpeed),
      };

    const target = worker?.resolved ?? "";
    const change = workers?.onChange ?? (() => {});

    if (list === "workers-model")
      return {
        // The empty choice is Inherit: the session's own model.
        options: all.map((option) =>
          option.value === ""
            ? {
                ...option,
                label: "Inherit",
                hint: workers?.inherited ? modelName(workers.inherited) : undefined,
              }
            : option,
        ),
        selected: worker?.model ?? "",
        label: "Workers model",
        name: "Workers model",
        choose: (value) =>
          workers &&
          change(workerModelChange(value, workers.settings, workers.inherited, connected, go)),
      };

    if (list === "workers-effort")
      return {
        options: effortsFor(target),
        selected: worker?.effort ?? "",
        label: "Workers effort",
        name: "Workers thinking effort",
        choose: (value) => change({ workerThinkingLevel: value }),
      };

    // The worker fallback: the model its workers run on when theirs can't run, and its effort and speed.
    const fallback = workers?.settings.workerFallbackModel ?? "";
    const fallbackTarget = fallback || target;

    if (list === "workers-fallback-model")
      return {
        options: all.map((option) => (option.value === "" ? { ...option, label: "None" } : option)),
        selected: fallback,
        label: "Fallback",
        name: "Workers fallback model",
        choose: (value) => change({ workerFallbackModel: value || null }),
      };

    if (list === "workers-fallback-effort")
      return {
        options: [{ value: "", label: "Default" }, ...effortsFor(fallbackTarget)],
        selected: workers?.settings.workerFallbackThinkingLevel ?? "",
        label: "Fallback effort",
        name: "Workers fallback thinking effort",
        choose: (value) => change({ workerFallbackThinkingLevel: value || null }),
      };

    if (list === "workers-fallback-speed")
      return {
        options: speedsFor(fallbackTarget),
        selected: workers?.settings.workerFallbackSpeed ?? "standard",
        label: "Fallback speed",
        name: "Workers fallback speed",
        choose: (value) => chooseSpeed(value, (next) => change({ workerFallbackSpeed: next })),
      };

    return {
      options: speedsFor(target),
      selected: workerSpeed ?? "standard",
      label: "Workers speed",
      name: "Workers speed",
      choose: (value) => chooseSpeed(value, (next) => change({ workerSpeed: next })),
    };
  }

  const list = view && view !== "root" && view !== "workers" ? listFor(view) : undefined;

  // The rows of the open menu: the root's from index 0; in the Workers view index 0 is its back
  // row, as it is in a list, whose choices aren't rows.
  const menuRows = { root: rootRows, workers: workerRows }[view === "workers" ? view : "root"];
  const offset = view === "root" ? 0 : 1;
  const count = (list ? list.options.length : menuRows.length) + offset;
  const activeRow: Row | undefined = list ? undefined : menuRows[active - offset];

  useEffect(() => {
    if (!open) return;

    const onPointer = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || !root.current?.contains(event.target)) setView(null);
    };

    document.addEventListener("pointerdown", onPointer);

    return () => document.removeEventListener("pointerdown", onPointer);
  }, [open]);

  useEffect(() => {
    if (open) panel.current?.focus();
  }, [open, view]);

  /** Open `next`; coming back from `from`, the row that opened it is active again. */
  function show(next: View, from?: View) {
    if (next === "root")
      setActive(Math.max(0, from ? rootRows.findIndex((row) => row.key === from) : 0));
    else if (next === "workers")
      setActive(
        from
          ? Math.max(
              0,
              workerRows.findIndex((row) => row.key === from),
            ) + 1
          : 1,
      );
    else {
      const opened = listFor(next);
      const index = opened.options.findIndex((option) => option.value === opened.selected);

      setActive(Math.max(0, index) + 1);
    }

    setView(next);
  }

  function back() {
    const parent = view && parentOf(view);

    if (view && parent) show(parent, view);
  }

  function close() {
    setView(null);
    button.current?.focus();
  }

  function choose(option: PickerOption & { disabled?: boolean }) {
    if (option.disabled || !list) return;

    list.choose(option.value);
    close();
  }

  function activateRow(row: Row) {
    if (row.kind === "list") show(row.target);
    else if (row.kind === "toggle") row.toggle();
    else if (!row.disabled) {
      row.run();
      close();
    }
  }

  function activate(index: number) {
    if (view === "root") activateRow(rootRows[index]);
    else if (index === 0) back();
    else if (view === "workers") activateRow(workerRows[index - 1]);
    else if (list) choose(list.options[index - 1]);
  }

  function onKeyDown(event: KeyboardEvent) {
    const last = count - 1;

    const moves = new Map([
      ["ArrowDown", active >= last ? 0 : active + 1],
      ["ArrowUp", active <= 0 ? last : active - 1],
      ["Home", 0],
      ["End", last],
    ]);

    const next = moves.get(event.key);

    if (next !== undefined) {
      event.preventDefault();
      setActive(next);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      activate(active);
    } else if (event.key === "ArrowRight" && activeRow?.kind === "list") {
      event.preventDefault();
      activate(active);
    } else if ((event.key === "ArrowLeft" || event.key === "Escape") && view && view !== "root") {
      // One level back: a worker list to the Workers view, either to the root.
      event.preventDefault();
      event.stopPropagation();
      back();
    } else if (event.key === "Escape") {
      // Don't let the surrounding dialog close too.
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === "Tab") {
      setView(null);
    }
  }

  const speedSuffix = (value: Speed) =>
    value === "standard" ? "" : `, ${speedName(value).toLowerCase()}`;

  const ownLabel = `Model: ${modelName(resolved || "Default")}, effort: ${effortName(effort)}${speedSuffix(effectiveSpeed)}`;

  const workersLabel =
    worker &&
    (worker.unset
      ? "Workers: inherit"
      : `Workers: ${worker.model ? modelName(worker.model) : "inherit"}, effort: ${effortName(worker.effort)}${speedSuffix(workerSpeed ?? "standard")}`);

  function renderRow(row: Row, index: number, previous: Row | undefined) {
    const className = `picker-option model-control-row${index === active ? " active" : ""}`;

    const separated =
      (row.kind === "list" && row.separated) ||
      (row.kind === "action" && previous !== undefined && previous.kind !== "action");

    return (
      <div key={row.key} role="presentation">
        {separated && <div className="model-control-separator" role="separator" />}
        {row.kind === "list" && (
          <div
            id={`${menuId}-${index}`}
            role="menuitem"
            aria-haspopup={row.popup}
            data-row={row.key}
            className={className}
            onPointerMove={() => setActive(index)}
            onClick={() => activateRow(row)}
          >
            <span className="picker-label">{row.label}</span>
            <span className="model-control-value">{row.value}</span>
            <ChevronRightIcon className="model-control-arrow" aria-hidden="true" />
          </div>
        )}
        {row.kind === "toggle" && (
          <div
            id={`${menuId}-${index}`}
            role="menuitemcheckbox"
            aria-checked={row.checked}
            data-row={row.key}
            className={`${className} model-control-toggle`}
            onPointerMove={() => setActive(index)}
            onClick={() => activateRow(row)}
          >
            <span className="model-control-text">
              <span className="picker-label">{row.label}</span>
              <span className="model-control-hint">{row.hint}</span>
            </span>
            <CheckIcon className="model-control-check" aria-hidden="true" />
          </div>
        )}
        {row.kind === "action" && (
          <div
            id={`${menuId}-${index}`}
            role="menuitem"
            aria-disabled={row.disabled}
            data-row={row.key}
            className={`${className} model-control-action`}
            onPointerMove={() => setActive(index)}
            onClick={() => activateRow(row)}
          >
            <span className="picker-label">{row.label}</span>
            {row.icon === "check" ? (
              row.disabled && <CheckIcon className="model-control-arrow" aria-hidden="true" />
            ) : (
              <ArrowUturnLeftIcon className="model-control-arrow" aria-hidden="true" />
            )}
          </div>
        )}
      </div>
    );
  }

  function backRow(label: string, role: "menuitem" | "option") {
    return (
      <div
        id={`${menuId}-0`}
        role={role}
        {...(role === "option" && { "aria-selected": false })}
        className={`picker-option model-control-back${active === 0 ? " active" : ""}`}
        onPointerMove={() => setActive(0)}
        onClick={() => activate(0)}
      >
        <ChevronLeftIcon className="model-control-arrow" aria-hidden="true" />
        <span className="picker-label">{label}</span>
      </div>
    );
  }

  let previousGroup: string | undefined;

  return (
    <div ref={root} className={`picker model-control${placement === "above" ? " opens-up" : ""}`}>
      <button
        ref={button}
        id={id}
        type="button"
        className="picker-trigger"
        aria-label={workersLabel ? `${ownLabel}. ${workersLabel}` : ownLabel}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        data-model={model}
        data-effort={effort}
        data-speed={effectiveSpeed}
        {...(worker &&
          !worker.unset && {
            "data-workers-model": worker.model,
            "data-workers-effort": worker.effort,
            "data-workers-speed": workerSpeed,
          })}
        disabled={disabled}
        onClick={() => (open ? setView(null) : show("root"))}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            show("root");
          }
        }}
      >
        {effectiveSpeed === "fast" && (
          <BoltIcon className="model-control-fast" aria-hidden="true" />
        )}
        {effectiveSpeed === "ultrafast" && (
          <RocketLaunchIcon className="model-control-fast" aria-hidden="true" />
        )}
        <span className="model-control-model">{modelLabel}</span>
        <span className="model-control-effort">{effortName(effort)}</span>
        {worker && !worker.unset && (
          <>
            <span className="model-control-workers" aria-hidden="true">
              · Workers: {workerSummary}
            </span>
            <UsersIcon className="model-control-workers-icon" aria-hidden="true" />
          </>
        )}
        <ChevronDownIcon className="picker-chevron" aria-hidden="true" />
      </button>
      {open && (
        <div className="picker-menu align-end model-control-menu">
          {view === "root" && (
            <div
              ref={panel}
              id={menuId}
              role="menu"
              aria-label="Model settings"
              tabIndex={-1}
              aria-activedescendant={`${menuId}-${active}`}
              onKeyDown={onKeyDown}
            >
              {rootRows.map((row, index) => renderRow(row, index, rootRows[index - 1]))}
            </div>
          )}
          {view === "workers" && (
            <div
              ref={panel}
              id={menuId}
              role="menu"
              aria-label="Workers model settings"
              tabIndex={-1}
              aria-activedescendant={`${menuId}-${active}`}
              onKeyDown={onKeyDown}
            >
              {backRow("Workers", "menuitem")}
              <div className="model-control-note" role="presentation">
                New workers start on these. Running workers keep theirs.
              </div>
              {workerRows.map((row, index) => renderRow(row, index + 1, workerRows[index - 1]))}
            </div>
          )}
          {list && (
            <div
              ref={panel}
              id={menuId}
              role="listbox"
              aria-label={list.name}
              tabIndex={-1}
              aria-activedescendant={`${menuId}-${active}`}
              onKeyDown={onKeyDown}
            >
              {backRow(list.label, "option")}
              {list.options.map((option, offset) => {
                const index = offset + 1;

                const heading =
                  option.group && option.group !== previousGroup ? option.group : undefined;

                previousGroup = option.group;

                return (
                  <div key={option.value || "__none__"} role="presentation">
                    {heading && (
                      <div className="picker-group" role="presentation">
                        {heading}
                      </div>
                    )}
                    <div
                      id={`${menuId}-${index}`}
                      role="option"
                      aria-selected={option.value === list.selected}
                      aria-disabled={option.disabled || undefined}
                      className={`picker-option${index === active ? " active" : ""}`}
                      onPointerMove={() => setActive(index)}
                      onClick={() => choose(option)}
                    >
                      <span className="picker-label">{option.label}</span>
                      {option.hint && <span className="picker-hint">{option.hint}</span>}
                      <CheckIcon className="picker-check" aria-hidden="true" />
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
