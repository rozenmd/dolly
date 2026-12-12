import { pullRow, pullSummaryKey, rowWithPull, type CachedPullSummary } from "./pull-summary";
import type { SavedSession, SessionScope } from "./session-contracts";
import { sessionDirKey, type SessionDirRecord } from "./session-directory";
import type { PublicSessionId } from "./session-id";
import type { SessionLineage, SessionListCounts } from "./session-list";
import { sameCounts, type RowProjection } from "./session-list-updates";
import type { ActivityChange } from "./sessions-feed";

export type SessionFacts = {
                                                                             
  publicId: string;
                                                                                   
  seq: number;

  row: SavedSession;
                                                                   
  running: boolean;
                                                                                                
  activity?: string;
                                                                                                    
  at: number;

  kind?: string;

  ownWorkspace?: true;

  wakeAt?: number;
  wakeConversations?: readonly string[];

  waiters?: readonly { id: string; token: string }[];

  seenAt?: number;

  runEnd?: { status: "succeeded" | "failed"; summary?: string; error?: string };

  pullClaimed?: true;
};

export const REMOTE_FACTS_PREFIX = "remote-facts:";

export const remoteFactsKey = (publicId: string) => `${REMOTE_FACTS_PREFIX}${publicId}`;

export const REMOTE_FACTS_PAGE = 1_000;

export const REMOTE_PARENT_PREFIX = "child-parent:";

export const remoteParentKey = (publicId: string) => `${REMOTE_PARENT_PREFIX}${publicId}`;

export function newer(incoming: SessionFacts, stored: SessionFacts | undefined) {
  return stored === undefined || incoming.seq > stored.seq;
}

type Editable<Row> = { -readonly [Field in keyof Row]: Row[Field] };

export type RowFacts = Pick<
  SessionFacts,
  "publicId" | "row" | "running" | "activity" | "ownWorkspace"
>;

export function remoteRow(facts: RowFacts, parentId?: string): SavedSession {
  const row: Editable<SavedSession> = { ...facts.row, id: facts.publicId, running: facts.running };

  if (facts.ownWorkspace !== true) delete row.workspaceId;
  delete row.sidebarParentId;
  delete row.activity;

  if (facts.running && facts.activity !== undefined) row.activity = facts.activity;

  if (parentId === undefined) delete row.parentId;
  else row.parentId = parentId;

  return row;
}

export type RowOrigin = {
                                                                                            
  parentId?: string;
                                                                                                      
  chiefChild: boolean;
                                                                                                    
  parentWorkspaceId?: string;

  ownWorkspace?: true;

  pendingWorkspace?: true;

  selfChief?: true;
};

export const NO_ROW_ORIGIN: RowOrigin = { chiefChild: false };

export function remoteRowAtOrigin(facts: RowFacts, origin: RowOrigin): SavedSession {
  const row = remoteRow(facts, origin.parentId);

  const { automation: _automation, ...parented } = row;
  const decided = origin.chiefChild && row.automation !== undefined ? parented : row;

  const marked = origin.selfChief === true ? { ...decided, chief: true } : decided;

  if (origin.parentId === undefined)
    return {
      ...marked,
      ...(origin.ownWorkspace === true &&
        facts.row.workspaceId !== undefined && { workspaceId: facts.row.workspaceId }),
    };

  if (origin.chiefChild)
    return {
      ...marked,
      ...(facts.row.workspaceId !== undefined && { workspaceId: facts.row.workspaceId }),
    };

  return { ...marked, workspaceId: origin.parentWorkspaceId ?? origin.parentId };
}

export function remoteActivity(facts: SessionFacts): ActivityChange {
  return {
    id: facts.publicId,
    activity: facts.running ? facts.activity : undefined,
  };
}

export function remotePullRow(
  row: SavedSession,
  facts: Pick<SessionFacts, "running" | "seenAt">,
  cached: CachedPullSummary | undefined,
  now: number,
  secrets: readonly string[],
): PulledRow {
  const fields = pullRow({
    namesPull: true,
    cached,
    now,
    created: true,
    waitingOn: row.status?.waitingOn,
    running: facts.running,
  });

  return {
    row: rowWithPull(
      row,
      {
                                                                                                    
        claimed: true,
        ...(fields.summary !== undefined && { summary: fields.summary }),
        ...(fields.readySince !== undefined && { readySince: fields.readySince }),
      },
      facts.seenAt ?? 0,
      secrets,
    ),
    expiresAt: fields.expiresAt ?? Infinity,
  };
}

export type PulledRow = {
  row: SavedSession;
                                                                             
  expiresAt: number;
};

export type PulledRows = {
  rows: SavedSession[];
                                                                   
  expiresAt: number;
};

const NO_PULL_KEYS: ReadonlySet<string> = new Set();

export function remotePullKeys(remote: RemoteSessionsView | undefined): ReadonlySet<string> {
  if (remote === undefined || remote.facts.length === 0) return NO_PULL_KEYS;

  const keys = new Set<string>();

  for (const fact of remote.facts) {
    const pull = fact.row.pullRequest;

    if (pull !== undefined) keys.add(pullSummaryKey(pull));
  }

  return keys;
}

export function remotePullRows(
  rows: SavedSession[],
  remote: RemoteSessionsView | undefined,
  cached: ReadonlyMap<string, CachedPullSummary>,
  now: number,
  secrets: readonly string[],
): PulledRows {
  if (remote === undefined || remote.facts.length === 0 || cached.size === 0)
    return { rows, expiresAt: Infinity };

  const facts = new Map(remote.facts.map((fact) => [fact.publicId, fact]));
  let expiresAt = Infinity;
  let changed = false;

  const pulled = rows.map((row) => {
    const fact = facts.get(row.id);
    const pull = row.pullRequest;

    if (fact === undefined || fact.pullClaimed !== true || pull === undefined) return row;

    const read = cached.get(pullSummaryKey(pull));

    if (read === undefined) return row;

    const merged = remotePullRow(row, fact, read, now, secrets);

    expiresAt = Math.min(expiresAt, merged.expiresAt);
    changed = true;

    return merged.row;
  });

  return { rows: changed ? pulled : rows, expiresAt };
}

export function remoteProjection(
  facts: SessionFacts,
  parentId: string | undefined,
  counts: SessionListCounts,
  pull?:
    | {
        cached?: CachedPullSummary | undefined;
        now: number;
        secrets?: readonly string[] | undefined;
      }
    | undefined,
): RowProjection {
  const row = remoteRow(facts, parentId);
  const ref = facts.row.pullRequest;

  const pulled =
    ref !== undefined && facts.pullClaimed === true && pull !== undefined
      ? remotePullRow(row, facts, pull.cached, pull.now, pull.secrets ?? [])
      : { row, expiresAt: Infinity };

  return {
    sourceId: facts.publicId,
    row: pulled.row,
    counts,
    expiresAt: pulled.expiresAt,
  };
}

export type RemoteSessionsView = {
                                             
  facts: readonly SessionFacts[];
                                                                       
  parents: ReadonlyMap<string, string>;
                                                                                                
  counts?: SessionListCounts | undefined;
};

export function addCounts(base: SessionListCounts, extra: SessionListCounts): SessionListCounts {
  return {
    active: base.active + extra.active,
    archived: base.archived + extra.archived,
    reviews: base.reviews + extra.reviews,
    all: base.all + extra.all,
    pinned: base.pinned + extra.pinned,
  };
}

function inScope(row: SavedSession, scope: SessionScope | undefined) {
  if (scope === undefined || scope === "all") return true;

  const archived = row.archived === true;

  switch (scope) {
    case "active":
      return !archived;
    case "archived":
      return archived;
    case "reviews":
    case "pinned":
      return false;
  }
}

function countInto(counts: SessionListCounts, row: SavedSession, sign: 1 | -1) {
  counts.all += sign;

  for (const scope of ["active", "archived", "reviews", "pinned"] as const)
    if (inScope(row, scope)) counts[scope] += sign;
}

export type RemoteRowOptions = {
                                                                                           
  scope?: SessionScope | undefined;
                                                                               
  only?: string | undefined;
                                                                                                 
  exclude?: ReadonlySet<string> | undefined;

  ancestors?: Iterable<string> | undefined;
};

export type MergeRemoteRowsOptions = RemoteRowOptions & {
                                                                                            
  limit?: number | undefined;
};

export type MergedRemoteRows = {
                                                                                            
  rows: readonly SavedSession[];

  lineage: SessionLineage;
};

const NO_REMOTE_LINEAGE: SessionLineage = new Map();
const NO_ROWS: readonly SavedSession[] = [];

const NO_REMOTE_COUNTS: SessionListCounts = {
  active: 0,
  archived: 0,
  reviews: 0,
  all: 0,
  pinned: 0,
};

export const byUpdatedAt = (a: SavedSession, b: SavedSession) =>
  b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);

const byRemoteOrder = (a: SessionFacts, b: SessionFacts) =>
  b.row.updatedAt - a.row.updatedAt || a.publicId.localeCompare(b.publicId);

function lowerBound(rows: readonly SessionFacts[], fact: SessionFacts) {
  let low = 0;
  let high = rows.length;

  while (low < high) {
    const middle = (low + high) >>> 1;
    // SAFETY: `middle` is strictly inside `[low, high)`, which is inside the array.
    const at = rows[middle] as SessionFacts;

    if (byRemoteOrder(at, fact) < 0) low = middle + 1;
    else high = middle;
  }

  return low;
}

function insertRow(rows: SessionFacts[], fact: SessionFacts) {
  rows.splice(lowerBound(rows, fact), 0, fact);
}

function removeRow(rows: SessionFacts[], fact: SessionFacts) {
  const index = lowerBound(rows, fact);

  if (rows[index]?.publicId === fact.publicId) rows.splice(index, 1);
}

type ScopeAnswer = {
                                                                        
  rows: (scope: SessionScope | undefined, only: string | undefined) => readonly SessionFacts[];
                                                                 
  has: (publicId: string) => boolean;

  ownWorkspace: (publicId: string) => string | undefined;
};

const scopeRows = new WeakMap<readonly SessionFacts[], ScopeAnswer>();

function factsFor(
  facts: readonly SessionFacts[],
  scope: SessionScope | undefined,
  only: string | undefined,
): readonly SessionFacts[] {
  return scopeRows.get(facts)?.rows(scope, only) ?? facts;
}

function isRemoteFact(facts: readonly SessionFacts[], publicId: string): boolean {
  const answer = scopeRows.get(facts);

  return answer === undefined
    ? facts.some((fact) => fact.publicId === publicId)
    : answer.has(publicId);
}

function ownWorkspaceOf(facts: readonly SessionFacts[], publicId: string): string | undefined {
  const answer = scopeRows.get(facts);

  if (answer !== undefined) return answer.ownWorkspace(publicId);

  const fact = facts.find((held) => held.publicId === publicId);

  return fact?.ownWorkspace === true ? fact.row.workspaceId : undefined;
}

function orderScope(all: readonly SessionFacts[], scope: SessionScope) {
  return all.filter((facts) => inScope(facts.row, scope)).sort(byRemoteOrder);
}

function selectScope(
  all: readonly SessionFacts[],
  scopes: Map<SessionScope, SessionFacts[]>,
  scope: SessionScope | undefined,
  only: string | undefined,
): readonly SessionFacts[] {
                                                                                   
  if (only !== undefined) {
    const facts = all.find((held) => held.publicId === only);

    return facts !== undefined && inScope(facts.row, scope) ? [facts] : NO_FACTS;
  }

  const key = scope ?? "all";
  let rows = scopes.get(key);

  if (rows === undefined) {
    rows = orderScope(all, key);
    scopes.set(key, rows);
  }

  return rows;
}

export function remoteRows(
  remote: RemoteSessionsView | undefined,
  options: RemoteRowOptions = {},
): MergedRemoteRows {
  if (remote === undefined || remote.facts.length === 0)
    return { rows: NO_ROWS, lineage: NO_REMOTE_LINEAGE };

  const facts = factsFor(remote.facts, options.scope, options.only);
  const anchors = [...(options.ancestors ?? [])];

  if (facts.length === 0 && anchors.length === 0)
    return { rows: NO_ROWS, lineage: NO_REMOTE_LINEAGE };

  const added: SavedSession[] = [];

  for (const fact of facts) {

    if (options.only !== undefined && fact.publicId !== options.only) continue;

    if (options.exclude?.has(fact.publicId)) continue;

    const row = remoteRow(fact, remote.parents.get(fact.publicId));

    if (!inScope(row, options.scope)) continue;
    added.push(row);
  }

  if (facts === remote.facts) added.sort(byUpdatedAt);

  const lineage = new Map<string, { parentId?: string; workspaceId?: string }>();

  const walk = (start: string) => {
    const seen = new Set<string>();
    let id: string | undefined = start;

    while (id !== undefined && !seen.has(id)) {
      seen.add(id);

      const parentId = remote.parents.get(id);

      if (parentId !== undefined) lineage.set(id, { parentId });
      else if (isRemoteFact(remote.facts, id)) {
        const workspaceId = ownWorkspaceOf(remote.facts, id);

        lineage.set(id, workspaceId === undefined ? {} : { workspaceId });
      }

      id = parentId !== undefined && isRemoteFact(remote.facts, parentId) ? parentId : undefined;
    }
  };

  for (const row of added) walk(row.id);

  for (const id of anchors) if (isRemoteFact(remote.facts, id)) walk(id);

  return { rows: added.length === 0 ? NO_ROWS : added, lineage };
}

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

export class RemoteFacts {
  private readonly facts = new Map<string, SessionFacts>();
                                                                                                 
  private readonly parents = new Map<string, string>();
  private readonly checked = new Set<string>();
                                                                                                  
  private parentsPending = false;
  private loaded = false;
  private loading: Promise<void> | undefined;
                                                                                                  
  private all: SessionFacts[] | undefined;
                                                                                                    
  private slots = new Map<string, number>();
                                                                                                 
  private scopes = new Map<SessionScope, SessionFacts[]>();

  private readonly pending = new Set<string>();

  private counted: SessionListCounts = { ...NO_REMOTE_COUNTS };

  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly page = REMOTE_FACTS_PAGE,
  ) {}

  async view(homes: boolean): Promise<RemoteSessionsView | undefined> {
    if (!homes) return undefined;

    await this.load();

    if (this.facts.size === 0) return undefined;

    await this.loadParents();

    while (this.parentsPending) await this.loadParents();

    if (this.pending.size > 0 && this.all !== undefined) this.rebuild();

    const facts = this.rows();

    return { facts, parents: this.parents, counts: { ...this.counted } };
  }

  counts(): SessionListCounts | undefined {
    return this.loaded ? { ...this.counted } : undefined;
  }

  async one(publicId: string, homes: boolean): Promise<SessionFacts | undefined> {
    if (!homes) return undefined;

    await this.load();

    return this.facts.get(publicId);
  }

  async save(
    facts: SessionFacts,
    first?: { publicId: PublicSessionId; record: SessionDirRecord },
  ): Promise<{ stored: boolean; counted: boolean }> {
    const stored =
      this.facts.get(facts.publicId) ??
      (await this.storage.get<SessionFacts>(remoteFactsKey(facts.publicId)));

    if (!newer(facts, stored)) return { stored: false, counted: false };

    await this.storage.put({
      [remoteFactsKey(facts.publicId)]: facts,
      ...(stored === undefined &&
        first !== undefined && {
          [sessionDirKey(first.publicId)]: first.record,
        }),
    });

    const counted = { ...this.counted };

    this.remember(facts);

    return { stored: true, counted: !sameCounts(counted, this.counted) };
  }

  remember(facts: SessionFacts) {
    const stored = this.facts.get(facts.publicId);

    if (!newer(facts, stored)) return false;

    this.facts.set(facts.publicId, facts);

    this.recount(stored, facts);

    if (stored === undefined || this.pending.has(facts.publicId)) this.pending.add(facts.publicId);
    else this.replace(stored, facts);

    if (!this.checked.has(facts.publicId)) this.parentsPending = true;

    return true;
  }

  private recount(stored: SessionFacts | undefined, facts: SessionFacts) {
    if (stored !== undefined) countInto(this.counted, stored.row, -1);

    countInto(this.counted, facts.row, 1);
  }

  resetForTests() {

    if (this.all !== undefined)
      scopeRows.set(this.all, {
        rows: () => NO_FACTS,
        has: () => false,
        ownWorkspace: () => undefined,
      });

    this.facts.clear();
    this.parents.clear();
    this.checked.clear();
    this.parentsPending = false;
    this.loaded = false;
    this.loading = undefined;
    this.all = undefined;
    this.slots = new Map();
    this.pending.clear();
    this.scopes = new Map();
    this.counted = { ...NO_REMOTE_COUNTS };
  }

  private replace(stored: SessionFacts, facts: SessionFacts) {
    if (this.all !== undefined) {
      const slot = this.slots.get(facts.publicId);

      if (slot !== undefined) this.all[slot] = facts;
    }

    for (const [scope, rows] of this.scopes) {
      const was = inScope(stored.row, scope);
      const is = inScope(facts.row, scope);

      if (was && is && stored.row.updatedAt === facts.row.updatedAt) {
        const index = lowerBound(rows, stored);

        if (rows[index]?.publicId === facts.publicId) {
          rows[index] = facts;
          continue;
        }
      }

      if (was) removeRow(rows, stored);

      if (is) insertRow(rows, facts);
    }
  }

  private rows(): readonly SessionFacts[] {
    if (this.all === undefined) this.install([...this.facts.values()]);

    return this.all ?? NO_FACTS;
  }

  private rebuild() {
    const added: SessionFacts[] = [];

    for (const id of this.pending) {
      const facts = this.facts.get(id);

      if (facts !== undefined) added.push(facts);
    }

    this.install([...this.facts.values()], added);
  }

  private install(all: SessionFacts[], added: readonly SessionFacts[] = []) {
    const scopes = new Map<SessionScope, SessionFacts[]>();

    for (const [scope, rows] of this.scopes) {
      const touched = added.filter((facts) => inScope(facts.row, scope));

      if (touched.length === 0) {
        scopes.set(scope, rows);
        continue;
      }

      const next = [...rows];

      for (const facts of touched) insertRow(next, facts);

      scopes.set(scope, next);
    }

    const slots = new Map<string, number>();

    for (const [index, facts] of all.entries()) slots.set(facts.publicId, index);

    this.all = all;
    this.scopes = scopes;
    this.slots = slots;
    this.pending.clear();

    scopeRows.set(all, {
      rows: (scope, only) => selectScope(all, scopes, scope, only),
      has: (publicId) => slots.has(publicId),
      ownWorkspace: (publicId) => {
        const slot = slots.get(publicId);

        if (slot === undefined) return undefined;

        const facts = all[slot];

        return facts?.ownWorkspace === true ? facts.row.workspaceId : undefined;
      },
    });
  }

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

    this.parentsPending = this.facts.size > this.checked.size;
  }
}

const NO_FACTS: readonly SessionFacts[] = [];

function storedFacts(key: string, value: SessionFacts): SessionFacts {
  const publicId = key.slice(REMOTE_FACTS_PREFIX.length);

  return value.publicId === publicId ? value : { ...value, publicId };
}
