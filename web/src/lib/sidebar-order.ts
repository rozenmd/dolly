/**
 * How the sidebar orders its sections. Each comparator ends on the id, so equal times keep one
 * order however the session list arrives.
 */

type Ordered = {
  id: string;
  updatedAt: number;
  /** When the owner last sent it a message (SavedSession.promptedAt). */
  promptedAt?: number;
  createdAt?: number;
  pinnedAt?: number;
};

/**
 * When the owner last prompted it, or else when it was created: schedules, CI wakes, workers'
 * reports and replies never move it. `updatedAt` is only the last resort, for sessions old
 * enough to have neither.
 */
export const ownerPromptAt = (row: Ordered) => row.promptedAt ?? row.createdAt ?? row.updatedAt;

/** The owner's most recent prompt first. */
export const byOwnerPrompt = (a: Ordered, b: Ordered) =>
  ownerPromptAt(b) - ownerPromptAt(a) || a.id.localeCompare(b.id);

/**
 * The session to open when none is chosen: the one the owner prompted last. Ones never prompted
 * (an automation run, say) are only a fallback, however recently they were created.
 */
export const lastPrompted = <T extends Ordered>(rows: readonly T[]) =>
  rows.filter((row) => row.promptedAt !== undefined).sort(byOwnerPrompt)[0] ??
  [...rows].sort(byOwnerPrompt)[0];

/** In the order they were pinned, so a pinned workspace holds its place. */
export const byPinTime = (a: Ordered, b: Ordered) =>
  (a.pinnedAt ?? 0) - (b.pinnedAt ?? 0) || a.id.localeCompare(b.id);

/** Oldest first, so a roster stays put. */
export const byCreation = (a: Ordered, b: Ordered) =>
  (a.createdAt ?? a.updatedAt) - (b.createdAt ?? b.updatedAt) || a.id.localeCompare(b.id);

/** Newest activity first. */
export const byActivity = (a: Ordered, b: Ordered) =>
  b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);

/**
 * Each section's order. Workspaces and the workers under them follow the owner's prompts; Pinned
 * and Orchestrators keep an order of their own, which `byOwnerPrompt` would replace here.
 */
export const SECTION_ORDER = {
  workspaces: byOwnerPrompt,
  workers: byOwnerPrompt,
  pinned: byPinTime,
  orchestrators: byCreation,
  archived: byActivity,
};
