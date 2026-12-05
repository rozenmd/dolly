import * as Schema from "effect/Schema";
import { Snapshot } from "./api";

/** Each connection starts with a fresh snapshot; timers only retry dropped sockets. */
export function watchSession(
  id: string,
  onSnapshot: (snapshot: typeof Snapshot.Type) => void,
  onError: (message: string) => void,
) {
  let stopped = false;
  let socket: WebSocket;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;

  function connect() {
    const url = new URL(`/api/sessions/${encodeURIComponent(id)}/events`, window.location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    socket = new WebSocket(url);
    socket.onmessage = (event) => {
      if (stopped) return;

      try {
        const snapshot = Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot))(event.data);
        attempts = 0;
        onSnapshot(snapshot);
      } catch {
        onError("Could not read the session update. Reconnecting…");
        socket.close();
      }
    };

    socket.onerror = () => {
      if (!stopped) onError("Session connection lost. Reconnecting…");
      socket.close();
    };

    socket.onclose = () => {
      if (stopped) return;
      onError("Session connection lost. Reconnecting…");
      timer = setTimeout(connect, Math.min(1000 * 2 ** attempts++, 30_000));
    };
  }

  connect();

  return () => {
    stopped = true;
    clearTimeout(timer);
    socket.close();
  };
}

const SessionsMessageSchema = Schema.Struct({
  type: Schema.Literal("sessions"),
  version: Schema.Number,
  previous: Schema.optional(Schema.Number),
  sessions: Schema.optional(
    Schema.Array(
      Schema.Struct({
        id: Schema.String,
        activity: Schema.optional(Schema.String),
      }),
    ),
  ),
});

export type SessionsMessage = typeof SessionsMessageSchema.Type;

/** What a tab should do with one feed message, given the list version it holds. */
export type SessionsAction = "ignore" | "apply-activity" | "refresh";

export function sessionsAction(
  held: number | undefined,
  message: SessionsMessage | undefined,
): SessionsAction {
  if (!message) return "refresh";

  if (message.sessions?.length) {
    if (held !== undefined && message.previous === held) return "apply-activity";

    if (held !== undefined && message.version <= held) return "ignore";

    return "refresh";
  }

  if (held !== undefined && message.version <= held) return "ignore";

  return "refresh";
}

/**
 * The sidebar's change feed: `onChange` runs when the session list changed on the server, and on
 * each reconnect, since changes made while disconnected were not announced. The first connection
 * needs no catch-up: the list's own startup fetch covers it. A message with `sessions` is an
 * activity-only delta that can be applied without rebuilding the list; otherwise `version` is the
 * new list version.
 */
export function watchSessions(onChange: (message?: SessionsMessage) => void) {
  let stopped = false;
  let socket: WebSocket;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  let opened = false;

  function connect() {
    const url = new URL("/api/events", window.location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    socket = new WebSocket(url);
    socket.onopen = () => {
      attempts = 0;

      if (opened && !stopped) onChange();
      opened = true;
    };

    socket.onmessage = (event) => {
      if (stopped) return;

      try {
        const message = Schema.decodeUnknownSync(Schema.fromJsonString(SessionsMessageSchema))(
          String(event.data),
        );

        onChange(message);
      } catch {
        onChange();
      }
    };

    socket.onerror = () => socket.close();
    socket.onclose = () => {
      if (!stopped) timer = setTimeout(connect, Math.min(1000 * 2 ** attempts++, 30_000));
    };
  }

  connect();

  return () => {
    stopped = true;
    clearTimeout(timer);
    socket.close();
  };
}
