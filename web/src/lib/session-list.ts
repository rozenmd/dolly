import { ownerPromptAt, SECTION_ORDER } from "./sidebar-order";

type SessionRow = {
  id: string;
  updatedAt: number;
  /** When the owner last prompted it; active rows are ordered by it (lib/sidebar-order). */
  promptedAt?: number;
  createdAt?: number;
  archived?: boolean;
  running?: boolean;
  /** When the row was pinned; pinned rows are listed apart, in the order they were pinned. */
  pinnedAt?: number;
};

// Keep a useful short list even when all sessions are old.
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
    /** Pinned rows stay visible however old they are; archived ones wait in Archived. */
    pinned: active.filter((row) => row.pinnedAt).sort(SECTION_ORDER.pinned),
    unpinned,
    recent,
    older: unpinned.length - recent.length,
    archived: rows.filter((row) => row.archived).sort(SECTION_ORDER.archived),
  };
}
