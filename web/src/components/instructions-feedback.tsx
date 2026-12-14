import type { ReactNode } from "react";
import type { InstructionStore, InstructionView } from "../lib/instructions-state";

export function LoadFailure({ children, retry }: { children: ReactNode; retry: () => void }) {
  return (
    <div className="instructions-message">
      <p role="alert" className="error-text">
        {children}
      </p>
      <button type="button" className="secondary-button" onClick={retry}>
        Retry
      </button>
    </div>
  );
}

export function InstructionNotice({
  view,
  store,
  inHistory = false,
}: {
  view: InstructionView;
  store: InstructionStore;
  inHistory?: boolean;
}) {
  const notice = view.notice;

  if (!notice) return null;

  if (notice.kind === "saved")
    return (
      <p className="instructions-feedback" role="status">
        {notice.message}
      </p>
    );

  if (notice.kind === "error")
    return (
      <p role="alert" className="error-text">
        {notice.message}
      </p>
    );

  if (!("attempt" in notice)) return null;
  const draft = view.draft?.text ?? notice.attempt.text;

  return (
    <div className="instructions-conflict">
      <p role="alert">
        {notice.kind === "conflict"
          ? view.draft
            ? "A newer revision was saved. Your draft is unchanged."
            : "A newer revision was saved. The restore was not applied."
          : "Could not verify whether this was saved"}
      </p>
      {notice.kind === "unverified" && (
        <p className="muted">
          The write will not be repeated. Check the live revision or discard this attempt before
          starting again.
        </p>
      )}
      <details>
        <summary>Compare latest vs {view.draft ? "draft" : "restore text"}</summary>
        <div className="instructions-sources">
          <div>
            <h3>Latest {view.head?.revisionId}</h3>
            <pre>{view.head?.text ?? "No current revision"}</pre>
          </div>
          <div>
            <h3>{view.draft ? "Draft" : "Restore text"}</h3>
            <pre>{draft}</pre>
          </div>
        </div>
      </details>
      {!inHistory && view.draft && notice.kind === "conflict" && (
        <p className="muted">
          Keeping your draft uses the latest revision as its base. Nothing is saved until you save
          again.
        </p>
      )}
      <div className="instructions-actions">
        {notice.kind === "unverified" && (
          <button
            className="secondary-button"
            type="button"
            disabled={view.busy}
            onClick={() => void store.check()}
          >
            Retry check
          </button>
        )}
        {!inHistory && view.draft && notice.kind === "conflict" && (
          <button
            className="secondary-button"
            type="button"
            disabled={view.busy || view.reading || !!view.readError}
            onClick={store.keepDraft}
          >
            Keep my draft
          </button>
        )}
        {inHistory && view.draft ? (
          <p className="muted">Return to the file editor to keep editing or discard the draft.</p>
        ) : (
          <button
            className="secondary-button"
            type="button"
            disabled={view.busy}
            onClick={() => {
              store.discard();
              void store.refresh();
            }}
          >
            {inHistory ? "Reload current revision" : "Reload and discard draft"}
          </button>
        )}
      </div>
    </div>
  );
}
