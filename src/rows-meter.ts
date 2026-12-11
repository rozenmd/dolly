import { AsyncLocalStorage } from "node:async_hooks";
import { exceptionDetails } from "./diagnostics";

/**
 * Counts the SQLite rows the Agent's Durable Object reads and writes, and attributes each statement
 * to the operation that ran it and to its shape (table and verb), without logging per statement.
 *
 * A Durable Object SQLite cursor reports `rowsRead` and `rowsWritten`, which is what Cloudflare
 * bills and what its analytics show; reading them here makes the object's own figures comparable
 * with those. Every SQL statement in the object goes through `storage.sql.exec`, so wrapping that
 * handle once (and handing the wrapped handle to Dolly's stores and to the storage library) covers
 * them all.
 *
 * Aggregated in memory, one flush window at a time: at most one JSON log line a minute while
 * something is being counted, and the same window merged into one key-value entry per UTC hour so
 * it can be read back without logs. Flushing only happens from a statement or the alarm, never
 * from a timer: the object is never kept awake for it, and an unflushed window is lost on eviction
 * (at most about a minute of counts).
 *
 * Key-value storage calls (`ctx.storage.get/put/list/delete`) are mostly NOT counted: they are made
 * from hundreds of call sites in the object, so covering them would mean threading a wrapped storage
 * everywhere; this meter counts what goes through `storage.sql`. The few calls the session-object
 * programme adds to a hot path — `owner`'s `sessionFacts` pushes, the `status` RPC it serves and the
 * owner-services RPCs a session object borrows — are counted by name with `count()`, in the same
 * window, hour entry and report.
 */

/** Statements and rows for one caller, statement description, flush window or hour. */
export type RowsCounters = {
  statements: number;
  rowsRead: number;
  rowsWritten: number;
};

/**
 * Non-SQL work counted in the same window and hour: the key-value calls and the RPCs `owner`
 * serves for session objects. They are billed as rows too, and no SQL cursor can see them, so they
 * are counted by name where the call is made (`count`). Names are a handful of literals in
 * agent.ts, never anything a request carries, so the map cannot grow with traffic.
 */
export type RowsCallCounts = Record<string, number>;

/** One `${caller}|${statement}` bucket. */
export type RowsKeyCounters = RowsCounters & {
  key: string;
  caller: string;
  /** The statement's table and verb, from its SQL text only: `select session_list`, ... */
  statement: string;
};

/** The one log line a flush writes (`event":"rows_read"`), for people reading Worker logs. */
export type RowsLogLine = {
  event: "rows_read";
  window_s: number;
  total: RowsCounters;
  /** The non-SQL calls counted in the same window, by name. */
  calls: RowsCallCounts;
  top: RowsKeyCounters[];
  other: RowsCounters;
};

/** One stored UTC hour: what `GET /api/debug/rows` returns per hour. */
export type RowsHour = {
  hour: string;
  since: string;
  total: RowsCounters;
  /** Keys past the cap, summed, so `keys` + `other` still add up to `total`. */
  other: RowsCounters;
  keys: RowsKeyCounters[];
  /** The non-SQL calls counted that hour, by name: the key-value and RPC cost rows miss. */
  calls: RowsCallCounts;
};

/** The debug route's response: the retained hours, oldest first. */
export type RowsReport = {
  /** When the earliest retained hour started counting, ISO, or null before the first flush. */
  since: string | null;
  now: string;
  /**
   * The used part of the object's SQLite file, in bytes, from the platform's `sql.databaseSize`: one
   * property read, no statement and no scan. workerd computes it as (page_count − freelist_count) ×
   * page_size, so it is the pages holding data, not the file's size on disk: pages freed by a delete
   * stop counting, and the number can fall even though SQLite still keeps them in the file. It is the
   * figure to watch against the per-object limit, which may count free pages too. It covers
   * everything the object stores — Pi's tables, the app tables, the transcript index and the
   * key-value store — and says nothing about how much of it is any one table.
   */
  databaseSize: number;
  hours: RowsHour[];
};

/** One object's totals over a whole window: every hour's counters summed and calls added up. */
export type RowsTotals = RowsCounters & { calls: RowsCallCounts };

/** One session object's entry in `GET /api/debug/rows/all`: its totals and database size, or why it did not answer. */
export type RowsAllSession = ({ id: string } & RowsObjectTotals) | { id: string; error: string };

/**
 * What one object answers `GET /api/debug/rows/all` about itself: its window's counters summed, and
 * its own database size. Both cross the RPC boundary, so neither the report nor its key list does.
 */
export type RowsObjectTotals = { totals: RowsTotals; databaseSize: number };

/**
 * What `GET /api/debug/rows/all` answers: `owner`'s own report, one entry per session object it
 * recorded a home for, and the grand total over all of them. Nothing here is stored: the route
 * asks the objects it names, and only when it is called.
 */
export type RowsAllReport = {
  /** The window asked for, in hours (1–48). */
  hours: number;
  owner: RowsReport;
  /** The session objects read, newest first; one that failed carries `error` instead of `totals`. */
  sessions: RowsAllSession[];
  /** `owner` plus every session object that answered. */
  total: RowsTotals;
  /** True when more session objects exist than were read: the newest `ROWS_ALL_CAP` are read. */
  truncated: boolean;
};

/** The window's counters so far, without flushing them. For tests and diagnostics. */
export type RowsSnapshot = {
  since: number;
  windowStart: number;
  keys: RowsKeyCounters[];
  /** The non-SQL calls counted in the window so far, by name. */
  calls: RowsCallCounts;
};

/** One hour's aggregate as stored: numbers and plain objects, in ONE key-value entry. */
type StoredHour = {
  hour: number;
  since: number;
  total: RowsCounters;
  other: RowsCounters;
  keys: RowsKeyCounters[];
  /** Absent from an entry written before calls were counted. */
  calls?: RowsCallCounts;
};

/** A statement being consumed: its counters grow as its cursor is iterated. */
type PendingCursor = {
  cursor: SqlStorageCursor<Record<string, SqlStorageValue>>;
  key: string;
  read: number;
  written: number;
};

/** A closed window waiting to be merged into its hour's key-value entry. */
type PendingWindow = {
  keys: RowsKeyCounters[];
  total: RowsCounters;
  calls: RowsCallCounts;
  since: number;
};

/** The caller and statement of a `${caller}|${statement}` key. A caller never contains `|`. */
type KeyParts = { caller: string; statement: string };

/** What the storage library needs from the storage it is opened on (`pi-durable`'s type). */
export type MeteredStorage = {
  readonly sql: SqlStorage;
  transaction<T>(closure: () => Promise<T>): Promise<T>;
};

/** One log line a minute at most, only while statements are being counted. */
const FLUSH_INTERVAL_MS = 60_000;

/** Hours of per-hour aggregates kept (and returned at most), pruned once an hour. */
const KEEP_HOURS = 48;

/** Log-line buckets; everything past them is summed into `other`. */
const TOP_KEYS = 25;

/** Distinct keys one stored hour keeps; the rest are summed into its `other`, so a busy hour can
 * never grow past the key-value entry size limit. */
const MAX_KEYS = 200;

const HOUR_MS = 3_600_000;

/** One key-value entry per UTC hour, the only storage this adds. */
export const HOUR_KEY_PREFIX = "rows_meter:hour:";

const NO_COUNTERS: RowsCounters = { statements: 0, rowsRead: 0, rowsWritten: 0 };

/** The start of the UTC hour `at` falls in, in ms. */
const hourStart = (at: number) => Math.floor(at / HOUR_MS) * HOUR_MS;

/** The key-value key an hour's aggregate lives under. */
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

/** The empty totals one object's window is summed into. */
export const zeroTotals = (): RowsTotals => ({ ...NO_COUNTERS, calls: {} });

/** Add `from` into `into`: how `GET /api/debug/rows/all` builds its grand total. */
export function addTotals(into: RowsTotals, from: RowsTotals) {
  add(into, from);

  for (const [name, count] of Object.entries(from.calls))
    into.calls[name] = (into.calls[name] ?? 0) + count;
}

/** A report's window totals: every hour's counters summed and its calls added together. */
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

/**
 * The table and verb a statement works on, from its SQL text alone (never its bound values): the
 * parts that say which operation costs rows. Derived once per distinct statement string.
 */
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

  // Full-text search reads a virtual table beside its content table: name it for the content.
  return MATCH.test(text)
    ? `fts ${(table ?? "?").replace(/_fts$/, "")}`
    : table
      ? `${verb} ${table}`
      : verb;
}

/**
 * Wrap an iterator (a cursor's rows or raw rows) so each step settles the cursor's counters, and
 * the cursor is dropped once the iterator is exhausted.
 */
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

/** The caller and statement of a `${caller}|${statement}` key. */
function splitKey(key: string): KeyParts {
  const at = key.indexOf("|");

  return { caller: key.slice(0, at), statement: key.slice(at + 1) };
}

/**
 * The object's one row counter: the wrapped `storage.sql` handle everything executes through, the
 * caller scopes statements are attributed to, the in-memory window and its flush.
 */
export class RowsMeter {
  /** The wrapped SQLite handle: every statement executed through it is counted. */
  readonly sql: SqlStorage;

  /** The storage to open the library on, so its statements go through the wrapped handle. */
  readonly storage: MeteredStorage;

  private readonly target: DurableObjectStorage;
  private readonly labels = new AsyncLocalStorage<string>();
  private readonly counts = new Map<string, RowsCounters>();
  /** Non-SQL calls counted in this window, by name (see `count`). */
  private readonly calls = new Map<string, number>();
  private readonly descriptions = new Map<string, string>();
  private readonly pending: PendingCursor[] = [];
  private readonly openedAt = Date.now();
  private windowStart = this.openedAt;
  private prunedHour?: number;
  /** Closed windows whose hour write has not run yet. */
  private readonly queued: PendingWindow[] = [];
  /** Wrapped storage transactions open right now: no key-value write may run inside one. */
  private openTransactions = 0;
  /** Depth of `withoutFlush` scopes: while one is open, no statement flushes the window. */
  private held = 0;
  /** Serialises hour writes so two flushes never lose each other's merge. */
  private writing: Promise<void> = Promise.resolve();

  constructor(storage: DurableObjectStorage) {
    this.sql = this.wrapSql(storage.sql);
    this.storage = {
      sql: this.sql,
      transaction: (closure) => this.inTransaction(closure),
    };
    this.target = storage;
  }

  /**
   * Attribute the work `run` does, and everything it awaits, to `caller`. Work started inside the
   * scope keeps it after it returns; statements outside any scope count as `unscoped`.
   */
  scope<T>(caller: string, run: () => T): T {
    return this.labels.run(caller, run);
  }

  /**
   * Label work with `caller` only when no caller is active. HTTP-route labels use this: the route
   * already has its own caller, and a server-side call into the same method (a tool, a webhook)
   * keeps its label instead of being relabelled as a request nobody made.
   */
  scopeOuter<T>(caller: string, run: () => T): T {
    return this.labels.getStore() === undefined ? this.labels.run(caller, run) : run();
  }

  /** A copy of the window's counters so far, without flushing them. */
  snapshot(): RowsSnapshot {
    return {
      since: this.openedAt,
      windowStart: this.windowStart,
      keys: [...this.counts].map(([key, counts]) => ({ key, ...splitKey(key), ...counts })),
      calls: Object.fromEntries(this.calls),
    };
  }

  /**
   * Run statements that must not be what writes the window: while `run` is open, its statements are
   * still counted, but neither the one-a-minute flush nor an hour boundary writes the hour's
   * aggregate or prunes old ones. A diagnostic read route (the storage report) uses this: on an
   * otherwise idle object it would otherwise be the write, and a read-only route must stay read-only.
   * The counts are not lost — the next statement outside the scope, or the alarm, flushes them.
   *
   * `run` must be synchronous: the scope closes when it returns, so an awaited call inside it would
   * run partly outside the scope.
   */
  withoutFlush<T>(run: () => T): T {
    this.held += 1;

    try {
      return run();
    } finally {
      this.held = Math.max(0, this.held - 1);
    }
  }

  /**
   * Count one call that the SQL cursor cannot see: one key-value entry read or written, or one RPC
   * `owner` serves for a session object. One Map write, no storage, no log line of its own, and the
   * same one-a-minute flush a statement gets: without it, a stream of calls on an otherwise idle
   * object — a remote child pushing facts while `owner` has no harness work to arm its alarm —
   * would sit unflushed in memory for the rest of the UTC hour, invisible to every report.
   */
  count(name: string): void {
    try {
      this.closeHour();

      this.calls.set(name, (this.calls.get(name) ?? 0) + 1);
      this.maybeFlush();
    } catch {
      // Counting never changes what a call does.
    }
  }

  /**
   * Close the window: log one line, and queue it for its UTC hour's stored aggregate. Called from
   * the next counted statement after a minute (or at an hour boundary), and from the alarm; a
   * no-op when nothing was counted.
   */
  flush(): Promise<void> {
    try {
      this.settlePending();
    } catch {
      // A counter that cannot be read any more is dropped, never an error for the caller.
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

    // One line, no per-statement or per-row logging.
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

  /**
   * The alarm's flush: the same window, but only once a minute has passed. Alarms can come every
   * couple of seconds while the session list fills or drains, and each one must not log or write.
   */
  flushIfDue(): Promise<void> {
    if (
      (!this.counts.size && !this.calls.size) ||
      Date.now() - this.windowStart < FLUSH_INTERVAL_MS
    )
      return this.writing;

    return this.flush();
  }

  /**
   * The retained hours' aggregates, oldest first, for the owner-only debug routes: the `hours`
   * ending with the one `at` falls in, plus the size of the object's own database.
   *
   * `at` is when the window ends. It defaults to now; a caller that adds several objects together
   * (`GET /api/debug/rows/all`) captures it once and passes the same moment to every object it sums,
   * so an hour boundary crossed mid-read cannot drop one object's bucket while another's is kept.
   * Both bounds come from `at`, so an hour another object stored after it is not part of this window.
   *
   * The size is the platform handle's own `databaseSize` property (bytes): one read of a number the
   * platform already keeps, so a report costs no statement, no scan and no extra storage call — an
   * object can be asked about itself as often as the owner likes.
   */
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

  /** One statement: count it, then hand back a cursor whose every step settles its rows. */
  private execute<T extends Record<string, SqlStorageValue>>(
    target: SqlStorage,
    query: string,
    bindings: SqlStorageValue[],
  ): SqlStorageCursor<T> {
    let key: string | undefined;

    try {
      this.settlePending();

      // The window at an hour boundary closes where it was counted, even when a flush just left
      // it empty: the next hour starts clean before this statement is recorded.
      this.closeHour();

      key = `${this.labels.getStore() ?? "unscoped"}|${this.describe(query)}`;
    } catch {
      // Metering never changes what a statement does.
    }

    // Outside the guard: a failing statement fails exactly as it did before.
    const cursor = target.exec<T>(query, ...bindings);

    try {
      if (key === undefined) return cursor;

      const entry: PendingCursor = { cursor, key, read: 0, written: 0 };

      this.pending.push(entry);
      this.record(key, { statements: 1, rowsRead: 0, rowsWritten: 0 });
      // Writes are already applied; a SELECT's rows are counted as its cursor is consumed.
      this.settle(entry);
      this.maybeFlush();

      return this.wrapCursor(cursor, entry);
    } catch {
      return cursor;
    }
  }

  /**
   * The wrapped handle. Built member by member rather than proxied: the only thing that needs
   * intercepting is `exec`, and the rest are forwarded to the real handle as they are.
   */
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

  /**
   * The wrapped cursor: the same cursor, with every way of reading its rows settling its counters
   * first. Wrapping the real methods (not proxying property reads) keeps `this` on the cursor.
   */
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

  /** Read a cursor's counters and add what grew since it was last read. Never throws. */
  private settle(entry: PendingCursor): void {
    let read: number;
    let written: number;

    try {
      read = entry.cursor.rowsRead;
      written = entry.cursor.rowsWritten;
    } catch {
      // The cursor belongs to a transaction that has ended: keep what was counted already.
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

  /** Settle the cursors of the statements before this one, then drop them. */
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

  /**
   * Run a storage transaction, holding hour writes until it settles: a key-value write made inside
   * it would roll back with it, losing counts from before the transaction.
   */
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

  /** Merge queued windows into their hour keys, once no wrapped transaction is open. */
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
    // A statement inside `withoutFlush` counts, but never closes the window: the flush is a write.
    if (this.held > 0) return;

    if (Date.now() - this.windowStart < FLUSH_INTERVAL_MS) return;

    void this.flush();
  }

  /**
   * Start a new window when the UTC hour moved, so a window never spans a boundary and every count
   * is stored under the hour it was counted in. Statements and counted calls both call this.
   *
   * Inside `withoutFlush` a window that has counts is left open rather than flushed: the flush is
   * what writes. It closes at the next statement outside the scope, and `store` files its counts
   * under the hour the window started in, so nothing lands in the wrong hour.
   */
  private closeHour(): void {
    const at = Date.now();

    if (hourStart(at) === hourStart(this.windowStart)) return;

    if (this.held > 0) return;

    if (this.counts.size || this.calls.size) void this.flush();
    else this.windowStart = at;
  }

  /** Merge a closed window into its hour's one key-value entry, then prune old hours. */
  private async store(
    keys: readonly RowsKeyCounters[],
    total: RowsCounters,
    calls: RowsCallCounts,
    since: number,
  ): Promise<void> {
    // The window's own hour: a window flushed after a boundary still belongs where it was counted.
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

    // Keep the busiest keys; the rest move into `other`, so `keys` + `other` = `total` still.
    merged.keys.sort(byRowsRead);

    while (merged.keys.length > MAX_KEYS) {
      const dropped = merged.keys.pop();

      if (dropped) add(merged.other, dropped);
    }

    await this.target.put(key, merged);
    await this.prune(hour);
  }

  /** Drop hours past the retention once per hour, so the aggregate never grows without bound. */
  private async prune(hour: number): Promise<void> {
    if (this.prunedHour === hour) return;

    const cutoff = hour - (KEEP_HOURS - 1) * HOUR_MS;
    const listed = await this.target.list<StoredHour>({ prefix: HOUR_KEY_PREFIX });
    const stale: string[] = [];

    for (const entry of listed.values()) if (entry.hour < cutoff) stale.push(hourKey(entry.hour));

    if (stale.length) await this.target.delete(stale);

    // Only once it succeeded: a failed prune is retried by the next flush.
    this.prunedHour = hour;
  }
}
