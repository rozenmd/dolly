import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vite-plus/test";
import type { SavedSession } from "../src/session-contracts";
import {
  RemoteFacts,
  mergeRemoteRows,
  newer,
  remoteActivity,
  remoteFactsKey,
  remoteParentKey,
  remoteProjection,
  remoteRow,
  remoteRows,
  type RemoteSessionsView,
  type SessionFacts,
} from "../src/session-facts";
import { withWorkspaces } from "../src/session-list";
import { assembleServed } from "../src/session-list-store";
import { advanceScopes, type ListBaselines } from "../src/session-list-updates";
import type { SessionListCounts } from "../src/session-list";

const row = (id: string, updatedAt: number, extra: Partial<SavedSession> = {}): SavedSession => ({
  id,
  model: "example",
  title: id,
  repository: "",
  updatedAt,
  ...extra,
});

function facts(
  publicId: string,
  seq: number,
  state: {
    running?: boolean;
    activity?: string;
    updatedAt?: number;
    row?: Partial<SavedSession>;
  } = {},
): SessionFacts {
  const updatedAt = state.updatedAt ?? 1;

  return {
    publicId,
    seq,
    row: { ...row(`pushed-${publicId}`, updatedAt), ...state.row },
    running: state.running ?? false,
    ...(state.activity !== undefined && { activity: state.activity }),
    at: 1,
  };
}

const view = (
  list: readonly SessionFacts[],
  parents: readonly (readonly [string, string])[] = [],
): RemoteSessionsView => ({ facts: list, parents: new Map(parents) });

describe("mergeRemoteRows", () => {
  it("orders local and remote rows together, newest first, and pages the merged list", () => {
    const local = [row("local-new", 100), row("local-old", 50)];

    const remote = view([
      facts("remote-new", 1, { updatedAt: 200 }),
      facts("remote-mid", 1, { updatedAt: 75 }),
    ]);

    expect(mergeRemoteRows(local, remote).rows.map(({ id }) => id)).toEqual([
      "remote-new",
      "local-new",
      "remote-mid",
      "local-old",
    ]);

    expect(mergeRemoteRows(local, remote, { limit: 2 }).rows.map(({ id }) => id)).toEqual([
      "remote-new",
      "local-new",
    ]);
  });

  it("keeps a local row for an id both sides hold, and filters remote rows by scope", () => {
    const local = [row("shared", 10)];

    const remote = view([
      facts("shared", 1, { updatedAt: 20 }),
      facts("active", 1, { updatedAt: 30 }),
      facts("archived", 1, { updatedAt: 40, row: { archived: true } }),
    ]);

    const active = mergeRemoteRows(local, remote, { scope: "active" });

    expect(active.rows.map(({ id }) => id)).toEqual(["active", "shared"]);
                                                                                           
    expect(active.rows.find(({ id }) => id === "shared")?.updatedAt).toBe(10);
                                                                                                
    expect(mergeRemoteRows([], remote, { scope: "archived" }).rows.map(({ id }) => id)).toEqual([
      "archived",
    ]);
  });

  it("takes the one remote row a deep link asked for", () => {
    const remote = view([
      facts("wanted", 1, { updatedAt: 5 }),
      facts("other", 1, { updatedAt: 9 }),
    ]);

    expect(mergeRemoteRows([], remote, { only: "wanted" }).rows.map(({ id }) => id)).toEqual([
      "wanted",
    ]);
  });

  it("nests a remote row under the parent owner recorded, in that parent's workspace", () => {
    const parent = row("parent", 100, { workspaceId: "parent-workspace" });

    const remote = view(
      [facts("child", 1, { updatedAt: 10, running: true, activity: "Running tests" })],
      [["child", "parent"]],
    );

    const merged = mergeRemoteRows([parent], remote);
    const lineage = new Map(merged.lineage);
    const nested = withWorkspaces(merged.rows, undefined, lineage);

    const child = nested.find(({ id }) => id === "child");

    expect(child?.parentId).toBe("parent");
    expect(child?.workspaceId).toBe("parent-workspace");
                                                                          
    expect(child?.sidebarParentId).toBeUndefined();
    expect(child?.running).toBe(true);
    expect(child?.activity).toBe("Running tests");
  });

  it("nests under the nearest served ancestor when the parent is not in the scope", () => {
    const grandparent = row("grandparent", 100);

    const lineage = new Map<string, { parentId?: string; workspaceId?: string }>([
      ["parent", { parentId: "grandparent" }],
    ]);

    const remote = view([facts("child", 1)], [["child", "parent"]]);

    const merged = mergeRemoteRows([grandparent], remote);

    for (const [id, edge] of merged.lineage) lineage.set(id, edge);

    const child = withWorkspaces(merged.rows, undefined, lineage).find(({ id }) => id === "child");

    expect(child?.parentId).toBe("parent");
    expect(child?.sidebarParentId).toBe("grandparent");
  });

  it("nests under the parent's row id, not the name owner recorded for it", () => {

    const parent = row("uuid-parent", 100, { workspaceId: "parent-workspace" });
    const child = [facts("child", 1)];

    const resolved = mergeRemoteRows([parent], view(child, [["child", "uuid-parent"]]));

    const nested = withWorkspaces(resolved.rows, undefined, resolved.lineage).find(
      ({ id }) => id === "child",
    );

    expect(nested?.parentId).toBe("uuid-parent");
    expect(nested?.workspaceId).toBe("parent-workspace");

    const raw = mergeRemoteRows([parent], view(child, [["child", "42"]]));

    const flat = withWorkspaces(raw.rows, undefined, raw.lineage).find(({ id }) => id === "child");

    expect(flat?.parentId).toBe("42");
    expect(flat?.sidebarParentId).toBeUndefined();
    expect(flat?.workspaceId).toBe("child");
  });

  it("lists a remote row whose parent is unknown at the top level", () => {
    const known = mergeRemoteRows([], view([facts("orphan", 1)], [["orphan", "ghost"]]));
    const listed = withWorkspaces(known.rows, undefined, known.lineage)[0];

    expect(listed?.parentId).toBe("ghost");
                                                                                                 
    expect(listed?.workspaceId).toBe("orphan");
    expect(listed?.sidebarParentId).toBeUndefined();

    const parentless = mergeRemoteRows([], view([facts("orphan", 1)]));

    expect(parentless.rows[0]?.parentId).toBeUndefined();
  });

  it("costs nothing while nothing is homed", () => {
    const local = [row("only", 1)];
    const merged = mergeRemoteRows(local, undefined);

    expect(merged.rows).toBe(local);
    expect(merged.lineage.size).toBe(0);
    expect(remoteRows(undefined).rows).toEqual([]);
  });
});

describe("session facts", () => {
  it("keeps the pushed row's content but owner's id, running state, activity and parent", () => {
    const pushed: SessionFacts = {
      ...facts("remote", 3, { running: true, activity: "Editing checkout.tsx" }),
      row: row("pushed-id", 20, {
        workspaceId: "child-workspace",
        sidebarParentId: "child-sidebar",
        parentId: "child-parent",
        activity: "Stale line",
        title: "Wire the sidebar",
      }),
    };

    const merged = remoteRow(pushed, "parent");

    expect(merged.id).toBe("remote");
    expect(merged.title).toBe("Wire the sidebar");
    expect(merged.running).toBe(true);
    expect(merged.activity).toBe("Editing checkout.tsx");
    expect(merged.parentId).toBe("parent");
    expect(merged.workspaceId).toBeUndefined();
    expect(merged.sidebarParentId).toBeUndefined();

    const settled = remoteRow({ ...pushed, running: false }, undefined);

    expect(settled.activity).toBeUndefined();
    expect(settled.running).toBe(false);
    expect(settled.parentId).toBeUndefined();
  });

  it("publishes the line by public id and the projection owner bumps the list with", () => {
    const running = facts("remote", 4, { running: true, activity: "Running pnpm test" });
    const counts = { active: 1, archived: 0, reviews: 0, all: 1, pinned: 0 };

    expect(remoteActivity(running)).toEqual({ id: "remote", activity: "Running pnpm test" });
    expect(remoteActivity({ ...running, running: false })).toEqual({
      id: "remote",
      activity: undefined,
    });

    const projection = remoteProjection(running, "parent", counts);

    expect(projection.sourceId).toBe("remote");
    expect(projection.row.id).toBe("remote");
    expect(projection.row.activity).toBe("Running pnpm test");
    expect(projection.counts).toBe(counts);
    expect(projection.expiresAt).toBe(Infinity);
  });

  it("drops a stale or duplicate seq", () => {
    expect(newer(facts("a", 2), undefined)).toBe(true);
    expect(newer(facts("a", 3), facts("a", 2))).toBe(true);
    expect(newer(facts("a", 2), facts("a", 2))).toBe(false);
    expect(newer(facts("a", 1), facts("a", 2))).toBe(false);
  });
});

describe("the stored path", () => {
  it("serves a remote row from the table's own scope read", async () => {
    await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
      await agent.sessionsPage("all");

      const remote = view(
        [facts("remote", 1, { updatedAt: 5, running: true, activity: "Reading" })],
        [["remote", "parent"]],
      );

      const served = agent["sessionList"].serve("all", remote);
      const sessions = assembleServed(served);

      expect(sessions.map(({ id }) => id)).toEqual(["remote"]);
      expect(sessions[0]?.running).toBe(true);
      expect(sessions[0]?.activity).toBe("Reading");

      const plain = agent["sessionList"].serve("all");

      expect(plain.remote).toBeUndefined();
      expect(assembleServed(plain)).toEqual([]);
    });
  });
});

describe("the feed's cached scopes", () => {
  it("updates a remote row in place instead of throwing the scopes away", () => {
    const counts: SessionListCounts = { active: 1, archived: 0, reviews: 0, all: 1, pinned: 0 };
    const nested = { ...remoteRow(facts("remote", 1), "parent"), workspaceId: "parent-workspace" };

    const baselines: ListBaselines = new Map([
      ["active", { version: 1, rows: [nested], counts, builtAt: 1, expiresAt: Infinity }],
    ]);

    const moved = advanceScopes(
      baselines,
      1,
      2,
      [],
      [
        remoteProjection(
          facts("remote", 2, { running: true, activity: "Running tests" }),
          "parent",
          counts,
        ),
      ],
    );

    expect(moved).toBe("advanced");

    const cached = baselines.get("active")?.rows[0];

    expect(cached?.running).toBe(true);
    expect(cached?.activity).toBe("Running tests");
                                                                                                  
    expect(cached?.workspaceId).toBe("parent-workspace");
    expect(cached?.parentId).toBe("parent");
  });
});

describe("RemoteFacts", () => {
  it("reads nothing while nothing is homed, whatever the cache holds", async () => {
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      const remote = new RemoteFacts(state.storage);

      remote.remember(facts("a", 1));

      expect(await remote.view(false)).toBeUndefined();
      expect(await remote.one("a", false)).toBeUndefined();
    });
  });

  it("lists every page of the prefix, fills parents once and keeps a newer push", async () => {
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      const first = facts("a", 1, { updatedAt: 10 });
      const second = facts("b", 2, { updatedAt: 20 });
      const third = facts("c", 3, { updatedAt: 30 });

      await state.storage.put({
        [remoteFactsKey("a")]: first,
        [remoteFactsKey("b")]: second,
        [remoteFactsKey("c")]: third,
                                                                                                    
        [remoteParentKey("a")]: "42",
      });

      const remote = new RemoteFacts(state.storage, 2);
      const listed = await remote.view(true);

      expect(listed?.facts.map(({ publicId }) => publicId).sort()).toEqual(["a", "b", "c"]);
                                                                                                       
      expect(listed?.parents.get("a")).toBe("42");
      expect(listed?.parents.get("b")).toBeUndefined();

      expect(await remote.one("c", true)).toEqual(third);
      expect(await remote.one("c", false)).toBeUndefined();

      expect(await remote.save({ ...second, seq: 5, running: true })).toEqual({
        stored: true,
        counted: false,
      });
      expect(await remote.save({ ...second, seq: 4 })).toEqual({ stored: false, counted: false });

      const after = await remote.view(true);

      expect(after?.facts.find(({ publicId }) => publicId === "b")?.seq).toBe(5);
      expect(after?.facts.find(({ publicId }) => publicId === "b")?.running).toBe(true);
    });
  });

  it("counts the remote rows each scope holds, and moves a count with the push that moves a row", async () => {
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      await state.storage.put({

        [remoteFactsKey("active")]: facts("active", 1, { updatedAt: 10 }),
        [remoteFactsKey("archived")]: facts("archived", 1, {
          updatedAt: 20,
          row: { archived: true },
        }),
        [remoteFactsKey("read-only")]: facts("read-only", 1, {
          updatedAt: 30,
          row: { automation: "review", pinnedAt: 5 },
        }),
      });

      const remote = new RemoteFacts(state.storage);
      const listed = await remote.view(true);

      expect(listed?.counts).toEqual({
        active: 2,
        archived: 1,
        reviews: 0,
        all: 3,
        pinned: 0,
      });
                                                                                    
      expect(remote.counts()).toEqual(listed?.counts);

      const moved = await remote.save(
        facts("active", 2, { updatedAt: 40, row: { archived: true } }),
      );

      expect(moved).toEqual({ stored: true, counted: true });
      expect(remote.counts()).toEqual({ active: 1, archived: 2, reviews: 0, all: 3, pinned: 0 });
      expect((await remote.view(true))?.counts).toEqual(remote.counts());

      const working = await remote.save(
        facts("read-only", 2, { running: true, activity: "Reading" }),
      );

      expect(working).toEqual({ stored: true, counted: false });
      expect(remote.counts()).toEqual({ active: 1, archived: 2, reviews: 0, all: 3, pinned: 0 });
    });
  });

  it("moves a badge on a session's first push, before its row joins the next generation", async () => {
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      await state.storage.put(remoteFactsKey("held"), facts("held", 1, { updatedAt: 10 }));

      const remote = new RemoteFacts(state.storage);
      const held = await remote.view(true);

      expect(remoteRows(held, { scope: "active" }).rows.map(({ id }) => id)).toEqual(["held"]);
      expect(held?.counts).toEqual({ active: 1, archived: 0, reviews: 0, all: 1, pinned: 0 });

      const saved = await remote.save(facts("new", 1, { updatedAt: 20 }));

      expect(saved).toEqual({ stored: true, counted: true });
      expect(remote.counts()).toEqual({ active: 2, archived: 0, reviews: 0, all: 2, pinned: 0 });

      expect(remoteRows(held, { scope: "active" }).rows.map(({ id }) => id)).toEqual(["held"]);

      const next = await remote.view(true);

      expect(remoteRows(next, { scope: "active" }).rows.map(({ id }) => id)).toEqual([
        "new",
        "held",
      ]);
      expect(next?.counts).toEqual(remote.counts());
    });
  });

  it("counts nothing while nothing is homed", async () => {
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      await state.storage.put(remoteFactsKey("a"), facts("a", 1));

      const remote = new RemoteFacts(state.storage);

      expect(await remote.view(false)).toBeUndefined();
      expect(remote.counts()).toBeUndefined();
    });
  });

  it("reads a spawned worker's facts as work, never as an automatic review", async () => {
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {

      await state.storage.put(
        remoteFactsKey("ask"),
        facts("ask", 1, { updatedAt: 10, row: { automation: "review" } }),
      );

      const remote = new RemoteFacts(state.storage);
      const listed = await remote.view(true);

      expect(listed?.facts[0]?.row.automation).toBe("review");
      expect(remoteRows(listed, { scope: "active" }).rows.map(({ id }) => id)).toEqual(["ask"]);
      expect(remoteRows(listed, { scope: "reviews" }).rows).toEqual([]);
      expect(listed?.counts).toEqual({ active: 1, archived: 0, reviews: 0, all: 1, pinned: 0 });

      const archived = await remote.save(
        facts("ask", 2, { updatedAt: 20, row: { automation: "review", archived: true } }),
      );

      expect(archived).toEqual({ stored: true, counted: true });
      expect(remote.counts()).toEqual({ active: 0, archived: 1, reviews: 0, all: 1, pinned: 0 });
    });
  });
});
