import { useEffect, useState, useSyncExternalStore } from "react";

export const summaryOpenKey = "dolly.summary.open.v1";

export const summaryRoomWidth = 960;

const listeners = new Set<() => void>();
let pinned: boolean | null = null;

function readPinned() {
  try {
    return localStorage.getItem(summaryOpenKey) !== "false";
  } catch {
                                                                           
    return true;
  }
}

function current() {
  pinned ??= readPinned();

  return pinned;
}

function publish(next: boolean) {
  pinned = next;

  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent) {
  if (event.key !== summaryOpenKey && event.key !== null) return;
  publish(readPinned());
}

function subscribe(listener: () => void) {
  if (!listeners.size) window.addEventListener("storage", onStorage);
  listeners.add(listener);

  return () => {
    listeners.delete(listener);

    if (!listeners.size) window.removeEventListener("storage", onStorage);
  };
}

function setPinned(open: boolean) {
  if (current() === open) return;

  try {
    localStorage.setItem(summaryOpenKey, String(open));
  } catch {
                                                                          
  }

  publish(open);
}

function useWideEnough(element: HTMLElement | null, width: number) {
  const [wide, setWide] = useState(false);

  useEffect(() => {
    if (!element) return;
    const measure = () => setWide(element.getBoundingClientRect().width >= width);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);

    return () => observer.disconnect();
  }, [element, width]);

  return wide;
}

export type SessionSummary = {
  open: boolean;
                                                                   
  standing: boolean;
  setOpen: (open: boolean) => void;
                                                           
  paneRef: (element: HTMLElement | null) => void;
};

export function useSessionSummary(): SessionSummary {
  const [pane, paneRef] = useState<HTMLElement | null>(null);

  const preference = useSyncExternalStore(subscribe, current, () => false);
  const room = useWideEnough(pane, summaryRoomWidth);

  const [transient, setTransient] = useState(false);

  useEffect(() => {
    if (room) setTransient(false);
  }, [room]);

  return {
    open: room ? preference : transient,
    standing: room,
    setOpen: (open) => (room ? setPinned(open) : setTransient(open)),
    paneRef,
  };
}
