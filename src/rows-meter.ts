import { AsyncLocalStorage } from "node:async_hooks";
import { exceptionDetails } from "./diagnostics";

export type RowsCounters = {
  statements: number;
  rowsRead: number;
  rowsWritten: number;
};

export type RowsCallCounts = Record<string, number>;

export type RowsKeyCounters = RowsCounters & {
  key: string;
  caller: string;
                                                                                           
  statement: string;
};

export type RowsLogLine = {
  event: "rows_read";
  window_s: number;
  total: RowsCounters;
                                                               
  calls: RowsCallCounts;
  top: RowsKeyCounters[];
  other: RowsCounters;
};

export type RowsHour = {
  hour: string;
  since: string;
  total: RowsCounters;
                                                                                
  other: RowsCounters;
  keys: RowsKeyCounters[];
                                                                                            
  calls: RowsCallCounts;
};

export type RowsReport = {
                                                                                               
  since: string | null;
  now: string;

  databaseSize: number;
  hours: RowsHour[];
};

export type RowsTotals = RowsCounters & { calls: RowsCallCounts };

export type RowsAllSession = ({ id: string } & RowsObjectTotals) | { id: string; error: string };

export type RowsObjectTotals = { totals: RowsTotals; databaseSize: number };

export type RowsAllReport = {
                                               
  hours: number;
  owner: RowsReport;
                                                                                                     
  sessions: RowsAllSession[];
                                                         
  total: RowsTotals;
                                                                                                 
  truncated: boolean;
};

export type RowsSnapshot = {
  since: number;
  windowStart: number;
  keys: RowsKeyCounters[];
                                                                 
  calls: RowsCallCounts;
};

type StoredHour = {
  hour: number;
  since: number;
  total: RowsCounters;
  other: RowsCounters;
  keys: RowsKeyCounters[];
                                                                
  calls?: RowsCallCounts;
};

type PendingCursor = {
  cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
  key: string;
  read: number;
  written: number;
};

type PendingWindow = {
  keys: RowsKeyCounters[];
  total: RowsCounters;
  calls: RowsCallCounts;
  since: number;
};

type KeyParts = { caller: string; statement: string };

export type MeteredStorage = {
  readonly sql: SqlStorage;
  transaction<T>(closure: () => Promise<T>): Promise<T>;
};

const FLUSH_INTERVAL_MS = 60_000;

const KEEP_HOURS = 48;

const TOP_KEYS = 25;

const MAX_KEYS = 200;

const HOUR_MS = 3_600_000;

export const HOUR_KEY_PREFIX = "rows_meter:hour:";

const NO_COUNTERS: RowsCounters = { statements: 0, rowsRead: 0, rowsWritten: 0 };

const hourStart = (at: number) => Math.floor(at / HOUR_MS) * HOUR_MS;

const hourKey = (hour: number) => `${HOUR_KEY_PREFIX}${new Date(hour).toISOString()}`;

const add = (into: RowsCounters, from: RowsCounters) => {
  into.statements += from.statements;
  into.rowsRead += from.rowsRead;
  into.rowsWritten += from.rowsWritten;
};

const sum = (entries: readonly RowsCounters[]): RowsCounters => {
  const total: RowsCounters = { ...NO_COUNTERS };

  for (const entry of entries) add(total, entry);

  return total;
};

export const zeroTotals = (): RowsTotals => ({ ...NO_COUNTERS, calls: {} });

export function addTotals(into: RowsTotals, from: RowsTotals) {
  add(into, from);

  for (const [name, count] of Object.entries(from.calls))
    into.calls[name] = (into.calls[name] ?? 0) + count;
}

export function reportTotals(report: RowsReport): RowsTotals {
  const total = zeroTotals();

  for (const hour of report.hours) {
    add(total, hour.total);

    for (const [name, count] of Object.entries(hour.calls))
      total.calls[name] = (total.calls[name] ?? 0) + count;
  }

  return total;
}

const byRowsRead = (a: RowsCounters, b: RowsCounters) =>
  b.rowsRead - a.rowsRead || b.statements - a.statements;

const IDENT = String.raw`[A-Za-z_][A-Za-z0-9_]*`;
const FROM = new RegExp(String.raw`\bfrom\s+(${IDENT})`, "i");
const INTO = new RegExp(String.raw`\binto\s+(${IDENT})`, "i");
const UPDATE = new RegExp(String.raw`^update\s+(${IDENT})`, "i");

const DDL = new RegExp(
  String.raw`^(create|alter|drop)\s+(?:unique\s+)?(table|index|view|trigger)\s+(?:if\s+(?:not\s+)?exists\s+)?(${IDENT})`,
  "i",
);

const MATCH = /\bmatch\b/i;
const FIRST_WORD = /^[a-z]+/i;

export function describeStatement(sql: string): string {
  const text = sql
    .replace(/^\s*(?:--[^\n]*\n\s*)+/, "")
    .trim()
    .replace(/\s+/g, " ");

  const verb = (FIRST_WORD.exec(text)?.[0] ?? "").toLowerCase();

  if (verb === "insert") {
    const table = INTO.exec(text)?.[1]?.toLowerCase();

    return table ? `insert ${table}` : "insert";
  }

  if (verb === "update") {
    const table = UPDATE.exec(text)?.[1]?.toLowerCase();

    return table ? `update ${table}` : "update";
  }

  if (verb === "delete") {
    const table = FROM.exec(text)?.[1]?.toLowerCase();

    return table ? `delete ${table}` : "delete";
  }

  if (verb === "create" || verb === "alter" || verb === "drop") {
    const ddl = DDL.exec(text);

    return ddl ? `${verb} ${ddl[2].toLowerCase()} ${ddl[3].toLowerCase()}` : verb;
  }

  const table = FROM.exec(text)?.[1]?.toLowerCase();

  return MATCH.test(text)
    ? `fts ${(table ?? "?").replace(/_fts$/, "")}`
    : table
      ? `${verb} ${table}`
      : verb;
}

function meteredIterator<T>(
  iterator: IterableIterator<T>,
  settle: () => void,
  finish: () => void,
): IterableIterator<T> {
  return {
    next: () => {
      const result = iterator.next();

      settle();

      if (result.done) finish();

      return result;
    },
    [Symbol.iterator]() {
      return this;
    },
  };
}

function splitKey(key: string): KeyParts {
  const at = key.indexOf("|");

  return { caller: key.slice(0, at), statement: key.slice(at + 1) };
}

export class RowsMeter {
                                                                                   
  readonly sql: SqlStorage;

  readonly storage: MeteredStorage;

  private readonly target: DurableObjectStorage;
  private readonly labels = new AsyncLocalStorage<string>();
  private readonly counts = new Map<string, RowsCounters>();
                                                                     
  private readonly calls = new Map<string, number>();
  private readonly descriptions = new Map<string, string>();
  private readonly pending: PendingCursor[] = [];
  private readonly openedAt = Date.now();
  private windowStart = this.openedAt;
  private prunedHour?: number;
                                                         
  private readonly queued: PendingWindow[] = [];
                                                                                            
  private openTransactions = 0;
                                                                                            
  private held = 0;
                                                                             
  private writing: Promise<void> = Promise.resolve();

  constructor(storage: DurableObjectStorage) {
    this.sql = this.wrapSql(storage.sql);
    this.storage = {
      sql: this.sql,
      transaction: (closure) => this.inTransaction(closure),
    };
    this.target = storage;
  }

  scope<T>(caller: string, run: () => T): T {
    return this.labels.run(caller, run);
  }

  scopeOuter<T>(caller: string, run: () => T): T {
    return this.labels.getStore() === undefined ? this.labels.run(caller, run) : run();
  }

  snapshot(): RowsSnapshot {
    return {
      since: this.openedAt,
      windowStart: this.windowStart,
      keys: [...this.counts].map(([key, counts]) => ({ key, ...splitKey(key), ...counts })),
      calls: Object.fromEntries(this.calls),
    };
  }

  withoutFlush<T>(run: () => T): T {
    this.held += 1;

    try {
      return run();
    } finally {
      this.held = Math.max(0, this.held - 1);
    }
  }

  count(name: string): void {
    try {
      this.closeHour();

      this.calls.set(name, (this.calls.get(name) ?? 0) + 1);
      this.maybeFlush();
    } catch {
                                                 
    }
  }

  flush(): Promise<void> {
    try {
      this.settlePending();
    } catch {
                                                                                          
    }

    if (!this.counts.size && !this.calls.size)
      return this.queued.length ? this.drain() : this.writing;

    const at = Date.now();
    const since = this.windowStart;
    const keys = [...this.counts].map(([key, counts]) => ({ key, ...splitKey(key), ...counts }));
    const calls = Object.fromEntries(this.calls);
    const total = sum(keys);
    const sorted = [...keys].sort(byRowsRead);
    const top = sorted.slice(0, TOP_KEYS);
    const other = sum(sorted.slice(TOP_KEYS));
    const window = Math.max(1, Math.round((at - since) / 1000));

    this.counts.clear();
    this.calls.clear();
    this.windowStart = at;

    console.log(
      JSON.stringify({
        event: "rows_read",
        window_s: window,
        total,
        calls,
        top,
        other,
      } satisfies RowsLogLine),
    );

    this.queued.push({ keys: sorted, total, calls, since });

    return this.drain();
  }

  flushIfDue(): Promise<void> {
    if (
      (!this.counts.size && !this.calls.size) ||
      Date.now() - this.windowStart < FLUSH_INTERVAL_MS
    )
      return this.writing;

    return this.flush();
  }

  async report(hours: number, at = Date.now()): Promise<RowsReport> {
    const databaseSize = this.sql.databaseSize;
    const keep = Math.min(Math.max(Math.trunc(hours), 1), KEEP_HOURS);
    const to = hourStart(at);
    const from = to - (keep - 1) * HOUR_MS;
    const listed = await this.target.list<StoredHour>({ prefix: HOUR_KEY_PREFIX });
    const found: RowsHour[] = [];

    for (const entry of listed.values()) {
      if (entry.hour < from || entry.hour > to) continue;

      found.push({
        hour: new Date(entry.hour).toISOString(),
        since: new Date(entry.since).toISOString(),
        total: entry.total,
        other: entry.other ?? { ...NO_COUNTERS },
        keys: [...entry.keys].sort(byRowsRead).slice(0, MAX_KEYS),
        calls: entry.calls ?? {},
      });
    }

    found.sort((a, b) => a.hour.localeCompare(b.hour));

    return {
      since: found[0]?.since ?? null,
      now: new Date(at).toISOString(),
      databaseSize,
      hours: found,
    };
  }

  private execute<T extends Record<string, SqlStorageValue>>(
    target: SqlStorage,
    query: string,
    bindings: SqlStorageValue[],
  ): SqlStorageCursor<T> {
    let key: string | undefined;

    try {
      this.settlePending();

      this.closeHour();

      key = `${this.labels.getStore() ?? "unscoped"}|${this.describe(query)}`;
    } catch {
                                                      
    }

    const cursor = target.exec<T>(query, ...bindings);

    try {
      if (key === undefined) return cursor;

      const entry: PendingCursor = { cursor, key, read: 0, written: 0 };

      this.pending.push(entry);
      this.record(key, { statements: 1, rowsRead: 0, rowsWritten: 0 });
                                                                                           
      this.settle(entry);
      this.maybeFlush();

      return this.wrapCursor(cursor, entry);
    } catch {
      return cursor;
    }
  }

  private wrapSql(sql: SqlStorage): SqlStorage {
    return {
      exec: <T extends Record<string, SqlStorageValue>>(
        query: string,
        ...bindings: SqlStorageValue[]
      ) => this.execute<T>(sql, query, bindings),
      get databaseSize() {
        return sql.databaseSize;
      },
      Cursor: sql.Cursor,
      Statement: sql.Statement,
    } satisfies SqlStorage;
  }

  private wrapCursor<T extends Record<string, SqlStorageValue>>(
    cursor: SqlStorageCursor<T>,
    entry: PendingCursor,
  ): SqlStorageCursor<T> {
    const settle = () => this.settle(entry);
    const finish = () => this.forget(entry);

    return {
      next: () => {
        try {
          const result = cursor.next();

          if (result.done) finish();

          return result;
        } finally {
          settle();
        }
      },
      toArray: () => {
        try {
          return cursor.toArray();
        } finally {
          settle();
          finish();
        }
      },
      one: () => {
        try {
          return cursor.one();
        } finally {
          settle();
          finish();
        }
      },
      raw: <U extends SqlStorageValue[] = SqlStorageValue[]>() =>
        meteredIterator(cursor.raw<U>(), settle, finish),
      get columnNames() {
        return cursor.columnNames;
      },
      get rowsRead() {
        settle();

        return cursor.rowsRead;
      },
      get rowsWritten() {
        settle();

        return cursor.rowsWritten;
      },
      [Symbol.iterator]: () => meteredIterator(cursor[Symbol.iterator](), settle, finish),
    } satisfies SqlStorageCursor<T>;
  }

  private settle(entry: PendingCursor): void {
    let read: number;
    let written: number;

    try {
      read = entry.cursor.rowsRead;
      written = entry.cursor.rowsWritten;
    } catch {
                                                                                           
      this.forget(entry);

      return;
    }

    const rowsRead = read - entry.read;
    const rowsWritten = written - entry.written;

    if (rowsRead <= 0 && rowsWritten <= 0) return;

    entry.read = read;
    entry.written = written;
    this.record(entry.key, {
      statements: 0,
      rowsRead: Math.max(0, rowsRead),
      rowsWritten: Math.max(0, rowsWritten),
    });
  }

  private settlePending(): void {
    while (this.pending.length) {
      const entry = this.pending.pop();

      if (entry) this.settle(entry);
    }
  }

  private forget(entry: PendingCursor): void {
    const at = this.pending.indexOf(entry);

    if (at >= 0) this.pending.splice(at, 1);
  }

  private record(key: string, counts: RowsCounters): void {
    const into = this.counts.get(key);

    if (into) add(into, counts);
    else this.counts.set(key, { ...counts });
  }

  private describe(query: string): string {
    const known = this.descriptions.get(query);

    if (known !== undefined) return known;

    let description: string;

    try {
      description = describeStatement(query);
    } catch {
      description = "?";
    }

    this.descriptions.set(query, description);

    return description;
  }

  private inTransaction<T>(closure: () => Promise<T>): Promise<T> {
    this.openTransactions += 1;

    const running = this.target.transaction(() => closure());

    const settled = () => {
      this.openTransactions = Math.max(0, this.openTransactions - 1);
      void this.drain();
    };

    running.then(settled, settled);

    return running;
  }

  private drain(): Promise<void> {
    this.writing = this.writing.then(async () => {
      while (this.queued.length && this.openTransactions === 0) {
        const window = this.queued.shift();

        if (!window) break;

        try {
          await this.store(window.keys, window.total, window.calls, window.since);
        } catch (error) {
          console.warn("rows_meter_write_failed", {
            event: "rows_meter_write_failed",
            ...exceptionDetails(error),
          });
        }
      }
    });

    return this.writing;
  }

  private maybeFlush(): void {
                                                                                                   
    if (this.held > 0) return;

    if (Date.now() - this.windowStart < FLUSH_INTERVAL_MS) return;

    void this.flush();
  }

  private closeHour(): void {
    const at = Date.now();

    if (hourStart(at) === hourStart(this.windowStart)) return;

    if (this.held > 0) return;

    if (this.counts.size || this.calls.size) void this.flush();
    else this.windowStart = at;
  }

  private async store(
    keys: readonly RowsKeyCounters[],
    total: RowsCounters,
    calls: RowsCallCounts,
    since: number,
  ): Promise<void> {
                                                                                                   
    const hour = hourStart(since);
    const key = hourKey(hour);
    const stored = await this.target.get<StoredHour>(key);

    const merged: StoredHour = stored ?? {
      hour,
      since,
      total: { ...NO_COUNTERS },
      other: { ...NO_COUNTERS },
      keys: [],
      calls: {},
    };

    merged.other ??= { ...NO_COUNTERS };
    add(merged.total, total);
    merged.since = Math.min(merged.since, since);

    const counted = (merged.calls ??= {});

    for (const [name, count] of Object.entries(calls)) counted[name] = (counted[name] ?? 0) + count;

    for (const entry of keys) {
      const known = merged.keys.find((one) => one.key === entry.key);

      if (known) add(known, entry);
      else merged.keys.push({ ...entry });
    }

    merged.keys.sort(byRowsRead);

    while (merged.keys.length > MAX_KEYS) {
      const dropped = merged.keys.pop();

      if (dropped) add(merged.other, dropped);
    }

    await this.target.put(key, merged);
    await this.prune(hour);
  }

  private async prune(hour: number): Promise<void> {
    if (this.prunedHour === hour) return;

    const cutoff = hour - (KEEP_HOURS - 1) * HOUR_MS;
    const listed = await this.target.list<StoredHour>({ prefix: HOUR_KEY_PREFIX });
    const stale: string[] = [];

    for (const entry of listed.values()) if (entry.hour < cutoff) stale.push(hourKey(entry.hour));

    if (stale.length) await this.target.delete(stale);

    this.prunedHour = hour;
  }
}
