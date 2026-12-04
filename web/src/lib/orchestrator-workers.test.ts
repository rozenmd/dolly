import { describe, expect, it } from "vite-plus/test";
import {
  orchestratorWorkersKey,
  pruneExpandedOrchestrators,
  readExpandedOrchestrators,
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
