import { describe, expect, it } from "vite-plus/test";
import { workspaceRows, workspaceTabs } from "./workspaces";

// SAFETY: Vite exposes optional VITE_ variables as strings on import.meta.env.
const enabled =
  (import.meta.env as { readonly VITE_DOLLY_BENCH?: string }).VITE_DOLLY_BENCH === "1";

const suite = enabled ? describe : describe.skip;

type Row = {
  id: string;
  title: string;
  repository: string;
  updatedAt: number;
  parentId?: string;
  workspaceId?: string;
  archived?: boolean;
  automation?: "review";
  running?: boolean;
  pinnedAt?: number;
};

function sessions(size: number): Row[] {
  const rows: Row[] = [];
  const workspaces = 40;

  for (let index = 0; index < size; index++) {
    const workspace = index % workspaces;
    const root = index < workspaces;
    const id = `session-${index}`;

    const row: Row = {
      id,
      title: `Session ${index}`,
      repository: `benchmark/work-${workspace}`,
      updatedAt: 10_000 - index,
      workspaceId: `workspace-${workspace}`,
      archived: index % 5 === 0,
    };

    if (!root) row.parentId = `session-${workspace}`;

    if (index % 11 === 0) row.automation = "review";

    if (index % 7 === 0) row.running = true;

    if (root && index % 9 === 0) row.pinnedAt = 10_000 - index;

    rows.push(row);
  }

  return rows;
}

function legacyRows(rows: readonly Row[]) {
  const ids = new Set(rows.flatMap((row) => (row.parentId ? [] : [row.workspaceId ?? row.id])));

  return [...ids].flatMap((id) => {
    const tabs = workspaceTabs(rows, id);
    const main = tabs[0];

    if (!main) return [];
    const members = rows.filter((row) => (row.workspaceId ?? row.id) === id || row.id === id);

    return [{ id, main: main.id, tabs, members }];
  });
}

function time<T>(run: () => T) {
  const started = performance.now();
  const value = run();

  return { ms: performance.now() - started, value };
}

suite("workspace row grouping benchmark", async () => {
  for (const size of [400, 2_400]) {
    it(`groups ${size} sessions`, () => {
      const rows = sessions(size);
      const old = time(() => legacyRows(rows));
      const next = time(() => workspaceRows(rows));
      const warm = time(() => workspaceRows(rows));

      expect(next.value).toHaveLength(old.value.length);
      expect(
        next.value.map((row) => ({
          id: row.id,
          main: row.main,
          tabs: row.sessions.map((tab) => tab.id),
          members: [...row.sessions, ...row.children, ...row.archivedChildren]
            .map((member) => member.id)
            .sort(),
          running: row.running,
        })),
      ).toEqual(
        old.value.map((row) => ({
          id: row.id,
          main: row.main,
          tabs: row.tabs.map((tab) => tab.id),
          members: row.members.map((member) => member.id).sort(),
          running: row.members.some((member) => member.running),
        })),
      );
      expect(warm.value).toEqual(next.value);
      console.log(
        JSON.stringify(
          {
            size,
            rows: next.value.length,
            legacyMs: old.ms,
            onePassMs: next.ms,
            warmMs: warm.ms,
            speedup: old.ms / next.ms,
          },
          null,
          2,
        ),
      );
    });
  }
});
