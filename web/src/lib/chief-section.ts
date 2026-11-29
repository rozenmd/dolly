import { useEffect, useRef, useState } from "react";
import { preferences } from "./api";

/**
 * Whether the sidebar's section of workspaces the chief of staff started is open.
 *
 * The preference belongs to the owner, not to one browser: the server keeps it
 * (GET/PUT /api/settings/preferences) and it follows the owner everywhere. This
 * browser remembers the last value it saw only so the sidebar paints in the right
 * state before the server answers. Anyone who has never closed it sees it open.
 */
export const chiefSectionHintKey = "dolly.chief-workspaces.open.v1";

function readHint() {
  try {
    return localStorage.getItem(chiefSectionHintKey) !== "false";
  } catch {
    return true;
  }
}

function writeHint(open: boolean) {
  try {
    localStorage.setItem(chiefSectionHintKey, String(open));
  } catch {
    // Private mode or a full quota: the server still keeps the preference.
  }
}

export function useChiefSectionOpen() {
  const [open, setOpen] = useState(readHint);
  // A toggle before the saved preference arrives wins over it.
  const toggled = useRef(false);
  // Saves go out one at a time, so the server keeps the last click, not the slowest request.
  const saving = useRef(Promise.resolve());

  useEffect(() => {
    let live = true;

    preferences().then(
      (saved) => {
        if (!live || toggled.current) return;
        setOpen(saved.chiefWorkspacesOpen);
        writeHint(saved.chiefWorkspacesOpen);
      },
      () => {
        // Offline or signed out: keep the remembered value.
      },
    );

    return () => {
      live = false;
    };
  }, []);

  const toggle = () => {
    const next = !open;
    toggled.current = true;
    setOpen(next);
    writeHint(next);
    // A failed save leaves this browser's choice in place; the next load reads the server again.
    saving.current = saving.current.then(() =>
      preferences({ chiefWorkspacesOpen: next }).then(
        () => undefined,
        () => undefined,
      ),
    );
  };

  return [open, toggle] as const;
}
