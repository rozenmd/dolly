import { useEffect, useRef, useState, type FormEvent } from "react";
import * as Schema from "effect/Schema";
import {
  opencodeGoStatus,
  refreshOpenCodeGoModels,
  request,
  type OpenCodeGoStatus,
} from "../lib/api";
import { setGoModels } from "../lib/opencode-go-models";
import { Input } from "./ui";

const Probe = Schema.Struct({
  ok: Schema.Boolean,
  model: Schema.String,
  durationMs: Schema.Number,
  message: Schema.String,
  upstream: Schema.NullOr(Schema.Struct({ status: Schema.Number, contentType: Schema.String })),
});

/**
 * The OpenCode Go row in Settings > Models: paste a Console API key (checked against Go before
 * it is saved), see and refresh the models the account allows, run a live test, or disconnect.
 */
export function OpenCodeGoConnection({
  onConnection,
}: {
  onConnection: (connected: boolean) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [connected, setConnected] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [key, setKey] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [probe, setProbe] = useState<typeof Probe.Type | null>(null);
  const [status, setStatus] = useState<OpenCodeGoStatus | null>(null);
  const notify = useRef(onConnection);
  notify.current = onConnection;

  function show(next: OpenCodeGoStatus) {
    setStatus(next);
    setConnected(next.connected);
    setGoModels(next);
    notify.current(next.connected);
  }

  useEffect(() => {
    let active = true;
    opencodeGoStatus().then(
      (status) => {
        if (!active) return;
        show(status);
        setLoaded(true);
      },
      (cause: unknown) => {
        if (active)
          setError(cause instanceof Error ? cause.message : "Could not load OpenCode Go status.");
      },
    );

    return () => {
      active = false;
    };
  }, []);

  async function run(action: () => Promise<void>) {
    setPending(true);
    setError("");

    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "OpenCode Go request failed.");
    } finally {
      setPending(false);
    }
  }

  function save(event: FormEvent) {
    event.preventDefault();
    void run(async () => {
      await request("/auth/opencode-go", { key }, undefined, "PUT");
      setKey("");
      setProbe(null);
      setExpanded(false);
      show(await opencodeGoStatus());
    });
  }

  function disconnect() {
    if (!confirm("Disconnect OpenCode Go? OpenCode Go sessions will need a new API key.")) return;

    void run(async () => {
      await request("/auth/opencode-go", undefined, undefined, "DELETE");
      setProbe(null);
      show({ connected: false });
    });
  }

  function refresh() {
    void run(async () => show(await refreshOpenCodeGoModels()));
  }

  function test() {
    void run(async () => {
      setProbe(
        Schema.decodeUnknownSync(Schema.fromJsonString(Probe))(
          await request("/auth/opencode-go/test", {}),
        ),
      );
    });
  }

  return (
    <>
      <div className="connection-row" aria-label="OpenCode Go connection">
        <span className={`status-dot ${connected ? "idle" : ""}`} />
        <span className="connection-label">
          OpenCode Go
          <span className="muted">
            {!loaded ? "Checking…" : connected ? "Connected" : "Not connected"}
          </span>
        </span>
        {connected ? (
          <>
            <button type="button" className="secondary-button" disabled={pending} onClick={test}>
              Test
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={pending}
              onClick={disconnect}
            >
              Disconnect
            </button>
          </>
        ) : (
          loaded &&
          !expanded && (
            <button type="button" className="primary-button" onClick={() => setExpanded(true)}>
              Connect
            </button>
          )
        )}
      </div>
      {expanded && !connected && (
        <div className="anthropic-connection">
          <p className="field-help">
            Create an API key in the OpenCode Console on a workspace with a Go subscription, then
            paste it here. Dolly checks it with OpenCode Go before saving it.
          </p>
          <form onSubmit={save}>
            <label htmlFor="opencode-go-key">OpenCode API key</label>
            <Input
              id="opencode-go-key"
              name="opencode-go-key"
              type="password"
              autoComplete="off"
              value={key}
              onChange={(event) => setKey(event.target.value)}
              required
              disabled={pending}
              placeholder="oc_sk_…"
            />
            <button type="submit" className="secondary-button" disabled={pending || !key.trim()}>
              {pending ? "Checking…" : "Save key"}
            </button>
          </form>
          <div className="modal-actions">
            <button type="button" className="ghost-button" onClick={() => setExpanded(false)}>
              Cancel
            </button>
          </div>
        </div>
      )}
      {connected && status && <GoModelList status={status} pending={pending} onRefresh={refresh} />}
      {probe && (
        <div
          role={probe.ok ? "status" : "alert"}
          className={probe.ok ? "field-help" : "error-text"}
        >
          <p>{probe.message}</p>
          <p>
            {probe.model} · {probe.durationMs} ms
            {probe.upstream
              ? ` · HTTP ${probe.upstream.status} · ${probe.upstream.contentType}`
              : ""}
          </p>
        </div>
      )}
      {error && (
        <p role="alert" className="error-text">
          {error}
        </p>
      )}
    </>
  );
}

/**
 * The models the saved key may use. While Dolly has no list from the account it offers DeepSeek
 * alone, which serves only once the Go workspace allows it, so the card says how to enable it.
 */
function GoModelList({
  status,
  pending,
  onRefresh,
}: {
  status: OpenCodeGoStatus;
  pending: boolean;
  onRefresh: () => void;
}) {
  const names = (status.models ?? []).map((model) => model.name).join(", ");
  const hidden = status.hidden ?? [];

  return (
    <div className="go-models field-help" aria-label="OpenCode Go models">
      {status.source === "fallback" ? (
        <p role="alert">
          {status.fetchedAt == null
            ? "Couldn't load your models"
            : "None of your models are ones Dolly can run"}
          ; showing {names || "DeepSeek"}. Enable it in OpenCode Console &gt; Privacy &gt; Regions
          if requests fail.
        </p>
      ) : (
        <p>
          Your models: {names}
          {status.fetchedAt != null && ` · updated ${new Date(status.fetchedAt).toLocaleString()}`}
        </p>
      )}
      {hidden.length > 0 && (
        <p>Not offered (Dolly doesn't know how to call them yet): {hidden.join(", ")}</p>
      )}
      {status.error && (
        <p className="error-text">
          {status.source === "live" ? "Last refresh failed, keeping this list: " : ""}
          {status.error}
        </p>
      )}
      <div className="modal-actions">
        <button type="button" className="secondary-button" disabled={pending} onClick={onRefresh}>
          Refresh models
        </button>
      </div>
    </div>
  );
}
