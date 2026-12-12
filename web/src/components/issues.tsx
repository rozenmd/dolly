import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { ChevronRightIcon } from "@heroicons/react/16/solid";
import {
  ISSUE_STATUSES,
  ISSUE_TRACKER_CHANGED,
  STATUS_TITLES,
  mergeIssues,
  projectChoices,
  projectName,
  projectNeedsYou,
  readEpics,
  readIssuePage,
  readNeedsYou,
  readProjects,
  epicDisplayKey,
  isGeneralProject,
  liveCodesMatch,
  sectionFromPages,
  statusClass,
  statusTitle,
  type Epic,
  type Issue,
  type IssueStatus,
  type OwnerChoice,
  type Project,
  type Section,
} from "../lib/issues";
import { ago } from "../lib/time";
import { coalesceProjectEvents, watchProjects } from "../lib/project-events";
import { Picker } from "./picker";
import { IssueFormModal, type IssueForm, type IssueFormResult } from "./issue-forms";

/** One page of issues per section, and per project when "All projects" is selected. */
const PAGE = 50;

/** Where this browser remembers whether the Done section is open. */
const DONE_KEY = "dolly.issues.done.v1";

/** What the sidebar and the Issues page know about the tracker before they ask for issues. */
export type IssueTracker = {
  /** Undefined until a load answers; false is the tracker's switch being off. */
  readonly enabled: boolean | undefined;
  readonly projects: readonly Project[];
  /** `needs you` issues across every non-archived project, for the sidebar badge. */
  readonly count: number;
  readonly error: string;
  readonly loading: boolean;
  /** A live event or a successful reconnect, for the pages to reread what they show. */
  readonly live?: {
    readonly sequence: number;
    readonly kind: "open" | "event";
    readonly codes?: readonly string[];
  };
  readonly reload: () => void;
};

function message(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback;
}

/**
 * The projects and the `needs you` count the sidebar needs.
 *
 * One request for the project list and its counts; an older directory without counts falls back
 * to one small page per project. It loads when the app is signed in, again when the Issues page
 * is visited (the caller does that), and on each tracker event; never on a timer.
 */
export function useIssueTracker(connected: boolean, countVisible: boolean): IssueTracker {
  const [state, setState] = useState<{
    enabled: boolean | undefined;
    projects: readonly Project[];
    count: number;
    error: string;
    loading: boolean;
  }>({ enabled: undefined, projects: [], count: 0, error: "", loading: false });

  const [version, setVersion] = useState(0);

  const [live, setLive] = useState<
    { sequence: number; kind: "open" | "event"; codes?: readonly string[] } | undefined
  >();

  const loads = useRef(0);
  const liveSequence = useRef(0);
  const offRetries = useRef(0);
  const lastLoadAt = useRef(0);

  useEffect(() => {
    if (!connected) return;

    const controller = new AbortController();
    const seq = ++loads.current;

    setState((held) => ({ ...held, loading: true, error: "" }));

    void (async () => {
      try {
        const listed = await readProjects(controller.signal);

        if (seq !== loads.current || controller.signal.aborted) return;

        if (!listed.enabled) {
          lastLoadAt.current = Date.now();
          setState({ enabled: false, projects: [], count: 0, error: "", loading: false });

          return;
        }

        // The switch and projects answer first: the page and its picker can start while the
        // badge's one page per project is still on its way.
        setState((held) => ({
          ...held,
          enabled: true,
          projects: listed.projects,
          loading: true,
          error: "",
        }));

        if (!countVisible) {
          setState((held) => ({ ...held, loading: false }));

          return;
        }

        let count = 0;
        let error = "";

        try {
          // Every project's count in the list answer is one request; only an older directory
          // without counts pays for the one-row pages.
          count =
            projectNeedsYou(listed.projects) ??
            (await readNeedsYou(listed.projects, controller.signal));
        } catch (cause) {
          if (!controller.signal.aborted)
            error = message(cause, "Could not count the issues that need you.");
        }

        if (seq !== loads.current || controller.signal.aborted) return;

        lastLoadAt.current = Date.now();
        setState({ enabled: true, projects: listed.projects, count, error, loading: false });
      } catch (cause) {
        if (seq !== loads.current || controller.signal.aborted) return;

        // Keep what a previous answer said: an outage does not turn the tracker off.
        setState((held) => ({
          ...held,
          loading: false,
          error: message(cause, "Could not load the issue tracker."),
        }));
      }
    })();

    return () => controller.abort();
  }, [connected, countVisible, version]);

  const reload = useCallback(() => setVersion((value) => value + 1), []);
  const reloadRef = useRef(reload);

  reloadRef.current = reload;

  // A just-deployed directory may answer the old build's off for a few minutes. Do not cache an
  // off answer for the page's life: reread a few times (3s, 10s, 30s) so the link appears.
  useEffect(() => {
    if (!connected || state.enabled !== false) {
      offRetries.current = 0;

      return;
    }

    if (offRetries.current >= 3) return;

    const delay = [3_000, 10_000, 30_000][offRetries.current] ?? 30_000;

    const timer = setTimeout(() => {
      offRetries.current += 1;
      reloadRef.current();
    }, delay);

    return () => clearTimeout(timer);
  }, [connected, state.enabled, version]);

  useEffect(() => {
    if (!connected) return;

    const changed = () => setVersion((value) => value + 1);

    window.addEventListener(ISSUE_TRACKER_CHANGED, changed);

    return () => window.removeEventListener(ISSUE_TRACKER_CHANGED, changed);
  }, [connected]);

  useEffect(() => {
    if (!connected || state.enabled !== true) return;

    let opened = false;

    const burst = coalesceProjectEvents((codes) => {
      liveSequence.current += 1;
      setLive({
        sequence: liveSequence.current,
        kind: "event",
        ...(codes !== undefined && { codes }),
      });
      reloadRef.current();
    });

    const stop = watchProjects(
      () => {
        // The page's own load covers a handshake right after it; a delayed handshake (or a
        // reconnect) has a gap to close, so do not skip the first open unconditionally.
        if (!opened) {
          opened = true;

          if (Date.now() - lastLoadAt.current < 1_000) return;
        }

        burst.clear();
        liveSequence.current += 1;
        setLive({ sequence: liveSequence.current, kind: "open" });
        reloadRef.current();
      },
      (event) => burst.add(event.codes),
      (code) => {
        if (code === 1000) reloadRef.current();
      },
    );

    return () => {
      burst.clear();
      stop();
    };
  }, [connected, state.enabled]);

  return { ...state, live, reload };
}

/** The project picker in the Issues header: every non-archived project after "All projects". */
export function IssueProjectPicker({
  projects,
  selected,
  onSelect,
  disabled = false,
}: {
  projects: readonly Project[];
  selected: string;
  onSelect: (code: string) => void;
  disabled?: boolean;
}) {
  const choices = projectChoices(projects);
  const label = choices.find((choice) => choice.value === selected)?.label ?? "All projects";

  return (
    <Picker
      id="issues-project"
      label="Project"
      className="issues-project-picker"
      align="end"
      value={selected}
      options={choices}
      disabled={disabled}
      onChange={onSelect}
      trigger={<span>{label}</span>}
    />
  );
}

type SectionState = Section & {
  readonly loading: boolean;
  readonly error: string;
};

type View =
  | { readonly phase: "loading" }
  | { readonly phase: "error"; readonly message: string }
  | { readonly phase: "ready"; readonly sections: Readonly<Record<IssueStatus, SectionState>> };

function emptySections(): Record<IssueStatus, SectionState> {
  const section = (): SectionState => ({
    issues: [],
    count: 0,
    cursors: {},
    loading: false,
    error: "",
  });

  return { "needs you": section(), "in review": section(), done: section() };
}

function readDoneOpen() {
  try {
    return localStorage.getItem(DONE_KEY) === "true";
  } catch {
    return false;
  }
}

function writeDoneOpen(open: boolean) {
  try {
    localStorage.setItem(DONE_KEY, String(open));
  } catch {
    // Private mode or a full quota: the section still opens for this visit.
  }
}

/** The Issues page's content: three sections of the selected project's issues. */
export function IssuesView({
  tracker,
  selected,
  activeKey = "",
  refreshKey = 0,
  owners = [],
  detail,
  onRetry,
}: {
  tracker: IssueTracker;
  /** The project code the URL names, or "" for all projects. */
  selected: string;
  /** The orchestrators a project can be made the tracker of (the sidebar's own list). */
  owners?: readonly OwnerChoice[];
  /** The issue the detail panel shows, so its list row reads as the current page. */
  activeKey?: string;
  /** A write elsewhere bumped this; the list refetches without a skeleton over the rows. */
  refreshKey?: number;
  /** The detail panel itself, when the address names one. */
  detail?: ReactNode;
  onRetry: () => void;
}) {
  const [view, setView] = useState<View>({ phase: "loading" });
  const [doneOpen, setDoneOpen] = useState(readDoneOpen);
  const [epics, setEpics] = useState<readonly Epic[]>([]);
  const [epicKey, setEpicKey] = useState("");
  const [search, setSearch] = useState("");
  const [form, setForm] = useState<IssueForm | null>(null);
  const navigate = useNavigate();
  const [reloadVersion, setReloadVersion] = useState(0);
  const loads = useRef(0);
  const live = useRef(true);
  const rowsLoaded = useRef(false);
  const lastLoadAt = useRef(0);
  const epicCache = useRef(new Map<string, readonly Epic[]>());
  const lastEffective = useRef("");
  const lastRefreshKey = useRef(refreshKey);
  // The selection whose rows are on screen; refreshing the same one keeps them rather than
  // flashing the skeleton between a write and its answer.
  const shown = useRef("");
  const projects = tracker.projects;
  const projectsKey = projects.map((project) => project.code).join(",");
  const projectsRef = useRef(projects);

  projectsRef.current = projects;

  const effective =
    selected && projects.some((project) => project.code === selected) ? selected : "";

  useEffect(() => {
    setEpicKey("");
    setSearch("");
  }, [effective]);

  useEffect(() => {
    live.current = true;

    return () => {
      live.current = false;
    };
  }, []);

  const load = useCallback(
    async (signal: AbortSignal) => {
      const current = projectsRef.current;
      const chosen = effective ? current.filter((project) => project.code === effective) : current;

      const seq = ++loads.current;
      const selection = `${effective}|${projectsKey}`;

      // Epics are a toolbar, not the rows: fetch them once per selection and after an explicit
      // write or a reconnect, never on every live event for the same project.
      if (effective !== lastEffective.current) {
        lastEffective.current = effective;
        epicCache.current.delete(effective);
      }

      if (refreshKey !== lastRefreshKey.current) {
        lastRefreshKey.current = refreshKey;
        epicCache.current.clear();
      }

      if (shown.current !== selection) {
        shown.current = selection;
        setView({ phase: "loading" });
      }

      try {
        const loaded = await Promise.all(
          ISSUE_STATUSES.map(async (status) => {
            const pages = await Promise.all(
              chosen.map((project) => readIssuePage(project.code, status, undefined, signal, PAGE)),
            );

            return [
              status,
              { ...sectionFromPages(status, pages), loading: false, error: "" },
            ] as const;
          }),
        );

        if (seq !== loads.current || signal.aborted || !live.current) return;

        const sections = emptySections();

        for (const [status, section] of loaded) sections[status] = section;

        // Rows paint first. Epics are a toolbar for the selected project only, so choosing All
        // projects never pays for one request per project and no epic read delays the list.
        rowsLoaded.current = true;
        lastLoadAt.current = Date.now();
        setView({ phase: "ready", sections });

        if (!effective) {
          setEpics([]);

          return;
        }

        const cached = epicCache.current.get(effective);

        if (cached) {
          setEpics(cached);

          return;
        }

        const epicList = await readEpics(effective, signal).catch(() => undefined);

        if (seq !== loads.current || signal.aborted || !live.current || !epicList) return;

        epicCache.current.set(effective, epicList);
        setEpics(epicList);
      } catch (cause) {
        if (seq !== loads.current || signal.aborted || !live.current) return;

        setView({ phase: "error", message: message(cause, "Could not load issues.") });
      }
    },
    [effective, projectsKey, refreshKey],
  );

  useEffect(() => {
    if (tracker.enabled !== true) return;

    const controller = new AbortController();

    void load(controller.signal);

    return () => controller.abort();
  }, [load, tracker.enabled, reloadVersion]);

  const liveSequence = tracker.live?.sequence ?? 0;
  const liveKind = tracker.live?.kind;
  const liveCodes = tracker.live?.codes?.join(",") ?? "";

  useEffect(() => {
    if (liveSequence === 0) return;

    if (liveKind === "open") {
      // Nothing is on screen yet: the load already on its way covers this open. A load that just
      // finished is fresher than the handshake, but a delayed one has a gap to close.
      if (!rowsLoaded.current) return;

      if (Date.now() - lastLoadAt.current < 1_000) return;

      epicCache.current.clear();
    }

    // Match the URL code and the loaded canonical code, as the issue panel does: a rename or a
    // frame that spells a project differently must not leave the epic pills stale.
    // The list answer carries only current codes: a selected project's canonical code is
    // `effective`, and an old URL code has no alias here, so it falls back to All projects.
    if (liveCodes && effective && !liveCodesMatch(liveCodes.split(","), selected, effective))
      return;

    // A matching event can change an epic's derived counts and status; refetch the toolbar with
    // the rows rather than serving a stale cache hit.
    if (effective) epicCache.current.delete(effective);

    setReloadVersion((held) => held + 1);
  }, [liveSequence, liveKind, liveCodes, selected, effective]);

  async function showMore(status: IssueStatus) {
    if (view.phase !== "ready") return;

    const section = view.sections[status];
    const cursors = Object.entries(section.cursors);

    if (cursors.length === 0 || section.loading) return;

    const seq = loads.current;

    setView((held) =>
      held.phase === "ready"
        ? {
            ...held,
            sections: {
              ...held.sections,
              [status]: { ...held.sections[status], loading: true, error: "" },
            },
          }
        : held,
    );

    try {
      const pages = await Promise.all(
        cursors.map(([code, cursor]) => readIssuePage(code, status, cursor, undefined, PAGE)),
      );

      if (seq !== loads.current || !live.current) return;

      setView((held) => {
        if (held.phase !== "ready") return held;

        const current = held.sections[status];
        const issues = mergeIssues([current.issues, ...pages.map((page) => page.issues)]);
        const next = { ...current.cursors };

        for (const [index, [code]] of cursors.entries()) {
          const cursor = pages[index]?.nextCursor;

          if (cursor) next[code] = cursor;
          else delete next[code];
        }

        return {
          ...held,
          sections: {
            ...held.sections,
            [status]: {
              issues,
              count: Math.max(current.count, issues.length),
              cursors: next,
              loading: false,
              error: "",
            },
          },
        };
      });
    } catch (cause) {
      if (seq !== loads.current || !live.current) return;

      setView((held) =>
        held.phase === "ready"
          ? {
              ...held,
              sections: {
                ...held.sections,
                [status]: {
                  ...held.sections[status],
                  loading: false,
                  error: message(cause, "Could not load more issues."),
                },
              },
            }
          : held,
      );
    }
  }

  function toggleDone() {
    const open = !doneOpen;

    setDoneOpen(open);
    writeDoneOpen(open);
  }

  // The list and the panel share the page: beside each other on a desktop, the panel alone on a
  // phone. Every state keeps the panel, including a list that failed or has not loaded yet.
  const layout = (content: ReactNode, modal?: ReactNode) => (
    <div className={`issues-view ${detail ? "issues-with-detail" : ""}`}>
      <div className="issues-list-pane">{content}</div>
      {detail}
      {modal}
    </div>
  );

  const saved = (result: IssueFormResult) => {
    setForm(null);
    tracker.reload();

    if (result.kind === "issue") {
      setReloadVersion((held) => held + 1);
      void navigate({
        to: "/issues/$key",
        params: { key: result.key },
        search: { project: result.code },
      });

      return;
    }

    if (result.kind === "issue-updated") {
      setReloadVersion((held) => held + 1);

      return;
    }

    if (result.kind === "epic") {
      epicCache.current.delete(result.code);
      setReloadVersion((held) => held + 1);
      setEpicKey(result.key);

      return;
    }

    if (result.kind === "project-archived") {
      void navigate({ to: "/issues", search: {} });

      return;
    }

    void navigate({ to: "/issues", search: { project: result.code } });
  };

  const formModal = form ? (
    <IssueFormModal
      key={JSON.stringify(form)}
      form={form}
      projects={projects}
      epics={epics}
      owners={owners}
      onClose={() => setForm(null)}
      onSaved={saved}
    />
  ) : null;

  if (tracker.enabled === false)
    return layout(
      <div className="empty-state">
        <p>The issue tracker is off</p>
        <Link to="/settings/account" className="secondary-button">
          Settings
        </Link>
      </div>,
    );

  if (tracker.enabled === undefined)
    return layout(
      tracker.error ? <IssueAlert message={tracker.error} onRetry={onRetry} /> : <IssueSkeleton />,
    );

  if (view.phase === "loading") return layout(<IssueSkeleton />);

  if (view.phase === "error")
    return layout(
      <IssueAlert message={view.message} onRetry={() => setReloadVersion((held) => held + 1)} />,
    );

  const total = ISSUE_STATUSES.reduce((count, status) => count + view.sections[status].count, 0);

  if (total === 0) {
    const emptyProject = projects.find((entry) => entry.code === effective);

    return layout(
      <div className="issues-inner">
        <div className="issues-actions">
          <button
            type="button"
            className="secondary-button"
            disabled={projects.length === 0}
            onClick={() => setForm({ kind: "issue-create", project: effective })}
          >
            New issue
          </button>
          <button
            type="button"
            className="secondary-button"
            onClick={() => setForm({ kind: "project-create" })}
          >
            New project
          </button>
          {emptyProject && (
            <button
              type="button"
              className="secondary-button"
              onClick={() => setForm({ kind: "epic-create", code: emptyProject.code })}
            >
              New epic
            </button>
          )}
          {emptyProject && (
            <button
              type="button"
              className="secondary-button"
              onClick={() =>
                setForm({
                  kind: "project-manage",
                  code: emptyProject.code,
                  title: emptyProject.title,
                  description: emptyProject.description ?? "",
                  ownerSession: emptyProject.ownerSession ?? null,
                  isGeneral: isGeneralProject(emptyProject),
                })
              }
            >
              Manage project
            </button>
          )}
        </div>
        <div className="empty-state issues-empty">
          <p>No issues yet</p>
        </div>
      </div>,
      formModal,
    );
  }

  const now = Date.now();

  const query = search.trim().toLowerCase();
  const activeEpic = epics.find((epic) => epic.key === epicKey);
  const filtering = Boolean(activeEpic) || query.length > 0;

  const matches = (issue: Issue) => {
    const inEpic =
      !activeEpic || (issue.code === activeEpic.code && issue.epicNumber === activeEpic.number);

    const inSearch = query.length === 0 || issue.title.toLowerCase().includes(query);

    return inEpic && inSearch;
  };

  const filtered = (status: IssueStatus) => view.sections[status].issues.filter(matches);

  const countFor = (status: IssueStatus) =>
    filtering ? filtered(status).length : view.sections[status].count;

  const shownTotal = ISSUE_STATUSES.reduce((count, status) => count + filtered(status).length, 0);

  const loadedAll = ISSUE_STATUSES.every((status) => {
    const section = view.sections[status];

    return Object.keys(section.cursors).length === 0 && section.issues.length >= section.count;
  });

  const rows = (status: IssueStatus) => (
    <ul
      className="issues-list"
      id={status === "done" ? "issues-done-list" : undefined}
      hidden={status === "done" && !doneOpen}
    >
      {filtered(status).map((issue) => (
        <IssueRow
          key={issue.key}
          issue={issue}
          projects={projects}
          showProject={effective === ""}
          project={effective}
          active={issue.key === activeKey}
          now={now}
        />
      ))}
    </ul>
  );

  const more = (status: IssueStatus) => {
    const section = view.sections[status];

    if (Object.keys(section.cursors).length === 0) return null;

    return (
      <>
        <button
          type="button"
          className="secondary-button issues-more"
          disabled={section.loading}
          onClick={() => void showMore(status)}
        >
          Show more
        </button>
        {section.error && (
          <p role="alert" className="error-text issues-more-error">
            {section.error}
          </p>
        )}
      </>
    );
  };

  const section = (status: IssueStatus) => {
    const count = countFor(status);

    const counted = (
      <span className="thread-count" aria-label={`${count} ${count === 1 ? "issue" : "issues"}`}>
        {count}
      </span>
    );

    return (
      <section
        className="issues-section"
        key={status}
        aria-labelledby={`issues-${status.replace(" ", "-")}`}
      >
        <h2
          className={`issues-heading ${status === "done" ? "issues-heading-done" : ""}`}
          id={`issues-${status.replace(" ", "-")}`}
        >
          {status === "done" ? (
            <button
              type="button"
              className="thread-caption issues-collapse"
              aria-expanded={doneOpen}
              aria-controls="issues-done-list"
              onClick={toggleDone}
            >
              <ChevronRightIcon
                className={`thread-fold ${doneOpen ? "open" : ""}`}
                aria-hidden="true"
              />
              <span>{STATUS_TITLES[status]}</span> {counted}
            </button>
          ) : (
            <>
              {STATUS_TITLES[status]} {counted}
            </>
          )}
        </h2>
        {rows(status)}
        {status !== "done" || doneOpen ? more(status) : null}
      </section>
    );
  };

  const project = projects.find((entry) => entry.code === effective);

  const toolbar = (
    <div className="issues-toolbar">
      <input
        className="input issues-search"
        type="search"
        aria-label="Search issues by title"
        placeholder="Search issues"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
      />
      {epics.length > 0 && (
        <div className="issues-epics" role="group" aria-label="Filter by epic">
          <button
            type="button"
            className={`issue-epic ${activeEpic ? "" : "active"}`}
            aria-pressed={!activeEpic}
            onClick={() => setEpicKey("")}
          >
            All epics
          </button>
          {epics.map((epic) => (
            <button
              key={epic.key}
              type="button"
              className={`issue-epic ${epicKey === epic.key ? "active" : ""}`}
              aria-pressed={epicKey === epic.key}
              title={`${epic.title} · ${epic.status}`}
              onClick={() => setEpicKey(epicKey === epic.key ? "" : epic.key)}
            >
              <span className="issue-epic-key">{epicDisplayKey(epic)}</span>
              <span className="issue-epic-title">{epic.title}</span>
              <span className={`issue-epic-status ${statusClass(epic.status)}`}>
                {statusTitle(epic.status)}
              </span>
              <span className="issue-epic-count">
                {epic.counts.done}/{epic.counts.issues}
              </span>
            </button>
          ))}
        </div>
      )}
      {filtering && !loadedAll && <p className="issues-filter-note">Showing loaded matches.</p>}
      {activeEpic && (
        <Link
          className="issue-epic-open"
          to="/issues/$key"
          params={{ key: epicDisplayKey(activeEpic) }}
          search={{ project: activeEpic.code }}
        >
          Open {epicDisplayKey(activeEpic)}
        </Link>
      )}
      <div className="issues-actions">
        <button
          type="button"
          className="secondary-button"
          disabled={projects.length === 0}
          onClick={() => setForm({ kind: "issue-create", project: effective })}
        >
          New issue
        </button>
        <button
          type="button"
          className="secondary-button"
          onClick={() => setForm({ kind: "project-create" })}
        >
          New project
        </button>
        {project && (
          <button
            type="button"
            className="secondary-button"
            onClick={() => setForm({ kind: "epic-create", code: project.code })}
          >
            New epic
          </button>
        )}
        {project && (
          <button
            type="button"
            className="secondary-button"
            onClick={() =>
              setForm({
                kind: "project-manage",
                code: project.code,
                title: project.title,
                description: project.description ?? "",
                ownerSession: project.ownerSession ?? null,
                isGeneral: isGeneralProject(project),
              })
            }
          >
            Manage project
          </button>
        )}
        {activeEpic && (
          <button
            type="button"
            className="secondary-button"
            onClick={() =>
              setForm({
                kind: "epic-edit",
                code: activeEpic.code,
                number: activeEpic.number,
                title: activeEpic.title,
                description: activeEpic.description ?? "",
              })
            }
          >
            Edit epic
          </button>
        )}
      </div>
    </div>
  );

  return layout(
    <div className="issues-inner">
      {toolbar}
      {filtering && shownTotal === 0 && loadedAll ? (
        <div className="empty-state">
          <p>No matching issues</p>
          <button
            type="button"
            className="secondary-button"
            onClick={() => {
              setSearch("");
              setEpicKey("");
            }}
          >
            Clear search and epic
          </button>
        </div>
      ) : (
        ISSUE_STATUSES.map(section)
      )}
    </div>,
    formModal,
  );
}

function IssueRow({
  issue,
  projects,
  showProject,
  project,
  active,
  now,
}: {
  issue: Issue;
  projects: readonly Project[];
  showProject: boolean;
  /** The filtered project the row's link keeps in the address, or "" for all projects. */
  project: string;
  active: boolean;
  now: number;
}) {
  return (
    <li>
      <Link
        className={`issues-row ${active ? "active" : ""}`}
        to="/issues/$key"
        params={{ key: issue.key }}
        search={project ? { project } : {}}
        aria-current={active ? "page" : undefined}
      >
        <span className="issues-key">{issue.key}</span>
        <span className="issues-title">{issue.title}</span>
        {showProject && (
          <span className="issues-project">
            <span className="issue-project-pill">{projectName(projects, issue.code)}</span>
          </span>
        )}
        <span className="issues-time">{ago(issue.updatedAt, now)}</span>
      </Link>
    </li>
  );
}

function IssueAlert({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="issues-inner">
      <div className="inline-alert" role="alert">
        <span>{message}</span>
        <button type="button" className="secondary-button" onClick={onRetry}>
          Retry
        </button>
      </div>
    </div>
  );
}

function IssueSkeleton() {
  return (
    <div className="issues-inner issues-loading" role="status" aria-label="Loading issues">
      {[70, 55, 82, 64, 76, 52, 68].map((width) => (
        <span key={width} className="sidebar-skeleton" style={{ width: `${width}%` }} />
      ))}
    </div>
  );
}
