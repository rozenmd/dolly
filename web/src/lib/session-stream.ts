import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SOCKET_SIGNED_OUT } from "../../../src/auth-contract";
import { reportSignedOut } from "./auth-state";
import { SavedSession, Snapshot } from "./api";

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

    socket.onclose = (event?: { code?: number }) => {
      if (stopped) return;

      // The server closed this socket because the sign-in was revoked (src/auth-contract.ts): the
      // page is about to show the gate, so reconnecting would only be refused again.
      if (event?.code === SOCKET_SIGNED_OUT) {
        stopped = true;
        reportSignedOut();

        return;
      }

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

const Activities = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    activity: Schema.optional(Schema.String),
  }),
);

const SessionsMessageSchema = Schema.Struct({
  type: Schema.Literal("sessions"),
  version: Schema.Number,
  previous: Schema.optional(Schema.Number),
  rows: Schema.optional(Schema.Array(SavedSession)),
  // Mixed frames use a different key so old clients cannot apply only half their changes.
  activities: Schema.optional(Activities),
  sessions: Schema.optional(Activities),
});

export type SessionsMessage = typeof SessionsMessageSchema.Type;

/** The frame a revoked sessions feed sends before it closes (src/auth-contract.ts's AuthFeedFrame). */
const AuthFrame = Schema.Struct({ type: Schema.Literal("auth"), state: Schema.Literal("revoked") });

/** Whether one feed frame says this browser's sign-in was revoked. */
export function revokedFrame(text: string) {
  return Option.isSome(Schema.decodeUnknownOption(Schema.fromJsonString(AuthFrame))(text));
}

/** What a tab should do with one feed message, given the list version it holds. */
export type SessionsAction = "ignore" | "apply-activity" | "apply-rows" | "refresh";

export function sessionsAction(
  held: number | undefined,
  message: SessionsMessage | undefined,
): SessionsAction {
  if (!message) return "refresh";

  if (held !== undefined && message.version <= held) return "ignore";

  if (held !== undefined && message.previous === held) {
    if (message.rows?.length) return "apply-rows";

    if (message.sessions?.length) return "apply-activity";
  }

  return "refresh";
}

/**
 * The sidebar's change feed: `onChange` runs when the session list changed on the server, and on
 * each reconnect, since changes made while disconnected were not announced. The first connection
 * needs no catch-up: the list's own startup fetch covers it. Contiguous `sessions` activity
 * changes and `rows` replacements preserve membership; a version alone invalidates the list.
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

      // A revoked feed says so before it closes (src/auth-contract.ts's AuthFeedFrame), so a page
      // that misses the close code still learns its sign-in is gone.
      if (revokedFrame(String(event.data))) {
        reportSignedOut();

        return;
      }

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
    socket.onclose = (event?: { code?: number }) => {
      if (stopped) return;

      if (event?.code === SOCKET_SIGNED_OUT) {
        stopped = true;
        reportSignedOut();

        return;
      }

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
