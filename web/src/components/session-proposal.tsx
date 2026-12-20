import { useCallback, useEffect, useRef, useState } from "react";
import * as Schema from "effect/Schema";
import { ProposalPreview } from "../../../src/session-contracts";
import { request, RequestError, SessionUpdateResult, type ProposalKind } from "../lib/api";
import { useVisibleRefresh } from "./instructions-data";
import { InstructionDiff } from "./instructions-history";

const ReadResult = Schema.fromJsonString(
  Schema.Struct({ proposal: Schema.NullOr(ProposalPreview) }),
);

const ActionResult = Schema.fromJsonString(SessionUpdateResult);

export type ProposalActionResult = Schema.Schema.Type<typeof ActionResult>;

type Action = "apply" | "dismiss";

export function SessionProposal({
  sessionId,
  kind,
  compact = false,
  refreshKey,
  disabled = false,
  hasDraft = false,
  onApplied,
  onPendingChange,
}: {
  sessionId: string;
  kind: ProposalKind;
  compact?: boolean;
  refreshKey?: string;
  disabled?: boolean;
  hasDraft?: boolean;
  onApplied?: (result: ProposalActionResult) => void;
  onPendingChange?: (pending: boolean) => void;
}) {
  const [proposal, setProposal] = useState<Schema.Schema.Type<typeof ProposalPreview> | null>(null);
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [pending, setPending] = useState<Action>();
  const [unified, setUnified] = useState(false);
  const reading = useRef<AbortController>(undefined);
  const acting = useRef(false);
  const mounted = useRef(false);
  const path = `/sessions/${encodeURIComponent(sessionId)}`;
  const name = kind === "scope" ? "Scope proposal" : "AGENTS.md proposal";

  const refresh = useCallback(async () => {
    if (acting.current || !mounted.current) return;
    reading.current?.abort();
    const controller = new AbortController();
    reading.current = controller;

    try {
      const raw = await request(
        path,
        { proposal: { action: "read", kind } },
        controller.signal,
        "PUT",
      );

      const result = Schema.decodeUnknownSync(ReadResult)(raw);

      if (controller.signal.aborted) return;
      setProposal(result.proposal?.kind === kind ? result.proposal : null);
      setError("");
      setStale(false);
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(cause instanceof RequestError ? cause.message : "Could not load the proposal.");
    }
  }, [kind, path]);

  useEffect(() => {
    mounted.current = true;
    void refresh();

    return () => {
      mounted.current = false;
      reading.current?.abort();
    };
  }, [refresh, refreshKey]);
  useVisibleRefresh(refresh);

  async function submit(action: Action) {
    if (!proposal || acting.current || stale || disabled || (action === "apply" && hasDraft))
      return;
    acting.current = true;
    reading.current?.abort();
    setError("");
    setPending(action);
    onPendingChange?.(true);

    try {
      const { id, text } = proposal;
      const raw = await request(path, { proposal: { action, kind, id, text } }, undefined, "PUT");
      const result = Schema.decodeUnknownSync(ActionResult)(raw);

      if (result.proposal !== null) throw new Error("The proposal decision was not confirmed.");
      setProposal(null);

      if (action === "apply") onApplied?.(result);
    } catch (cause) {
      setError(cause instanceof RequestError ? cause.message : `Could not ${action} the proposal.`);
      setStale(cause instanceof RequestError && cause.status === 409);
    } finally {
      acting.current = false;
      setPending(undefined);
      onPendingChange?.(false);
    }
  }

  if (!proposal && !error) return null;

  return (
    <section className="session-proposal" aria-label={name}>
      {proposal && (
        <details key={proposal.id} open={!compact || undefined}>
          <summary>{name} awaiting review</summary>
          <p className="muted">
            {proposal.mode === "append" ? "Append proposed" : "Replacement proposed"} by chief
            session {proposal.proposedBy}
          </p>
          <div className="session-proposal-diff">
            <InstructionDiff
              before={proposal.current ?? ""}
              after={proposal.text}
              layout={{ unified, toggle: () => setUnified((value) => !value) }}
            />
          </div>
          {hasDraft && <p className="muted">Finish editing before applying this proposal.</p>}
          <div className="session-proposal-actions">
            <button
              type="button"
              className="primary-button"
              disabled={disabled || hasDraft || stale || !!pending}
              onClick={() => void submit("apply")}
            >
              {pending === "apply" ? "Applying…" : "Apply proposal"}
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={disabled || stale || !!pending}
              onClick={() => void submit("dismiss")}
            >
              {pending === "dismiss" ? "Dismissing…" : "Dismiss proposal"}
            </button>
          </div>
        </details>
      )}
      {error && (
        <div>
          <p className="error-text" role="alert">
            {error}
          </p>
          <button
            type="button"
            className="secondary-button"
            disabled={!!pending}
            onClick={() => void refresh()}
          >
            Refresh proposal
          </button>
        </div>
      )}
    </section>
  );
}
