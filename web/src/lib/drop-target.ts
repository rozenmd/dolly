import { useEffect, useRef, type RefObject } from "react";

export type DropTarget = {
                                                                 
  add: (files: Iterable<File>) => void | Promise<void>;
                                                          
  focus: () => void;
};

type Registration = DropTarget & { field: () => HTMLElement | null };

let registrations: Registration[] = [];

export function registerDropTarget(target: Registration) {
  registrations = [...registrations, target];

  return () => {
    registrations = registrations.filter((candidate) => candidate !== target);
  };
}

export function activeDropTarget(): DropTarget | undefined {
  const target = registrations.at(-1);
  const field = target?.field();

  if (!target || !field?.isConnected) return;

  const dialogs = document.querySelectorAll("dialog[open]");
  const dialog = dialogs.item(dialogs.length - 1);

  if (dialog && !dialog.contains(field)) return;

  return target;
}

export function useDropTarget(
  enabled: boolean,
  field: RefObject<HTMLElement | null>,
  add: (files: Iterable<File>) => void,
  focus: () => void,
) {
  const latest = useRef({ add, focus });
  latest.current = { add, focus };

  useEffect(() => {
    if (!enabled) return;

    return registerDropTarget({
      add: (files) => latest.current.add(files),
      focus: () => latest.current.focus(),
      field: () => field.current,
    });
  }, [enabled, field]);
}
