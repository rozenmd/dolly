import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import {
  ArrowPathIcon,
  ClipboardDocumentIcon,
  PauseIcon,
  PencilSquareIcon,
  PlayIcon,
  PlusIcon,
  TrashIcon,
} from "@heroicons/react/24/outline";
import { AuthState, request, type ApiBody } from "../lib/api";
import {
  SCHEDULE_PRESETS,
  dateTimeInput,
  deleteAutomation,
  describeSchedule,
  ingressOrigin,
  listAutomations,
  localTimeZone,
  rotateWebhook,
  runAutomation,
  saveAutomation,
  shortDateTime,
  type Automation,
  type AutomationRun,
} from "../lib/automations";
import { AUTOMATION_RECIPES } from "../lib/automation-recipes";
import { ago } from "../lib/time";
import { untilLabel } from "../lib/scheduled";
import { RowMenu, displayName } from "./connections";
import { guessIngress } from "./github";
import { ModelPicker } from "./model-select";
import { RepositoryPicker } from "./repositories";
import { Input, Select, Textarea } from "./ui";

const message = (cause: unknown, fallback: string) =>
  cause instanceof Error && cause.message ? cause.message : fallback;

const STATUS: Record<AutomationRun["status"], { label: string; dot: string }> = {
  running: { label: "Running", dot: "working pulse" },
  succeeded: { label: "Succeeded", dot: "idle" },
  failed: { label: "Failed", dot: "failed" },
  skipped: { label: "Skipped", dot: "" },
};

const PULL_REQUEST_WHEN = "When a pull request is opened or updated";

function whenLabel(automation: Automation) {
  if (automation.event === "pull_request") return PULL_REQUEST_WHEN;

  if (automation.schedule)
    return `${describeSchedule(automation.schedule)}${automation.timeZone && automation.timeZone !== "UTC" ? ` (${automation.timeZone})` : " (UTC)"}`;

  if (automation.runAt !== undefined) return `Once, ${shortDateTime(automation.runAt)}`;

  return automation.webhookPath ? "When its webhook is called" : "Only when run by hand";
}

const TRIGGER: Record<AutomationRun["trigger"], string> = {
  schedule: "scheduled",
  manual: "by hand",
  webhook: "by webhook",
  pull_request: "for a pull request",
};

function useIngressOrigin() {
  const [origin, setOrigin] = useState(() => guessIngress(window.location.hostname));

  useEffect(() => {
    const controller = new AbortController();

    request("/auth", undefined, controller.signal)
      .then((text) => {
        const { github } = Schema.decodeUnknownSync(Schema.fromJsonString(AuthState))(text);

        if (github.connected) setOrigin((guess) => ingressOrigin(github.ingress, guess));
      })
      .catch(() => {});

    return () => controller.abort();
  }, []);

  return origin;
}

const webhookUrl = (origin: string, path: string) => `${origin}${path}`;

function RunLine({ run, now }: { run: AutomationRun; now: number }) {
  const status = STATUS[run.status];
  const detail = run.error ?? run.summary;

  return (
    <li className="automation-run">
      <span className={`status-dot ${status.dot}`} aria-hidden="true" />
      <span className="automation-run-status">{status.label}</span>
      <span className="muted">
        {TRIGGER[run.trigger]} · {ago(run.at, now)} ago
      </span>
      {detail && (
        <span className="automation-run-detail" title={detail}>
          {detail}
        </span>
      )}
      {run.sessionId && (
        <Link
          to="/session/$sessionId"
          params={{ sessionId: run.sessionId }}
          className="automation-run-link"
        >
          Open session
        </Link>
      )}
    </li>
  );
}

export function AutomationsSettings() {
  const [automations, setAutomations] = useState<readonly Automation[] | null>(null);
  const [editing, setEditing] = useState<Automation | "new" | null>(null);
  const [error, setError] = useState("");
  const [now, setNow] = useState(Date.now);
  const [busy, setBusy] = useState("");

  const [rotating, setRotating] = useState<ReadonlySet<string>>(() => new Set());
  const origin = useIngressOrigin();
                                                                                                
  const loads = useRef(0);

  const load = useCallback(async (signal?: AbortSignal) => {
    const seq = ++loads.current;

    try {
      const listed = await listAutomations(signal);

      if (seq !== loads.current) return;
      setAutomations(listed);
      setNow(Date.now());
    } catch (cause) {
      if (!signal?.aborted) setError(message(cause, "Could not load automations."));
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
                                                                                  
    const timer = setInterval(() => void load(controller.signal), 15_000);

    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [load]);

  async function rotate(id: string) {
    setRotating((current) => new Set(current).add(id));
    setError("");

    try {
      const next = await rotateWebhook(id);

      ++loads.current;
      setAutomations(
        (current) =>
          current?.map((automation) => (automation.id === next.id ? next : automation)) ?? null,
      );
      void load();
    } catch (cause) {
      setError(message(cause, "Could not replace the URL."));
    } finally {
      setRotating((current) => {
        const next = new Set(current);

        next.delete(id);

        return next;
      });
    }
  }

  async function act(id: string, action: () => Promise<void>, failure: string) {
    setBusy(id);
    setError("");

    try {
      await action();
      await load();
    } catch (cause) {
      setError(message(cause, failure));
    } finally {
      setBusy("");
    }
  }

  return (
    <section className="settings-section">
      <div className="connections-header">
        <h1>Automations</h1>
        <div className="connections-actions">
          <button
            type="button"
            className="secondary-button"
            onClick={() => void load()}
            aria-label="Refresh automations"
          >
            <ArrowPathIcon width={16} aria-hidden="true" />
            Refresh
          </button>
          <button type="button" className="primary-button" onClick={() => setEditing("new")}>
            <PlusIcon width={16} aria-hidden="true" />
            New automation
          </button>
        </div>
      </div>
      <p className="settings-description">
        Prompts that run on their own: on a schedule, once at a set time, when their webhook URL is
        called, for each pull request, or when you press Run. Each run is a fresh session with no
        memory of earlier runs; open it from here or the sidebar to read, steer or stop it. Runs can
        open pull requests but never merge them.
      </p>

      {error && (
        <div role="alert" className="inline-alert">
          <span>{error}</span>
          <button type="button" className="secondary-button" onClick={() => setError("")}>
            Dismiss
          </button>
        </div>
      )}

      {editing && (
        <AutomationForm
                                                                                                    
          key={editing === "new" ? "new" : `${editing.id}:${editing.updatedAt}`}
          automation={editing === "new" ? undefined : editing}
                                                                                           
          reviewer={
            automations?.find(
              (automation) =>
                automation.event === "pull_request" &&
                (editing === "new" || automation.id !== editing.id),
            )?.name
          }
          origin={origin}

          webhookPath={
            editing === "new"
              ? undefined
              : (automations?.find((automation) => automation.id === editing.id) ?? editing)
                  .webhookPath
          }
          rotating={editing !== "new" && rotating.has(editing.id)}
          onRotate={() => editing !== "new" && void rotate(editing.id)}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            void load();
          }}
        />
      )}

      {!automations ? (
        <div className="settings-card mcp-list" aria-busy="true">
          <p className="field-help">Loading automations…</p>
        </div>
      ) : automations.length === 0 ? (
        <div className="settings-card mcp-list">
          <p className="field-help">
            No automations yet. Try a weekly stale pull request report, a nightly dependency check,
            or a reminder to look at a deploy tomorrow morning.
          </p>
        </div>
      ) : (
        <ul className="settings-card mcp-list" aria-label="Automations">
          {automations.map((automation) => {
            const last = automation.runs[0];
                                                                                  
            const running = automation.runs.some((run) => run.status === "running");

            return (
              <li key={automation.id} className="automation-row">
                <div className={`mcp-row automation-head${automation.event ? " no-run" : ""}`}>
                  <span
                    className={`status-dot ${last ? STATUS[last.status].dot : ""}`}
                    aria-label={last ? `Last run: ${STATUS[last.status].label}` : "Never run"}
                  />
                  <div className="mcp-body">
                    <div className="mcp-title">
                      <span className="mcp-name">{automation.name}</span>
                      {!automation.enabled && <span className="mcp-pill paused">Paused</span>}
                      {automation.readOnly && (
                        <span className="mcp-pill muted-pill">Read-only</span>
                      )}
                      {automation.webhookPath && (
                        <span className="mcp-pill muted-pill">Webhook</span>
                      )}
                    </div>
                    <div className="mcp-blurb" title={automation.prompt}>
                      {automation.prompt}
                    </div>
                    <div className="mcp-meta">
                      <span className="mcp-chip">{whenLabel(automation)}</span>
                      {automation.workspace && (
                        <span className="mcp-target">{automation.workspace.repository}</span>
                      )}
                      {automation.nextRunAt !== undefined && (
                        <span
                          className="automation-next"
                          title={new Date(automation.nextRunAt).toLocaleString()}
                        >
                          next {untilLabel(automation.nextRunAt, now)}
                        </span>
                      )}
                    </div>
                  </div>
                  {                                                                                         }
                  {!automation.event && (
                    <button
                      type="button"
                      className="secondary-button automation-run-button"
                      disabled={running || busy === automation.id}
                      onClick={() =>
                        void act(
                          automation.id,
                          async () => {
                            await runAutomation(automation.id);
                          },
                          `Could not run ${automation.name}.`,
                        )
                      }
                    >
                      <PlayIcon width={16} aria-hidden="true" />
                      {running ? "Running" : "Run now"}
                    </button>
                  )}
                  <RowMenu
                    label={`Manage ${automation.name}`}
                    items={[
                      {
                        label: "Edit",
                        icon: <PencilSquareIcon />,
                        onSelect: () => setEditing(automation),
                      },
                      ...(automation.webhookPath
                        ? [
                            {
                              label: "Copy webhook URL",
                              icon: <ClipboardDocumentIcon />,
                              onSelect: () =>
                                void navigator.clipboard.writeText(
                                  webhookUrl(origin, automation.webhookPath ?? ""),
                                ),
                            },
                          ]
                        : []),
                      {
                        label: automation.enabled ? "Pause" : "Resume",
                        icon: automation.enabled ? <PauseIcon /> : <PlayIcon />,
                        onSelect: () =>
                          void act(
                            automation.id,
                            async () => {
                              await saveAutomation(automation.id, {
                                enabled: !automation.enabled,
                              });
                            },
                            `Could not update ${automation.name}.`,
                          ),
                      },
                      {
                        label: "Delete",
                        icon: <TrashIcon />,
                        danger: true,
                        separated: true,
                        onSelect: () => {
                          if (
                            !confirm(
                              `Delete "${automation.name}"? Sessions it already started stay.`,
                            )
                          )
                            return;
                          void act(
                            automation.id,
                            () => deleteAutomation(automation.id),
                            `Could not delete ${automation.name}.`,
                          );
                        },
                      },
                    ]}
                  />
                </div>
                {automation.runs.length > 0 && (
                  <details className="automation-runs">
                    <summary>
                      Recent runs ({automation.runs.length})
                      {last && (
                        <span className="muted">
                          {" "}
                          · last {STATUS[last.status].label.toLowerCase()} {ago(last.at, now)} ago
                        </span>
                      )}
                    </summary>
                    <ul>
                      {automation.runs.map((run) => (
                        <RunLine
                          key={`${run.at}-${run.sessionId ?? run.status}`}
                          run={run}
                          now={now}
                        />
                      ))}
                    </ul>
                  </details>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

type When = "schedule" | "once" | "manual" | "pull_request";

type FormValues = {
  name: string;
  prompt: string;
  when: When;
  schedule: string;
  timeZone: string;
                                                      
  runAt: string;
  repository: string;
  ref: string;
  readOnly: boolean;
  model: string;
  mcpServers: readonly string[];
                                      
  webhook: boolean;
  enabled: boolean;
};

function initialValues(automation: Automation | undefined): FormValues {
  return {
    name: automation?.name ?? "",
    prompt: automation?.prompt ?? "",
    when: automation?.event
      ? automation.event
      : !automation || automation.schedule
        ? "schedule"
        : automation.runAt !== undefined
          ? "once"
          : "manual",
    schedule: automation?.schedule ?? SCHEDULE_PRESETS[1].schedule,
                                                                                                   
    timeZone: automation?.schedule ? (automation.timeZone ?? "UTC") : localTimeZone(),
    runAt: dateTimeInput(
      new Date(automation?.runAt ?? Math.ceil((Date.now() + 3_600_000) / 3_600_000) * 3_600_000),
    ),
    repository: automation?.workspace?.repository ?? "",
    ref: automation?.workspace?.ref ?? "",
    readOnly: automation?.readOnly ?? false,
    model: automation?.model ?? "",
    mcpServers: automation?.mcpServers ?? [],
    webhook: Boolean(automation?.webhookPath),
    enabled: automation?.enabled ?? true,
  };
}

function bodyOf(values: FormValues): { error: string } | { body: ApiBody } {
  const at = values.when === "once" ? new Date(values.runAt) : undefined;

  if (at && Number.isNaN(at.getTime())) return { error: "Choose a date and time to run it at." };

  if (values.when === "pull_request")
    return {
      body: {
        name: values.name.trim(),
        prompt: values.prompt.trim(),
        enabled: values.enabled,
        event: "pull_request",
        readOnly: true,
        model: values.model || null,
        mcpServers: [],
        webhook: false,
        schedule: null,
        timeZone: null,
        runAt: null,
        workspace: null,
      },
    };

  return {
    body: {
      name: values.name.trim(),
      prompt: values.prompt.trim(),
      enabled: values.enabled,
      event: null,
      readOnly: Boolean(values.repository) && values.readOnly,
      model: values.model || null,
      mcpServers: values.readOnly ? [] : values.mcpServers,
      webhook: values.webhook,
      schedule: values.when === "schedule" ? values.schedule.trim() : null,
      timeZone: values.when === "schedule" ? values.timeZone.trim() || null : null,
      runAt: at ? at.toISOString() : null,
      workspace: values.repository
        ? {
            repository: values.repository,
            ...(values.ref && { ref: values.ref }),

          }
        : null,
    },
  };
}

const differs = <T,>(a: T, b: T) => JSON.stringify(a) !== JSON.stringify(b);

function patchOf(body: ApiBody, initial: ApiBody): ApiBody {

  const access =
    differs(body.workspace, initial.workspace) ||
    differs(body.readOnly, initial.readOnly) ||
    differs(body.mcpServers, initial.mcpServers);

  return {
    ...(differs(body.name, initial.name) && { name: body.name }),
    ...(differs(body.prompt, initial.prompt) && { prompt: body.prompt }),
    ...(differs(body.enabled, initial.enabled) && { enabled: body.enabled }),
    ...(access && {
      readOnly: body.readOnly,
      mcpServers: body.mcpServers,
      workspace: body.workspace,
    }),
    ...(differs(body.model, initial.model) && { model: body.model }),
    ...(differs(body.webhook, initial.webhook) && { webhook: body.webhook }),
    ...(differs(body.schedule, initial.schedule) && { schedule: body.schedule }),
    ...(differs(body.timeZone, initial.timeZone) && { timeZone: body.timeZone }),
    ...(differs(body.runAt, initial.runAt) && { runAt: body.runAt }),
    ...(differs(body.event, initial.event) && { event: body.event }),
  };
}

const McpNames = Schema.Struct({
  mcpServers: Schema.Array(Schema.Struct({ name: Schema.String, status: Schema.String })),
});

function AutomationForm({
  automation,
  reviewer,
  origin,
  webhookPath,
  rotating,
  onRotate,
  onClose,
  onSaved,
}: {
  automation?: Automation;
                                                                                        
  reviewer: string | undefined;
  origin: string;
                                                                         
  webhookPath: string | undefined;
                                                                                     
  rotating: boolean;
  onRotate: () => void;
  onClose: () => void;
  onSaved: () => void;
}) {
                                                                                                 
  const [opened] = useState(automation);
  const [initial] = useState(() => initialValues(opened));
  const [name, setName] = useState(initial.name);
  const [prompt, setPrompt] = useState(initial.prompt);
  const [when, setWhen] = useState<When>(initial.when);
  const [schedule, setSchedule] = useState(initial.schedule);
  const [timeZone, setTimeZone] = useState(initial.timeZone);
  const [runAt, setRunAt] = useState(initial.runAt);
  const [repository, setRepository] = useState(initial.repository);
  const [ref, setRef] = useState(initial.ref);
  const [readOnly, setReadOnly] = useState(initial.readOnly);
  const [model, setModel] = useState(initial.model);
  const [mcpServers, setMcpServers] = useState(initial.mcpServers);
  const [available, setAvailable] = useState<readonly string[]>([]);
                                                                                            
  const [loaded, setLoaded] = useState(false);
                                                                               
  const [connected, setConnected] = useState<readonly string[]>([]);
  const [connectionsFailed, setConnectionsFailed] = useState(false);
  const [enabled, setEnabled] = useState(initial.enabled);
  const [webhook, setWebhook] = useState(initial.webhook);
                                                                                              
  const [copied, setCopied] = useState<string>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [picked, setPicked] = useState("");

  useEffect(() => {
    const controller = new AbortController();

    request("/connections", undefined, controller.signal)
      .then((text) => {
        const servers = Schema.decodeUnknownSync(Schema.fromJsonString(McpNames))(text).mcpServers;

        setAvailable(servers.map((server) => server.name));
        setConnected(
          servers.filter((server) => server.status === "connected").map((server) => server.name),
        );
        setLoaded(true);
      })

      .catch(() => {
        if (!controller.signal.aborted) setConnectionsFailed(true);
      });

    return () => controller.abort();
  }, []);

  const preset = SCHEDULE_PRESETS.some((item) => item.schedule === schedule) ? schedule : "custom";

  async function save(event: FormEvent) {
    event.preventDefault();

    if (when !== "pull_request" && !repository && (picked || readOnly)) {
      setError(
        picked
          ? "Pick the repository this recipe works on."
          : "Pick the repository a read-only automation reads.",
      );

      return;
    }

    const built = bodyOf({
      name,
      prompt,
      when,
      schedule,
      timeZone,
      runAt,
      repository,
      ref,
      readOnly,
      model,
      mcpServers,
      webhook,
      enabled,
    });

    if ("error" in built) {
      setError(built.error);

      return;
    }

    const before = automation && bodyOf(initial);
    const patch = before && !("error" in before) ? patchOf(built.body, before.body) : built.body;

    const body =
      opened && patch.readOnly !== undefined
        ? {
            ...patch,

            accessWas: {
              readOnly: opened.readOnly,
              mcpServers: opened.mcpServers,
              repository: opened.workspace?.repository ?? null,
              ref: opened.workspace?.ref ?? null,
            },
          }
        : patch;

    if (automation && Object.keys(body).length === 0) {
      onClose();

      return;
    }

    setSaving(true);
    setError("");

    try {
      await saveAutomation(automation?.id, body);
      onSaved();
    } catch (cause) {
      setError(message(cause, "Could not save the automation."));
      setSaving(false);
    }
  }

  return (
    <form className="settings-card automation-form" onSubmit={(event) => void save(event)}>
      <h2 className="settings-step">{automation ? `Edit ${automation.name}` : "New automation"}</h2>
      {!automation && (
        <div className="automation-recipes" role="group" aria-label="Start from a recipe">
          <span className="field-help">Start from a recipe</span>
          <div className="automation-recipe-list">
            {AUTOMATION_RECIPES.map((recipe) => {

              const missing = recipe.mcpServers.filter((server) => !connected.includes(server));
                                                           
              const taken = recipe.event === "pull_request" && reviewer !== undefined;

              return (
                <button
                  key={recipe.id}
                  type="button"
                  className={`automation-recipe${recipe.id === picked ? " active" : ""}`}
                  aria-pressed={recipe.id === picked}
                  title={
                    taken
                      ? `"${reviewer}" already reviews pull requests.`
                      : loaded && missing.length > 0
                        ? `Connect ${missing.join(", ")} in Settings > Connections to use this recipe.`
                        : recipe.description
                  }
                  disabled={missing.length > 0 || taken}
                  onClick={() => {
                    setPicked(recipe.id);
                    setName(recipe.name);
                    setPrompt(recipe.prompt);
                    setWhen(recipe.event ?? "schedule");

                    if (recipe.schedule) setSchedule(recipe.schedule);
                    setReadOnly(recipe.readOnly);
                    setMcpServers([...recipe.mcpServers]);
                  }}
                >
                  {recipe.name}
                </button>
              );
            })}
          </div>
          {picked && (
            <p className="field-help">
              {AUTOMATION_RECIPES.find((recipe) => recipe.id === picked)?.description}
              {when !== "pull_request" && " Pick the repository it should work on below."}
            </p>
          )}
          {loaded &&
            AUTOMATION_RECIPES.some((recipe) =>
              recipe.mcpServers.some((server) => !connected.includes(server)),
            ) && (
              <p className="field-help">
                Recipes that need an MCP server you haven&apos;t connected are unavailable; hover
                one to see which.
              </p>
            )}
          {connectionsFailed && (
            <p className="field-help">
              Couldn't load your connections, so recipes that use MCP servers are unavailable.
              Reopen the form to try again.
            </p>
          )}
        </div>
      )}
      <label htmlFor="automation-name">Name</label>
      <Input
        id="automation-name"
        value={name}
        maxLength={100}
        onChange={(event) => setName(event.target.value)}
        placeholder="Stale PR monitor"
      />
      <label htmlFor="automation-prompt">Prompt</label>
      <Textarea
        id="automation-prompt"
        rows={6}
        value={prompt}
        onChange={(event) => setPrompt(event.target.value)}
        placeholder="List the open pull requests with no activity for a week, most stuck first. Don't comment on them."
      />

      <fieldset className="automation-when">
        <legend>When it runs</legend>
        {(
          [
            ["schedule", "On a schedule"],
            ["once", "Once"],
            ["manual", "No schedule (run by hand)"],
            ["pull_request", PULL_REQUEST_WHEN],
          ] as const
        ).map(([value, label]) => (
          <label key={value} className="checkbox-row">
            <input
              type="radio"
              name="automation-when"
              value={value}
              checked={when === value}
              disabled={value === "pull_request" && reviewer !== undefined}
              onChange={() => setWhen(value)}
            />
            {label}
          </label>
        ))}
        {reviewer !== undefined && (
          <p className="field-help">
            &quot;{reviewer}&quot; already reviews pull requests; only one automation can.
          </p>
        )}
      </fieldset>

      {when === "pull_request" && (
        <p className="field-help">
          Reviews each pull request in an enrolled repository when someone who can run /dolly
          commands, or a dolly session, opens it, marks it ready or pushes to it. Each review is a
          read-only session on that commit that posts inline comments. The prompt is what the
          reviewer looks for: dolly adds the pull request, its earlier reviews and how to publish.
          Findings on a pull request a dolly session opened go back to that session to fix, for up
          to 6 rounds. Pausing it stops reviews, including queued ones.
        </p>
      )}

      {when === "schedule" && (
        <div className="mcp-form-row">
          <div>
            <label htmlFor="automation-preset">Schedule</label>
            <Select
              id="automation-preset"
              value={preset}
              onChange={(event) => {
                if (event.target.value !== "custom") setSchedule(event.target.value);
              }}
            >
              {SCHEDULE_PRESETS.map((item) => (
                <option key={item.schedule} value={item.schedule}>
                  {item.label}
                </option>
              ))}
              <option value="custom">Custom (cron)</option>
            </Select>
            <Input
              id="automation-cron"
              aria-label="Cron expression"
              className="mono"
              spellCheck={false}
              value={schedule}
              onChange={(event) => setSchedule(event.target.value)}
            />
            <p className="field-help">
              Minute, hour, day of month, month, day of week. At most every 10 minutes.
            </p>
          </div>
          <div>
            <label htmlFor="automation-zone">Time zone</label>
            <Input
              id="automation-zone"
              spellCheck={false}
              value={timeZone}
              onChange={(event) => setTimeZone(event.target.value)}
              placeholder="Europe/Paris"
            />
          </div>
        </div>
      )}

      {when === "once" && (
        <>
          <label htmlFor="automation-at">Run at</label>
          <Input
            id="automation-at"
            type="datetime-local"
            value={runAt}
            onChange={(event) => setRunAt(event.target.value)}
          />
        </>
      )}

      {when !== "pull_request" && (
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={webhook}
            onChange={(event) => setWebhook(event.target.checked)}
          />
          Also run when its webhook URL is called
        </label>
      )}
      {when !== "pull_request" && webhook && (
        <div className="automation-webhook">
          {webhookPath && automation ? (
            <>
              <div className="automation-webhook-url">
                <Input
                  aria-label="Webhook URL"
                  className="mono"
                  readOnly
                  value={webhookUrl(origin, webhookPath)}
                  onFocus={(event) => event.target.select()}
                />
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() =>
                    void navigator.clipboard
                      .writeText(webhookUrl(origin, webhookPath))
                      .then(() => setCopied(webhookPath))
                  }
                >
                  <ClipboardDocumentIcon width={16} aria-hidden="true" />
                  {copied === webhookPath ? "Copied" : "Copy"}
                </button>
                <button
                  type="button"
                  className="secondary-button"
                  disabled={rotating}
                  onClick={onRotate}
                >
                  {rotating ? "Replacing…" : "New URL"}
                </button>
              </div>
              {!origin && (
                <p className="field-help">
                  Prefix it with your ingress Worker&apos;s address (Settings &gt; GitHub).
                </p>
              )}
            </>
          ) : (
            <p className="field-help">The URL appears here and in the row menu once you save.</p>
          )}
          <p className="field-help">
            A POST starts a run with the request body (up to 64 KB) as the event, at most 3 at once.
            Treat the URL like a password: anyone who has it can start runs. Send an Idempotency-Key
            or X-GitHub-Delivery header so retries don&apos;t run twice.
          </p>
        </div>
      )}

      {when !== "pull_request" && (
        <>
          <label htmlFor="repository">Repository</label>
          <RepositoryPicker
            compact
            value={repository}
            onChange={(next, defaultRef) => {
              setRepository(next);
                                                                                                  
              setRef(
                next === automation?.workspace?.repository
                  ? (automation.workspace.ref ?? "")
                  : next
                    ? defaultRef
                    : "",
              );
            }}
          />
        </>
      )}
      {when !== "pull_request" && repository && (
        <label className="checkbox-row">
          <input
            type="checkbox"
            checked={readOnly}
            onChange={(event) => setReadOnly(event.target.checked)}
          />
          Read-only: read code and report, never change the repository
        </label>
      )}

      <label htmlFor="automation-model">Model</label>
      <ModelPicker id="automation-model" value={model} onChange={setModel} />

      {when !== "pull_request" && !readOnly && (
        <fieldset className="automation-mcp">
          <legend>MCP servers runs may use</legend>
          {available.length === 0 ? (
            <p className="field-help">No MCP servers connected. Add them in Connections.</p>
          ) : (
            available.map((server) => (
              <label key={server} className="checkbox-row">
                <input
                  type="checkbox"
                  checked={mcpServers.includes(server)}
                  onChange={(event) =>
                    setMcpServers(
                      event.target.checked
                        ? [...mcpServers, server]
                        : mcpServers.filter((item) => item !== server),
                    )
                  }
                />
                {displayName(server)}
              </label>
            ))
          )}
          <p className="field-help">
            None unless ticked: they act with your credentials, and nobody watches a run live.
          </p>
        </fieldset>
      )}

      <label className="checkbox-row">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => setEnabled(event.target.checked)}
        />
        Enabled
      </label>

      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      <div className="modal-actions">
        <button type="button" className="secondary-button" onClick={onClose} disabled={saving}>
          Cancel
        </button>
        <button
          type="submit"
          className="primary-button"
          disabled={saving || !name.trim() || !prompt.trim()}
        >
          {saving ? "Saving…" : automation ? "Save" : "Create automation"}
        </button>
      </div>
    </form>
  );
}
