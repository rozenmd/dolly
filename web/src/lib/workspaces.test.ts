import { describe, expect, it } from "vite-plus/test";
import { rootSession, sidebarSessions } from "./session-threads";
import { workspaceOf, workspaceRows, workspaceTabs } from "./workspaces";

const session = (id: string, fields: Record<string, string | number | boolean> = {}) => ({
  id,
  title: id,
  repository: "octocat/project",
  updatedAt: 1,
  ...fields,
});

describe("workspaces", () => {
  const sessions = [
    session("chief", { chief: true, title: "Barbie", repository: "", workspaceId: "w-chief" }),
    // The server names the workspace it starts; an older one said the chief's.
    session("delegated", { parentId: "chief", workspaceId: "w-delegated", running: true }),
    session("legacy", { parentId: "chief", workspaceId: "w-chief", updatedAt: 2 }),
    session("helper", { parentId: "delegated", workspaceId: "w-delegated" }),
    session("work", { workspaceId: "w-work" }),
    session("child", { parentId: "work", workspaceId: "w-work" }),
    session("review", { parentId: "chief", automation: "review", workspaceId: "w-review" }),
  ];

  it("gives each session the chief spawns a workspace of its own", () => {
    expect(workspaceOf(sessions, "delegated")).toBe("w-delegated");
    expect(workspaceOf(sessions, "legacy")).toBe("legacy");
    // Its own children, and other sessions' children, still join their root's.
    expect(workspaceOf(sessions, "helper")).toBe("w-delegated");
    expect(workspaceOf(sessions, "child")).toBe("w-work");
    expect(rootSession(sessions, "helper")).toBe("delegated");
    expect(rootSession(sessions, "child")).toBe("work");
  });

  it("lists them as sidebar rows marked with the chief's name", () => {
    const rows = workspaceRows(sessions);
    const byId = new Map(rows.map((row) => [row.id, row]));

    expect([...byId.keys()].sort()).toEqual(
      ["legacy", "w-chief", "w-delegated", "w-review", "w-work"].sort(),
    );
    expect(byId.get("w-delegated")).toMatchObject({
      main: "delegated",
      from: "Barbie",
      running: true,
    });
    expect(byId.get("w-work")).not.toHaveProperty("from");
    expect(byId.get("w-chief")?.sessions.map((tab) => tab.id)).toEqual(["chief"]);
    expect(workspaceTabs(sessions, "w-delegated").map((tab) => tab.id)).toEqual(["delegated"]);
    expect(workspaceTabs(sessions, "w-work").map((tab) => tab.id)).toEqual(["work"]);
  });

  it("keeps the chief's session as the workspace's first tab when a newer tab joins", () => {
    const joined = [
      ...sessions,
      // Joined later, then the chief's session was prompted again (sessions spawned before
      // they recorded createdAt sort by their latest prompt).
      session("followup", { workspaceId: "w-delegated", createdAt: 5, updatedAt: 5 }),
    ].map((item) => (item.id === "delegated" ? { ...item, updatedAt: 10 } : item));

    expect(workspaceTabs(joined, "w-delegated").map((tab) => tab.id)).toEqual([
      "delegated",
      "followup",
    ]);
    expect(workspaceRows(joined).find((row) => row.id === "w-delegated")).toMatchObject({
      main: "delegated",
      title: "delegated",
      from: "Barbie",
    });
  });

  it("falls back to them like any other sidebar session, but not to reviews", () => {
    expect(
      sidebarSessions(sessions)
        .map((item) => item.id)
        .sort(),
    ).toEqual(["chief", "delegated", "legacy", "work"]);
  });

  it("lists a workspace's spawned sessions under its row, each after its parent", () => {
    const tree = [
      session("orch", { workspaceId: "w", createdAt: 1 }),
      session("b", { parentId: "orch", workspaceId: "w", createdAt: 3, running: true }),
      session("a", { parentId: "orch", workspaceId: "w", createdAt: 2 }),
      session("a1", { parentId: "a", workspaceId: "w", createdAt: 4 }),
      session("gone", { parentId: "orch", workspaceId: "w", createdAt: 5, archived: true }),
      session("kept", { parentId: "orch", workspaceId: "w", createdAt: 6, kept: true }),
    ];

    const row = workspaceRows(tree).find((item) => item.id === "w");

    // Archived ones are left out, a kept one is a tab instead, and the newest spawned is first.
    expect(row?.children.map((child) => [child.id, child.depth, child.running])).toEqual([
      ["b", 0, true],
      ["a", 0, false],
      ["a1", 1, false],
    ]);
  });

  it("orders workers by the owner's last prompt to each, not by their parent's messages", () => {
    const tree = [
      session("orch", { workspaceId: "w", createdAt: 1, promptedAt: 1 }),
      // The orchestrator's messages and the workers' reports move updatedAt; they don't count.
      session("old", { parentId: "orch", workspaceId: "w", createdAt: 2, updatedAt: 50 }),
      session("prompted", { parentId: "orch", workspaceId: "w", createdAt: 3, promptedAt: 40 }),
      session("new", { parentId: "orch", workspaceId: "w", createdAt: 4, updatedAt: 60 }),
    ];

    const row = workspaceRows(tree).find((item) => item.id === "w");

    expect(row?.children.map((child) => [child.id, child.promptedAt])).toEqual([
      ["prompted", 40],
      ["new", 4],
      ["old", 2],
    ]);
    // Nor do they move the workspace: only the owner's prompts to its tabs do.
    expect(row).toMatchObject({ promptedAt: 1, updatedAt: 1 });
  });

  it("is prompted when the owner last prompted any of its tabs, but not its review", () => {
    const tree = [
      session("main", { workspaceId: "w", createdAt: 1, promptedAt: 10 }),
      session("second", { workspaceId: "w", createdAt: 2, promptedAt: 30 }),
      session("review", { workspaceId: "w", createdAt: 40, automation: "review" }),
    ];

    expect(workspaceRows(tree).find((item) => item.id === "w")?.promptedAt).toBe(30);
  });

  it("keeps an archived worker's live children, and names the tab other workers came from", () => {
    const tree = [
      session("main", { workspaceId: "w", createdAt: 1 }),
      session("second", { workspaceId: "w", createdAt: 2, title: "Write the migration" }),
      session("worker", { parentId: "main", workspaceId: "w", createdAt: 3, archived: true }),
      session("logs", { parentId: "worker", workspaceId: "w", createdAt: 4, running: true }),
      session("deep", { parentId: "logs", workspaceId: "w", createdAt: 5 }),
      session("migrate", { parentId: "second", workspaceId: "w", createdAt: 6 }),
    ];

    const row = workspaceRows(tree).find((item) => item.id === "w");

    expect(row?.children.map((child) => [child.id, child.depth, child.tab?.title])).toEqual([
      ["logs", 0, undefined],
      ["deep", 1, undefined],
      ["migrate", 0, "Write the migration"],
    ]);
  });

  it("uses the server's sidebar parent when an archived ancestor is omitted", () => {
    const tree = [
      session("main", { workspaceId: "w", createdAt: 1, running: true }),
      session("logs", {
        parentId: "worker",
        sidebarParentId: "main",
        workspaceId: "w",
        createdAt: 4,
        running: true,
      }),
    ];

    const row = workspaceRows(tree).find((item) => item.id === "w");

    expect(row?.children.map((child) => [child.id, child.depth, child.running])).toEqual([
      ["logs", 0, true],
    ]);
    expect(workspaceOf(tree, "logs")).toBe("w");
  });
});
