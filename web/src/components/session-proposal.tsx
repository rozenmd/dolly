import { useCallback, useEffect, useRef, useState } from "react";
import * as Schema from "effect/Schema";
import { ProposalPreview } from "../../../src/session-contracts";
import { request, RequestError, SessionUpdateResult, type ProposalKind } from "../lib/api";
import { useVisibleRefresh } from "./instructions-data";
import { InstructionDiffView, useInstructionDiff } from "./instructions-history";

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
  const [review, setReview] = useState<{ proposal: typeof ProposalPreview.Type; open: boolean }>();
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [pending, setPending] = useState<Action>();
  const [unified, setUnified] = useState(false);
  const reading = useRef<AbortController>(undefined);
  const acting = useRef(false);
  const mounted = useRef(false);
  const proposal = review?.proposal;
  const open = review?.open ?? false;

  const diff = useInstructionDiff(
    open ? (proposal?.current ?? "") : "",
    open ? proposal?.text : undefined,
  );

  const canApply = open && diff.phase !== "loading" && !hasDraft;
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
      const next = result.proposal;

      setReview((previous) => {
        if (next?.kind !== kind) return undefined;

        if (!previous) return { proposal: next, open: !compact };

        const same =
          previous.proposal.id === next.id &&
          previous.proposal.text === next.text &&
          previous.proposal.current === next.current;

        return { proposal: next, open: same && previous.open };
      });
      setError("");
      setStale(false);
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(cause instanceof RequestError ? cause.message : "Could not load the proposal.");
    }
  }, [compact, kind, path]);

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
    if (
      !proposal ||
      !open ||
      acting.current ||
      stale ||
      disabled ||
      (action === "apply" && !canApply)
    )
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
      setReview(undefined);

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
        <details open={open}>
          <summary
            onClick={(event) => {
              event.preventDefault();
              setReview((current) =>
                current?.proposal === proposal ? { ...current, open: !current.open } : current,
              );
            }}
          >
            {name} awaiting review
          </summary>
          {open && (
            <>
              <p className="muted">
                {proposal.mode === "append" ? "Append proposed" : "Replacement proposed"} by chief
                session {proposal.proposedBy}
              </p>
              <div className="session-proposal-diff">
                <InstructionDiffView
                  result={diff}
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
                  disabled={disabled || !canApply || stale || !!pending}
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
            </>
          )}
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
