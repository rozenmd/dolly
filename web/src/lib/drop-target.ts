import { useEffect, useRef, type RefObject } from "react";

/**
 * The composer that receives files dropped anywhere in the window. Composers register while they
 * can take attachments; the most recently mounted one wins, so an open dialog takes the drop
 * instead of the session behind it.
 */
export type DropTarget = {
  /** Adds files exactly as the composer's attach button does. */
  add: (files: Iterable<File>) => void | Promise<void>;
  /** Puts the caret back in the composer after a drop. */
  focus: () => void;
};

type Registration = DropTarget & { field: () => HTMLElement | null };

let registrations: Registration[] = [];

/** Registers a composer; the returned function removes it again. */
export function registerDropTarget(target: Registration) {
  registrations = [...registrations, target];

  return () => {
    registrations = registrations.filter((candidate) => candidate !== target);
  };
}

/**
 * The target a drop goes to now: none on pages without a composer, or under a dialog that has no
 * composer of its own.
 */
export function activeDropTarget(): DropTarget | undefined {
  const target = registrations.at(-1);
  const field = target?.field();

  if (!target || !field?.isConnected) return;

  const dialogs = document.querySelectorAll("dialog[open]");
  const dialog = dialogs.item(dialogs.length - 1);

  if (dialog && !dialog.contains(field)) return;

  return target;
}

/**
 * Registers a composer's field while it can take attachments. The handlers stay current without
 * re-registering, so a re-render never moves one composer above another.
 */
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
