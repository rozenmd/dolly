import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { SessionObjectsSetting } from "../../../src/session-objects-contract";
import { matchesSessionObjectsTarget, sessionObjectsView } from "../lib/session-objects";
import { sessionObjectsStore } from "../lib/session-objects-state";
import { Section } from "./settings";
import { Modal } from "./ui";

const actionLabel = (on: boolean) => (on ? "Enable all" : "Disable all");

export function SessionObjectsSettings() {
  const view = useSyncExternalStore(
    sessionObjectsStore.subscribe,
    sessionObjectsStore.getSnapshot,
    sessionObjectsStore.getServerSnapshot,
  );

  const [target, setTarget] = useState<boolean | null>(null);
  const feedback = useRef<HTMLParagraphElement>(null);
  const focusAfterSave = useRef(false);
  const confirmationTrigger = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    function revalidate() {
      if (document.visibilityState !== "visible") return;
      setTarget(null);
      void sessionObjectsStore.refresh();
    }

    window.addEventListener("focus", revalidate);
    document.addEventListener("visibilitychange", revalidate);

    return () => {
      window.removeEventListener("focus", revalidate);
      document.removeEventListener("visibilitychange", revalidate);
    };
  }, []);

  useLayoutEffect(() => {
    if (!focusAfterSave.current) return;

    if (view.phase === "saving" || document.activeElement === document.body)
      feedback.current?.focus();

    if (view.phase !== "saving") focusAfterSave.current = false;
  }, [view]);

  async function confirm(on: boolean, trigger: HTMLButtonElement) {
    confirmationTrigger.current = trigger;
    const generation = await sessionObjectsStore.refresh();

    if (generation !== undefined && sessionObjectsStore.isCurrentRead(generation)) setTarget(on);
  }

  function cancelConfirmation() {
    setTarget(null);
    requestAnimationFrame(() => confirmationTrigger.current?.focus());
  }

  function save(on: boolean) {
    focusAfterSave.current = true;
    setTarget(null);
    void sessionObjectsStore.save(on);
  }

  const setting = "setting" in view ? view.setting : null;
  const notice = "notice" in view ? view.notice : null;
  const saving = view.phase === "saving";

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
      {(saving || notice) && (
        <p
          ref={feedback}
          tabIndex={-1}
          className={`settings-card${notice?.kind === "error" ? " error-text" : ""}`}
          role={notice?.kind === "error" ? "alert" : "status"}
        >
          {saving ? "Saving and checking live settings…" : notice?.message}
        </p>
      )}
      {view.phase === "unavailable" && (
        <div className="settings-card">
          <p ref={notice ? undefined : feedback} tabIndex={-1} role="alert" className="error-text">
            Could not read live session objects. {view.error}
          </p>
          <div className="session-objects-actions">
            <button
              type="button"
              className="secondary-button"
              onClick={() => void sessionObjectsStore.refresh()}
            >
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
          onClick={(event) => void confirm(true, event.currentTarget)}
        >
          Enable all
        </button>
        <button
          type="button"
          className="secondary-button"
          disabled={view.phase !== "ready"}
          onClick={(event) => void confirm(false, event.currentTarget)}
        >
          Disable all
        </button>
      </div>
      {view.phase === "ready" && target !== null && (
        <Modal title={`${actionLabel(target)} session objects?`} onClose={cancelConfirmation}>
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
            <p>If you reload during a save, check the settings shown after reloading.</p>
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
            <button type="button" className="secondary-button" onClick={cancelConfirmation}>
              Cancel
            </button>
            <button type="button" className="primary-button" onClick={() => save(target)}>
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
