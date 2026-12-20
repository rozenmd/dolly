import { useState, type FormEvent } from "react";
import * as Schema from "effect/Schema";
import { request, SessionUpdateResult, SCOPE_DESCRIPTION_MAX, type SavedSession } from "../lib/api";
import { SessionProposal, type ProposalActionResult } from "./session-proposal";
import { Input, Modal } from "./ui";

export function OrchestratorScope({
  session,
  onClose,
  onSaved,
  onProposalApplied,
}: {
  session: SavedSession;
  onProposalApplied: (result: ProposalActionResult) => void;
  onClose: () => void;
  onSaved: (result: typeof SessionUpdateResult.Type) => void;
}) {
  const [draft, setDraft] = useState<string>();
  const [proposalPending, setProposalPending] = useState(false);
  const scope = draft ?? session.scopeDescription ?? "";
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  const change = session.scopeChange;
  const busy = pending || proposalPending;

  function submit(event: FormEvent) {
    event.preventDefault();

    if (scope.trim()) void save({ scopeDescription: scope.trim() });
  }

  async function save(patch: { scopeDescription: string } | { restoreScopeAt: number }) {
    if (busy) return;
    setPending(true);
    setError("");

    try {
      const text = await request(
        `/sessions/${encodeURIComponent(session.id)}`,
        patch,
        undefined,
        "PUT",
      );

      const result = Schema.decodeUnknownSync(Schema.fromJsonString(SessionUpdateResult))(text);

      if (result.scopeDescription === undefined)
        throw new Error("The session did not save a scope description.");

      onSaved(result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the scope description.");
    } finally {
      setPending(false);
    }
  }

  return (
    <Modal title={session.chief ? "Chief scope" : "Orchestrator scope"} onClose={onClose}>
      {!session.archived && (
        <SessionProposal
          sessionId={session.id}
          kind="scope"
          disabled={busy}
          hasDraft={scope !== (session.scopeDescription ?? "")}
          onPendingChange={setProposalPending}
          onApplied={(result) => {
            setDraft(undefined);
            onProposalApplied(result);
          }}
        />
      )}
      <form onSubmit={submit}>
        {session.scopeDescription === undefined && session.area && (
          <div className="orchestrator-legacy-scope">
            <p>From the first message (legacy). Set a scope to replace it.</p>
            <p>{session.area}</p>
          </div>
        )}
        <label htmlFor="orchestrator-scope">Scope description</label>
        <Input
          id="orchestrator-scope"
          value={scope}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="e.g. Maintain the public API"
          maxLength={SCOPE_DESCRIPTION_MAX}
          disabled={busy}
          required
        />
        {change && (
          <div className="orchestrator-legacy-scope">
            <p>
              Updated by chief session {change.updatedBy} on{" "}
              <time dateTime={new Date(change.updatedAt).toISOString()}>
                {new Date(change.updatedAt).toLocaleString()}
              </time>
              .
            </p>
            <p>Previous scope: {change.previous || "No saved scope"}</p>
          </div>
        )}
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        <div className="modal-actions">
          {change && (
            <button
              type="button"
              className="ghost-button"
              disabled={busy}
              onClick={() => void save({ restoreScopeAt: change.updatedAt })}
            >
              Restore previous scope
            </button>
          )}
          <button
            type="submit"
            className="primary-button"
            disabled={busy || !scope.trim() || scope.trim() === session.scopeDescription}
          >
            {pending ? "Saving…" : "Save scope"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
