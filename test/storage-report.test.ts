import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { HOUR_KEY_PREFIX } from "../src/rows-meter";
import { KV_KEYS_PER_REQUEST, type StorageReport } from "../src/storage-report";
import { headers, signIn } from "./session";

const owner = () => env.AGENT.getByName("owner");

const read = async (path: string) => {
  const response = await SELF.fetch(`https://worker${path}`, { headers });

  expect(response.status).toBe(200);

  return response.json<StorageReport>();
};

const statementOf = (call: unknown[]) => String(call[0] ?? "");

const WRITES = /\b(?:insert|update|delete|replace|drop|alter|create)\b/i;

beforeEach(async () => {
  await reset();
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("answers owner's own storage with its size and every table, owner-only", async () => {
                                            
  expect((await SELF.fetch("https://worker/api/debug/storage")).status).toBe(401);

  await signIn();

  for (const query of [
    "table=app_transcript_text&kv=rows_meter:",
    "bytes=1",
    "bytes=2&table=app_transcript_text",
    "after=x",
    "table=",
    `kv=${"x".repeat(81)}`,
  ])
    expect(
      (await SELF.fetch(`https://worker/api/debug/storage?${query}`, { headers })).status,
    ).toBe(400);

  const missing = await SELF.fetch("https://worker/api/debug/storage?table=no_such_table", {
    headers,
  });

  expect(missing.status).toBe(404);
  expect(await missing.json()).toEqual({ error: "Table not found" });

  const report = await read("/api/debug/storage");

  expect(Number.isInteger(report.databaseSize)).toBe(true);
  expect(report.databaseSize).toBeGreaterThan(0);
  expect(report.databaseSize).toBe(
    await runInDurableObject(owner(), (_, state) => state.storage.sql.databaseSize),
  );

  const names = report.tables.map((table) => table.name);

  expect(names).toEqual(
    expect.arrayContaining(["app_transcript_text", "app_transcript_fts", "documents", "entries"]),
  );
  expect(names).toContain("app_transcript_fts_data");
                                                                                              
  expect(names).not.toContain("_cf_KV");
  expect(names.some((name) => name.startsWith("sqlite_"))).toBe(false);
});

it("measures one table per request, and its value bytes only when asked", async () => {
  await signIn();

  await runInDurableObject(owner(), (agent) => {
    const sql = agent["rows"].sql;

    sql.exec("CREATE TABLE meter_measure (name TEXT, body TEXT)").toArray();

    for (let at = 0; at < 3; at++)
      sql
        .exec("INSERT INTO meter_measure (name, body) VALUES (?, ?)", `n${at}`, "x".repeat(1_000))
        .toArray();
  });

  const counted = await read("/api/debug/storage?table=meter_measure");

  expect(counted.table).toMatchObject({ name: "meter_measure", rows: 3, statements: 1 });
  expect(counted.table?.rowsRead).toBeGreaterThanOrEqual(3);
  expect(counted.table?.durationMs).toBeGreaterThanOrEqual(0);
                                                                                     
  expect(counted.table?.bytes).toBeUndefined();
  expect(counted.table?.columns).toBeUndefined();

  const measured = await read("/api/debug/storage?table=meter_measure&bytes=1");

  const oracle = await runInDurableObject(owner(), (agent) =>
    agent["rows"].sql
      .exec<{ bytes: number }>(
        "SELECT sum(length(CAST(name AS BLOB)) + length(CAST(body AS BLOB))) AS bytes FROM meter_measure",
      )
      .one(),
  );

  expect(measured.table).toMatchObject({ name: "meter_measure", rows: 3, bytes: oracle.bytes });
  expect(measured.table?.statements).toBe(2);
  expect(measured.table?.columns?.map((column) => column.column)).toEqual(["name", "body"]);
                                                                                                  
  expect(measured.table?.bytes).toBeGreaterThan(3_000);
});

it("counts one key prefix per request, bounded, and continues after its last key", async () => {
  await signIn();

  const prefix = `probe-kv-${crypto.randomUUID()}:`;

  const keys = Array.from(
    { length: KV_KEYS_PER_REQUEST + 1 },
    (_, at) => `${prefix}${String(at).padStart(4, "0")}`,
  );

  await runInDurableObject(owner(), async (_, state) => {
    for (let at = 0; at < keys.length; at += 100)
      await state.storage.put(
        Object.fromEntries(keys.slice(at, at + 100).map((key) => [key, { text: "x".repeat(100) }])),
      );
  });

  const first = await read(`/api/debug/storage?kv=${encodeURIComponent(prefix)}`);

  expect(first.kv).toMatchObject({ prefix, keys: KV_KEYS_PER_REQUEST, truncated: true });
  expect(first.kv?.chars).toBeGreaterThan(KV_KEYS_PER_REQUEST * 100);
  expect(first.kv?.after).toBe(keys[KV_KEYS_PER_REQUEST - 1]);

  const rest = await read(
    `/api/debug/storage?kv=${encodeURIComponent(prefix)}&after=${encodeURIComponent(first.kv?.after ?? "")}`,
  );

  expect(rest.kv).toMatchObject({ prefix, keys: 1, truncated: false, after: null });

  const none = await read(
    `/api/debug/storage?kv=${encodeURIComponent(`nothing-${crypto.randomUUID()}:`)}`,
  );

  expect(none.kv).toMatchObject({ keys: 0, chars: 0, truncated: false, after: null });
});

it("runs only reads: no statement that writes, no key-value write, for any form of the ask", async () => {
  await signIn();

  await runInDurableObject(owner(), (agent) => {
    agent["rows"].sql.exec("CREATE TABLE meter_read_only (x TEXT)").toArray();
  });

  const exec = await runInDurableObject(owner(), (_, state) => vi.spyOn(state.storage.sql, "exec"));
  const put = await runInDurableObject(owner(), (_, state) => vi.spyOn(state.storage, "put"));
  const remove = await runInDurableObject(owner(), (_, state) => vi.spyOn(state.storage, "delete"));

  try {
    await read("/api/debug/storage");
    await read("/api/debug/storage?table=meter_read_only");
    await read("/api/debug/storage?table=meter_read_only&bytes=1");
    await read("/api/debug/storage?kv=rows_meter:");

    const statements = exec.mock.calls.map(statementOf);

    expect(statements.some((statement) => statement.startsWith("PRAGMA table_list"))).toBe(true);
    expect(statements.some((statement) => statement.startsWith("SELECT count(*)"))).toBe(true);
    expect(statements.some((statement) => statement.includes("sum(COALESCE(length("))).toBe(true);
    expect(statements.filter((statement) => WRITES.test(statement))).toEqual([]);

    expect(put).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
  } finally {
    exec.mockRestore();
    put.mockRestore();
    remove.mockRestore();
  }
});

it("does not flush the rows meter, even when its window is already due", async () => {

  await signIn();

  const held = await runInDurableObject(owner(), async (agent, state) => {
    const meter = agent["rows"];

    meter.sql.exec("SELECT 1 AS one").toArray();

    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);

    try {
      await agent.storageReport({ table: "app_transcript_text" });

      await new Promise((resolve) => setTimeout(resolve, 50));

      return {
        hours: (await state.storage.list({ prefix: HOUR_KEY_PREFIX })).size,

        selects: meter.snapshot().keys.find((key) => key.statement === "select")?.statements ?? 0,
      };
    } finally {
      clock.mockRestore();
    }
  });

  expect(held.hours).toBe(0);
  expect(held.selects).toBe(2);

  const written = await runInDurableObject(owner(), async (agent, state) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);

    try {
      await agent["rows"].flushIfDue();

      return (await state.storage.list({ prefix: HOUR_KEY_PREFIX })).size;
    } finally {
      clock.mockRestore();
    }
  });

  expect(written).toBe(1);
});
