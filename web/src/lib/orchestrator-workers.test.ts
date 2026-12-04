import { describe, expect, it } from "vite-plus/test";
import {
  orchestratorWorkersKey,
  pruneExpandedOrchestrators,
  readExpandedOrchestrators,
  toggleExpandedOrchestrator,
  visibleWorkers,
  workersExpanded,
  workersListId,
  writeExpandedOrchestrators,
} from "./orchestrator-workers";

const storage = (initial?: string) => {
  const items = new Map<string, string>();

  if (initial !== undefined) items.set(orchestratorWorkersKey, initial);

  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    value: () => items.get(orchestratorWorkersKey),
  };
};

const workers = [{ id: "rate" }, { id: "slow" }, { id: "nested" }];

describe("orchestrator workers", () => {
  it("is collapsed by default, with no stored choice", () => {
    const expanded = readExpandedOrchestrators(storage());

    expect(expanded).toEqual({});
    expect(workersExpanded(expanded, "api")).toBe(false);
    expect(workersExpanded({ api: false }, "api")).toBe(false);
    expect(workersExpanded({ api: true }, "api")).toBe(true);
  });

  it("reads the stored choices and ignores a corrupt value", () => {
    expect(
      readExpandedOrchestrators(storage(JSON.stringify({ api: true, billing: false }))),
    ).toEqual({ api: true, billing: false });
    // Non-boolean values, arrays and broken JSON fall back to the defaults instead of throwing.
    expect(readExpandedOrchestrators(storage(JSON.stringify({ api: "yes", billing: 1 })))).toEqual(
      {},
    );
    expect(readExpandedOrchestrators(storage("[]"))).toEqual({});
    expect(readExpandedOrchestrators(storage("{not json"))).toEqual({});
  });

  it("drops sessions that no longer exist when the choice is written", () => {
    expect(
      pruneExpandedOrchestrators({ api: true, billing: false, gone: true }, ["api", "billing"]),
    ).toEqual({ api: true, billing: false });

    const saved = storage();

    writeExpandedOrchestrators(
      { api: true, billing: false, gone: true },
      ["api", "billing"],
      saved,
    );
    expect(JSON.parse(saved.value() ?? "{}")).toEqual({ api: true, billing: false });
  });

  it("merges a toggle into the latest stored map, so another tab's choice survives", () => {
    const saved = storage(JSON.stringify({ billing: true, gone: true }));
    const merged = toggleExpandedOrchestrator("platform", {}, ["platform", "billing"], saved);

    expect(merged).toEqual({ billing: true, platform: true });
    expect(JSON.parse(saved.value() ?? "{}")).toEqual({ billing: true, platform: true });

    // Toggling the same id flips what this tab rendered, still keeping the other id.
    expect(
      toggleExpandedOrchestrator(
        "billing",
        { platform: true, billing: true },
        ["platform", "billing"],
        saved,
      ),
    ).toEqual({ platform: true, billing: false });
  });

  it("flips what this tab rendered, so a stale tab's first Show click opens", () => {
    // Another tab expanded platform after this one read the map: the button still says Show.
    const saved = storage(JSON.stringify({ platform: true }));

    expect(toggleExpandedOrchestrator("platform", {}, ["platform"], saved)).toEqual({
      platform: true,
    });
    expect(JSON.parse(saved.value() ?? "{}")).toEqual({ platform: true });

    // A tab that rendered it expanded collapses on its click, even if storage already says false.
    const stale = storage(JSON.stringify({ platform: false }));

    expect(toggleExpandedOrchestrator("platform", { platform: true }, ["platform"], stale)).toEqual(
      { platform: false },
    );
  });

  it("falls back to this tab's map when browser storage is unavailable", () => {
    const blocked = {
      getItem: () => {
        throw new Error("storage blocked");
      },
      setItem: () => {
        throw new Error("storage blocked");
      },
    };

    expect(
      toggleExpandedOrchestrator("platform", { billing: true }, ["platform", "billing"], blocked),
    ).toEqual({ billing: true, platform: true });
  });

  it("collapsed shows only the open worker; expanded shows every worker", () => {
    expect(visibleWorkers(workers, { expanded: false, open: "slow" })).toEqual([{ id: "slow" }]);
    expect(visibleWorkers(workers, { expanded: false, open: "docs" })).toEqual([]);
    expect(visibleWorkers(workers, { expanded: false, open: "" })).toEqual([]);
    expect(visibleWorkers(workers, { expanded: true, open: "" })).toEqual(workers);
  });

  it("names one wrapper per orchestrator, for the toggle's aria-controls", () => {
    expect(workersListId("api")).toBe("orchestrator-workers-api");
    expect(workersListId("api")).not.toBe(workersListId("billing"));
  });
});
