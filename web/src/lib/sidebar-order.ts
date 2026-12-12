
type Ordered = {
  id: string;
  updatedAt: number;
                                                                         
  promptedAt?: number;
  createdAt?: number;
  pinnedAt?: number;
};

export const ownerPromptAt = (row: Ordered) => row.promptedAt ?? row.createdAt ?? row.updatedAt;

export const byOwnerPrompt = (a: Ordered, b: Ordered) =>
  ownerPromptAt(b) - ownerPromptAt(a) || a.id.localeCompare(b.id);

export const lastPrompted = <T extends Ordered>(rows: readonly T[]) =>
  rows.filter((row) => row.promptedAt !== undefined).sort(byOwnerPrompt)[0] ??
  [...rows].sort(byOwnerPrompt)[0];

export const byPinTime = (a: Ordered, b: Ordered) =>
  (a.pinnedAt ?? 0) - (b.pinnedAt ?? 0) || a.id.localeCompare(b.id);

export const byCreation = (a: Ordered, b: Ordered) =>
  (a.createdAt ?? a.updatedAt) - (b.createdAt ?? b.updatedAt) || a.id.localeCompare(b.id);

export const byActivity = (a: Ordered, b: Ordered) =>
  b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);

export const SECTION_ORDER = {
  workspaces: byOwnerPrompt,
  workers: byOwnerPrompt,
  pinned: byPinTime,
  orchestrators: byCreation,
  archived: byActivity,
};
