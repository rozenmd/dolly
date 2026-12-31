import { env } from "cloudflare:workers";
import { reset, runInDurableObject, SELF, abortAllDurableObjects } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { LiveDoc, type ConversationId } from "@earendil-works/pi-durable";
import { Effect } from "effect";
import { GitHubThreads } from "../src/github-inbox";
import { DIRTY_LIMIT, ROW_VERSION, SessionListStore } from "../src/session-list-store";
import { sessionMetadataKey, type SessionMetadata } from "../src/model-defaults";
import type { SavedSession, SessionScope } from "../src/session-contracts";
import { ConversationWorkspace, workspaceConfig } from "../src/workspace";
import { headers, signIn } from "./session";
import { observeListWrites } from "./session-list-sql";
import type { BuiltSessionRow } from "../src/session-list";

beforeEach(async () => {
  await reset();
  await signIn();
});

afterEach(() => vi.restoreAllMocks());

async function seed(prompt = "Stored row", at = 1) {
  return runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const conversation = await agent["harness"].commit(async (tx) => {
      const created = await tx.createConversation({ ownership: { kind: "ownerless" } });

      await tx.appendEntry(created.id, {
        kind: "pi.input",
        model: [{ role: "user", content: prompt, timestamp: at }],
      });

      return created;
    }, BACKGROUND_CONTEXT);

    return { id: String(conversation.id), cid: conversation.id };
  });
}

async function compare(scope: SessionScope) {
  return runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const globals = await agent["listGlobals"]();

    const live = await agent["liveSessions"]("all", undefined, globals);

    const liveScoped =
      scope === "all" ? live : await agent["liveSessions"](scope, undefined, globals);

    const stored = await agent["storedSessions"](scope, undefined, globals);

    return {
      live: liveScoped.sessions,
      stored: stored.sessions,
      rows: agent["sessionList"].size(),
      dirty: agent["sessionList"].dirtyCount(),
      ready: agent["sessionList"].ready(globals.redaction),
      counts: stored.counts,
    };
  });
}

it("serves the stored rows exactly as a live build, scope by scope", async () => {
  const work = await seed();
  const archived = await seed("Archived row", 2);
  const review = await seed("Review row", 3);

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await agent.updateSession(archived.id, { archived: true });
    await agent["harness"].commit(async (tx) => {
      (await tx.doc(ConversationWorkspace, review.cid)).config = workspaceConfig(
        { repository: "octo/app", ref: "refs/pull/9/head" },
        String(review.cid),
        { readOnly: true },
      );
      (await tx.doc(GitHubThreads)).threads["review:octo/app#9@abcdef1"] = {
        id: review.cid,
        events: {},
      };
    }, BACKGROUND_CONTEXT);
  });

  for (const scope of ["all", "active", "archived", "reviews"] as const) {
    const result = await compare(scope);

    expect(result.ready, scope).toBe(true);
    expect(result.rows, scope).toBe(3);
    expect(result.dirty, scope).toBe(0);
    expect(result.stored, scope).toEqual(result.live);
    expect(result.counts, scope).toEqual({ active: 1, archived: 1, reviews: 1, all: 3, pinned: 0 });
  }

  expect(work.id).not.toBe(archived.id);
});

it("rebuilds a stored row when a writer marks its session dirty", async () => {
  const session = await seed();

  expect((await list()).find((row) => row.id === session.id)?.archived).toBe(false);

  const marked = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await agent.updateSession(session.id, { archived: true });

    return agent["sessionList"].dirtyCount();
  });

  expect(marked).toBe(1);

  const served = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const globals = await agent["listGlobals"]();
    const { sessions: rows } = await agent["storedSessions"]("all", undefined, globals);

    return {
      rows,
      dirty: agent["sessionList"].dirtyCount(),
      stored: agent["sessionList"].storedRow(session.id),
    };
  });

  expect(served.rows.find((row) => row.id === session.id)?.archived).toBe(true);
  expect(served.dirty).toBe(0);

  expect(JSON.parse(served.stored!)).toMatchObject({ id: session.id, archived: true });
});

it("heals a row a writer never marked, by field name, in the sweep after a list", async () => {
  const session = await seed();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const globals = await agent["listGlobals"]();

    await agent["liveSessions"]("all", undefined, globals);

    const key = sessionMetadataKey(session.cid);
    const metadata = (await state.storage.get<SessionMetadata>(key)) ?? {};

    await state.storage.put(key, { ...metadata, archived: true });

    await agent["sessionListMaintenance"](globals.redaction);
  });

  expect(warn).toHaveBeenCalledWith(
    "session_list_drift",
    expect.objectContaining({ mode: "sweep", fields: expect.arrayContaining(["archived"]) }),
  );

  const row = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) =>
    agent["sessionList"].storedRow(session.id),
  );

  expect(JSON.parse(row!)).toMatchObject({ id: session.id, archived: true });
  expect((await list()).find((entry) => entry.id === session.id)?.archived).toBe(true);
});

it("advances the drift sweep past matching rows", async () => {
  const sessions = [];

  for (let index = 0; index < 26; index += 1)
    sessions.push(await seed(`Sweep ${index}`, 100 + index));

  await list();

  const oldest = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) =>
    agent["sessionList"].oldestBuilt(26),
  );

  const target = sessions.find((session) => session.id === oldest.at(-1))!;

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put(sessionMetadataKey(target.cid), { archived: true });
  });

  const result = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const globals = await agent["listGlobals"]();

    const first = await agent["sessionList"].sweep(agent["sessionsVersion"], globals.redaction);
    const second = await agent["sessionList"].sweep(agent["sessionsVersion"], globals.redaction);

    return {
      first: first.checked,
      second: second.checked,
      healed: second.fields,
      stored: agent["sessionList"].storedRow(target.id),
    };
  });

  expect(result.first).toBe(25);
  expect(result.second).toBe(25);
  expect(result.healed).toContain("archived");
  expect(JSON.parse(result.stored!)).toMatchObject({ id: target.id, archived: true });
});

it("serves current rows when a write races a stored rebuild", async () => {
  const session = await seed();

  await list();

  const raced = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const globals = await agent["listGlobals"]();
    const original = agent["buildStoredRow"].bind(agent);
    let release!: () => void;
    let entered!: () => void;
    const building = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));

    agent["buildStoredRow"] = async (conversationId) => {
      entered();
      await gate;

      return original(conversationId);
    };

    await agent.updateSession(session.id, { archived: true });
    const drain = agent["storedSessions"]("all", undefined, globals);

    await building;
    await agent.updateSession(session.id, { archived: false });
    release();

    const { sessions: rows } = await drain;

    agent["buildStoredRow"] = original;

    return { rows, dirty: agent["sessionList"].dirtyCount() };
  });

  expect(raced.dirty).toBe(0);
  expect(raced.rows.find((row) => row.id === session.id)?.archived).toBe(false);

  const next = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const globals = await agent["listGlobals"]();
    const { sessions: rows } = await agent["storedSessions"]("all", undefined, globals);

    return {
      rows,
      dirty: agent["sessionList"].dirtyCount(),
      stored: agent["sessionList"].storedRow(session.id),
    };
  });

  expect(next.dirty).toBe(0);
  expect(next.rows.find((row) => row.id === session.id)?.archived).toBe(false);
  expect(JSON.parse(next.stored!)).toMatchObject({ id: session.id, archived: false });
});

it("builds a drain with the builder its pass supplies", async () => {
  const session = await seed();

  await list();

  const result = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const globals = await agent["listGlobals"]();
    const pass = await agent["beginPass"](globals);
    const built = await agent["buildStoredRow"](session.cid, pass);

    await agent.updateSession(session.id, { archived: true });

    const rebuilt = await agent["sessionList"].rebuildDirty(
      agent["sessionsVersion"],
      globals.redaction,
      -1,
      async () => ({ ...built!, row: { ...built!.row, title: "Builder row" } }),
    );

    return { rebuilt, stored: agent["sessionList"].storedRow(session.id) };
  });

  expect(result.rebuilt).toBe(1);
  expect(JSON.parse(result.stored!)).toMatchObject({ id: session.id, title: "Builder row" });
});

it("keeps a newer dirty mark when an older row is published", async () => {
  const session = await seed();

  const result = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const globals = await agent["listGlobals"]();

    await agent["liveSessions"]("all", undefined, globals);

    const upto = agent["sessionList"].dirtySnapshot();
    const built = await agent["buildStoredRow"](session.cid);

    await agent.updateSession(session.id, { archived: true });

    const written = agent["sessionList"].putRebuilt(
      built!,
      agent["sessionsVersion"],
      globals.redaction,
      upto,
    );

    return { written, dirty: agent["sessionList"].dirtyCount() };
  });

  expect(result.written).toBe(true);
  expect(result.dirty).toBe(1);
});

it("serves a live build instead of rebuilding the whole table in one request", async () => {
  const ids = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const created: ConversationId[] = [];

    await agent["harness"].commit(async (tx) => {
      for (let index = 0; index < 60; index++) {
        const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });

        created.push(id);
        await tx.appendEntry(id, {
          kind: "pi.input",
          model: [{ role: "user", content: `Bounded ${index}`, timestamp: 100 + index }],
        });
      }
    }, BACKGROUND_CONTEXT);

    return created;
  });

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    for (const id of ids.slice(30))
      await state.storage.put(sessionMetadataKey(id), { archived: true });
  });

  await list();

  const served = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const globals = await agent["listGlobals"]();
    const original = agent["buildStoredRow"].bind(agent);
    const builds = { rows: 0 };

    agent["buildStoredRow"] = async (conversationId) => {
      builds.rows += 1;

      return original(conversationId);
    };

    agent["sessionList"].markAllDirty();

    const { sessions: rows } = await agent["storedSessions"]("active", undefined, globals);
    const after = agent["sessionList"].dirtyCount();

    agent["buildStoredRow"] = original;

    return {
      rows,
      after,
      builds: builds.rows,
      live: (await agent["liveSessions"]("active", undefined, globals)).sessions,
    };
  });

  expect(served.builds).toBeLessThanOrEqual(DIRTY_LIMIT);
  expect(served.rows).toEqual(served.live);
  expect(served.rows).toHaveLength(30);
  expect(served.after).toBe(30);
  expect(ids).toHaveLength(60);

  const drained = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const globals = await agent["listGlobals"]();
    const { sessions: rows } = await agent["storedSessions"]("all", undefined, globals);

    return { rows, dirty: agent["sessionList"].dirtyCount() };
  });

  expect(drained.dirty).toBe(0);
  expect(drained.rows).toHaveLength(60);

  const sliced = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const globals = await agent["listGlobals"]();

    agent["sessionList"].markAllDirty();

    const before = agent["sessionList"].dirtyCount();

    await agent["sessionListMaintenance"](globals.redaction);

    return { before, after: agent["sessionList"].dirtyCount() };
  });

  expect(sliced.before).toBe(60);
  expect(sliced.after).toBeLessThan(sliced.before);
});

it("does not mark the table complete while rows built from other inputs remain", async () => {
  await seed();
  await list();

  const filled = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const globals = await agent["listGlobals"]();

    agent["sessionList"].markAllDirty();
    await agent["sessionList"].fill(globals.redaction, () => agent["sessionsVersion"]);

    return {
      dirty: agent["sessionList"].dirtyCount(),
      ready: agent["sessionList"].ready(globals.redaction),
    };
  });

  expect(filled.dirty).toBe(0);
  expect(filled.ready).toBe(true);
});

it("rate-limits a maintenance task through its durable timestamp", async () => {
  const result = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const store = agent["sessionList"];
    const now = 1_000_000;

    return {
      first: store.claimTask("sweep", now, 30_000),
      second: store.claimTask("sweep", now + 1, 30_000),
      third: store.claimTask("sweep", now + 30_000, 30_000),
    };
  });

  expect(result).toEqual({ first: true, second: false, third: true });
});

it("publishes a visible change from a non-final fill chunk", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      for (let index = 0; index < 51; index++) {
        const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });

        if (index === 0) {
          const live = await tx.doc(LiveDoc, conversation.id);

          live.runFailure = {
            // SAFETY: the listing uses the branded task ID only as the failure's identity.
            taskId: 1 as never,
            inputs: [],
            reason: "model_error",
          };
        }
      }
    }, BACKGROUND_CONTEXT);
  });

  const result = await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const globals = await agent["listGlobals"]();

    agent["sessionList"].adopt(globals.redaction);
    const before = agent["sessionsVersion"];

    await agent["sessionListMaintenance"](globals.redaction, globals);

    const failed = agent["sessionList"]
      .conversationIds()
      .map((id) => agent["sessionList"].storedRow(id))
      .find((row) => JSON.parse(row!).attention?.reason === "failed");

    return {
      before,
      after: agent["sessionsVersion"],
      rows: agent["sessionList"].size(),
      ready: agent["sessionList"].ready(globals.redaction),
      attention: failed,
      record: await state.storage.get("sessions-version-bump"),
    };
  });

  expect(result.after).toBeGreaterThan(result.before);
  expect(result.record).toMatchObject({ version: result.after, cause: "fill" });
  expect(result.rows).toBeLessThanOrEqual(50);
  expect(result.ready).toBe(false);
  expect(JSON.parse(result.attention!)).toMatchObject({ attention: { reason: "failed" } });
});

it("does not publish a fill that only materialises a prompt time", async () => {
  await seed();

  const result = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const globals = await agent["listGlobals"]();

    agent["sessionList"].adopt(globals.redaction);
    const before = agent["sessionsVersion"];

    await agent["fillTask"](globals.redaction, globals);

    return {
      before,
      after: agent["sessionsVersion"],
      ready: agent["sessionList"].ready(globals.redaction),
    };
  });

  expect(result.ready).toBe(true);
  expect(result.after).toBe(result.before);
});

it("does not checkpoint a fill whose publication was superseded", async () => {
  const session = await seed();

  const result = await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const globals = await agent["listGlobals"]();
    const pass = await agent["beginPass"](globals);
    const original = agent["buildStoredRow"].bind(agent);
    const built: ConversationId[] = [];

    const complete = await agent["sessionList"].fillSlice(
      10,
      agent["sessionsVersion"],
      globals.redaction,
      async (id) => {
        built.push(id);

        if (built.length === 1) {
          agent["sessionList"].adopt("newer-generation");
        }

        return original(id, pass);
      },
      1_000,
    );

    return {
      built,
      complete,
      cursor: await state.storage.get("session-list:fill-cursor"),
      rows: agent["sessionList"].size(),
    };
  });

  expect(result.complete).toBe(false);
  expect(result.cursor).toBeUndefined();
  expect(result.rows).toBe(0);
  expect(result.built).toEqual([session.cid]);
});

it("resumes a fill strictly after the last ID when the budget is already spent", async () => {
  await seed("First", 1);
  await seed("Second", 2);

  const result = await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const globals = await agent["listGlobals"]();
    const pass = await agent["beginPass"](globals);
    const build = agent["rowBuilder"](pass);

    await agent["sessionList"].fillSlice(10, agent["sessionsVersion"], globals.redaction, build, 0);
    const first = await state.storage.get<{ after: number }>("session-list:fill-cursor");
    await agent["sessionList"].fillSlice(10, agent["sessionsVersion"], globals.redaction, build, 0);
    const second = await state.storage.get<{ after: number }>("session-list:fill-cursor");

    return { first: first?.after, second: second?.after };
  });

  expect(result.second).toBeGreaterThan(result.first ?? 0);
});

it("alternates the sweep and presence guards when both are due", async () => {
  await seed();

  const events = await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const globals = await agent["listGlobals"]();

    await agent["liveSessions"]("all", undefined, globals);
    state.storage.sql.exec("DELETE FROM session_list_meta WHERE key LIKE 'last-%'");

    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const seen: string[] = [];

    try {
      await agent["sessionListMaintenance"](globals.redaction, globals);
      await agent["sessionListMaintenance"](globals.redaction, globals);
      seen.push(
        ...info.mock.calls
          .map(([event]) => String(event))
          .filter((event) => event === "session_list_sweep" || event === "session_list_presence"),
      );
    } finally {
      info.mockRestore();
    }

    return seen;
  });

  expect(events).toEqual(["session_list_sweep", "session_list_presence"]);
});

it("bounds a fill slice and resumes at its saved page", async () => {
  for (let index = 0; index < 120; index += 1) await seed(`Bounded ${index}`, 200 + index);

  const result = await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const globals = await agent["listGlobals"]();
    const pass = await agent["beginPass"](globals);
    const build = agent["rowBuilder"](pass);

    const first = await agent["sessionList"].fillSlice(
      25,
      agent["sessionsVersion"],
      globals.redaction,
      build,
      1_000,
    );

    const cursor = await state.storage.get<{ after: number }>("session-list:fill-cursor");

    const second = await agent["sessionList"].fillSlice(
      25,
      agent["sessionsVersion"],
      globals.redaction,
      build,
      1_000,
    );

    return { first, second, cursor: cursor?.after, rows: agent["sessionList"].size() };
  });

  expect([result.first, result.second]).toEqual([false, false]);
  expect(result.rows).toBeGreaterThan(0);
  expect(result.cursor).toBeGreaterThan(0);
});

it("resumes the presence scan past the saved conversation", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      for (let index = 0; index < 450; index++)
        await tx.createConversation({ ownership: { kind: "ownerless" } });
    }, BACKGROUND_CONTEXT);
  });

  const result = await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const first = await agent["sessionList"].presenceSlice(200);
    const cursor1 = await state.storage.get<{ after: number }>("session-list:presence-cursor");
    const second = await agent["sessionList"].presenceSlice(200);
    const cursor2 = await state.storage.get<{ after: number }>("session-list:presence-cursor");
    const third = await agent["sessionList"].presenceSlice(200);

    return {
      first,
      second,
      third,
      cursor1: cursor1?.after ?? 0,
      cursor2: cursor2?.after ?? 0,
      dirty: agent["sessionList"].dirtyCount(),
    };
  });

  expect([result.first, result.second]).toEqual([200, 200]);
  expect(result.third).toBeGreaterThanOrEqual(50);
  expect(result.third).toBeLessThan(100);
  expect(Number(result.cursor2)).toBeGreaterThan(Number(result.cursor1));
  expect(result.dirty).toBeGreaterThanOrEqual(450);
});

it("fills the table in the background after a scoped build, then serves from it", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const ids: ConversationId[] = [];

    await agent["harness"].commit(async (tx) => {
      for (let index = 0; index < 120; index++) {
        const { id } = await tx.createConversation({ ownership: { kind: "ownerless" } });

        ids.push(id);
        await tx.appendEntry(id, {
          kind: "pi.input",
          model: [{ role: "user", content: `Fill ${index}`, timestamp: 100 + index }],
        });
      }
    }, BACKGROUND_CONTEXT);

    for (const id of ids.slice(0, 60))
      await state.storage.put(sessionMetadataKey(id), { archived: true });
  });

  const filled = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const globals = await agent["listGlobals"]();

    await agent["liveSessions"]("active", undefined, globals);
    const scoped = agent["sessionList"].size();

    await agent["sessionListFill"](globals.redaction);

    return {
      scoped,
      size: agent["sessionList"].size(),
      ready: agent["sessionList"].ready(globals.redaction),
    };
  });

  expect(filled.scoped).toBe(60);
  expect(filled.size).toBe(120);
  expect(filled.ready).toBe(true);

  for (const scope of ["all", "active", "archived"] as const) {
    const result = await compare(scope);

    expect(result.stored, scope).toEqual(result.live);
  }
});

it("refuses a row built against an older redaction generation", async () => {
  const session = await seed();

  await list();

  const result = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const globals = await agent["listGlobals"]();
    const built = await agent["buildStoredRow"](session.cid);
    const before = agent["sessionList"].storedRow(session.id);

    agent["sessionList"].adopt("new-redaction-fingerprint");

    const written = agent["sessionList"].put(built!, agent["sessionsVersion"], globals.redaction);

    return { written, before, after: agent["sessionList"].storedRow(session.id) };
  });

  expect(result.written).toBe(false);
  expect(result.after).toBe(result.before);
});

it("rebuilds every stored row when a secret is added", async () => {
  const key = "fixture-opaque-credential";

  const session = await seed(`Check ${key}`);

  expect((await list()).find((row) => row.id === session.id)?.title).toBe(`Check ${key}`);

  const before = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) =>
    agent["sessionList"].storedRow(session.id),
  );

  expect(before).toContain(key);

  await runInDurableObject(env.AGENT.getByName("owner"), (agent) =>
    Effect.runPromise(agent["credentials"].put("anthropic", { type: "api_key", key })),
  );

  expect((await list()).find((row) => row.id === session.id)?.title).toBe("Check [redacted]");

  const after = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) =>
    agent["sessionList"].storedRow(session.id),
  );

  expect(after).not.toContain(key);
  expect(after).toContain("Check [redacted]");
});

it("keeps the table's rows across an eviction and serves them without a live build", async () => {
  const session = await seed();

  const first = await list();

  expect(first.find((row) => row.id === session.id)).toBeDefined();
  await abortAllDurableObjects();

  const served = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const globals = await agent["listGlobals"]();

    return {
      rows: (await agent["storedSessions"]("all", undefined, globals)).sessions,
      ready: agent["sessionList"].ready(globals.redaction),
      size: agent["sessionList"].size(),
    };
  });

  expect(served.ready).toBe(true);
  expect(served.size).toBe(1);
  expect(served.rows).toEqual(first);
});

it("folds the stored-row wake into the existing alarm without clobbering it", async () => {
  const result = await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const now = Date.now();

    agent["sessionListWake"] = now + 5_000;
    await Effect.runPromise(agent["arm"]({ active: false, at: now + 10_000 }));

    const table = await state.storage.getAlarm();

    agent["sessionListWake"] = undefined;
    await Effect.runPromise(agent["arm"]({ active: false, at: now + 1_000 }));

    return { table, harness: await state.storage.getAlarm() };
  });

  expect(result.table).toBeLessThanOrEqual(Date.now() + 5_000);
  expect(result.harness).toBeLessThanOrEqual(Date.now() + 1_000);
});

it("prefers the reverse alias over a provisional stored public ID", async () => {
  const session = await seed();

  const result = await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const globals = await agent["listGlobals"]();

    await agent["liveSessions"]("all", undefined, globals);
    await state.storage.put(`session-alias:${session.cid}`, "authoritative-alias");

    return agent["sessionAlias"](session.cid);
  });

  expect(result).toBe("authoritative-alias");
});

it("adopts a changed generation from the alarm instead of retrying forever", async () => {
  await seed();

  const result = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const globals = await agent["listGlobals"]();

    agent["sessionList"].adopt("stale-generation");
    agent["sessionList"].requestMaintenance();
    await agent["sessionListAlarm"]();

    return {
      ready: agent["sessionList"].ready(globals.redaction),
      dirty: agent["sessionList"].dirtyCount(),
      nextWake: agent["sessionListWake"],
    };
  });

  expect(result.ready).toBe(true);
  expect(result.dirty).toBe(0);
  expect(result.nextWake).toBeUndefined();
});

it("drives a dirty fill to ready from the alarm with no further list requests", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      for (let index = 0; index < 120; index++)
        await tx.createConversation({ ownership: { kind: "ownerless" } });
    }, BACKGROUND_CONTEXT);
  });

  vi.useFakeTimers({ toFake: ["Date"] });

  try {
    const result = await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
      const base = Date.now();

      vi.setSystemTime(base);

      const globals = await agent["listGlobals"]();

      await agent["liveSessions"]("all", undefined, globals);
      agent["sessionList"].markAllDirty();
      state.storage.sql.exec("DELETE FROM session_list_meta WHERE key = 'filled'");
      agent["sessionList"].requestMaintenance();

      await agent["sessionListMaintenance"](globals.redaction, globals);
      agent["sessionListWake"] = base + 2_000;

      for (let slice = 1; slice < 20 && !agent["sessionList"].ready(globals.redaction); slice++) {
        vi.setSystemTime(base + slice * 2_000);
        await agent.alarm();
      }

      const stored = await agent["storedSessions"]("all", undefined, globals);

      return {
        ready: agent["sessionList"].ready(globals.redaction),
        dirty: agent["sessionList"].dirtyCount(),
        path: stored.path,
        rows: stored.sessions.length,
        nextWake: agent["sessionListWake"],
      };
    });

    expect(result.ready).toBe(true);
    expect(result.dirty).toBe(0);
    expect(result.path).toBe("stored");
    expect(result.rows).toBe(120);
    expect(result.nextWake).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps draining a completed scan until concurrent marks are below the limit", async () => {
  const result = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const ids = await agent["harness"].commit(async (tx) => {
      const created: ConversationId[] = [];

      for (let index = 0; index < 120; index++)
        created.push((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);

      return created;
    }, BACKGROUND_CONTEXT);

    const globals = await agent["listGlobals"]();

    agent["sessionList"].adopt(globals.redaction);

    const pass = await agent["beginPass"](globals, true);

    pass.fill = true;

    let built = 0;

    const build = async (id: ConversationId) => {
      const row = await agent["buildStoredRow"](id, pass);

      agent["sessionList"].markDirty([String(ids[built])]);
      built += 1;

      return row;
    };

    const scanned = await agent["sessionList"].fillSlice(
      500,
      agent["sessionsVersion"],
      globals.redaction,
      build,
    );

    const afterScan = {
      scanned,
      scanComplete: agent["sessionList"].fillScanComplete(),
      filled: agent["sessionList"].ready(globals.redaction),
      dirty: agent["sessionList"].dirtyCount(),
    };

    let calls = 0;

    while (!agent["sessionList"].ready(globals.redaction) && calls < 10) {
      await agent["fillTask"](globals.redaction, globals);
      calls += 1;
    }

    const served = await agent["storedSessions"]("all", undefined, globals);

    return {
      afterScan,
      calls,
      ready: agent["sessionList"].ready(globals.redaction),
      dirty: agent["sessionList"].dirtyCount(),
      path: served.path,
      rows: served.sessions.length,
    };
  });

  expect(result.afterScan).toEqual({
    scanned: true,
    scanComplete: true,
    filled: false,
    dirty: 120,
  });
  expect(result.calls).toBeGreaterThan(1);
  expect(result.ready).toBe(true);
  expect(result.dirty).toBe(0);
  expect(result.path).toBe("stored");
  expect(result.rows).toBe(120);
});

it("does not publish a full live build ready with a writer backlog", async () => {
  const result = await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const ids = await agent["harness"].commit(async (tx) => {
      const created: ConversationId[] = [];

      for (let index = 0; index < 120; index++)
        created.push((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);

      return created;
    }, BACKGROUND_CONTEXT);

    const globals = await agent["listGlobals"]();
    const refresh = agent["refreshPullsFrom"].bind(agent);

    agent["refreshPullsFrom"] = async (rows) => {
      agent["sessionList"].markDirty(ids.map(String));
      await refresh(rows);
    };

    await agent["liveSessions"]("all", undefined, globals);
    agent["refreshPullsFrom"] = refresh;

    const afterLive = {
      ready: agent["sessionList"].ready(globals.redaction),
      scanComplete: agent["sessionList"].fillScanComplete(),
      dirty: agent["sessionList"].dirtyCount(),
    };

    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    vi.spyOn(performance, "now").mockReturnValue(performance.now());

    let calls = 0;

    while (!agent["sessionList"].ready(globals.redaction) && calls < 10) {
      await agent["fillTask"](globals.redaction, globals);
      calls += 1;
    }

    const afterFill = {
      ready: agent["sessionList"].ready(globals.redaction),
      dirty: agent["sessionList"].dirtyCount(),
      running: state.storage.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM session_list WHERE running = 1")
        .toArray()[0]?.count,
      expired: state.storage.sql
        .exec<{ count: number }>(
          "SELECT COUNT(*) AS count FROM session_list WHERE ready_expires IS NOT NULL AND ready_expires <= ?",
          Date.now(),
        )
        .toArray()[0]?.count,
    };

    const served = await agent["storedSessions"]("all", undefined, globals);

    return {
      afterLive,
      afterFill,
      calls,
      ready: agent["sessionList"].ready(globals.redaction),
      dirty: agent["sessionList"].dirtyCount(),
      path: served.path,
      rows: served.sessions.length,
    };
  });

  expect(result.afterLive).toEqual({ ready: false, scanComplete: true, dirty: 120 });
  expect(result.afterFill).toEqual({ ready: true, dirty: 20, running: 0, expired: 0 });
  expect(result.calls).toBeGreaterThan(1);
  expect(result.ready).toBe(true);
  expect(result.dirty).toBe(0);
  expect(result.path).toBe("stored");
  expect(result.rows).toBe(120);
});

it("rechecks the dirty budget after the async running scan", async () => {
  const result = await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const ids = await agent["harness"].commit(async (tx) => {
      const created: ConversationId[] = [];

      for (let index = 0; index < 120; index++)
        created.push((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);

      return created;
    }, BACKGROUND_CONTEXT);

    const globals = await agent["listGlobals"]();

    await agent["liveSessions"]("all", undefined, globals);

    agent["sessionList"].markDirty(ids.slice(2, 51).map(String));
    state.storage.sql.exec(
      "UPDATE session_list SET running = 1 WHERE conversation_id IN (?, ?)",
      String(ids[0]),
      String(ids[1]),
    );
    const runningIds = agent["runningIds"];

    agent["runningIds"] = async () => {
      agent["sessionList"].markDirty([String(ids[0])]);

      return [];
    };

    try {
      const served = await agent["storedSessions"]("all", undefined, globals);

      return {
        path: served.path,
        dirty: agent["sessionList"].dirtyCount(),
        rows: served.sessions.length,
      };
    } finally {
      agent["runningIds"] = runningIds;
    }
  });

  expect(result.path).toBe("stored");
  expect(result.dirty).toBe(0);
  expect(result.rows).toBe(120);
});

it("keeps a mass expiry on the stored path by bounding request-path marks", async () => {
  const result = await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const ids = await agent["harness"].commit(async (tx) => {
      const created: ConversationId[] = [];

      for (let index = 0; index < 120; index++)
        created.push((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);

      return created;
    }, BACKGROUND_CONTEXT);

    const globals = await agent["listGlobals"]();

    await agent["liveSessions"]("all", undefined, globals);

    state.storage.sql.exec("UPDATE session_list SET ready_expires = ?", Date.now() - 1);

    const served = await agent["storedSessions"]("all", undefined, globals);

    return {
      ids: ids.length,
      path: served.path,
      rows: served.sessions.length,
      dirty: agent["sessionList"].dirtyCount(),
    };
  });

  expect(result.ids).toBe(120);
  expect(result.path).toBe("stored");
  expect(result.rows).toBe(120);
  expect(result.dirty).toBe(0);
});

async function list() {
  const response = await SELF.fetch("https://worker/api/sessions", { headers });

  expect(response.status).toBe(200);

  return response.json<SavedSession[]>();
}

it("keeps the rows, counts and migration flag of overlapping scope reads together", async () => {
  const session = await seed();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const captured = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const refresh = agent["refreshPullsFrom"].bind(agent);

    agent["refreshPullsFrom"] = async (rows) => {
      agent["refreshPullsFrom"] = refresh;
      await refresh(rows);
      captured.resolve();
      await release.promise;
    };

    const first = agent["buildSessions"]("all");
    await captured.promise;

    try {
      await agent.updateSession(session.id, { archived: true });
      const second = await agent["buildSessions"]("active");
      expect(second).toMatchObject({
        sessions: [],
        counts: { active: 0, archived: 1 },
        mutated: false,
      });
    } finally {
      release.resolve();
    }

    expect(await first).toMatchObject({
      sessions: [{ id: session.id, archived: false }],
      counts: { active: 1, archived: 0 },
      mutated: true,
    });
  });
});

it("accepts identical rows through every save API without touching the list table", async () => {
  const a = await seed();
  const b = await seed("Second row", 2);

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const store = agent["sessionList"];
    const { redaction } = await agent["listGlobals"](false);
    const one = (await agent["buildStoredRow"](a.cid))!;
    const two = (await agent["buildStoredRow"](b.cid))!;
    expect(store.putAll([one, two], 1, redaction)).toBe(2);
    const writes = observeListWrites(state.storage.sql);
    const snapshot = store.dirtySnapshot();

    try {
      expect(store.put(one, 1, redaction)).toBe(true);
      const put = writes.rowsWritten();
      writes.reset();
      expect(store.putRebuilt(one, 1, redaction, snapshot)).toBe(true);
      const putRebuilt = writes.rowsWritten();
      writes.reset();
      expect(store.putAll([one, two], 1, redaction)).toBe(2);
      const putAll = writes.rowsWritten();
      writes.reset();
      expect(store.adoptLive(redaction, [one, two], true, 1, snapshot)).toBe(true);
      expect({ put, putRebuilt, putAll, adoptLive: writes.rowsWritten() }).toEqual({
        put: 0,
        putRebuilt: 0,
        putAll: 0,
        adoptLive: 0,
      });
    } finally {
      writes.restore();
    }
  });
});

type ColumnVariant = [
  stale: SqlStorageValue,
  expected: (built: BuiltSessionRow) => SqlStorageValue,
  prepare?: (built: BuiltSessionRow) => BuiltSessionRow,
];

const columnCases: [string, ColumnVariant[]][] = [
  ["public_id", [["other-public", ({ row }) => row.id]]],
  [
    "parent_id",
    [
      ["other-parent", () => null],
      [
        null,
        () => "new-parent",
        (built) => ({ ...built, row: { ...built.row, parentId: "new-parent" } }),
      ],
    ],
  ],
  [
    "workspace_id",
    [
      ["other-workspace", () => null],
      [null, () => "new-workspace", (built) => ({ ...built, workspaceId: "new-workspace" })],
    ],
  ],
  [
    "row_workspace",
    [
      ["other-workspace", () => null],
      [
        null,
        () => "new-workspace",
        (built) => ({ ...built, row: { ...built.row, workspaceId: "new-workspace" } }),
      ],
    ],
  ],
  ["running", [[1, () => 0]]],
  ["kind", [["review", () => "session"]]],
  ["archived", [[1, () => 0]]],
  ["pinned", [[1, () => 0]]],
  ["sort_at", [[-1, ({ row }) => row.updatedAt]]],
  [
    "pull_key",
    [
      ["octo/app#1", () => null],
      [null, () => "octo/app#2", (built) => ({ ...built, pullKey: "octo/app#2" })],
    ],
  ],
  [
    "ready_expires",
    [
      [9_000, () => null],
      [null, () => 10_000, (built) => ({ ...built, readyExpires: 10_000 })],
    ],
  ],
  ["row", [['{"title":"Wrong title"}', ({ row }) => JSON.stringify(row)]]],
];

it.each(columnCases)(
  "saves when only %s differs from the stored value",
  async (column, variants) => {
    const session = await seed();

    await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
      const store = agent["sessionList"];
      const sql = state.storage.sql;
      const { redaction } = await agent["listGlobals"](false);
      const built = (await agent["buildStoredRow"](session.cid))!;

      const inspect = () =>
        sql
          .exec(
            `SELECT ${column} AS value, row FROM session_list WHERE conversation_id = ?`,
            session.id,
          )
          .one();

      for (const [stale, expected, prepare] of variants) {
        const wanted = prepare?.(built) ?? built;
        expect(store.put(wanted, 1, redaction)).toBe(true);
        expect(inspect().value).toBe(expected(wanted));
        sql.exec(
          `UPDATE session_list SET ${column} = ? WHERE conversation_id = ?`,
          stale,
          session.id,
        );
        expect(inspect().value).toBe(stale);

        if (column !== "row") expect(inspect().row).toBe(JSON.stringify(wanted.row));
        const writes = observeListWrites(sql);

        try {
          expect(store.put(wanted, 1, redaction)).toBe(true);
          expect(writes.rowsWritten()).toBeGreaterThan(0);
          expect(inspect()).toEqual({ value: expected(wanted), row: JSON.stringify(wanted.row) });
        } finally {
          writes.restore();
        }
      }
    });
  },
);

it("preserves build and sweep timestamps on version-only and time-only saves", async () => {
  const session = await seed();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const store = agent["sessionList"];
    const sql = state.storage.sql;
    const { redaction } = await agent["listGlobals"](false);
    const built = (await agent["buildStoredRow"](session.cid))!;

    const stamps = () =>
      sql
        .exec(
          "SELECT built_version, built_at, last_checked_at FROM session_list WHERE conversation_id = ?",
          session.id,
        )
        .one();

    expect(store.put(built, 1, redaction, 100)).toBe(true);
    sql.exec("UPDATE session_list SET last_checked_at = 300 WHERE conversation_id = ?", session.id);
    const original = { built_version: 1, built_at: 100, last_checked_at: 300 };
    expect(stamps()).toEqual(original);
    expect(store.put(built, 2, redaction, 100)).toBe(true);
    expect(stamps(), "only version changed").toEqual(original);
    expect(store.put(built, 1, redaction, 200)).toBe(true);
    expect(stamps(), "only time changed").toEqual(original);
    expect(
      store.put({ ...built, row: { ...built.row, title: "Changed row" } }, 3, redaction, 400),
    ).toBe(true);
    expect(stamps()).toEqual({ built_version: 3, built_at: 400, last_checked_at: 0 });
  });
});

it("reaches and repairs later sweep rows despite repeated unchanged rebuilds of checked rows", async () => {
  const sessions = [await seed("First", 1), await seed("Second", 2), await seed("Third", 3)];

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const store = agent["sessionList"];
    const sql = state.storage.sql;
    const { redaction } = await agent["listGlobals"](false);
    const rows: BuiltSessionRow[] = [];

    for (const [index, session] of sessions.entries()) {
      const built = (await agent["buildStoredRow"](session.cid))!;
      expect(store.put(built, 1, redaction, index + 1)).toBe(true);
      rows.push(built);
    }

    const target = sessions[2]!;
    sql.exec(
      "UPDATE session_list SET row = json_set(row, '$.title', ?) WHERE conversation_id = ?",
      "Wrong stored title",
      target.id,
    );
    const visited: string[] = [];

    const build = async (id: ConversationId) => {
      visited.push(String(id));

      return rows.find((row) => row.conversationId === String(id)) ?? null;
    };

    for (let index = 0; index < rows.length; index++) {
      if (index > 0) {
        const id = sessions[index - 1]!.id;

        const checkedAt = () =>
          sql.exec("SELECT last_checked_at FROM session_list WHERE conversation_id = ?", id).one()
            .last_checked_at;

        const stamp = checkedAt();
        expect(stamp).toBeGreaterThan(0);
        store.markDirty(sessions.slice(0, index).map((session) => session.id));
        await store.rebuildDirty(index + 1, redaction, -1, (cid) => agent["buildStoredRow"](cid));
        expect(checkedAt()).toBe(stamp);
      }

      expect((await store.sweep(1, redaction, build, 1)).checked).toBe(1);
    }

    expect(visited).toEqual(sessions.map(({ id }) => id));
    expect(store.storedRow(target.id)).toBe(JSON.stringify(rows[2]!.row));
  });
});

it.each(["putRebuilt", "adoptLive", "rebuildDirty", "fillSlice"] as const)(
  "%s clears both aliases up to the snapshot and rebuilds a newer mark later",
  async (path) => {
    const session = await seed();

    await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
      const store = agent["sessionList"];
      const sql = state.storage.sql;
      const { redaction } = await agent["listGlobals"](false);
      const actual = (await agent["buildStoredRow"](session.cid))!;
      const alias = "fixture-public-alias";
      const built = { ...actual, row: { ...actual.row, id: alias } };

      const marks = () =>
        sql
          .exec<{ id: string }>("SELECT id FROM session_list_dirty ORDER BY id")
          .toArray()
          .map(({ id }) => id);

      store.adopt(redaction);
      expect(store.put(built, 1, redaction)).toBe(true);
      const writes = observeListWrites(sql);

      try {
        for (const racing of [false, true]) {
          store.markDirty([alias, session.id]);
          const snapshot = store.dirtySnapshot();
          expect(marks()).toEqual([session.id, alias].sort());
          writes.reset();

          const build = vi.fn(async () => {
            if (racing) store.markDirty([alias]);

            return built;
          });

          if (path === "putRebuilt") {
            expect(store.putRebuilt(await build(), 2, redaction, snapshot)).toBe(true);
          } else if (path === "adoptLive") {
            expect(store.adoptLive(redaction, [await build()], false, 2, snapshot)).toBe(true);
          } else if (path === "rebuildDirty") {
            expect(await store.rebuildDirty(2, redaction, 1, build)).toBe(1);
          } else {
            expect(await store.fillSlice(10, 2, redaction, build)).toBe(true);
          }

          expect(build).toHaveBeenCalledTimes(1);
          expect(marks()).toEqual(racing ? [alias] : []);
          expect(writes.rowsWritten()).toBe(0);
        }

        const changed = { ...built, row: { ...built.row, title: "Built after the newer mark" } };
        const rebuild = vi.fn(async () => changed);
        expect(await store.rebuildDirty(3, redaction, -1, rebuild)).toBe(1);
        expect(rebuild).toHaveBeenCalledExactlyOnceWith(session.cid);
        expect(marks()).toEqual([]);
        expect(store.storedRow(session.id)).toBe(JSON.stringify(changed.row));
      } finally {
        writes.restore();
      }
    });
  },
);

it("finishes filling when all rows are unchanged and refuses an old redaction", async () => {
  const sessions = [await seed("First"), await seed("Second", 2)];

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const store = agent["sessionList"];
    const { redaction } = await agent["listGlobals"](false);
    const rows: BuiltSessionRow[] = [];

    for (const session of sessions) rows.push((await agent["buildStoredRow"](session.cid))!);

    store.adopt(redaction);
    expect(store.putAll(rows, 1, redaction)).toBe(2);
    const nextRedaction = "fixture-next-redaction";
    expect(store.adopt(nextRedaction)).toBe(false);
    expect(store.dirtyCount()).toBe(2);

    const build = vi.fn(
      async (id: ConversationId) => rows.find((row) => row.conversationId === String(id)) ?? null,
    );

    const writes = observeListWrites(state.storage.sql);

    try {
      expect(store.put(rows[0]!, 2, redaction)).toBe(false);
      expect(store.ready(nextRedaction)).toBe(false);
      expect(await store.fill(nextRedaction, () => 2, build)).toBe(true);
      expect(build).toHaveBeenCalledTimes(2);
      expect(store.dirtyCount()).toBe(0);
      expect(store.ready(nextRedaction)).toBe(true);
      expect(writes.rowsWritten()).toBe(0);
    } finally {
      writes.restore();
    }
  });
});

it("writes only rows whose stored text changes after a secret change", async () => {
  const secret = "fixture-only-opaque-credential";
  const masked = await seed(`Check ${secret}`);
  const plain = await seed("Plain fixture", 2);

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const sql = state.storage.sql;
    const store = agent["sessionList"];
    const initial = await agent["listGlobals"](false);
    store.adopt(initial.redaction);

    const rows = [
      (await agent["buildStoredRow"](masked.cid))!,
      (await agent["buildStoredRow"](plain.cid))!,
    ];

    expect(store.putAll(rows, 1, initial.redaction)).toBe(2);

    const persisted = () =>
      sql
        .exec<{ conversation_id: string; built_version: number; row: string }>(
          "SELECT * FROM session_list ORDER BY conversation_id",
        )
        .toArray();

    const before = persisted();
    expect(before).toHaveLength(2);
    expect(store.storedRow(masked.id)).toContain(secret);
    const writes = observeListWrites(sql);

    try {
      await Effect.runPromise(
        agent["credentials"].put("anthropic", { type: "api_key", key: secret }),
      );
      const globals = await agent["listGlobals"](false);
      expect(globals.redaction).not.toBe(initial.redaction);
      store.adopt(globals.redaction);
      expect(
        await store.fill(
          globals.redaction,
          () => 2,
          agent["rowBuilder"](await agent["beginPass"](globals)),
        ),
      ).toBe(true);
      expect(persisted()).toHaveLength(2);
      expect(
        persisted()
          .filter((row) => row.built_version === 2)
          .map((row) => row.conversation_id),
      ).toEqual([masked.id]);
      expect(persisted().find((row) => row.conversation_id === plain.id)).toEqual(
        before.find((row) => row.conversation_id === plain.id),
      );
      expect(store.storedRow(masked.id)).toContain("Check [redacted]");
      expect(store.storedRow(masked.id)).not.toContain(secret);
      expect(writes.writingStatements()).toBe(1);
    } finally {
      writes.restore();
    }
  });
});

it("takes and resets save counts without touching durable storage", async () => {
  const first = await seed();
  const second = await seed("Second", 2);

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const store = agent["sessionList"];
    const { redaction } = await agent["listGlobals"](false);
    const one = (await agent["buildStoredRow"](first.cid))!;
    const two = (await agent["buildStoredRow"](second.cid))!;
    store.adopt(redaction);
    expect(store.put(one, 1, redaction)).toBe(true);
    expect(store.putAll([one, two], 2, redaction)).toBe(2);
    expect(store.put({ ...one, row: { ...one.row, title: "Updated first" } }, 3, redaction)).toBe(
      true,
    );
    expect(store.put(one, 4, "fixture-stale-redaction")).toBe(false);
    const storage = state.storage;

    const spies = [
      vi.spyOn(storage.sql, "exec"),
      vi.spyOn(storage, "put"),
      vi.spyOn(storage, "delete"),
      vi.spyOn(storage.kv, "put"),
      vi.spyOn(storage.kv, "delete"),
    ];

    try {
      expect(store.takeSaveCounts()).toEqual({ saved: 3, skipped: 1 });
      expect(store.takeSaveCounts()).toEqual({ saved: 0, skipped: 0 });

      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

it("logs exact maintenance save summaries only for passes with save attempts", async () => {
  const session = await seed();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const store = agent["sessionList"];
    const globals = await agent["listGlobals"](false);
    const { redaction } = globals;
    const built = (await agent["buildStoredRow"](session.cid))!;
    store.adopt(redaction);
    expect(store.put(built, 1, redaction)).toBe(true);
    store.takeSaveCounts();
    store.markDirty([session.id]);
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const writes = observeListWrites(state.storage.sql);
    const event = "session_list_saves";
    const summaries = () => info.mock.calls.filter(([name]) => name === event);

    try {
      await agent["sessionListMaintenance"](redaction, globals);
      expect(store.ready(redaction)).toBe(true);
      expect(summaries()).toEqual([[event, { event, saved: 0, skipped: 1 }]]);
      expect(writes.rowsWritten()).toBe(0);
      state.storage.sql.exec(
        "UPDATE session_list SET row = json_set(row, '$.title', ?) WHERE conversation_id = ?",
        "Wrong stored title",
        session.id,
      );
      info.mockClear();
      await agent["sessionListMaintenance"](redaction, globals);
      expect(store.storedRow(session.id)).toBe(JSON.stringify(built.row));
      expect(summaries()).toEqual([[event, { event, saved: 1, skipped: 0 }]]);
      info.mockClear();
      await agent["sessionListMaintenance"](redaction, globals);
      expect(summaries()).toEqual([]);
    } finally {
      info.mockRestore();
      writes.restore();
    }
  });
});

it("logs only bounded adoption reasons, prior readiness and fingerprint reuse", async () => {
  const session = await seed();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const store = agent["sessionList"];
    const storage = state.storage;
    const a = "fixture-fingerprint-a";
    const b = "fixture-fingerprint-b";

    const ageRowVersion = () =>
      storage.sql.exec(
        "UPDATE session_list_meta SET value = ? WHERE key = 'row-shape'",
        String(ROW_VERSION - 1),
      );

    const built = (await agent["buildStoredRow"](session.cid))!;
    const event = "session_list_not_ready";
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const adoption = () => info.mock.calls.filter(([name]) => name === event);

    const check = (
      fingerprint: string,
      reasons: string[],
      wasReady: boolean,
      returned: boolean,
    ) => {
      info.mockClear();
      const exec = vi.spyOn(storage.sql, "exec");

      const spies = [
        vi.spyOn(storage, "put"),
        vi.spyOn(storage, "delete"),
        vi.spyOn(storage.kv, "put"),
        vi.spyOn(storage.kv, "delete"),
      ];

      try {
        expect(store.adopt(fingerprint)).toBe(false);
        const calls = adoption();
        expect(calls).toEqual([
          [event, { event, reasons: expect.arrayContaining(reasons), wasReady, returned }],
        ]);
        expect(calls[0]?.[1].reasons).toHaveLength(reasons.length);

        for (const spy of spies) expect(spy).not.toHaveBeenCalled();

        const mutations = exec.mock.calls.filter(
          (_, index) => (exec.mock.results[index]?.value?.rowsWritten ?? 0) > 0,
        );

        for (const [query, key] of mutations) {
          if (/^INSERT INTO session_list_meta\b/i.test(query.trim())) {
            expect(["row-shape", "redaction", "dirty-mark"]).toContain(key);
          } else {
            expect(query.trim()).toMatch(
              /^(?:DELETE FROM session_list_meta|INSERT INTO session_list_dirty)\b/i,
            );

            if (/^DELETE/i.test(query.trim())) expect(key).toBe("filled");
          }
        }
      } finally {
        exec.mockRestore();

        for (const spy of spies) spy.mockRestore();
      }
    };

    try {
      expect(store.adopt(a)).toBe(false);
      expect(store.put(built, 1, a)).toBe(true);
      expect(store.adopt(a)).toBe(false);
      expect(adoption()).toEqual([]);
      store.setFilled();
      check(b, ["redaction"], true, false);
      ageRowVersion();
      check(b, ["row_shape"], false, true);
      store.setFilled();
      ageRowVersion();
      check(a, ["row_shape", "redaction"], true, true);
      info.mockClear();
      expect(store.adopt(a)).toBe(false);
      expect(adoption()).toEqual([]);
    } finally {
      info.mockRestore();
    }
  });
});

it("remembers the persisted redaction and only the 32 most recently seen fingerprints", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), (agent, state) => {
    const a = "fixture-redaction-a";
    const b = "fixture-redaction-b";
    agent["sessionList"].adopt(a);
    const storage = state.storage;

    const reopened = new SessionListStore(storage.sql, {
      storage,
      now: () => Date.now(),
      build: async () => null,
      conversations: async () => ({ ids: [] }),
    });

    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const event = "session_list_not_ready";

    const check = (fingerprint: string, returned: boolean) => {
      info.mockClear();
      expect(reopened.adopt(fingerprint)).toBe(false);
      expect(info.mock.calls.filter(([name]) => name === event)).toEqual([
        [event, { event, reasons: ["redaction"], wasReady: false, returned }],
      ]);
    };

    try {
      check(b, false);
      check(a, true);
      check(b, true);

      for (let index = 0; index < 30; index++) check(`fixture-other-${index}`, false);
      check(a, true);
      check("fixture-one-more", false);
      check(b, false);
      check(a, true);
    } finally {
      info.mockRestore();
    }
  });
});

it("reports only attempts in committed batches when a later batch rolls back", async () => {
  const first = await seed();
  const second = await seed("Second", 2);
  const third = await seed("Third", 3);

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const store = agent["sessionList"];
    const { redaction } = await agent["listGlobals"](false);
    const one = (await agent["buildStoredRow"](first.cid))!;
    const two = (await agent["buildStoredRow"](second.cid))!;
    const three = (await agent["buildStoredRow"](third.cid))!;
    const collision = { ...three, row: { ...three.row, id: one.row.id } };
    const sql = state.storage.sql;
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const event = "session_list_saves";
    const original = agent["sweepTask"];
    sql.exec("CREATE UNIQUE INDEX fixture_unique_public ON session_list (public_id)");
    store.adopt(redaction);
    store.setFilled();
    agent["sweepTask"] = async () => {
      store.putAll([...Array.from({ length: 51 }, () => one), two, collision], 1, redaction);
    };

    try {
      await expect(agent["sessionListMaintenance"](redaction)).rejects.toThrow(/unique/i);
      expect(store.size()).toBe(1);
      expect(store.storedRow(first.id)).toBe(JSON.stringify(one.row));
      expect(store.storedRow(second.id)).toBeUndefined();
      expect(store.storedRow(third.id)).toBeUndefined();
      expect(info.mock.calls.filter(([name]) => name === event)).toEqual([
        [event, { event, saved: 1, skipped: 49 }],
      ]);
      expect(store.takeSaveCounts()).toEqual({ saved: 0, skipped: 0 });
    } finally {
      agent["sweepTask"] = original;
      info.mockRestore();
      sql.exec("DROP INDEX fixture_unique_public");
    }
  });
});

it("reports combined attempts when a list read overlaps maintenance and throws", async () => {
  const session = await seed();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const globals = await agent["listGlobals"](false);
    const store = agent["sessionList"];
    const built = (await agent["buildStoredRow"](session.cid))!;
    const setting = agent["env"].DOLLY_TEST;
    agent["env"].DOLLY_TEST = "0";
    store.adopt(globals.redaction);
    store.setFilled();
    const event = "session_list_saves";
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const failure = new Error("Fixture failure after saving");
    const originalLive = agent["liveSessions"];
    const originalSweep = agent["sweepTask"];
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    agent["liveSessions"] = async () => {
      store.put(built, 1, globals.redaction);
      started.resolve();
      await release.promise;
      store.put(built, 2, globals.redaction);
      throw failure;
    };

    agent["sweepTask"] = async () => {
      await started.promise;
      store.put(built, 3, globals.redaction);
      release.resolve();
    };

    try {
      const read = expect(agent["buildSessions"]("all", undefined, true)).rejects.toBe(failure);
      await Promise.all([read, agent["sessionListMaintenance"](globals.redaction, globals)]);
      expect(store.storedRow(session.id)).toBe(JSON.stringify(built.row));
      const calls = info.mock.calls.filter(([name]) => name === event);
      let saves = 0;
      let skips = 0;

      for (const call of calls) {
        const [, { saved, skipped }] = call;
        expect(call).toEqual([event, { event, saved, skipped }]);
        expect(saved + skipped).toBeGreaterThan(0);
        saves += saved;
        skips += skipped;
      }

      expect({ saved: saves, skipped: skips }).toEqual({ saved: 1, skipped: 2 });
      expect(store.takeSaveCounts()).toEqual({ saved: 0, skipped: 0 });
    } finally {
      release.resolve();
      agent["liveSessions"] = originalLive;
      agent["sweepTask"] = originalSweep;
      agent["env"].DOLLY_TEST = setting;
      info.mockRestore();
    }
  });
});
