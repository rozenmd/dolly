import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useMatch, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { Bars3Icon, ChevronRightIcon, LinkIcon } from "@heroicons/react/16/solid";
import { setGoModels } from "./lib/opencode-go-models";
import {
  ArchiveBoxIcon,
  ArrowUturnLeftIcon,
  InboxArrowDownIcon,
  PencilSquareIcon,
  PlusIcon,
} from "@heroicons/react/24/outline";
import { PinIcon, Sidebar } from "./components/sidebar";
import { IssueProjectPicker, IssuesView, useIssueTracker } from "./components/issues";
import { parseEpicKey } from "./lib/issues";
import { IssueDetail } from "./components/issue-detail";
import { EpicDetail } from "./components/epic-detail";
import { Composer, Conversation } from "./components/conversation";
import { IconButton, Input, Modal, RepoBadge } from "./components/ui";
import { TitleEditor, useTitleEdit } from "./components/title-editor";
import { ChatGPTLogin } from "./components/chatgpt-login";
import { GitHubSetup, GitHubSignIn } from "./components/github";
import { GetStarted } from "./components/get-started";
import { NewSessionComposer } from "./components/new-session";
import { SessionImagePreview } from "./components/image-preview";
import {
  DEFAULT_EFFORT,
  ModelControl,
  normalizeEffort,
  type Speed,
} from "./components/model-select";
import type { WorkerChange } from "./lib/worker-settings";
import { AnthropicConnection } from "./components/anthropic";
import {
  authState,
  chatgptLogin,
  type AuthState,
  liveFromSnapshot,
  queueFromSnapshot,
  historyPage,
  promptIndex,
  readSessions,
  readSessionCache,
  isListVersion,
  sessionRow,
  request,
  SESSION_UNAVAILABLE,
  sessionsPage,
  RequestError,
  authRevoked,
  sessionRevoked,
  SavedSession,
  SessionRenameResult,
  SessionUpdateResult,
  Snapshot,
  turnsFromSnapshot,
  sessionBody,
  anthropicStatus,
  opencodeGoStatus,
  defaultModel,
  type DefaultModel,
} from "./lib/api";
import { ago } from "./lib/time";
import { authNotice, onBuildChanged, onSignedOut } from "./lib/auth-state";
import { AuthBanner } from "./components/auth-banner";
import { sessionsAction, watchSession, type SessionsMessage } from "./lib/session-stream";
import { extendTranscript, prependHistory } from "./lib/transcript-history";
import { indexedMarks, type RailMark } from "./lib/turn-rail";
import { attachmentsBody, type Attachment } from "./lib/images";
import { pendingSends, type Sending } from "./lib/pending-sends";
import { canonicalSessionId } from "./lib/session-id";
import { sessionList } from "./lib/session-list";
import {
  mergeStartupList,
  nextSelection,
  readOpenSession,
  rememberOpenSession,
  watchSessionList,
  type ListFailure,
} from "./lib/session-loading";
import { lastPrompted } from "./lib/sidebar-order";
import { automated, rootSession, sessionThreads, sidebarSessions } from "./lib/session-threads";
import { SessionSummaryCard, SessionSummaryToggle } from "./components/session-summary";
import { useSessionSummary } from "./lib/session-summary";
import { usePhone } from "./components/threads";
import { workspaceMain, workspaceOf, workspaceRows, workspaceTabs } from "./lib/workspaces";

/** A queued message taken back into the composer, as the owner typed it (unredacted). */
const QueuedEdit = Schema.fromJsonString(Schema.Struct({ content: Schema.String }));

const cacheStorageKey = "dolly.sessions.cache.v2";
const legacyRowsKey = "dolly.sessions.cache.v1";
const legacyVersionKey = "dolly.sessions.version.v1";

// A versioned snapshot starts with exactly the Active response, in server order. All remaining
// rows are other scopes. Only the server knows membership (a work session can look like a review).
type ActiveProof = { version: number; activeCount: number };

const decodeUpdate = Schema.decodeUnknownSync(Schema.fromJsonString(SessionUpdateResult));
const decodeRename = Schema.decodeUnknownSync(Schema.fromJsonString(SessionRenameResult));

/** Model settings the composer can change on a session; each applies from the next request. */
type SessionChange = {
  model?: string;
  thinkingLevel?: string;
  speed?: Speed;
  autoFallback?: boolean;
} & WorkerChange;

/** The model settings new sessions start with. */
type DefaultSettings = Required<Omit<SessionChange, keyof WorkerChange>>;

type ListScope = "archived" | "reviews" | "pinned";

const WORKER_FIELDS = [
  "workerModel",
  "workerThinkingLevel",
  "workerSpeed",
  "workerAutoFallback",
] as const;

export function WorkspaceApp() {
  const [auth, setAuth] = useState<AuthState | null>(null);
  const [authError, setAuthError] = useState("");
  // A build answering this page that is not the one it loaded from: the fix is a reload.
  const [buildChanged, setBuildChanged] = useState(false);
  // This browser's sign-in was revoked elsewhere, and `/api/auth` confirmed it is gone.
  const [signedOut, setSignedOut] = useState(false);
  const rechecking = useRef(false);
  const [setupError, setSetupError] = useState("");
  const [sessions, setSessions] = useState<readonly SavedSession[]>([]);
  const sessionListRef = useRef(sessions);
  /** The server list version the held sessions describe; absent until a list has been received. */
  const sessionVersionRef = useRef<number | undefined>(undefined);
  // Unlike the feed cursor, this is cleared when a local edit changes the held Active body.
  const activeProof = useRef<ActiveProof | undefined>(undefined);
  /** Only the first successful list replaces the browser cache; later responses merge scopes. */
  const listReady = useRef(false);
  // Archived and review rows load on demand; their ETags share the global version but not the
  // active scope's in-flight refresh or its cached cache key.
  const scopeVersions = useRef(new Map<ListScope, number | undefined>());
  const scopeRequests = useRef(new Set<ListScope>());
  const staleScopes = useRef(new Set<ListScope>());
  const archivedIds = useRef<Set<string>>(new Set());
  const reviewIds = useRef<Set<string>>(new Set());
  const pinnedIds = useRef<Set<string>>(new Set());
  const activeIds = useRef<Set<string>>(new Set());
  const visibleScope = useRef<"active" | "archived">("active");
  const [archivedCount, setArchivedCount] = useState(0);

  // Titles saving now, by session: shown over the list until the server answers, never cached.
  const [pendingTitles, setPendingTitles] = useState<
    Readonly<Record<string, { title: string; attempt: number }>>
  >({});

  const renameAttempts = useRef(0);
  // The latest settings edit of each session field (`<session>:<field>`), so a failed edit rolls
  // back only the fields no newer edit has changed since.
  const settingEdits = useRef(new Map<string, number>());
  const settingEditCount = useRef(0);
  const [sessionsReady, setSessionsReady] = useState(false);
  const [listFailure, setListFailure] = useState<ListFailure>();
  const listWatcher = useRef<ReturnType<typeof watchSessionList>>(undefined);
  // A session reopened from cache is provisional until the list confirms it.
  const [remembered, setRemembered] = useState("");
  const startupPrompted = useRef(false);
  // The session the URL names: /workspace/<workspaceId>/session/<sessionId>, or /session/<sessionId>.
  const params = useParams({ strict: false });
  // A deep link typed in another case is the same session: normalise before it becomes selection
  // state, so the sidebar row, the API and the address all agree on one id.
  const routed = canonicalSessionId(params.sessionId ?? "");
  // Undefined leaves the root undecided; an explicit choice (including nothing) wins over cache.
  const [chosen, setChosen] = useState<string | undefined>(routed || undefined);
  const [snapshot, setSnapshot] = useState<typeof Snapshot.Type | null>(null);
  const [mobileOpen, setMobileOpen] = useState(false);
  // The feed has its own URL, /feed, so it survives reloads and can be linked to. Read from the
  // route match, not the location, so it changes in step with `params` on back/forward.
  const feed = Boolean(useMatch({ from: "/_app/feed", shouldThrow: false }));
  // The Issues page has its own URL too, so the workspace behind it neither renders nor takes it.
  const issuesOpen = Boolean(useMatch({ from: "/_app/issues/", shouldThrow: false }));
  const issueMatch = useMatch({ from: "/_app/issues/$key", shouldThrow: false });
  const issueOpen = Boolean(issueMatch);
  const issueKey = issueMatch?.params.key ?? "";
  const issuesSearch = useSearch({ from: "/_app/issues/", shouldThrow: false });
  const issueSearch = useSearch({ from: "/_app/issues/$key", shouldThrow: false });
  const issuesArea = issuesOpen || issueOpen;
  const atRoot = !feed && !issuesArea && !routed && !params.workspaceId;

  const selected = nextSelection(
    sessionsReady ? sessions : undefined,
    chosen ?? (routed || undefined),
    remembered,
    atRoot,
  );

  // The open session now, for work that resumes after a request (an archive's fallback).
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const [modal, setModal] = useState<"chatgpt" | "new" | "import" | null>(null);
  // The workspace a new session joins; undefined starts a new workspace.
  const [joining, setJoining] = useState<string>();
  // The new session dialog opens as "New orchestrator" from the sidebar's Orchestrators section.
  const [newOrchestrator, setNewOrchestrator] = useState(false);
  const navigate = useNavigate();
  const [chatgpt, setChatGPT] = useState<boolean | null>(null);
  const [anthropic, setAnthropic] = useState(false);
  // An OpenCode Go key (saved in Settings > Models) is a connected model too.
  const [opencodeGo, setOpenCodeGo] = useState(false);
  const otherModel = anthropic || opencodeGo;
  const [defaults, setDefaults] = useState<DefaultModel | null>(null);
  const [showClaude, setShowClaude] = useState(false);
  const [error, setError] = useState("");
  const [streamError, setStreamError] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState(false);
  // Prompts sent and not yet in the conversation's own view, oldest first: the composer clears at
  // once, and each leaves when its entry (or the running turn's queue) shows it.
  const [sendingPrompts, setSendingPrompts] = useState<readonly Sending[]>([]);
  // Sends leave one at a time, so two prompts the owner submits in a row keep their order.
  const sendOrder = useRef<Promise<unknown>>(Promise.resolve());
  const [loading, setLoading] = useState(false);
  // The `before` an older-history request is in flight for, so one scroll asks once.
  const [olderThrough, setOlderThrough] = useState<number>();
  const [olderError, setOlderError] = useState("");

  // Rail marks for the prompts at or before `through`, so the rail reaches turns not loaded yet.
  const [railIndex, setRailIndex] = useState<{
    session: string;
    through: number;
    marks: readonly RailMark[];
  }>();

  const indexing = useRef<string>(undefined);
  const before = snapshot?.before;
  const connected = Boolean(auth?.user);
  // The drawer's badge is only visible once it is open; a closed phone sidebar costs no counts.
  const phone = usePhone();
  // The tracker's switch, projects and `needs you` count: what the sidebar link and badge need.
  const tracker = useIssueTracker(connected, !phone || mobileOpen);
  const [issuesRefresh, setIssuesRefresh] = useState(0);
  const issuesSearchProject = issuesSearch?.project ?? issueSearch?.project;

  const issuesProject =
    issuesSearchProject && tracker.projects.some((project) => project.code === issuesSearchProject)
      ? issuesSearchProject
      : "";
  // Visiting the Issues page refreshes the count once, as the page's own rows load.

  const visitedIssues = useRef(issuesArea);

  useEffect(() => {
    if (issuesArea && !visitedIssues.current) tracker.reload();

    visitedIssues.current = issuesArea;
  }, [issuesArea, tracker.reload]);

  const shownTitle = (item: { id: string; title: string }) =>
    pendingTitles[item.id]?.title ?? item.title;

  const session = connected ? sessions.find((item) => item.id === selected) : undefined;
  const summary = useSessionSummary();
  const summaryShown = Boolean(session && !feed && !issuesArea && summary.open);
  // A thread opened beside the conversation, in the summary card, as { in: session, id: thread }.
  const [peek, setPeek] = useState<{ in: string; id: string }>();
  const peeking = summaryShown && !phone && peek?.in === selected ? peek.id : undefined;
  const running = Boolean(snapshot && liveFromSnapshot(snapshot)?.run);
  const turns = snapshot ? turnsFromSnapshot(snapshot) : [];
  const queue = snapshot ? queueFromSnapshot(snapshot) : [];
  // Steers show in the conversation as they wait; the composer's queue holds the next turn's messages.
  const steering = queue.filter((item) => item.steering);
  const queued = queue.filter((item) => !item.steering);
  // Prompts the composer has cleared for: shown at the end of the conversation until their own
  // entries arrive, which is what removes them (pending-sends.ts).
  const sending = pendingSends(sendingPrompts, selected, turns, queue);
  // What the conversation shows now, for work that resumes after a request (a failed send).
  const latestTranscript = useRef({ turns, queue });
  latestTranscript.current = { turns, queue };
  // The pending sends as the reconciliation last left them: a stored send knows which entries
  // earlier sends already took (`after`), which the closure that sent it does not.
  const latestSends = useRef(sendingPrompts);
  latestSends.current = sendingPrompts;

  const selectedRunning = Boolean(snapshot && running);

  const rows = useMemo(
    () =>
      connected
        ? sessions.map((item) => ({
            id: item.id,
            title: shownTitle(item) || "Untitled session",
            repository: item.repository,
            updatedAt: item.updatedAt,
            promptedAt: item.promptedAt,
            archived: item.archived,
            pinnedAt: item.pinnedAt,
            // The open session streams live state; others rely on the polled list.
            running: item.id === selected ? selectedRunning : Boolean(item.running),
            pullRequest: item.pullRequest,
            attention: item.attention,
            activity: item.activity,
            automationRun: item.automationRun?.name,
            parentId: item.parentId,
            sidebarParentId: item.sidebarParentId,
            kept: item.kept,
            automation: item.automation,
            workspaceId: item.workspaceId,
            createdAt: item.createdAt,
            chief: item.chief,
            orchestrator: item.orchestrator,
          }))
        : [],
    [connected, sessions, pendingTitles, selected, selectedRunning],
  );

  const workspace = session ? workspaceOf(sessions, session.id) : "";

  // One row per workspace; spawned sessions live with their parent. A workspace of only automatic
  // reviews is left out unless open; writable work started in one keeps it (lib/session-threads).
  // A pinned one stays too: the owner asked to keep it in sight.
  const sidebarRows = useMemo(
    () =>
      workspaceRows(rows).filter(
        (row) => row.id === workspace || Boolean(row.pinnedAt) || !row.sessions.every(automated),
      ),
    [rows, workspace],
  );

  const tabs = workspace ? workspaceTabs(rows, workspace) : [];
  const workspaceRow = sidebarRows.find((row) => row.id === workspace);

  const parent = session?.parentId
    ? sessions.find((item) => item.id === session.parentId)
    : undefined;

  // Renaming the open session from the header; `renaming` is the session the editor opened on.
  const renaming = useRef("");
  const headerRenameButton = useRef<HTMLButtonElement>(null);

  const headerRename = useTitleEdit(
    (title) => renameSession(renaming.current, title),
    headerRenameButton,
  );

  // Opening another session leaves an open rename behind.
  const headerEditing = session?.id === renaming.current ? headerRename.editing : null;

  async function loadAuth() {
    setAuthError("");

    try {
      const state = await authState();

      setAuth(state);

      // This page's first call can be the one a sign-out elsewhere meets: the answer carries the
      // contract's code, so the gate it leads to says why rather than looking like a fresh sign-out.
      // Nothing retries here, and nothing reloads: the notice waits for the reader's click.
      if (authRevoked(state)) setSignedOut(true);
    } catch (cause) {
      // A page loaded with a sign-in that was revoked elsewhere: the gate says so instead of
      // reading as an outage, and the notice is the same one a live revocation shows.
      if (cause instanceof Error && sessionRevoked(cause)) setSignedOut(true);

      setAuthError(cause instanceof Error ? cause.message : "Could not reach dolly.");
    }
  }

  // A later answer carries a different build than the one this page loaded from: the deploy it is
  // a version behind is the reason a reload is offered, rather than the page reading two servers.
  useEffect(() => onBuildChanged(() => setBuildChanged(true)), []);

  /**
   * One re-read of `/api/auth` for any sign that this browser's sign-in was revoked: a 401 carrying
   * `code: "session_revoked"`, a socket closed 4001, or the sessions feed's revoked frame. An answer
   * that still names a user keeps today's behaviour — another tab may have signed in again — and one
   * that does not shows the gate with the reason. A re-read already in flight absorbs the rest.
   */
  useEffect(
    () =>
      onSignedOut(() => {
        if (rechecking.current) return;

        rechecking.current = true;

        const done = () => {
          rechecking.current = false;
        };

        authState().then(
          (next) => {
            done();
            setAuth(next);

            if (!next.user) setSignedOut(true);
          },
          (cause) => {
            done();

            // `/api/auth` refusing with a revoked 401 is the same answer as an empty user; an
            // outage or an older server says nothing about the sign-in, so the page stays as it was.
            if (cause instanceof Error && sessionRevoked(cause)) {
              setAuth((held) => held && { ...held, user: null });
              setSignedOut(true);
            }
          },
        );
      }),
    [],
  );

  useEffect(() => {
    // GitHub App setup returns here, with an error in the query when it failed.
    const url = new URL(window.location.href);
    const failed = url.searchParams.get("github");

    if (failed !== null) {
      setSetupError(failed);
      url.searchParams.delete("github");
      window.history.replaceState(null, "", url);
    }

    try {
      const serialized = localStorage.getItem(cacheStorageKey);
      const entry = serialized === null ? undefined : readSessionCache(serialized);
      // The two v1 keys could come from different writes or tabs. Keep only their provisional UI.
      const cached = entry?.rows ?? readSessions(localStorage.getItem(legacyRowsKey) ?? "[]");
      activeProof.current = entry?.proof;
      sessionVersionRef.current = entry?.proof?.version;

      sessionListRef.current = cached;
      setSessions(cached);
      // A cache written before scopes existed holds every scope. Seed the IDs too, so a later
      // active refresh does not treat its old active rows as another scope's rows.
      const count = entry?.proof?.activeCount;
      const other = count === undefined ? cached : cached.slice(count);

      const active =
        count === undefined
          ? cached.filter((item) => !item.archived && item.automation !== "review")
          : cached.slice(0, count);

      activeIds.current = new Set(active.map((row) => row.id));
      archivedIds.current = new Set(
        other
          .filter((item) => item.archived && item.automation !== "review")
          .map((item) => item.id),
      );
      reviewIds.current = new Set(
        other.filter((item) => item.automation === "review").map((item) => item.id),
      );
      pinnedIds.current = new Set(
        other
          .filter((item) => item.automation === "review" && item.pinnedAt && !item.archived)
          .map((item) => item.id),
      );

      if (atRoot) {
        const last = readOpenSession();

        if (cached.some((item) => item.id === last)) setRemembered(last);
      }

      localStorage.removeItem(legacyVersionKey);

      if (serialized !== null && (!entry || entry.invalidVersion))
        localStorage.removeItem(cacheStorageKey);
    } catch {
      setNotice("Browser storage is unavailable. Sessions will be loaded from the server.");
    }

    void loadAuth();
  }, []);

  const openId = session?.id;

  useEffect(() => {
    if (openId && !feed && !issuesArea) rememberOpenSession(openId);
  }, [openId, feed]);

  useEffect(() => {
    if (!connected) return;
    let active = true;

    // Providers can be slow or unavailable; neither holds up the session list.
    void Promise.all([
      chatgptLogin().catch(() => null),
      anthropicStatus().catch(() => ({ connected: false })),
      opencodeGoStatus().catch(() => ({ connected: false })),
    ]).then(([status, claude, go]) => {
      if (!active) return;
      setChatGPT(status?.state === "connected");
      setAnthropic(claude.connected);
      setOpenCodeGo(go.connected);
      setGoModels(go);
    });

    return () => {
      active = false;
    };
  }, [connected]);

  useEffect(() => {
    if (!connected || !sessionsReady || chatgpt === null || startupPrompted.current) return;
    startupPrompted.current = true;

    // Never replace a dialog the user opened while startup was in flight.
    setModal(
      (current) =>
        current ?? (!chatgpt && !otherModel ? "chatgpt" : sessions.length ? null : "new"),
    );
  }, [connected, sessionsReady, chatgpt, otherModel, sessions.length]);

  useEffect(() => {
    if (!connected) return;

    const list = watchSessionList(
      async (signal) => {
        const before = sessionListRef.current;
        const requested = sessionVersionRef.current;
        const page = await sessionsPage("active", activeProof.current?.version, signal);

        if (signal.aborted || listWatcher.current?.isRefused()) return;

        // sessionsPage verified the 304 against what we offered. A transcript update or
        // optimistic edit since dispatch can still have invalidated that exact Active body.
        if (page.notModified && !activeProof.current) {
          listWatcher.current?.changed(); // No proof: coalesce one unconditional catch-up.

          return;
        }

        const held = sessionVersionRef.current;
        // A slower read cannot roll back a delta or a more recent on-demand scope body.
        const latest = latestListVersion();

        if (
          (page.version !== undefined && page.version < latest) ||
          (page.version === undefined && held !== requested)
        ) {
          if (!listReady.current || latest > (held ?? -1)) listWatcher.current?.changed(latest);

          return;
        }

        const startup = !listReady.current;
        listReady.current = true;

        if (!page.notModified) {
          const ids = new Set(page.sessions.map((item) => item.id));

          // Cache hydration seeds ownership guesses. Drop only unconfirmed guesses on the
          // first full read: Archived/Reviews/Pinned may have finished before Active.
          if (startup) {
            if (!scopeVersions.current.has("archived")) archivedIds.current.clear();

            if (!scopeVersions.current.has("reviews")) reviewIds.current.clear();

            if (!scopeVersions.current.has("pinned")) pinnedIds.current.clear();
          }

          const stillOwned = (id: string) =>
            archivedIds.current.has(id) || reviewIds.current.has(id) || pinnedIds.current.has(id);

          updateSessions(
            (current) => {
              const fresh = [
                ...page.sessions,
                ...current.filter(
                  (row) =>
                    !ids.has(row.id) &&
                    (stillOwned(row.id) || (!startup && !activeIds.current.has(row.id))),
                ),
              ];

              // Local sends/edits made while reading survive. But a newer server body already
              // subsumes every delta since dispatch: never overlay those older server fields.
              return current !== before && held === requested
                ? mergeStartupList(
                    before,
                    current.filter((row) => !stillOwned(row.id)),
                    fresh,
                  )
                : fresh;
            },
            (next) =>
              isListVersion(page.version) &&
              page.sessions.every((row, index) => next[index] === row) &&
              next.slice(page.sessions.length).every((row) => stillOwned(row.id))
                ? { version: page.version, activeCount: page.sessions.length }
                : undefined,
          );

          activeIds.current = ids;

          for (const id of ids) {
            archivedIds.current.delete(id);
            reviewIds.current.delete(id);
            pinnedIds.current.delete(id);
          }
        }

        setArchivedCount(page.counts.archived);
        sessionVersionRef.current = page.version;

        if (!page.notModified && (startup || held !== page.version || held === undefined))
          revalidateScopes();

        if (visibleScope.current === "archived") void loadScope("archived");

        // An Active 304 confirms the prefix, not yesterday's pinned reviews in the cache tail.
        if (page.pinned > 0 || pinnedIds.current.size > 0 || staleScopes.current.has("pinned"))
          void loadScope("pinned");

        setListFailure(undefined);

        if (startup) {
          const wanted = selectedRef.current || routed;

          setSessionsReady(true);

          if (wanted && !sessionListRef.current.some((row) => row.id === wanted)) {
            // The row lives in a scope the active list deliberately omits, or in no loaded scope:
            // load it directly rather than making the URL wait for Archived/Reviews to be opened.
            void loadRow(wanted);
            void loadScope("archived");
            void loadScope("reviews");
          }
        }
      },
      setListFailure,
      (message?: SessionsMessage) => {
        // The cache still needs its startup read (including counts and membership).
        const action = sessionsAction(
          listReady.current ? sessionVersionRef.current : undefined,
          message,
        );

        if (!message || action === "ignore" || action === "refresh") return action;

        const rows = new Map(message.rows?.map((row) => [row.id, row]));
        const changes = action === "apply-rows" ? message.activities : message.sessions;
        const activity = new Map(changes?.map((change) => [change.id, change.activity]));
        updateSessions(
          (current) => {
            let edited = false;
            let reorder = false;

            const next = current.map((row) => {
              const replacement = rows.get(row.id);

              if (!replacement && !activity.has(row.id)) return row;

              // An overlapping scope can have already read a future body for this row.
              if (
                (archivedIds.current.has(row.id) &&
                  scopeAlreadyCovers("archived", message.version)) ||
                (reviewIds.current.has(row.id) && scopeAlreadyCovers("reviews", message.version)) ||
                (pinnedIds.current.has(row.id) && scopeAlreadyCovers("pinned", message.version))
              )
                return row;
              edited = true;

              const next = replacement
                ? { ...replacement, sidebarParentId: row.sidebarParentId }
                : row;

              reorder ||= next.updatedAt !== row.updatedAt;

              return activity.has(row.id) ? { ...next, activity: activity.get(row.id) } : next;
            });

            if (reorder) {
              // advanceScopes reorders the server's Active body when a replacement moves a row.
              const count = activeProof.current?.activeCount ?? next.length;

              const active = next
                .slice(0, count)
                .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));

              return [...active, ...next.slice(count)];
            }

            return edited ? next : current;
          },
          () =>
            activeProof.current &&
            activeProof.current.version === message.previous &&
            isListVersion(message.version)
              ? { ...activeProof.current, version: message.version }
              : undefined,
        );

        for (const [scope, version] of scopeVersions.current) {
          if (version === message.previous) scopeVersions.current.set(scope, message.version);
        }

        sessionVersionRef.current = message.version;

        return action;
      },
      () => (listReady.current ? sessionVersionRef.current : undefined),
    );

    listWatcher.current = list;

    return () => {
      listWatcher.current = undefined;
      list.stop();
    };
  }, [connected]);

  useEffect(() => {
    if (!connected || !session) {
      setSnapshot(null);

      return;
    }

    setSnapshot(null);
    setLoading(true);
    setStreamError("");
    setOlderThrough(undefined);
    setOlderError("");

    return watchSession(
      selected,
      (value) => {
        setSnapshot((held) => extendTranscript(held, value));
        setStreamError("");
        setLoading(false);

        // Keeps the row's activity time current; the sidebar's order follows promptedAt instead,
        // which schedules, CI wakes and workers' reports in this stream never move.
        const updatedAt = turnsFromSnapshot(value).reduce(
          (latest, turn) => Math.max(latest, turn.prompt?.at ?? 0),
          0,
        );

        updateSessions((current) => {
          if (!current.some((item) => item.id === selected && updatedAt > item.updatedAt))
            return current;

          return current.map((item) =>
            item.id === selected
              ? { ...item, updatedAt: Math.max(updatedAt, item.updatedAt) }
              : item,
          );
        });
      },
      (message) => {
        setStreamError(message);
        setLoading(false);
      },
    );
  }, [selected, connected, session?.id]);

  // Opening a session sees what needed the owner there (the server's attention.ts), for every tab
  // and device: the dot goes at once, and the server keeps it gone. Its workers keep their own.
  const attentionAt = session?.attention?.at;

  useEffect(() => {
    if (!connected || feed || issuesArea || !selected || attentionAt === undefined) return;

    updateSessions((current) =>
      current.map((item) => {
        if (item.id !== selected || !item.attention) return item;
        const { attention: _seen, ...rest } = item;

        return rest;
      }),
    );
    // The time of the attention shown, not now: a newer one the list hasn't fetched yet stays.
    request(
      `/sessions/${encodeURIComponent(selected)}`,
      { seen: attentionAt },
      undefined,
      "PUT",
    ).catch(() => undefined);
  }, [selected, connected, feed, issuesArea, attentionAt]);

  function save(next: readonly SavedSession[]) {
    updateSessions(() => next);
  }

  /** Merge one on-demand scope into the shared list, replacing only rows it still owns. */
  function mergeScope(scope: ListScope, rows: readonly SavedSession[]) {
    const ids = new Set(rows.map((row) => row.id));

    let previous = pinnedIds.current;

    if (scope === "archived") previous = archivedIds.current;

    if (scope === "reviews") previous = reviewIds.current;

    // A row another scope currently owns (a just-restored Active session, say) must not be
    // deleted by a slower response for the scope it left.
    const ownedElsewhere = (id: string) =>
      activeIds.current.has(id) ||
      (scope !== "archived" && archivedIds.current.has(id)) ||
      (scope !== "reviews" && reviewIds.current.has(id)) ||
      (scope !== "pinned" && pinnedIds.current.has(id));

    const unpinnedReviews = new Set(
      scope === "pinned"
        ? [...previous].filter((id) => !ids.has(id) && reviewIds.current.has(id))
        : [],
    );

    updateSessions(
      (current) => [
        ...current
          .filter((row) => !ids.has(row.id) && (!previous.has(row.id) || ownedElsewhere(row.id)))
          .map((row) => {
            if (!unpinnedReviews.has(row.id)) return row;
            const { pinnedAt: _pinnedAt, ...rest } = row;

            return rest;
          }),
        ...rows,
      ],
      (next, current) => {
        const proof = activeProof.current;

        // Scope reads may append their own rows, but cannot certify a replacement or deletion
        // inside the Active prefix. Comparing immutable rows catches field and order changes.
        return proof && current.slice(0, proof.activeCount).every((row, i) => next[i] === row)
          ? proof
          : undefined;
      },
    );

    if (scope === "archived") {
      for (const id of ids) {
        activeIds.current.delete(id);
        reviewIds.current.delete(id);
      }

      archivedIds.current = ids;
    } else if (scope === "reviews") {
      for (const id of ids) {
        activeIds.current.delete(id);
        archivedIds.current.delete(id);
      }

      reviewIds.current = ids;
    } else {
      pinnedIds.current = ids;

      // A review that left Pinned but is still owned by Reviews needs its latest pin/archive
      // state from the server; keeping the old shared row would leave it stuck in Pinned.
      if (unpinnedReviews.size > 0) {
        if (scopeRequests.current.has("reviews")) {
          staleScopes.current.add("reviews");
        } else if (scopeVersions.current.has("reviews")) void loadScope("reviews", true);
        // A provisional cache tail alone must not load the entire Reviews scope at startup.
      }
    }
  }

  function scopeAlreadyCovers(scope: ListScope, version: number) {
    return (scopeVersions.current.get(scope) ?? -1) >= version;
  }

  function latestListVersion() {
    // Until confirmed, the cached validator is only an If-None-Match candidate: a reset
    // server can legitimately start lower. Concurrent server scope reads still fence it.
    return Math.max(
      listReady.current ? (sessionVersionRef.current ?? -1) : -1,
      ...Array.from(scopeVersions.current.values(), (v) => v ?? -1),
    );
  }

  /** Invalidate secondary scopes once the active read confirms a structural change. */
  function revalidateScopes() {
    for (const scope of ["archived", "reviews", "pinned"] as const) {
      if (
        (!scopeVersions.current.has(scope) && !scopeRequests.current.has(scope)) ||
        (sessionVersionRef.current !== undefined &&
          scopeVersions.current.get(scope) === sessionVersionRef.current)
      )
        continue;
      // Retain the validator for lazy revalidation, even when the scope isn't visible.
      staleScopes.current.add(scope);
    }
  }

  /** Load a scope the sidebar has not shown yet, once per version. A failed load retries later. */
  async function loadScope(scope: ListScope, force = false) {
    if (listWatcher.current?.isRefused() || scopeRequests.current.has(scope)) return;

    if (!force && scopeVersions.current.has(scope) && !staleScopes.current.has(scope)) return;

    scopeRequests.current.add(scope);
    staleScopes.current.delete(scope);
    const activeVersion = sessionVersionRef.current;
    let retry = false;

    try {
      const page = await sessionsPage(scope, scopeVersions.current.get(scope));

      if (listWatcher.current?.isRefused()) {
        // A sibling was refused while this read was in flight. Recovery still owes this
        // scope a conditional read; the discarded page confirmed nothing.
        staleScopes.current.add(scope);

        return;
      }

      const latest = latestListVersion();

      if (
        (page.version !== undefined && page.version < latest) ||
        (page.version === undefined &&
          (sessionVersionRef.current !== activeVersion || staleScopes.current.has(scope)))
      ) {
        // An already-loaded body advanced by the same delta needs no second read. A first
        // on-demand load may include previously unknown rows, so get their current bodies.
        retry =
          !scopeVersions.current.has(scope) ||
          scopeVersions.current.get(scope) !== latest ||
          staleScopes.current.has(scope);

        return;
      }

      staleScopes.current.delete(scope);
      scopeVersions.current.set(scope, page.version);
      setArchivedCount(page.counts.archived);

      if (!page.notModified) mergeScope(scope, page.sessions);
    } catch (cause) {
      staleScopes.current.add(scope);

      const refused = cause instanceof RequestError && [401, 403].includes(cause.status);

      if (refused) listWatcher.current?.refuse();

      // A hidden scope is an on-demand enrichment: failing it must not replace a usable list with
      // a sync error. If the owner is looking at it, say why it is empty; opening it retries.
      if (refused || visibleScope.current === scope)
        setListFailure({
          message: `Could not load ${scope} sessions: ${cause instanceof Error ? cause.message : "Server unavailable"}`,
          retrying: false,
        });
    } finally {
      scopeRequests.current.delete(scope);

      if (retry) void loadScope(scope, true);
    }
  }

  /** A URL that names an archived, review-only or not-yet-loaded session still opens it. */
  async function loadRow(id: string) {
    if (sessionListRef.current.some((row) => row.id === id)) return;

    try {
      const row = await sessionRow(id);

      if (row)
        updateSessions((current) =>
          current.some((item) => item.id === row.id) ? current : [...current, row],
        );
    } catch {
      // The open-session request reports its own error; a missing sidebar row must not hide it.
    }
  }

  function onScope(scope: "active" | "archived" | "search") {
    if (scope === "active") {
      visibleScope.current = "active";

      return;
    }

    if (scope === "archived") {
      visibleScope.current = "archived";
      void loadScope("archived");

      return;
    }

    // Search covers every scope, so matching archived and review rows need loading too.
    void loadScope("archived");
    void loadScope("reviews");
  }

  function updateSessions(
    update: (current: readonly SavedSession[]) => readonly SavedSession[],
    proof?: (
      next: readonly SavedSession[],
      current: readonly SavedSession[],
    ) => ActiveProof | undefined,
  ) {
    const current = sessionListRef.current;
    const next = update(current);

    if (!proof && next === current) return;
    const held = activeProof.current;
    // An ordinary local edit is provisional, never a new Active proof (even if it looks like
    // a review). A list response, a contiguous delta, or a disjoint scope read can supply one.
    activeProof.current = proof?.(next, current);

    if (current === next && held?.version === activeProof.current?.version) return;
    sessionListRef.current = next;
    setSessions(next);

    try {
      // One atomic value, not two writes that can tear across a quota failure or competing tabs.
      localStorage.setItem(cacheStorageKey, JSON.stringify({ rows: next, ...activeProof.current }));
      localStorage.removeItem(legacyRowsKey);
    } catch {
      activeProof.current = undefined;

      try {
        localStorage.removeItem(cacheStorageKey);
      } catch {
        // Storage may be inaccessible. Even the previous value is an intact body/version pair.
      }

      setNotice(
        "Could not cache the session list in this browser. Your sessions are still on the server.",
      );
    }
  }

  // Index the prompts before the window once per session, and again only if a reconnect leaves a gap
  // between what was indexed and what is held. Older pages loading never need it again.
  useEffect(() => {
    if (!connected || before === undefined) return;

    if (railIndex?.session === selected && railIndex.through >= before) return;

    if (indexing.current === selected) return;

    const id = selected;
    const through = before;
    indexing.current = id;

    promptIndex(id, through)
      .then((prompts) => setRailIndex({ session: id, through, marks: indexedMarks(prompts) }))
      // The rail still covers the loaded turns; reopening the session tries again.
      .catch(() => undefined)
      .finally(() => {
        if (indexing.current === id) indexing.current = undefined;
      });
  }, [connected, selected, before, railIndex]);

  /**
   * Fetches the page before the oldest held entry, as the reader scrolls back toward the first prompt, or
   * every page back to `until` (an entry ID), for the rail jumping to a turn not loaded yet.
   */
  async function loadOlder(until?: number) {
    const through = snapshot?.before;

    if (through === undefined || olderThrough === through) return;

    const id = selected;
    setOlderThrough(through);
    setOlderError("");

    try {
      let page = await historyPage(id, through);
      const entries = [...page.entries];

      while (until !== undefined && page.before !== undefined && page.before >= until) {
        page = await historyPage(id, page.before);
        entries.unshift(...page.entries);
      }

      page = page.before === undefined ? { entries } : { entries, before: page.before };

      // Entry IDs are unique per Dolly instance, so a page for another session never matches `before`.
      setSnapshot((held) => (held ? prependHistory(held, through, page) : held));
    } catch (cause) {
      setOlderError(cause instanceof Error ? cause.message : "Could not load earlier messages.");
    } finally {
      setOlderThrough((current) => (current === through ? undefined : current));
    }
  }

  /** Moves the address to `id`'s canonical URL, or the app root when nothing is open. */
  function route(id: string, list: readonly SavedSession[], replace: boolean) {
    if (!id) {
      if (routed || feed) void navigate({ to: "/", replace });

      return;
    }

    const workspace = workspaceOf(list, id);

    if (!feed && routed === id && params.workspaceId === workspace) return;

    void navigate({
      to: "/workspace/$workspaceId/session/$sessionId",
      params: { workspaceId: workspace, sessionId: id },
      replace,
    });
  }

  // Links, reloads and back/forward open the session the URL names.
  useEffect(() => {
    if (!routed) return;
    setChosen(routed);
  }, [routed]);

  // A send the conversation now shows is settled, and what it settled is never a later send's:
  // store the reconciled list back — pruned, and each remaining send's `after` moved past the
  // entry an earlier send of the same words claimed.
  useEffect(() => {
    const held = sendingPrompts.filter((item) => item.session === selected);

    const unchanged =
      held.length === sending.length &&
      held.every(
        (item, index) =>
          item.requestId === sending[index]?.requestId &&
          item.after === sending[index]?.after &&
          item.acked === sending[index]?.acked &&
          item.submissionId === sending[index]?.submissionId,
      );

    if (unchanged) return;

    setSendingPrompts([...sendingPrompts.filter((item) => item.session !== selected), ...sending]);
  }, [sendingPrompts, sending, selected]);

  // Keeps the address on the open session's canonical URL: a bare /session/<id> link, the root
  // after a session is chosen for you, or a workspace that is not the session's root.
  useEffect(() => {
    // Do not turn a provisional cache choice into an explicit session URL before revalidation.
    if (chosen === undefined && !sessionsReady) return;

    // The URL moved first (a link or back/forward); the effect above catches the selection up.
    if (routed && routed !== selected) return;

    // The feed keeps its own URL while a session stays selected behind it.
    if (feed) return;

    // The Issues page keeps its URL too; the workspace does not render behind it.
    if (issuesArea) return;

    if (!selected || !sessions.some((item) => item.id === selected)) return;

    // A workspace link waits for the effect below to open that workspace.
    if (!routed && params.workspaceId && workspaceOf(sessions, selected) !== params.workspaceId)
      return;
    route(selected, sessions, true);
  }, [routed, params.workspaceId, selected, sessions, feed, chosen, sessionsReady]);

  // A workspace link (/workspace/<id>) opens the session that started it.
  useEffect(() => {
    if (routed || !params.workspaceId) return;
    const main = workspaceMain(sessions, params.workspaceId);

    if (main) setChosen(main.id);
  }, [routed, params.workspaceId, sessions]);

  // An automatic review that shares a workspace with writable work is absent from Active. A
  // workspace URL should still show its review tab, whether it came from the sidebar or a link.
  useEffect(() => {
    if (!params.workspaceId || !sessionsReady) return;

    void loadRow(params.workspaceId);
  }, [params.workspaceId, sessionsReady]);

  // A workspace-only link can name a workspace whose tabs are all archived or reviews. Active did
  // not carry them, so fetch the small missing scopes before leaving the route empty.
  useEffect(() => {
    if (routed || !params.workspaceId || !sessionsReady) return;

    if (workspaceMain(sessions, params.workspaceId)) return;

    if (!scopeVersions.current.has("archived")) {
      void loadScope("archived");

      return;
    }

    if (!scopeVersions.current.has("reviews")) void loadScope("reviews");
  }, [routed, params.workspaceId, sessions, sessionsReady]);

  function openWorkspace(id: string) {
    const main = workspaceMain(sessions, id);

    if (main) {
      // Active does not carry an automatic review that shares this workspace with writable work,
      // but the workspace still needs its review tab. The root row is the workspace id.
      void loadRow(id);
      select(main.id);

      return;
    }

    void loadRow(id).then(() => {
      const loaded = sessionListRef.current;
      const root = workspaceMain(loaded, id);

      if (root) select(root.id, loaded);
    });
  }

  /**
   * A thread opens beside the conversation, in the summary card; a phone, with no room beside it,
   * opens it as its own page.
   */
  function openThread(id: string) {
    if (phone) {
      select(id);

      return;
    }

    setPeek({ in: selected, id });
    summary.setOpen(true);
  }

  function select(id: string, list = sessions) {
    setChosen(id);
    route(id, list, false);
    setMobileOpen(false);
    setError("");
    setStreamError("");
  }

  async function toggleArchive(id: string) {
    const target = sessions.find((item) => item.id === id);

    if (!target) return;

    try {
      await request(
        `/sessions/${encodeURIComponent(id)}`,
        { archived: !target.archived },
        undefined,
        "PUT",
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not sync archive state.");

      return;
    }

    updateSessions((current) =>
      current.map((item) => (item.id === id ? { ...item, archived: !target.archived } : item)),
    );

    // Only if it is still open: the owner may have moved on while the request was pending.
    if (!target.archived && selectedRef.current === id) selectAfterArchive([id]);
  }

  /** After archiving the open session, stay in its workspace if any of it is left. */
  function selectAfterArchive(archived: readonly string[]) {
    const left = sessions.filter((item) => !archived.includes(item.id));

    // Like the global fallback, never land on an automatic review.
    const sibling = workspaceTabs(left, workspaceOf(sessions, selected)).find(
      (item) => !item.archived && !automated(item),
    );

    select(
      sibling?.id ||
        lastPrompted(sessionList(sidebarSessions(left), "", Date.now()).active)?.id ||
        "",
    );
  }

  /** Archives every session in a workspace, or restores them all. */
  async function toggleArchiveWorkspace(id: string) {
    const row = sidebarRows.find((item) => item.id === id);

    if (!row) return;
    const archived = !row.archived;
    const changed = row.sessions.filter((item) => Boolean(item.archived) !== archived);

    try {
      await Promise.all(
        changed.map((item) =>
          request(`/sessions/${encodeURIComponent(item.id)}`, { archived }, undefined, "PUT"),
        ),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not sync archive state.");

      return;
    }

    const ids = changed.map((item) => item.id);
    updateSessions((current) =>
      current.map((item) => (ids.includes(item.id) ? { ...item, archived } : item)),
    );

    if (archived && workspaceOf(sessions, selected) === id)
      selectAfterArchive(row.sessions.map((item) => item.id));
  }

  /**
   * Pins a workspace by its main session, or unpins it by every tab that holds a pin, so it
   * leaves Pinned whichever session was pinned.
   */
  async function togglePinWorkspace(id: string) {
    const row = sidebarRows.find((item) => item.id === id);

    if (!row) return;
    const pinned = !row.pinnedAt;

    const changed = pinned
      ? row.sessions.filter((item) => item.id === row.main)
      : row.sessions.filter((item) => item.pinnedAt);

    // The server's pin times, so Pinned orders the same here as on every other device.
    const pinTimes = new Map<string, number>();

    try {
      await Promise.all(
        changed.map(async (item) => {
          const response = decodeUpdate(
            await request(`/sessions/${encodeURIComponent(item.id)}`, { pinned }, undefined, "PUT"),
          );

          if (response.pinnedAt) pinTimes.set(item.id, response.pinnedAt);
        }),
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update the sidebar.");

      return;
    }

    const ids = changed.map((item) => item.id);

    updateSessions((current) =>
      current.map((item) => {
        if (!ids.includes(item.id)) return item;

        if (pinned)
          return { ...item, pinnedAt: pinTimes.get(item.id) ?? item.pinnedAt ?? Date.now() };
        const { pinnedAt: _unpinned, ...rest } = item;

        return rest;
      }),
    );
  }

  /** Keeping a spawned session makes it a tab of its workspace. */
  async function toggleKept(id: string) {
    const target = sessions.find((item) => item.id === id);

    if (!target?.parentId) return;
    const kept = !target.kept;

    try {
      await request(`/sessions/${encodeURIComponent(id)}`, { kept }, undefined, "PUT");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not update the sidebar.");

      return;
    }

    updateSessions((current) => current.map((item) => (item.id === id ? { ...item, kept } : item)));
  }

  /**
   * Renames a session: the new title shows at once and goes away if the server refuses it.
   * Resolves to the refusal for the editor to show inline, or undefined once saved or superseded.
   */
  async function renameSession(id: string, title: string) {
    const confirmed = sessionListRef.current.find((item) => item.id === id)?.title;

    if (confirmed === undefined) return "Session not found";

    // Shown trimmed, as the server saves it; the server alone decides what is allowed.
    const shown = title.trim();
    const attempt = ++renameAttempts.current;

    // Shown from memory only: the cached list (localStorage) gets the server's redacted title.
    setPendingTitles((current) => ({ ...current, [id]: { title: shown, attempt } }));

    // Only the latest rename of a session settles what it shows; an earlier one just saves.
    const settle = () =>
      setPendingTitles((current) => {
        if (current[id]?.attempt !== attempt) return current;
        const { [id]: _settled, ...rest } = current;

        return rest;
      });

    try {
      const saved = decodeRename(
        await request(`/sessions/${encodeURIComponent(id)}/title`, { title }, undefined, "PUT"),
      );

      // The saved title can differ, with a secret redacted.
      updateSessions((current) =>
        current.map((item) => (item.id === id ? { ...item, title: saved.title } : item)),
      );
      settle();

      return undefined;
    } catch (cause) {
      // Back to whatever the server last confirmed, never to another pending draft.
      settle();

      return cause instanceof Error ? cause.message : "Could not rename the session.";
    }
  }

  /** A workspace row is named after its main session, so renaming the row renames that. */
  function renameWorkspace(id: string, title: string) {
    const row = sidebarRows.find((item) => item.id === id);

    return row ? renameSession(row.main, title) : Promise.resolve("Workspace not found");
  }

  // What new sessions start with; also what "Reset to default" returns a session to.
  useEffect(() => {
    if (chatgpt === null) return;
    let active = true;
    defaultModel().then(
      (value) => {
        if (active) setDefaults(value);
      },
      () => {},
    );

    return () => {
      active = false;
    };
  }, [chatgpt, anthropic, opencodeGo]);

  /** Changes the open session's model settings; they apply from the next model request. */
  async function configure(settings: SessionChange) {
    const id = selected;
    const previous = sessions.find((item) => item.id === id);

    if (!previous) return;

    const apply = (value: Partial<SavedSession>) =>
      updateSessions((current) =>
        current.map((item) => (item.id === id ? { ...item, ...value } : item)),
      );

    const edit = ++settingEditCount.current;
    const fields = Object.keys(settings);

    for (const field of fields) settingEdits.current.set(`${id}:${field}`, edit);

    // A field this request changed that no later edit has changed again.
    const latest = (field: keyof SessionChange) =>
      fields.includes(field) && settingEdits.current.get(`${id}:${field}`) === edit;

    // `null` clears a worker setting, which a saved session leaves out.
    apply(
      Object.fromEntries(
        Object.entries(settings).map(([field, value]) => [field, value ?? undefined]),
      ),
    );

    try {
      await request(`/sessions/${encodeURIComponent(id)}/settings`, settings, undefined, "PUT");
    } catch (cause) {
      apply({
        ...(latest("model") && { model: previous.model }),
        ...(latest("thinkingLevel") && { thinkingLevel: previous.thinkingLevel }),
        ...(latest("speed") && { speed: previous.speed }),
        ...(latest("autoFallback") && { autoFallback: previous.autoFallback }),
        ...Object.fromEntries(
          WORKER_FIELDS.flatMap((field) => (latest(field) ? [[field, previous[field]]] : [])),
        ),
      });
      setError(
        cause instanceof Error
          ? cause.message
          : WORKER_FIELDS.some((field) => field in settings)
            ? "Could not change the worker settings."
            : "model" in settings
              ? "Could not change the model."
              : "Could not change the model settings.",
      );
    }
  }

  /** Makes the open session's model settings the defaults for new sessions. */
  async function saveDefaults(settings: DefaultSettings) {
    try {
      setDefaults(await defaultModel(settings));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save the defaults.");
    }
  }

  /**
   * The composer's model pill for the open session, with its defaults actions; on orchestrators
   * and the chief of staff, also the settings for the new workers it spawns.
   */
  function sessionModelControl(current: SavedSession) {
    const settings = {
      model: current.model,
      thinkingLevel: current.thinkingLevel ?? DEFAULT_EFFORT,
      speed: current.speed ?? "standard",
      autoFallback: current.autoFallback ?? defaults?.autoFallback ?? true,
    } as const;

    const atDefault =
      defaults !== null &&
      settings.model === defaults.effective &&
      settings.thinkingLevel === defaults.thinkingLevel &&
      settings.speed === defaults.speed &&
      settings.autoFallback === defaults.autoFallback;

    return (
      <ModelControl
        // A new session starts with the menu closed: its view and active row belong to the last one.
        key={current.id}
        id="session-model"
        model={settings.model}
        effort={settings.thinkingLevel}
        speed={settings.speed}
        autoFallback={settings.autoFallback}
        placement="above"
        isDefault={atDefault}
        atDefault={atDefault}
        onModel={(model) => {
          // Keep the effort where the new model accepts it, as the server does.
          const level = normalizeEffort(model, settings.thinkingLevel);

          void configure(
            level === settings.thinkingLevel ? { model } : { model, thinkingLevel: level },
          );
        }}
        ultrafastAvailable={defaults?.ultrafastAvailable ?? false}
        onEffort={(thinkingLevel) => void configure({ thinkingLevel })}
        onSpeed={(speed) => void configure({ speed })}
        onAutoFallback={(autoFallback) => void configure({ autoFallback })}
        onSetDefault={() => void saveDefaults(settings)}
        onReset={
          defaults
            ? () =>
                void configure({
                  model: defaults.effective,
                  thinkingLevel: defaults.thinkingLevel,
                  speed: defaults.speed,
                  autoFallback: defaults.autoFallback,
                })
            : undefined
        }
        {...((current.orchestrator || current.chief) && {
          workers: {
            settings: current,
            inherited: current.model,
            ...(defaults && {
              defaultEffort: defaults.thinkingLevel,
              defaultAutoFallback: defaults.autoFallback,
            }),
            connected: { openai: chatgpt, anthropic },
            onChange: (change) => void configure(change),
          },
        })}
      />
    );
  }

  /** Starts a session in a new workspace, or in `workspace` when given. */
  function newSession(workspace?: string, orchestrator = false) {
    setMobileOpen(false);
    setJoining(workspace);
    setNewOrchestrator(orchestrator);
    setModal(chatgpt === false && !otherModel ? "chatgpt" : "new");
  }

  /** Sends now: while a run works, the message joins it at its next step (it never queues). */
  async function send(content: string, requestId: string, attachments: readonly Attachment[]) {
    const target = selected;

    const message: Sending = {
      requestId,
      session: target,
      content,
      attachments,
      // The newest entry now: the conversation's own copy of this message comes after it.
      after: snapshot?.entries.at(-1)?.id ?? 0,
    };

    // On screen at once, before the server answers: the composer is already clear.
    setSendingPrompts((current) => [...current, message]);
    setError("");

    const post = () =>
      request(`/sessions/${encodeURIComponent(target)}/messages`, {
        content,
        requestId,
        ...attachmentsBody(attachments),
      });

    // One at a time: a second send waits for the first, so the conversation keeps their order.
    const sent = sendOrder.current.then(post, post);

    sendOrder.current = sent.catch(() => undefined);

    try {
      const response = await sent;

      // The submission the server admitted (202): its queue item carries the same id.
      const ack = Schema.decodeUnknownOption(
        Schema.fromJsonString(
          Schema.Struct({
            submissionId: Schema.optional(Schema.Number),
            promptedAt: Schema.optional(Schema.Number),
          }),
        ),
      )(response);

      // Acknowledged: it is no longer being sent, only not yet in the transcript.
      setSendingPrompts((current) =>
        current.map((item) =>
          item.requestId === requestId
            ? {
                ...item,
                acked: true,
                ...Option.match(ack, {
                  onNone: () => ({}),
                  onSome: (body) =>
                    body.submissionId === undefined ? {} : { submissionId: body.submissionId },
                }),
              }
            : item,
        ),
      );

      // The owner's prompt is the one thing that moves a session up the sidebar, at the time the
      // server recorded; a retry the server already had reports the original time.
      const promptedAt = ack.pipe(
        Option.flatMap((body) => Option.fromUndefinedOr(body.promptedAt)),
      );

      updateSessions((current) =>
        current.map((item) =>
          item.id === target
            ? {
                ...item,
                updatedAt: Date.now(),
                ...Option.match(promptedAt, {
                  onNone: () => ({}),
                  onSome: (at) => ({ promptedAt: at }),
                }),
                archived: false,
              }
            : item,
        ),
      );

      return true;
    } catch (cause) {
      // A lost response is not a lost message: when the conversation already has it, it landed.
      if (!stillSending(message)) {
        setSendingPrompts((current) => current.filter((item) => item.requestId !== requestId));

        return true;
      }

      setSendingPrompts((current) => current.filter((item) => item.requestId !== requestId));
      setError(
        cause instanceof Error
          ? cause.message
          : "Could not send the message. Your draft is preserved.",
      );

      return false;
    }
  }

  /**
   * Whether the conversation has yet to show a sent prompt: the server's view is the judge, and
   * only a match it can be sure of counts, so a failure never drops the owner's draft.
   */
  function stillSending(message: Sending) {
    const latest =
      latestSends.current.find((item) => item.requestId === message.requestId) ?? message;

    return (
      pendingSends(
        [latest],
        latest.session,
        latestTranscript.current.turns,
        latestTranscript.current.queue,
        { exact: true },
      ).length > 0
    );
  }

  async function steerQueued(submissionId: number) {
    setPending(true);
    setError("");

    try {
      await request(`/sessions/${encodeURIComponent(selected)}/queue/${submissionId}/steer`, {});
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not send the queued message now.");
    } finally {
      setPending(false);
    }
  }

  /** Interrupt and send now: stop the running turn and deliver this steer as the next one. */
  async function interruptSteer(submissionId: number) {
    setPending(true);
    setError("");

    try {
      await request(
        `/sessions/${encodeURIComponent(selected)}/queue/${submissionId}/interrupt`,
        {},
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not interrupt the agent.");
    } finally {
      setPending(false);
    }
  }

  async function deleteQueued(submissionId: number) {
    setPending(true);
    setError("");

    try {
      await request(
        `/sessions/${encodeURIComponent(selected)}/queue/${submissionId}`,
        undefined,
        undefined,
        "DELETE",
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not delete the queued message.");
    } finally {
      setPending(false);
    }
  }

  async function editQueued(submissionId: number) {
    setPending(true);
    setError("");

    try {
      const result = await request(
        `/sessions/${encodeURIComponent(selected)}/queue/${submissionId}/edit`,
        {},
      );

      return Schema.decodeUnknownSync(QueuedEdit)(result);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not edit the queued message.");

      // A 4xx is the server's answer that nothing was withdrawn; anything else may have been.
      return cause instanceof RequestError && cause.status >= 400 && cause.status < 500
        ? ("refused" as const)
        : ("unknown" as const);
    } finally {
      setPending(false);
    }
  }

  async function reorderQueue(order: readonly number[]) {
    setError("");

    try {
      await request(`/sessions/${encodeURIComponent(selected)}/queue`, { order }, undefined, "PUT");

      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not reorder the queue.");

      return false;
    }
  }

  async function stop() {
    setPending(true);

    try {
      await request(`/sessions/${encodeURIComponent(selected)}/abort`, {});
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not stop the agent.");
    } finally {
      setPending(false);
    }
  }

  const waitingForList = !sessionsReady && sessions.length === 0;
  const showListRetry = !feed && !issuesArea && sessions.length === 0 && listFailure?.retrying;
  const sessionError = showListRetry ? "" : listFailure?.message;
  const feedback = error || streamError || sessionError || notice;
  // The one answer that is a missing feature, not a failure: a route a session hosted by its own
  // object does not serve yet (src/session-home.ts). It reads as a plain status — the transcript
  // above it works — so the owner is not told to retry something that cannot succeed.
  const unavailableFeedback = error === SESSION_UNAVAILABLE && !streamError && !sessionError;
  const alertFeedback = Boolean((error || streamError || sessionError) && !unavailableFeedback);
  // One banner at most: the signed-out notice explains the gate, so it comes before a reload prompt.
  const banner = authNotice({ buildChanged, signedOut });

  if (!auth?.user)
    return (
      <main className="gate" id="main-content">
        <div className="gate-card">
          <span className="brand-mark large" aria-hidden="true">
            D
          </span>
          {!auth ? (
            authError ? (
              <>
                <h1>{signedOut ? "Sign in to dolly" : "Can't reach dolly"}</h1>
                {signedOut ? (
                  // The sign-in this page loaded with is gone, so signing in again is the answer.
                  <AuthBanner notice={banner} />
                ) : (
                  <p role="alert" className="error-text">
                    {authError}
                  </p>
                )}
                <button type="button" className="primary-button" onClick={() => void loadAuth()}>
                  {signedOut ? "Sign in again" : "Try again"}
                </button>
              </>
            ) : (
              <p className="muted" role="status">
                Loading…
              </p>
            )
          ) : !auth.github.connected ? (
            <>
              <h1>Set up dolly</h1>
              <GitHubSetup initialError={setupError} />
            </>
          ) : (
            <>
              <h1>Sign in to dolly</h1>
              {/* Under the heading it belongs to: why this page is asking again. */}
              <AuthBanner notice={banner} />
              <GitHubSignIn
                settingsUrl={auth.github.settingsUrl}
                firstRun={!auth.ownerClaimed}
                onSignedIn={(login) => {
                  // Straight in, then read `/api/auth` again for the sid and build the answer now
                  // has; a failed read leaves the page signed in on what it was told.
                  setAuth({ ...auth, ownerClaimed: true, user: { login } });
                  void loadAuth();
                }}
              />
            </>
          )}
        </div>
      </main>
    );

  return (
    <>
      <div className="app-frame">
        {/* Above everything the shell shows, the mobile header included: one banner, at most. */}
        <AuthBanner notice={banner} />
        <div className="app-shell">
          <a href="#main-content" className="skip-link">
            Skip to conversation
          </a>
          <Sidebar
            rows={sidebarRows}
            selected={workspace}
            session={selected}
            connected={connected}
            loading={waitingForList}
            open={mobileOpen}
            feed={feed}
            issuesOpen={issuesArea}
            issues={tracker.enabled ? { count: tracker.count } : undefined}
            onSelect={openWorkspace}
            onOpen={select}
            onArchive={(id) => void toggleArchiveWorkspace(id)}
            onArchiveSession={(id) => void toggleArchive(id)}
            onPin={(id) => void togglePinWorkspace(id)}
            onRename={renameWorkspace}
            onNew={() => newSession()}
            onNewOrchestrator={() => newSession(undefined, true)}
            onSettings={() => {
              setMobileOpen(false);
              void navigate({ to: "/settings" });
            }}
            onClose={() => setMobileOpen(false)}
            onFeed={() => setMobileOpen(false)}
            onIssues={() => setMobileOpen(false)}
            onScope={onScope}
            archivedCount={archivedCount}
          />
          <main
            id="main-content"
            ref={summary.paneRef}
            className={`main-panel ${summaryShown && summary.standing ? "summary-standing" : ""} ${peeking ? "thread-peeking" : ""}`}
          >
            <header className="workspace-header">
              <div className="breadcrumb">
                <IconButton
                  label="Open navigation"
                  aria-controls="workspace-navigation"
                  aria-expanded={mobileOpen}
                  className="mobile-only"
                  onClick={() => setMobileOpen(true)}
                >
                  <Bars3Icon />
                </IconButton>
                {session && !feed && !issuesArea && session.repository && (
                  <>
                    <RepoBadge repository={session.repository} />
                    <span className="breadcrumb-repo">{session.repository}</span>
                    <ChevronRightIcon className="breadcrumb-chevron" />
                  </>
                )}
                {session && !feed && !issuesArea && parent && (
                  <>
                    <button
                      type="button"
                      className="breadcrumb-parent"
                      title={`Spawned by ${shownTitle(parent) || "Untitled session"}`}
                      onClick={() => select(parent.id)}
                    >
                      {shownTitle(parent) || "Untitled session"}
                    </button>
                    <ChevronRightIcon className="breadcrumb-chevron" />
                  </>
                )}
                {headerEditing && session && !feed && !issuesArea ? (
                  <TitleEditor
                    key={session.id}
                    className="header-title-editor"
                    draft={headerEditing.draft}
                    error={headerEditing.error}
                    label="Session title"
                    onSave={(title) => void headerRename.commit(title)}
                    onCancel={headerRename.cancel}
                  />
                ) : (
                  <h1>
                    {issuesArea
                      ? "Issues"
                      : feed
                        ? "Feed"
                        : session
                          ? shownTitle(session) || "Untitled session"
                          : "dolly"}
                  </h1>
                )}
              </div>
              <div className="header-actions">
                {issuesArea ? (
                  tracker.enabled === true && (
                    <IssueProjectPicker
                      projects={tracker.projects}
                      selected={issuesProject}
                      onSelect={(code) =>
                        void navigate({ to: "/issues", search: code ? { project: code } : {} })
                      }
                    />
                  )
                ) : (
                  <>
                    {/* The chief of staff is named in Settings > Account, so it has no Rename. */}
                    {session && !feed && !session.chief && !headerEditing && (
                      <IconButton
                        ref={headerRenameButton}
                        label="Rename session"
                        onClick={() => {
                          renaming.current = session.id;
                          headerRename.start(shownTitle(session));
                        }}
                      >
                        <PencilSquareIcon />
                      </IconButton>
                    )}
                    {session && !feed && session.parentId && !parent?.chief && (
                      <IconButton
                        label={session.kept ? "Remove workspace tab" : "Keep as workspace tab"}
                        aria-pressed={Boolean(session.kept)}
                        className={session.kept ? "pressed" : ""}
                        onClick={() => void toggleKept(session.id)}
                      >
                        <InboxArrowDownIcon />
                      </IconButton>
                    )}
                    {session &&
                      !feed &&
                      workspaceRow &&
                      !workspaceRow.archived &&
                      !workspaceRow.chief &&
                      !workspaceRow.orchestrator && (
                        <IconButton
                          label={workspaceRow.pinnedAt ? "Unpin workspace" : "Pin workspace"}
                          aria-pressed={Boolean(workspaceRow.pinnedAt)}
                          className={workspaceRow.pinnedAt ? "pressed" : ""}
                          onClick={() => void togglePinWorkspace(workspaceRow.id)}
                        >
                          <PinIcon />
                        </IconButton>
                      )}
                    {session && !feed && !session.chief && (
                      <IconButton
                        label={session.archived ? "Restore session" : "Archive session"}
                        onClick={() => toggleArchive(session.id)}
                      >
                        {session.archived ? <ArrowUturnLeftIcon /> : <ArchiveBoxIcon />}
                      </IconButton>
                    )}
                    <IconButton label="New session" onClick={() => newSession()}>
                      <PlusIcon />
                    </IconButton>
                    {session && !feed && <SessionSummaryToggle summary={summary} />}
                  </>
                )}
              </div>
            </header>
            <div className="content-layout">
              <div className="conversation-panel">
                {session && !feed && !issuesArea && workspace && (
                  <nav className="workspace-tabs" aria-label="Workspace sessions">
                    {tabs.map((tab) => {
                      // A spawned session open in the workspace lights the tab it was spawned from.
                      const active =
                        tab.id === session.id ||
                        (!tabs.some((item) => item.id === session.id) &&
                          tab.id === rootSession(rows, session.id));

                      return (
                        <button
                          key={tab.id}
                          type="button"
                          className={`workspace-tab ${active ? "active" : ""} ${tab.archived ? "archived" : ""}`}
                          aria-current={active ? "page" : undefined}
                          title={tab.archived ? `${tab.title} (archived)` : tab.title}
                          onClick={() => select(tab.id)}
                        >
                          {tab.running && (
                            <span className="status-dot working pulse" aria-hidden="true" />
                          )}
                          <span>{tab.title}</span>
                        </button>
                      );
                    })}
                    <IconButton
                      label="New session in this workspace"
                      className="workspace-tab-new"
                      onClick={() => newSession(workspace)}
                    >
                      <PlusIcon />
                    </IconButton>
                  </nav>
                )}
                {!issuesArea && feedback && (
                  <p
                    className={`feedback ${alertFeedback ? "error-text" : ""}`}
                    role={alertFeedback ? "alert" : "status"}
                  >
                    {feedback}
                  </p>
                )}
                {issuesArea ? (
                  <IssuesView
                    tracker={tracker}
                    selected={issuesProject}
                    activeKey={issueOpen ? issueKey : ""}
                    refreshKey={issuesRefresh}
                    detail={
                      issueOpen && tracker.enabled === true ? (
                        parseEpicKey(issueKey) ? (
                          <EpicDetail
                            key={issueKey}
                            epicKey={issueKey}
                            live={tracker.live}
                            onChanged={() => {
                              setIssuesRefresh((held) => held + 1);
                              tracker.reload();
                            }}
                            onClose={() =>
                              void navigate({
                                to: "/issues",
                                search: issuesProject ? { project: issuesProject } : {},
                              })
                            }
                          />
                        ) : (
                          <IssueDetail
                            key={issueKey}
                            issueKey={issueKey}
                            live={tracker.live}
                            onChanged={() => {
                              setIssuesRefresh((held) => held + 1);
                              tracker.reload();
                            }}
                            onClose={() =>
                              void navigate({
                                to: "/issues",
                                search: issuesProject ? { project: issuesProject } : {},
                              })
                            }
                          />
                        )
                      ) : undefined
                    }
                    onRetry={tracker.reload}
                  />
                ) : feed ? (
                  <FeedView rows={rows.filter((row) => !row.archived)} onSelect={select} />
                ) : session ? (
                  <>
                    <Conversation
                      turns={turns}
                      steering={steering}
                      sending={sending}
                      onInterrupt={(id) => void interruptSteer(id)}
                      interrupting={pending}
                      sessionId={session.id}
                      loading={loading}
                      older={{
                        before: snapshot?.before,
                        loading: olderThrough !== undefined,
                        error: olderError,
                        load: (until) => void loadOlder(until),
                        index: railIndex?.session === session.id ? railIndex.marks : undefined,
                      }}
                      thread={(id) => rows.find((row) => row.id === id)}
                      onOpenThread={openThread}
                    />
                    <Composer
                      draftKey={selected}
                      onSend={send}
                      onStop={() => void stop()}
                      pending={pending}
                      running={running}
                      queued={queued}
                      onSteerQueued={(id) => void steerQueued(id)}
                      onEditQueued={editQueued}
                      onDeleteQueued={(id) => void deleteQueued(id)}
                      onReorderQueue={reorderQueue}
                      activity={snapshot?.entries.at(-1)?.id ?? 0}
                      modelControl={sessionModelControl(session)}
                    />
                  </>
                ) : showListRetry ? (
                  <div className="empty-state">
                    <p role="alert">Couldn't load your sessions. Retrying…</p>
                    <button
                      type="button"
                      className="secondary-button"
                      onClick={() => listWatcher.current?.now()}
                    >
                      Retry now
                    </button>
                  </div>
                ) : !sessionsReady ? (
                  !listFailure || listFailure.retrying ? (
                    <p className="conversation-status" role="status">
                      {routed ? "Loading conversation…" : "Loading sessions…"}
                    </p>
                  ) : null
                ) : (
                  <GetStarted
                    // An unknown model state (still loading, or unreadable) does not nag.
                    modelConnected={chatgpt !== false || otherModel}
                    installUrl={auth.github.connected ? auth.github.installUrl : ""}
                    settingsUrl={auth.github.connected ? auth.github.settingsUrl : ""}
                    onConnectModel={() => setModal("chatgpt")}
                    onNewSession={() => newSession()}
                    fallback={
                      <div className="empty-state">
                        <span className="brand-mark large" aria-hidden="true">
                          D
                        </span>
                        <h2>
                          {chatgpt === false && !otherModel
                            ? "Connect a model"
                            : "No workspace selected"}
                        </h2>
                        <button
                          type="button"
                          className="primary-button"
                          onClick={() => newSession()}
                        >
                          {chatgpt === false && !otherModel ? "Connect a model" : "New session"}
                        </button>
                      </div>
                    }
                  />
                )}
              </div>
            </div>
            {session && summaryShown && (
              <SessionSummaryCard
                summary={summary}
                session={session}
                running={running}
                failure={turns.at(-1)?.failure?.reason}
                threads={sessionThreads(
                  rows.filter((row) => !row.archived),
                  session.id,
                )}
                onOpenThread={select}
                peek={peeking}
                onPeek={(id) => (id ? openThread(id) : setPeek(undefined))}
                lookup={(id) => rows.find((row) => row.id === id)}
              />
            )}
          </main>
          {modal === "chatgpt" && (
            <Modal title="Connect a model" onClose={() => setModal(null)}>
              <h3>ChatGPT subscription</h3>
              <ChatGPTLogin
                onConnected={() => {
                  setChatGPT(true);
                  setModal(sessions.length ? null : "new");
                }}
                onCancel={() => {
                  setChatGPT(false);
                  setModal(null);
                }}
              />
              <button
                type="button"
                className="ghost-button"
                onClick={() => setShowClaude(!showClaude)}
              >
                Use Claude instead
              </button>
              {showClaude && (
                <>
                  <AnthropicConnection onConnection={setAnthropic} />
                  <button
                    type="button"
                    className="primary-button"
                    disabled={!anthropic}
                    onClick={() => setModal("new")}
                  >
                    Continue with Claude
                  </button>
                </>
              )}
            </Modal>
          )}
          {modal === "new" && (
            <NewSessionComposer
              initial={session ? sessionBody(session, snapshot) : {}}
              orchestrator={newOrchestrator}
              workspace={
                joining
                  ? {
                      id: joining,
                      title: sidebarRows.find((row) => row.id === joining)?.title ?? "",
                    }
                  : undefined
              }
              onClose={() => setModal(null)}
              onImport={() => setModal("import")}
              onSaved={(value) => save([value, ...sessions.filter((item) => item.id !== value.id)])}
              onCreated={(value) => {
                const next = [value, ...sessions.filter((item) => item.id !== value.id)];
                save(next);
                select(value.id, next);
                setModal(null);
              }}
            />
          )}
          {modal === "import" && (
            <SessionModal
              onClose={() => setModal(null)}
              onNew={() => setModal("new")}
              onCreated={(value) => {
                const next = [value, ...sessions.filter((item) => item.id !== value.id)];
                save(next);
                select(value.id, next);
                setModal(null);
              }}
            />
          )}
        </div>
      </div>
      {!feed && !issuesArea && session && <SessionImagePreview />}
    </>
  );
}

const StuckDrafts = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({ repository: Schema.String, number: Schema.Number, reason: Schema.String }),
  ),
);

function FeedView({
  rows,
  onSelect,
}: {
  rows: readonly { id: string; title: string; repository: string; updatedAt: number }[];
  onSelect: (id: string) => void;
}) {
  const now = Date.now();
  const [drafts, setDrafts] = useState<typeof StuckDrafts.Type>([]);
  const [draftError, setDraftError] = useState(false);
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;

    async function refresh() {
      try {
        const text = await request(
          "/integrations/github/stuck-pulls",
          undefined,
          controller.signal,
        );

        if (!controller.signal.aborted) {
          setDrafts(Schema.decodeUnknownSync(StuckDrafts)(text));
          setDraftError(false);
        }
      } catch {
        if (!controller.signal.aborted) setDraftError(true);
      }

      if (!controller.signal.aborted) timer = setTimeout(() => void refresh(), 60_000);
    }

    void refresh();

    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, []);

  return (
    <div className="feed-view">
      {draftError && <p role="status">Couldn't refresh stuck draft pull requests.</p>}
      {drafts.length > 0 && (
        <section className="stuck-drafts" aria-label="Stuck draft pull requests">
          <h2>Draft pull requests that need you</h2>
          <ul>
            {drafts.map((pull) => (
              <li key={`${pull.repository}#${pull.number}`}>
                <a href={`https://github.com/${pull.repository}/pull/${pull.number}`}>
                  {pull.repository}#{pull.number}
                </a>
                <p>{pull.reason}</p>
              </li>
            ))}
          </ul>
        </section>
      )}
      {rows.length === 0 ? (
        drafts.length === 0 && <p className="conversation-status">No activity yet.</p>
      ) : (
        <ul className="feed-list">
          {[...rows]
            .sort((a, b) => b.updatedAt - a.updatedAt)
            .map((row) => (
              <li key={row.id}>
                <button type="button" onClick={() => onSelect(row.id)}>
                  <RepoBadge repository={row.repository} />
                  <span className="feed-title">{row.title}</span>
                  <span className="feed-repo">{row.repository}</span>
                  <span className="feed-time">{ago(row.updatedAt, now)}</span>
                </button>
              </li>
            ))}
        </ul>
      )}
    </div>
  );
}

function SessionModal({
  onClose,
  onNew,
  onCreated,
}: {
  onClose: () => void;
  onNew: () => void;
  onCreated: (session: SavedSession) => void;
}) {
  const [title, setTitle] = useState("");
  const [id, setId] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setPending(true);
    setError("");

    try {
      const text = await request(`/sessions/${encodeURIComponent(id.trim())}`);
      Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot))(text);

      onCreated({
        id: id.trim(),
        model: "Existing session",
        title: title.trim(),
        repository: "",
        updatedAt: Date.now(),
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not open the session.");
    } finally {
      setPending(false);
    }
  }

  return (
    <Modal title="Open an existing session" onClose={onClose}>
      <form onSubmit={(event) => void submit(event)}>
        <label htmlFor="workspace-title">Session name</label>
        <Input
          id="workspace-title"
          name="title"
          placeholder="What are we working on?"
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          required
          maxLength={120}
        />
        <label htmlFor="session-id">Session ID</label>
        <Input
          id="session-id"
          name="sessionId"
          value={id}
          onChange={(event) => setId(event.target.value)}
          required
        />
        {error && (
          <p role="alert" className="error-text">
            {error}
          </p>
        )}
        <div className="modal-actions">
          <button
            type="button"
            className="secondary-button"
            onClick={() => {
              onNew();
              setError("");
            }}
          >
            <LinkIcon />
            New session
          </button>
          <button type="submit" className="primary-button" disabled={pending}>
            {pending ? "Opening…" : "Open session"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
