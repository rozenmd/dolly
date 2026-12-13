import type { SessionObjectsSetting } from "../../../src/session-objects-contract";
import {
  matchesSessionObjectsTarget,
  readSessionObjects,
  sessionObjectsError,
  writeSessionObjects,
} from "./session-objects";

type Notice = { kind: "error" | "success"; message: string };

type ReadView =
  | { phase: "unavailable"; error: string; notice?: Notice }
  | { phase: "ready"; setting: SessionObjectsSetting; notice?: Notice };

type View = ReadView | { phase: "loading" } | { phase: "saving"; setting: SessionObjectsSetting };

const loading = { phase: "loading" } as const;
const listeners = new Set<() => void>();
let snapshot: View = loading;
let reading: AbortController | undefined;

function publish(next: View) {
  snapshot = next;

  for (const notify of listeners) notify();
}

async function read(signal?: AbortSignal): Promise<ReadView> {
  try {
    return { phase: "ready", setting: await readSessionObjects(signal) };
  } catch (cause) {
    return { phase: "unavailable", error: sessionObjectsError(cause) };
  }
}

async function refresh() {
  if (reading || snapshot.phase === "saving") return;

  const controller = new AbortController();
  reading = controller;
  publish(loading);

  const result = await read(controller.signal);

  if (controller.signal.aborted) return;
  reading = undefined;
  publish(result);

  return result;
}

function subscribe(notify: () => void) {
  listeners.add(notify);

  if (snapshot.phase === "loading") void refresh();

  return () => {
    listeners.delete(notify);

    if (listeners.size !== 0 || snapshot.phase === "saving") return;
    reading?.abort();
    reading = undefined;
    snapshot = loading;
  };
}

async function save(on: boolean) {
  if (snapshot.phase !== "ready") return;
  publish({ phase: "saving", setting: snapshot.setting });

  let notice: Notice | undefined;

  try {
    await writeSessionObjects(on);
  } catch (cause) {
    notice = {
      kind: "error",
      message: `Could not save session objects. ${sessionObjectsError(cause)}`,
    };
  }

  const next = await read();

  if (!notice && next.phase === "ready") {
    notice = matchesSessionObjectsTarget(next.setting, on)
      ? { kind: "success", message: `Saved and verified: ${on ? "all on" : "all off"}.` }
      : {
          kind: "error",
          message: "Saved value doesn't match the request. Showing the live settings below.",
        };
  }

  publish(listeners.size === 0 ? loading : { ...next, notice });
}

export const sessionObjectsStore = {
  subscribe,
  getSnapshot: () => snapshot,
  getServerSnapshot: () => loading,
  refresh,
  save,
};
