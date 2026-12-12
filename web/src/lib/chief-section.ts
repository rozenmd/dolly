import { useEffect, useRef, useState } from "react";
import { preferences } from "./api";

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
                                                                           
  }
}

export function useChiefSectionOpen() {
  const [open, setOpen] = useState(readHint);
                                                               
  const toggled = useRef(false);
                                                                                             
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
                                                                                                 
    saving.current = saving.current.then(() =>
      preferences({ chiefWorkspacesOpen: next }).then(
        () => undefined,
        () => undefined,
      ),
    );
  };

  return [open, toggle] as const;
}
