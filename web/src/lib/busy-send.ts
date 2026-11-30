import { preferences, type Preferences } from "./api";

/**
 * What sending does while a run is working. Enter (and the send button) does the chosen action;
 * ⌘/Ctrl+Enter does the other one, so both always have a key. "queue" holds the message until the
 * run finishes and delivers it as the next turn; "steer" folds it into the running turn at its
 * next step boundary (at once while the model is only thinking).
 *
 * The choice belongs to the owner, not to a browser: the server keeps it in the owner Durable
 * Object (GET/PUT /api/settings/preferences), and nothing is stored in the browser. It is set from
 * the send button's menu or Settings > Account; both share the one value held here.
 */
export type BusySend = Preferences["busySend"];

export const DEFAULT_BUSY_SEND: BusySend = "steer";

// Unknown (null) until the saved choice arrives or the owner picks one, so a send made before
// then never guesses: the composer holds sends to a running turn until it is known.
let current: BusySend | null = null;

// Every load and save takes the next generation; only the latest may publish what it learned,
// so a slow read never overwrites a newer read or a choice made since.
let generation = 0;

// Saves go out one at a time, so the server keeps the last choice, not the slowest request.
let saving: Promise<unknown> = Promise.resolve();

const listeners = new Set<(value: BusySend) => void>();

function set(value: BusySend) {
  current = value;

  for (const listener of listeners) listener(value);
}

/** Read the saved choice from the server, after any save in flight. */
function load() {
  const id = ++generation;

  saving
    .then(() => preferences())
    .then(
      (saved) => {
        if (id === generation) set(saved.busySend);
      },
      () => {
        // Offline or signed out: fall back to the default rather than block sending for good.
        if (id === generation && current === null) set(DEFAULT_BUSY_SEND);
      },
    );
}

/** The current choice, or null while it is still loading. */
export const readBusySend = () => current;

/**
 * Choose what Enter does while a run works. It applies at once; the returned promise settles
 * with this save, and on failure the saved choice is read back from the server.
 */
export function saveBusySend(value: BusySend): Promise<void> {
  const id = ++generation;
  set(value);

  const write = saving.then(() => preferences({ busySend: value }));
  saving = write.catch(() => undefined);

  return write.then(
    () => undefined,
    (cause: unknown) => {
      if (id === generation) load();

      throw cause;
    },
  );
}

/**
 * Follow the choice, loading it from the server on first use. Returning to the tab reads it
 * again, so a change made in another browser or tab shows up here.
 */
export function onBusySendChanged(listener: (value: BusySend) => void) {
  listeners.add(listener);

  if (listeners.size === 1) {
    load();
    document.addEventListener("visibilitychange", refresh);
  }

  return () => {
    listeners.delete(listener);

    if (listeners.size === 0) document.removeEventListener("visibilitychange", refresh);
  };
}

function refresh() {
  if (document.visibilityState === "visible") load();
}

export const otherBusySend = (value: BusySend): BusySend => (value === "queue" ? "steer" : "queue");

/** The modifier glyph for ⌘/Ctrl+Enter on this platform. */
export function modEnterGlyph() {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform)
    ? "⌘↵"
    : "Ctrl+↵";
}
