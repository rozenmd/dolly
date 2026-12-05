import { ownerPromptAt, SECTION_ORDER } from "./sidebar-order";

/**
 * Workspaces group the sessions about one piece of work. Each one is a sidebar row, its
 * sessions are tabs in it, and a session's URL is `/workspace/<workspaceId>/session/<id>`.
 */

type Member = {
  id: string;
  parentId?: string;
  /** The nearest ancestor in this list, when a scoped list omitted an actual parent. */
  sidebarParentId?: string;
  workspaceId?: string;
  kept?: boolean;
  /** The chief of staff: the sessions it spawns start workspaces of their own. */
  chief?: boolean;
  /** Set for automatic reviews (lib/session-threads); they never represent a workspace with work in it. */
  automation?: "review";
  createdAt?: number;
  updatedAt: number;
  /** When the owner last prompted it (SavedSession.promptedAt). */
  promptedAt?: number;
};

/**
 * The workspace a session belongs to. Spawned sessions belong to their root's; a session
 * the server has not described yet (just created) is its own until it is. The chief of staff
 * has no repository to work in, so a session it spawns is a root of its own workspace, in the
 * sidebar like any other, and only its breadcrumb leads back to the chief.
 */
export function workspaceOf(sessions: readonly Member[], id: string) {
  return workspaceIndex(sessions).get(id) ?? id;
}

/** Whether `session` was spawned by the chief of staff, and so starts its own workspace. */
export function spawnedByChief(sessions: readonly Member[], session: Member) {
  return Boolean(session.parentId && chiefIds(sessions).has(session.parentId));
}

// Each list is indexed once, so grouping a long session list stays linear.
const indexes = new WeakMap<readonly Member[], Map<string, string>>();
const chiefs = new WeakMap<readonly Member[], Set<string>>();

function chiefIds(sessions: readonly Member[]) {
  let ids = chiefs.get(sessions);

  if (!ids) {
    ids = new Set(sessions.flatMap((session) => (session.chief ? [session.id] : [])));
    chiefs.set(sessions, ids);
  }

  return ids;
}

function workspaceIndex(sessions: readonly Member[]) {
  let index = indexes.get(sessions);

  if (index) return index;
  const byId = new Map(sessions.map((session) => [session.id, session]));
  const chief = chiefIds(sessions);
  index = new Map();

  for (const session of sessions) {
    let root = session;
    let parentId = session.sidebarParentId ?? session.parentId;
    const seen = new Set([session.id]);

    while (parentId && !chief.has(parentId) && !seen.has(parentId)) {
      const parent = byId.get(parentId);

      if (!parent) break;
      seen.add(parent.id);
      root = parent;
      parentId = parent.sidebarParentId ?? parent.parentId;
    }

    // A chief-spawned root keys its own workspace, even from a server that put it in the chief's.
    const chiefWorkspace =
      root.parentId && chief.has(root.parentId)
        ? (byId.get(root.parentId)?.workspaceId ?? root.parentId)
        : undefined;

    index.set(
      session.id,
      root.workspaceId && root.workspaceId !== chiefWorkspace ? root.workspaceId : root.id,
    );
  }

  indexes.set(sessions, index);

  return index;
}

/**
 * Spawned sessions stay with their parent unless the owner kept one as a tab, or the chief of
 * staff spawned it: that one starts its own workspace.
 */
const tabbed = (sessions: readonly Member[], session: Member) =>
  !session.parentId || Boolean(session.kept) || spawnedByChief(sessions, session);

/**
 * The sessions a workspace shows as tabs: the one the chief of staff spawned, if it started the
 * workspace, then its own oldest first, then the spawned ones kept, and automatic reviews last, so work started in a review's workspace names and opens its row.
 */
const tabOrder = (sessions: readonly Member[], a: Member, b: Member) => {
  const age = (session: Member) => session.createdAt ?? session.updatedAt;

  return (
    Number(Boolean(a.automation)) - Number(Boolean(b.automation)) ||
    // The session the chief spawned started the workspace, however recently it was prompted.
    Number(!spawnedByChief(sessions, a)) - Number(!spawnedByChief(sessions, b)) ||
    Number(Boolean(a.parentId) && !spawnedByChief(sessions, a)) -
      Number(Boolean(b.parentId) && !spawnedByChief(sessions, b)) ||
    age(a) - age(b) ||
    a.id.localeCompare(b.id)
  );
};

export function workspaceTabs<T extends Member>(sessions: readonly T[], workspaceId: string) {
  return sessions
    .filter(
      (session) => tabbed(sessions, session) && workspaceOf(sessions, session.id) === workspaceId,
    )
    .sort((a, b) => tabOrder(sessions, a, b));
}

/** The session a workspace opens on: the one that started it. */
export function workspaceMain<T extends Member>(sessions: readonly T[], workspaceId: string) {
  return workspaceTabs(sessions, workspaceId)[0];
}

/** Why the owner must act on a session (the server's attention.ts). */
export type RowAttention = {
  reason: "question" | "pr_ready" | "failed";
  at: number;
  detail?: string | undefined;
};

type Row = Member & {
  title: string;
  repository: string;
  archived?: boolean;
  pinnedAt?: number;
  running?: boolean;
  pullRequest?: unknown;
  attention?: RowAttention | undefined;
};

/**
 * What needs the owner across `sessions`: the newest attention of one that isn't running or
 * archived. A running session's own attention never shows (its run may settle it), but a row
 * that rolls up several shows a worker's even while another member works.
 */
export function attentionOf(sessions: readonly Row[]): RowAttention | undefined {
  return sessions
    .flatMap((session) =>
      !session.running && !session.archived && session.attention ? [session.attention] : [],
    )
    .sort((a, b) => b.at - a.at)[0];
}

/** A spawned session listed under its workspace's row, `depth` spawns below the nearest tab. */
export type WorkspaceChild<P = unknown> = {
  id: string;
  title: string;
  running: boolean;
  depth: number;
  updatedAt: number;
  /** When the owner last prompted it, or else when it was spawned (lib/sidebar-order). */
  promptedAt: number;
  pullRequest?: P;
  /** Why the owner must act on it, while it isn't running (attentionOf). */
  attention?: RowAttention;
  /** The tab it was spawned under, when that isn't the workspace's main one. */
  tab?: { id: string; title: string };
};

/**
 * The spawned sessions a workspace keeps out of its tabs, each after its parent, so an
 * orchestrator's workers show under it. Siblings come the owner's latest prompt first, else the
 * newest spawned: parents message their workers far more than the owner does, and those messages
 * must not reorder them. Archived ones are left out, but not their live descendants, which take
 * their place. Workers of a tab other than the first name it in `tab`.
 */
function workspaceChildren<T extends Row>(members: readonly T[], tabs: readonly T[]) {
  const tabIds = new Set(tabs.map((tab) => tab.id));
  const kids = new Map<string, T[]>();

  for (const session of members) {
    const parentId = session.sidebarParentId ?? session.parentId;

    if (tabIds.has(session.id) || !parentId) continue;
    kids.set(parentId, [...(kids.get(parentId) ?? []), session]);
  }

  const out: WorkspaceChild<T["pullRequest"]>[] = [];
  const seen = new Set<string>();

  const walk = (id: string, depth: number, tab?: WorkspaceChild["tab"]) => {
    const list = [...(kids.get(id) ?? [])].sort(SECTION_ORDER.workers);

    for (const child of list) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);

      // An archived worker is skipped, but the walk goes on to its children at its depth.
      if (child.archived) {
        walk(child.id, depth, tab);

        continue;
      }

      out.push({
        id: child.id,
        title: child.title,
        running: Boolean(child.running),
        depth,
        updatedAt: child.updatedAt,
        promptedAt: ownerPromptAt(child),
        ...(child.pullRequest !== undefined && { pullRequest: child.pullRequest }),
        ...(!child.running && child.attention && { attention: child.attention }),
        ...(tab && { tab }),
      });
      walk(child.id, depth + 1, tab);
    }
  };

  for (const [index, tab] of tabs.entries())
    walk(tab.id, 0, index === 0 ? undefined : { id: tab.id, title: tab.title });

  return out;
}

/**
 * The spawned sessions a workspace keeps out of its tabs that were archived one by one, newest
 * first: the sidebar lists them among archived workspaces, since their row no longer shows them.
 */
function archivedChildren<T extends Row>(members: readonly T[], tabs: readonly T[]) {
  const tabIds = new Set(tabs.map((tab) => tab.id));

  return members
    .filter((session) => session.parentId && session.archived && !tabIds.has(session.id))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((session): WorkspaceChild<T["pullRequest"]> & { repository: string } => ({
      id: session.id,
      title: session.title,
      // A worker can work in another repository than its workspace's.
      repository: session.repository,
      running: Boolean(session.running),
      depth: 0,
      updatedAt: session.updatedAt,
      promptedAt: ownerPromptAt(session),
      ...(session.pullRequest !== undefined && { pullRequest: session.pullRequest }),
    }));
}

/** The chief of staff that spawned a workspace's first session, for the row's marker. */
function chiefOf<T extends Row>(sessions: readonly T[], main: T) {
  return spawnedByChief(sessions, main)
    ? sessions.find((session) => session.id === main.parentId)
    : undefined;
}

/**
 * One sidebar row per workspace, named after the session that started it. It is as recent as
 * its latest tab, and was prompted when the owner last prompted one of its tabs (not its
 * workers, and not an automatic review's), busy while any of its sessions is, and archived only when all its tabs are
 * (automatic reviews aside, once other work was started in the workspace). It is pinned while
 * any of its tabs is, from the earliest pin. A workspace the chief of staff started says so in
 * `from`, its name. Its spawned sessions that aren't tabs are listed in `children`, and those
 * archived on their own in `archivedChildren`.
 */
export function workspaceRows<T extends Row>(sessions: readonly T[]) {
  // One pass groups every member by workspace; each row then works on its own members instead of
  // filtering the whole list again (the old shape was quadratic on a long archived list).
  const membersByWorkspace = new Map<string, T[]>();

  for (const session of sessions) {
    const id = workspaceOf(sessions, session.id);

    if (!tabbed(sessions, session)) continue;
    const members = membersByWorkspace.get(id);

    if (members) members.push(session);
    else membersByWorkspace.set(id, [session]);
  }

  // A workspace also includes its non-tab workers, which are needed for running, attention and
  // children even though they are not rows of their own.
  const allByWorkspace = new Map<string, T[]>();

  for (const session of sessions) {
    const id = workspaceOf(sessions, session.id);
    const members = allByWorkspace.get(id);

    if (members) members.push(session);
    else allByWorkspace.set(id, [session]);
  }

  return [...membersByWorkspace].flatMap(([id, tabMembers]) => {
    const members = allByWorkspace.get(id) ?? tabMembers;
    const tabs = tabMembers.sort((a, b) => tabOrder(sessions, a, b));
    const main = tabs[0];

    if (!main) return [];

    // Work started in a review's workspace decides whether it is archived; the review can't.
    const work = tabs.some((session) => !session.automation)
      ? tabs.filter((session) => !session.automation)
      : tabs;

    const live = work.filter((session) => !session.archived);
    const newest = [...members].sort((a, b) => b.updatedAt - a.updatedAt);
    // Like the session list, only prompts to its own sessions move a workspace up.
    const updatedAt = Math.max(...tabs.map((session) => session.updatedAt));
    // Tabs are the owner's own sessions in the workspace; workers are prompted by their parents.
    const promptedAt = Math.max(...work.map(ownerPromptAt));
    const pins = tabs.flatMap((session) => (session.pinnedAt ? [session.pinnedAt] : []));
    const chief = chiefOf(sessions, main);

    return [
      {
        ...main,
        id,
        main: main.id,
        sessions: tabs,
        updatedAt,
        promptedAt,
        archived: live.length === 0,
        ...(pins.length > 0 && { pinnedAt: Math.min(...pins) }),
        running: members.some((session) => session.running),
        // Rolled up like running, but it wins over working on the row (sidebar RowStatus).
        attention: attentionOf(members),
        pullRequest: newest.find((session) => session.pullRequest)?.pullRequest,
        children: workspaceChildren(members, tabs),
        archivedChildren: archivedChildren(members, tabs),
        ...(chief && { from: chief.title }),
      },
    ];
  });
}
