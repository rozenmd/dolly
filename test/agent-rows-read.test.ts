import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc, type ConversationId, type Cursor, type TaskId } from "@earendil-works/pi-durable";
import * as Effect from "effect/Effect";
import { beforeEach, expect, it } from "vite-plus/test";
import type { Agent } from "../src/agent";
import { Anchor, Children, SessionIndex, isWorking, pendingDelivery } from "../src/coordination";
import { ConversationWorkspace, workspaceConfig } from "../src/workspace";
import { sessionMetadataKey } from "../src/model-defaults";
import { signIn } from "./session";

type Meter = {
                                                   
  rowsRead: number;
                                                                            
  rowsWritten: number;
  statements: number;
};

const meter = (): Meter => ({ rowsRead: 0, rowsWritten: 0, statements: 0 });

let sink: Meter | undefined;

type SqlCursor = ReturnType<DurableObjectStorage["sql"]["exec"]>;

type SqlProto = { exec: (this: SqlStorage, query: string, ...params: never[]) => SqlCursor };

type SqlRow = Record<string, SqlStorageValue>;

let patched = false;

class CountedCursor<Row extends SqlRow> implements SqlStorageCursor<Row> {
                                                    
  private readonly counted = { read: 0, written: 0 };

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

let LIVE_TASK_IDS = 900_000;

const TERMINAL_TASK_IDS = 1_000_000;

type Seed = {
  parent: ConversationId;
                                                       
  conversations: ConversationId[];
                                                                               
  running: ConversationId[];
};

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

async function restart() {
  await abortAllDurableObjects();

  return runInDurableObject(OWNER(), async (agent, state) => {
    instrument(state.storage.sql);

    return agent;
  });
}

async function markRunning(
  agent: Agent,
  conversations: readonly ConversationId[],
  status = "running",
) {
  const storage = agent["ctx"].storage;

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

async function seedTaskHistory(
  storage: DurableObjectStorage,
  count: number,
  conversation: ConversationId,
) {
  const first = TERMINAL_TASK_IDS;

  storage.sql.exec(
    `INSERT INTO tasks (id, conversation_id, kind, status, abort_requested, background, record)
     WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM seq WHERE n + 1 < ?)
     SELECT ? + n, ?, 'pi.generation', 'terminal', 0, 0,
       json_object('id', ? + n, 'conversationId', ?, 'kind', 'pi.generation',
         'state', json_object('status', 'terminal', 'phase', 'done'),
         'background', json(false), 'createdAt', 1)
     FROM seq`,
    count,
    first,
    Number(conversation),
    first,
    Number(conversation),
  );
}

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

  report["rebuild of one stored row"] = await measure(() =>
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

  await runInDurableObject(OWNER(), (held) => held.sessionsPage("all"));

  const report = await operations(agent, seeded);

  console.log(
    `local Miniflare, ${SESSIONS} sessions x ${TRANSCRIPT} entries, ${RUNNING} running\n` +
      table(report),
  );

  expect(report["worker report (send_to_session)"]?.rowsRead).toBeGreaterThan(0);
}, 120_000);

it("keeps every operation within 1.5x of its no-history cost at 20,000 finished tasks", async () => {
  const lines: string[] = [];
  const reports: Record<string, Report> = {};

  const run = async (label: string, history: number) => {
    await reset();
    await signIn();
    await restart();

    const seeded = await runInDurableObject(OWNER(), async (held) => {
      const seeded = await seed(held);

      await markRunning(held, seeded.running);

      return seeded;
    });

    const agent = await runInDurableObject(OWNER(), (held) => held);

    await runInDurableObject(OWNER(), (held) => held.sessionsPage("all"));

    if (history)
      await runInDurableObject(OWNER(), (_, state) =>
        seedTaskHistory(state.storage, history, seeded.parent),
      );

    reports[label] = await operations(agent, seeded);
    lines.push(`\n── ${label} (${history} finished tasks)`, table(reports[label]!));
  };

  await run("baseline", 0);
  await run("20k finished tasks", 20_000);

  console.log(lines.join("\n"));

  const base = reports["baseline"]!;
  const history = reports["20k finished tasks"]!;

  for (const [name, cost] of Object.entries(base)) {
    const grew = history[name]?.rowsRead ?? 0;

    expect(grew, `20k finished tasks: ${name}`).toBeLessThanOrEqual(
      Math.round(cost.rowsRead * 1.5) + 50,
    );
  }
}, 300_000);

it("reads only the live rows for every live-task scan, whatever the conversation's history", async () => {
  await restart();

  const result = await runInDurableObject(OWNER(), async (held, state) => {
    const seeded = await seed(held, 20, 20);

    await markRunning(held, seeded.running.slice(0, 2));

    await seedTaskHistory(state.storage, 5_000, seeded.parent);

    await held.sessionsPage("all");

    const live = seeded.running[0]!;

    const scans = await measure(() =>
      held["harness"].commit(async (tx) => {
        const { scanLive, anyLive } = await import("../src/task-scans");
        const found: Record<string, number> = {};

        for (const status of ["running", "waiting", "sleeping"] as const)
          found[`scanLive {status: ${status}, background: false}`] = (
            await scanLive(tx, { status, background: false })
          ).items.length;

        found["scanLive {status: waiting, kind}"] = (
          await scanLive(tx, { status: "waiting", kind: "app.first-message" })
        ).items.length;

        found["isWorking"] = (await isWorking(tx, seeded.parent)) ? 1 : 0;
        found["isWorking (running worker)"] = (await isWorking(tx, live)) ? 1 : 0;
        found["pendingDelivery"] = (await pendingDelivery(tx, seeded.parent)) ? 1 : 0;
        found["anyLive {conversationId, status, background}"] = (await anyLive(tx, {
          conversationId: live,
          status: "running",
          background: false,
        }))
          ? 1
          : 0;

        return found;
      }, BACKGROUND_CONTEXT),
    );

    return { scans, live };
  });

  console.log(
    `local Miniflare, 5,000 finished tasks in the measured conversation, 25 live\n` +
      `live-task scans (rows read in total): ${result.scans.rowsRead} for ${result.scans.statements} statements`,
  );

  expect(result.scans.rowsRead).toBeLessThan(200);
}, 120_000);

it("measures the document delta chains and the cold context read", async () => {
  const lines: string[] = [];

  for (const writes of [600]) {
    await reset();
    await signIn();
    await restart();

    const seeded = await runInDurableObject(OWNER(), async (held) => {
      const seeded = await seed(held, 4, TRANSCRIPT);

      await markRunning(held, [seeded.conversations[0]!]);

      for (let index = 0; index < writes; index++)
        await held["harness"].commit(async (tx) => {
          const children = await tx.doc(Children, seeded.parent);

          children.children[`chain-${index}`] = {
            id: seeded.conversations[1]!,
            model: "gpt-6-sol",
            mode: "code",
            createdAt: index,
          };
        }, BACKGROUND_CONTEXT);

      return seeded;
    });

    const commit = await measure(() =>
      runInDurableObject(OWNER(), (held) =>
        held["harness"].commit(async (tx) => {
          const children = await tx.doc(Children, seeded.parent);

          children.children[`tail-${writes}`] = {
            id: seeded.conversations[1]!,
            model: "gpt-6-sol",
            mode: "code",
            createdAt: writes,
          };
        }, BACKGROUND_CONTEXT),
      ),
    );

    await abortAllDurableObjects();
    await runInDurableObject(OWNER(), async (_, state) => instrument(state.storage.sql));

    const cold = await measure(() =>
      runInDurableObject(OWNER(), (held) =>
        held["harness"].snapshot(Children, seeded.parent, BACKGROUND_CONTEXT),
      ),
    );

    const chain = await runInDurableObject(OWNER(), (_, state) =>
      state.storage.sql
        .exec<{ revisions: number }>(
          "SELECT COUNT(*) AS revisions FROM document_revisions WHERE kind = 'delta'",
        )
        .one(),
    );

    const coldContext = await measure(() =>
      runInDurableObject(OWNER(), (held) =>
        held["harness"].commit(async (tx) => {
          let cursor: Cursor | undefined;
          let entries = 0;

          do {
            const page = await tx.scanEntries(
              { conversationId: seeded.conversations[0]!, order: "descending" },
              256,
              cursor,
            );

            entries += page.items.length;
            cursor = page.next;
          } while (cursor);

          return entries;
        }, BACKGROUND_CONTEXT),
      ),
    );

    lines.push(
      `${writes} writes: delta rows in the object ${chain.revisions}; ` +
        `commit touching the document ${commit.rowsRead} rows read; ` +
        `cold load of the document ${cold.rowsRead} rows read; ` +
        `cold context of a ${TRANSCRIPT}-entry transcript ${coldContext.rowsRead} rows read`,
    );
  }

  console.log(lines.join("\n"));
  expect(lines.length).toBe(1);
}, 300_000);

it("measures the stored writes of one model step and one tool call", async () => {
  await restart();

  const seeded = await runInDurableObject(OWNER(), async (held) => {
    const seeded = await seed(held, 3, 40);

    await markRunning(held, [seeded.conversations[0]!]);

    return seeded;
  });

  const conversation = seeded.conversations[0]!;

  const step = await measure(() =>
    runInDurableObject(OWNER(), (held) =>
      held["harness"].commit(async (tx) => {
        const live = await tx.doc(LiveDoc, conversation);

        // SAFETY: the stored entry a completed step writes; only its role is read here.
        await tx.appendEntry(conversation, {
          kind: "pi.assistant",
          model: [
            {
              role: "assistant",
              content: [{ type: "text", text: "Answer" }],
              timestamp: Date.now(),
            },
          ],
        } as never);

        live.generation = undefined;
        // SAFETY: the tool slot a round leaves behind; only its presence is read here.
        live.tools = [
          {
            callId: "call_1",
            name: "list_children",
            status: "done",
            result: "[]",
          },
        ] as never;
      }, BACKGROUND_CONTEXT),
    ),
  );

  const tool = await measure(() =>
    runInDurableObject(OWNER(), (held) =>
      held["harness"].commit(async (tx) => {
        const live = await tx.doc(LiveDoc, conversation);

        // SAFETY: the stored entry a tool result writes; only its role is read here.
        await tx.appendEntry(conversation, {
          kind: "pi.toolResult",
          model: [
            {
              role: "toolResult",
              toolCallId: "call_1",
              toolName: "list_children",
              content: [{ type: "text", text: "[]" }],
              isError: false,
              timestamp: Date.now(),
            },
          ],
        } as never);

        live.tools = [];
      }, BACKGROUND_CONTEXT),
    ),
  );

  console.log(
    `local Miniflare, stored writes only (no model call)\n` +
      `one completed model step: rows=${step.rowsRead} statements=${step.statements}\n` +
      `one tool call: rows=${tool.rowsRead} statements=${tool.statements}`,
  );

  expect(step.rowsRead).toBeGreaterThan(0);
}, 120_000);
