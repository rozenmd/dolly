import { env } from "cloudflare:workers";
import { reset, runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { beforeEach, expect, it } from "vite-plus/test";
import type { SavedSession, SessionScope } from "../src/session-contracts";
import {
  RemoteFacts,
  REMOTE_FACTS_PREFIX,
  remoteFactsKey,
  remoteParentKey,
  remoteRows,
  type SessionFacts,
} from "../src/session-facts";
import { assembleServed } from "../src/session-list-store";
import type { BuiltSessionRow } from "../src/session-list";
import { ConversationWorkspace, workspaceConfig } from "../src/workspace";
import { signIn } from "./session";

/**
 * The stored list path with sessions that run in their own Durable Object: one build must cost
 * what the scope shows, not what the `remote-facts:` prefix has accumulated.
 *
 * The rows meter below is the one `agent-rows-read.test.ts` uses: every statement goes through
 * `ctx.storage.sql.exec`, whose cursor reports the rows it read, and key-value `list`/`get` calls
 * are billed too but have no counter here (the numbers are a lower bound).
 */

type Meter = { rowsRead: number; statements: number };

let sink: Meter | undefined;

type SqlCursor = ReturnType<DurableObjectStorage["sql"]["exec"]>;

type SqlProto = { exec: (this: SqlStorage, query: string, ...params: never[]) => SqlCursor };

type SqlRow = Record<string, SqlStorageValue>;

let patched = false;

class CountedCursor<Row extends SqlRow> implements SqlStorageCursor<Row> {
  private counted = 0;

  constructor(
    private readonly inner: SqlStorageCursor<Row>,
    private readonly target: Meter,
  ) {
    this.settle();
  }

  get columnNames(): string[] {
    return this.inner.columnNames;
  }

  get rowsRead(): number {
    this.settle();

    return this.inner.rowsRead;
  }

  get rowsWritten(): number {
    this.settle();

    return this.inner.rowsWritten;
  }

  next(): IteratorResult<Row, undefined> {
    const step = this.inner.next();

    this.settle();

    return step;
  }

  toArray(): Row[] {
    const rows = this.inner.toArray();

    this.settle();

    return rows;
  }

  one(): Row {
    const row = this.inner.one();

    this.settle();

    return row;
  }

  raw<U extends SqlStorageValue[]>(): IterableIterator<U> {
    return this.counting(this.inner.raw<U>());
  }

  [Symbol.iterator](): IterableIterator<Row> {
    return this.counting(this.inner[Symbol.iterator]());
  }

  private *counting<Value>(iterator: Iterator<Value>): IterableIterator<Value> {
    for (;;) {
      const step = iterator.next();

      this.settle();

      if (step.done) return;

      yield step.value;
    }
  }

  private settle() {
    const read = this.inner.rowsRead - this.counted;

    if (read <= 0) return;

    this.target.rowsRead += read;
    this.counted = this.inner.rowsRead;
  }
}

function instrument(sql: SqlStorage) {
  if (patched) return;

  // SAFETY: the runtime's `SqlStorage` is the class this instance was built from, and the test
  // replaces its `exec` to count the cursor's reads.
  const proto = Object.getPrototypeOf(sql) as SqlProto;
  const exec = proto.exec;

  Object.defineProperty(proto, "exec", {
    configurable: true,
    writable: true,
    value(this: SqlStorage, query: string, ...params: never[]) {
      const cursor = exec.call(this, query, ...params);
      const target = sink;

      if (!target) return cursor;

      target.statements++;

      // SAFETY: a cursor over the row type the caller asked for; counting only wraps its reads.
      return new CountedCursor(cursor, target) as SqlCursor;
    },
  });
  patched = true;
}

type Measured = Meter & { ms: number };

async function measure<T>(run: () => Promise<T>): Promise<Measured> {
  const before: Meter = { rowsRead: 0, statements: 0 };
  const started = performance.now();

  sink = before;

  try {
    await run();
  } finally {
    sink = undefined;
  }

  return { ...before, ms: performance.now() - started };
}

const LOCAL_ROWS = 1_000;

const row = (id: string): SavedSession => ({
  id,
  model: "example",
  title: `Session ${id}`,
  repository: "",
  updatedAt: 1,
});

/** The optional fields a production row usually carries, so a parse is a realistic one. */
const details = (index: number) => ({
  promptedAt: 9_000 + index,
  workspaceId: `workspace-${index % 40}`,
});

/** One remote session's facts, as its own object pushes them. */
function facts(
  publicId: string,
  seq: number,
  state: {
    updatedAt?: number;
    running?: boolean;
    activity?: string;
    row?: Partial<SavedSession>;
  } = {},
): SessionFacts {
  return {
    publicId,
    seq,
    row: {
      ...row(publicId),
      updatedAt: state.updatedAt ?? 1,
      ...state.row,
    },
    running: state.running ?? false,
    ...(state.activity !== undefined && { activity: state.activity }),
    at: 1,
  };
}

/**
 * 1,000 stored local rows, shaped like a served list: a fifth archived, an eighth automatic
 * reviews, the rest active work, each with its own workspace.
 */
function localRows(): BuiltSessionRow[] {
  return Array.from({ length: LOCAL_ROWS }, (_, index) => {
    const review = index % 8 === 0;
    const archived = !review && index % 5 === 0;
    const id = `local-${String(index).padStart(4, "0")}`;

    return {
      conversationId: String(index + 1),
      row: {
        ...row(id),
        ...details(index),
        title: `Local session ${index}`,
        updatedAt: 10_000 + index,
        ...(archived && { archived: true }),
      },
      review,
      pinned: false,
      workspaceId: `workspace-${index % 40}`,
    };
  });
}

/** `count` remote sessions, mixed scopes, each homed under a local row. */
function remoteFacts(count: number): SessionFacts[] {
  return Array.from({ length: count }, (_, index) => {
    const id = `remote-${String(index).padStart(4, "0")}`;
    const review = index % 10 === 0;
    const archived = !review && index % 3 === 0;

    return {
      publicId: id,
      seq: 1,
      row: {
        ...row(id),
        ...details(index),
        title: `Remote session ${index}`,
        updatedAt: 20_000 + index,
        ...(archived && { archived: true }),
        ...(review && { automation: "review" }),
      },
      running: false,
      at: 1,
    };
  });
}

async function clearRemote(storage: DurableObjectStorage) {
  const keys = await storage.list({ prefix: REMOTE_FACTS_PREFIX });
  const all = [...keys.keys()];

  for (let offset = 0; offset < all.length; offset += 100)
    await storage.delete(all.slice(offset, offset + 100));

  const parents = await storage.list({ prefix: "child-parent:" });
  const parentKeys = [...parents.keys()];

  for (let offset = 0; offset < parentKeys.length; offset += 100)
    await storage.delete(parentKeys.slice(offset, offset + 100));
}

async function seedRemote(storage: DurableObjectStorage, facts: readonly SessionFacts[]) {
  for (let offset = 0; offset < facts.length; offset += 100) {
    const batch = facts.slice(offset, offset + 100);
    const entries: Record<string, SessionFacts | string> = {};

    for (const [index, fact] of batch.entries()) {
      entries[remoteFactsKey(fact.publicId)] = fact;
      entries[remoteParentKey(fact.publicId)] = `local-${String(
        (offset + index) % LOCAL_ROWS,
      ).padStart(4, "0")}`;
    }

    await storage.put(entries);
  }
}

beforeEach(async () => {
  await reset();
  await signIn();
});

type Line = {
  remote: number;
  scope: SessionScope | string;
  rows: number;
  remoteRows: number;
  coldMs: number;
  pushMs: number;
  rowsRead: number;
  statements: number;
  readMs: number;
  assembleMs: number;
};

const median = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >>> 1] ?? 0;

/** Builds one measurement repeats: the runtime clock ticks in whole milliseconds. */
const BUILD_REPEATS = 100;
const PUSH_RUNS = 2_000;

it("serves a stored scope in proportion to the remote rows it shows", async () => {
  const lines: Line[] = [];

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    instrument(state.storage.sql);

    const globals = await agent["listGlobals"]();

    agent["sessionList"].adopt(globals.redaction);
    agent["sessionList"].putAll(localRows(), agent["sessionsVersion"], globals.redaction);
    agent["sessionList"].setFilled();

    for (const count of [1, 100, 1_000]) {
      const seeded = remoteFacts(count);

      await clearRemote(state.storage);
      await seedRemote(state.storage, seeded);

      // A cold isolate: the first view lists the prefix and fills the parents.
      const remote = new RemoteFacts(state.storage);
      const cold: number[] = [];

      for (let run = 0; run < 3; run++) {
        const fresh = new RemoteFacts(state.storage);

        cold.push((await measure(() => fresh.view(true))).ms);
      }

      const view = await remote.view(true);

      // What `Agent.remoteSessionFacts` does per build: resolve every parent through its cached
      // map (an in-memory step `src/agent.ts` owns, so it is equal before and after).
      const scoped = async (scope: SessionScope) => {
        const parents = new Map<string, string>();

        for (const [publicId, parent] of view?.parents ?? [])
          parents.set(publicId, await Promise.resolve(parent));

        return agent["sessionList"].serve(scope, { facts: view?.facts ?? [], parents });
      };

      // The two halves of a stored build, each repeated: the store's scope read and remote merge,
      // then the assembly of the stored rows with the remote rows the scope shows.
      const read = async (scope: SessionScope) =>
        measure(async () => {
          for (let run = 0; run < BUILD_REPEATS; run++) await scoped(scope);
        });

      const assemble = async (scope: SessionScope) => {
        const served = await scoped(scope);

        return measure(async () => {
          for (let run = 0; run < BUILD_REPEATS; run++) assembleServed(served);
        });
      };

      // Warm the scope lists the way a served sidebar has them, so the push measurement includes
      // the splice a running session's activity push pays on a live list.
      await scoped("all");
      await scoped("active");

      // A session pushes while it runs (about every two seconds): folding an activity-only push
      // into the cache must not throw the list away or move the row.
      const pushes: number[] = [];

      for (let run = 0; run < 3; run++) {
        pushes.push(
          (
            await measure(async () => {
              for (let index = 0; index < PUSH_RUNS; index++) {
                const base = seeded[index % seeded.length]!;

                remote.remember({
                  ...base,
                  seq: 2 + run * PUSH_RUNS + index,
                  running: true,
                  activity: "Working",
                });
                await remote.view(true);
              }
            })
          ).ms,
        );
      }

      for (const scope of ["all", "active"] as const) {
        const readMeasured = await read(scope);
        const assembleMeasured = await assemble(scope);
        const served = await scoped(scope);
        const rows = assembleServed(served);

        lines.push({
          remote: count,
          scope,
          rows: rows.length,
          remoteRows: served.remote?.length ?? 0,
          coldMs: median(cold),
          pushMs: median(pushes),
          rowsRead: readMeasured.rowsRead / BUILD_REPEATS,
          statements: readMeasured.statements / BUILD_REPEATS,
          readMs: readMeasured.ms / BUILD_REPEATS,
          assembleMs: assembleMeasured.ms / BUILD_REPEATS,
        });
      }

      expect(view?.facts).toHaveLength(count);
    }

    // The bound at its clearest: 1,000 archived remote sessions, none of which the active scope
    // shows. Before the per-scope cache, every build built all 1,000 remote rows to filter them
    // out; now the build builds none of them.
    await clearRemote(state.storage);

    const archived = remoteFacts(1_000).map((fact) => ({
      ...fact,
      row: { ...fact.row, archived: true, automation: undefined },
    }));

    await seedRemote(state.storage, archived);

    const paused = new RemoteFacts(state.storage);
    const pausedView = await paused.view(true);

    const scoped = async () => {
      const parents = new Map<string, string>();

      for (const [publicId, parent] of pausedView?.parents ?? [])
        parents.set(publicId, await Promise.resolve(parent));

      return agent["sessionList"].serve("active", { facts: pausedView?.facts ?? [], parents });
    };

    const readPaused = await measure(async () => {
      for (let run = 0; run < BUILD_REPEATS; run++) await scoped();
    });

    const servedPaused = await scoped();

    const assemblePaused = await measure(async () => {
      for (let run = 0; run < BUILD_REPEATS; run++) assembleServed(servedPaused);
    });

    expect(servedPaused.remote).toBeUndefined();

    lines.push({
      remote: 1_000,
      scope: "active (1,000 archived)",
      rows: assembleServed(servedPaused).length,
      remoteRows: 0,
      coldMs: 0,
      pushMs: 0,
      rowsRead: readPaused.rowsRead / BUILD_REPEATS,
      statements: readPaused.statements / BUILD_REPEATS,
      readMs: readPaused.ms / BUILD_REPEATS,
      assembleMs: assemblePaused.ms / BUILD_REPEATS,
    });

    // The local table is what the scope reads: a remote session adds no SQL read of its own.
    for (const scope of ["all", "active"] as const) {
      const totals = lines.flatMap((line) => (line.scope === scope ? [line.rowsRead] : []));

      expect(new Set(totals).size, scope).toBe(1);
    }
  });

  console.log(
    "local Miniflare, 1,000 stored local rows\n" +
      lines
        .map(
          (line) =>
            `${String(line.remote).padStart(4)} remote, ${line.scope.padEnd(6)}: rows=${line.rows} ` +
            `remoteRows=${line.remoteRows} sqlRowsRead=${line.rowsRead} statements=${line.statements} ` +
            `readMs=${line.readMs.toFixed(2)} assembleMs=${line.assembleMs.toFixed(2)} ` +
            `coldMs=${line.coldMs.toFixed(2)} pushTotalMs(${PUSH_RUNS})=${line.pushMs.toFixed(2)}`,
        )
        .join("\n"),
  );

  expect(lines.length).toBe(7);
}, 300_000);

/** A real local session with a transcript, as the list's stored rows and a live build read it. */
async function seedSession(prompt: string, at: number) {
  return runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const conversation = await agent["harness"].commit(async (tx) => {
      const created = await tx.createConversation({ ownership: { kind: "ownerless" } });

      await tx.appendEntry(created.id, {
        kind: "pi.input",
        model: [{ role: "user", content: prompt, timestamp: at }],
      });

      (await tx.doc(ConversationWorkspace, created.id)).config = workspaceConfig(
        { repository: "octo/app", ref: "main" },
        String(created.id),
      );

      return created;
    }, BACKGROUND_CONTEXT);

    return { id: String(conversation.id), cid: conversation.id };
  });
}

it("builds only the rows the scope shows and folds a push in place", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const paused = facts("paused", 1, { updatedAt: 40, row: { archived: true } });

    const review = {
      ...facts("review", 1, { updatedAt: 30 }),
      row: { ...row("review"), automation: "review" },
    };

    const active = facts("active", 1, { updatedAt: 20 });

    await state.storage.put({
      [remoteFactsKey(paused.publicId)]: paused,
      [remoteFactsKey(review.publicId)]: review,
      [remoteFactsKey(active.publicId)]: active,
      [remoteParentKey(active.publicId)]: "local-parent",
    });

    const remote = new RemoteFacts(state.storage);
    const view = await remote.view(true);

    // The facts array is one object per view: the per-scope lists hang off it, not off a rebuild.
    const factsArray = view?.facts;

    expect(remoteRows(view, { scope: "active" }).rows.map(({ id }) => id)).toEqual(["active"]);

    // The edge of the shown row and of no remote session the scope leaves out.
    expect([...remoteRows(view, { scope: "active" }).lineage.keys()]).toEqual(["active"]);
    expect(remoteRows(view, { scope: "archived" }).rows.map(({ id }) => id)).toEqual(["paused"]);
    expect(remoteRows(view, { scope: "reviews" }).rows.map(({ id }) => id)).toEqual(["review"]);

    // A push moves a row between scopes in place: no view is rebuilt for the next build.
    remote.remember({ ...paused, seq: 2, row: { ...paused.row, archived: false } });

    expect(view?.facts).toBe(factsArray);
    expect(remoteRows(view, { scope: "active" }).rows.map(({ id }) => id)).toEqual([
      "paused",
      "active",
    ]);
    expect(remoteRows(view, { scope: "archived" }).rows).toEqual([]);

    // An activity-only push keeps the row's slot: its `updatedAt` did not move.
    remote.remember({ ...active, seq: 2, running: true, activity: "Working" });

    expect(remoteRows(view, { scope: "active" }).rows.map(({ id }) => id)).toEqual([
      "paused",
      "active",
    ]);

    // A session's first push waits for the next build: this view already copied the parents it
    // resolves, so it must not list a row whose edge that copy cannot hold. The next view folds it
    // in, in a new generation, and every build after it sees the row where its time orders it.
    const late = facts("late", 1, { updatedAt: 50 });

    remote.remember(late);

    expect(remoteRows(view, { scope: "active" }).rows.map(({ id }) => id)).toEqual([
      "paused",
      "active",
    ]);
    expect(view?.facts).toBe(factsArray);

    const next = await remote.view(true);

    expect(next?.facts).not.toBe(factsArray);
    expect(remoteRows(next, { scope: "active" }).rows.map(({ id }) => id)).toEqual([
      "late",
      "paused",
      "active",
    ]);
  });
});

it("lists every page of old archived remote sessions under all and archived", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const older = Array.from({ length: 5 }, (_, index) =>
      facts(`old-${index}`, 1, { updatedAt: index, row: { archived: true } }),
    );

    for (const fact of older) await state.storage.put(remoteFactsKey(fact.publicId), fact);

    // Two keys a page: the cold read pages through all of them (nothing is bounded away).
    const remote = new RemoteFacts(state.storage, 2);
    const view = await remote.view(true);

    expect(view?.facts).toHaveLength(older.length);
    expect(remoteRows(view, { scope: "all" }).rows.map(({ id }) => id)).toEqual([
      "old-4",
      "old-3",
      "old-2",
      "old-1",
      "old-0",
    ]);
    expect(remoteRows(view, { scope: "archived" }).rows).toHaveLength(5);
    expect(remoteRows(view, { scope: "active" }).rows).toEqual([]);
  });
});

it("serves the stored list with remote rows exactly as a live build does", async () => {
  const parent = await seedSession("Parent prompt", 10);

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    // owner knows a home and a remote child of the parent above: the child joins the parent's
    // workspace and nests under its sidebar row, on both paths.
    await state.storage.put({
      [remoteFactsKey("child")]: facts("child", 1, {
        updatedAt: 20,
        running: true,
        activity: "Reading",
      }),
      [remoteParentKey("child")]: parent.id,
    });

    agent["homesRecorded"] = true;
    agent["remoteFacts"].resetForTests();

    const globals = await agent["listGlobals"]();
    const live = await agent["liveSessions"]("all", undefined, globals);
    const stored = await agent["storedSessions"]("all", undefined, globals);

    expect(stored.path).toBe("stored");
    expect(stored.sessions).toEqual(live.sessions);

    const child = stored.sessions.find(({ id }) => id === "child");

    expect(child?.parentId).toBe(parent.id);
    expect(child?.workspaceId).toBe(parent.id);
    expect(child?.running).toBe(true);
    expect(child?.activity).toBe("Reading");
  });
});
