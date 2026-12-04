/**
 * Whether an orchestrator shows the spawned sessions under it in the sidebar.
 *
 * Collapsed by default: the owner does not need every worker in sight. Each orchestrator's
 * choice is remembered in this browser only (`localStorage`), not synced across devices.
 */

import * as Schema from "effect/Schema";

export const orchestratorWorkersKey = "dolly.orchestrators.expanded.v1";

/** Orchestrator id (the workspace's main session) to whether its workers are showing. */
export type ExpandedOrchestrators = Readonly<Record<string, boolean>>;

const Stored = Schema.Record(Schema.String, Schema.Boolean);

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function browserStorage(): StorageLike | undefined {
  try {
    return globalThis.localStorage;
  } catch {
    // No browser storage (server render, private mode denying access): defaults apply.
    return undefined;
  }
}

/**
 * The stored choices, or none. Bad JSON, a non-object, and non-boolean values are ignored, so
 * a corrupt or older value never stops the sidebar from painting.
 */
export function readExpandedOrchestrators(
  storage: StorageLike | undefined = browserStorage(),
): Record<string, boolean> {
  try {
    const raw = storage?.getItem(orchestratorWorkersKey);

    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);

    return Schema.decodeUnknownSync(Stored)(parsed);
  } catch {
    return {};
  }
}

/** Drop ids that are no longer in the session list, so the stored map doesn't grow forever. */
export function pruneExpandedOrchestrators(
  expanded: ExpandedOrchestrators,
  live: Iterable<string>,
): Record<string, boolean> {
  const ids = new Set(live);

  return Object.fromEntries(Object.entries(expanded).filter(([id]) => ids.has(id)));
}

/** Remember the choices, pruned to the sessions that still exist. */
export function writeExpandedOrchestrators(
  expanded: ExpandedOrchestrators,
  live: Iterable<string>,
  storage: StorageLike | undefined = browserStorage(),
): void {
  try {
    storage?.setItem(
      orchestratorWorkersKey,
      JSON.stringify(pruneExpandedOrchestrators(expanded, live)),
    );
  } catch {
    // Private mode or a full quota: the sidebar still remembers it for this page.
  }
}

/** The raw stored map, or null when nothing is saved or this browser's storage is unavailable. */
function savedChoices(storage: StorageLike | undefined): string | null {
  try {
    return storage?.getItem(orchestratorWorkersKey) ?? null;
  } catch {
    return null;
  }
}

/**
 * Flip the choice the owner saw in this tab, merged into the latest stored map so toggling in one
 * tab doesn't erase another tab's saved choices. The next value comes from `current` (what
 * rendered the button): a stale tab whose stored map already shows the row expanded still opens
 * its workers on the first "Show workers" click, rather than reading the newer value and hiding
 * them. When storage holds nothing (or can't be read), the whole base is this tab's map.
 */
export function toggleExpandedOrchestrator(
  id: string,
  current: ExpandedOrchestrators,
  live: Iterable<string>,
  storage: StorageLike | undefined = browserStorage(),
): Record<string, boolean> {
  const saved = savedChoices(storage);
  const base = saved === null ? current : readExpandedOrchestrators(storage);
  const merged = pruneExpandedOrchestrators({ ...base, [id]: !workersExpanded(current, id) }, live);

  writeExpandedOrchestrators(merged, live, storage);

  return merged;
}

/** Absent or false means collapsed. */
export const workersExpanded = (expanded: ExpandedOrchestrators, id: string) =>
  expanded[id] === true;

/** The element wrapping an orchestrator's worker rows (`aria-controls`). */
export const workersListId = (id: string) => `orchestrator-workers-${id}`;

/**
 * The spawned sessions to render under `children`: all when expanded, otherwise only the open
 * one, so a worker the owner is reading stays findable without expanding its orchestrator.
 */
export function visibleWorkers<T extends { id: string }>(
  children: readonly T[],
  { expanded, open }: { expanded: boolean; open: string },
): readonly T[] {
  return expanded ? children : children.filter((child) => child.id === open);
}
