import { pullRow, pullSummaryKey, rowWithPull, type CachedPullSummary } from "./pull-summary";
import type { SavedSession, SessionScope } from "./session-contracts";
import { sessionDirKey, type SessionDirRecord } from "./session-directory";
import type { PublicSessionId } from "./session-id";
import type { SessionLineage, SessionListCounts } from "./session-list";
import { sameCounts, type RowProjection } from "./session-list-updates";
import type { ActivityChange } from "./sessions-feed";

/**
 * What a session object tells `owner` about itself, so the sidebar can show it.
 *
 * A session that runs in its own Durable Object (session-home.ts) has no conversation, no
 * `session:` row and no alias in `owner`: the only thing `owner` can list for it is what its own
 * object pushes. One push is ONE stored key, `remote-facts:<public id>`, read back as a bounded,
 * cached prefix list (RemoteFacts below) and merged into the list and the feed in memory; the first
 * push a session stores also carries its directory record (session-directory.ts) in that same put,
 * so a record exists only once the object has reported. What kind of session it is travels in that
 * value (`kind`), decided by the creation path that made it; `owner` stores it as it came and
 * decides what its own record says from its own records — the parent it recorded for a spawned
 * session, or the origin record it wrote for one it created itself with no parent
 * (session-origin.ts) — rather than from the session's answer. The same records decide one field of
 * the stored value (`ownWorkspace`): for a session it created itself, and only for one of those, the
 * workspace its row states is the workspace it starts, and the row keeps it. Nothing is moved,
 * rewritten or deleted: a remote session's facts are additive beside the local rows.
 *
 * `owner` drops a push that is not newer than the last one it stored (`newer`), so a retry, a
 * duplicated delivery or a push that overtook an older one cannot move a row backwards.
 */

/** The terminal projection of an automatic review's delivery task. */
export type ReviewOutcome = { status: "succeeded" | "failed"; error?: string };

/** One session object's account of its own sidebar row, running state and activity. */
export type SessionFacts = {
  /** The only name it has in `owner`: `home:<publicId>` names its object. */
  publicId: string;
  /** Monotonic per session object; `owner` keeps the highest seq it has stored. */
  seq: number;
  /**
   * Its list row, exactly as `buildSessionRow` builds it (already redacted by its own object,
   * which borrows `owner`'s secrets). It is not served as it stands: `remoteRow` and
   * `remoteRowAtOrigin` apply the fields only `owner` decides on top of it — `id`, `running`,
   * `activity`, `parentId`, the workspace the row joins, and a chief delegation's missing
   * automatic-review marker — on both the push path and the object's own row route.
   */
  row: SavedSession;
  /** Its object has live, non-background work: the running dot. */
  running: boolean;
  /** What it is doing now, in one line worded like a transcript step; absent unless running. */
  activity?: string;
  /** When its object observed this (ms). Not used for ordering: the row's `updatedAt` orders it. */
  at: number;
  /**
   * What kind of session this is, in its own words: the kind its creation path decided, recorded
   * with its adoption and stated in every push. `owner` narrows it at the RPC boundary (agent.ts's
   * `statedSessionKind`) and keeps it only when its own records agree — a spawned session is a
   * worker, and one `owner` created itself is the kind its `session-origin:` record names — so a
   * push never persists a kind that record denies. That record's `kind` itself comes from `owner`'s
   * own storage, never from this field.
   *
   * A push is unauthenticated, so this is a `string` on the wire and nothing more: `owner` keeps
   * only a kind this build knows and drops anything else — a missing value, a kind from a build this
   * one predates, a value that is not a string — so the stored value carries no `kind` at all for
   * those, and no string an object chose is ever persisted. That also keeps `redactFacts`' contract
   * (every string a session object put in a push is masked) true for this field without masking it:
   * the only value that can reach it is a kind's name.
   *
   * Costs the push no storage operation: it is one field of the value `save` writes.
   */
  kind?: string;
  /**
   * Recorded by `owner`, never sent by the session object: this session has no parent, by `owner`'s
   * own records — it holds a `session-origin:` record for it and no `child-parent:`
   * (session-origin.ts) — so the workspace its row states is the workspace it starts. `remoteRow`
   * keeps that `workspaceId` for it, and `remoteRows` gives it a root edge in it, so its spawned
   * workers follow it there.
   *
   * `owner` decides it once, at intake, from the origin record the batched get the push's provenance
   * already reads (`Agent.sessionFacts`), and stores it with the facts: the list never reads a
   * record of its own for it, and the push costs no storage operation more than it did. The object
   * that hosts the session asks the same question of the same record for the row it serves
   * (`RowOrigin.ownWorkspace`), so the two paths answer one row.
   *
   * Absent on every value stored before the field existed, and on every push `owner` accepted on a
   * recorded parent: what those rows state as their workspace is still dropped, byte for byte as it
   * was. The push cannot set it either — the push boundary decodes the fields a push declares and
   * drops the rest.
   */
  ownWorkspace?: true;
  /**
   * Recorded by `owner`, never sent by the session object: this session is an automatic pull request
   * review, by the one record that decides it — its own `session-origin:` record, a `github` origin
   * with `review: true` — read in the batched get the push already makes and stored with the facts.
   *
   * The list needs it for exactly what the local rows get from `owner`'s own reviews record: a
   * review is listed under Reviews, counted there, and kept out of Active and Archived (session-list
   * applies those rules to its own rows). A pushed `automation` marker is NOT that evidence — it also
   * marks read-only workers — so a remote review's scopes and counts would otherwise read it as an
   * ordinary active session.
   *
   * Absent on every value stored before the field existed, and on every session whose origin record
   * is not a review: a row without it keeps the classification a remote row always had.
   */
  review?: true;
  /** The first terminal result, retained only for `owner`'s recorded review origins. */
  reviewOutcome?: ReviewOutcome;
  /**
   * Recorded by `owner` on a push that says the session stopped running, never sent by the
   * session object: the `owner`-clock instant that push was stored, and the conversations whose
   * `session_turn` waits named the child then (none when none did), a registration still reading
   * its children included. A wait registered after that point belongs to a later turn, so
   * replaying the stop to finish a wake the previous attempt could not confirm may complete only
   * those conversations (and, within one, only a wait older than `wakeAt`). Absent on a running
   * push, and on a stopped one stored before these fields existed (a replay then keeps the old
   * behaviour).
   */
  wakeAt?: number;
  wakeConversations?: readonly string[];
  /**
   * Sent by the session object on a push that says the session stopped running, never stored by
   * `owner`: the sessions waiting for this one's turn to end, as its own object's `waiters` key
   * names them (session-waiters.ts). `owner` forwards a wake to each of them and keeps nothing —
   * the list is the target's own registration, not a record of `owner`'s — and the target clears
   * exactly the ids it sent once the push is confirmed (`woke: true`). Absent when nothing waits,
   * and from an object that predates the field (or of an `owner` that drops it): the waiter's own
   * re-check then completes the wait, a nap later.
   */
  waiters?: readonly { id: string; token: string }[];
  /**
   * What its object's build had already seen when it pushed: its max(`attentionSeenAt`,
   * `promptedAt`) (session-list.ts), one number in the value `save` writes, so the push costs no
   * storage operation for it. `owner` uses it to decide whether a `pr_ready` badge is due on the
   * row it merges: a cached read that found the pull request ready at or before it is one the
   * owner has already seen, so no badge. It can only ever hide that session's own badge — the
   * object can neither show one `owner`'s records deny nor hide one it does not own. Absent on a
   * value stored before the field existed, which reads as 0.
   */
  seenAt?: number;
  /**
   * How the last turn of a run of an automation ended, stated by the object hosting the run
   * (agent.ts's `recordRunEnd`), so `owner` can settle the run's row (automations.ts's
   * `settleRunBySession`): the same status, summary and error `AutomationRunTask` records for a run
   * `owner` hosts, read from the same entry.
   *
   * It names no automation and no run: `owner` takes the automation from its own `session-origin:`
   * record and finds the row by the public id it minted, so a push can only ever settle its own
   * run. Stored as it stands for repeated stops (a settle that was cut off is repeated), one field
   * of the value the push already writes, so it costs the push no storage operation. Absent on every
   * other session's value, and on a run's until its first turn ends.
   */
  runEnd?: { status: "succeeded" | "failed"; summary?: string; error?: string };
  /**
   * Recorded by `owner`, never sent by a session object: this row's `pullRequest` is one `owner`'s
   * own `pr-owner:` record claims for this session (`pullOwned`, agent.ts). A push that names a
   * pull request `owner` has not recorded for it is stored without the ref; when the record does
   * name it, the ref is kept and this flag says the check happened. It is one boolean in the value
   * `save` writes, so the push costs no storage operation for it, and the push cannot set it
   * (`SessionFactsInput` declares it only to drop it).
   *
   * The merge applies a cached read and a `pr_ready` badge only to a stamped row: a value stored
   * before this field existed (a pre-gate row) is served exactly as main served it — the reference
   * as it was pushed, no summary and no badge — instead of being trusted after the fact.
   */
  pullClaimed?: true;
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
 * What building a remote session's row needs of its facts: the row it reports, its public id,
 * whether it runs and what it is doing, and whether `owner` recorded it as parentless (so the
 * workspace its row states stands). The rest of `SessionFacts` (its seq, when `owner` stored it)
 * decides ordering and replay, never the row, so the object that hosts the session can apply
 * `owner`'s decisions to the row it just built.
 */
export type RowFacts = Pick<
  SessionFacts,
  "publicId" | "row" | "running" | "activity" | "ownWorkspace" | "review"
>;

/**
 * One remote session's list row: what its object pushed, with the fields only `owner` may decide
 * applied on top.
 *
 * `id` is the public id (the row's own is ignored: a session object cannot name itself), `running`
 * and `activity` are the facts (never this object's task graph, which sees one object only), and
 * `parentId` is the parent's sidebar row id: the value `owner` recorded in `child-parent:` resolved
 * to the id that parent is listed by, which the caller does before calling this (a raw value is
 * `addressOf`'s name for the parent, not its row id). `sidebarParentId` is scope-dependent
 * (`withWorkspaces`), so a pushed row must not decide it.
 *
 * `workspaceId` is the one scope-dependent field a push may keep, and only when `owner`'s own
 * records say the session has no parent (`ownWorkspace`): that session starts the workspace its row
 * states, and `remoteRows` makes it that workspace's root. Every other row's pushed workspace is a
 * scope's to decide, so it is dropped here as it always was.
 */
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

/**
 * The half of a remote session's sidebar row that only `owner` can decide: the parent it recorded
 * when it minted the session's home, whether that parent is the chief of staff, the workspace the
 * row joins — and, for a session it created itself with no parent, the fact that its own workspace
 * stands.
 *
 * `owner` reads it from its own storage and applies it to the facts a session object pushed
 * (`Agent.remoteSessionRow`); the object asks for the same answer once per instance and applies it
 * to the row it builds from its own conversation (`Agent.sessionRow`), so the two paths answer one
 * row instead of two descriptions of it. None of the fields is a secret, and none is a session
 * object's to record: `owner` remains the only object that knows a spawned session's parent, who the
 * chief is, and which sessions it created itself.
 */
export type RowOrigin = {
  /** The sidebar row id of the parent `owner` recorded, or absent when it recorded none. */
  parentId?: string;
  /** True when that parent is the chief of staff: a chief's delegation is not an automatic review. */
  chiefChild: boolean;
  /** The workspace a row under a parent that is not the chief joins; absent inherits `parentId`. */
  parentWorkspaceId?: string;
  /**
   * True when `owner` recorded no parent and did record that it created this session itself (its
   * `session-origin:` record): the workspace its row states is the one it starts, so the row keeps
   * that `workspaceId` and is that workspace's root. Absent for every session a parent spawned,
   * whose row joins its parent's workspace instead, and for one with neither record (a root the
   * scope places, as it places a local one).
   */
  ownWorkspace?: true;
  /**
   * True when this row's parent is a session `owner` created itself, whose own first facts push has
   * not reached `owner` yet: the workspace that parent starts is not known here, so the row answers
   * `parentId` for now, exactly as the list does until that push lands.
   *
   * It is an answer about a *pending* input, not about the row: whoever applies it must not
   * remember it (`Agent.ownRowOrigin` drops the cached answer), because the same question answers
   * the parent's workspace as soon as the push exists. Absent for every other row: a spawned worker
   * hands its child nothing to inherit (this route follows one hop only), so its row keeps answering
   * `parentId` as it always did.
   */
  pendingWorkspace?: true;
  /**
   * True when `owner`'s own record names this row's session as the chief of staff, which lives in an
   * object of its own (chief.ts): its row is the one the sidebar marks `chief` and titles by the
   * configured name, exactly as the list marks it. Answered from the same batched read as the
   * parent edge, so it costs no operation, and absent for every other row — including the existing
   * chief's, whose row `owner` builds itself.
   */
  selfChief?: true;
};

/** `owner`'s answer for a session it recorded no parent for: a root, with nothing to decide. */
export const NO_ROW_ORIGIN: RowOrigin = { chiefChild: false };

/**
 * One remote session's row with everything `owner` decides applied: exactly what
 * `GET /api/sessions/:id/row` answers for it, whether `owner` applies it to the facts the session
 * pushed or the object that hosts the session applies it to the row it just built.
 *
 * A chief delegation keeps the workspace its own row records (it starts one of its own, as a local
 * one does) and drops the automatic-review marker, which its own object cannot see the reason for;
 * any other row under a parent joins that parent's workspace; a session `owner` created itself with
 * no parent keeps the workspace its own row states; and any other row with no parent recorded is
 * left for the scope to place, exactly as a local root is.
 */
export function remoteRowAtOrigin(facts: RowFacts, origin: RowOrigin): SavedSession {
  const row = remoteRow(facts, origin.parentId);

  // A chief's delegation is not an automatic review: the marker is the one its own object sets for
  // a read-only worker, which cannot see that its parent is the chief (`chiefChildFacts` in
  // agent.ts applies this to a push before it is stored, so this is the same edit on either path).
  const { automation: _automation, ...parented } = row;
  const decided = origin.chiefChild && row.automation !== undefined ? parented : row;

  // The chief of staff itself, in an object of its own: `owner`'s record says so, and the sidebar
  // marks it and titles it by name exactly as it marks the row `owner` builds for a chief it hosts
  // itself (chief.ts). The name is not here — it is a settings read `owner` alone makes — so the
  // route that shows this row sets it, and the list replaces it (`Agent.chiefRows`).
  const marked = origin.selfChief === true ? { ...decided, chief: true } : decided;

  // No parent. A session `owner` created itself starts a workspace of its own, and its row states
  // it, so it is kept: this is the one root whose workspace is not the scope's to place. Any other
  // root has none of its own, exactly as a local one does not.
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

/** The activity line the feed publishes for a remote session: keyed by its public id. */
export function remoteActivity(facts: SessionFacts): ActivityChange {
  return {
    id: facts.publicId,
    activity: facts.running ? facts.activity : undefined,
  };
}

/**
 * A remote session's row with the pull-request half `owner` holds applied: the cached GitHub read's
 * summary merged over the ref the row already names, the `pr_ready` badge its `seenAt` allows, and
 * the instant that badge stops being trusted (`pull-summary.ts`'s `pullRow`/`rowWithPull`, the same
 * pair `buildSessionRow` uses for a session in `owner`). The reference itself never moves.
 *
 * Only a row whose facts carry `pullClaimed` reaches here: `sessionFacts` sets it when `owner`'s
 * own `pr-owner:` record names the session for that ref, and drops the ref otherwise, so `created`
 * is true — a kept ref is one the session opened. The facts' `seenAt` is what its own object had
 * seen, so a badge owner's records do not justify never shows. `secrets` masks the cached title the
 * push's row was masked with.
 */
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
        // Only a stamped row reaches here (`pullClaimed`): `owner`'s own record already claimed it.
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

/** One remote row with its pull request applied, and the expiry of its `pr_ready` badge. */
export type PulledRow = {
  row: SavedSession;
  /** `Infinity` when no fresh ready read applies: nothing to rebuild for. */
  expiresAt: number;
};

/** A list's remote rows after the pull merge, and the earliest expiry among them. */
export type PulledRows = {
  rows: SavedSession[];
  /** `Infinity` when no served remote row's badge can go stale. */
  expiresAt: number;
};

/** No remote row names a pull request: a build has no key to merge, and nothing extra to read. */
const NO_PULL_KEYS: ReadonlySet<string> = new Set();

/**
 * The `pull-summary:` keys the remote rows of a view name: the exact keys a list build has to
 * merge (`remotePullRows`), and the only read a build makes while a pull refresh is already in
 * flight (`Agent.refreshPullsFrom`). Empty while nothing is homed, so a build with no session in
 * its own object asks for no key and reads nothing extra.
 */
export function remotePullKeys(remote: RemoteSessionsView | undefined): ReadonlySet<string> {
  if (remote === undefined || remote.facts.length === 0) return NO_PULL_KEYS;

  const keys = new Set<string>();

  for (const fact of remote.facts) {
    const pull = fact.row.pullRequest;

    if (pull !== undefined) keys.add(pullSummaryKey(pull));
  }

  return keys;
}

/**
 * The remote rows a served list holds, with their pull requests' cached reads applied (and the
 * earliest badge expiry, for the list's rebuild clock).
 *
 * The caller reads the `pull-summary:` values it already reads for the refresh queue and hands
 * them here (`pull-summary.ts`), so this costs no storage operation: it is one map lookup and one
 * merge per remote row that shows a claimed pull request. Rows that are not a remote session's,
 * show no pull request, or were stored before the ownership gate existed (`pullClaimed` absent)
 * come back untouched and identical; with no cached read the row is left as it was built.
 * `secrets` masks a cached title the way the push that carried the row was masked.
 */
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

    // A pre-gate row has no stamp: it shows exactly what main showed, never a summary or badge.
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

/**
 * The row projection `owner` publishes when a session object's facts move its list row: the
 * running dot, the activity line, the pull request and the parent at once, keyed by the public id.
 *
 * `counts` is the list's own count roll-up as `owner` computes it, and it must be what the cached
 * scopes still hold: a push that moves a remote row between scopes (`archived`, a review's pin)
 * changes a badge too, and `owner` publishes that one as a membership change instead of a row
 * delta rather than patch rows under a stale count (`Agent.sessionFacts`).
 *
 * `pull` is the cached read `owner`'s push intake already read for the row's pull request (one
 * more key in the same batched get, never another storage operation), the clock the push was
 * stored at and the secrets its row was masked with: the projection carries the merged pull
 * request the list serves and the expiry of its badge, so a warm sidebar applies the same row a
 * rebuild would. Absent for a row with no pull request — and for a pre-gate row, which keeps the
 * reference main showed — and then the projection expires nothing (`Infinity`).
 */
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

/**
 * Everything the list and the feed need from `owner`'s stored remote facts. Read-only.
 *
 * `parents` is keyed by the remote session's public id and valued by the parent's SIDEBAR ROW ID:
 * what `owner` stores in `child-parent:` is how `addressOf` names the parent (in `owner`, its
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

/**
 * The scope predicates `session-list.ts` and the stored table apply, for a remote row.
 *
 * A remote session is never an automatic pull request review: a review is a GitHub thread `owner`
 * holds, and a remote id never has one. That was true when every remote session was a spawned worker
 * (`spawn_task` was the only thing that recorded a home) and it stays true now that `owner` can also
 * start a web session in an object of its own (agent.ts's `createWebSession`): neither kind can be a
 * review. Its row can carry `automation: "review"` all the same — that marker is what its own object
 * puts on any read-only workspace (`buildSessionRow`), and the web reads it to decide what is
 * automated — so classification must not take it as provenance, or such a session would be listed and
 * counted under Reviews.
 */
function inScope(facts: RowFacts, scope: SessionScope | undefined) {
  if (scope === undefined || scope === "all") return true;

  const archived = facts.row.archived === true;
  const review = facts.review === true;

  switch (scope) {
    case "active":
      return !archived && !review;
    case "archived":
      return archived && !review;
    case "reviews":
      return review;
    case "pinned":
      return review && !archived && facts.row.pinnedAt !== undefined;
  }
}

/**
 * One row's contribution to the five counts, by the same scope predicates the list applies, so a
 * remote row is counted exactly as a stored row with the same fields would be — a review in an
 * object under Reviews and not under Active, like the same review `owner` hosts. The tally stays on
 * `inScope` so it and the list can never disagree.
 */
function countInto(counts: SessionListCounts, facts: RowFacts, sign: 1 | -1) {
  counts.all += sign;

  for (const scope of ["active", "archived", "reviews", "pinned"] as const)
    if (inScope(facts, scope)) counts[scope] += sign;
}

export type RemoteRowOptions = {
  /** The scope being served: a remote row is filtered by the same rules as a local one. */
  scope?: SessionScope | undefined;
  /** The one row a deep link asked for; every other remote row is left out. */
  only?: string | undefined;
  /** Public ids the caller already holds a row for: a remote row for one of them is left out. */
  exclude?: ReadonlySet<string> | undefined;
  /**
   * Ids a served local row's chain needs an edge for even though no remote row is shown for them:
   * a stored row's parent that is not a stored row itself, so it may be a session object's. The
   * caller takes them from its own lineage (session-list-store `serve`, session-list `listSessions`).
   */
  ancestors?: Iterable<string> | undefined;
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

/** A remote session's order: its row's `updatedAt`, then its public id (as `byUpdatedAt` sorts). */
const byRemoteOrder = (a: SessionFacts, b: SessionFacts) =>
  b.row.updatedAt - a.row.updatedAt || a.publicId.localeCompare(b.publicId);

/** The first index in `rows` whose fact does not order before `fact` (a lower bound). */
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

/** Put `fact` where the sidebar order holds, keeping the list sorted without a full sort. */
function insertRow(rows: SessionFacts[], fact: SessionFacts) {
  rows.splice(lowerBound(rows, fact), 0, fact);
}

/** Drop the exact fact `rows` holds for `fact.publicId` (a no-op when it is not there). */
function removeRow(rows: SessionFacts[], fact: SessionFacts) {
  const index = lowerBound(rows, fact);

  if (rows[index]?.publicId === fact.publicId) rows.splice(index, 1);
}

/** What one generation answers about itself: its ordered rows per scope, and its members. */
type ScopeAnswer = {
  /** The rows the scope shows and the one row a deep link asked for. */
  rows: (scope: SessionScope | undefined, only: string | undefined) => readonly SessionFacts[];
  /** Whether this generation holds the session, shown or not. */
  has: (publicId: string) => boolean;
  /**
   * The workspace the session starts, when `owner` recorded it as parentless
   * (`SessionFacts.ownWorkspace`), and undefined for every other session. One lookup by id, so a
   * build never walks the generation to find it.
   */
  ownWorkspace: (publicId: string) => string | undefined;
};

/**
 * The per-scope rows a `RemoteFacts` view answers, keyed by the facts array `view()` handed out.
 *
 * The Agent builds `{ facts: view.facts, parents }` per list build, so that array is the one object
 * a build keeps by reference. Carrying the selector here lets `serve`/`listSessions` ask for their
 * own scope's ordered rows instead of walking every remote session the factory has ever created,
 * ask whether an ancestor is one of the generation's sessions at all, and ask which workspace a
 * parentless one starts without a scan.
 * A plain array (a test's view, a caller with its own facts) has no entry and is filtered the
 * direct way.
 */
const scopeRows = new WeakMap<readonly SessionFacts[], ScopeAnswer>();

/** The facts a build must look at: a `RemoteFacts` view's rows for the scope, or all of a plain list. */
function factsFor(
  facts: readonly SessionFacts[],
  scope: SessionScope | undefined,
  only: string | undefined,
): readonly SessionFacts[] {
  return scopeRows.get(facts)?.rows(scope, only) ?? facts;
}

/** Whether a session belongs to the generation a build is reading, shown in its scope or not. */
function isRemoteFact(facts: readonly SessionFacts[], publicId: string): boolean {
  const answer = scopeRows.get(facts);

  return answer === undefined
    ? facts.some((fact) => fact.publicId === publicId)
    : answer.has(publicId);
}

/**
 * The workspace a parentless session starts (`SessionFacts.ownWorkspace`), or undefined for a
 * session `owner` did not record as one: a `RemoteFacts` view answers by slot, and a plain facts
 * array (a test's view) is looked up directly. Never a storage read, and never a walk of a
 * generation for the list's own build.
 */
function ownWorkspaceOf(facts: readonly SessionFacts[], publicId: string): string | undefined {
  const answer = scopeRows.get(facts);

  if (answer !== undefined) return answer.ownWorkspace(publicId);

  const fact = facts.find((held) => held.publicId === publicId);

  return fact?.ownWorkspace === true ? fact.row.workspaceId : undefined;
}

/** One scope's rows of a generation, ordered as the sidebar shows them. */
function orderScope(all: readonly SessionFacts[], scope: SessionScope) {
  return all.filter((facts) => inScope(facts, scope)).sort(byRemoteOrder);
}

/**
 * One generation's rows for a scope: built on first use and kept current in place by pushes, so
 * the arrays a build already holds never change under it through another generation's install.
 */
function selectScope(
  all: readonly SessionFacts[],
  scopes: Map<SessionScope, SessionFacts[]>,
  scope: SessionScope | undefined,
  only: string | undefined,
): readonly SessionFacts[] {
  // A deep link asks for one row of this generation, never one a later push added.
  if (only !== undefined) {
    const facts = all.find((held) => held.publicId === only);

    return facts !== undefined && inScope(facts, scope) ? [facts] : NO_FACTS;
  }

  const key = scope ?? "all";
  let rows = scopes.get(key);

  if (rows === undefined) {
    rows = orderScope(all, key);
    scopes.set(key, rows);
  }

  return rows;
}

/**
 * The remote rows one scope serves, and their parent edges: the stored path's half of the list,
 * where the local rows are the table's own entries rather than `SavedSession` objects.
 *
 * Only the rows the scope shows are built and sorted (`RemoteFacts` keeps them pre-ordered per
 * scope); a plain facts array is filtered here. The lineage holds the edges of those rows and of
 * their remote ancestors, which is every edge a page needs to nest them: a remote session the
 * scope leaves out contributes nothing unless a shown row hangs below it.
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

  const facts = factsFor(remote.facts, options.scope, options.only);
  const anchors = [...(options.ancestors ?? [])];

  // No shown row and no anchor means nothing to resolve; an anchor alone still needs its edges,
  // because a stored row in this scope hangs below a session object the scope leaves out.
  if (facts.length === 0 && anchors.length === 0)
    return { rows: NO_ROWS, lineage: NO_REMOTE_LINEAGE };

  const added: SavedSession[] = [];

  for (const fact of facts) {
    // The local side of a deep link is already filtered by the caller (`listSessions` builds the
    // one row it was asked for), so `only` here only narrows the remote rows.
    if (options.only !== undefined && fact.publicId !== options.only) continue;

    if (options.exclude?.has(fact.publicId)) continue;

    const row = remoteRow(fact, remote.parents.get(fact.publicId));

    if (!inScope(fact, options.scope)) continue;
    added.push(row);
  }

  // A `RemoteFacts` view hands out its scope's rows already ordered; a plain array is ordered here.
  if (facts === remote.facts) added.sort(byUpdatedAt);

  const lineage = new Map<string, { parentId?: string; workspaceId?: string }>();

  /**
   * One row's edge and every remote ancestor above it, so `withWorkspaces` climbs to the workspace
   * and the nearest served parent without every other remote session in the map. A remote session
   * with no recorded parent is a root: it gets an empty edge, exactly as the full lineage showed it
   * before this narrowed one — unless `owner` recorded that it created the session itself, and then
   * the edge names the workspace it starts, which is what makes it that workspace's root and keeps
   * its spawned workers in it.
   */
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

      // A recorded parent names the next remote session up; an id that is not one of this
      // generation's sessions is a stored row (its edge is in the served lineage) or unknown,
      // and the walk stops there.
      id = parentId !== undefined && isRemoteFact(remote.facts, parentId) ? parentId : undefined;
    }
  };

  for (const row of added) walk(row.id);

  // A stored row whose parent is not a stored row may hang under a session object the scope does
  // not show: its edge is what keeps that row in its real workspace and under its real parent.
  for (const id of anchors) if (isRemoteFact(remote.facts, id)) walk(id);

  return { rows: added.length === 0 ? NO_ROWS : added, lineage };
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

  // Even with no shown row the lineage can hold an anchor's edge, which the caller's walk needs.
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
 * REMOTE_FACTS_PAGE, every page, so no session is left out) and fills in the parents it does not
 * have yet in batched gets. That cold read is the only read proportional to how many remote
 * sessions have ever been created: the keys carry no age or order, and the `all`/`archived` scopes
 * show every one of them, so a smaller read would have to leave sessions out of a scope that lists
 * them. Nothing is bounded away and nothing is deleted.
 *
 * After it, every list build is in memory and proportional to the rows its scope shows: each scope
 * has one list, built on its first request and kept ordered in place by every push that updates a
 * session it already holds (an activity-only push replaces its slot; a moved row is removed and
 * re-inserted by binary search). A session's first push starts a new generation at the next `view`,
 * because a build already in flight copied the parents it resolves and must not list that row
 * without its edge: the generation rebuild is once per new session, not once per push or build.
 *
 * While nothing is homed every caller passes `homes: false` and this class reads nothing at all.
 *
 * The pushed rows are also counted: `counts` is the roll-up of the scopes they fall in, moved by
 * each push and read in memory by the list path, so the sidebar's badges count what it shows
 * without aggregating the stored table or walking the facts.
 *
 * The parents it hands back are RAW `child-parent:` values, exactly as `owner` recorded them when it
 * minted a home: `addressOf`'s name for the parent (in `owner`, its conversation id), which is not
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
  /** Every fact, in the order first seen: the array `view()` hands out (not the list's order). */
  private all: SessionFacts[] | undefined;
  /** Public id → its slot in `all`, so a push replaces one fact instead of rebuilding the array. */
  private slots = new Map<string, number>();
  /** One ordered list per scope, built on its first build and updated in place by every push. */
  private scopes = new Map<SessionScope, SessionFacts[]>();
  /**
   * Sessions the current generation does not hold yet: a first push, folded in by the next
   * `view` (see `remember`). Their parent edges are not in a build's copied map, so a build that
   * already took its view must keep not seeing them.
   */
  private readonly pending = new Set<string>();
  /**
   * What the held facts add to each scope's count, folded in as they are remembered: moved before
   * a push's list insertion, so a first push's badge is already what the next rebuild counts. A
   * push costs five additions, never a walk of the facts or a read of the table.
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

    // A first push can land while the parent gets are in flight above. Keep loading until every
    // fact this view will hand out has an answer (the loop exits with no await before the rebuild,
    // so nothing can slip in between).
    while (this.parentsPending) await this.loadParents();

    if (this.pending.size > 0 && this.all !== undefined) this.rebuild();

    // `rows()` installs the first generation, and with it the counts of the rows it holds.
    const facts = this.rows();

    return { facts, parents: this.parents, counts: { ...this.counted } };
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
   *
   * `first` is the session's directory record, written in the same put and only when this is the
   * first push `owner` stores for the session: the record exists once the object has reported, never
   * before (session-directory.ts). A later push, a resend of the first one and a push the home guard
   * refused write nothing for it, and a first push whose put failed leaves neither the facts nor the
   * record, so the resend writes both together.
   */
  async save(
    facts: SessionFacts,
    first?: { publicId: PublicSessionId; record: SessionDirRecord },
  ): Promise<{ stored: boolean; counted: boolean }> {
    const stored =
      this.facts.get(facts.publicId) ??
      (await this.storage.get<SessionFacts>(remoteFactsKey(facts.publicId)));

    if (!newer(facts, stored)) return { stored: false, counted: false };

    // Never replace a recorded outcome, including on a push from an older object without it.
    if (facts.review === true && stored?.reviewOutcome !== undefined)
      facts = { ...facts, reviewOutcome: stored.reviewOutcome };

    // One put: the facts, and beside them the session's directory record when this is its first.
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

  /**
   * Fold a push into the cache. False for a stale or duplicate seq, so the caller publishes
   * nothing: a repeated push must not move a sidebar row backwards.
   *
   * A push for a session the current generation already holds is replaced in place: its slot in
   * the fact array, and its slot in every scope list built so far (an activity-only push keeps its
   * slot; a moved row is removed and re-inserted by binary search). No list is thrown away for the
   * next build to rebuild.
   *
   * A session's **first** push waits for the next `view`: a build that already took its view has
   * already copied the parents it resolves, and it must not list a new row whose parent edge that
   * copy cannot hold (`remoteRow` would show the child as a root). The next `view` folds it in by
   * rebuilding the generation once, with its parent loaded, and every build after it sees the row.
   */
  remember(facts: SessionFacts) {
    const stored = this.facts.get(facts.publicId);

    if (!newer(facts, stored)) return false;

    this.facts.set(facts.publicId, facts);

    // The badges move with the push, before its list insertion: a first push lands in the next
    // generation, but the row is already what a rebuild would count, and a push that is `pending`
    // moves the counts the same way, so `view()`'s counts and its rows never disagree.
    this.recount(stored, facts);

    if (stored === undefined || this.pending.has(facts.publicId)) this.pending.add(facts.publicId);
    else this.replace(stored, facts);

    if (!this.checked.has(facts.publicId)) this.parentsPending = true;

    return true;
  }

  /**
   * Move one kept push's counts: the fact it replaces leaves its scopes and the new row joins its
   * own, by the same predicates the list filters with (`inScope`). Constant work per push: the
   * badges are current from the pushes themselves, never from a scan of the facts or the table.
   */
  private recount(stored: SessionFacts | undefined, facts: SessionFacts) {
    if (stored !== undefined) countInto(this.counted, stored, -1);

    countInto(this.counted, facts, 1);
  }

  /** Tests only: start from a cold cache, as a fresh isolate does. */
  resetForTests() {
    // Invalidate the generation a held view still points at: after a reset it must answer nothing,
    // not serve the rows this instance held before.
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

  /** Put one kept push for a held session where it now belongs, without rebuilding a list. */
  private replace(stored: SessionFacts, facts: SessionFacts) {
    if (this.all !== undefined) {
      const slot = this.slots.get(facts.publicId);

      if (slot !== undefined) this.all[slot] = facts;
    }

    for (const [scope, rows] of this.scopes) {
      const was = inScope(stored, scope);
      const is = inScope(facts, scope);

      // An activity-only push keeps the row's sort key and its scope: replace its slot in place
      // instead of shifting the rest of the list out and back in.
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

  /**
   * The first generation of facts, in the order first seen, plus the per-scope selector for the
   * list to ask its own scope's ordered rows.
   */
  private rows(): readonly SessionFacts[] {
    if (this.all === undefined) this.install([...this.facts.values()]);

    return this.all ?? NO_FACTS;
  }

  /** Fold the first pushes held since the last generation into a new one, once. */
  private rebuild() {
    const added: SessionFacts[] = [];

    for (const id of this.pending) {
      const facts = this.facts.get(id);

      if (facts !== undefined) added.push(facts);
    }

    this.install([...this.facts.values()], added);
  }

  /**
   * One generation: the facts array a view hands out and the ordered rows of every scope already
   * served. A generation is replaced, never mutated, when a first push joins; the arrays an older
   * in-flight build holds keep their own rows (and its copied parents still match them).
   *
   * `added` is the first pushes that pulled the new generation in. A scope one of them belongs to
   * gets a copy of its ordered array with the new rows inserted by binary search; every other warm
   * scope keeps its array, because nothing in it changed: a spawn never re-filters or re-sorts the
   * history of a scope it is not even in.
   */
  private install(all: SessionFacts[], added: readonly SessionFacts[] = []) {
    const scopes = new Map<SessionScope, SessionFacts[]>();

    for (const [scope, rows] of this.scopes) {
      const touched = added.filter((facts) => inScope(facts, scope));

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

    // A first push that landed during a get added a fact nobody has fetched a parent for: leave
    // the flag set (checked is a subset of facts, so the sizes compare cheaply) and let the
    // caller's loop fetch it rather than clearing it without its edge.
    this.parentsPending = this.facts.size > this.checked.size;
  }
}

const NO_FACTS: readonly SessionFacts[] = [];

/**
 * The facts a stored key holds, named by the key: the key is what `owner` wrote, so a value that
 * disagrees with it (only a corrupt write could) is corrected rather than trusted.
 */
function storedFacts(key: string, value: SessionFacts): SessionFacts {
  const publicId = key.slice(REMOTE_FACTS_PREFIX.length);

  return value.publicId === publicId ? value : { ...value, publicId };
}
