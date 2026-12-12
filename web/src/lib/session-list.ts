import { ownerPromptAt, SECTION_ORDER } from "./sidebar-order";

type SessionRow = {
  id: string;
  updatedAt: number;
                                                                                            
  promptedAt?: number;
  createdAt?: number;
  archived?: boolean;
  running?: boolean;
                                                                                              
  pinnedAt?: number;
};

export function sessionList<T extends SessionRow>(
  rows: readonly T[],
  selected: string,
  now: number,
) {
  const active = rows.filter((row) => !row.archived).sort(SECTION_ORDER.workspaces);
  const unpinned = active.filter((row) => !row.pinnedAt);

  const recent = unpinned.filter(
    (row, index) =>
      index < 5 ||
      now - ownerPromptAt(row) <= 7 * 24 * 60 * 60 * 1000 ||
      row.id === selected ||
      row.running,
  );

  return {
    active,
                                                                                         
    pinned: active.filter((row) => row.pinnedAt).sort(SECTION_ORDER.pinned),
    unpinned,
    recent,
    older: unpinned.length - recent.length,
    archived: rows.filter((row) => row.archived).sort(SECTION_ORDER.archived),
  };
}
