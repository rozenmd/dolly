import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { Effect } from "effect";
import { HOUR_KEY_PREFIX, RowsMeter, type RowsReport } from "../src/rows-meter";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";

/**
 * The meter on a real Durable Object SQLite storage. A fresh object keeps the Agent instance's own
 * accounting out of the counts: each test's meter sees only its own statements.
 */
async function withMeter<T>(
  run: (meter: RowsMeter, storage: DurableObjectStorage) => Promise<T> | T,
): Promise<T> {
  return runInDurableObject(
    env.AGENT.getByName(`rows-meter-${crypto.randomUUID()}`),
    async (_agent, state) => run(new RowsMeter(state.storage), state.storage),
  );
}

const sortedByKey = <T extends { key: string }>(keys: readonly T[]) =>
  [...keys].sort((a, b) => a.key.localeCompare(b.key));

/** What the engine itself reports for a statement, as the oracle the meter must match. */
function oracle(sql: SqlStorage) {
  const total = { statements: 0, rowsRead: 0, rowsWritten: 0 };

  return {
    total,
    exec(query: string, ...bindings: SqlStorageValue[]) {
      const cursor = sql.exec(query, ...bindings);

      cursor.toArray();
      total.statements += 1;
      total.rowsRead += cursor.rowsRead;
      total.rowsWritten += cursor.rowsWritten;
    },
  };
}

it("counts the engine's own rowsRead/rowsWritten and executes no SQL of its own", async () => {
  await withMeter(async (meter, storage) => {
    const expected = oracle(storage.sql);

    const statements = (table: string): { sql: string; bindings: SqlStorageValue[] }[] => [
      { sql: `CREATE TABLE ${table} (x INTEGER)`, bindings: [] },
      ...[0, 1, 2, 3, 4].map((x) => ({
        sql: `INSERT INTO ${table} (x) VALUES (?)`,
        bindings: [x],
      })),
      { sql: `SELECT x FROM ${table}`, bindings: [] },
    ];

    // The same statements on two identical tables: one through the meter, one straight at the
    // engine, whose cursor counters are the oracle the meter must reproduce exactly.
    for (const { sql, bindings } of statements("meter_probe"))
      meter.sql.exec(sql, ...bindings).toArray();

    for (const { sql, bindings } of statements("meter_oracle")) expected.exec(sql, ...bindings);

    const keys = meter.snapshot().keys;

    const totals = keys.reduce(
      (sum, key) => ({
        statements: sum.statements + key.statements,
        rowsRead: sum.rowsRead + key.rowsRead,
        rowsWritten: sum.rowsWritten + key.rowsWritten,
      }),
      { statements: 0, rowsRead: 0, rowsWritten: 0 },
    );

    // Seven statements, one per call: the meter runs none of its own.
    expect(totals).toEqual(expected.total);
    expect(totals.statements).toBe(7);
    expect(keys.map((key) => key.statement).sort()).toEqual([
      "create table meter_probe",
      "insert meter_probe",
      "select meter_probe",
    ]);
    expect(keys.find((key) => key.statement === "select meter_probe")?.rowsRead).toBe(5);
  });
});

it("settles rows as a cursor is consumed, and counts what an abandoned cursor wrote", async () => {
  await withMeter(async (meter, storage) => {
    meter.sql.exec("CREATE TABLE meter_cursor (x INTEGER)");
    meter.sql.exec("INSERT INTO meter_cursor (x) VALUES (1), (2), (3), (4)");

    // A cursor only partly consumed: `next()` then `toArray()` read the rest.
    const cursor = meter.sql.exec<{ x: number }>("SELECT x FROM meter_cursor");

    expect(cursor.next().done).toBe(false);
    expect(cursor.toArray()).toHaveLength(3);

    const read = meter.snapshot().keys.find((key) => key.statement === "select meter_cursor");
    const engine = storage.sql.exec("SELECT x FROM meter_cursor");

    engine.toArray();
    expect(read).toMatchObject({ statements: 1, rowsRead: engine.rowsRead, rowsWritten: 0 });

    // Never consumed: the write it already did still counts, exactly as the engine reports it.
    meter.sql.exec("CREATE TABLE meter_writes (x INTEGER)");
    meter.sql.exec("INSERT INTO meter_writes (x) VALUES (1), (2), (3), (4)");
    storage.sql.exec("CREATE TABLE engine_writes (x INTEGER)");
    storage.sql.exec("INSERT INTO engine_writes (x) VALUES (1), (2), (3), (4)");
    meter.sql.exec("DELETE FROM meter_writes WHERE x = 4");

    const deleted = storage.sql.exec("DELETE FROM engine_writes WHERE x = 4");

    deleted.toArray();

    const written = meter.snapshot().keys.find((key) => key.statement === "delete meter_writes");

    expect(written).toMatchObject({ statements: 1, rowsWritten: deleted.rowsWritten });
    expect(written?.rowsRead).toBe(deleted.rowsRead);
  });
});

it("flushes one key-value entry for the hour, logs one line, and writes nothing when idle", async () => {
  await withMeter(async (meter, storage) => {
    const logged: string[] = [];

    const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });

    meter.sql.exec("CREATE TABLE meter_flush (x INTEGER)");
    meter.sql.exec("INSERT INTO meter_flush (x) VALUES (1)");

    const counted = meter.snapshot().keys;

    const statements = counted.reduce((sum, key) => sum + key.statements, 0);

    await meter.flush();
    log.mockRestore();

    expect(meter.snapshot().keys).toHaveLength(0);

    const lines = logged.filter((line) => line.includes('"event":"rows_read"'));

    // SAFETY: the line is the meter's own JSON, written by the flush above.
    const line = JSON.parse(lines[0] ?? "{}") as {
      window_s: number;
      total: { statements: number };
      top: { statement: string }[];
    };

    expect(lines).toHaveLength(1);
    expect(statements).toBe(2);
    expect(line.total.statements).toBe(statements);
    expect(line.window_s).toBeGreaterThanOrEqual(1);
    expect(line.top.map((entry) => entry.statement).sort()).toEqual([
      "create table meter_flush",
      "insert meter_flush",
    ]);

    // ONE key-value entry for the hour, holding the same window.
    const stored = [
      ...(
        await storage.list<{ total: { statements: number } }>({ prefix: HOUR_KEY_PREFIX })
      ).values(),
    ];

    expect(stored).toHaveLength(1);
    expect(stored[0].total.statements).toBe(statements);

    // Nothing counted since the last flush: no second write, no second line.
    await meter.flush();
    expect((await storage.list({ prefix: HOUR_KEY_PREFIX })).size).toBe(1);
  });
});

it("attributes statements across an await to the scope, and the rest to unscoped", async () => {
  await withMeter(async (meter) => {
    meter.sql.exec("CREATE TABLE meter_scope (x INTEGER)");
    meter.sql.exec("INSERT INTO meter_scope (x) VALUES (1), (2), (3)");

    await meter.scope("test:awaited", async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      meter.sql.exec("SELECT x FROM meter_scope").toArray();
    });
    meter.sql.exec("SELECT x FROM meter_scope").toArray();

    expect(sortedByKey(meter.snapshot().keys)).toEqual([
      {
        key: "test:awaited|select meter_scope",
        caller: "test:awaited",
        statement: "select meter_scope",
        statements: 1,
        rowsRead: 3,
        rowsWritten: 0,
      },
      {
        key: "unscoped|create table meter_scope",
        caller: "unscoped",
        statement: "create table meter_scope",
        statements: 1,
        rowsRead: 1,
        rowsWritten: 2,
      },
      {
        key: "unscoped|insert meter_scope",
        caller: "unscoped",
        statement: "insert meter_scope",
        statements: 1,
        rowsRead: 0,
        rowsWritten: 3,
      },
      {
        key: "unscoped|select meter_scope",
        caller: "unscoped",
        statement: "select meter_scope",
        statements: 1,
        rowsRead: 3,
        rowsWritten: 0,
      },
    ]);
  });
});

it("labels the sessions list route on the Agent object", async () => {
  await signIn();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await agent.sessionsPage("all");

    expect(agent["rows"].snapshot().keys.some((key) => key.caller === "route:sessions")).toBe(true);
  });
});

it("serves the aggregate from the owner-only debug route", async () => {
  await signIn();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const meter = agent["rows"];

    meter.sql.exec("CREATE TABLE meter_route (x INTEGER)");
    meter.sql.exec("INSERT INTO meter_route (x) VALUES (1)");
    meter.sql.exec("SELECT x FROM meter_route").toArray();
    await meter.flush();
  });

  expect((await SELF.fetch("https://worker/api/debug/rows?hours=1")).status).toBe(401);

  expect((await SELF.fetch("https://worker/api/debug/rows?hours=0", { headers })).status).toBe(400);

  const response = await SELF.fetch("https://worker/api/debug/rows?hours=1", { headers });

  expect(response.status).toBe(200);

  const report = await response.json<RowsReport>();
  const hour = report.hours.at(-1);

  expect(report.since).toBeTypeOf("string");
  expect(hour).toBeDefined();
  expect(
    hour?.keys.some((key) => key.statement === "select meter_route" && key.rowsRead === 1),
  ).toBe(true);

  // Sorted by rowsRead, most rows first.
  const rowsRead = (hour?.keys ?? []).map((key) => key.rowsRead);

  expect(rowsRead).toEqual([...rowsRead].sort((a, b) => b - a));
});

it("carries the object's database size from one property read, not a statement", async () => {
  await withMeter(async (meter, storage) => {
    // The handle the meter wraps: a spy here sees every statement, including one the wrapper
    // might hide from its own counters.
    const exec = vi.spyOn(storage.sql, "exec");

    try {
      const empty = await meter.report(1);

      // The platform's own number for this object's used pages, exactly as `sql.databaseSize`
      // answers it.
      expect(Number.isInteger(empty.databaseSize)).toBe(true);
      expect(empty.databaseSize).toBeGreaterThan(0);
      expect(empty.databaseSize).toBe(storage.sql.databaseSize);

      // No statement at all: the size is a property the platform already keeps, not a query for it.
      // (PRAGMA page_count is refused in Durable Object SQLite and dbstat is not built in, both
      // checked by test, so a statement could not have answered this cheaply anyway.)
      expect(exec).not.toHaveBeenCalled();
      expect(meter.snapshot().keys).toHaveLength(0);

      // Text the object stores moves the number: the same one-read figure follows it.
      meter.sql.exec("CREATE TABLE meter_size (x TEXT)");
      meter.sql.exec("INSERT INTO meter_size (x) VALUES (?)", "x".repeat(200_000));

      const grown = await meter.report(1);

      expect(grown.databaseSize).toBe(storage.sql.databaseSize);
      expect(grown.databaseSize).toBeGreaterThan(empty.databaseSize);

      // Deleting it again drops the number even though the file still holds the freed pages: what
      // the platform reports is the used pages (page_count − freelist_count) × page_size, so a fall
      // here is not disk space returned.
      meter.sql.exec("DELETE FROM meter_size");

      const freed = await meter.report(1);

      expect(freed.databaseSize).toBeLessThan(grown.databaseSize);

      // The spy does see statements through this handle, so the negative above is not vacuous.
      expect(exec).toHaveBeenCalledTimes(3);
      // And the meter counted only those three: reading a report ran none.
      expect(
        meter
          .snapshot()
          .keys.map((key) => key.statement)
          .sort(),
      ).toEqual(["create table meter_size", "delete meter_size", "insert meter_size"]);
    } finally {
      exec.mockRestore();
    }
  });
});

it("buckets rows by the UTC hour they were counted in, not the hour they flushed in", async () => {
  await runInDurableObject(
    env.AGENT.getByName(`rows-meter-${crypto.randomUUID()}`),
    async (_agent, state) => {
      vi.useFakeTimers({ toFake: ["Date"] });

      try {
        vi.setSystemTime(new Date("2026-01-05T10:58:59.000Z"));
        const meter = new RowsMeter(state.storage);

        meter.sql.exec("CREATE TABLE meter_hour (x INTEGER)");
        meter.sql.exec("INSERT INTO meter_hour (x) VALUES (1)");

        // The next statement is in the next UTC hour: the window closes where it was counted.
        vi.setSystemTime(new Date("2026-01-05T11:00:01.000Z"));
        meter.sql.exec("SELECT x FROM meter_hour").toArray();
        await meter.flush();

        const hours = [...(await state.storage.list({ prefix: HOUR_KEY_PREFIX })).keys()].sort();

        expect(hours).toEqual([
          `${HOUR_KEY_PREFIX}2026-01-05T10:00:00.000Z`,
          `${HOUR_KEY_PREFIX}2026-01-05T11:00:00.000Z`,
        ]);
        expect(
          (await state.storage.get<{ total: { statements: number } }>(hours[0] ?? ""))?.total
            .statements,
        ).toBe(2);
        expect(
          (await state.storage.get<{ total: { statements: number } }>(hours[1] ?? ""))?.total
            .statements,
        ).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

it("flushes from the alarm only once a minute", async () => {
  await runInDurableObject(
    env.AGENT.getByName(`rows-meter-${crypto.randomUUID()}`),
    async (_agent, state) => {
      vi.useFakeTimers({ toFake: ["Date"] });

      try {
        vi.setSystemTime(new Date("2026-01-06T09:00:00.000Z"));
        const meter = new RowsMeter(state.storage);

        meter.sql.exec("CREATE TABLE meter_due (x INTEGER)");

        // A window less than a minute old is not due: the alarm must not log or write for it.
        await meter.flushIfDue();
        expect((await state.storage.list({ prefix: HOUR_KEY_PREFIX })).size).toBe(0);
        expect(meter.snapshot().keys).toHaveLength(1);

        vi.setSystemTime(new Date("2026-01-06T09:01:00.000Z"));
        await meter.flushIfDue();
        expect((await state.storage.list({ prefix: HOUR_KEY_PREFIX })).size).toBe(1);
        expect(meter.snapshot().keys).toHaveLength(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

it("writes the hour entry after the storage transaction settles, so a rollback keeps it", async () => {
  await runInDurableObject(
    env.AGENT.getByName(`rows-meter-${crypto.randomUUID()}`),
    async (_agent, state) => {
      vi.useFakeTimers({ toFake: ["Date"] });

      try {
        vi.setSystemTime(new Date("2026-01-07T08:00:00.000Z"));
        const meter = new RowsMeter(state.storage);

        meter.sql.exec("CREATE TABLE meter_tx (x INTEGER)");

        // The statement after the minute boundary runs inside the commit the library opens: its
        // flush must wait for that transaction, or a rollback would take the hour entry with it.
        vi.setSystemTime(new Date("2026-01-07T08:01:01.000Z"));

        await meter.storage
          .transaction(async () => {
            meter.sql.exec("INSERT INTO meter_tx (x) VALUES (1)");
            await Promise.resolve();
            throw new Error("rollback");
          })
          .catch(() => undefined);

        await meter.flushIfDue();

        const hours = [
          ...(
            await state.storage.list<{ total: { statements: number } }>({ prefix: HOUR_KEY_PREFIX })
          ).values(),
        ];

        expect(hours).toHaveLength(1);
        // Both statements still count: the flush happened, and the rollback did not take it.
        expect(hours[0]?.total.statements).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

it("labels a live list build with its caller's scope, never the HTTP route", async () => {
  await runInDurableObject(
    env.AGENT.getByName(`rows-meter-${crypto.randomUUID()}`),
    async (agent) => {
      await agent["rows"].scope("tool:dolly", () => agent.sessions());

      const keys = agent["rows"].snapshot().keys;

      expect(keys.some((key) => key.caller === "tool:dolly")).toBe(true);
      expect(keys.some((key) => key.caller === "route:sessions")).toBe(false);
    },
  );
});

it("attributes statements run inside an Effect to the scope", async () => {
  await withMeter(async (meter) => {
    await meter.scope("test:effect", () =>
      Effect.runPromise(
        Effect.gen(function* () {
          yield* Effect.sleep(5);
          meter.sql.exec("SELECT 1 AS one").toArray();
        }),
      ),
    );

    expect(meter.snapshot().keys.some((key) => key.caller === "test:effect")).toBe(true);
  });
});

it("caps the keys one stored hour keeps and sums the rest into other", async () => {
  await withMeter(async (meter, storage) => {
    // 205 distinct statement descriptions: 205 distinct tables, so 205 distinct keys.
    for (let index = 0; index < 205; index++)
      meter.sql.exec(`CREATE TABLE meter_cap_${index} (x INTEGER)`);

    await meter.flush();

    const hours = [
      ...(
        await storage.list<{ total: unknown; other: { statements: number }; keys: unknown[] }>({
          prefix: HOUR_KEY_PREFIX,
        })
      ).values(),
    ];

    expect(hours).toHaveLength(1);
    expect(hours[0]?.keys).toHaveLength(200);
    expect(hours[0]?.other.statements).toBe(5);

    const report = await meter.report(1);

    expect(report.hours[0]?.keys).toHaveLength(200);
    expect(report.hours[0]?.other.statements).toBe(5);
    // The hour's totals stay exact: the visible keys plus the overflow.
    expect(
      (report.hours[0]?.keys.reduce((sum, key) => sum + key.statements, 0) ?? 0) +
        (report.hours[0]?.other.statements ?? 0),
    ).toBe(205);
  });
});

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** A completed Codex response with one assistant message, as the faked provider returns it. */
const codexAnswer = (text: string) =>
  new Response(
    [
      {
        type: "response.created",
        response: { id: "resp_test", status: "in_progress", output: [] },
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          type: "message",
          id: "msg_test",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text, annotations: [] }],
        },
      },
      {
        type: "response.completed",
        response: {
          id: "resp_test",
          status: "completed",
          output: [],
          usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
        },
      },
    ]
      .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      .join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );

let roots: string[] = [];

afterEach(async () => {
  for (const id of roots)
    await SELF.fetch(`https://worker/api/sessions/${id}/abort`, { method: "POST", headers });

  roots = [];
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("labels a real model run's statements with run", async () => {
  await signIn();
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });

  // The real Worker, Agent object and Pi harness; only the model's HTTP responses are faked.
  mockFetch(async () => codexAnswer("Done: the row meter ran."));

  const created = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
  const { id } = await created.json<{ id: string }>();

  roots.push(id);

  const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content: "Rows meter run", requestId: crypto.randomUUID() }),
  });

  expect(sent.status).toBe(202);

  await expect
    .poll(
      async () => {
        const listed = await (
          await SELF.fetch("https://worker/api/sessions", { headers })
        ).json<{ id: string; running?: boolean; status?: { text?: string } }[]>();

        const session = listed.find((one) => one.id === id);

        return Boolean(session && !session.running && session.status?.text);
      },
      { timeout: 8000 },
    )
    .toBe(true);

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const run = agent["rows"].snapshot().keys.filter((key) => key.caller === "run");

    expect(run.length).toBeGreaterThan(0);
    expect(run.reduce((sum, key) => sum + key.statements, 0)).toBeGreaterThan(1);
  });
});

it("starts a fresh window in the new hour after an empty window was flushed at the boundary", async () => {
  await runInDurableObject(
    env.AGENT.getByName(`rows-meter-${crypto.randomUUID()}`),
    async (_agent, state) => {
      vi.useFakeTimers({ toFake: ["Date"] });

      try {
        vi.setSystemTime(new Date("2026-01-08T10:59:58.000Z"));
        const meter = new RowsMeter(state.storage);

        meter.sql.exec("CREATE TABLE meter_roll (x INTEGER)");
        await meter.flush();
        expect(meter.snapshot().keys).toHaveLength(0);

        // The window is empty at the rollover: the first statement after it must still start the
        // new hour, not merge into the previous one.
        vi.setSystemTime(new Date("2026-01-08T11:00:01.000Z"));
        meter.sql.exec("INSERT INTO meter_roll (x) VALUES (1)");
        await meter.flush();

        const hours = [...(await state.storage.list({ prefix: HOUR_KEY_PREFIX })).keys()].sort();

        expect(hours).toEqual([
          `${HOUR_KEY_PREFIX}2026-01-08T10:00:00.000Z`,
          `${HOUR_KEY_PREFIX}2026-01-08T11:00:00.000Z`,
        ]);
        expect(
          (await state.storage.get<{ total: { statements: number } }>(hours[0] ?? ""))?.total
            .statements,
        ).toBe(1);
        expect(
          (await state.storage.get<{ total: { statements: number } }>(hours[1] ?? ""))?.total
            .statements,
        ).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );
});
