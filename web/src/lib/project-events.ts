import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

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
export function watchProjects(onOpen: () => void, onEvent: (event: ProjectsEvent) => void) {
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
