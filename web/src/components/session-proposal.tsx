import { useCallback, useEffect, useRef, useState } from "react";
import * as Schema from "effect/Schema";
import { Link } from "@tanstack/react-router";
import { SessionProposalPreview } from "../../../src/session-contracts";
import { request, RequestError, SessionUpdateResult, type ProposalKind } from "../lib/api";
import { useVisibleRefresh } from "./instructions-data";
import { InstructionDiffView, useInstructionDiff } from "./instructions-history";

const ReadResult = Schema.fromJsonString(
  Schema.Struct({ proposal: Schema.NullOr(SessionProposalPreview) }),
);

const ActionResult = Schema.fromJsonString(SessionUpdateResult);

export type ProposalActionResult = Schema.Schema.Type<typeof ActionResult>;

type Action = "apply" | "dismiss";

type Preview = typeof SessionProposalPreview.Type;

function reviewText(proposal: Preview) {
  return proposal.kind === "connection" ? proposal.url : proposal.text;
}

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
  const [review, setReview] = useState<{ proposal: Preview; open: boolean }>();
  const [saved, setSaved] = useState<ProposalActionResult["connection"]>();
  const [error, setError] = useState("");
  const [stale, setStale] = useState(false);
  const [pending, setPending] = useState<Action>();
  const [unified, setUnified] = useState(false);
  const reading = useRef<AbortController>(undefined);
  const acting = useRef(false);
  const mounted = useRef(false);
  const proposal = review?.proposal;
  const open = review?.open ?? false;

  const standing = proposal?.kind !== "connection" ? proposal : undefined;

  const diff = useInstructionDiff(
    open ? (standing?.current ?? "") : "",
    open ? standing?.text : undefined,
  );

  const canApply =
    open && (proposal?.kind === "connection" || diff.phase !== "loading") && !hasDraft;

  const path = `/sessions/${encodeURIComponent(sessionId)}`;

  const name = {
    connection: "Connection proposal",
    scope: "Scope proposal",
    instructions: "AGENTS.md proposal",
  }[kind];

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
          reviewText(previous.proposal) === reviewText(next) &&
          (previous.proposal.kind === "connection" ||
            (next.kind !== "connection" && previous.proposal.current === next.current));

        return { proposal: next, open: same && previous.open };
      });

      if (next?.kind === "connection") setSaved(undefined);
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
      const { id } = proposal;
      const text = reviewText(proposal);
      const raw = await request(path, { proposal: { action, kind, id, text } }, undefined, "PUT");
      const result = Schema.decodeUnknownSync(ActionResult)(raw);

      if (result.proposal !== null) throw new Error("The proposal decision was not confirmed.");
      setReview(undefined);

      if (action === "apply") {
        setSaved(result.connection);
        onApplied?.(result);
      }
    } catch (cause) {
      setError(cause instanceof RequestError ? cause.message : `Could not ${action} the proposal.`);
      setStale(cause instanceof RequestError && cause.status === 409);
    } finally {
      acting.current = false;
      setPending(undefined);
      onPendingChange?.(false);
    }
  }

  if (!proposal && !error) {
    if (!saved) return null;

    return (
      <div className="session-proposal">
        <p role="status">
          {saved.alreadySaved ? (
            <>
              <strong>{saved.name}</strong> was already saved with this URL.
            </>
          ) : (
            <>
              Saved <strong>{saved.name}</strong>.
            </>
          )}{" "}
          {saved.status === "needs-auth" ? (
            <>
              Choose Connect in <Link to="/settings/connections">Settings → Connections</Link> to
              sign in.
            </>
          ) : (
            (saved.next ?? <Link to="/settings/connections">View in Settings → Connections</Link>)
          )}
        </p>
      </div>
    );
  }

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
            {kind === "connection" && open ? name : `${name} awaiting review`}
          </summary>
          {open && (
            <>
              {proposal.kind === "connection" ? (
                <>
                  <p>
                    <strong>{proposal.name}</strong> · Host:{" "}
                    <strong>
                      <bdi>{proposal.host}</bdi>
                    </strong>
                  </p>
                  <p>
                    <code>
                      <bdi>{proposal.url}</bdi>
                    </code>
                  </p>
                  <p className="muted">
                    Proposed by session {proposal.proposedBy}. Apply saves the server. Sign in
                    separately in Settings → Connections.
                  </p>
                </>
              ) : (
                <>
                  <p className="muted">
                    {proposal.mode === "append" ? "Append proposed" : "Replacement proposed"} by
                    chief session {proposal.proposedBy}
                  </p>
                  <div className="session-proposal-diff">
                    <InstructionDiffView
                      result={diff}
                      before={proposal.current ?? ""}
                      after={proposal.text}
                      layout={{ unified, toggle: () => setUnified((value) => !value) }}
                    />
                  </div>
                </>
              )}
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
