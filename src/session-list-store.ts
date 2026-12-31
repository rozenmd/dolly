import type { ConversationId, Cursor } from "@earendil-works/pi-durable";
import {
  NO_COUNTS,
  driftFields,
  resolveWorkspaces,
  type BuiltSessionRow,
  type SessionLineage,
  type SessionListCounts,
} from "./session-list";
import { currentSessionModels, type SavedSession, type SessionScope } from "./session-contracts";
import { addCounts, byUpdatedAt, remoteRows, type RemoteSessionsView } from "./session-facts";

export const ROW_VERSION = 1;

export const SWEEP_ROWS = 25;

export const FILL_SLICE = 50;

export const PRESENCE_SLICE = 200;

export const MAINTENANCE_FILL_ROWS = 50;
export const MAINTENANCE_SWEEP_ROWS = 5;
export const MAINTENANCE_PRESENCE_IDS = 25;
export const MAINTENANCE_DRAIN_ROWS = 50;
export const MAINTENANCE_BUDGET_MS = 100;

const WRITE_BATCH = 50;

type ScanProgress = { after: number; cursor?: Cursor };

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

export const DIRTY_LIMIT = 50;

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

export type ServedList = {
  entries: ServedEntry[];
  lineage: SessionLineage;
  counts: SessionListCounts;

  expiry: number;

  remote?: readonly SavedSession[];
};

export type ServedEntry = {
  id: string;
  parentId?: string | undefined;
  workspaceId?: string | undefined;

  text: string;

  rowWorkspace?: string | undefined;
};

export type SessionListStoreDeps = {
  storage: DurableObjectStorage;

  build: (conversationId: ConversationId) => Promise<BuiltSessionRow | null>;

  conversations: (
    cursor: Cursor | undefined,
    limit: number,
  ) => Promise<{ ids: ConversationId[]; next?: Cursor }>;
  now: () => number;
};

const SCOPE_WHERE: Record<SessionScope, string> = {
  all: "1",
  active: "kind != 'review' AND archived = 0",
  archived: "archived = 1 AND kind != 'review'",
  reviews: "kind = 'review'",
  pinned: "kind = 'review' AND archived = 0 AND pinned = 1",
};

export class SessionListStore {
  private saveCounts = { saved: 0, skipped: 0 };
  private readonly seenRedactions = new Set<string>();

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

    const columns = new Set(
      sql
        .exec<{ name: string }>("PRAGMA table_info(session_list)")
        .toArray()
        .map((column) => column.name),
    );

    if (!columns.has("last_checked_at"))
      sql.exec("ALTER TABLE session_list ADD COLUMN last_checked_at INTEGER NOT NULL DEFAULT 0");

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

  private generationCurrent(redaction: string) {
    const current = this.meta(REDACTION_KEY);

    return current === undefined || current === redaction;
  }

  claimTask(task: "fill" | "drain" | "sweep" | "presence", now: number, intervalMs: number) {
    const key = `${LAST_TASK_PREFIX}${task}`;
    const previous = Number(this.meta(key) ?? 0);

    if (previous !== 0 && now - previous < intervalMs) return false;

    this.setMeta(key, String(now));

    return true;
  }

  taskLastRun(task: "sweep" | "presence") {
    return Number(this.meta(`${LAST_TASK_PREFIX}${task}`) ?? 0);
  }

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

  markFillScanned() {
    this.setMeta(FILL_SCAN_KEY, "1");
  }

  fillScanComplete() {
    return this.meta(FILL_SCAN_KEY) !== undefined;
  }

  setFilled(now = this.deps.now()) {
    this.setMeta(FILLED_KEY, String(now));
    this.sql.exec("DELETE FROM session_list_meta WHERE key = ?", FILL_SCAN_KEY);
  }

  ready(redaction: string) {
    return (
      this.meta(VERSION_KEY) === String(ROW_VERSION) &&
      this.meta(REDACTION_KEY) === redaction &&
      this.meta(FILLED_KEY) !== undefined
    );
  }

  adopt(redaction: string) {
    const version = this.meta(VERSION_KEY);
    const secrets = this.meta(REDACTION_KEY);

    const rowVersionMismatch = version !== undefined && version !== String(ROW_VERSION);
    const redactionMismatch = secrets !== undefined && secrets !== redaction;
    const reasons = [];

    if (rowVersionMismatch) reasons.push("row_shape");

    if (redactionMismatch) reasons.push("redaction");

    if (reasons.length > 0) {
      console.info("session_list_not_ready", {
        event: "session_list_not_ready",
        reasons,
        wasReady: this.meta(FILLED_KEY) !== undefined,
        returned: this.seenRedactions.has(redaction),
      });
    }

    for (const fingerprint of [secrets, redaction]) {
      if (fingerprint === undefined) continue;

      this.seenRedactions.delete(fingerprint);
      this.seenRedactions.add(fingerprint);

      if (this.seenRedactions.size > 32) {
        const oldest = this.seenRedactions.values().next().value;

        if (oldest !== undefined) this.seenRedactions.delete(oldest);
      }
    }

    if (rowVersionMismatch) {
      this.sql.exec("DELETE FROM session_list_meta WHERE key = ?", FILLED_KEY);
      this.markAllDirty();
    }

    if (redactionMismatch) {
      this.sql.exec("DELETE FROM session_list_meta WHERE key = ?", FILLED_KEY);
      this.markAllDirty();
    }

    this.setMeta(VERSION_KEY, String(ROW_VERSION));
    this.setMeta(REDACTION_KEY, redaction);

    return this.ready(redaction);
  }

  dirtySnapshot() {
    return Number(this.meta(MARK_KEY) ?? 0);
  }

  private nextMark() {
    const mark = this.dirtySnapshot() + 1;

    this.setMeta(MARK_KEY, String(mark));

    return mark;
  }

  markDirty(ids: Iterable<string>) {
    const mark = this.nextMark();
    let marked = 0;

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

  markAllDirty() {
    this.sql.exec(
      `INSERT INTO session_list_dirty (id, at) SELECT conversation_id, ? FROM session_list
       WHERE true
       ON CONFLICT (id) DO UPDATE SET at = excluded.at`,
      this.nextMark(),
    );
  }

  markPullDirty(key: string) {
    this.sql.exec(
      `INSERT INTO session_list_dirty (id, at)
       SELECT conversation_id, ? FROM session_list WHERE pull_key = ?
       ON CONFLICT (id) DO UPDATE SET at = excluded.at`,
      this.nextMark(),
      key,
    );
  }

  syncRunning(live: Iterable<string>, limit = Infinity) {
    const ids = [...live];
    const placeholders = ids.map(() => "?").join(",");
    let remaining = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : -1;
    let marked = 0;

    if (remaining !== 0)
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

      if ((row?.running === 0 || row === undefined) && !this.dirtyFor(String(id))) {
        const added = this.markDirty([id]);

        marked += added;

        if (remaining > 0) remaining = Math.max(0, remaining - added);
      }
    }

    return marked;
  }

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

  requestMaintenance() {
    this.setMeta(MAINTENANCE_KEY, "1");
  }

  clearMaintenance() {
    this.sql.exec("DELETE FROM session_list_meta WHERE key = ?", MAINTENANCE_KEY);
  }

  needsBackgroundWork() {
    return this.meta(MAINTENANCE_KEY) !== undefined;
  }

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

  put(built: BuiltSessionRow, version: number, redaction: string, now = this.deps.now()) {
    const current = this.meta(REDACTION_KEY);

    if (current !== undefined && current !== redaction) return false;

    if (this.putRow(built, version, now)) this.saveCounts.saved += 1;
    else this.saveCounts.skipped += 1;

    return true;
  }

  takeSaveCounts(): { saved: number; skipped: number } {
    const counts = this.saveCounts;

    this.saveCounts = { saved: 0, skipped: 0 };

    return counts;
  }

  private putRow(built: BuiltSessionRow, version: number, now: number) {
    const result = this.sql.exec(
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
         last_checked_at = 0
       WHERE session_list.public_id IS NOT excluded.public_id
          OR session_list.parent_id IS NOT excluded.parent_id
          OR session_list.workspace_id IS NOT excluded.workspace_id
          OR session_list.row_workspace IS NOT excluded.row_workspace
          OR session_list.running IS NOT excluded.running
          OR session_list.kind IS NOT excluded.kind
          OR session_list.archived IS NOT excluded.archived
          OR session_list.pinned IS NOT excluded.pinned
          OR session_list.sort_at IS NOT excluded.sort_at
          OR session_list.pull_key IS NOT excluded.pull_key
          OR session_list.ready_expires IS NOT excluded.ready_expires
          OR session_list.row IS NOT excluded.row`,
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

    return result.rowsWritten > 0;
  }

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

  putRebuilt(built: BuiltSessionRow, version: number, redaction: string, upto: number) {
    if (!this.put(built, version, redaction)) return false;

    this.clearDirty([built.conversationId, built.row.id], upto);

    return true;
  }

  putAll(builts: readonly BuiltSessionRow[], version: number, redaction: string) {
    if (!builts.length) return 0;

    const current = this.meta(REDACTION_KEY);

    if (current !== undefined && current !== redaction) return 0;
    const now = this.deps.now();

    for (let offset = 0; offset < builts.length; offset += WRITE_BATCH) {
      const chunk = builts.slice(offset, offset + WRITE_BATCH);

      const saved = this.deps.storage.transactionSync(() => {
        let saved = 0;

        for (const built of chunk) if (this.putRow(built, version, now)) saved += 1;

        return saved;
      });

      this.saveCounts.saved += saved;
      this.saveCounts.skipped += chunk.length - saved;
    }

    return builts.length;
  }

  remove(conversationId: string) {
    this.sql.exec("DELETE FROM session_list WHERE conversation_id = ?", conversationId);
    this.sql.exec("DELETE FROM session_list_dirty WHERE id = ?", conversationId);
  }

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

  counts(remote?: SessionListCounts): SessionListCounts {
    const counted = this.storedCounts();

    return remote === undefined ? counted : addCounts(counted, remote);
  }

  private storedCounts(): SessionListCounts {
    const row = this.sql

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

  expiry() {
    return (
      this.sql
        .exec<{ at: number | null }>(
          "SELECT MIN(ready_expires) AS at FROM session_list WHERE ready_expires IS NOT NULL",
        )
        .toArray()[0]?.at ?? Infinity
    );
  }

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

    const locals = new Set(lineage.keys());
    const ancestors = new Set<string>();

    for (const edge of lineage.values())
      if (edge.parentId !== undefined && !locals.has(edge.parentId)) ancestors.add(edge.parentId);

    const merged = remoteRows(remote, {
      scope,
      exclude: new Set(entries.map(({ id }) => id)),
      ancestors,
    });

    for (const [id, edge] of merged.lineage) lineage.set(id, edge);

    if (merged.rows.length === 0) return served;

    return { ...served, remote: merged.rows };
  }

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

  conversationIds() {
    return this.sql
      .exec<{ conversation_id: string }>("SELECT conversation_id FROM session_list")
      .toArray()
      .map((row) => row.conversation_id);
  }

  storedRow(conversationId: string) {
    return this.sql
      .exec<{ row: string }>(
        "SELECT row FROM session_list WHERE conversation_id = ?",
        conversationId,
      )
      .toArray()[0]?.row;
  }

  publicId(conversationId: string) {
    return this.sql
      .exec<{ public_id: string }>(
        "SELECT public_id FROM session_list WHERE conversation_id = ?",
        conversationId,
      )
      .toArray()[0]?.public_id;
  }

  publicConversation(id: string) {
    return this.sql
      .exec<{ conversation_id: string }>(
        "SELECT conversation_id FROM session_list WHERE public_id = ? LIMIT 1",
        id,
      )
      .toArray()[0]?.conversation_id;
  }

  conversationFor(id: string) {
    return this.sql
      .exec<{ conversation_id: string }>(
        "SELECT conversation_id FROM session_list WHERE public_id = ? OR conversation_id = ? LIMIT 1",
        id,
        id,
      )
      .toArray()[0]?.conversation_id;
  }

  async rebuildDirty(
    version: number,
    redaction: string,
    budget = -1,
    build: SessionListStoreDeps["build"] = this.deps.build,
    maxMs = Infinity,
  ) {
    const upto = this.dirtySnapshot();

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

  async fill(
    redaction: string,
    version: () => number,
    build: SessionListStoreDeps["build"] = this.deps.build,
  ) {
    let slices = 0;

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

      await new Promise((resolve) => setTimeout(resolve, 0));

      if (slices > 10_000) return false;
    }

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

  async presenceSlice(budget = PRESENCE_SLICE, maxMs = Infinity) {
    const start = scanProgress(
      await this.deps.storage.get<ScanProgress | ConversationId>(PRESENCE_CURSOR_KEY),
    );

    const started = Date.now();

    let checked = 0;
    let cursor = start?.cursor;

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

    await this.deps.storage.delete(PRESENCE_CURSOR_KEY);
    this.markDirty(missing);

    return missing.length;
  }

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

      this.sql.exec(
        "UPDATE session_list SET last_checked_at = ? WHERE conversation_id = ?",
        this.deps.now(),
        id,
      );
    }

    return { fields: [...fields].sort(), healed, checked };
  }

  adoptLive(
    redaction: string,
    builts: readonly BuiltSessionRow[],
    complete: boolean,
    version: number,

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
      if (this.dirtyCount() <= DIRTY_LIMIT) this.setFilled();
      else this.markFillScanned();
    }

    return true;
  }
}

export function assembleServed(served: ServedList, chief?: string, only?: string): SavedSession[] {
  const remote =
    only === undefined ? served.remote : served.remote?.filter((row) => row.id === only);

  if (remote === undefined || remote.length === 0) return assembleStored(served, chief);

  return assembleRows(served, chief, remote);
}

function assembleStored(served: ServedList, chief?: string): SavedSession[] {
  return assembleRows(served, chief, undefined);
}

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
    // SAFETY: the stored text is a SavedSession row this store wrote (put()).
    const row = currentSessionModels(JSON.parse(entry.text) as SavedSession);
    const workspace = resolved.get(entry.id);

    if (!workspace) return row;

    const sidebar =
      workspace.sidebarParentId !== undefined && workspace.sidebarParentId !== entry.parentId
        ? workspace.sidebarParentId
        : undefined;

    if (entry.rowWorkspace === workspace.workspaceId && sidebar === undefined) return row;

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
