import { useEffect, useRef, useState } from "react";
import { ArrowTopRightOnSquareIcon } from "@heroicons/react/16/solid";
import { codexLogin, RequestError, type CodexStatus } from "../lib/api";
import { duration } from "../lib/time";
import { DeviceCode } from "./ui";

/** Consecutive failed status checks before polling stops and asks the person to retry. */
const maxPollFailures = 5;

/**
 * Codex sign-in: ChatGPT shows a one-time code to enter at auth.openai.com/codex/device, and Dolly
 * polls its Worker until the subscription is connected. Reopening the dialog resumes a code that is
 * still valid instead of issuing a new one. Its credential is separate from Sign in with ChatGPT,
 * so both can be connected at once.
 */
export function CodexLogin({
  onConnected,
  onCancel,
}: {
  onConnected: () => void;
  onCancel: () => void;
}) {
  const [status, setStatus] = useState<CodexStatus | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [paused, setPaused] = useState(false);
  const failures = useRef(0);
  // Set synchronously on Cancel so a status response already in flight cannot report a sign-in.
  const cancelled = useRef(false);
  const connected = useRef(onConnected);
  connected.current = onConnected;

  function apply(next: CodexStatus) {
    if (cancelled.current) return;

    failures.current = 0;
    setStatus(next);
    setError("");

    if (next.state === "connected") connected.current();

    // The route normally answers a refusal with a 4xx; a status saying so is handled the same way.
    if (next.state === "refused") {
      setPaused(true);
      setError(next.reason);
    }
  }

  async function start() {
    setPending(true);
    setError("");
    setPaused(false);

    try {
      apply(await codexLogin("POST"));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not start Codex sign-in.");
    } finally {
      setPending(false);
    }
  }

  async function cancel() {
    cancelled.current = true;
    setPaused(true);
    setPending(true);

    try {
      await codexLogin("DELETE");
    } catch {
      // The pending code expires on its own; closing the dialog is what matters here.
    } finally {
      setPending(false);
      onCancel();
    }
  }

  useEffect(() => {
    let active = true;

    codexLogin().then(
      (next) => {
        if (!active) return;

        apply(next);

        // Opening the dialog is the owner asking to sign in: get the code rather than ask again.
        if (next.state === "not_connected" || next.state === "expired") void start();
      },
      (cause) =>
        active &&
        setError(cause instanceof Error ? cause.message : "Could not check Codex sign-in."),
    );

    return () => {
      active = false;
    };
  }, []);

  const awaiting = status?.state === "awaiting_code" ? status : null;

  useEffect(() => {
    if (!awaiting || paused) return;

    let active = true;
    const delay = Math.min(30, Math.max(1, awaiting.pollAfterSeconds)) * 1000;

    const timer = setTimeout(() => {
      codexLogin().then(
        (next) => active && apply(next),
        (cause) => {
          if (!active || cancelled.current) return;

          // A 4xx is ChatGPT's answer (the code was denied or expired), so stop and say it;
          // anything else may be transient and is retried a few times first.
          const answered = cause instanceof RequestError && cause.status < 500;

          failures.current += 1;

          if (answered || failures.current >= maxPollFailures) {
            setPaused(true);
            setError(cause instanceof Error ? cause.message : "Could not check Codex sign-in.");
          } else setStatus({ ...awaiting });
        },
      );
    }, delay);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [awaiting, paused]);

  if (!status)
    return (
      <div className="device-login">
        {error ? (
          <p role="alert" className="error-text">
            {error}
          </p>
        ) : (
          <p className="muted" role="status">
            Checking Codex…
          </p>
        )}
      </div>
    );

  if (awaiting)
    return (
      <div className="device-login">
        <p className="muted">
          Enter this code at{" "}
          <strong className="device-host">
            {awaiting.verificationUri.replace(/^https:\/\//, "")}
          </strong>
        </p>
        <div className="device-code-row">
          <DeviceCode code={awaiting.userCode} />
          <a
            className="primary-button"
            href={awaiting.verificationUri}
            target="_blank"
            rel="noreferrer"
          >
            Open ChatGPT
            <ArrowTopRightOnSquareIcon />
          </a>
        </div>
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        <div className="device-waiting">
          {paused ? (
            <button type="button" className="secondary-button" onClick={() => setPaused(false)}>
              Check again
            </button>
          ) : (
            <span role="status">
              <span className="status-dot working pulse" />
              Waiting for ChatGPT. Approve there, then come back here.
            </span>
          )}
          <button
            type="button"
            className="ghost-button"
            disabled={pending}
            onClick={() => void cancel()}
          >
            Cancel
          </button>
        </div>
        <p className="field-help">
          Code expires in {duration(Math.max(0, awaiting.expiresAt - Date.now()))}.
        </p>
      </div>
    );

  return (
    <div className="device-login">
      <p className="muted">
        {status.state === "expired"
          ? "That code expired before it was approved."
          : "Sign in with the ChatGPT account whose subscription runs your agents, the way the Codex CLI does. It is stored separately from Sign in with ChatGPT."}
      </p>
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
      <div className="modal-actions">
        <button
          type="button"
          className="primary-button"
          disabled={pending}
          onClick={() => void start()}
        >
          {pending
            ? "Getting a code…"
            : status.state === "expired"
              ? "Get a new code"
              : "Sign in with Codex"}
        </button>
      </div>
    </div>
  );
}
