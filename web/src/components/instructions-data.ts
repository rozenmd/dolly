import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { InstructionStore } from "../lib/instructions-state";

type ReadResult<T> = { phase: "loading" } | { phase: "ready"; value: T } | { phase: "error" };

const loading = { phase: "loading" } as const;

export function useInstructionRead<T>(read: (signal: AbortSignal) => Promise<T>) {
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);

  const [entry, setEntry] = useState<{
    read: typeof read;
    attempt: number;
    result: ReadResult<T>;
  }>();

  useEffect(() => {
    const controller = new AbortController();
    void read(controller.signal).then(
      (value) => {
        if (!controller.signal.aborted)
          setEntry({ read, attempt, result: { phase: "ready", value } });
      },
      () => {
        if (!controller.signal.aborted) setEntry({ read, attempt, result: { phase: "error" } });
      },
    );

    return () => controller.abort();
  }, [read, attempt]);

  return {
    result: entry?.read === read && entry.attempt === attempt ? entry.result : loading,
    retry,
  };
}

export function useVisibleRefresh(refresh: () => void) {
  useEffect(() => {
    function update() {
      if (document.visibilityState === "visible") refresh();
    }

    window.addEventListener("focus", update);
    document.addEventListener("visibilitychange", update);

    return () => {
      window.removeEventListener("focus", update);
      document.removeEventListener("visibilitychange", update);
    };
  }, [refresh]);
}

export function useInstructionFile(store: InstructionStore) {
  const view = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getServerSnapshot);
  useVisibleRefresh(store.refresh);

  return view;
}
