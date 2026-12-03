import { describe, expect, it } from "vite-plus/test";
import { readSessions } from "./api";
import { sessionList } from "./session-list";
import { lastPrompted } from "./sidebar-order";

describe("session list", () => {
  const now = 30 * 24 * 60 * 60 * 1000;

  const rows = Array.from({ length: 8 }, (_, index) => ({
    id: String(index),
    updatedAt: index,
  }));

  it("sorts by activity and keeps the five newest even if all are old", () => {
    const lists = sessionList(rows, "", now);
    expect(lists.recent.map((row) => row.id)).toEqual(["7", "6", "5", "4", "3"]);
    expect(lists.older).toBe(3);
    expect(rows[0]?.id).toBe("0");
  });

  it("keeps selected, running, and recently active sessions visible", () => {
    const lists = sessionList(
      [...rows, { id: "running", updatedAt: 0, running: true }, { id: "new", updatedAt: now }],
      "0",
      now,
    );

    expect(lists.recent.map((row) => row.id)).toEqual(["new", "7", "6", "5", "4", "0", "running"]);
  });

  it("separates archived sessions without counting them as recent or older", () => {
    const lists = sessionList(
      [...rows, { id: "archived", updatedAt: now, archived: true }],
      "archived",
      now,
    );

    expect(lists.archived.map((row) => row.id)).toEqual(["archived"]);
    expect(lists.active).toHaveLength(8);
    expect(lists.recent).toHaveLength(5);
    expect(lists.older).toBe(3);
  });

  it("orders by the owner's last prompt, keeping Pinned in pin order", () => {
    const lists = sessionList(
      [
        // A CI wake or a worker's report moved updatedAt; only promptedAt orders.
        { id: "woken", updatedAt: 90, promptedAt: 10 },
        { id: "prompted", updatedAt: 50, promptedAt: 50 },
        // Never prompted by the owner: by when it was created.
        { id: "automation", updatedAt: 80, createdAt: 30 },
        { id: "tie-b", updatedAt: 1, promptedAt: 20 },
        { id: "tie-a", updatedAt: 2, promptedAt: 20 },
        { id: "pinned-late", updatedAt: 1, promptedAt: 100, pinnedAt: 2 },
        { id: "pinned-early", updatedAt: 1, promptedAt: 1, pinnedAt: 1 },
      ],
      "",
      now,
    );

    expect(lists.unpinned.map((row) => row.id)).toEqual([
      "prompted",
      "automation",
      "tie-a",
      "tie-b",
      "woken",
    ]);
    expect(lists.pinned.map((row) => row.id)).toEqual(["pinned-early", "pinned-late"]);
  });

  it("opens the session the owner prompted last, not a newer unprompted automation run", () => {
    const rows = [
      { id: "prompted", updatedAt: 10, promptedAt: 10 },
      { id: "automation", updatedAt: 20, createdAt: 20 },
    ];

    expect(lastPrompted(rows)?.id).toBe("prompted");
    // With nothing prompted yet, the newest is still opened.
    expect(lastPrompted(rows.slice(1))?.id).toBe("automation");
    expect(lastPrompted([])).toBeUndefined();
  });

  it("preserves archive state in browser storage and accepts existing saved sessions", () => {
    const session = { id: "one", title: "Task", model: "gpt-6-sol", repository: "", updatedAt: 1 };
    expect(readSessions(JSON.stringify([session]))).toEqual([session]);
    expect(readSessions(JSON.stringify([{ ...session, archived: true }]))[0]?.archived).toBe(true);
    expect(readSessions(JSON.stringify([{ ...session, archived: false }]))[0]?.archived).toBe(
      false,
    );
  });
});
