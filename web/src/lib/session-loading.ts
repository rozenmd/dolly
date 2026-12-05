import * as Schema from "effect/Schema";
import { RequestError, type SavedSession } from "./api";
import { sessionList } from "./session-list";
import { watchSessions } from "./session-stream";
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
) {
  const controller = new AbortController();
  let inFlight = false;
  let again = false;
  let failures = 0;
  let retry: number | undefined;

  async function refresh(trigger: "startup" | "changed" | "now" | "poll") {
    if (controller.signal.aborted || (trigger !== "startup" && document.hidden)) return;

    if (inFlight) {
      again ||= trigger === "changed";

      return;
    }

    // A pending retry already covers socket changes and polling; the owner needn't wait for it.
    if (retry !== undefined && (trigger === "changed" || trigger === "poll")) return;
    window.clearTimeout(retry);
    retry = undefined;
    inFlight = true;

    try {
      await load(AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]));
      failures = 0;
    } catch (cause) {
      if (controller.signal.aborted) return;
      const retrying = !(cause instanceof RequestError && [401, 403].includes(cause.status));
      const detail = cause instanceof Error ? cause.message : "Server unavailable";
      onFailure({ message: `Could not sync sessions: ${detail}`, retrying });
      // The retry (or next visible refresh) will pick up changes announced during the failure.
      again = false;

      if (retrying && !document.hidden) retry = window.setTimeout(now, retryDelay(failures++));
    } finally {
      inFlight = false;

      if (again) {
        again = false;
        void refresh("changed");
      }
    }
  }

  const now = () => void refresh("now");
  void refresh("startup");
  const unwatch = watchSessions(() => void refresh("changed"));
  // Poll only as a safety net for a socket that died quietly.
  const poll = window.setInterval(() => void refresh("poll"), 60_000);
  window.addEventListener("focus", now);
  window.addEventListener("online", now);
  document.addEventListener("visibilitychange", now);

  return {
    now,
    stop() {
      controller.abort();
      unwatch();
      window.clearInterval(poll);
      window.clearTimeout(retry);
      window.removeEventListener("focus", now);
      window.removeEventListener("online", now);
      document.removeEventListener("visibilitychange", now);
    },
  };
}

/** Only the root chooses for the owner. A choice made from cache is provisional until confirmed. */
export function nextSelection(
  sessions: readonly SavedSession[],
  current: string,
  restored: string,
  atRoot: boolean,
) {
  if (!atRoot || (current && current !== restored)) return current;

  if (current && sessions.some((row) => row.id === current && !row.archived)) return current;

  return lastPrompted(sessionList(sidebarSessions(sessions), "", Date.now()).active)?.id ?? "";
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
