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

/**
 * The sidebar merge for sessions that run in their own Durable Object: the pure ordering, scope,
 * paging and nesting rules, then the cache that reads their pushed facts. The list and feed call
 * these helpers only behind a true `hasHomes()`, so the "nothing homed" cases here are the ones
 * that must cost nothing at all.
 */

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

    // The page is cut after ordering, so its first two rows are the same on every path.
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
    // The local row, not the newer remote one for the same id: one session is listed once.
    expect(active.rows.find(({ id }) => id === "shared")?.updatedAt).toBe(10);
    // The local list a caller passes is already scoped; only the remote rows are filtered here.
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
    // The parent is in the scope, so the sidebar nests under it directly.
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
    // owner stores `child-parent:` as `publicIdFor` names the parent (its conversation id, "42"),
    // while the sidebar lists that parent by its `session:` alias. Merging must be given the row id
    // the caller resolved, and must never treat the raw value as one.
    const parent = row("uuid-parent", 100, { workspaceId: "parent-workspace" });
    const child = [facts("child", 1)];

    const resolved = mergeRemoteRows([parent], view(child, [["child", "uuid-parent"]]));

    const nested = withWorkspaces(resolved.rows, undefined, resolved.lineage).find(
      ({ id }) => id === "child",
    );

    expect(nested?.parentId).toBe("uuid-parent");
    expect(nested?.workspaceId).toBe("parent-workspace");

    // Unresolved, "42" names no row here: the child is listed at the top level, never under a
    // different session that happens to have that id.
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
    // Its own workspace root, and no ancestor to nest under: the row is listed at the top level.
    expect(listed?.workspaceId).toBe("orphan");
    expect(listed?.sidebarParentId).toBeUndefined();

    // A facts push with no parent record at all: no edge, still a row of its own.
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

    // Settled: no dot and no line, even though the pushed row carried one.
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

      // The same scope read with nothing homed is the same single SELECT it always was.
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
    // The scope keeps deciding the grouping, so the row does not move workspaces on a dot change.
    expect(cached?.workspaceId).toBe("parent-workspace");
    expect(cached?.parentId).toBe("parent");
  });
});

describe("RemoteFacts", () => {
  it("reads nothing while nothing is homed, whatever the cache holds", async () => {
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      const remote = new RemoteFacts(state.storage);

      remote.remember(facts("a", 1));

      // The short-circuit precedes the cache and the prefix list: a populated cache is not a view.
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
        // The recorded value is `publicIdFor`'s name for the parent, not the id its row is listed by.
        [remoteParentKey("a")]: "42",
      });

      // Two keys a page: the third session is on the second page, not left out.
      const remote = new RemoteFacts(state.storage, 2);
      const listed = await remote.view(true);

      expect(listed?.facts.map(({ publicId }) => publicId).sort()).toEqual(["a", "b", "c"]);
      // Raw: resolving "42" to the parent's sidebar alias is the caller's job (Agent.sidebarParentOf).
      expect(listed?.parents.get("a")).toBe("42");
      expect(listed?.parents.get("b")).toBeUndefined();

      expect(await remote.one("c", true)).toEqual(third);
      expect(await remote.one("c", false)).toBeUndefined();

      // A kept push answers what moved: the running dot is not a count, so the badges stand.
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
        // Two active workers and one archived one, plus the `all` total the badges also show. A
        // third row carries `automation: "review"` and a pin, which classification never takes as
        // a review for a remote row (`inScope`): Reviews and Pinned stay at zero and it counts as
        // the work session it is, while the row keeps the marker the web reads.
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
      // The roll-up is the cache's own: nothing is scanned again for a second read.
      expect(remote.counts()).toEqual(listed?.counts);

      // Archiving the active worker moves a badge: the push says so, which is what makes `owner`
      // publish it as a membership change rather than patch rows under a stale count.
      const moved = await remote.save(
        facts("active", 2, { updatedAt: 40, row: { archived: true } }),
      );

      expect(moved).toEqual({ stored: true, counted: true });
      expect(remote.counts()).toEqual({ active: 1, archived: 2, reviews: 0, all: 3, pinned: 0 });
      expect((await remote.view(true))?.counts).toEqual(remote.counts());

      // A running dot is not a count: the badges stand and the push stays a row delta.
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

      // A first push for a new session: its row waits for the next generation (a build in flight
      // copied the parents it resolves and cannot hold a new row's edge), but the badge a rebuild
      // would show moves now, so the counts a cached scope compares against never lag the row.
      const saved = await remote.save(facts("new", 1, { updatedAt: 20 }));

      expect(saved).toEqual({ stored: true, counted: true });
      expect(remote.counts()).toEqual({ active: 2, archived: 0, reviews: 0, all: 2, pinned: 0 });

      // The view taken before the push is untouched: it still lists exactly the row it was given.
      expect(remoteRows(held, { scope: "active" }).rows.map(({ id }) => id)).toEqual(["held"]);

      // The next view lists it, and its counts are exactly what it lists: nothing a rebuild would
      // not give, so no cached scope can hold a badge the rows contradict.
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

      // The gate's answer is what every caller passes: false reads nothing, and adds nothing.
      expect(await remote.view(false)).toBeUndefined();
      expect(remote.counts()).toBeUndefined();
    });
  });

  it("reads a spawned worker's facts as work, never as an automatic review", async () => {
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      // A read-only `ask` worker's own row carries `automation: "review"`: that is what its
      // workspace is, and the web reads the marker to decide what is automated, so it stays. A
      // review, though, is a GitHub thread `owner` holds, and a remote id never has one — so the
      // row is classified, listed and counted as the work session it is.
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

      // Archiving it moves it to Archived, as it does for a local worker.
      const archived = await remote.save(
        facts("ask", 2, { updatedAt: 20, row: { automation: "review", archived: true } }),
      );

      expect(archived).toEqual({ stored: true, counted: true });
      expect(remote.counts()).toEqual({ active: 0, archived: 1, reviews: 0, all: 1, pinned: 0 });
    });
  });
});
