import * as Schema from "effect/Schema";
import { RequestError, type SavedSession } from "./api";
import { canonicalSessionId } from "./session-id";
import { sessionList } from "./session-list";
import { watchSessions, type SessionsAction, type SessionsMessage } from "./session-stream";
import { sidebarSessions } from "./session-threads";
import { lastPrompted } from "./sidebar-order";

/** Back off after consecutive failures and spread tabs recovering from the same outage. */
export function retryDelay(attempt: number, jitter = Math.random()) {
  const base = [250, 1_000, 3_000][attempt] ?? 5_000;

  return Math.min(15_000, Math.round(base * (1 + 0.2 * jitter)));
}

export type ListFailure = { message: string; retrying: boolean };

/** Keep one list request in flight. A change announced mid-request needs one more fetch. */
export function watchSessionList(
  load: (signal: AbortSignal) => Promise<void>,
  onFailure: (failure: ListFailure) => void,
  /** Apply a contiguous delta in place when possible. */
  onMessage?: (message?: SessionsMessage) => SessionsAction,
  heldVersion?: () => number | undefined,
) {
  const controller = new AbortController();
  let inFlight = false;
  let refused = false;
  let blurred = false;
  let queued: number | undefined;
  let debounce: number | undefined;
  let failures = 0;
  let retry: number | undefined;

  // An unversioned reconnect cannot be proven covered by an in-flight response.
  function changed(version = Infinity) {
    if (refused || controller.signal.aborted || retry !== undefined || document.hidden) return;
    queued = Math.max(queued ?? 0, version);

    if (inFlight || debounce !== undefined) return;
    debounce = window.setTimeout(() => {
      debounce = undefined;

      if (queued !== undefined && queued > (heldVersion?.() ?? -1)) void refresh("changed");
      else queued = undefined;
    }, 75);
  }

  function refuse() {
    refused = true;
    queued = undefined;
    window.clearTimeout(retry);
    retry = undefined;
  }

  async function refresh(trigger: "startup" | "changed" | "now" | "poll") {
    if (controller.signal.aborted || (trigger !== "startup" && document.hidden)) return;

    if (inFlight || (refused && trigger !== "now")) return;

    // A pending retry already covers socket changes and polling; the owner needn't wait for it.
    if (retry !== undefined && (trigger === "changed" || trigger === "poll")) return;
    window.clearTimeout(retry);
    retry = undefined;
    refused = false;
    queued = undefined;
    window.clearTimeout(debounce);
    debounce = undefined;
    inFlight = true;

    try {
      await load(AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]));
      failures = 0;
    } catch (cause) {
      if (controller.signal.aborted || refused) return;
      const retrying = !(cause instanceof RequestError && [401, 403].includes(cause.status));
      const detail = cause instanceof Error ? cause.message : "Server unavailable";
      onFailure({ message: `Could not sync sessions: ${detail}`, retrying });
      // The retry (or next visible refresh) will pick up changes announced during the failure.
      queued = undefined;

      if (!retrying) refuse();

      if (retrying && !document.hidden) retry = window.setTimeout(now, retryDelay(failures++));
    } finally {
      inFlight = false;

      if (queued !== undefined) changed(queued);
    }
  }

  const now = () => void refresh("now");
  void refresh("startup");

  const unwatch = watchSessions((message) => {
    if (!refused && (onMessage?.(message) ?? "refresh") === "refresh") changed(message?.version);
  });

  // Poll only as a safety net for a socket that died quietly.
  const poll = window.setInterval(() => void refresh("poll"), 60_000);

  const blur = () => {
    blurred = true;
  };

  const focus = () => {
    if (!refused || blurred) now();
    blurred = false;
  };

  window.addEventListener("blur", blur);
  window.addEventListener("focus", focus);
  window.addEventListener("online", now);
  document.addEventListener("visibilitychange", now);

  return {
    now,
    changed,
    refuse,
    isRefused: () => refused,
    stop() {
      controller.abort();
      unwatch();
      window.clearInterval(poll);
      window.clearTimeout(retry);
      window.clearTimeout(debounce);
      window.removeEventListener("blur", blur);
      window.removeEventListener("focus", focus);
      window.removeEventListener("online", now);
      document.removeEventListener("visibilitychange", now);
    },
  };
}

/** Rows are immutable. Overlay only fields edited locally during this request (including unsets). */
function withEdits<T extends SavedSession>(fresh: T, before: T, local: T) {
  const next = { ...fresh };

  for (const field in local) {
    if (local[field] !== before[field]) next[field] = local[field];
  }

  for (const field in before) {
    if (!Object.hasOwn(local, field)) delete next[field];
  }

  return next;
}

/** Reconcile a first list that raced a socket update or owner edit against its cached baseline. */
export function mergeStartupList(
  before: readonly SavedSession[],
  current: readonly SavedSession[],
  saved: readonly SavedSession[],
) {
  const baseline = new Map(before.map((row) => [row.id, row]));
  const result = new Map(saved.map((row) => [row.id, row]));

  for (const local of current) {
    const old = baseline.get(local.id);

    if (old === local) continue;
    const fresh = result.get(local.id);

    if (!old) result.set(local.id, { ...fresh, ...local });
    else if (fresh) result.set(local.id, withEdits(fresh, old, local));
    // A cached row missing from the server is gone, even if its socket just updated it.
  }

  return [...result.values()];
}

/** Resolve the selection from the current route and list. A fresh list can disprove the cached
 * choice on the feed, too, but only returning to the root opens a fallback conversation. */
export function nextSelection(
  sessions: readonly SavedSession[] | undefined,
  chosen: string | undefined,
  remembered: string,
  atRoot: boolean,
) {
  // A link typed in another case names the same session: every row and link is canonical.
  const rememberedId = canonicalSessionId(remembered);

  if (chosen !== undefined) return canonicalSessionId(chosen);

  if (
    !sessions ||
    (rememberedId && sessions.some((row) => row.id === rememberedId && !row.archived))
  )
    return rememberedId;

  return atRoot
    ? (lastPrompted(sessionList(sidebarSessions(sessions), "", Date.now()).active)?.id ?? "")
    : "";
}

const openSessionKey = "dolly.sessions.open.v1";

const decodeOpen = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ sessionId: Schema.String })),
);

/** The cached list supplies the workspace; only the session id needs remembering. */
export function readOpenSession() {
  try {
    const raw = localStorage.getItem(openSessionKey);

    return raw ? decodeOpen(raw).sessionId : "";
  } catch {
    return "";
  }
}

export function rememberOpenSession(sessionId: string) {
  try {
    localStorage.setItem(openSessionKey, JSON.stringify({ sessionId }));
  } catch {
    // Storage denied or full: a future root load uses the server list as before.
  }
}
