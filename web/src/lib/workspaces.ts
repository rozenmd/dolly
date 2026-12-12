import { ownerPromptAt, SECTION_ORDER } from "./sidebar-order";

type Member = {
  id: string;
  parentId?: string;
                                                                                        
  sidebarParentId?: string;
  workspaceId?: string;
  kept?: boolean;
                                                                                  
  chief?: boolean;
                                                                                                           
  automation?: "review";
  createdAt?: number;
  updatedAt: number;
                                                                   
  promptedAt?: number;
};

export function workspaceOf(sessions: readonly Member[], id: string) {
  return workspaceIndex(sessions).get(id) ?? id;
}

export function spawnedByChief(sessions: readonly Member[], session: Member) {
  return Boolean(session.parentId && chiefIds(sessions).has(session.parentId));
}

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

const tabbed = (sessions: readonly Member[], session: Member) =>
  !session.parentId || Boolean(session.kept) || spawnedByChief(sessions, session);

const tabOrder = (sessions: readonly Member[], a: Member, b: Member) => {
  const age = (session: Member) => session.createdAt ?? session.updatedAt;

  return (
    Number(Boolean(a.automation)) - Number(Boolean(b.automation)) ||
                                                                                             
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

export function workspaceMain<T extends Member>(sessions: readonly T[], workspaceId: string) {
  return workspaceTabs(sessions, workspaceId)[0];
}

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

export function attentionOf(sessions: readonly Row[]): RowAttention | undefined {
  return sessions
    .flatMap((session) =>
      !session.running && !session.archived && session.attention ? [session.attention] : [],
    )
    .sort((a, b) => b.at - a.at)[0];
}

export type WorkspaceChild<P = unknown> = {
  id: string;
  title: string;
  running: boolean;
  depth: number;
  updatedAt: number;
                                                                                          
  promptedAt: number;
  pullRequest?: P;
                                                                            
  attention?: RowAttention;
                                                                                
  tab?: { id: string; title: string };
};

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

function archivedChildren<T extends Row>(members: readonly T[], tabs: readonly T[]) {
  const tabIds = new Set(tabs.map((tab) => tab.id));

  return members
    .filter((session) => session.parentId && session.archived && !tabIds.has(session.id))
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map((session): WorkspaceChild<T["pullRequest"]> & { repository: string } => ({
      id: session.id,
      title: session.title,
                                                                      
      repository: session.repository,
      running: Boolean(session.running),
      depth: 0,
      updatedAt: session.updatedAt,
      promptedAt: ownerPromptAt(session),
      ...(session.pullRequest !== undefined && { pullRequest: session.pullRequest }),
    }));
}

function chiefOf<T extends Row>(sessions: readonly T[], main: T) {
  return spawnedByChief(sessions, main)
    ? sessions.find((session) => session.id === main.parentId)
    : undefined;
}

export function workspaceRows<T extends Row>(sessions: readonly T[]) {

  const membersByWorkspace = new Map<string, T[]>();

  for (const session of sessions) {
    const id = workspaceOf(sessions, session.id);

    if (!tabbed(sessions, session)) continue;
    const members = membersByWorkspace.get(id);

    if (members) members.push(session);
    else membersByWorkspace.set(id, [session]);
  }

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

    const work = tabs.some((session) => !session.automation)
      ? tabs.filter((session) => !session.automation)
      : tabs;

    const live = work.filter((session) => !session.archived);
    const newest = [...members].sort((a, b) => b.updatedAt - a.updatedAt);
                                                                                   
    const updatedAt = Math.max(...tabs.map((session) => session.updatedAt));
                                                                                                 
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
                                                                                           
        attention: attentionOf(members),
        pullRequest: newest.find((session) => session.pullRequest)?.pullRequest,
        children: workspaceChildren(members, tabs),
        archivedChildren: archivedChildren(members, tabs),
        ...(chief && { from: chief.title }),
      },
    ];
  });
}
