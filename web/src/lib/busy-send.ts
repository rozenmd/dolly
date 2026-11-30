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

let current: BusySend = DEFAULT_BUSY_SEND;

let loaded = false;

// A choice made before the saved one arrives wins over it.
let chosen = false;

// Saves go out one at a time, so the server keeps the last choice, not the slowest request.
let saving = Promise.resolve();

const listeners = new Set<(value: BusySend) => void>();

function set(value: BusySend) {
  current = value;

  for (const listener of listeners) listener(value);
}

/** Read the saved choice from the server; on failure the current value stays. */
function load() {
  // After any save in flight, so it reads back what this page last chose.
  saving
    .then(() => preferences())
    .then(
      (saved) => {
        loaded = true;
        set(chosen ? current : saved.busySend);
      },
      () => {
        // Offline or signed out: keep the default until the next load.
      },
    );
}

export const readBusySend = () => current;

/** Whether the saved choice has arrived from the server. */
export const busySendLoaded = () => loaded;

export function saveBusySend(value: BusySend) {
  chosen = true;
  set(value);
  // A failed save leaves this page's choice in place; the next load reads the server again.
  saving = saving.then(() =>
    preferences({ busySend: value }).then(
      () => undefined,
      () => undefined,
    ),
  );
}

/**
 * Follow the choice, loading it from the server on first use. Returning to the tab reads it
 * again, so a change made in another browser or tab shows up here.
 */
export function onBusySendChanged(listener: (value: BusySend) => void) {
  listeners.add(listener);

  if (listeners.size === 1) {
    chosen = false;
    load();
    document.addEventListener("visibilitychange", refresh);
  }

  return () => {
    listeners.delete(listener);

    if (listeners.size === 0) document.removeEventListener("visibilitychange", refresh);
  };
}

function refresh() {
  if (document.visibilityState === "visible") {
    chosen = false;
    load();
  }
}

export const otherBusySend = (value: BusySend): BusySend => (value === "queue" ? "steer" : "queue");

/** The modifier glyph for ⌘/Ctrl+Enter on this platform. */
export function modEnterGlyph() {
  return typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform)
    ? "⌘↵"
    : "Ctrl+↵";
}
