import type { ConversationId, Cursor } from "@earendil-works/pi-durable";
import {
  NO_COUNTS,
  driftFields,
  resolveWorkspaces,
  type BuiltSessionRow,
  type SessionLineage,
  type SessionListCounts,
} from "./session-list";
import type { SavedSession, SessionScope } from "./session-contracts";
import { addCounts, byUpdatedAt, remoteRows, type RemoteSessionsView } from "./session-facts";

/**
 * The owner's session list, stored: one row per session in the Agent's SQLite, so serving a
 * scope is one indexed SELECT plus the in-memory roll-ups instead of a live build of every
 * session (session-list.ts {@link buildSessionRow} does the building).
 *
 * Three tables:
 *
 * - `session_list`: the row as it is served (`row`, JSON, redacted when it was built) with the
 *   columns each scope query filters and sorts by.
 * - `session_list_dirty`: the sessions whose row may no longer match its inputs. A writer marks
 *   its session here (Agent sessionsChanged) and the next list rebuilds it before serving; a dirty
 *   row is never served.
 * - `session_list_meta`: the row-shape version, the redaction fingerprint the rows were built
 *   against, and the completion marker of the first fill. A mismatch means every row is rebuilt
 *   (in the background) and, until it is, the live listing serves as it did before this table.
 */

/** Bumped when a stored row's shape changes: every row is rebuilt in the background. */
export const ROW_VERSION = 1;

/** Rows the rotating drift sweep compares with a live build after a list response. */
export const SWEEP_ROWS = 25;

/** Rows one fill slice builds before the object runs other work. */
export const FILL_SLICE = 50;

/** Conversations one presence slice checks for a row the store never heard of. */
export const PRESENCE_SLICE = 200;

/** Bounded background maintenance: one task per invocation, small batches and a time cap. */
export const MAINTENANCE_FILL_ROWS = 50;
export const MAINTENANCE_SWEEP_ROWS = 5;
export const MAINTENANCE_PRESENCE_IDS = 25;
export const MAINTENANCE_DRAIN_ROWS = 50;
export const MAINTENANCE_BUDGET_MS = 100;

/** SQLite rows or dirty IDs one synchronous write batch holds. */
const WRITE_BATCH = 50;

/** Durable scan progress: the last conversation checked and the page it came from. */
type ScanProgress = { after: number; cursor?: Cursor };

/** Accept the object form and the older build's bare conversation-ID cursor. */
function scanProgress(value: ScanProgress | ConversationId | undefined) {
  if (value === undefined) return undefined;

  // SAFETY: an object cursor is the only stored shape with an `after` field; a legacy cursor is
  // a conversation ID (a number).
  if (Object.hasOwn(value as object, "after")) {
    // SAFETY: the `after` field identifies the object branch above.
    return value as ScanProgress;
  }

  return { after: Number(value) };
}

/**
 * Most dirty rows one list request rebuilds itself. Above it (a global writer, a secret change, a
 * row-version change) a request serves the live build it always did and the dirty rows are
 * rebuilt in background slices, so no request ever rebuilds the whole table.
 */
export const DIRTY_LIMIT = 50;

/** Dirty rows one background pass rebuilds before it returns to the sweep and the presence guard. */
export const DRAIN_SLICE = 50;

const VERSION_KEY = "row-shape";
const REDACTION_KEY = "redaction";
const FILLED_KEY = "filled";
const MARK_KEY = "dirty-mark";
const FILL_CURSOR_KEY = "session-list:fill-cursor";
const FILL_SCAN_KEY = "session-list:fill-scanned";
const PRESENCE_CURSOR_KEY = "session-list:presence-cursor";
const FILL_ACTIVE_KEY = "fill-active";
const FILL_RESTARTS_KEY = "fill-restarts";
const MAINTENANCE_KEY = "maintenance";
const LAST_TASK_PREFIX = "last-";

/** What a served scope needs: the row JSON in order, the lineage walk's inputs and the counts. */
export type ServedList = {
  entries: ServedEntry[];
  lineage: SessionLineage;
  counts: SessionListCounts;
  /** When a stored row's cached readiness expires, for the conditional read's freshness. */
  expiry: number;
  /**
   * The rows of sessions that run in their own Durable Object, which the table cannot hold (their
   * ids name no conversation here). Merged after the stored rows when the scope is assembled; empty
   * or absent while nothing is homed.
   */
  remote?: readonly SavedSession[];
};

export type ServedEntry = {
  id: string;
  parentId?: string | undefined;
  workspaceId?: string | undefined;
  /** The row's JSON, with `workspaceId` as it was built (see {@link assembleServed}). */
  text: string;
  /** The `workspaceId` inside `text`, so an unchanged one needs no re-serialization. */
  rowWorkspace?: string | undefined;
};

/** What the store needs from the Agent: the builder every row comes from, and the clock. */
export type SessionListStoreDeps = {
  storage: DurableObjectStorage;
  /** Build one row live, through the same builder the full listing uses. */
  build: (conversationId: ConversationId) => Promise<BuiltSessionRow | null>;
  /** Every conversation's ID, in pages, for the first fill and the presence guard. */
  conversations: (
    cursor: Cursor | undefined,
    limit: number,
  ) => Promise<{ ids: ConversationId[]; next?: Cursor }>;
  now: () => number;
};

/** The scope predicates, each of which the `session_list_scope` index serves as a prefix. */
const SCOPE_WHERE: Record<SessionScope, string> = {
  all: "1",
  active: "kind != 'review' AND archived = 0",
  archived: "archived = 1 AND kind != 'review'",
  reviews: "kind = 'review'",
  pinned: "kind = 'review' AND archived = 0 AND pinned = 1",
};

export class SessionListStore {
  constructor(
    private readonly sql: SqlStorage,
    private readonly deps: SessionListStoreDeps,
  ) {
    sql.exec(`CREATE TABLE IF NOT EXISTS session_list (
      conversation_id TEXT PRIMARY KEY,
      public_id TEXT NOT NULL,
      parent_id TEXT,
      workspace_id TEXT,
      row_workspace TEXT,
      running INTEGER NOT NULL DEFAULT 0,
      kind TEXT NOT NULL,
      archived INTEGER NOT NULL,
      pinned INTEGER NOT NULL,
      sort_at REAL NOT NULL,
      pull_key TEXT,
      ready_expires INTEGER,
      row TEXT NOT NULL,
      built_version INTEGER NOT NULL,
      built_at INTEGER NOT NULL,
      last_checked_at INTEGER NOT NULL DEFAULT 0
    )`);
    // A table created by an earlier row shape gets the sweep cursor column too.

    const columns = new Set(
      sql
        .exec<{ name: string }>("PRAGMA table_info(session_list)")
        .toArray()
        .map((column) => column.name),
    );

    if (!columns.has("last_checked_at"))
      sql.exec("ALTER TABLE session_list ADD COLUMN last_checked_at INTEGER NOT NULL DEFAULT 0");

    // One composite index serves every scope: each predicate is a prefix of it.
    sql.exec(`CREATE INDEX IF NOT EXISTS session_list_scope
      ON session_list(kind, archived, pinned, sort_at DESC)`);
    sql.exec(`CREATE INDEX IF NOT EXISTS session_list_public ON session_list(public_id)`);
    sql.exec(`CREATE INDEX IF NOT EXISTS session_list_built ON session_list(built_at)`);
    sql.exec(
      `CREATE INDEX IF NOT EXISTS session_list_checked ON session_list(last_checked_at, built_at)`,
    );
    sql.exec(`CREATE INDEX IF NOT EXISTS session_list_pull ON session_list(pull_key)`);
    sql.exec(`CREATE INDEX IF NOT EXISTS session_list_ready ON session_list(ready_expires)`);
    sql.exec(`CREATE TABLE IF NOT EXISTS session_list_dirty (
      id TEXT PRIMARY KEY,
      at INTEGER NOT NULL
    )`);
    sql.exec(`CREATE TABLE IF NOT EXISTS session_list_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`);
  }

  private meta(key: string) {
    return this.sql
      .exec<{ value: string }>("SELECT value FROM session_list_meta WHERE key = ?", key)
      .toArray()[0]?.value;
  }

  private setMeta(key: string, value: string) {
    this.sql.exec(
      `INSERT INTO session_list_meta (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      key,
      value,
    );
  }

  /** A fill may only publish and checkpoint while its own redaction generation is current. */
  private generationCurrent(redaction: string) {
    const current = this.meta(REDACTION_KEY);

    return current === undefined || current === redaction;
  }

  /**
   * One background task at a time, claimed through SQLite so an object reset cannot forget the
   * last run. A claim writes before the task starts, so a crash waits one interval rather than
   * looping on every request.
   */
  claimTask(task: "fill" | "drain" | "sweep" | "presence", now: number, intervalMs: number) {
    const key = `${LAST_TASK_PREFIX}${task}`;
    const previous = Number(this.meta(key) ?? 0);

    if (previous !== 0 && now - previous < intervalMs) return false;

    this.setMeta(key, String(now));

    return true;
  }

  /** The last claim time for a task, or 0 when it has never run. */
  taskLastRun(task: "sweep" | "presence") {
    return Number(this.meta(`${LAST_TASK_PREFIX}${task}`) ?? 0);
  }

  /** The first fill chunk in this object: a marker left by a reset means this run restarted. */
  beginFillRun() {
    const restarts = Number(this.meta(FILL_RESTARTS_KEY) ?? 0);
    const active = this.meta(FILL_ACTIVE_KEY) !== undefined;

    if (active) this.setMeta(FILL_RESTARTS_KEY, String(restarts + 1));
    this.setMeta(FILL_ACTIVE_KEY, "1");

    return active ? restarts + 1 : restarts;
  }

  endFillRun() {
    this.sql.exec("DELETE FROM session_list_meta WHERE key = ?", FILL_ACTIVE_KEY);
  }

  /**
   * The conversation scan finished, but a writer may have marked rows after the scan's snapshot.
   * Keep filling until those marks are at or below DIRTY_LIMIT; only then is the table ready.
   */
  markFillScanned() {
    this.setMeta(FILL_SCAN_KEY, "1");
  }

  fillScanComplete() {
    return this.meta(FILL_SCAN_KEY) !== undefined;
  }

  /** Publish completion and forget the scan marker. */
  setFilled(now = this.deps.now()) {
    this.setMeta(FILLED_KEY, String(now));
    this.sql.exec("DELETE FROM session_list_meta WHERE key = ?", FILL_SCAN_KEY);
  }

  /** Whether every row was built by this shape and against these secrets, and the fill finished. */
  ready(redaction: string) {
    return (
      this.meta(VERSION_KEY) === String(ROW_VERSION) &&
      this.meta(REDACTION_KEY) === redaction &&
      this.meta(FILLED_KEY) !== undefined
    );
  }

  /**
   * Take this build's shape and redaction fingerprint. When either changed, every stored row may
   * be wrong: mark them all for rebuild (and drop the completion marker), so the live listing
   * serves until the background fill rebuilt them. Returns whether the store is ready after this.
   */
  adopt(redaction: string) {
    const version = this.meta(VERSION_KEY);
    const secrets = this.meta(REDACTION_KEY);

    if (version !== undefined && version !== String(ROW_VERSION)) {
      this.sql.exec("DELETE FROM session_list_meta WHERE key = ?", FILLED_KEY);
      this.markAllDirty();
    }

    // A secret added or removed since changes what a stored title, status or error may say.
    if (secrets !== undefined && secrets !== redaction) {
      this.sql.exec("DELETE FROM session_list_meta WHERE key = ?", FILLED_KEY);
      this.markAllDirty();
    }

    this.setMeta(VERSION_KEY, String(ROW_VERSION));
    this.setMeta(REDACTION_KEY, redaction);

    return this.ready(redaction);
  }

  /**
   * The newest mark issued so far. A drain takes this before it builds anything and clears only
   * the marks at or before it, so a writer that marks the same session while its row is being
   * built keeps its mark, and the next list rebuilds the row again.
   */
  dirtySnapshot() {
    return Number(this.meta(MARK_KEY) ?? 0);
  }

  /**
   * The next mark. Marks order strictly (one counter, never the clock), so two writes in the same
   * millisecond still order, and a repeated mark always supersedes the older one for that session
   * (`ON CONFLICT ... DO UPDATE`): a mark is never dropped by being repeated.
   */
  private nextMark() {
    const mark = this.dirtySnapshot() + 1;

    this.setMeta(MARK_KEY, String(mark));

    return mark;
  }

  /** Mark these sessions' rows for rebuild. Unknown IDs cost nothing but a build that finds none. */
  markDirty(ids: Iterable<string>) {
    const mark = this.nextMark();
    let marked = 0;

    // One transaction for the whole batch, through the storage API (SQL BEGIN is refused).
    this.deps.storage.transactionSync(() => {
      for (const id of ids)
        if (id)
          marked += this.sql.exec(
            `INSERT INTO session_list_dirty (id, at) VALUES (?, ?)
             ON CONFLICT (id) DO UPDATE SET at = excluded.at`,
            id,
            mark,
          ).rowsWritten;
    });

    return marked;
  }

  /** A change that does not know its sessions: every stored row is rebuilt. */
  markAllDirty() {
    this.sql.exec(
      `INSERT INTO session_list_dirty (id, at) SELECT conversation_id, ? FROM session_list
       WHERE true
       ON CONFLICT (id) DO UPDATE SET at = excluded.at`,
      this.nextMark(),
    );
  }

  /** A pull request changed: only the rows showing it are rebuilt. */
  markPullDirty(key: string) {
    this.sql.exec(
      `INSERT INTO session_list_dirty (id, at)
       SELECT conversation_id, ? FROM session_list WHERE pull_key = ?
       ON CONFLICT (id) DO UPDATE SET at = excluded.at`,
      this.nextMark(),
      key,
    );
  }

  /**
   * The running dot, exactly: the live task graph is cheap to scan (one page per task status) and
   * a session that started or stopped running since its row was built must show it. Returns how
   * many rows it marked, so a caller that compares the table with a live build can skip when the
   * difference is only this.
   */
  syncRunning(live: Iterable<string>, limit = Infinity) {
    const ids = [...live];
    const placeholders = ids.map(() => "?").join(",");
    let remaining = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : -1;
    let marked = 0;

    if (remaining !== 0)
      // Rows that were running and are not any more (a run ended without a writer reaching us).
      // A row already waiting for a rebuild needs no newer mark: moving its mark forward would
      // make an in-flight fill unable to clear it.
      marked += this.sql.exec(
        `INSERT INTO session_list_dirty (id, at)
         SELECT conversation_id, ? FROM session_list WHERE running = 1${
           ids.length ? ` AND conversation_id NOT IN (${placeholders})` : ""
         } AND NOT EXISTS (
           SELECT 1 FROM session_list_dirty d
           WHERE d.id = session_list.conversation_id OR d.id = session_list.public_id
         )
         LIMIT ?`,
        this.nextMark(),
        ...ids,
        remaining,
      ).rowsWritten;

    remaining = remaining < 0 ? -1 : Math.max(0, remaining - marked);

    for (const id of ids) {
      if (remaining === 0) break;

      const row = this.sql
        .exec<{ running: number }>("SELECT running FROM session_list WHERE conversation_id = ?", id)
        .toArray()[0];

      // A session that started running, or one the table has no row for yet.
      if ((row?.running === 0 || row === undefined) && !this.dirtyFor(String(id))) {
        const added = this.markDirty([id]);

        marked += added;

        if (remaining > 0) remaining = Math.max(0, remaining - added);
      }
    }

    return marked;
  }

  /**
   * Rows whose cached pull readiness expired: their `pr_ready` attention may no longer stand
   * (attention.ts READY_FRESH_MS). Cheap: one indexed range query per list response.
   */
  markExpired(now = this.deps.now(), limit = Infinity) {
    const budget = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : -1;

    if (budget === 0) return 0;

    return this.sql.exec(
      `INSERT INTO session_list_dirty (id, at)
       SELECT conversation_id, ? FROM session_list
       WHERE ready_expires IS NOT NULL AND ready_expires <= ?
       AND NOT EXISTS (
         SELECT 1 FROM session_list_dirty d
         WHERE d.id = session_list.conversation_id OR d.id = session_list.public_id
       )
       LIMIT ?`,
      this.nextMark(),
      now,
      budget,
    ).rowsWritten;
  }

  dirtyCount() {
    return (
      this.sql
        .exec<{ count: number }>("SELECT COUNT(*) AS count FROM session_list_dirty")
        .toArray()[0]?.count ?? 0
    );
  }

  /**
   * Mark that a list request has work for the table. The marker is durable, so an alarm remains
   * meaningful after an object reset; an unrelated alarm must not start a fill merely because the
   * table exists.
   */
  requestMaintenance() {
    this.setMeta(MAINTENANCE_KEY, "1");
  }

  clearMaintenance() {
    this.sql.exec("DELETE FROM session_list_meta WHERE key = ?", MAINTENANCE_KEY);
  }

  /** Whether a list request has queued background table work. */
  needsBackgroundWork() {
    return this.meta(MAINTENANCE_KEY) !== undefined;
  }

  /** Whether a row is marked, by conversation ID or by the public ID a writer used. */
  private dirtyFor(conversationId: string) {
    const publicId = this.sql
      .exec<{ public_id: string }>(
        "SELECT public_id FROM session_list WHERE conversation_id = ?",
        conversationId,
      )
      .toArray()[0]?.public_id;

    return (
      this.sql
        .exec<{ id: string }>(
          "SELECT id FROM session_list_dirty WHERE id = ? OR id = ? LIMIT 1",
          conversationId,
          publicId ?? "",
        )
        .toArray().length > 0
    );
  }

  size() {
    return (
      this.sql.exec<{ count: number }>("SELECT COUNT(*) AS count FROM session_list").toArray()[0]
        ?.count ?? 0
    );
  }

  /**
   * Store one built row, keyed by its conversation ID. `redaction` is the fingerprint the row was
   * built against: a rebuild that started with older secrets must not overwrite the row after an
   * owner credential change adopted a newer fingerprint.
   */
  put(built: BuiltSessionRow, version: number, redaction: string, now = this.deps.now()) {
    const current = this.meta(REDACTION_KEY);

    if (current !== undefined && current !== redaction) return false;

    this.putRow(built, version, now);

    return true;
  }

  /** One row write without the generation check, for a caller that already checked it. */
  private putRow(built: BuiltSessionRow, version: number, now: number) {
    this.sql.exec(
      `INSERT INTO session_list (conversation_id, public_id, parent_id, workspace_id, row_workspace,
         running, kind, archived, pinned, sort_at, pull_key, ready_expires, row, built_version,
         built_at, last_checked_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT (conversation_id) DO UPDATE SET
         public_id = excluded.public_id, parent_id = excluded.parent_id,
         workspace_id = excluded.workspace_id, row_workspace = excluded.row_workspace,
         running = excluded.running, kind = excluded.kind, archived = excluded.archived, pinned = excluded.pinned,
         sort_at = excluded.sort_at, pull_key = excluded.pull_key,
         ready_expires = excluded.ready_expires, row = excluded.row,
         built_version = excluded.built_version, built_at = excluded.built_at,
         last_checked_at = 0`,
      built.conversationId,
      built.row.id,
      built.row.parentId ?? null,
      built.workspaceId ?? null,
      built.row.workspaceId ?? null,
      built.row.running ? 1 : 0,
      built.review ? "review" : "session",
      built.row.archived ? 1 : 0,
      built.pinned ? 1 : 0,
      built.row.updatedAt,
      built.pullKey ?? null,
      built.readyExpires ?? null,
      JSON.stringify(built.row),
      version,
      now,
    );
  }

  /**
   * The row is now what a list would serve, so the marks this build covers are no longer dirty.
   * `upto` is the snapshot the build started from: a writer that marked the same session while
   * that build was in flight is newer than it, keeps its mark, and the next list rebuilds again.
   */
  private clearDirty(ids: readonly string[], upto: number) {
    const unique = [...new Set(ids.filter(Boolean))];

    for (let offset = 0; offset < unique.length; offset += WRITE_BATCH) {
      const chunk = unique.slice(offset, offset + WRITE_BATCH);
      const placeholders = chunk.map(() => "?").join(",");

      this.sql.exec(
        `DELETE FROM session_list_dirty WHERE at <= ? AND id IN (${placeholders})`,
        upto,
        ...chunk,
      );
    }
  }

  /** Store one row a caller built from `upto`, clearing only the marks that predate it. */
  putRebuilt(built: BuiltSessionRow, version: number, redaction: string, upto: number) {
    if (!this.put(built, version, redaction)) return false;

    this.clearDirty([built.conversationId, built.row.id], upto);

    return true;
  }

  /** Store a batch of rows in small transactions, so one live build cannot hold a huge batch. */
  putAll(builts: readonly BuiltSessionRow[], version: number, redaction: string) {
    if (!builts.length) return 0;

    const current = this.meta(REDACTION_KEY);

    if (current !== undefined && current !== redaction) return 0;
    const now = this.deps.now();
    let written = 0;

    for (let offset = 0; offset < builts.length; offset += WRITE_BATCH) {
      const chunk = builts.slice(offset, offset + WRITE_BATCH);

      this.deps.storage.transactionSync(() => {
        for (const built of chunk) this.putRow(built, version, now);
      });
      written += chunk.length;
    }

    return written;
  }

  /** Forget one session (its conversation is gone). */
  remove(conversationId: string) {
    this.sql.exec("DELETE FROM session_list WHERE conversation_id = ?", conversationId);
    this.sql.exec("DELETE FROM session_list_dirty WHERE id = ?", conversationId);
  }

  /**
   * The lineage `withWorkspaces` walks: every stored row's owner edge and recorded workspace,
   * including rows the scope leaves out, so a scoped row still finds its workspace and a visible
   * sidebar parent.
   */
  lineage(): Map<string, { parentId?: string; workspaceId?: string }> {
    const lineage = new Map<string, { parentId?: string; workspaceId?: string }>();

    for (const row of this.sql
      .exec<{ public_id: string; parent_id: string | null; workspace_id: string | null }>(
        "SELECT public_id, parent_id, workspace_id FROM session_list",
      )
      .toArray())
      lineage.set(row.public_id, {
        ...(row.parent_id !== null && { parentId: row.parent_id }),
        ...(row.workspace_id !== null && { workspaceId: row.workspace_id }),
      });

    return lineage;
  }

  /**
   * How many sessions each scope holds, over every stored row (not just the served slice), plus
   * the remote rows' own roll-up when the caller has one: a remote session is a listed row but no
   * stored one, so the table's aggregate cannot see it and the badges must not drift below it.
   * In memory on the remote side (`RemoteFacts.counts`), never a scan of the stored table.
   */
  counts(remote?: SessionListCounts): SessionListCounts {
    const counted = this.storedCounts();

    return remote === undefined ? counted : addCounts(counted, remote);
  }

  /** The stored table's own roll-up, before any remote rows are counted in. */
  private storedCounts(): SessionListCounts {
    const row = this.sql
      // `all` is a reserved word in SQLite, so the count is aliased `total`.
      .exec<{
        active: number;
        archived: number;
        reviews: number;
        pinned: number;
        total: number;
      }>(
        `SELECT
           SUM(kind != 'review' AND archived = 0) AS active,
           SUM(archived = 1 AND kind != 'review') AS archived,
           SUM(kind = 'review') AS reviews,
           SUM(kind = 'review' AND archived = 0 AND pinned = 1) AS pinned,
           COUNT(*) AS total
         FROM session_list`,
      )
      .toArray()[0];

    return row
      ? {
          active: row.active ?? 0,
          archived: row.archived ?? 0,
          reviews: row.reviews ?? 0,
          pinned: row.pinned ?? 0,
          all: row.total ?? 0,
        }
      : { ...NO_COUNTS };
  }

  /** The earliest expiry of a stored readiness, or Infinity when none can go stale. */
  expiry() {
    return (
      this.sql
        .exec<{ at: number | null }>(
          "SELECT MIN(ready_expires) AS at FROM session_list WHERE ready_expires IS NOT NULL",
        )
        .toArray()[0]?.at ?? Infinity
    );
  }

  /**
   * One scope's rows, in the order the sidebar shows them, with what assembling them needs.
   *
   * `remote` is the sessions that run in their own Durable Object (session-facts.ts): their rows are
   * merged here, by public id, because the table only holds conversations of this object. Absent
   * while nothing is homed, and then this is the same single SELECT as before session objects.
   */
  serve(scope: SessionScope, remote?: RemoteSessionsView): ServedList {
    const entries = this.sql
      .exec<{
        public_id: string;
        parent_id: string | null;
        workspace_id: string | null;
        row_workspace: string | null;
        row: string;
      }>(
        `SELECT public_id, parent_id, workspace_id, row_workspace, row FROM session_list
         WHERE ${SCOPE_WHERE[scope]}
         ORDER BY sort_at DESC, public_id ASC`,
      )
      .toArray()
      .map((row) => ({
        id: row.public_id,
        ...(row.parent_id !== null && { parentId: row.parent_id }),
        ...(row.workspace_id !== null && { workspaceId: row.workspace_id }),
        ...(row.row_workspace !== null && { rowWorkspace: row.row_workspace }),
        text: row.row,
      }));

    const lineage = this.lineage();

    const served: ServedList = {
      entries,
      lineage,
      counts: this.counts(remote?.counts),
      expiry: this.expiry(),
    };

    if (remote === undefined || remote.facts.length === 0) return served;

    // A stored row's parent that is not a stored row may be a session object's: the workspace walk
    // needs that session's edge even when its own row is out of the scope being served.
    const locals = new Set(lineage.keys());
    const ancestors = new Set<string>();

    for (const edge of lineage.values())
      if (edge.parentId !== undefined && !locals.has(edge.parentId)) ancestors.add(edge.parentId);

    const merged = remoteRows(remote, {
      scope,
      exclude: new Set(entries.map(({ id }) => id)),
      ancestors,
    });

    // A remote row's parent is `owner`'s own record (`child-parent:`), so the workspace walk that
    // nests stored rows nests it too, and its workspace is its parent's. The lineage is this
    // call's own map, so the edges go in directly: only the shown rows', their remote ancestors'
    // and the anchors' edges are added, not one per remote session the factory has ever created.
    for (const [id, edge] of merged.lineage) lineage.set(id, edge);

    if (merged.rows.length === 0) return served;

    return { ...served, remote: merged.rows };
  }

  /** The IDs least recently checked by the sweep: the rotating drift sweep's next batch. */
  oldestBuilt(limit = SWEEP_ROWS) {
    return this.sql
      .exec<{ conversation_id: string }>(
        `SELECT conversation_id FROM session_list
         ORDER BY last_checked_at ASC, built_at ASC, conversation_id ASC LIMIT ?`,
        limit,
      )
      .toArray()
      .map((row) => row.conversation_id);
  }

  /** Every stored conversation ID, for the tests that compare the table with a live build. */
  conversationIds() {
    return this.sql
      .exec<{ conversation_id: string }>("SELECT conversation_id FROM session_list")
      .toArray()
      .map((row) => row.conversation_id);
  }

  /** The stored row for one conversation, or undefined. */
  storedRow(conversationId: string) {
    return this.sql
      .exec<{ row: string }>(
        "SELECT row FROM session_list WHERE conversation_id = ?",
        conversationId,
      )
      .toArray()[0]?.row;
  }

  /** The public alias a stored conversation already has, without scanning the alias keys. */
  publicId(conversationId: string) {
    return this.sql
      .exec<{ public_id: string }>(
        "SELECT public_id FROM session_list WHERE conversation_id = ?",
        conversationId,
      )
      .toArray()[0]?.public_id;
  }

  /** The conversation a public sidebar ID names, if it is stored (a canonical ID is not). */
  publicConversation(id: string) {
    return this.sql
      .exec<{ conversation_id: string }>(
        "SELECT conversation_id FROM session_list WHERE public_id = ? LIMIT 1",
        id,
      )
      .toArray()[0]?.conversation_id;
  }

  /** The row a public (or canonical) ID names, if it is stored. */
  conversationFor(id: string) {
    return this.sql
      .exec<{ conversation_id: string }>(
        "SELECT conversation_id FROM session_list WHERE public_id = ? OR conversation_id = ? LIMIT 1",
        id,
        id,
      )
      .toArray()[0]?.conversation_id;
  }

  /**
   * Rebuild every row the dirty set names, before a list is served. The IDs are whichever the
   * writer had: a public sidebar ID, a conversation ID, or a conversation with no row yet.
   */
  async rebuildDirty(
    version: number,
    redaction: string,
    budget = -1,
    build: SessionListStoreDeps["build"] = this.deps.build,
    maxMs = Infinity,
  ) {
    const upto = this.dirtySnapshot();
    // SQLite reads `LIMIT -1` as no limit, which is what an unbounded drain wants.
    const limit = Number.isFinite(budget) ? budget : -1;
    const started = Date.now();

    const ids = this.sql
      .exec<{ id: string }>("SELECT id FROM session_list_dirty ORDER BY at ASC LIMIT ?", limit)
      .toArray()
      .map((row) => row.id);

    let rebuilt = 0;

    for (const id of ids) {
      if (rebuilt > 0 && Date.now() - started >= maxMs) break;

      const conversationId = this.conversationFor(id) ?? (await this.alias(id)) ?? id;
      // SAFETY: every stored row's conversation ID is a decimal ID; an unknown ID builds nothing.
      const conversation = Number(conversationId) as ConversationId;
      const built = await build(conversation);

      if (built) {
        if (!this.put(built, version, redaction)) continue;
        this.clearDirty([id, conversationId, built.row.id], upto);
        rebuilt += 1;
      } else {
        // Nothing to show for it: the conversation is gone, so its row goes too.
        this.remove(conversationId);
        this.clearDirty([id], upto);
      }
    }

    return rebuilt;
  }

  private async alias(id: string) {
    const conversation = await this.deps.storage.get<ConversationId>(`session:${id}`);

    return conversation === undefined ? undefined : String(conversation);
  }

  /**
   * One fill slice: build rows for conversations that have none, resuming where the last slice
   * stopped. Returns whether every conversation has a row now.
   */
  async fillSlice(
    budget = FILL_SLICE,
    version = 0,
    redaction = "",
    build: SessionListStoreDeps["build"] = this.deps.build,
    maxMs = Infinity,
  ) {
    const upto = this.dirtySnapshot();

    const start = scanProgress(
      await this.deps.storage.get<ScanProgress | ConversationId>(FILL_CURSOR_KEY),
    );

    const started = Date.now();

    if (!this.generationCurrent(redaction)) return false;

    let checked = 0;
    let cursor = start?.cursor;
    let last: ConversationId | undefined;
    // A cursor written by an older build is just the conversation ID it had reached.
    let after = start?.after;
    const hasDirty = this.dirtyCount() > 0;

    do {
      const pageCursor = cursor;
      const page = await this.deps.conversations(cursor, 100);

      if (checked > 0 && Date.now() - started >= maxMs) {
        if (!this.generationCurrent(redaction)) return false;

        if (last !== undefined)
          await this.deps.storage.put(FILL_CURSOR_KEY, {
            after: Number(last),
            ...(pageCursor !== undefined && { cursor: pageCursor }),
          } satisfies ScanProgress);

        return false;
      }

      for (const id of page.ids) {
        if (after !== undefined && Number(id) <= after) continue;

        last = id;
        checked += 1;

        // A row that exists but is dirty was invalidated by adoption or a global writer. The
        // fill is already walking every conversation, so rebuild it here instead of leaving a
        // 10-row/5 s drain to work through thousands of marks.
        if (
          this.conversationFor(String(id)) === undefined ||
          (hasDirty && this.dirtyFor(String(id)))
        ) {
          const row = await build(id);

          if (row && !this.put(row, version, redaction)) return false;

          if (row) this.clearDirty([String(id), row.row.id], upto);
        }

        if (checked >= budget || Date.now() - started >= maxMs) {
          if (!this.generationCurrent(redaction)) return false;

          await this.deps.storage.put(FILL_CURSOR_KEY, {
            after: Number(id),
            ...(pageCursor !== undefined && { cursor: pageCursor }),
          } satisfies ScanProgress);

          return false;
        }
      }

      cursor = page.next;
    } while (cursor);

    if (this.meta(REDACTION_KEY) !== undefined && this.meta(REDACTION_KEY) !== redaction)
      return false;

    this.setMeta(REDACTION_KEY, redaction);
    this.markFillScanned();
    await this.deps.storage.delete(FILL_CURSOR_KEY);

    return true;
  }

  /**
   * Fill in slices until every session has a row, then mark the store complete. Runs in the
   * background (waitUntil): a request never waits for it, and a later one starts it again.
   */
  async fill(
    redaction: string,
    version: () => number,
    build: SessionListStoreDeps["build"] = this.deps.build,
  ) {
    let slices = 0;

    // A table rebuilt from scratch (or a defensive reset) may have dirty rows but no mark
    // counter; adopt the highest existing mark so those rows can be cleared after a rebuild.
    if (this.meta(MARK_KEY) === undefined) {
      const highest =
        this.sql
          .exec<{ at: number | null }>("SELECT MAX(at) AS at FROM session_list_dirty")
          .toArray()[0]?.at ?? 0;

      this.setMeta(MARK_KEY, String(highest));
    }

    while (!(await this.fillSlice(FILL_SLICE, version(), redaction, build))) {
      slices += 1;

      if (this.meta(REDACTION_KEY) !== undefined && this.meta(REDACTION_KEY) !== redaction)
        return false;

      // Let other work in this object run between slices (as transcript-index.ts does).
      await new Promise((resolve) => setTimeout(resolve, 0));

      if (slices > 10_000) return false;
    }

    // Rows a secret or row-version change invalidated are rebuilt here too: the completion
    // marker must not land while the table still holds rows built from other inputs.
    let drains = 0;

    while (this.dirtyCount() > 0) {
      if (this.meta(REDACTION_KEY) !== undefined && this.meta(REDACTION_KEY) !== redaction)
        return false;

      await this.rebuildDirty(version(), redaction, DRAIN_SLICE, build);
      drains += 1;
      await new Promise((resolve) => setTimeout(resolve, 0));

      if (drains > 10_000) return false;
    }

    if (this.meta(REDACTION_KEY) !== undefined && this.meta(REDACTION_KEY) !== redaction)
      return false;

    this.setMeta(REDACTION_KEY, redaction);
    this.setMeta(VERSION_KEY, String(ROW_VERSION));
    this.setFilled();

    return true;
  }

  /**
   * Presence guard: one page of conversations, marking any without a row (a writer that created a
   * session without telling the store). Resumes where the last slice stopped.
   */
  async presenceSlice(budget = PRESENCE_SLICE, maxMs = Infinity) {
    const start = scanProgress(
      await this.deps.storage.get<ScanProgress | ConversationId>(PRESENCE_CURSOR_KEY),
    );

    const started = Date.now();

    let checked = 0;
    let cursor = start?.cursor;
    // A cursor written by an older build is just the conversation ID it had reached.
    let after = start?.after;
    const missing: string[] = [];

    do {
      const pageCursor = cursor;
      const page = await this.deps.conversations(cursor, Math.min(100, budget));

      for (const id of page.ids) {
        if (after !== undefined && Number(id) <= after) continue;
        checked += 1;

        if (this.conversationFor(String(id)) === undefined) missing.push(String(id));

        if (checked >= budget || Date.now() - started >= maxMs) {
          await this.deps.storage.put(PRESENCE_CURSOR_KEY, {
            after: Number(id),
            ...(pageCursor !== undefined && { cursor: pageCursor }),
          } satisfies ScanProgress);
          this.markDirty(missing);

          return missing.length;
        }
      }

      cursor = page.next;
    } while (cursor);

    // A whole pass found nothing new: start over next time.
    await this.deps.storage.delete(PRESENCE_CURSOR_KEY);
    this.markDirty(missing);

    return missing.length;
  }

  /**
   * The rotating drift sweep: rebuild the oldest rows live and compare them with what is stored,
   * so a writer that forgot to mark its session dirty heals within one full rotation instead of
   * never. Returns the fields that differed, never their values.
   */
  async sweep(
    version: number,
    redaction: string,
    build: SessionListStoreDeps["build"] = this.deps.build,
    limit = SWEEP_ROWS,
    maxMs = Infinity,
  ) {
    const ids = this.oldestBuilt(limit);
    const started = Date.now();
    const fields = new Set<string>();
    let healed = 0;
    let checked = 0;

    for (const id of ids) {
      if (checked > 0 && Date.now() - started >= maxMs) break;

      checked += 1;
      const stored = this.storedRow(id);
      // SAFETY: every stored row's conversation ID is a decimal conversation ID.
      const built = await build(Number(id) as ConversationId);

      if (!built) {
        if (stored !== undefined) {
          this.remove(id);
          fields.add("rows");
          healed += 1;
        }

        continue;
      }

      // SAFETY: the stored text is a SavedSession row this store wrote (put()).
      const previous = stored === undefined ? [] : [JSON.parse(stored) as SavedSession];
      const changed = driftFields(previous, [built.row]);

      if (changed.length) {
        for (const field of changed) fields.add(field);

        if (this.put(built, version, redaction)) healed += 1;
      }

      // This row has been checked even when it matched; advance the rotation so the next sweep
      // reaches rows beyond the first batch.
      this.sql.exec(
        "UPDATE session_list SET last_checked_at = ? WHERE conversation_id = ?",
        this.deps.now(),
        id,
      );
    }

    return { fields: [...fields].sort(), healed, checked };
  }

  /**
   * A live build's rows replace the stored ones, with this build's shape and fingerprint; a full
   * build (every session) also marks the table complete, since it just built every row.
   */
  adoptLive(
    redaction: string,
    builts: readonly BuiltSessionRow[],
    complete: boolean,
    version: number,
    /** The dirty snapshot taken when the live build started reading. */
    upto: number,
  ) {
    const written = this.putAll(builts, version, redaction);

    if (builts.length > 0 && written === 0) return false;

    this.clearDirty(
      builts.flatMap((row) => [row.conversationId, row.row.id]),
      upto,
    );
    this.setMeta(VERSION_KEY, String(ROW_VERSION));
    this.setMeta(REDACTION_KEY, redaction);

    if (complete) {
      // A writer can mark a row after the build's snapshot. A full live build is then a completed
      // scan, not a ready table: let the bounded fill drain the remaining marks.
      if (this.dirtyCount() <= DIRTY_LIMIT) this.setFilled();
      else this.markFillScanned();
    }

    return true;
  }
}

/**
 * Assemble a served scope from its stored rows: the scope-dependent workspace fields the row was
 * stored without (`withWorkspaces`), and nothing else. Serving reads no session: the scope is one
 * SQLite read and one JSON.parse per row (a row already in its scope's workspace, needing no
 * sidebar parent, keeps its own object rather than being copied).
 *
 * A remote row joins the same workspace walk as the stored entries, so it nests under its parent
 * and joins its parent's workspace; the local rows keep the stored path above: they are parsed
 * once and copied only when the walk moves their workspace. The remote rows are the scope's own,
 * already filtered and ordered (`remoteRows`), and the two ordered lists are merged rather than
 * the whole list re-sorted.
 *
 * `only` is a deep link's single row: it narrows the remote rows the same way `serve` narrowed the
 * stored ones, so one remote session's page shows its row and no other.
 */
export function assembleServed(served: ServedList, chief?: string, only?: string): SavedSession[] {
  const remote =
    only === undefined ? served.remote : served.remote?.filter((row) => row.id === only);

  if (remote === undefined || remote.length === 0) return assembleStored(served, chief);

  return assembleRows(served, chief, remote);
}

/** Today's path: a scope with no remote rows, resolved from the stored entries and nothing else. */
function assembleStored(served: ServedList, chief?: string): SavedSession[] {
  return assembleRows(served, chief, undefined);
}

/**
 * The stored entries plus the remote rows the scope shows, resolved by one workspace walk.
 *
 * With no remote row this is exactly the stored path: entries only, and only the rows whose
 * workspace moved are copied. With remote rows the walk additionally sees their edges, so a local
 * row whose nearest served ancestor is a remote one is resolved through it (`serve` keeps the
 * remote ancestry of any stored row whose parent is not a stored row too); the parse and the copy
 * stay per stored row as they were, and the merge of the two ordered lists is linear.
 */
function assembleRows(
  served: ServedList,
  chief: string | undefined,
  remote: readonly SavedSession[] | undefined,
): SavedSession[] {
  const nodes = served.entries.map((entry) => ({
    id: entry.id,
    parentId: entry.parentId,
    workspaceId: entry.workspaceId,
  }));

  const resolved = resolveWorkspaces(
    remote === undefined || remote.length === 0 ? nodes : [...nodes, ...remote],
    chief,
    served.lineage,
  );

  const local = served.entries.map((entry) => {
    const workspace = resolved.get(entry.id);

    if (!workspace) {
      // SAFETY: the stored text is a SavedSession row this store wrote (put()).
      return JSON.parse(entry.text) as SavedSession;
    }

    const sidebar =
      workspace.sidebarParentId !== undefined && workspace.sidebarParentId !== entry.parentId
        ? workspace.sidebarParentId
        : undefined;

    if (entry.rowWorkspace === workspace.workspaceId && sidebar === undefined) {
      // SAFETY: the stored text is a SavedSession row this store wrote (put()).
      return JSON.parse(entry.text) as SavedSession;
    }

    // SAFETY: the stored text is a SavedSession row this store wrote (put()).
    const row = JSON.parse(entry.text) as SavedSession;

    return {
      ...row,
      workspaceId: workspace.workspaceId,
      ...(sidebar !== undefined && { sidebarParentId: sidebar }),
    };
  });

  local.sort(byUpdatedAt);

  if (remote === undefined || remote.length === 0) return local;

  const added = remote.map((row) => {
    const workspace = resolved.get(row.id);

    if (!workspace) return row;

    const sidebar =
      workspace.sidebarParentId !== undefined && workspace.sidebarParentId !== row.parentId
        ? workspace.sidebarParentId
        : undefined;

    return {
      ...row,
      workspaceId: workspace.workspaceId,
      ...(sidebar !== undefined && { sidebarParentId: sidebar }),
    };
  });

  return mergeRows(local, added.sort(byUpdatedAt));
}

/** Two lists already in sidebar order, in one: the merge keeps the order a full sort would. */
function mergeRows(
  local: readonly SavedSession[],
  remote: readonly SavedSession[],
): SavedSession[] {
  const rows: SavedSession[] = [];
  let left = 0;
  let right = 0;

  while (left < local.length && right < remote.length) {
    const mine = local[left];
    const theirs = remote[right];

    if (mine === undefined || theirs === undefined) break;

    if (byUpdatedAt(mine, theirs) <= 0) {
      rows.push(mine);
      left++;
    } else {
      rows.push(theirs);
      right++;
    }
  }

  for (const row of local.slice(left)) rows.push(row);

  for (const row of remote.slice(right)) rows.push(row);

  return rows;
}
