import { describe, expect, it } from "vite-plus/test";
import type { SavedSession } from "../../../src/session-contracts";
import { instructionDiff } from "./instructions-diff";
import {
  availableFiles,
  groupScopes,
  instructionLimits,
  instructionSearch,
  instructionTargets,
  orchestratorScope,
  scopeSessionId,
  utf8Bytes,
  validReason,
  type InstructionScope,
} from "./instructions";

const files = {
  AGENTS: { revisionId: null },
  CREW: { revisionId: "r1" },
  NOTES: { revisionId: null },
};

const global: InstructionScope = {
  scope: "global",
  kind: "global",
  title: "Global",
  archived: false,
  files,
};

const chief: InstructionScope = {
  scope: "chief",
  kind: "chief",
  title: "Chief",
  archived: false,
  files,
};

const leader: InstructionScope = {
  scope: orchestratorScope("lead00000001"),
  kind: "orchestrator",
  title: "Same title",
  archived: false,
  files,
};

const archived: InstructionScope = {
  ...leader,
  scope: orchestratorScope("lead00000002"),
  archived: true,
};

const session = (id: string, title: string): SavedSession => ({
  id,
  title,
  model: "fixture",
  repository: "example/example",
  updatedAt: 1,
});

describe("instruction mapping", () => {
  it("uses stable IDs, not titles, and keeps archived leaders separate", () => {
    expect(groupScopes([archived, leader, chief, global])).toEqual({
      global,
      chief,
      orchestrators: [leader],
      archived: [archived],
    });
    expect(scopeSessionId(archived)).toBe("lead00000002");
    expect(availableFiles(global)).toEqual(["AGENTS"]);
    expect(availableFiles(leader)).toEqual(["AGENTS", "CREW", "NOTES"]);
    expect(instructionSearch({ panel: "bogus" })).toEqual({ panel: "agents" });
    expect(instructionSearch({ panel: "history" })).toEqual({ panel: "history" });
  });

  it("lists only this leader’s workers and the real review example", () => {
    const thisWorker = { ...session("worker-one", "Match"), parentId: scopeSessionId(leader) };

    const otherWorker = {
      ...session("worker-two", "Not a match"),
      parentId: scopeSessionId(archived),
    };

    const review = { ...session("review-one", "Review"), automation: "review" } as const;

    expect(instructionTargets(leader, [thisWorker, otherWorker], [review])).toEqual([
      { id: scopeSessionId(leader), label: "This leader · Same title" },
      { id: thisWorker.id, label: "Worker · Match" },
      { id: review.id, label: "GitHub review session" },
    ]);
  });
});

it("counts UTF-8 rather than UTF-16 and checks nonblank reasons", () => {
  expect(utf8Bytes("aé🙂")).toBe(7);
  expect(utf8Bytes("🙂".repeat(2048))).toBe(instructionLimits.AGENTS);
  expect(utf8Bytes(`${"🙂".repeat(2048)}a`)).toBeGreaterThan(instructionLimits.CREW);
  expect(utf8Bytes("é".repeat(8192))).toBe(instructionLimits.NOTES);
  expect(validReason(" \n ")).toBe(false);
  expect(validReason("x".repeat(240))).toBe(true);
  expect(validReason("x".repeat(241))).toBe(false);
});

it("aligns replacements, numbers each side independently, and collapses unchanged lines", async () => {
  const stable = Array.from({ length: 10 }, (_, n) => `stable ${n}`).join("\n");
  const rows = await instructionDiff(`old\n${stable}\nend`, `new\nextra\n${stable}\nend`);

  expect(rows).toMatchObject([
    { before: { line: 1, text: "old", sign: "−" }, after: { line: 1, text: "new", sign: "+" } },
    { after: { line: 2, text: "extra", sign: "+" } },
    { before: { line: 2 }, after: { line: 3 } },
    { before: { line: 3 }, after: { line: 4 } },
    { unchanged: 7 },
    { before: { line: 11 }, after: { line: 12 } },
    { before: { line: 12, text: "end" }, after: { line: 13 } },
  ]);
});

it("bounds oversized and high edit-distance diffs", async () => {
  expect(await instructionDiff("a\n".repeat(1300), "")).toBeNull();
  expect(await instructionDiff("🙂".repeat(8200), "")).toBeNull();
  expect(await instructionDiff("a\n".repeat(300), "b\n".repeat(300))).toBeNull();
});
