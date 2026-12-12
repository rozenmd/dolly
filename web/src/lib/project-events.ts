import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SOCKET_SIGNED_OUT } from "../../../src/auth-contract";
import { reportSignedOut } from "./auth-state";

/** One change to the tracker, as `GET /api/projects/events` announces it. */
const ProjectsEventSchema = Schema.Struct({
  type: Schema.Literal("projects"),
  version: Schema.Number,
  /** The projects that changed; absent means every project may have. */
  codes: Schema.optional(Schema.Array(Schema.String)),
});

export type ProjectsEvent = typeof ProjectsEventSchema.Type;

/** One socket frame, or null when it is not a tracker event this client understands. */
export function projectEvent(text: string): ProjectsEvent | null {
  return Option.getOrNull(
    Schema.decodeUnknownOption(Schema.fromJsonString(ProjectsEventSchema))(text),
  );
}

/**
 * The tracker's change feed.
 *
 * `onOpen` runs on every successful open, including a reconnect: frames sent while the socket was
 * down are lost, so the page rereads what it shows. `onEvent` runs for each valid frame that is
 * newer than the last one on this connection. A refused or dropped handshake (404 when the tracker
 * is off, 429 past the socket limit, a network failure) retries with the same capped backoff as
 * the session feed, never in a tight loop.
 */
export function watchProjects(
  onOpen: () => void,
  onEvent: (event: ProjectsEvent) => void,
  onClose?: (code: number | undefined) => void,
) {
  let stopped = false;
  let socket: WebSocket;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempts = 0;
  let lastVersion: number | undefined;

  function connect() {
    const url = new URL("/api/projects/events", window.location.href);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    socket = new WebSocket(url);
    socket.onopen = () => {
      if (stopped) return;

      attempts = 0;
      lastVersion = undefined;
      onOpen();
    };

    socket.onmessage = (event) => {
      if (stopped) return;

      const message = projectEvent(String(event.data));

      if (!message) return;

      if (lastVersion !== undefined && message.version <= lastVersion) return;

      lastVersion = message.version;
      onEvent(message);
    };

    socket.onerror = () => socket.close();
    socket.onclose = (event?: { code: number }) => {
      if (stopped) return;

      onClose?.(event?.code);

      // The Worker closes 1000 when the tracker is switched off; the caller rereads the switch and
      // hides the feed. A revoked sign-in (4001) is not retried either: the page shows the gate, and
      // a new socket would only be refused. Any other close is a dropped connection and retries
      // with the capped backoff.
      if (event?.code === SOCKET_SIGNED_OUT) {
        stopped = true;
        reportSignedOut();

        return;
      }

      if (event?.code !== 1000)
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

/**
 * Collect a burst of tracker events into one trailing refresh.
 *
 * `add` takes a frame's codes (undefined means "everything"); `onFlush` runs once, 250 ms after the
 * first code that has no later flush, with the union — or after `maxWait` even if frames never
 * stop, so a sustained stream cannot postpone the refresh for ever. An "everything" in the burst
 * wins over named codes. `clear` drops a pending burst, for a reconnect whose open reread covers it.
 */
export function coalesceProjectEvents(
  onFlush: (codes?: readonly string[]) => void,
  delay = 250,
  maxWait = 1_000,
) {
  let pending: Set<string> | "all" | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let ceiling: ReturnType<typeof setTimeout> | undefined;

  const flush = () => {
    timer = undefined;
    clearTimeout(ceiling);
    ceiling = undefined;

    const codes = pending;

    pending = null;

    if (codes === "all") onFlush();
    else if (codes) onFlush([...codes]);
  };

  return {
    add(codes?: readonly string[]) {
      if (codes === undefined) pending = "all";
      else if (pending !== "all") {
        const held = pending ?? new Set<string>();

        for (const code of codes) held.add(code);
        pending = held;
      }

      clearTimeout(timer);
      timer = setTimeout(flush, delay);
      ceiling ??= setTimeout(flush, maxWait);
    },
    clear() {
      clearTimeout(timer);
      clearTimeout(ceiling);
      timer = undefined;
      ceiling = undefined;
      pending = null;
    },
  };
}
