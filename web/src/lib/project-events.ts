import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { SOCKET_SIGNED_OUT } from "../../../src/auth-contract";
import { reportSignedOut } from "./auth-state";

const ProjectsEventSchema = Schema.Struct({
  type: Schema.Literal("projects"),
  version: Schema.Number,

  codes: Schema.optional(Schema.Array(Schema.String)),
});

export type ProjectsEvent = typeof ProjectsEventSchema.Type;

export function projectEvent(text: string): ProjectsEvent | null {
  return Option.getOrNull(
    Schema.decodeUnknownOption(Schema.fromJsonString(ProjectsEventSchema))(text),
  );
}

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
