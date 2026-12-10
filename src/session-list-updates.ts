import type { SavedSession, SessionScope } from "./session-contracts";
import type { SessionListCounts } from "./session-list";
import type { ActivityChange } from "./sessions-feed";

type Baseline = {
  version: number;
  rows: readonly SavedSession[];
  counts: SessionListCounts;
  builtAt: number;
  expiresAt: number;
};

export type ListBaselines = Map<SessionScope, Baseline>;

export type RowProjection = {
  sourceId: string;
  row: SavedSession;
  counts: SessionListCounts;
  expiresAt: number;
};

export function sameCounts(a: SessionListCounts, b: SessionListCounts) {
  return (
    a.active === b.active &&
    a.archived === b.archived &&
    a.all === b.all &&
    a.reviews === b.reviews &&
    a.pinned === b.pinned
  );
}

function sameRow(left: SavedSession, right: SavedSession, differences?: Set<string>) {
  // A field removed or reset to undefined is absent on the wire in either case.
  // SAFETY: these keys were taken from the two SavedSession objects.
  const keys = new Set([...Object.keys(left), ...Object.keys(right)]) as Set<keyof SavedSession>;
  let same = true;

  for (const key of keys) {
    if (left[key] === right[key] || JSON.stringify(left[key]) === JSON.stringify(right[key]))
      continue;

    if (!differences) return false;
    same = false;
    differences.add(key);
  }

  return same;
}

/** Names of differing list fields, never their values. A different row order isn't a 304 either. */
export function listDrift(before: readonly SavedSession[], after: readonly SavedSession[]) {
  const fields = new Set<string>();
  const previous = new Map(before.map((row) => [row.id, row]));

  if (before.length !== after.length) fields.add("rows");

  for (const [index, row] of after.entries()) {
    const old = previous.get(row.id);

    if (!old) fields.add("rows");
    else {
      if (before[index]?.id !== row.id) fields.add("order");
      sameRow(old, row, fields);
    }
  }

  return [...fields].sort();
}

/** Advance proven scopes, not their trust clock. A row delta cannot insert or move rows. */
export function advanceScopes(
  baselines: ListBaselines,
  previous: number,
  version: number,
  activity: readonly ActivityChange[],
  projected: readonly RowProjection[],
) {
  const replacements = new Map(projected.map((item) => [item.row.id, item]));
  const lines = new Map(activity.map((item) => [item.id, item.activity]));
  const unseen = new Set(replacements.keys());
  let changed = false;
  const next = new Map<SessionScope, Baseline>();

  for (const [scope, cached] of baselines) {
    if (cached.version !== previous) continue;

    // A work-session pin is a row edit; pinning a review can change the counts.
    if (projected.some((item) => !sameCounts(item.counts, cached.counts))) return "invalidate";
    let rows: SavedSession[] | undefined;
    let reorder = false;
    let expiresAt = cached.expiresAt;

    for (const [index, before] of cached.rows.entries()) {
      const update = replacements.get(before.id);
      let after = before;

      if (update) {
        unseen.delete(before.id);
        const row = update.row;
        // A row pushed by a session object carries no workspace: which workspace a scope groups it
        // in, and which ancestor it nests under, are the serving path's to decide (session-facts.ts
        // remoteRow). Inheriting the cached row's keeps that grouping, so a running dot or an
        // activity line is an in-place update, not a reason to throw every scope away.
        const workspaceId = row.workspaceId ?? before.workspaceId;

        if (
          before.parentId !== row.parentId ||
          before.workspaceId !== workspaceId ||
          before.automation !== row.automation ||
          Boolean(before.archived) !== Boolean(row.archived)
        )
          return "invalidate";
        // Nearest included ancestor is scoped. Don't take it from a single-row build.
        after = { ...row, workspaceId, sidebarParentId: before.sidebarParentId };
        expiresAt = Math.min(expiresAt, update.expiresAt);
      }

      if (lines.has(before.id)) after = { ...after, activity: lines.get(before.id) };

      if (after === before || sameRow(before, after)) continue;
      (rows ??= [...cached.rows])[index] = after;
      reorder ||= before.updatedAt !== after.updatedAt;
    }

    if (reorder) rows?.sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    changed ||= !!rows;
    next.set(scope, {
      ...cached,
      version,
      expiresAt,
      rows: rows ?? cached.rows,
    });
  }

  // An unloaded row can still matter to another tab. Activity was compared at its source.
  if (!activity.length && !changed && !unseen.size) {
    for (const [scope, baseline] of next) baselines.set(scope, { ...baseline, version: previous });

    return "unchanged";
  }

  for (const [scope, baseline] of next) baselines.set(scope, baseline);

  return "advanced";
}

/** Each writer owns its projection. Nobody waits on another request's unsettled promise. */
export class PendingRowReads {
  private readonly pending = new Map<string, Map<string, string | undefined>>();
  get size() {
    return this.pending.size;
  }
  private start(id: string) {
    const lines = new Map<string, string | undefined>();
    this.pending.set(id, lines);

    return {
      finish: () => this.pending.get(id) === lines && this.pending.delete(id),
      latest: (row: SavedSession) =>
        lines.has(row.id) ? { ...row, activity: row.running ? lines.get(row.id) : undefined } : row,
    };
  }
  /** A second write to the same row wins. Other rows can finish independently. A migration
   * invalidates all scopes even when the originating read has since been superseded. */
  async project(
    ids: readonly string[],
    pinChanged: boolean,
    aliases: () => Promise<ReadonlyMap<string, string>>,
    build: (id: string) => Promise<{
      sessions: SavedSession[];
      review?: boolean;
      counts: SessionListCounts;
      mutated: boolean;
      expiresAt: number;
    }>,
    publish: (rows?: RowProjection[]) => void,
  ) {
    const reads = [...new Set(ids)].map((id) => ({ id, ...this.start(id) }));
    const finish = () => reads.map((read) => read.finish()).some(Boolean);

    try {
      const names = await aliases();
      const changes: RowProjection[] = [];

      for (const { id } of reads) {
        const { sessions, counts, mutated, expiresAt, review } = await build(names.get(id) ?? id);
        const row = sessions[0];

        const membership = pinChanged && (!row || (review && !row.archived));

        if (!row || mutated || membership) {
          // Even a superseded pin can change an unloaded scope. A later same-row edit did not
          // necessarily observe the old membership (especially after hibernation).
          if (finish() || mutated || membership) publish();

          return;
        }

        changes.push({ sourceId: id, row, counts, expiresAt });
      }

      const fresh = changes.flatMap((item, index) => {
        const read = reads[index]!;

        return read.finish() ? [{ ...item, row: read.latest(item.row) }] : [];
      });

      if (fresh.length) publish(fresh);
    } catch (cause) {
      if (finish() || pinChanged) publish();
      throw cause;
    }
  }
  activity(changes: readonly ActivityChange[]) {
    for (const lines of this.pending.values())
      for (const change of changes) lines.set(change.id, change.activity);
  }
  clear() {
    this.pending.clear();
  }
}
