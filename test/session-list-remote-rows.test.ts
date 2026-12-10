import { env } from "cloudflare:workers";
import { reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, expect, it } from "vite-plus/test";
import type { SavedSession, SessionScope } from "../src/session-contracts";
import {
  RemoteFacts,
  REMOTE_FACTS_PREFIX,
  remoteFactsKey,
  remoteParentKey,
  type SessionFacts,
} from "../src/session-facts";
import { assembleServed } from "../src/session-list-store";
import type { BuiltSessionRow } from "../src/session-list";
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
  private readonly counted = 0;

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
  status: { state: "idle" as const, at: 9_000 + index },
  attention: { at: 9_000 + index, reasons: [] },
  workspaceId: `workspace-${index % 40}`,
});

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
  scope: SessionScope;
  rows: number;
  remoteRows: number;
  coldMs: number;
  pushMs: number;
  rowsRead: number;
  statements: number;
  ms: number;
};

const median = (values: number[]) => [...values].sort((a, b) => a - b)[values.length >>> 1] ?? 0;

/** Builds one measurement repeats: the runtime clock ticks in whole milliseconds. */
const BUILD_REPEATS = 20;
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

      // The whole build the list runs: `Agent.remoteSessionFacts` resolves every parent through
      // its cached map, then the store serves the scope and `assembleServed` merges it.
      const build = async (scope: SessionScope) =>
        measure(async () => {
          for (let run = 0; run < BUILD_REPEATS; run++) {
            const parents = new Map<string, string>();

            for (const [publicId, parent] of view?.parents ?? [])
              parents.set(publicId, await Promise.resolve(parent));

            const served = agent["sessionList"].serve(scope, {
              facts: view?.facts ?? [],
              parents,
            });

            assembleServed(served);
          }
        });

      // A session pushes while it runs (about every two seconds): folding a push into the cache
      // must not throw the list away for the next build to rebuild.
      const pushes: number[] = [];

      for (let run = 0; run < 3; run++) {
        const seededSeq = seeded[0]!.seq;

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

      console.log(
        "pushes",
        count,
        pushes,
        "seq",
        remote.one(seeded[0]!.publicId, true) && (await remote.one(seeded[0]!.publicId, true))?.seq,
      );

      for (const scope of ["all", "active"] as const) {
        const measured = await build(scope);
        const served = agent["sessionList"].serve(scope, view);
        const rows = assembleServed(served);

        lines.push({
          remote: count,
          scope,
          rows: rows.length,
          remoteRows: served.remote?.length ?? 0,
          coldMs: median(cold),
          pushMs: median(pushes),
          rowsRead: measured.rowsRead / BUILD_REPEATS,
          statements: measured.statements / BUILD_REPEATS,
          ms: measured.ms / BUILD_REPEATS,
        });
      }

      expect(view?.facts).toHaveLength(count);
    }

    // The local table is what the scope reads: a remote session adds no SQL read of its own.
    for (const scope of ["all", "active"] as const) {
      const totals = lines.filter((line) => line.scope === scope).map((line) => line.rowsRead);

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
            `buildMs=${line.ms.toFixed(2)} coldMs=${line.coldMs.toFixed(2)} ` +
            `pushTotalMs(${PUSH_RUNS})=${line.pushMs.toFixed(2)}`,
        )
        .join("\n"),
  );

  expect(lines.length).toBe(6);
}, 300_000);
