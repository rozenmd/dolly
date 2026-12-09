import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc, type ConversationId, type TaskId } from "@earendil-works/pi-durable";
import * as Effect from "effect/Effect";
import { beforeEach, expect, it } from "vite-plus/test";
import type { Agent } from "../src/agent";
import { Anchor, Children, SessionIndex } from "../src/coordination";
import { ConversationWorkspace, workspaceConfig } from "../src/workspace";
import { sessionMetadataKey } from "../src/model-defaults";
import { signIn } from "./session";

/**
 * Rows read per operation, inside the repository's real Agent Durable Object.
 *
 * Every SQL statement the object runs goes through `ctx.storage.sql.exec`, whose cursor reports
 * `rowsRead`, the billed rows read. The prototype is patched once, so the statements an object
 * start runs before the test's callback are counted too.
 *
 * Key-value `get`/`list` are billed as rows as well, and this test does not count them: the
 * runtime exposes no counter for them. The SQL numbers below are therefore a lower bound.
 */

type Meter = {
  /** SQL rows read, as the cursor reports them. */
  rowsRead: number;
  /** SQL rows written, as the cursor reports them (index rows included). */
  rowsWritten: number;
  statements: number;
};

const meter = (): Meter => ({ rowsRead: 0, rowsWritten: 0, statements: 0 });

/** The meter the hooks below add to; `undefined` counts nothing. */
let sink: Meter | undefined;

type SqlCursor = ReturnType<DurableObjectStorage["sql"]["exec"]>;

type SqlProto = { exec: (this: SqlStorage, query: string, ...params: never[]) => SqlCursor };

type SqlRow = Record<string, SqlStorageValue>;

let patched = false;

/** A cursor that adds the rows it stepped to the meter. */
class CountedCursor<Row extends SqlRow> implements SqlStorageCursor<Row> {
  /** Rows this cursor already added to `target`. */
  private readonly counted = { read: 0, written: 0 };

  constructor(
    private readonly inner: SqlStorageCursor<Row>,
    private readonly target: Meter,
  ) {}

  get columnNames(): string[] {
    return this.inner.columnNames;
  }

  get rowsRead(): number {
    return this.inner.rowsRead;
  }

  get rowsWritten(): number {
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
    return this.inner.raw<U>();
  }

  [Symbol.iterator](): IterableIterator<Row> {
    return this.inner[Symbol.iterator]();
  }

  /** Add the rows stepped since the last call; the cursor's counts only grow. */
  private settle() {
    const read = this.inner.rowsRead - this.counted.read;
    const written = this.inner.rowsWritten - this.counted.written;

    if (read > 0) {
      this.target.rowsRead += read;
      this.counted.read = this.inner.rowsRead;
    }

    if (written > 0) {
      this.target.rowsWritten += written;
      this.counted.written = this.inner.rowsWritten;
    }
  }
}

/**
 * Patch `SqlStorage.prototype.exec`: one patch serves every statement of every object instance,
 * including the ones an object start runs before this test can reach its storage.
 */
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

/** One operation's rows read. The meter is off outside it, so background work is not mixed in. */
async function measure<T>(run: () => Promise<T>): Promise<Measured> {
  const before = meter();
  const started = performance.now();

  sink = before;

  try {
    await run();
  } finally {
    sink = undefined;
  }

  return { ...before, ms: Math.round(performance.now() - started) };
}

const OWNER = () => env.AGENT.getByName("owner");

const SESSIONS = 130;
const TRANSCRIPT = 300;
const RUNNING = 25;

/** IDs for the stored task rows, above every ID the harness mints in this test. */
let LIVE_TASK_IDS = 900_000;

const TERMINAL_TASK_IDS = 1_000_000;

type Seed = {
  parent: ConversationId;
  /** Every session's conversation ID, parent first. */
  conversations: ConversationId[];
  /** The conversational sessions with a live generation and a running task. */
  running: ConversationId[];
};

/** Entries a realistic session holds: one prompt, then its turns' answers. */
function entryValue(index: number, session: number) {
  const timestamp = 1_700_000_000_000 + session * 1_000 + index;

  if (index === 0)
    return {
      kind: "pi.input" as const,
      model: [{ role: "user", content: `Session ${session} prompt`, timestamp }],
    };

  return {
    kind: "pi.assistant" as const,
    model: [
      {
        role: "assistant",
        content: [{ type: "text", text: `Reply ${index} of session ${session}` }],
        timestamp,
        stopReason: "end_turn",
        usage: { input: 10, output: 4, cacheRead: 0, cacheWrite: 0, totalTokens: 14 },
      },
    ],
  };
}

/**
 * A production-shaped object: a parent with `CHILDREN` children, `RUNNING` of them streaming,
 * each session with `TRANSCRIPT` entries, a workspace, and the aliases, metadata and transcript
 * summaries a served sideboard has already written.
 *
 * The live tasks are written as rows directly: what the list reads is the stored task graph, and
 * starting a real run for each of 25 sessions would make this suite's timing, not storage, the
 * thing under test. One streaming generation is measured through the real harness below.
 */
async function seed(agent: Agent, sessions = SESSIONS, transcript = TRANSCRIPT): Promise<Seed> {
  const harness = agent["harness"];
  const storage = agent["ctx"].storage;
  const now = Date.now();
  const conversations: ConversationId[] = [];

  const parent = await harness.commit(async (tx) => {
    const created = await tx.createConversation({ ownership: { kind: "ownerless" } });

    for (let index = 0; index < transcript; index++)
      // SAFETY: the list reads message roles and timestamps only; the provider fields a real
      // message carries are irrelevant to this seeded transcript.
      await tx.appendEntry(created.id, entryValue(index, 0) as never);

    return created;
  }, BACKGROUND_CONTEXT);

  conversations.push(parent.id);

  for (let session = 1; session < sessions; session++) {
    const created = await harness.commit(async (tx) => {
      const anchor = await tx.createTask(Anchor, null, {
        ownership: { kind: "conversation" },
        conversationId: parent.id,
        background: true,
      });

      const conversation = await tx.createConversation({
        ownership: { kind: "task", taskId: anchor },
      });

      for (let index = 0; index < transcript; index++)
        // SAFETY: as above: roles and timestamps are all the list reads.
        await tx.appendEntry(conversation.id, entryValue(index, session) as never);

      (await tx.doc(ConversationWorkspace, conversation.id)).config = workspaceConfig(
        { repository: `benchmark/work-${session % 40}`, ref: "main" },
        `session-${session}`,
      );

      return conversation;
    }, BACKGROUND_CONTEXT);

    conversations.push(created.id);
  }

  // One parent listing its children, as spawn_task would have written it.
  await harness.commit(async (tx) => {
    const children = await tx.doc(Children, parent.id);
    const index = await tx.doc(SessionIndex);

    for (const conversation of conversations.slice(1)) {
      children.children[`child-${conversation}`] = {
        id: conversation,
        model: "gpt-6-sol",
        title: `Worker ${conversation}`,
        mode: "code",
        createdAt: now - 1_000,
      };
      index.ids[String(conversation)] = conversation;
    }
  }, BACKGROUND_CONTEXT);

  // The state a first served list leaves behind: one alias, metadata and transcript summary each.
  for (const [index, conversation] of conversations.entries()) {
    await storage.put(
      `session:00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
      conversation,
    );
    await storage.put(sessionMetadataKey(conversation), {
      createdAt: now - index,
      workspaceId: `workspace-${index % 40}`,
      attentionSeenAt: now,
    });
    await storage.put(`session-transcript-summary:${conversation}`, {
      tip: String(await harness.commit((tx) => tx.latestEntryId(conversation), BACKGROUND_CONTEXT)),
      redaction: "",
      title: `Session ${index}`,
      updatedAt: now - index,
    });
  }

  return { parent: parent.id, conversations, running: conversations.slice(0, RUNNING) };
}

beforeEach(async () => {
  await reset();
  await signIn();
});

type Report = Record<string, Measured>;

function table(report: Report) {
  return Object.entries(report)
    .map(([name, row]) => `${name}: rows=${row.rowsRead} statements=${row.statements}`)
    .join("\n");
}

/** Start the object with the meter armed, so its start-up reads are counted. */
async function measureStart(): Promise<Measured> {
  const before = meter();
  const started = performance.now();

  sink = before;

  try {
    await abortAllDurableObjects();
    await runInDurableObject(OWNER(), async () => {});
  } finally {
    sink = undefined;
  }

  return { ...before, ms: Math.round(performance.now() - started) };
}

/** Start the object with the meter armed, so its start-up reads are counted. */
async function restart() {
  await abortAllDurableObjects();

  return runInDurableObject(OWNER(), async (agent, state) => {
    instrument(state.storage.sql);

    return agent;
  });
}

/**
 * The stored state of a live run: a foreground task in `running` (or the status given) and the
 * conversation's live doc holding a generation. Written as rows, as a run in flight leaves them.
 */
async function markRunning(
  agent: Agent,
  conversations: readonly ConversationId[],
  status = "running",
) {
  const storage = agent["ctx"].storage;
  // Above every ID the harness mints in this test: these rows are stored state, not new records.

  for (const conversation of conversations) {
    const id = LIVE_TASK_IDS++;

    storage.sql.exec(
      "INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record) VALUES (?, ?, ?, ?, 0, 0, ?)",
      id,
      Number(conversation),
      "benchmark.live-task",
      status,
      JSON.stringify({
        id,
        conversationId: Number(conversation),
        kind: "benchmark.live-task",
        state: { status, phase: "streaming" },
        background: false,
        createdAt: Date.now(),
      }),
    );

    await agent["harness"].commit(async (tx) => {
      const live = await tx.doc(LiveDoc, conversation);

      live.generation = {
        attempt: 1,
        // SAFETY: the partial a stream commits has the message's JSON shape; only its text is read.
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Partial answer" }],
          timestamp: Date.now(),
        } as never,
      };
      // SAFETY: the seeded task row above was written with exactly this ID.
      live.run = { taskId: id as TaskId, inputs: [], turns: 1 };
    }, BACKGROUND_CONTEXT);
  }
}

/** Terminal task rows: every phase change of every session's history leaves one behind. */
async function seedTaskHistory(agent: Agent, count: number) {
  const storage = agent["ctx"].storage;
  const first = TERMINAL_TASK_IDS;

  // One statement: 20k separate execs would make the seed, not the read, the slow part.
  storage.sql.exec(
    `INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record)
     WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM seq WHERE n + 1 < ?)
     SELECT ? + n, 1, 'pi.generation', 'terminal', 0, 0, '{}' FROM seq`,
    count,
    first,
  );
}

/** Every operation the owner named, measured once on a warm object. */
async function operations(agent: Agent, seeded: Seed): Promise<Report> {
  const report: Report = {};

  const run = <T>(work: (held: Agent) => Promise<T> | T) =>
    runInDurableObject(OWNER(), (held) => work(held));

  report["sessions list (warm)"] = await measure(() => run((held) => held.sessionsPage("all")));

  report["sessions list (25 busy rows)"] = await measure(() =>
    run(async (held) => {
      for (const id of seeded.running) held["sessionList"].markDirty([String(id)]);

      return held.sessionsPage("all");
    }),
  );

  report["activity check (25 running)"] = await measure(() =>
    run(async (held) => {
      const { sessionActivity } = await import("../src/session-activity");
      const secrets = (await held["listGlobals"]()).secrets;

      for (const id of seeded.running) await sessionActivity(held["harness"], id, secrets);
      await held["publicSessionIds"](seeded.running.map(String));
    }),
  );

  report["rowsChanged (one row)"] = await measure(() =>
    run((held) => held["rowsChanged"]("writer:running", [String(seeded.running[0])])),
  );

  report["streaming partial commit"] = await measure(() =>
    run(async (held) => {
      await held["harness"].commit(async (tx) => {
        const doc = await tx.doc(LiveDoc, seeded.running[1]);

        doc.generation = {
          attempt: 1,
          // SAFETY: as above: a streaming partial, of which only the text is read here.
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Partial answer, one more token" }],
            timestamp: Date.now(),
          } as never,
        };
      }, BACKGROUND_CONTEXT);
    }),
  );

  report["worker report (send_to_session)"] = await measure(() =>
    run((held) =>
      Effect.runPromise(
        held["coordination"].send(seeded.running[2], {
          id: String(seeded.parent),
          message: "Finished the task.",
          deliveryId: crypto.randomUUID(),
        }),
      ),
    ),
  );

  report["task_status"] = await measure(() =>
    run((held) =>
      Effect.runPromise(held["coordination"].status(seeded.parent, String(seeded.running[3]))),
    ),
  );

  report["wait_for session_turn evaluation"] = await measure(() =>
    run(async (held) => {
      const { awaitChildTurnEnd } = await import("../src/ci-wait");

      return awaitChildTurnEnd(
        held["harness"],
        [seeded.conversations.at(-1)!],
        seeded.parent,
        Date.now(),
        Date.now(),
        BACKGROUND_CONTEXT,
      );
    }),
  );

  report["alarm tick"] = await measure(() => run((held) => held.alarm()));

  // Last: a start stops the object, so every operation above is measured warm.
  report["object start (initialize)"] = await measureStart();

  await runInDurableObject(OWNER(), (held) => markRunning(held, seeded.running));
  report["sessions list (first after start)"] = await measure(() =>
    run((held) => held.sessionsPage("all")),
  );

  return report;
}

it("measures rows read per operation on a seeded object", async () => {
  await restart();

  const seeded = await runInDurableObject(OWNER(), async (held) => {
    const seeded = await seed(held);

    await markRunning(held, seeded.running);

    return seeded;
  });

  const agent = await runInDurableObject(OWNER(), (held) => held);

  // The first served list stores every row, as the first request after a deploy does.
  await runInDurableObject(OWNER(), (held) => held.sessionsPage("all"));

  const report = await operations(agent, seeded);

  console.log(
    `local Miniflare, ${SESSIONS} sessions x ${TRANSCRIPT} entries, ${RUNNING} running\n` +
      table(report),
  );

  expect(report["worker report (send_to_session)"]?.rowsRead).toBeGreaterThan(0);
}, 120_000);

it("measures how each operation grows with the object's history", async () => {
  const lines: string[] = [];

  const run = async (label: string, sessions: number, transcript: number, history: number) => {
    await reset();
    await signIn();
    await restart();

    const seeded = await runInDurableObject(OWNER(), async (held) => {
      const seeded = await seed(held, sessions, transcript);

      await markRunning(held, seeded.running);

      return seeded;
    });

    const agent = await runInDurableObject(OWNER(), (held) => held);

    await runInDurableObject(OWNER(), (held) => held.sessionsPage("all"));

    if (history) await runInDurableObject(OWNER(), (held) => seedTaskHistory(held, history));

    const report = await operations(agent, seeded);

    lines.push(
      `\n── ${label} (${sessions} sessions x ${transcript} entries, ${history} finished tasks)`,
      table(report),
    );
  };

  await run("baseline", SESSIONS, TRANSCRIPT, 0);
  await run("double sessions", SESSIONS * 2, TRANSCRIPT, 0);
  await run("double transcript", SESSIONS, TRANSCRIPT * 2, 0);
  await run("20k finished tasks", SESSIONS, TRANSCRIPT, 20_000);

  console.log(lines.join("\n"));
  expect(lines).toHaveLength(8);
}, 600_000);
