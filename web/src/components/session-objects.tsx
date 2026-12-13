import { useEffect, useState } from "react";
import type { SessionObjectsSetting } from "../../../src/session-objects-contract";
import {
  matchesSessionObjectsTarget,
  readSessionObjects,
  sessionObjectsError,
  sessionObjectsView,
  writeSessionObjects,
} from "../lib/session-objects";
import { Section } from "./settings";
import { Modal } from "./ui";

type Notice = { kind: "error" | "success"; message: string };

type ReadView =
  | { phase: "unavailable"; error: string; notice?: Notice }
  | { phase: "ready"; setting: SessionObjectsSetting; notice?: Notice };

type View = ReadView | { phase: "loading" } | { phase: "saving"; setting: SessionObjectsSetting };

async function loadSettings(signal?: AbortSignal): Promise<ReadView> {
  try {
    return { phase: "ready", setting: await readSessionObjects(signal) };
  } catch (cause) {
    return { phase: "unavailable", error: sessionObjectsError(cause) };
  }
}

const actionLabel = (on: boolean) => (on ? "Enable all" : "Disable all");

export function SessionObjectsSettings() {
  const [view, setView] = useState<View>({ phase: "loading" });
  const [target, setTarget] = useState<boolean | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void loadSettings(controller.signal).then((next) => {
      if (!controller.signal.aborted) setView(next);
    });

    return () => controller.abort();
  }, []);

  async function retry() {
    setView({ phase: "loading" });
    setView(await loadSettings());
  }

  async function save(on: boolean) {
    if (view.phase !== "ready") return;
    setTarget(null);
    setView({ phase: "saving", setting: view.setting });

    let notice: Notice | undefined;

    try {
      await writeSessionObjects(on);
    } catch (cause) {
      notice = {
        kind: "error",
        message: `Could not save session objects. ${sessionObjectsError(cause)}`,
      };
    }

    const next = await loadSettings();

    if (!notice && next.phase === "ready") {
      notice = matchesSessionObjectsTarget(next.setting, on)
        ? { kind: "success", message: `Saved and verified: ${on ? "all on" : "all off"}.` }
        : {
            kind: "error",
            message: "Saved value doesn't match the request. Showing the live settings below.",
          };
    }

    setView({ ...next, notice });
  }

  const setting = "setting" in view ? view.setting : null;
  const notice = "notice" in view ? view.notice : null;

  return (
    <Section
      title="Session objects"
      description="Choose which new sessions run in their own Durable Object. Existing sessions stay where they are."
    >
      {view.phase === "loading" && (
        <p role="status" className="settings-card">
          Loading live settings…
        </p>
      )}
      {view.phase === "saving" && (
        <p role="status" className="settings-card">
          Saving and checking live settings…
        </p>
      )}
      {notice && (
        <p
          className={`settings-card${notice.kind === "error" ? " error-text" : ""}`}
          role={notice.kind === "error" ? "alert" : "status"}
        >
          {notice.message}
        </p>
      )}
      {view.phase === "unavailable" && (
        <div className="settings-card">
          <p role="alert" className="error-text">
            Could not read live session objects. {view.error}
          </p>
          <div className="session-objects-actions">
            <button type="button" className="secondary-button" onClick={() => void retry()}>
              Retry
            </button>
          </div>
        </div>
      )}
      {setting && <LiveSettings setting={setting} />}
      <div className="session-objects-actions">
        <button
          type="button"
          className="primary-button"
          disabled={view.phase !== "ready"}
          onClick={() => setTarget(true)}
        >
          Enable all
        </button>
        <button
          type="button"
          className="secondary-button"
          disabled={view.phase !== "ready"}
          onClick={() => setTarget(false)}
        >
          Disable all
        </button>
      </div>
      {view.phase === "ready" && target !== null && (
        <Modal title={`${actionLabel(target)} session objects?`} onClose={() => setTarget(null)}>
          <div className="settings-inline-form">
            <p>
              This replaces the entire setting, turns all six switches {target ? "on" : "off"}, and
              removes any saved parents allowlist. Without an allowlist, all owner-hosted direct
              parents are eligible when the worker switch is on.
            </p>
            <p>
              Existing sessions stay where they are. Object-hosted descendants stay object-hosted
              regardless of these switches.
            </p>
            {matchesSessionObjectsTarget(view.setting, target) ? (
              <p>The live settings already match. You can still reapply them.</p>
            ) : view.setting.parents === undefined &&
              sessionObjectsView(view.setting).switches.every(({ on }) => on === target) ? (
              <p>
                All six switches are already {target ? "on" : "off"}. This will save each switch
                explicitly.
              </p>
            ) : null}
          </div>
          <div className="modal-actions">
            <button type="button" className="secondary-button" onClick={() => setTarget(null)}>
              Cancel
            </button>
            <button type="button" className="primary-button" onClick={() => void save(target)}>
              {actionLabel(target)}
            </button>
          </div>
        </Modal>
      )}
    </Section>
  );
}

function LiveSettings({ setting }: { setting: SessionObjectsSetting }) {
  const { switches, summary, parents, parentsIgnored } = sessionObjectsView(setting);

  return (
    <>
      <section className="settings-card">
        <div className="session-objects-summary">
          <h2 className="settings-step">Switches</h2>
          <strong>{summary}</strong>
        </div>
        <dl className="session-object-switches">
          {switches.map(({ key, label, on }) => (
            <div className="teammate-row" key={key}>
              <dt className="connection-label">{label}</dt>
              <dd className="session-object-status">
                <span className={`status-dot${on ? " idle" : ""}`} aria-hidden="true" />
                {on ? "On" : "Off"}
              </dd>
            </div>
          ))}
        </dl>
      </section>
      <section className="settings-card">
        <h2 className="settings-step">Saved parents allowlist</h2>
        {parents === undefined ? (
          <p>All owner-hosted direct parents</p>
        ) : parents.length === 0 ? (
          <p>None (empty allowlist)</p>
        ) : (
          <p className="session-object-parent-ids">
            <code>{parents.join(", ")}</code>
          </p>
        )}
        <p className="field-help">
          {parentsIgnored
            ? "Ignored while the worker switch is off."
            : "Applies only to new workers from owner-hosted direct parents."}
        </p>
      </section>
    </>
  );
}
