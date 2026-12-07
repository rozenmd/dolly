import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import * as Predicate from "effect/Predicate";
import { describe, expect, it, vi } from "vite-plus/test";
import type { ConversationId } from "@earendil-works/pi-durable";

import { AutomationRunDoc } from "../src/automations";
import { GitHubThreads } from "../src/github-inbox";
import { sessionMetadataKey } from "../src/model-defaults";
import { ConversationWorkspace, workspaceConfig } from "../src/workspace";

declare global {
  interface ImportMeta {
    readonly env: {
      readonly VITE_DOLLY_BENCH?: string;
      readonly VITE_DOLLY_BENCH_SESSIONS?: string;
    };
  }
}

/**
 * Opt-in list-size benchmark. It is skipped in the normal suite:
 *
 *   VITE_DOLLY_BENCH=1 VITE_DOLLY_BENCH_SESSIONS=2400 pnpm exec vp test run test/session-list-bench.test.ts
 *
 * The seed is production-shaped (work, automatic reviews, automation runs, archived rows, PRs,
 * failed runs), but its storage is local Miniflare. Use the operation counts and response bytes for
 * comparisons; wall time is a local CPU proxy, not production DO wall time.
 */

const benchEnv = import.meta.env;
const enabled = benchEnv.VITE_DOLLY_BENCH === "1";
const suite = enabled ? describe : describe.skip;
const requested = Number(benchEnv.VITE_DOLLY_BENCH_SESSIONS ?? 2_400);

type Counts = {
  get: number;
  put: number;
  delete: number;
  list: number;
};

function counter(): Counts {
  return { get: 0, put: 0, delete: 0, list: 0 };
}

function countStorage(storage: DurableObjectStorage, counts: Counts) {
  for (const method of ["get", "put", "delete", "list"] as const) {
    // oxlint-disable-next-line anti-slop/no-reflect-get -- counting Miniflare's storage methods
    const original = Reflect.get(storage, method);

    if (!Predicate.isFunction(original)) continue;

    try {
      Reflect.set(storage, method, (...args: never[]) => {
        counts[method]++;

        // oxlint-disable-next-line anti-slop/no-reflect-apply -- the dynamic storage method
        return Reflect.apply(original, storage, args);
      });
    } catch {
      // Miniflare may expose a prototype method; the wall/bytes numbers still work.
    }
  }
}

async function seed(size: number) {
  await reset();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const harness = agent["harness"];
    const reviews = Math.floor(size * 0.42);
    const automations = Math.floor(size * 0.1);
    const work = size - reviews - automations;
    const ids: string[] = [];
    const reviewIds: ConversationId[] = [];
    const now = Date.now();

    for (let offset = 0; offset < size; offset += 100) {
      const count = Math.min(100, size - offset);

      const created = await harness.commit(async (tx) => {
        const batch: { id: string; number: number; cid: ConversationId }[] = [];

        for (let index = 0; index < count; index++) {
          const number = offset + index;
          const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });
          const id = String(conversation.id);

          if (number < work) {
            const workspace = await tx.doc(ConversationWorkspace, conversation.id);
            workspace.config = workspaceConfig(
              { repository: `benchmark/work-${number % 40}`, ref: "main" },
              id,
            );
          } else if (number < work + reviews) {
            const workspace = await tx.doc(ConversationWorkspace, conversation.id);
            workspace.config = workspaceConfig(
              { repository: `benchmark/review-${number % 40}`, ref: `refs/pull/${number}/head` },
              id,
              { readOnly: true },
            );
            reviewIds.push(conversation.id);
          } else {
            const run = await tx.doc(AutomationRunDoc, conversation.id);
            run.run = {
              automationId: `automation-${number % 10}`,
              name: `Nightly benchmark ${number % 10}`,
              trigger: "schedule",
              mcpServers: [],
            };
            const workspace = await tx.doc(ConversationWorkspace, conversation.id);
            workspace.config = workspaceConfig(
              { repository: `benchmark/automation-${number % 40}`, ref: "main" },
              id,
            );
          }

          for (let entry = 0; entry < 8; entry++) {
            if (entry === 0)
              await tx.appendEntry(conversation.id, {
                kind: "pi.input",
                model: [
                  {
                    role: "user",
                    content: `Benchmark session ${number}`,
                    timestamp: now - (number % 10_000),
                  },
                ],
              });
            else
              await tx.appendEntry(conversation.id, {
                kind: "pi.assistant",
                model: [
                  // SAFETY: the list only reads message roles and timestamps; the provider fields
                  // are irrelevant to this seeded benchmark transcript.
                  {
                    role: "assistant",
                    content: [{ type: "text", text: `Reply ${entry}` }],
                    timestamp: now - (number % 10_000) + entry,
                  } as never,
                ],
              });
          }

          if (number % 12 === 0) {
            const live = await tx.doc(LiveDoc, conversation.id);
            live.runFailure = {
              // SAFETY: the benchmark only needs a stable non-empty task brand for the failure.
              taskId: 1 as never,
              inputs: [],
              reason: "model_error",
              detail: "Benchmark failure",
            };
          }

          batch.push({ id, number, cid: conversation.id });
        }

        return batch;
      }, BACKGROUND_CONTEXT);

      for (const { id, number, cid } of created) {
        ids.push(id);

        await state.storage.put(`session:bench-${number}`, cid);
        await state.storage.put(sessionMetadataKey(cid), {
          createdAt: now - number,
          workspaceId: `workspace-${number % 40}`,
          archived: number % 2 === 0,
          ...(number % 7 === 0 && { title: `Named benchmark ${number}` }),
          attentionSeenAt: now,
        });

        if (number % 12 === 0) {
          const pull = {
            repository: `benchmark/work-${number % 40}`,
            number: number + 1,
            url: `https://github.com/benchmark/work-${number % 40}/pull/${number + 1}`,
          };

          await state.storage.put(`session-created-pr:${id}`, pull);
          await state.storage.put(`pull-summary:${pull.repository}#${pull.number}`, {
            summary: { state: "open", title: `Benchmark pull ${number}` },
            checked: now,
            ready: { head: `head-${number}`, since: now - 1_000 },
          });
        }
      }
    }

    // The same GitHub thread map github-inbox.ts writes, so scoped builds can identify reviews
    // from one doc instead of reading every workspace.
    await harness.commit(async (tx) => {
      const threads = (await tx.doc(GitHubThreads)).threads;

      reviewIds.forEach((id, index) => {
        threads[`review:benchmark/review-${index % 40}#${index}@abcdef1`] = { id, events: {} };
      });
    }, BACKGROUND_CONTEXT);

    expect(ids).toHaveLength(size);
  });
}

suite("session list benchmark", async () => {
  it(`seeds ${requested} sessions and measures a warm and an evicted list build`, async () => {
    await seed(requested);

    const warm = await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
      const counts = counter();

      countStorage(state.storage, counts);

      // The first call builds the list and its transcript summaries.
      const started = performance.now();
      const first = await agent.sessions();
      const firstMs = performance.now() - started;
      const bytes = JSON.stringify(first).length;
      const firstCounts = { ...counts };

      // A second build sees the same rows and reused summaries; clear the in-memory list cache
      // by moving the version, as any real write would.
      agent["sessionsChanged"]("writer:metadata");
      Object.assign(counts, counter());
      const warmStart = performance.now();
      const sessions = await agent.sessions();
      const warmMs = performance.now() - warmStart;

      expect(sessions).toHaveLength(first.length);
      const warmCounts = { ...counts };

      const scopes: Record<
        string,
        { sessions: number; bytes: number; ms: number; counts: Counts; countsByScope: unknown }
      > = {};

      for (const scope of ["active", "archived", "reviews", "all"] as const) {
        Object.assign(counts, counter());
        const start = performance.now();
        const { sessions: rows, counts: countsByScope } = await agent["buildSessions"](scope);
        const ms = performance.now() - start;

        scopes[scope] = {
          sessions: rows.length,
          bytes: JSON.stringify(rows).length,
          ms,
          counts: { ...counts },
          countsByScope,
        };
      }

      // The stored-row table: fill it (what the first request after a deploy starts), then read
      // each scope from it, which is what a production request does.
      const globals = await agent["listGlobals"]();

      const fillStart = performance.now();

      const filled = await agent["sessionList"].fill(
        globals.redaction,
        () => agent["sessionsVersion"],
      );

      const fillMs = performance.now() - fillStart;
      const fillRows = agent["sessionList"].size();

      const stored: Record<
        string,
        { sessions: number; bytes: number; ms: number; counts: Counts }
      > = {};

      for (const scope of ["active", "archived", "reviews", "all"] as const) {
        Object.assign(counts, counter());
        const start = performance.now();
        const { sessions: rows } = await agent["storedSessions"](scope, undefined, globals);
        const ms = performance.now() - start;

        stored[scope] = {
          sessions: rows.length,
          bytes: JSON.stringify(rows).length,
          ms,
          counts: { ...counts },
        };
      }

      // A mass PR-readiness expiry: one list must not turn every expired row into a full live
      // fallback. The request marks a bounded batch, rebuilds it, and still serves stored.
      state.storage.sql.exec("UPDATE session_list SET ready_expires = ?", Date.now() - 1);
      Object.assign(counts, counter());
      const expiryStart = performance.now();
      const expired = await agent["storedSessions"]("all", undefined, globals);
      const expiryMs = performance.now() - expiryStart;

      const expiry = {
        ms: expiryMs,
        path: expired.path,
        dirty: agent["sessionList"].dirtyCount(),
        rows: expired.sessions.length,
        counts: { ...counts },
      };

      // The cost of a deploy that changes the row shape: every row is rebuilt before the table is
      // served again (the fill above is the same work, in slices).
      agent["sessionList"].markAllDirty();
      Object.assign(counts, counter());
      const rebuildStart = performance.now();
      const { sessions: rebuilt } = await agent["storedSessions"]("all", undefined, globals);
      const rebuildMs = performance.now() - rebuildStart;
      const rebuildCounts = { ...counts };

      Object.assign(counts, counter());
      const sweepStart = performance.now();
      await agent["sessionListMaintenance"](globals.redaction);
      const sweepMs = performance.now() - sweepStart;
      const maintenanceCounts = { ...counts };

      Object.assign(counts, counter());
      const presenceStart = performance.now();
      await agent["sessionListMaintenance"](globals.redaction);
      const presenceMs = performance.now() - presenceStart;
      const presenceCounts = { ...counts };

      // One bounded production fill task: a fresh table and one maintenance invocation.
      state.storage.sql.exec("DELETE FROM session_list");
      state.storage.sql.exec("DELETE FROM session_list_meta");
      state.storage.sql.exec("DELETE FROM session_list_dirty");
      Object.assign(counts, counter());
      const chunkStart = performance.now();
      await agent["sessionListMaintenance"](globals.redaction);
      const chunkMs = performance.now() - chunkStart;
      const chunkCounts = { ...counts };
      const chunkRows = agent["sessionList"].size();

      // A real first fill: an empty table, as the first request after a deploy finds it.
      state.storage.sql.exec("DELETE FROM session_list");
      state.storage.sql.exec("DELETE FROM session_list_meta");
      state.storage.sql.exec("DELETE FROM session_list_dirty");
      await state.storage.delete("session-list:fill-cursor");
      Object.assign(counts, counter());
      const backfillStart = performance.now();
      await agent["sessionListFill"](globals.redaction);
      const backfillMs = performance.now() - backfillStart;
      const backfillCounts = { ...counts };
      const backfillRows = agent["sessionList"].size();

      return {
        sessions: sessions.length,
        bytes,
        firstMs,
        firstCounts,
        warmMs,
        warmCounts,
        scopes,
        stored,
        expiry,
        fill: { ms: fillMs, filled, rows: fillRows },
        chunk: { ms: chunkMs, rows: chunkRows, counts: chunkCounts },
        backfill: { ms: backfillMs, rows: backfillRows, counts: backfillCounts },
        rebuild: { ms: rebuildMs, rows: rebuilt.length, counts: rebuildCounts },
        maintenance: { ms: sweepMs, counts: maintenanceCounts },
        presence: { ms: presenceMs, counts: presenceCounts },
      };
    });

    await abortAllDurableObjects();

    const cold = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
      const started = performance.now();
      const sessions = await agent.sessions();

      return { sessions: sessions.length, coldMs: performance.now() - started };
    });

    console.log(
      JSON.stringify(
        {
          requested,
          warm,
          cold,
          note: "local Miniflare; counts are KV storage calls plus snapshot/conversation calls",
        },
        null,
        2,
      ),
    );
  }, 600_000);

  it(`drives ${requested} dirty rows to a stored serve from alarms after one initial list`, async () => {
    await seed(requested);

    const result = await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
      // One initial list, as the deploy's first request: it builds the table and queues the
      // background task. No further list is made until the final stored read.
      await agent.sessions();

      const globals = await agent["listGlobals"]();

      agent["sessionList"].markAllDirty();
      state.storage.sql.exec("DELETE FROM session_list_meta WHERE key = 'filled'");
      agent["sessionList"].requestMaintenance();

      const base = Date.now();
      const maxSlices = Math.ceil(requested / 50) + 20;

      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(base);

      const started = performance.now();
      let slices = 0;

      try {
        while (!agent["sessionList"].ready(globals.redaction) && slices < maxSlices) {
          vi.setSystemTime(base + (slices + 1) * 2_000);
          await agent.alarm();
          slices += 1;
        }

        const stored = await agent["storedSessions"]("all", undefined, globals);

        return {
          ready: agent["sessionList"].ready(globals.redaction),
          dirty: agent["sessionList"].dirtyCount(),
          rows: agent["sessionList"].size(),
          path: stored.path,
          served: stored.sessions.length,
          slices,
          simulatedReadyMs: slices * 2_000,
          wallMs: Math.round(performance.now() - started),
        };
      } finally {
        vi.useRealTimers();
      }
    });

    console.log(JSON.stringify({ requested, alarmFill: result }, null, 2));

    expect(result.ready).toBe(true);
    expect(result.dirty).toBe(0);
    expect(result.path).toBe("stored");
    expect(result.served).toBe(requested);
    expect(result.slices).toBeLessThanOrEqual(Math.ceil(requested / 50) + 1);
  }, 600_000);
});
