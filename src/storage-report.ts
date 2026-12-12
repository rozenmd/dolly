
export const STORAGE_NAME_MAX = 80;

export const KV_KEYS_PER_REQUEST = 200;

export type StorageTable = { name: string; type: string };

export type StorageTableMeasure = {
  name: string;
                                                                                                  
  rows: number;

  columns?: { column: string; bytes: number }[];
                                                                                    
  bytes?: number;
                                                                                        
  rowsRead: number;
                                                                          
  statements: number;
  durationMs: number;
};

export type StorageKvMeasure = {
  prefix: string;
                                                                  
  keys: number;
                                                                                              
  chars: number;
                                                                                             
  truncated: boolean;
                                                                        
  after: string | null;
  durationMs: number;
};

export type StorageReport = {
  now: string;

  databaseSize: number;
                                                                                          
  tables: StorageTable[];
                                                               
  table?: StorageTableMeasure;
                                                                   
  kv?: StorageKvMeasure;
};

export type StorageAsk = { table?: string; kv?: string; after?: string; bytes?: boolean };

const INTERNAL = /^(?:_cf_|sqlite_)/;

const quote = (identifier: string) => `"${identifier.replaceAll('"', '""')}"`;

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
