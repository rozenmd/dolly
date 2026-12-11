import { useRef, useState, type SVGProps } from "react";
import { Link } from "@tanstack/react-router";
import { ChevronDownIcon, ChevronRightIcon, XMarkIcon } from "@heroicons/react/16/solid";
import {
  ArchiveBoxIcon,
  BoltIcon,
  CodeBracketIcon,
  ListBulletIcon,
  MagnifyingGlassIcon,
  PencilSquareIcon,
  SparklesIcon,
  PlusIcon,
  SignalIcon,
} from "@heroicons/react/24/outline";
import { ago } from "../lib/time";
import { sessionList } from "../lib/session-list";
import { ownerPromptAt, SECTION_ORDER } from "../lib/sidebar-order";
import { useChiefSectionOpen } from "../lib/chief-section";
import {
  readExpandedOrchestrators,
  toggleExpandedOrchestrator,
  visibleWorkers,
  workersExpanded,
  workersListId,
} from "../lib/orchestrator-workers";
import { IconButton, Input, RepoBadge } from "./ui";
import { TitleEditor, useTitleEdit } from "./title-editor";
import type { SavedSession } from "../lib/api";
import type { RowAttention, WorkspaceChild } from "../lib/workspaces";

export type WorkspaceRow = {
  id: string;
  title: string;
  repository: string;
  updatedAt: number;
  /** When the owner last prompted one of its tabs: Workspaces are ordered by it. */
  promptedAt?: number;
  running: boolean;
  archived?: boolean;
  /** When the workspace was pinned to the top of the sidebar; absent if it isn't. */
  pinnedAt?: number;
  pullRequest?: SavedSession["pullRequest"];
  /** Why the owner must act on a session in it, rolled up (lib/workspaces attentionOf). */
  attention?: RowAttention | undefined;
  /** The automation whose run started this workspace. */
  automationRun?: string;
  /** The name of the chief of staff, when it spawned the session that started this workspace. */
  from?: string;
  /** The chief of staff: listed first on its own, and never archived or pinned. */
  chief?: boolean;
  /** Started as an orchestrator: listed in the Orchestrators section while not archived. */
  orchestrator?: boolean;
  createdAt?: number;
  /** Spawned sessions that aren't tabs, listed under the row (lib/workspaces). */
  children?: readonly WorkspaceChild<SavedSession["pullRequest"]>[];
  /** Those archived on their own, listed among archived workspaces instead. */
  archivedChildren?: readonly (WorkspaceChild<SavedSession["pullRequest"]> & {
    repository: string;
  })[];
  /** An archived spawned session listed in Archived: it opens on its own, not as a workspace. */
  worker?: boolean;
};

const PULL_LABELS = {
  open: "Pull request open",
  draft: "Draft pull request",
  merged: "Pull request merged",
  closed: "Pull request closed",
} as const;

const ATTENTION_LABELS = {
  question: "Needs you: question",
  pr_ready: "Needs you: pull request ready to merge",
  failed: "Needs you: run failed",
} as const;

/** The needs-attention dot: what the owner must act on, with the question or error as its tooltip. */
function AttentionDot({ attention }: { attention: RowAttention }) {
  const label = ATTENTION_LABELS[attention.reason];

  return (
    <span
      className="status-dot attention"
      data-reason={attention.reason}
      role="img"
      aria-label={label}
      title={attention.detail ? `${label}. ${attention.detail}` : label}
    />
  );
}

/**
 * One status glyph per row: needing the owner wins, then activity, then pull request state, then
 * plain branch. Attention is rolled up from the row's sessions that aren't running, so a worker's
 * ready pull request shows on its workspace or orchestrator even while another session works. An
 * orchestrator is only working or idle: the pull requests it handles (its workers', or ones it
 * read or linked) show on its workers' rows, not its own. Like any workspace row, it is working
 * while any session in it is, so an orchestrator waiting on a running worker reads as working.
 */
function RowStatus({ row }: { row: WorkspaceRow }) {
  if (row.attention) return <AttentionDot attention={row.attention} />;

  if (row.running) return <span className="status-dot working pulse" aria-label="Agent working" />;

  if (row.orchestrator) return <span className="status-dot" aria-label="Idle" />;

  const pull = row.pullRequest;

  if (pull) {
    const state = pull.state ?? "open";

    return (
      <PullRequestIcon
        className={`workspace-icon pr-${state}`}
        aria-label={`${PULL_LABELS[state]} #${pull.number}`}
      />
    );
  }

  return row.repository ? (
    <BranchIcon className="workspace-icon branch" aria-label="No pull request" />
  ) : (
    <CodeBracketIcon className="workspace-icon branch" aria-label="No repository" />
  );
}

export function PullRequestIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" role="img" {...props}>
      <path d="M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354ZM3.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 9.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm8.25.75a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Z" />
    </svg>
  );
}

function BranchIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg viewBox="0 0 16 16" fill="currentColor" role="img" {...props}>
      <path d="M9.5 3.25a2.25 2.25 0 1 1 3 2.122V6A2.5 2.5 0 0 1 10 8.5H6a1 1 0 0 0-1 1v1.128a2.251 2.251 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.5 0v1.836A2.493 2.493 0 0 1 6 7h4a1 1 0 0 0 1-1v-.628A2.25 2.25 0 0 1 9.5 3.25Zm-6 0a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Zm8.25-.75a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5ZM4.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Z" />
    </svg>
  );
}

/** A pushpin, in the 24px outline style of the Heroicons beside it; `off` strikes it through. */
export function PinIcon({ off = false, ...props }: SVGProps<SVGSVGElement> & { off?: boolean }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      <path d="M8.25 3.75h7.5M9.75 3.75v5.5l-3 3.5v1.5h10.5v-1.5l-3-3.5v-5.5M12 14.25v6" />
      {off && <path d="m3.75 3.75 16.5 16.5" />}
    </svg>
  );
}

/** Whether `session` is lit as a child under `row`: archived rows show no children. */
const childShown = (row: WorkspaceRow, session: string) =>
  !row.archived && Boolean(row.children?.some((child) => child.id === session));

/**
 * A spawned session under its workspace's row: indented by depth, opened on its own, and
 * archived on its own (it then waits in Archived). It keeps its place, so it has no pin.
 */
function ChildRow({
  child,
  active,
  now,
  onOpen,
  onArchive,
}: {
  child: WorkspaceChild<SavedSession["pullRequest"]>;
  active: boolean;
  now: number;
  onOpen: (id: string) => void;
  onArchive: (id: string) => void;
}) {
  return (
    <li
      className="workspace-item"
      data-child-id={child.id}
      style={{ paddingLeft: `${child.depth * 12}px` }}
    >
      <button
        type="button"
        className={`workspace-child ${active ? "active" : ""}`}
        aria-current={active ? "page" : undefined}
        onClick={() => onOpen(child.id)}
      >
        {child.attention || child.running || child.pullRequest ? (
          <RowStatus row={{ ...child, repository: "" }} />
        ) : (
          <span className="status-dot" aria-label="Idle" />
        )}
        <span className="workspace-title">{child.title}</span>
        <span className="workspace-time">{ago(child.promptedAt, now)}</span>
      </button>
      <div className="workspace-actions">
        <IconButton
          label={`Archive session: ${child.title}`}
          className="workspace-archive"
          onClick={() => onArchive(child.id)}
        >
          <ArchiveBoxIcon />
        </IconButton>
      </div>
    </li>
  );
}

function SidebarRow({
  row,
  active,
  session,
  now,
  workersShown,
  workersLocked,
  onToggleWorkers,
  onSelect,
  onOpen,
  onArchive,
  onArchiveSession,
  onPin,
  onRename,
}: {
  row: WorkspaceRow;
  active: boolean;
  /** The open session, to light a child row. */
  session: string;
  now: number;
  /** Whether an orchestrator's workers show. Rows that aren't orchestrators always show theirs. */
  workersShown: boolean;
  /** A search looks through every worker row, so its toggle stays open while it runs. */
  workersLocked: boolean;
  onToggleWorkers: (id: string) => void;
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
  onArchive: (id: string) => void;
  onArchiveSession: (id: string) => void;
  onPin: (id: string) => void;
  onRename: SidebarRename;
}) {
  const pinned = Boolean(row.pinnedAt);
  const allChildren = row.archived ? [] : (row.children ?? []);
  // Only live orchestrators collapse: Archived lists them flat, and other rows keep their workers.
  const collapsible = Boolean(row.orchestrator) && !row.archived;
  const collapsed = collapsible && !workersShown;

  // While collapsed, a worker the owner has open stays in view; nothing else does.
  const children = collapsed
    ? visibleWorkers(allChildren, { expanded: false, open: session })
    : allChildren;

  const workerCount = allChildren.length;
  const listId = workersListId(row.id);
  const rowButton = useRef<HTMLButtonElement>(null);
  const toggleButton = useRef<HTMLButtonElement>(null);
  const workerList = useRef<HTMLUListElement>(null);
  const rename = useTitleEdit((title) => onRename(row.id, title), rowButton);

  const toggleWorkers = () => {
    // Collapsing removes the rows (except the open worker): don't drop the owner's focus.
    const active = document.activeElement;
    const focused = active instanceof Element ? active.closest("[data-child-id]") : null;
    const kept = visibleWorkers(allChildren, { expanded: false, open: session })[0];
    const stays = Boolean(kept && focused?.getAttribute("data-child-id") === kept.id);

    if (workersShown && workerList.current?.contains(active) && !stays)
      toggleButton.current?.focus();

    onToggleWorkers(row.id);
  };

  return (
    <>
      <div className="workspace-item">
        {collapsible && workerCount > 0 && (
          <button
            ref={toggleButton}
            type="button"
            className="workspace-workers-toggle"
            aria-expanded={workersShown}
            aria-controls={listId}
            aria-label={`${workersShown ? "Hide" : "Show"} workers of ${row.title}`}
            title={`${workersShown ? "Hide" : "Show"} workers of ${row.title}`}
            disabled={workersLocked}
            onClick={toggleWorkers}
          >
            {workersShown ? (
              <ChevronDownIcon aria-hidden="true" />
            ) : (
              <ChevronRightIcon aria-hidden="true" />
            )}
          </button>
        )}
        {rename.editing ? (
          <div
            className={`workspace-row workspace-row-editing ${collapsible ? "workspace-row-orchestrator" : ""}`}
          >
            <RowStatus row={row} />
            <RepoBadge repository={row.repository} />
            <TitleEditor
              draft={rename.editing.draft}
              error={rename.editing.error}
              label={`Rename workspace: ${row.title}`}
              onSave={(title) => void rename.commit(title)}
              onCancel={rename.cancel}
            />
          </div>
        ) : (
          <button
            ref={rowButton}
            type="button"
            className={`workspace-row ${active ? "active" : ""} ${collapsible ? "workspace-row-orchestrator" : ""}`}
            aria-current={active ? "page" : undefined}
            onClick={() => (row.worker ? onOpen : onSelect)(row.id)}
          >
            <RowStatus row={row} />
            <RepoBadge repository={row.repository} />
            <span className="workspace-title">{row.title}</span>
            {/* Collapsed, the count says how much is hidden; expanding shows the rows instead. */}
            {collapsed && workerCount > 0 && (
              <span className="workspace-worker-count">
                {workerCount}
                <span className="sr-only"> {workerCount === 1 ? "worker" : "workers"}</span>
              </span>
            )}
            {row.automationRun && (
              <span
                className="workspace-automation"
                role="img"
                aria-label={`Started by automation ${row.automationRun}`}
                title={`Started by automation ${row.automationRun}`}
              >
                <BoltIcon />
              </span>
            )}
            {row.from && (
              <span
                className="workspace-automation workspace-from"
                role="img"
                aria-label={`Started by ${row.from}`}
                title={`Started by ${row.from}`}
              >
                <SparklesIcon />
              </span>
            )}
            {/* The time it is ordered by: the owner's last prompt, or for Archived, its activity. */}
            <span className="workspace-time">
              {ago(row.archived ? row.updatedAt : ownerPromptAt(row), now)}
            </span>
          </button>
        )}
        {!row.archived && !rename.editing && (
          <div
            className={`workspace-actions ${row.orchestrator ? "workspace-actions-orchestrator" : ""}`}
          >
            <IconButton
              label={`Rename workspace: ${row.title}`}
              className="workspace-rename"
              onClick={() => rename.start(row.title)}
            >
              <PencilSquareIcon />
            </IconButton>
            {/* Orchestrators keep their place under the chief of staff, so they can't be pinned. */}
            {!row.orchestrator && (
              <IconButton
                label={`${pinned ? "Unpin" : "Pin"} workspace: ${row.title}`}
                aria-pressed={pinned}
                className="workspace-pin"
                onClick={() => onPin(row.id)}
              >
                <PinIcon off={pinned} />
              </IconButton>
            )}
            {/* An orchestrator archives from its session's header, not from a row's hover actions. */}
            {!row.orchestrator && (
              <IconButton
                label={`Archive workspace: ${row.title}`}
                className="workspace-archive"
                onClick={() => onArchive(row.id)}
              >
                <ArchiveBoxIcon />
              </IconButton>
            )}
          </div>
        )}
      </div>
      {(children.length > 0 || (collapsible && workerCount > 0)) && (
        <ul
          ref={workerList}
          id={listId}
          className="workspace-children"
          aria-label={`Spawned in ${row.title}`}
          hidden={children.length === 0}
        >
          {children.flatMap((child, index) => [
            // Workers of another tab follow a label naming it, so they don't read as the row's.
            ...(!collapsed && child.tab && child.tab.id !== children[index - 1]?.tab?.id
              ? [
                  <li key={`tab-${child.tab.id}`} className="workspace-children-tab">
                    From {child.tab.title}
                  </li>,
                ]
              : []),
            <ChildRow
              key={child.id}
              child={child}
              active={session === child.id}
              now={now}
              onOpen={onOpen}
              onArchive={onArchiveSession}
            />,
          ])}
        </ul>
      )}
    </>
  );
}

/**
 * Rename the session a workspace row is named after; resolves to the server's refusal, if any.
 * The chief of staff has no Rename: its name is set in Settings > Account.
 */
export type SidebarRename = (id: string, title: string) => Promise<string | undefined>;

/** The chief of staff, above every workspace: no repository, pin, archive or rename control. */
function ChiefRow({
  row,
  active,
  now,
  onSelect,
}: {
  row: WorkspaceRow;
  active: boolean;
  now: number;
  onSelect: (id: string) => void;
}) {
  return (
    <div className="workspace-item">
      <button
        type="button"
        className={`workspace-row chief-row ${active ? "active" : ""}`}
        aria-current={active ? "page" : undefined}
        onClick={() => onSelect(row.id)}
      >
        {row.running ? (
          <span className="status-dot working pulse" aria-label="Agent working" />
        ) : (
          <SparklesIcon className="workspace-icon chief" aria-hidden="true" />
        )}
        <span className="workspace-title">{row.title}</span>
        <span className="workspace-time">{ago(row.updatedAt, now)}</span>
      </button>
    </div>
  );
}

export function Sidebar({
  rows,
  selected,
  session,
  connected,
  loading,
  open,
  feed,
  issuesOpen,
  issues,
  onSelect,
  onOpen,
  onArchive,
  onArchiveSession,
  onPin,
  onRename,
  onNew,
  onNewOrchestrator,
  onSettings,
  onClose,
  onFeed,
  onIssues,
  onScope,
  archivedCount,
}: {
  rows: readonly WorkspaceRow[];
  selected: string;
  /** The open session, which may be a spawned one listed under its workspace. */
  session: string;
  connected: boolean;
  /** The list has not arrived yet: placeholder rows instead of "No workspaces yet". */
  loading: boolean;
  open: boolean;
  feed: boolean;
  /** The Issues page is open, so no workspace row is. */
  issuesOpen: boolean;
  /** The tracker is on: the Issues link and its `needs you` count. */
  issues?: { readonly count: number };
  onSelect: (id: string) => void;
  onOpen: (id: string) => void;
  onArchive: (id: string) => void;
  /** Archive one spawned session listed under its workspace's row. */
  onArchiveSession: (id: string) => void;
  onPin: (id: string) => void;
  onRename: SidebarRename;
  onNew: () => void;
  onNewOrchestrator: () => void;
  onSettings: () => void;
  onClose: () => void;
  onFeed: () => void;
  onIssues: () => void;
  /** Load archived or review rows when a section or search first needs them. */
  onScope?: (scope: "active" | "archived" | "search") => void;
  /** The server's archived count, available before those rows are loaded. */
  archivedCount?: number;
}) {
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [archived, setArchived] = useState(false);
  const [showOlder, setShowOlder] = useState(false);
  const [chiefOpen, toggleChief] = useChiefSectionOpen();
  // Which orchestrators show their workers: collapsed by default, remembered in this browser.
  const [expandedOrchestrators, setExpandedOrchestrators] = useState(readExpandedOrchestrators);
  const now = Date.now();
  const chief = rows.find((row) => row.chief);
  // Live orchestrators get their own section, oldest first, so the roster stays put.
  const leads = rows.filter((row) => row.orchestrator && !row.chief && !row.archived);

  const workspaces = rows.filter((row) => row !== chief && !leads.includes(row));
  const lists = sessionList(workspaces, selected, now);

  // Workers archived on their own wait in Archived beside the workspaces, opened on their own.
  const archivedWorkers = rows.flatMap((row) =>
    (row.archivedChildren ?? []).map((child): WorkspaceRow => ({
      ...child,
      archived: true,
      worker: true,
    })),
  );

  const archivedList = [...lists.archived, ...archivedWorkers].sort(SECTION_ORDER.archived);

  // Unpinned workspaces the chief of staff started get a section of their own, above Recent.
  const split = (fromChief: boolean) =>
    sessionList(
      workspaces.filter((row) => Boolean(row.from) === fromChief),
      selected,
      now,
    );

  const owned = split(false);
  const delegated = split(true);
  const searched = Boolean(query.trim());

  const unfold = (list: typeof owned) => (showOlder || searched ? list.unpinned : list.recent);

  const visible = archived ? archivedList : unfold(owned);

  const matches = (row: WorkspaceRow) =>
    `${row.title} ${row.repository}`.toLowerCase().includes(query.trim().toLowerCase());

  const filtered = visible.filter(matches);

  const orchestrators = archived ? [] : leads.filter(matches).sort(SECTION_ORDER.orchestrators);

  const pinned = archived ? [] : lists.pinned.filter(matches);
  // A search looks through the section even when it is closed, without changing the preference.
  const chiefExpanded = chiefOpen || searched;

  // A closed section counts all its workspaces, and "Show older" counts only rows it can reveal.
  const fromChief = archived
    ? []
    : (chiefExpanded ? unfold(delegated) : delegated.unpinned).filter(matches);

  const older = owned.older + (chiefExpanded ? delegated.older : 0);

  const toggleWorkers = (id: string) => {
    // Merge into the latest stored map: another tab may have saved its own choice since mount.
    const live = rows.map((row) => row.id);

    setExpandedOrchestrators(toggleExpandedOrchestrator(id, expandedOrchestrators, live));
  };

  const item = (row: WorkspaceRow) => (
    <SidebarRow
      key={row.id}
      row={row}
      active={
        !feed &&
        !issuesOpen &&
        (row.worker ? session === row.id : selected === row.id && !childShown(row, session))
      }
      session={feed || issuesOpen ? "" : session}
      now={now}
      workersShown={!row.orchestrator || searched || workersExpanded(expandedOrchestrators, row.id)}
      workersLocked={searched}
      onToggleWorkers={toggleWorkers}
      onSelect={onSelect}
      onOpen={onOpen}
      onArchive={onArchive}
      onArchiveSession={onArchiveSession}
      onPin={onPin}
      onRename={onRename}
    />
  );

  return (
    <>
      {open && (
        <button
          type="button"
          className="sidebar-backdrop"
          aria-label="Close navigation"
          onClick={onClose}
        />
      )}
      <aside
        id="workspace-navigation"
        className={`sidebar ${open ? "sidebar-open" : ""}`}
        aria-label="Workspace navigation"
      >
        <div className="sidebar-top">
          <button
            type="button"
            className="account-switch"
            onClick={onSettings}
            aria-label="Settings"
          >
            <span className="brand-mark" aria-hidden="true">
              D
              <span className={`brand-presence ${connected ? "online" : ""}`} />
            </span>
            <span className="account-name">dolly</span>
            <ChevronDownIcon />
          </button>
          <IconButton label="Close navigation" className="mobile-only" onClick={onClose}>
            <XMarkIcon />
          </IconButton>
        </div>
        <Link
          to="/feed"
          className={`nav-row ${feed ? "active" : ""}`}
          aria-current={feed ? "page" : undefined}
          onClick={onFeed}
        >
          <SignalIcon />
          <span>Feed</span>
        </Link>
        {issues && (
          <Link
            to="/issues"
            className={`nav-row ${issuesOpen ? "active" : ""}`}
            aria-current={issuesOpen ? "page" : undefined}
            onClick={onIssues}
          >
            <ListBulletIcon />
            <span>Issues</span>
            {issues.count > 0 && (
              <span
                className="workspace-worker-count"
                style={{ marginLeft: "auto" }}
                aria-label={`${issues.count} ${
                  issues.count === 1 ? "issue needs" : "issues need"
                } you`}
              >
                {issues.count}
              </span>
            )}
          </Link>
        )}
        <Link to="/settings/automations" className="nav-row">
          <BoltIcon />
          <span>Automations</span>
        </Link>
        {chief && (
          <nav className="workspace-list chief-list" aria-label="Chief of staff">
            <ChiefRow
              row={chief}
              active={selected === chief.id && !feed && !issuesOpen}
              now={now}
              onSelect={onSelect}
            />
          </nav>
        )}
        {/* Orchestrators have a section of their own, with a way to start one; a search hides it when none match. */}
        {connected && !archived && (orchestrators.length > 0 || !searched) && (
          <>
            <div className="sidebar-heading">
              <h2>Orchestrators</h2>
              <IconButton label="New orchestrator" onClick={onNewOrchestrator}>
                <PlusIcon />
              </IconButton>
            </div>
            {orchestrators.length > 0 && (
              <nav className="workspace-list" aria-label="Orchestrators">
                {orchestrators.map(item)}
              </nav>
            )}
          </>
        )}
        <div className="sidebar-heading">
          <h2>Workspaces</h2>
          <IconButton
            label="Search workspaces"
            aria-pressed={searching}
            onClick={() => {
              setSearching(!searching);
              setQuery("");

              if (!searching) onScope?.("search");
            }}
          >
            <MagnifyingGlassIcon />
          </IconButton>
          <IconButton label="New session" onClick={onNew}>
            <PlusIcon />
          </IconButton>
        </div>
        {searching && (
          <Input
            type="search"
            name="search"
            className="sidebar-search"
            aria-label="Search workspaces"
            placeholder="Search"
            autoFocus
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              // A structural change invalidates loaded scopes; searching again reloads them.
              onScope?.("search");
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setSearching(false);
                setQuery("");
              }
            }}
          />
        )}
        {pinned.length > 0 && (
          <>
            <p className="sidebar-group">
              Pinned <span>{pinned.length}</span>
            </p>
            <nav className="workspace-list" aria-label="Pinned workspaces">
              {pinned.map(item)}
            </nav>
          </>
        )}
        {fromChief.length > 0 && (
          <>
            <button
              type="button"
              className="sidebar-group sidebar-group-toggle"
              aria-expanded={chiefExpanded}
              aria-controls="chief-workspaces"
              disabled={searched}
              onClick={toggleChief}
            >
              <ChevronRightIcon className="sidebar-group-chevron" aria-hidden="true" />
              <span className="sidebar-group-name">
                From {chief?.title ?? "chief of staff"}
              </span>{" "}
              <span>{fromChief.length}</span>
              {!chiefExpanded && fromChief.some((row) => row.running) && (
                <span className="status-dot working pulse" aria-label="Agent working" />
              )}
            </button>
            {chiefExpanded && (
              <nav
                id="chief-workspaces"
                className="workspace-list"
                aria-label="Workspaces from chief of staff"
              >
                {fromChief.map(item)}
              </nav>
            )}
          </>
        )}
        {(workspaces.length > 0 || archivedList.length > 0) &&
          (archived || filtered.length > 0 || pinned.length + fromChief.length === 0) && (
            <p className="sidebar-group">
              {archived ? "Archived" : "Recent"} <span>{filtered.length}</span>
            </p>
          )}
        <nav className="workspace-list" aria-label="Workspaces">
          {loading &&
            [65, 48, 58].map((width) => (
              <span
                key={width}
                className="sidebar-skeleton"
                style={{ width: `${width}%` }}
                aria-hidden="true"
              />
            ))}
          {filtered.map(item)}
          {!loading &&
            query &&
            filtered.length + pinned.length + fromChief.length + orchestrators.length === 0 && (
              <p className="sidebar-empty">No matching workspaces.</p>
            )}
          {connected && !loading && workspaces.length === 0 && filtered.length === 0 && (
            <p className="sidebar-empty">No workspaces yet.</p>
          )}
          {archived && !query && !loading && filtered.length === 0 && (
            <p className="sidebar-empty">No archived workspaces.</p>
          )}
        </nav>
        {!archived && older > 0 && !searched && (
          <button type="button" className="nav-row" onClick={() => setShowOlder(!showOlder)}>
            {showOlder ? "Hide older" : `Show older (${older})`}
          </button>
        )}
        <button
          type="button"
          className={`nav-row ${archived ? "active" : ""}`}
          aria-pressed={archived}
          onClick={() => {
            setArchived(!archived);
            onScope?.(archived ? "active" : "archived");
          }}
        >
          {archived
            ? "Back to recent"
            : `Archived workspaces (${Math.max(archivedList.length, archivedCount ?? 0)})`}
        </button>
      </aside>
    </>
  );
}
