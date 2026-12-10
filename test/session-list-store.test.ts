import { env } from "cloudflare:workers";
import { reset, runInDurableObject, SELF, abortAllDurableObjects } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { LiveDoc, type ConversationId } from "@earendil-works/pi-durable";
import { Effect } from "effect";
import { GitHubThreads } from "../src/github-inbox";
import { DIRTY_LIMIT } from "../src/session-list-store";
import { sessionMetadataKey, type SessionMetadata } from "../src/model-defaults";
import type { SavedSession, SessionScope } from "../src/session-contracts";
import { ConversationWorkspace, workspaceConfig } from "../src/workspace";
import { headers, signIn } from "./session";

beforeEach(async () => {
  await reset();
  await signIn();
});

afterEach(() => vi.restoreAllMocks());

/** A conversation with one prompt, as history discovery sees it. */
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

/**
 * The production serve path (the stored rows) beside a live build of the same scope, inside the
 * real Agent Durable Object. `DOLLY_TEST=1` makes an HTTP list verify the two, but a test that
 * compares them directly covers the path a production request takes without a live build.
 */
async function compare(scope: SessionScope) {
  return runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const globals = await agent["listGlobals"]();

    // A full live build first: it is what fills the table after a deploy.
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

  // The next serve rebuilds it before reading, so a dirty row is never served.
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
  // Storage holds the redacted row, not the live document.
  expect(JSON.parse(served.stored!)).toMatchObject({ id: session.id, archived: true });
});

it("heals a row a writer never marked, by field name, in the sweep after a list", async () => {
  const session = await seed();
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const globals = await agent["listGlobals"]();

    await agent["liveSessions"]("all", undefined, globals);

    // A writer that bypasses sessionsChanged: the table cannot know, so the sweep must find it.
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

  // A row exists, built from a reader that has seen nothing since.
  await list();

  const raced = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const globals = await agent["listGlobals"]();
    const original = agent["buildStoredRow"].bind(agent);
    let release!: () => void;
    let entered!: () => void;
    const building = new Promise<void>((resolve) => (entered = resolve));
    const gate = new Promise<void>((resolve) => (release = resolve));

    // Hold the row's build open, so a newer write lands while it is in flight.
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

  // The request saw the newer mark and fell back to a live build of the scope, so the row served
  // is current and the mark is covered by that build.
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

  // Half the sessions archived, written without a writer so their rows keep the old choice.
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

    // A global writer marks every stored row: more than one request may rebuild itself.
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

  // One request rebuilt no stored row: it served the live build, which stored what it built. The
  // rows outside the scope keep their marks for the background drain.
  expect(served.builds).toBeLessThanOrEqual(DIRTY_LIMIT);
  expect(served.rows).toEqual(served.live);
  expect(served.rows).toHaveLength(30);
  expect(served.after).toBe(30);
  expect(ids).toHaveLength(60);

  // The next request drains the rest (at or under the limit) and serves them from the table.
  const drained = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const globals = await agent["listGlobals"]();
    const { sessions: rows } = await agent["storedSessions"]("all", undefined, globals);

    return { rows, dirty: agent["sessionList"].dirtyCount() };
  });

  expect(drained.dirty).toBe(0);
  expect(drained.rows).toHaveLength(60);

  // Above the limit the background pass rebuilds in slices instead, so each response makes
  // bounded progress and none of them pays for the whole table.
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

    // What a secret or row-version change does: every row is stale, and the fill that follows
    // has no new conversations to add.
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
    let first = true;

    const complete = await agent["sessionList"].fillSlice(
      10,
      agent["sessionsVersion"],
      globals.redaction,
      async (id) => {
        if (first) {
          first = false;
          agent["sessionList"].adopt("newer-generation");
        }

        return original(id, pass);
      },
      1_000,
    );

    return {
      complete,
      cursor: await state.storage.get("session-list:fill-cursor"),
      rows: agent["sessionList"].size(),
    };
  });

  expect(result.complete).toBe(false);
  expect(result.cursor).toBeUndefined();
  expect(result.rows).toBe(0);
  expect(session.id).toBeTruthy();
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

    // Half archived, through storage: the writers that would mark rows dirty never run.
    for (const id of ids.slice(0, 60))
      await state.storage.put(sessionMetadataKey(id), { archived: true });
  });

  const filled = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const globals = await agent["listGlobals"]();

    // A scoped request builds (and stores) only its own rows.
    await agent["liveSessions"]("active", undefined, globals);
    const scoped = agent["sessionList"].size();

    // The background fill completes the table and marks it current.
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

  // And the served rows are the live build's, for every scope.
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

  // Through the credential writer, as connecting a subscription stores one: that is what drops
  // owner's in-memory redaction list (redaction-secrets.ts).
  await runInDurableObject(env.AGENT.getByName("owner"), (agent) =>
    Effect.runPromise(agent["credentials"].put("anthropic", { type: "api_key", key })),
  );

  // A title saved before the secret, and a row built from it, are both redacted again.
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

    // The live build raced creation and stored the canonical ID as the row's public ID.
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

      // One initial request's live build, then a row-shape adoption leaves every stored row
      // dirty. From here the alarm drives the table; no list request is made until the end.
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

      // A writer marks a row after the scan's snapshot; its mark is newer than the snapshot and
      // cannot be cleared by this scan.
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

    // A writer marks rows after the full live build took its dirty snapshot.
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

    // 49 marks, two rows whose stored running flag needs clearing. The running scan itself
    // marks one more row, leaving exactly one budget slot at the old (pre-scan) value.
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

    // Every cached PR readiness expires together. Before the bound this marked all 120 rows and
    // sent the next list through the full live fallback.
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
    // Pause a real full build after its row reads and first prompt-time backfill. A narrower
    // build then sees the later archive and no migration while the first reader is suspended.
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
