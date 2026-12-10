import type { SavedSession, SessionScope } from "./session-contracts";
import type { SessionLineage, SessionListCounts } from "./session-list";
import { sameCounts, type RowProjection } from "./session-list-updates";
import type { ActivityChange } from "./sessions-feed";

/**
 * What a session object tells `owner` about itself, so the sidebar can show it.
 *
 * A session that runs in its own Durable Object (session-home.ts) has no conversation, no
 * `session:` row and no alias in `owner`: the only thing `owner` can list for it is what its own
 * object pushes. One push is ONE stored key, `remote-facts:<public id>`, read back as a bounded,
 * cached prefix list (RemoteFacts below) and merged into the list and the feed in memory. Nothing
 * is moved, rewritten or deleted: a remote session's facts are additive beside the local rows.
 *
 * `owner` drops a push that is not newer than the last one it stored (`newer`), so a retry, a
 * duplicated delivery or a push that overtook an older one cannot move a row backwards.
 */

/** One session object's account of its own sidebar row, running state and activity. */
export type SessionFacts = {
  /** The only name it has in `owner`: `home:<publicId>` names its object. */
  publicId: string;
  /** Monotonic per session object; `owner` keeps the highest seq it has stored. */
  seq: number;
  /**
   * Its list row, exactly as `buildSessionRow` builds it (already redacted by its own object,
   * which borrows `owner`'s secrets). `owner` keeps the row's content and overrides `id`,
   * `running`, `activity` and `parentId` from its own records.
   */
  row: SavedSession;
  /** Its object has live, non-background work: the running dot. */
  running: boolean;
  /** What it is doing now, in one line worded like a transcript step; absent unless running. */
  activity?: string;
  /** When its object observed this (ms). Not used for ordering: the row's `updatedAt` orders it. */
  at: number;
};

/** `remote-facts:<public id>`: one key per remote session, and the prefix a cold cache lists. */
export const REMOTE_FACTS_PREFIX = "remote-facts:";

export const remoteFactsKey = (publicId: string) => `${REMOTE_FACTS_PREFIX}${publicId}`;

/**
 * The most `remote-facts:` keys one `storage.list` call returns: the page size of the prefix read,
 * not a cap on how many sessions are listed. `RemoteFacts` reads every page once per isolate (the
 * keys are never deleted, so pages only grow at the end), which is why the 1001st remote session
 * is listed by the second page rather than silently left out of the sidebar.
 */
export const REMOTE_FACTS_PAGE = 1_000;

/** `child-parent:<public id>`: the session `owner` recorded as the parent when it minted the home. */
export const REMOTE_PARENT_PREFIX = "child-parent:";

export const remoteParentKey = (publicId: string) => `${REMOTE_PARENT_PREFIX}${publicId}`;

/**
 * Whether `incoming` replaces `stored`: strictly newer seq. A repeated push has the same seq and a
 * late one has a lower one, so both are dropped; an equal-seq push with different content is
 * dropped too, because a session object never reuses a seq for a different state.
 */
export function newer(incoming: SessionFacts, stored: SessionFacts | undefined) {
  return stored === undefined || incoming.seq > stored.seq;
}

/** A row's fields writable, so a merged copy can drop the ones `owner` decides for itself. */
type Editable<Row> = { -readonly [Field in keyof Row]: Row[Field] };

/**
 * One remote session's list row: what its object pushed, with the fields only `owner` may decide
 * applied on top.
 *
 * `id` is the public id (the row's own is ignored: a session object cannot name itself), `running`
 * and `activity` are the facts (never this object's task graph, which sees one object only), and
 * `parentId` is the parent's sidebar row id: the value `owner` recorded in `child-parent:` resolved
 * to the id that parent is listed by, which the caller does before calling this (a raw value is
 * `publicIdFor`'s name for the parent, not its row id). `workspaceId` and `sidebarParentId` are
 * scope-dependent (`withWorkspaces`): a pushed row must not decide which workspace a scope shows it
 * in.
 */
export function remoteRow(facts: SessionFacts, parentId?: string): SavedSession {
  const row: Editable<SavedSession> = { ...facts.row, id: facts.publicId, running: facts.running };

  delete row.workspaceId;
  delete row.sidebarParentId;
  delete row.activity;

  if (facts.running && facts.activity !== undefined) row.activity = facts.activity;

  if (parentId === undefined) delete row.parentId;
  else row.parentId = parentId;

  return row;
}

/** The activity line the feed publishes for a remote session: keyed by its public id. */
export function remoteActivity(facts: SessionFacts): ActivityChange {
  return {
    id: facts.publicId,
    activity: facts.running ? facts.activity : undefined,
  };
}

/**
 * The row projection `owner` publishes when a session object's facts move its list row: the
 * running dot, the activity line and the parent at once, keyed by the public id.
 *
 * `counts` is the list's own count roll-up as `owner` computes it, and it must be what the cached
 * scopes still hold: a push that moves a remote row between scopes (`archived`, a review's pin)
 * changes a badge too, and `owner` publishes that one as a membership change instead of a row
 * delta rather than patch rows under a stale count (`Agent.sessionFacts`).
 */
export function remoteProjection(
  facts: SessionFacts,
  parentId: string | undefined,
  counts: SessionListCounts,
): RowProjection {
  return {
    sourceId: facts.publicId,
    row: remoteRow(facts, parentId),
    counts,
    // A remote row has no cached pull readiness of its own to expire.
    expiresAt: Infinity,
  };
}

/**
 * Everything the list and the feed need from `owner`'s stored remote facts. Read-only.
 *
 * `parents` is keyed by the remote session's public id and valued by the parent's SIDEBAR ROW ID:
 * what `owner` stores in `child-parent:` is how `publicIdFor` names the parent (in `owner`, its
 * conversation id), which is not the id its row is listed by when it has a `session:` alias. The
 * caller resolves each recorded value to the alias (`Agent.sidebarParentOf`) before merging, so
 * every row id this contract sees is one a sidebar can nest under.
 *
 * `counts` is what those rows add to each scope's count: a remote row is not a stored row, so the
 * table's roll-up cannot see it, and the sidebar's badges count what the list shows.
 */
export type RemoteSessionsView = {
  /** The newest facts per remote session. */
  facts: readonly SessionFacts[];
  /** Public id → the sidebar row id of the session that spawned it. */
  parents: ReadonlyMap<string, string>;
  /** The remote rows' contribution to each scope's count, folded in as facts are remembered. */
  counts?: SessionListCounts | undefined;
};

/** The counts of every held row plus the remote rows': the badges count the list it serves. */
export function addCounts(base: SessionListCounts, extra: SessionListCounts): SessionListCounts {
  return {
    active: base.active + extra.active,
    archived: base.archived + extra.archived,
    reviews: base.reviews + extra.reviews,
    all: base.all + extra.all,
    pinned: base.pinned + extra.pinned,
  };
}

/** The scope predicates `session-list.ts` and the stored table apply, for a remote row. */
function inScope(row: SavedSession, scope: SessionScope | undefined) {
  if (scope === undefined || scope === "all") return true;

  const archived = row.archived === true;
  // An automatic pull request review is created in `owner`, so a remote row is only ever a
  // review-flagged row if its own object says it is one; treat it as the sidebar does.
  const review = row.automation === "review";
  const pinned = row.pinnedAt !== undefined;

  switch (scope) {
    case "active":
      return !archived && !review;
    case "archived":
      return archived && !review;
    case "reviews":
      return review;
    case "pinned":
      return review && !archived && pinned;
  }
}

/**
 * One row's contribution to the five counts, by the same scope predicates the list applies: a
 * remote row is counted exactly as a stored row with the same fields would be. `sign` is +1 for a
 * fact `owner` is now holding and -1 for the one it replaced.
 */
function countInto(counts: SessionListCounts, row: SavedSession, sign: 1 | -1) {
  counts.all += sign;

  for (const scope of ["active", "archived", "reviews", "pinned"] as const)
    if (inScope(row, scope)) counts[scope] += sign;
}

export type RemoteRowOptions = {
  /** The scope being served: a remote row is filtered by the same rules as a local one. */
  scope?: SessionScope | undefined;
  /** The one row a deep link asked for; every other remote row is left out. */
  only?: string | undefined;
  /** Public ids the caller already holds a row for: a remote row for one of them is left out. */
  exclude?: ReadonlySet<string> | undefined;
};

export type MergeRemoteRowsOptions = RemoteRowOptions & {
  /** The page size, applied after ordering, so a page holds the same rows on every path. */
  limit?: number | undefined;
};

export type MergedRemoteRows = {
  /** The remote rows (or, from `mergeRemoteRows`, the local ones too), in sidebar order. */
  rows: readonly SavedSession[];
  /**
   * Owner edges for the remote rows, for the `withWorkspaces` walk the serving path already runs.
   * Read-only: callers copy it into their own lineage map.
   */
  lineage: SessionLineage;
};

const NO_REMOTE_LINEAGE: SessionLineage = new Map();
const NO_ROWS: readonly SavedSession[] = [];

/**
 * A remote session is always spawned — `spawn_task` is the only thing that records a home — so it is
 * never an automatic pull request review. `automation: "review"` in its row is only what its own
 * object puts on any read-only workspace (`buildSessionRow`), and taking it as provenance would list
 * the worker in Reviews and count it there, while a local row is classified by the GitHub thread
 * `owner` holds and a remote id never has one. Dropping the marker normalises facts stored before
 * this change as they are read, without rewriting them.
 */
function spawnedFacts(facts: SessionFacts): SessionFacts {
  if (facts.row.automation === undefined) return facts;

  const { automation: _automation, ...row } = facts.row;

  return { ...facts, row };
}

/** No remote rows: the count roll-up a cold cache starts from and a reset returns to. */
const NO_REMOTE_COUNTS: SessionListCounts = {
  active: 0,
  archived: 0,
  reviews: 0,
  all: 0,
  pinned: 0,
};

/** Sidebar order: newest first, canonical tie-break by id (as `listSessions` sorts). */
export const byUpdatedAt = (a: SavedSession, b: SavedSession) =>
  b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);

/**
 * The remote rows one scope serves, and their parent edges: the stored path's half of the list,
 * where the local rows are the table's own entries rather than `SavedSession` objects.
 *
 * A remote row carries the parent's sidebar row id from `remote.parents`; the caller merges
 * `lineage` into the map it hands `withWorkspaces`, which is what nests a remote row under its
 * parent and puts it in its parent's workspace.
 */
export function remoteRows(
  remote: RemoteSessionsView | undefined,
  options: RemoteRowOptions = {},
): MergedRemoteRows {
  if (remote === undefined || remote.facts.length === 0)
    return { rows: NO_ROWS, lineage: NO_REMOTE_LINEAGE };

  const lineage = new Map<string, { parentId?: string; workspaceId?: string }>();
  const added: SavedSession[] = [];

  for (const facts of remote.facts) {
    const parentId = remote.parents.get(facts.publicId);

    // Every edge, so a page's ancestry resolves even when the row itself is out of the page.
    lineage.set(facts.publicId, { ...(parentId !== undefined && { parentId }) });

    // The local side of a deep link is already filtered by the caller (`listSessions` builds the
    // one row it was asked for), so `only` here only narrows the remote rows.
    if (options.only !== undefined && facts.publicId !== options.only) continue;

    if (options.exclude?.has(facts.publicId)) continue;

    const row = remoteRow(facts, parentId);

    if (!inScope(row, options.scope)) continue;
    added.push(row);
  }

  return { rows: added.sort(byUpdatedAt), lineage };
}

/**
 * The sidebar's rows: the local ones plus every remote session's, in one order.
 *
 * `local` is whatever the serving path already has for the scope (a live build's rows, or the
 * stored table's), and a local row always wins for an id both sides hold: that would be one
 * session listed twice, which only a corrupt home could produce.
 *
 * With no remote view (nothing homed, nothing pushed) the same array comes back and no map is
 * allocated: the merge costs one in-memory check per list build.
 */
export function mergeRemoteRows(
  local: readonly SavedSession[],
  remote: RemoteSessionsView | undefined,
  options: MergeRemoteRowsOptions = {},
): MergedRemoteRows {
  if (remote === undefined || remote.facts.length === 0)
    return { rows: local, lineage: NO_REMOTE_LINEAGE };

  const added = remoteRows(remote, {
    ...options,
    exclude: new Set(local.map((row) => row.id)),
  });

  if (added.rows.length === 0) return { rows: local, lineage: added.lineage };

  const rows = [...local, ...added.rows].sort(byUpdatedAt);

  return {
    rows: options.limit === undefined ? rows : rows.slice(0, options.limit),
    lineage: added.lineage,
  };
}

/**
 * `owner`'s stored remote facts, cached in memory per isolate.
 *
 * The first read behind a true `hasHomes()` lists the whole `remote-facts:` prefix (paged by
 * REMOTE_FACTS_PAGE, every page so no session is left out) and fills in the parents it does not
 * have yet in batched gets; every later list build and every push after it is served from memory.
 * While nothing is homed every caller passes `homes: false` and this class reads nothing at all.
 *
 * The pushed rows are also counted: `counts` is the roll-up of the scopes they fall in, moved by
 * each push and read in memory by the list path, so the sidebar's badges count what it shows
 * without aggregating the stored table or walking the facts.
 *
 * The parents it hands back are RAW `child-parent:` values, exactly as `owner` recorded them when it
 * minted a home: `publicIdFor`'s name for the parent (in `owner`, its conversation id), which is not
 * the id that parent's row is listed by when it has a `session:` alias. Resolving them is the
 * caller's one job here (`Agent.remoteSessionFacts` → `sidebarParentOf`); nothing in this file
 * assumes a recorded value is a row id.
 */
export class RemoteFacts {
  private readonly facts = new Map<string, SessionFacts>();
  /** Parents `owner` recorded, including the ids it looked up and found none for (`checked`). */
  private readonly parents = new Map<string, string>();
  private readonly checked = new Set<string>();
  /** True while some fact's parent has not been asked for yet, so an idle build scans nothing. */
  private parentsPending = false;
  private loaded = false;
  private loading: Promise<void> | undefined;
  /** The facts as a list, rebuilt on a push rather than on every list build. */
  private listed: readonly SessionFacts[] | undefined;
  /**
   * What the held facts add to each scope's count, folded in as they are remembered: a push costs
   * five additions, never a walk of the facts or a read of the table.
   */
  private counted: SessionListCounts = { ...NO_REMOTE_COUNTS };

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly page = REMOTE_FACTS_PAGE,
  ) {}

  /**
   * The stored facts, or undefined when nothing is homed (and then nothing is read).
   *
   * `homes` is `owner`'s cached answer (`Agent.hasHomes()`): false means no session object exists,
   * so there is nothing to list and this returns without touching storage or the cache.
   */
  async view(homes: boolean): Promise<RemoteSessionsView | undefined> {
    if (!homes) return undefined;

    await this.load();

    if (this.facts.size === 0) return undefined;

    await this.loadParents();

    this.listed ??= [...this.facts.values()];

    return { facts: this.listed, parents: this.parents, counts: { ...this.counted } };
  }

  /**
   * The counts the held facts add to the sidebar's badges, or undefined before they have been
   * read: nothing is added to (and nothing is read for) a caller with no roll-up yet, which is
   * every caller while nothing is homed. In memory only, so a projection can ask it.
   */
  counts(): SessionListCounts | undefined {
    return this.loaded ? { ...this.counted } : undefined;
  }

  /** One session's facts for a deep link, from the cache `view` filled. */
  async one(publicId: string, homes: boolean): Promise<SessionFacts | undefined> {
    if (!homes) return undefined;

    await this.load();

    return this.facts.get(publicId);
  }

  /**
   * Store one push under its one key, unless what `owner` holds is already newer. Answers whether
   * the push was kept and whether it moved a scope count, so a duplicated or late RPC costs one
   * small read and no write, and a push that moved a badge is published as the membership change it
   * is rather than as a row delta.
   */
  async save(facts: SessionFacts): Promise<{ stored: boolean; counted: boolean }> {
    const normalised = spawnedFacts(facts);

    const stored =
      this.facts.get(normalised.publicId) ??
      (await this.storage.get<SessionFacts>(remoteFactsKey(normalised.publicId)));

    if (!newer(normalised, stored)) return { stored: false, counted: false };

    await this.storage.put(remoteFactsKey(normalised.publicId), normalised);

    const counted = { ...this.counted };

    this.remember(normalised);

    return { stored: true, counted: !sameCounts(counted, this.counted) };
  }

  /**
   * Fold a push into the cache. False for a stale or duplicate seq, so the caller publishes
   * nothing: a repeated push must not move a sidebar row backwards.
   */
  remember(facts: SessionFacts) {
    const normalised = spawnedFacts(facts);
    const stored = this.facts.get(normalised.publicId);

    if (!newer(normalised, stored)) return false;

    this.facts.set(normalised.publicId, normalised);
    this.listed = undefined;
    this.recount(stored, normalised);

    if (!this.checked.has(normalised.publicId)) this.parentsPending = true;

    return true;
  }

  /**
   * Move one kept push's counts: the fact it replaces leaves its scopes and the new row joins its
   * own, by the same predicates the list filters with (`inScope`). Constant work per push: the
   * badges are current from the pushes themselves, never from a scan of the facts or the table.
   */
  private recount(stored: SessionFacts | undefined, facts: SessionFacts) {
    if (stored !== undefined) countInto(this.counted, stored.row, -1);

    countInto(this.counted, facts.row, 1);
  }

  /** Tests only: start from a cold cache, as a fresh isolate does. */
  resetForTests() {
    this.facts.clear();
    this.parents.clear();
    this.checked.clear();
    this.parentsPending = false;
    this.loaded = false;
    this.loading = undefined;
    this.listed = undefined;
    this.counted = { ...NO_REMOTE_COUNTS };
  }

  /**
   * List the prefix once per isolate, every page: the keys are never deleted, so paging from one
   * short page to the next cannot skip or repeat a session. A failed read leaves the cache cold,
   * so the next list build asks again.
   */
  private load() {
    if (this.loaded) return Promise.resolve();

    this.loading ??= this.listAll()
      .then(() => {
        this.loaded = true;
      })
      .finally(() => {
        this.loading = undefined;
      });

    return this.loading;
  }

  private async listAll() {
    let start: string | undefined;

    do {
      const page: Map<string, SessionFacts> = await this.storage.list<SessionFacts>({
        prefix: REMOTE_FACTS_PREFIX,
        startAfter: start,
        limit: this.page,
      });

      for (const [key, value] of page) this.remember(storedFacts(key, value));

      start = page.size === this.page ? [...page.keys()].at(-1) : undefined;
    } while (start);
  }

  /**
   * The parents of the facts held now, in batched gets (`storage.get` takes 128 keys at most). They
   * are recorded values, not row ids: the caller resolves them before merging (see the class doc).
   */
  private async loadParents() {
    if (!this.parentsPending) return;

    const missing = [...this.facts.keys()].filter((id) => !this.checked.has(id));

    if (missing.length === 0) {
      this.parentsPending = false;

      return;
    }

    for (let offset = 0; offset < missing.length; offset += 100) {
      const batch = missing.slice(offset, offset + 100);
      const found = await this.storage.get<string>(batch.map(remoteParentKey));

      for (const id of batch) {
        const parent = found.get(remoteParentKey(id));

        this.checked.add(id);

        if (parent !== undefined) this.parents.set(id, parent);
      }
    }

    this.parentsPending = false;
  }
}

/**
 * The facts a stored key holds, named by the key: the key is what `owner` wrote, so a value that
 * disagrees with it (only a corrupt write could) is corrected rather than trusted.
 */
function storedFacts(key: string, value: SessionFacts): SessionFacts {
  const publicId = key.slice(REMOTE_FACTS_PREFIX.length);

  return value.publicId === publicId ? value : { ...value, publicId };
}
