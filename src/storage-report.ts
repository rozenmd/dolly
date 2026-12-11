/**
 * One object's SQLite storage, for the owner-only `GET /api/debug/storage` route: the used bytes of
 * its database (one property read), the tables it holds (one schema read), and — only when the owner
 * asks for it, one table or one key prefix per request — what one of them stores.
 *
 * Why it is shaped this way:
 *
 * - The used size is O(1) (`ctx.storage.sql.databaseSize`, see rows-meter.ts): used pages, not the
 *   file's size on disk, so freed pages do not count. Nothing here is computed automatically,
 *   stored, or run from a timer: a request asks for one thing and gets it.
 * - Per-table bytes are not available on this platform. Measured by test in the local runtime (the
 *   same workerd SQLite this runs on): `dbstat` is not compiled in (`no such table: dbstat`),
 *   `PRAGMA page_count` and `PRAGMA freelist_count` are refused (`SQLITE_AUTH`), and the key-value
 *   table `_cf_KV` refuses access to its columns (`access to _cf_KV.key is prohibited`). So the
 *   closest honest measures are a table's row count (cheap: SQLite can count through an index) and,
 *   only when asked, the byte length of its values (a full scan of that one table's payloads).
 * - One table or one key prefix per request keeps an answer bounded to that thing, and each answer
 *   says what it cost (`rowsRead`, `statements`, `durationMs`) so the owner can stop before asking
 *   a CPU-bound object for something expensive.
 *
 * Nothing here writes: the statements are one schema read, one `count(*)` over one table, and an
 * optional sum of that table's value lengths; the key-value side only lists one prefix.
 */

/** Longest table name or key prefix one request may ask about. */
export const STORAGE_NAME_MAX = 80;

/**
 * Keys one `?kv=` request lists: a bounded key-value read, so a prefix that holds a hundred thousand
 * entries costs a page of them, and `after` carries on from where the last page stopped.
 */
export const KV_KEYS_PER_REQUEST = 200;

/** One table the object's database holds, as its schema describes it. */
export type StorageTable = { name: string; type: string };

/** What one table holds, and what asking cost. */
export type StorageTableMeasure = {
  name: string;
  /** The table's row count: `count(*)`, which SQLite can answer from an index when it has one. */
  rows: number;
  /**
   * Present only with `bytes=1`: the byte length of every value, per column. Excludes the table's
   * indexes, b-tree and overflow-page overhead, free pages and the key-value table, so the columns
   * of every table add up to less than `databaseSize`.
   */
  columns?: { column: string; bytes: number }[];
  /** The sum of `columns`: the table's value bytes. Present only with `bytes=1`. */
  bytes?: number;
  /** Rows the engine visited for this measure: what the platform bills as rows read. */
  rowsRead: number;
  /** Statements the measure ran, its own `PRAGMA table_info` included. */
  statements: number;
  durationMs: number;
};

/** What one key prefix holds, and what asking cost. */
export type StorageKvMeasure = {
  prefix: string;
  /** Keys read in this request, at most `KV_KEYS_PER_REQUEST`. */
  keys: number;
  /** Serialised characters of the keys and values read: a rough figure, not bytes on disk. */
  chars: number;
  /** True when the prefix holds more keys than this request read: ask again with `after`. */
  truncated: boolean;
  /** The key to continue after, when `truncated`; the last key read. */
  after: string | null;
  durationMs: number;
};

/** What `GET /api/debug/storage` answers. */
export type StorageReport = {
  now: string;
  /**
   * The used bytes of the database, from `sql.databaseSize` (used pages, so freed pages do not
   * count): one property read, no statement.
   */
  databaseSize: number;
  /** Every table this object's schema holds, the key-value and internal ones left out. */
  tables: StorageTable[];
  /** The one table the request measured, when it named one. */
  table?: StorageTableMeasure;
  /** The one key prefix the request counted, when it named one. */
  kv?: StorageKvMeasure;
};

/** What a request asks the object to measure: at most one of a table or a key prefix. */
export type StorageAsk = { table?: string; kv?: string; after?: string; bytes?: boolean };

/** The platform's own tables, which the route never measures. */
const INTERNAL = /^(?:_cf_|sqlite_)/;

/** An SQL identifier, quoted so a name from the schema is never read as SQL. */
const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

/**
 * The tables one object's database holds: one read of the schema (`PRAGMA table_list`), which lists
 * tables, their shadow tables and virtual tables without touching their rows. Internal tables — the
 * key-value store, `sqlite_schema` and the platform's own — are left out: `_cf_KV` refuses access to
 * its columns, and measuring the others says nothing about Dolly's storage.
 */
export function listTables(sql: SqlStorage): StorageTable[] {
  return sql
    .exec<{ schema: string; name: string; type: string }>("PRAGMA table_list")
    .toArray()
    .filter(
      (table) => table.schema === "main" && table.type !== "index" && !INTERNAL.test(table.name),
    )
    .map((table) => ({ name: table.name, type: table.type }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Measure ONE table: its row count, and with `bytes` the byte length of its values per column.
 *
 * `count(*)` alone is the cheap form: SQLite answers it from the smallest index when the table has
 * one, so it never reads the rows' payloads. Adding the length sums forces a scan of the table's
 * leaf pages, which is why it is a separate request rather than part of the count.
 */
export function measureTable(sql: SqlStorage, name: string, bytes: boolean): StorageTableMeasure {
  const started = Date.now();

  if (!bytes) {
    const cursor = sql.exec<{ rows: number }>(`SELECT count(*) AS rows FROM ${quote(name)}`);
    const rows = Number(cursor.one().rows);

    return {
      name,
      rows,
      rowsRead: cursor.rowsRead,
      statements: 1,
      durationMs: Date.now() - started,
    };
  }

  // The columns first: the sums have to name them, and a table's shape is one cheap read.
  const columns = sql
    .exec<{ name: string }>(`PRAGMA table_info(${quote(name)})`)
    .toArray()
    .map((column) => column.name);

  const sums = columns.map(
    (column, at) => `sum(COALESCE(length(CAST(${quote(column)} AS BLOB)), 0)) AS c${at}`,
  );

  const cursor = sql.exec<Record<string, number>>(
    `SELECT count(*) AS rows${sums.map((sum) => `, ${sum}`).join("")} FROM ${quote(name)}`,
  );

  const totals = cursor.one();

  const measured = columns.map((column, at) => ({
    column,
    bytes: Number(totals[`c${at}`] ?? 0),
  }));

  return {
    name,
    rows: Number(totals.rows ?? 0),
    columns: measured,
    bytes: measured.reduce((sum, column) => sum + column.bytes, 0),
    rowsRead: cursor.rowsRead,
    statements: 2,
    durationMs: Date.now() - started,
  };
}

/**
 * Count the keys under one prefix, and how much their values weigh, one bounded page at a time.
 *
 * This is the only way to see the key-value side: SQL access to `_cf_KV` is refused. A page is
 * `KV_KEYS_PER_REQUEST` keys, values included (the storage API has no keys-only listing), and
 * `after` continues from the last key of a truncated page.
 */
export async function measureKv(
  storage: DurableObjectStorage,
  prefix: string,
  after?: string,
): Promise<StorageKvMeasure> {
  const started = Date.now();

  const page = await storage.list<unknown>({
    prefix,
    startAfter: after,
    limit: KV_KEYS_PER_REQUEST,
  });

  let chars = 0;

  for (const [key, value] of page) {
    chars += key.length;

    try {
      chars += JSON.stringify(value)?.length ?? 0;
    } catch {
      // A value JSON cannot express (a circular structure) counts as its key alone.
    }
  }

  const truncated = page.size === KV_KEYS_PER_REQUEST;

  return {
    prefix,
    keys: page.size,
    chars,
    truncated,
    after: truncated ? ([...page.keys()].at(-1) ?? null) : null,
    durationMs: Date.now() - started,
  };
}
