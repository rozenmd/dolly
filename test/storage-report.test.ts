import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { HOUR_KEY_PREFIX } from "../src/rows-meter";
import { KV_KEYS_PER_REQUEST, type StorageReport } from "../src/storage-report";
import { headers, signIn } from "./session";

/**
 * The owner-only `GET /api/debug/storage` route, against real Durable Objects and real storage: the
 * used SQLite page bytes of `owner` (one property read), the tables it holds, and — one per request —
 * what one table or one key prefix stores.
 *
 * The route exists because per-table bytes are not available on this platform: `dbstat` is not
 * compiled in, `PRAGMA page_count` is refused and `_cf_KV` refuses its columns — each checked by
 * test in the local runtime while this route was designed. The tests below pin what is left: reads
 * only, and the figures a direct aggregate gives.
 */

const owner = () => env.AGENT.getByName("owner");

/** One successful route read. */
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
  // Owner-only, as every `/api/*` route is.
  expect((await SELF.fetch("https://worker/api/debug/storage")).status).toBe(401);

  await signIn();

  // One table or one key prefix per request, never both, never a name of an unbounded length.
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

  // A table the object does not hold names nothing: a 404, never an empty measure.
  const missing = await SELF.fetch("https://worker/api/debug/storage?table=no_such_table", {
    headers,
  });

  expect(missing.status).toBe(404);
  expect(await missing.json()).toEqual({ error: "Table not found" });

  const report = await read("/api/debug/storage");

  // The platform's own number for this object's used pages: bytes, an integer, not an estimate.
  expect(Number.isInteger(report.databaseSize)).toBe(true);
  expect(report.databaseSize).toBeGreaterThan(0);
  expect(report.databaseSize).toBe(
    await runInDurableObject(owner(), (_, state) => state.storage.sql.databaseSize),
  );

  const names = report.tables.map((table) => table.name);

  // What the owner will measure: the transcript's own copy and its FTS index, and Pi's tables.
  expect(names).toEqual(
    expect.arrayContaining(["app_transcript_text", "app_transcript_fts", "documents", "entries"]),
  );
  expect(names).toContain("app_transcript_fts_data");
  // Not the key-value table (`_cf_KV` refuses access to its columns) nor SQLite's own tables.
  expect(names).not.toContain("_cf_KV");
  expect(names.some((name) => name.startsWith("sqlite_"))).toBe(false);
});

it("measures one table per request, and its value bytes only when asked", async () => {
  await signIn();

  // A table with values of a known size, written before the route is asked anything.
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
  // The cheap form counts rows and never reads the values: no byte sums, no columns.
  expect(counted.table?.bytes).toBeUndefined();
  expect(counted.table?.columns).toBeUndefined();

  const measured = await read("/api/debug/storage?table=meter_measure&bytes=1");

  // The same figures a direct aggregate gives, in one scan of the table's own payloads.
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
  // 3,000 characters plus the names, so the sum is the values' bytes rather than the rows' count.
  expect(measured.table?.bytes).toBeGreaterThan(3_000);
});

it("counts one key prefix per request, bounded, and continues after its last key", async () => {
  await signIn();

  const prefix = `probe-kv-${crypto.randomUUID()}:`;

  const keys = Array.from(
    { length: KV_KEYS_PER_REQUEST + 1 },
    (_, at) => `${prefix}${String(at).padStart(4, "0")}`,
  );

  // The storage API takes a limited page per call: written in batches, only for the test's own keys.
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

  // The cursor is where the page stopped, so the next request reads the rest and nothing twice.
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

  // Spies on the real handle and the key-value store: a write from any path is visible here.
  const exec = await runInDurableObject(owner(), (_, state) => vi.spyOn(state.storage.sql, "exec"));
  const put = await runInDurableObject(owner(), (_, state) => vi.spyOn(state.storage, "put"));
  const remove = await runInDurableObject(owner(), (_, state) => vi.spyOn(state.storage, "delete"));

  try {
    await read("/api/debug/storage");
    await read("/api/debug/storage?table=meter_read_only");
    await read("/api/debug/storage?table=meter_read_only&bytes=1");
    await read("/api/debug/storage?kv=rows_meter:");

    const statements = exec.mock.calls.map(statementOf);

    // The schema read, the count, the column list and the sums: every one of them a read.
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
  // The test above starts with a fresh meter, so a statement cannot be due yet. This one starts with
  // a window that is more than a minute old: without `rows.withoutFlush` the report's own
  // `PRAGMA table_list` would close it, write the hour's aggregate and prune old hours, making a
  // read-only route the write.
  await signIn();

  const held = await runInDurableObject(owner(), async (agent, state) => {
    const meter = agent["rows"];

    // One statement of its own in the window, then a minute past the window's start.
    meter.sql.exec("SELECT 1 AS one").toArray();

    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 120_000);

    try {
      await agent.storageReport({ table: "app_transcript_text" });

      // Time for a queued flush to land, were one queued.
      await new Promise((resolve) => setTimeout(resolve, 50));

      return {
        hours: (await state.storage.list({ prefix: HOUR_KEY_PREFIX })).size,
        // Counted, not flushed: the statement from before the report is still in the window beside
        // the report's own count. A flush would have emptied the window first.
        selects: meter.snapshot().keys.find((key) => key.statement === "select")?.statements ?? 0,
      };
    } finally {
      clock.mockRestore();
    }
  });

  expect(held.hours).toBe(0);
  expect(held.selects).toBe(2);

  // Outside the scope the same window flushes as it always did: the counts were held, not lost.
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
