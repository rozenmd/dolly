import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import * as Schema from "effect/Schema";
import {
  LiveDoc,
  type ConversationId,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Harness,
} from "@earendil-works/pi-durable";
import { sessionAttention } from "./attention";
import { ConversationWorkspace, isReadOnly, type WorkspaceState } from "./workspace";
import { redact } from "./diagnostics";
import type { PullRequestState, SavedSession, SessionScope } from "./session-contracts";
import { SessionIndex } from "./coordination";
import { scanLive } from "./task-scans";
import { sessionMetadataKey, type SessionMetadata } from "./model-defaults";
import { pullRow, pullSummaryKey, type CachedPullSummary } from "./pull-summary";
import { AutomationRunDoc } from "./automations";
import { sessionActivity } from "./session-activity";
import { addCounts, byUpdatedAt, mergeRemoteRows, type RemoteSessionsView } from "./session-facts";
import { GitHubThreads } from "./github-inbox";
import {
  sessionStatusKey,
  waitingOn,
  type PendingWork,
  type SessionStatus,
} from "./session-status";

type PullRequestRef = { repository: string; number: number; url: string };

/** `review:<owner/repo>#<number>@<sha>` (github-inbox.ts), or the legacy shared `review:<pull>`. */
const REVIEW_THREAD = /^review:([\w.-]+\/[\w.-]+)#(\d+)(?:@([0-9a-f]+))?$/i;

/**
 * The title one automatic review's row carries, from the review its session pinned: the same words
 * `reviewTitles` builds for a review `owner` hosts, so a review reads the same wherever its session
 * runs. A session object has no `GitHubThreads` record to build it from, and its own row is built
 * here (`buildSessionRow`) before `owner` ever merges it.
 */
function reviewTitleOf(workspace: WorkspaceState | null | undefined) {
  const target = workspace?.reviewTarget;

  return target === undefined
    ? undefined
    : `Review ${target.repository}#${target.number} at ${target.sha.slice(0, 7)}`;
}

/**
 * Titles for automatic pull request reviews, from the GitHub thread that started each one. Their
 * first prompt is the shared review instructions, so without this every review reads the same.
 */
export function reviewTitles(threads: Readonly<Record<string, { id?: ConversationId }>> = {}) {
  const titles = new Map<string, string>();

  for (const [key, thread] of Object.entries(threads)) {
    const match = REVIEW_THREAD.exec(key);

    if (!match) continue;

    // A thread whose session lives in an object of its own has no conversation here to title: its
    // own object titles it from the review it pinned (`buildSessionRow`'s `reviewTitleOf`).
    if (thread.id === undefined) continue;
    const [, repository, number, sha] = match;
    titles.set(
      String(thread.id),
      `Review ${repository}#${number}${sha ? ` at ${sha.slice(0, 7)}` : ""}`,
    );
  }

  return titles;
}

const PULL_URL = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/;
const PULL_SCAN_LIMIT = 500;

/** Find the newest pull request opened by the github or workspace tool in a transcript page. */
function findPullRequest(entries: readonly EntryRecord[]): PullRequestRef | undefined {
  for (const entry of entries) {
    for (const message of [...(entry.model ?? [])].reverse()) {
      if (message.role !== "toolResult" || message.isError) continue;

      if (message.toolName !== "github" && message.toolName !== "workspace") continue;

      for (const block of message.content) {
        if (block.type !== "text" || !block.text.includes('"pull_request"')) continue;
        const match = PULL_URL.exec(block.text);

        if (match?.[1] && match[2])
          return { repository: match[1], number: Number(match[2]), url: match[0] };
      }
    }
  }
}

/** Newest timestamp of a human-authored message in a transcript page. */
function lastPromptAt(entries: readonly EntryRecord[]): number {
  return entries.reduce(
    (time, entry) =>
      Math.max(
        time,
        ...(entry.model ?? [])
          .filter((message) => message.role === "user")
          .map((message) => message.timestamp ?? 0),
      ),
    0,
  );
}

/**
 * Set once every session from before `promptedAt` was recorded has had it filled in. Sessions
 * created later never are: a root's first owner prompt sets it, and a worker the owner never
 * prompts has none.
 */
export const PROMPTED_BACKFILL_KEY = "session-prompted-backfill";

/**
 * Freeze a session's owner prompt time at `fallback`, the time the sidebar ordered it by until
 * now (its latest inbound message, or its creation), unless the owner prompted it meanwhile.
 * The transcript can't tell the owner's older messages from a schedule's or a worker's, and
 * freezing it keeps the sidebar's order as it was, then only the owner's prompts move it.
 */
async function backfillPromptedAt(
  storage: DurableObjectStorage,
  id: ConversationId,
  fallback: number,
  state: { mutated: boolean },
) {
  return storage.transaction(async (tx) => {
    const key = sessionMetadataKey(id);
    const current = await tx.get<SessionMetadata>(key);

    if (current?.promptedAt !== undefined) return current.promptedAt;
    await tx.put(key, { ...current, promptedAt: fallback } satisfies SessionMetadata);
    state.mutated = true;

    return fallback;
  });
}

const LIVE_STATUSES = ["running", "waiting", "sleeping"] as const;

/**
 * Sessions with live, non-background work: the running dot, and the only ones with activity.
 *
 * This object's task graph only: a session that runs in its own Durable Object has no task here,
 * so its running state and activity come from the facts it pushes (`SessionFacts`).
 */
export async function runningSessions(harness: Harness) {
  return harness.commit(async (tx) => {
    const live = new Set<ConversationId>();

    // A status-only scan reads the live rows; filtering `background` in the query would walk the
    // object's whole task history (task-scans.ts).
    for (const status of LIVE_STATUSES)
      for (const task of (await scanLive(tx, { status, background: false })).items)
        live.add(task.conversationId);

    return live;
  }, BACKGROUND_CONTEXT);
}

type TranscriptSummary = {
  tip: EntryId;
  redaction: string;
  title: string;
  updatedAt: number;
  pullRequest?: PullRequestRef;
};

type Conversation = NonNullable<Awaited<ReturnType<Harness["conversation"]>>>;

const transcriptSummaryKey = (id: ConversationId) => `session-transcript-summary:${id}`;

/** Durable Object storage caps one `get` at 128 keys; a page of sessions needs three each. */
async function getMany<T>(storage: DurableObjectStorage, keys: readonly string[]) {
  const found = new Map<string, T>();

  for (let offset = 0; offset < keys.length; offset += 100) {
    const page = await storage.get<T>(keys.slice(offset, offset + 100));

    for (const [key, value] of page) found.set(key, value);
  }

  return found;
}

/** Reuse the projection until the transcript advances or the redaction inputs change. */
async function summarizeTranscript(
  conversation: Conversation,
  storage: DurableObjectStorage,
  tip: EntryId | undefined,
  secrets: readonly string[],
  redaction: string,
  /** `null` means the batched preload proved there is no saved summary; undefined means not preloaded. */
  preloaded?: TranscriptSummary | null,
): Promise<TranscriptSummary | undefined> {
  if (tip === undefined) return undefined;
  const key = transcriptSummaryKey(conversation.id);

  const saved =
    preloaded === undefined ? await storage.get<TranscriptSummary>(key) : (preloaded ?? undefined);

  if (saved?.tip === tip && saved.redaction === redaction) return saved;

  // First prompts are immutable, including inherited history. Don't persist unredacted titles.
  let title = saved?.redaction === redaction ? saved.title : "";
  let history: Cursor | undefined;

  while (!title) {
    const entries = await conversation.entries(
      { order: "ascending", maxEntryId: tip },
      50,
      history,
      BACKGROUND_CONTEXT,
    );

    for (const entry of entries.items) {
      const prompt = entry.model?.find((message) => message.role === "user");

      if (!prompt) continue;

      const text = Schema.is(Schema.String)(prompt.content)
        ? prompt.content
        : prompt.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

      // Redact before truncating: a secret cut at the limit would no longer match.
      title = redact(text.trim().split("\n")[0] ?? "", secrets).slice(0, 80);

      if (title) break;
    }

    history = entries.next;

    if (!history) break;
  }

  // Keep PR links found by the old listing, including those now beyond the scan window.
  const legacy = saved
    ? undefined
    : await storage.get<PullRequestRef & { seen: string }>(`session-pr:${conversation.id}`);

  const previousTip = saved ? String(saved.tip) : legacy?.seen;

  const fallbackPull =
    saved?.pullRequest ??
    (legacy?.url
      ? { repository: legacy.repository, number: legacy.number, url: legacy.url }
      : undefined);

  let pullRequest: PullRequestRef | undefined;
  let checkingPull = previousTip !== String(tip);
  let updatedAt = 0;
  let cursor: Cursor | undefined;
  let scanned = 0;

  do {
    const page = await conversation.entries(
      { order: "descending", maxEntryId: tip },
      50,
      cursor,
      BACKGROUND_CONTEXT,
    );

    if (!updatedAt) updatedAt = lastPromptAt(page.items);

    if (checkingPull) {
      const boundary = previousTip
        ? page.items.findIndex((entry) => String(entry.id) === previousTip)
        : -1;

      pullRequest = findPullRequest(boundary < 0 ? page.items : page.items.slice(0, boundary));
      checkingPull = !pullRequest && boundary < 0;
    }

    scanned += page.items.length;
    cursor = page.next;
  } while ((!updatedAt || checkingPull) && cursor && scanned < PULL_SCAN_LIMIT);

  const summary = { tip, redaction, title, updatedAt, pullRequest: pullRequest ?? fallbackPull };
  await storage.put(key, summary);

  return summary;
}

/** Run failures that are the owner's to see: not a stop, a reset or a continue with nothing to do. */
const OWNER_FAILURES = new Set([
  "model_error",
  "no_model",
  "faulted",
  "orphaned",
  "interrupted",
  "restart_limit",
  "turn_limit",
]);

/** Where the cut-off detail of a failed run's attention ends. */
const FAILURE_CHARS = 200;

/** When a listing first saw a session's run failure (Pi's runFailure has no time of its own). */
const runFailureKey = (conversationId: ConversationId) => `session-run-failure:${conversationId}`;

type SeenFailure = { task: string; at: number };

/**
 * Why the session's newest run ended without an answer, from Pi's `pi.live.runFailure`, which a
 * later run's start removes. Only failures the owner should see count (OWNER_FAILURES).
 */
async function runFailure(
  harness: Harness,
  storage: DurableObjectStorage,
  conversationId: ConversationId,
  secrets: readonly string[],
  state: { mutated: boolean },
) {
  const failure = (await harness.snapshot(LiveDoc, conversationId, BACKGROUND_CONTEXT))?.runFailure;

  if (!failure || !OWNER_FAILURES.has(failure.reason)) return undefined;
  const key = runFailureKey(conversationId);
  const saved = await storage.get<SeenFailure>(key);
  const task = String(failure.taskId);
  let at = saved?.task === task ? saved.at : undefined;

  if (at === undefined) {
    at = Date.now();
    await storage.put(key, { task, at } satisfies SeenFailure);
    state.mutated = true;
  }

  const error = redact(`${failure.reason}${failure.detail ? `: ${failure.detail}` : ""}`, secrets);

  return { at, error: error.slice(0, FAILURE_CHARS) };
}

/** How many conversations each scope holds, computed without building the rows. */
export type SessionListCounts = {
  active: number;
  archived: number;
  reviews: number;
  all: number;
  /** Unarchived pinned reviews, the startup projection's trigger. */
  pinned: number;
};

/** An empty roll-up, for a store or a caller with no rows yet. */
export const NO_COUNTS: SessionListCounts = {
  active: 0,
  archived: 0,
  reviews: 0,
  all: 0,
  pinned: 0,
};

/**
 * The redaction inputs a row was built with (agent.ts titleSecrets: the credentials and MCP
 * secrets `redact()` is applied against). A row built against different secrets may still hold a
 * value that is a secret now, so every stored row is rebuilt when this changes.
 */
export async function redactionFingerprint(secrets: readonly string[]) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(secrets)),
  );

  return Array.from(new Uint8Array(digest)).join(",");
}

/**
 * Everything one row needs from the listing it belongs to, read once per build pass: the public
 * IDs, the live sessions and the automatic reviews are the same for every row.
 */
export type SessionRowContext = {
  harness: Harness;
  storage: DurableObjectStorage;
  /** The owner's secrets, as every saved title, status and activity line is redacted against. */
  secrets: readonly string[];
  /** {@link redactionFingerprint} of `secrets`, part of every saved transcript summary's key. */
  redaction: string;
  /** Public sidebar IDs by canonical conversation ID, when the caller scanned them all. */
  aliases: ReadonlyMap<ConversationId, string>;
  /** Resolve one public ID without scanning every session, for bounded rebuild slices. */
  alias?: (conversationId: ConversationId) => Promise<string | undefined>;
  /** Sessions with live work (agent.ts running), for the running dot and its activity line. */
  running: ReadonlySet<ConversationId>;
  /** Titles for automatic pull request reviews, by canonical conversation ID. */
  reviews: ReadonlyMap<string, string>;
  /** The chief of staff's session id: the sessions it spawns start workspaces of their own. */
  chief?: string | undefined;
  /** The chief's display name (owner settings), which replaces its title. */
  chiefTitle?: string | undefined;
  /** Whether the one-time `promptedAt` backfill still applies (PROMPTED_BACKFILL_KEY unset). */
  backfill: boolean;
  /** What may wake a session by itself, for its status's `waitingOn`. */
  pending: (conversationId: ConversationId) => Promise<PendingWork>;
  /** A background fill publishes visible changes, not a byte-identical prompt-time backfill. */
  fill?: boolean;
  /** Records that building a row wrote a migration marker or a first sighting (listMutated). */
  state: { mutated: boolean };
};

/** Values the live listing already read for a page, so building its rows costs no extra reads. */
export type RowPreload = {
  /** The conversation's newest entry ID (`tx.latestEntryId`). */
  tip?: EntryId | undefined;
  /** The conversation that owns this one (Pi's ownership edge), absent at the top level. */
  parent?: ConversationId | undefined;
  /**
   * The row is a spawned session whose owner edge is recorded outside the object building it (a
   * session object's worker: `owner` holds `child-parent:` and builds the row's `parentId`). The
   * one field that needs it is `kept`, which only means anything for a spawned session. The row's
   * `automation` marker is left exactly as its workspace gives it: the web reads it, so a remote
   * row must carry what a local one would.
   */
  spawned?: boolean | undefined;
  /** The saved transcript summary: `null` proves there is none. */
  summary?: TranscriptSummary | null;
  /** The pull request this session opened (`session-created-pr:<id>`). */
  createdPull?: PullRequestRef | undefined;
  /** The session's saved status line (`session-status:<id>`). */
  status?: SessionStatus | undefined;
  /** Pull summaries read for this page, by key; a missing key means no cached read. */
  pulls?: ReadonlyMap<string, CachedPullSummary> | undefined;
  /** Now, when the caller preloaded `pulls`: decides readiness freshness for the whole page. */
  now?: number | undefined;
};

/** Every session's owner edge and recorded workspace, as `withWorkspaces` walks them. */
export type SessionLineage = ReadonlyMap<string, { parentId?: string; workspaceId?: string }>;

/**
 * One row, exactly as the list serves it, plus what the stored-row table is indexed by. `row` is
 * the row before {@link withWorkspaces}: `workspaceId` is the session's own recorded workspace,
 * and `sidebarParentId` depends on which other rows a scope serves.
 */
export type BuiltSessionRow = {
  conversationId: string;
  row: SavedSession;
  /** The automatic review of a pull request (GitHubThreads), which the reviews scope holds. */
  review: boolean;
  /** An unarchived pinned review: the startup projection. */
  pinned: boolean;
  /** The session's own recorded workspace (metadata.workspaceId), for the lineage roll-up. */
  workspaceId?: string;
  /** The row's pull request summary key, so a pull change rebuilds just the rows showing it. */
  pullKey?: string;
  /** When the row's cached readiness stops being trusted (pull-summary.ts). */
  readyExpires?: number;
  /** The cached pull read the row was built from, for the refresh queue's staleness order. */
  pullChecked?: number;
  pullState?: PullRequestState;
  /**
   * What this build had already seen of the session's attention: its max(`attentionSeenAt`,
   * `promptedAt`). A session object sends it with its facts (`SessionFacts.seenAt`), so `owner`
   * can hide a `pr_ready` badge the owner has seen; one number, no storage operation.
   */
  seenAt?: number;
};

/**
 * Build one session's list row. This is the only place a row is built: the live listing and the
 * stored-row table both come through here, so a served row and its stored copy cannot differ.
 * The row is redacted with `ctx.secrets` as it is built, exactly as before.
 */
export async function buildSessionRow(
  ctx: SessionRowContext,
  conversationId: ConversationId,
  preload: RowPreload = {},
): Promise<BuiltSessionRow | undefined> {
  const { storage, harness, secrets, state } = ctx;
  const conversation = await harness.conversation(conversationId, BACKGROUND_CONTEXT);

  if (!conversation) return undefined;

  const metadata = await storage.get<SessionMetadata>(sessionMetadataKey(conversationId));
  // The live listing already has both from its page scan; any other build reads them together.

  const current =
    preload.tip === undefined || !("parent" in preload)
      ? await harness.commit(
          async (tx) => ({
            tip: await tx.latestEntryId(conversationId),
            parent: (await tx.conversation(conversationId))?.owner?.conversationId,
          }),
          BACKGROUND_CONTEXT,
        )
      : undefined;

  const tip = preload.tip ?? current?.tip;
  const parent = "parent" in preload ? preload.parent : current?.parent;
  const live = ctx.running.has(conversationId);
  const now = preload.now ?? Date.now();

  // `"key" in preload` separates "the page proved there is none" from "not preloaded".
  const [createdPull, status] = await Promise.all([
    "createdPull" in preload
      ? Promise.resolve(preload.createdPull)
      : storage.get<PullRequestRef>(`session-created-pr:${conversationId}`),
    "status" in preload
      ? Promise.resolve(preload.status)
      : storage.get<SessionStatus>(sessionStatusKey(conversationId)),
  ]);

  const transcript = await summarizeTranscript(
    conversation,
    storage,
    tip,
    secrets,
    ctx.redaction,
    "summary" in preload ? preload.summary : undefined,
  );

  const [agent, workspace, automation, activity] = await Promise.all([
    conversation.agent(BACKGROUND_CONTEXT),
    harness.snapshot(ConversationWorkspace, conversationId, BACKGROUND_CONTEXT),
    harness.snapshot(AutomationRunDoc, conversationId, BACKGROUND_CONTEXT),
    // Only running sessions say what they are doing; it costs a few newest entries.
    live ? sessionActivity(harness, conversationId, secrets).catch(() => undefined) : undefined,
  ]);

  // Read now, not when the run ended: waits and schedules end without an answered run too.
  const waits = (status || createdPull) && waitingOn(await ctx.pending(conversationId));

  // Opening the session, or the owner prompting it (promptedAt), sees what needed attention.
  const seenAt = Math.max(metadata?.attentionSeenAt ?? 0, metadata?.promptedAt ?? 0);

  // The pull request the row shows, its cached read (GitHub's state, title and diff size) and
  // whether that read still says it is ready to merge (attention.ts's pr_ready).
  const pull = createdPull ?? transcript?.pullRequest;

  const key = pull && pullSummaryKey(pull);

  const cached = key
    ? preload.pulls
      ? preload.pulls.get(key)
      : await storage.get<CachedPullSummary>(key)
    : undefined;

  // The row's pull fields, from the one function the remote-row merge and the row route apply:
  // the cached read's summary, whether `pr_ready` is due, and when that read expires.
  const pullFields = pullRow({
    namesPull: pull !== undefined,
    cached,
    now,
    created: createdPull !== undefined,
    waitingOn: waits,
    running: live,
  });

  // Needs attention (attention.ts): never while running, nor for what the owner has seen.
  const attentionInputs = live
    ? undefined
    : {
        running: false,
        failed: await runFailure(harness, storage, conversationId, secrets, state),
        question: status?.ask ? { at: status.at, text: redact(status.ask, secrets) } : undefined,
        // Only a PR it opened, once it no longer waits on CI or another session: a pr_checks wait
        // settles only after the automatic review has posted.
        pullReadySince: pullFields.readySince,
        seenAt,
      };

  let attention = attentionInputs && sessionAttention(attentionInputs);

  const review = ctx.reviews.has(String(conversationId));
  const run = automation?.run;

  const aliasOf = (id: ConversationId) =>
    ctx.alias ? ctx.alias(id) : Promise.resolve(ctx.aliases.get(id));

  const parentId = parent && ((await aliasOf(parent)) ?? String(parent));
  const updatedAt = Math.max(transcript?.updatedAt ?? 0, metadata?.createdAt ?? 0);

  // Workers are listed by creation until the owner prompts one, so only the sessions a
  // workspace ordered by (roots, the chief's, and workers kept as tabs) keep their order.
  const backfilled = { mutated: false };

  const promptedAt =
    metadata?.promptedAt ??
    (ctx.backfill && (!parentId || parentId === ctx.chief || metadata?.kept) && updatedAt
      ? await backfillPromptedAt(storage, conversationId, updatedAt, backfilled)
      : undefined);

  // A live listing already returns the fallback as promptedAt. Freezing it only changes that
  // view if the new seenAt hides the previously winning attention. In that case store the
  // post-freeze winner (there may be a newer, lower-priority reason) and publish it.
  if (
    ctx.fill &&
    attentionInputs &&
    attention &&
    promptedAt !== undefined &&
    attention.at <= promptedAt
  ) {
    attention = sessionAttention({ ...attentionInputs, seenAt: promptedAt });

    if (backfilled.mutated) state.mutated = true;
  } else if (!ctx.fill && backfilled.mutated) state.mutated = true;

  const deadline = pullFields.expiresAt;

  const row: SavedSession = {
    id: (await aliasOf(conversationId)) ?? String(conversationId),
    ...(metadata?.workspaceId && { workspaceId: metadata.workspaceId }),
    ...(metadata?.createdAt && { createdAt: metadata.createdAt }),
    model: agent.model?.modelId ?? "Existing session",
    thinkingLevel: agent.thinkingLevel,
    ...(metadata?.speed && { speed: metadata.speed }),
    ...(metadata?.autoFallback !== undefined && { autoFallback: metadata.autoFallback }),
    ...(metadata?.workerModel && { workerModel: metadata.workerModel }),
    ...(metadata?.workerFallbackModel && { workerFallbackModel: metadata.workerFallbackModel }),
    ...(metadata?.workerFallbackThinkingLevel && {
      workerFallbackThinkingLevel: metadata.workerFallbackThinkingLevel,
    }),
    ...(metadata?.workerFallbackSpeed && { workerFallbackSpeed: metadata.workerFallbackSpeed }),
    ...(metadata?.workerThinkingLevel && {
      workerThinkingLevel: metadata.workerThinkingLevel,
    }),
    ...(metadata?.workerSpeed && { workerSpeed: metadata.workerSpeed }),
    ...(metadata?.workerAutoFallback !== undefined && {
      workerAutoFallback: metadata.workerAutoFallback,
    }),
    title:
      (metadata?.title && redact(metadata.title, secrets)) ||
      ctx.reviews.get(String(conversationId)) ||
      reviewTitleOf(workspace) ||
      transcript?.title ||
      "Untitled session",
    repository: workspace?.config?.repository ?? "",
    ref: workspace?.config?.ref,
    updatedAt,
    ...(promptedAt !== undefined && { promptedAt }),
    archived: metadata?.archived ?? false,
    ...(metadata?.pinnedAt && { pinnedAt: metadata.pinnedAt }),
    ...(parentId && { parentId }),
    ...((parent || preload.spawned) && metadata?.kept && { kept: true }),
    ...(metadata?.orchestrator && { orchestrator: true }),
    ...(metadata?.orchestrator && transcript?.title && { area: transcript.title }),
    ...(run && !parent && { automationRun: { id: run.automationId, name: run.name } }),
    // Automatic reviews (github-inbox.ts admitGitHub) are the read-only sessions that no
    // automation run started; read-only automation runs stay in the sidebar, and so do
    // the chief's read-only (ask) delegations, which start workspaces of their own.
    ...(isReadOnly(workspace) &&
      !run &&
      !(parentId && parentId === ctx.chief) && { automation: "review" as const }),
    running: live,
    ...(activity && { activity }),
    // Saved redacted; redact again so a secret added since stays hidden too.
    ...(status &&
      waits && {
        status: { text: redact(status.text, secrets), waitingOn: waits, at: status.at },
      }),
    pullRequest:
      pull !== undefined && pullFields.summary !== undefined
        ? { ...pull, ...pullFields.summary }
        : pull,
    ...(attention && { attention }),
  };

  return {
    conversationId: String(conversationId),
    // The chief is titled by its name, never by its prompts.
    row:
      row.id === ctx.chief && ctx.chiefTitle ? { ...row, chief: true, title: ctx.chiefTitle } : row,
    review,
    pinned: review && !(metadata?.archived ?? false) && metadata?.pinnedAt !== undefined,
    ...(metadata?.workspaceId && { workspaceId: metadata.workspaceId }),
    ...(key && { pullKey: key }),
    ...(key && deadline !== undefined && { readyExpires: deadline }),
    ...(key && cached && { pullChecked: cached.checked, pullState: cached.summary.state }),
    seenAt,
  };
}

/** Read one pull request's cached summary into `into`, once per build pass. */
async function readPullCache(
  storage: DurableObjectStorage,
  into: Map<string, CachedPullSummary>,
  key: string,
) {
  if (into.has(key)) return;
  const cached = await storage.get<CachedPullSummary>(key);

  if (cached) into.set(key, cached);
}

/** Discover history, not just sessions created after this feature was deployed. */
export async function listSessions(
  harness: Harness,
  storage: DurableObjectStorage,
  secrets: readonly string[],
  /** What may wake a session by itself (agent.ts pendingWork), for its status's `waitingOn`. */
  pending: (conversationId: ConversationId) => Promise<PendingWork>,
  /** The chief of staff's session id: the sessions it spawns start workspaces of their own. */
  chief?: string,
  /** Which disjoint sidebar slice to build. `all` is the historical response. */
  scope: SessionScope = "all",
  /** Build one row for a deep link, without the doc reads of every other session. */
  only?: string,
  /** The chief's display name, which replaces its title. */
  chiefTitle?: string,
  /**
   * The sessions that run in their own Durable Object, as they last pushed their facts
   * (session-facts.ts). Absent while nothing is homed: then no remote row is merged, nothing is
   * read and this function does exactly what it did before session objects existed.
   */
  remote?: RemoteSessionsView,
  /**
   * The one clock this build stamps every row with (readiness freshness, attention). A caller
   * that compares two builds of the same request (the test-only drift check) passes the same
   * value to both, so a time-dependent badge is not read as drift.
   */
  now = Date.now(),
): Promise<{
  sessions: SavedSession[];
  /** Every row this pass built, for the stored-row table: a full scope builds them all. */
  built: BuiltSessionRow[];
  /** The owner edge and recorded workspace of every scanned session, not just the served ones. */
  lineage: SessionLineage;
  mutated: boolean;
  counts: SessionListCounts;
}> {
  const aliases = new Map<ConversationId, string>();
  // Every scanned session's owner edge and recorded workspace, including rows a scope leaves
  // out, so a scoped row can still find its workspace and a visible sidebar parent.
  const lineage = new Map<string, { parentId?: string; workspaceId?: string }>();
  const state = { mutated: false };
  const counts: SessionListCounts = { active: 0, archived: 0, reviews: 0, all: 0, pinned: 0 };
  let start: string | undefined;

  do {
    const page = await storage.list<ConversationId>({
      prefix: "session:",
      startAfter: start,
      limit: 1000,
    });

    for (const [key, id] of page) aliases.set(id, key.slice("session:".length));
    start = page.size === 1000 ? [...page.keys()].at(-1) : undefined;
  } while (start);

  const redaction = await redactionFingerprint(secrets);

  const running = await runningSessions(harness);

  const backfill = !(await storage.get(PROMPTED_BACKFILL_KEY));

  const reviews = reviewTitles(
    (await harness.snapshot(GitHubThreads, BACKGROUND_CONTEXT))?.threads,
  );

  const context: SessionRowContext = {
    harness,
    storage,
    secrets,
    redaction,
    aliases,
    running,
    reviews,
    chief,
    chiefTitle,
    backfill,
    pending,
    state,
  };

  const built: BuiltSessionRow[] = [];
  let cursor: Cursor | undefined;

  do {
    const page = await harness.commit(async (tx) => {
      const page = await tx.scanConversations({}, 100, cursor);
      const index = await tx.doc(SessionIndex);
      const records = [];

      for (const record of page.items) {
        // Make discovered pre-index conversations openable by their canonical ID too.
        if (!Object.hasOwn(index.ids, record.id)) {
          index.ids[record.id] = record.id;
          state.mutated = true;
        }

        records.push({ record, tip: await tx.latestEntryId(record.id) });
      }

      return { records, next: page.next };
    }, BACKGROUND_CONTEXT);

    // One batched metadata read per page decides the scope before any doc snapshot or per-session
    // work. Reviews are identified by their GitHub thread, also one read for the whole list.
    const metadataByKey = await getMany<SessionMetadata>(
      storage,
      page.records.map(({ record }) => sessionMetadataKey(record.id)),
    );

    for (const { record } of page.records) {
      const metadata = metadataByKey.get(sessionMetadataKey(record.id));
      const parent = record.owner?.conversationId;

      lineage.set(aliases.get(record.id) ?? String(record.id), {
        ...(parent && { parentId: aliases.get(parent) ?? String(parent) }),
        ...(metadata?.workspaceId && { workspaceId: metadata.workspaceId }),
      });
    }

    const included = page.records.filter(({ record }) => {
      const review = reviews.has(String(record.id));
      const metadata = metadataByKey.get(sessionMetadataKey(record.id));
      const archived = metadata?.archived ?? false;
      const publicId = aliases.get(record.id) ?? String(record.id);

      counts.all++;

      if (review && !archived && metadata?.pinnedAt !== undefined) counts.pinned++;

      if (review) counts.reviews++;
      else if (archived) counts.archived++;
      else counts.active++;

      if (only !== undefined && publicId !== only) return false;

      if (scope === "all") return true;

      // A pinned review is invisible to both Active and the unopened Archived section, but the
      // Pinned list must show it on a fresh load. This small projection overlaps Reviews.
      if (scope === "pinned") return review && !archived && metadata?.pinnedAt !== undefined;

      if (scope === "reviews") return review;

      if (scope === "archived") return archived && !review;

      return !archived && !review;
    });

    // One batched read for each row's saved summary, created PR and status, instead of three
    // separate round trips per session. Only included rows are fetched.
    const [summaries, createdPulls, statuses] = await Promise.all([
      getMany<TranscriptSummary>(
        storage,
        included.map(({ record }) => transcriptSummaryKey(record.id)),
      ),
      getMany<PullRequestRef>(
        storage,
        included.map(({ record }) => `session-created-pr:${record.id}`),
      ),
      getMany<SessionStatus>(
        storage,
        included.map(({ record }) => sessionStatusKey(record.id)),
      ),
    ]);

    // The pull requests these rows show, read in batches too: the cache supplies GitHub's state
    // and title, and its readiness decides a row's pr_ready attention.
    const pulls = new Map<string, CachedPullSummary>();

    for (const { record } of included) {
      const pull =
        createdPulls.get(`session-created-pr:${record.id}`) ??
        summaries.get(transcriptSummaryKey(record.id))?.pullRequest;

      if (pull) await readPullCache(storage, pulls, pullSummaryKey(pull));
    }

    // Keep cold backfill bounded without serializing every storage read across all sessions.
    for (let offset = 0; offset < included.length; offset += 8) {
      const batch = await Promise.all(
        included.slice(offset, offset + 8).map(({ record, tip }) =>
          buildSessionRow(context, record.id, {
            tip,
            parent: record.owner?.conversationId,
            summary: summaries.get(transcriptSummaryKey(record.id)) ?? null,
            createdPull: createdPulls.get(`session-created-pr:${record.id}`),
            status: statuses.get(sessionStatusKey(record.id)),
            pulls,
            now,
          }),
        ),
      );

      for (const row of batch) if (row) built.push(row);
    }

    cursor = page.next;
  } while (cursor);

  // A scoped build, or a single deep-link row, fills only some rows. Mark the one-time backfill
  // complete only after the full list, so the other sessions still get their `promptedAt`.
  if (backfill && scope === "all" && only === undefined) {
    await storage.put(PROMPTED_BACKFILL_KEY, Date.now());
    state.mutated = true;
  }

  // A stored row's parent that is not a stored row may be a session object's: keep that session's
  // edge for the workspace walk even when its own row is outside the scope (a remote session can
  // be a parent, so the walk must not lose it). With nothing homed there is no remote row to keep
  // an edge for, and the live build does no extra scan.
  const ancestors = new Set<string>();

  if (remote !== undefined) {
    const locals = new Set(lineage.keys());

    for (const edge of lineage.values())
      if (edge.parentId !== undefined && !locals.has(edge.parentId)) ancestors.add(edge.parentId);
  }

  // A session object's session is not a conversation here: its row, running dot and activity are
  // merged in by public id, with the parent `owner` recorded beside its home.
  const merged = mergeRemoteRows(
    built.map(({ row }) => row),
    remote,
    {
      ...(only === undefined ? { scope } : { scope, only }),
      ancestors,
    },
  );

  for (const [id, edge] of merged.lineage) lineage.set(id, edge);

  return {
    sessions: withWorkspaces(merged.rows, chief, lineage).sort(byUpdatedAt),
    built,
    lineage,
    mutated: state.mutated,
    // A remote row is not a conversation here, so the scan above cannot count it, but it is a row
    // the sidebar shows: the badges count it too, from the roll-up its own pushes keep (no scan).
    counts: remote?.counts === undefined ? counts : addCounts(counts, remote.counts),
  };
}

/**
 * Every session's workspace: spawned sessions join their root's, and a root recorded before
 * workspaces existed is a workspace of its own, keyed by its session ID. The chief of staff has
 * no repository to work in, so a session it spawns is a root: it starts its own workspace.
 */
export function withWorkspaces(
  sessions: readonly SavedSession[],
  chief?: string,
  lineage: SessionLineage = new Map(),
): SavedSession[] {
  const resolved = resolveWorkspaces(sessions, chief, lineage);

  return sessions.map((session) => {
    const workspace = resolved.get(session.id);

    if (!workspace) return session;

    return {
      ...session,
      workspaceId: workspace.workspaceId,
      ...(workspace.sidebarParentId !== undefined &&
        workspace.sidebarParentId !== session.parentId && {
          sidebarParentId: workspace.sidebarParentId,
        }),
    };
  });
}

/**
 * The scope-dependent workspace fields of each row in `sessions`: the workspace it belongs to
 * (its root's, or its own ID when it was recorded before workspaces existed) and, when the scope
 * leaves some of its ancestors out, the nearest one that is in it (`sidebarParentId`). The walk
 * uses `lineage`, which covers every session, not just the served ones.
 */
export function resolveWorkspaces(
  sessions: readonly {
    id: string;
    parentId?: string | undefined;
    workspaceId?: string | undefined;
  }[],
  chief?: string,
  lineage: SessionLineage = new Map(),
): Map<string, { workspaceId: string; sidebarParentId?: string }> {
  type Node = { id: string; parentId?: string | undefined; workspaceId?: string | undefined };

  const byId = new Map(sessions.map((session) => [session.id, session]));

  const info = (id: string) => {
    const known = lineage.get(id);

    if (known) return known;

    const session = byId.get(id);

    return session ? { parentId: session.parentId, workspaceId: session.workspaceId } : undefined;
  };

  const rootOf = (session: Node) => {
    let id = session.id;

    let current = info(id) ?? {
      parentId: session.parentId,
      workspaceId: session.workspaceId,
    };

    const seen = new Set([id]);

    while (current.parentId && current.parentId !== chief && !seen.has(current.parentId)) {
      const parent = info(current.parentId);

      if (!parent) break;
      seen.add(current.parentId);
      id = current.parentId;
      current = parent;
    }

    return { id, workspaceId: current.workspaceId ?? id };
  };

  const sidebarParentOf = (session: Node) => {
    let parent = info(session.id)?.parentId ?? session.parentId;

    const seen = new Set([session.id]);

    while (parent && parent !== chief && !seen.has(parent)) {
      if (byId.has(parent)) return parent;
      seen.add(parent);
      parent = info(parent)?.parentId;
    }
  };

  const resolved = new Map<string, { workspaceId: string; sidebarParentId?: string }>();

  for (const session of sessions) {
    const root = rootOf(session);
    const sidebarParent = sidebarParentOf(session);

    resolved.set(session.id, {
      workspaceId: root.workspaceId,
      ...(sidebarParent !== undefined && { sidebarParentId: sidebarParent }),
    });
  }

  return resolved;
}

/**
 * Names of the fields that differ between two lists of the same rows, never their values: the
 * drift check's output, so a log line can say what moved without saying what it said.
 */
export function driftFields(before: readonly SavedSession[], after: readonly SavedSession[]) {
  const old = new Map(before.map((row) => [row.id, row]));
  const fresh = new Map(after.map((row) => [row.id, row]));
  const fields = new Set<string>();

  for (const id of new Set([...old.keys(), ...fresh.keys()])) {
    const left = old.get(id);
    const right = fresh.get(id);

    if (!left || !right) {
      fields.add("rows");
      continue;
    }

    // SAFETY: these are the keys of two SavedSession rows, so each indexes both.
    const keys = new Set([...Object.keys(left), ...Object.keys(right)]) as Set<keyof SavedSession>;

    for (const key of keys)
      if (JSON.stringify(left[key]) !== JSON.stringify(right[key])) fields.add(key);
  }

  return fields.size ? [...fields].sort() : [];
}
