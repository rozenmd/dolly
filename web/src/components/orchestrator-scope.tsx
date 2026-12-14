import { useState, type FormEvent } from "react";
import * as Schema from "effect/Schema";
import { request, SessionUpdateResult, SCOPE_DESCRIPTION_MAX, type SavedSession } from "../lib/api";
import { Input, Modal } from "./ui";

export function OrchestratorScope({
  session,
  onClose,
  onSaved,
}: {
  session: SavedSession;
  onClose: () => void;
  onSaved: (scope: string) => void;
}) {
  const [scope, setScope] = useState(session.scopeDescription ?? "");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  async function submit(event: FormEvent) {
    event.preventDefault();
    const description = scope.trim();

    if (pending || !description) return;
    setPending(true);
    setError("");

    try {
      const text = await request(
        `/sessions/${encodeURIComponent(session.id)}`,
        { scopeDescription: description },
        undefined,
        "PUT",
      );

      const result = Schema.decodeUnknownSync(Schema.fromJsonString(SessionUpdateResult))(text);

      if (result.scopeDescription === undefined)
        throw new Error("The session did not save a scope description.");

      onSaved(result.scopeDescription);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the scope description.");
    } finally {
      setPending(false);
    }
  }

  return (
    <Modal title="Orchestrator scope" onClose={onClose}>
      <form onSubmit={(event) => void submit(event)}>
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
          onChange={(event) => setScope(event.target.value)}
          placeholder="e.g. Maintain the public API"
          maxLength={SCOPE_DESCRIPTION_MAX}
          disabled={pending}
          required
        />
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button
            type="submit"
            className="primary-button"
            disabled={pending || !scope.trim() || scope.trim() === session.scopeDescription}
          >
            {pending ? "Saving…" : "Save scope"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
