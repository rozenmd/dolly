
import * as Schema from "effect/Schema";

export const orchestratorWorkersKey = "dolly.orchestrators.expanded.v1";

export type ExpandedOrchestrators = Readonly<Record<string, boolean>>;

const Stored = Schema.Record(Schema.String, Schema.Boolean);

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function browserStorage(): StorageLike | undefined {
  try {
    return globalThis.localStorage;
  } catch {
                                                                                       
    return undefined;
  }
}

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

export function pruneExpandedOrchestrators(
  expanded: ExpandedOrchestrators,
  live: Iterable<string>,
): Record<string, boolean> {
  const ids = new Set(live);

  return Object.fromEntries(Object.entries(expanded).filter(([id]) => ids.has(id)));
}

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
                                                                                  
  }
}

function savedChoices(storage: StorageLike | undefined): string | null {
  try {
    return storage?.getItem(orchestratorWorkersKey) ?? null;
  } catch {
    return null;
  }
}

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

export const workersExpanded = (expanded: ExpandedOrchestrators, id: string) =>
  expanded[id] === true;

export const workersListId = (id: string) => `orchestrator-workers-${id}`;

export function visibleWorkers<T extends { id: string }>(
  children: readonly T[],
  { expanded, open }: { expanded: boolean; open: string },
): readonly T[] {
  return expanded ? children : children.filter((child) => child.id === open);
}
