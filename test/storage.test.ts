import { Harness } from "@earendil-works/pi-durable";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { expect, it, vi } from "vite-plus/test";
import { projectObjectName, Projects } from "../src/projects";
import { resetStorage } from "./storage";

it("does not wait on a cold boot for an Agent already cleared by a reset", async () => {
  await runInDurableObject(env.AGENT.getByName("storage-reset-history"), (_, state) =>
    state.storage.put("probe", "before"),
  );
  await resetStorage();

  const open = vi.spyOn(Harness, "open");

  try {
    await resetStorage();
    expect(open.mock.calls.length).toBe(0);
  } finally {
    open.mockRestore();
  }
});

it("clears writes and alarms from a reused Agent even after it was aborted", async () => {
  const agent = () => env.AGENT.getByName("storage-reset-reused");

  for (const value of ["first", "second"]) {
    await runInDurableObject(agent(), async (_, { storage }) => {
      expect(await storage.get("probe")).toBeUndefined();
      expect(await storage.getAlarm()).toBeNull();
      expect(
        storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'probe'").toArray(),
      ).toEqual([]);
      await storage.put("probe", value);
      await storage.setAlarm(Date.now() + 60_000);
      storage.sql.exec("CREATE TABLE probe (value TEXT NOT NULL)");
    });
    await abortAllDurableObjects();
    await resetStorage();
  }

  await runInDurableObject(agent(), async (_, { storage }) => {
    expect(await storage.get("probe")).toBeUndefined();
    expect(await storage.getAlarm()).toBeNull();
    expect(
      storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'probe'").toArray(),
    ).toEqual([]);
  });
});

it("clears a cold project directory reached only by another Durable Object", async () => {
  const written = vi.fn();

  const record = vi
    .spyOn(Projects.prototype, "recordProjectCounts")
    .mockImplementation(async function (this: Projects) {
      const { id, storage } = this["ctx"];
      await storage.put("probe", true);
      await storage.setAlarm(Date.now() + 60_000);
      storage.sql.exec("CREATE TABLE probe (value TEXT NOT NULL)");
      written(id.name);
    });

  try {
    await env.PROJECTS.getByName(projectObjectName("RESET")).createIssue(Date.now(), {
      author: "owner",
      requestId: crypto.randomUUID(),
      title: "Count this issue in the directory",
    });
    expect(written.mock.calls).toEqual([["projects"]]);
  } finally {
    record.mockRestore();
  }

  await abortAllDurableObjects();
  await resetStorage();

  await runInDurableObject(env.PROJECTS.getByName("projects"), async (_, { storage }) => {
    expect(await storage.get("probe")).toBeUndefined();
    expect(await storage.getAlarm()).toBeNull();
    expect(
      storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'probe'").toArray(),
    ).toEqual([]);
  });
});
