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
import {
  currentSessionModels,
  type PullRequestState,
  type SavedSession,
  type SessionScope,
} from "./session-contracts";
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

const REVIEW_THREAD = /^review:([\w.-]+\/[\w.-]+)#(\d+)(?:@([0-9a-f]+))?$/i;

function reviewTitleOf(workspace: WorkspaceState | null | undefined) {
  const target = workspace?.reviewTarget;

  return target === undefined
    ? undefined
    : `Review ${target.repository}#${target.number} at ${target.sha.slice(0, 7)}`;
}

export function reviewTitles(threads: Readonly<Record<string, { id?: ConversationId }>> = {}) {
  const titles = new Map<string, string>();

  for (const [key, thread] of Object.entries(threads)) {
    const match = REVIEW_THREAD.exec(key);

    if (!match) continue;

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

export const PROMPTED_BACKFILL_KEY = "session-prompted-backfill";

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

export async function runningSessions(harness: Harness) {
  return harness.commit(async (tx) => {
    const live = new Set<ConversationId>();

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
  titleEntryId?: EntryId | null;
  updatedAt: number;
  pullRequest?: PullRequestRef;
};

type Conversation = NonNullable<Awaited<ReturnType<Harness["conversation"]>>>;

const transcriptSummaryKey = (id: ConversationId) => `session-transcript-summary:${id}`;

export async function recordedTaskPull(storage: DurableObjectStorage, id: ConversationId) {
  const createdKey = `session-created-pr:${id}`;
  const transcriptKey = transcriptSummaryKey(id);

  const records = await storage.get<PullRequestRef | TranscriptSummary>([
    createdKey,
    transcriptKey,
  ]);

  const created = records.get(createdKey);
  const transcript = records.get(transcriptKey);

  const pull =
    created && "repository" in created
      ? created
      : transcript && "tip" in transcript
        ? transcript.pullRequest
        : undefined;

  return pull === undefined ? [] : [{ repository: pull.repository, number: pull.number }];
}

async function getMany<T>(storage: DurableObjectStorage, keys: readonly string[]) {
  const found = new Map<string, T>();

  for (let offset = 0; offset < keys.length; offset += 100) {
    const page = await storage.get<T>(keys.slice(offset, offset + 100));

    for (const [key, value] of page) found.set(key, value);
  }

  return found;
}

function titleFromEntry(entry: EntryRecord, secrets: readonly string[]) {
  const prompt = entry.model?.find((message) => message.role === "user");

  if (!prompt) return "";

  const text = Schema.is(Schema.String)(prompt.content)
    ? prompt.content
    : prompt.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

  return redact(text.trim().split("\n")[0] ?? "", secrets).slice(0, 80);
}

async function rebuildTitle(
  conversation: Conversation,
  tip: EntryId,
  locator: TranscriptSummary["titleEntryId"],
  secrets: readonly string[],
  work?: SessionListWork,
) {
  if (locator === null) return "";

  if (locator === undefined || !Number.isSafeInteger(locator) || locator <= 0 || locator > tip)
    return undefined;

  const { items } = await conversation.entries(
    { minEntryId: locator, maxEntryId: locator },
    1,
    undefined,
    BACKGROUND_CONTEXT,
  );

  if (work) work.summaryEntriesRead += items.length;
  const [entry] = items;

  if (entry?.conversationId !== conversation.id || entry.id !== locator) return undefined;

  return titleFromEntry(entry, secrets) || undefined;
}

async function summarizeTranscript(
  conversation: Conversation,
  storage: DurableObjectStorage,
  tip: EntryId | undefined,
  secrets: readonly string[],
  redaction: string,

  preloaded?: TranscriptSummary | null,
  work?: SessionListWork,
): Promise<TranscriptSummary | undefined> {
  if (tip === undefined) return undefined;
  const key = transcriptSummaryKey(conversation.id);

  const saved =
    preloaded === undefined ? await storage.get<TranscriptSummary>(key) : (preloaded ?? undefined);

  if (saved?.tip === tip && saved.redaction === redaction) {
    if (work) work.summaryCacheHits++;

    return saved;
  }

  if (work) {
    work.summaryCacheMisses++;

    if (!saved) work.summaryCacheMissesAbsent++;
    else if (saved.tip !== tip) work.summaryCacheMissesTranscriptChanged++;
    else work.summaryCacheMissesSecretsOnly++;
  }

  if (saved?.tip === tip) {
    const title = await rebuildTitle(conversation, tip, saved.titleEntryId, secrets, work);

    if (title !== undefined) {
      const summary = { ...saved, redaction, title };
      await storage.put(key, summary);

      if (work) work.summaryTitlesRebuilt++;

      return summary;
    }
  }

  let title = saved?.redaction === redaction ? saved.title : "";
  let titleEntryId = title ? (saved?.titleEntryId ?? undefined) : undefined;
  let history: Cursor | undefined;

  while (!title) {
    const entries = await conversation.entries(
      { order: "ascending", maxEntryId: tip },
      50,
      history,
      BACKGROUND_CONTEXT,
    );

    if (work) work.summaryEntriesRead += entries.items.length;

    for (const entry of entries.items) {
      title = titleFromEntry(entry, secrets);

      if (title) {
        titleEntryId = entry.id;
        break;
      }
    }

    history = entries.next;

    if (!history) break;
  }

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

    if (work) work.summaryEntriesRead += page.items.length;

    scanned += page.items.length;
    cursor = page.next;
  } while ((!updatedAt || checkingPull) && cursor && scanned < PULL_SCAN_LIMIT);

  const locator = title ? titleEntryId : null;

  const summary = {
    tip,
    redaction,
    title,
    ...(locator !== undefined && { titleEntryId: locator }),
    updatedAt,
    pullRequest: pullRequest ?? fallbackPull,
  };

  await storage.put(key, summary);

  return summary;
}

const OWNER_FAILURES = new Set([
  "model_error",
  "no_model",
  "faulted",
  "orphaned",
  "interrupted",
  "restart_limit",
  "turn_limit",
]);

const FAILURE_CHARS = 200;

const runFailureKey = (conversationId: ConversationId) => `session-run-failure:${conversationId}`;

type SeenFailure = { task: string; at: number };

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

export type SessionListCounts = {
  active: number;
  archived: number;
  reviews: number;
  all: number;

  pinned: number;
};

export const NO_COUNTS: SessionListCounts = {
  active: 0,
  archived: 0,
  reviews: 0,
  all: 0,
  pinned: 0,
};

export async function redactionFingerprint(secrets: readonly string[]) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(secrets)),
  );

  return Array.from(new Uint8Array(digest)).join(",");
}

export type SessionListWork = {
  sessionsEnumerated: number;
  rowsBuilt: number;
  summaryCacheHits: number;
  summaryCacheMisses: number;
  summaryCacheMissesAbsent: number;
  summaryCacheMissesTranscriptChanged: number;
  summaryCacheMissesSecretsOnly: number;
  summaryTitlesRebuilt: number;
  summaryEntriesRead: number;
  storedRowsSelected: number;
};

export type SessionRowContext = {
  harness: Harness;
  storage: DurableObjectStorage;

  secrets: readonly string[];

  redaction: string;

  aliases: ReadonlyMap<ConversationId, string>;

  alias?: (conversationId: ConversationId) => Promise<string | undefined>;

  running: ReadonlySet<ConversationId>;

  reviews: ReadonlyMap<string, string>;

  chief?: string | undefined;

  chiefTitle?: string | undefined;

  backfill: boolean;

  pending: (conversationId: ConversationId) => Promise<PendingWork>;

  fill?: boolean;

  state: { mutated: boolean };
  work?: SessionListWork | undefined;
};

export type RowPreload = {
  tip?: EntryId | undefined;

  parent?: ConversationId | undefined;

  spawned?: boolean | undefined;

  summary?: TranscriptSummary | null;

  createdPull?: PullRequestRef | undefined;

  status?: SessionStatus | undefined;

  pulls?: ReadonlyMap<string, CachedPullSummary> | undefined;

  now?: number | undefined;
};

export type SessionLineage = ReadonlyMap<string, { parentId?: string; workspaceId?: string }>;

export type BuiltSessionRow = {
  conversationId: string;
  row: SavedSession;

  review: boolean;

  pinned: boolean;

  workspaceId?: string;

  pullKey?: string;

  readyExpires?: number;

  pullChecked?: number;
  pullState?: PullRequestState;

  seenAt?: number;
};

export async function buildSessionRow(
  ctx: SessionRowContext,
  conversationId: ConversationId,
  preload: RowPreload = {},
): Promise<BuiltSessionRow | undefined> {
  const { storage, harness, secrets, state } = ctx;
  const conversation = await harness.conversation(conversationId, BACKGROUND_CONTEXT);

  if (!conversation) return undefined;

  const metadata = await storage.get<SessionMetadata>(sessionMetadataKey(conversationId));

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
    ctx.work,
  );

  const [agent, workspace, automation, activity] = await Promise.all([
    conversation.agent(BACKGROUND_CONTEXT),
    harness.snapshot(ConversationWorkspace, conversationId, BACKGROUND_CONTEXT),
    harness.snapshot(AutomationRunDoc, conversationId, BACKGROUND_CONTEXT),

    live ? sessionActivity(harness, conversationId, secrets).catch(() => undefined) : undefined,
  ]);

  const waits = (status || createdPull) && waitingOn(await ctx.pending(conversationId));

  const seenAt = Math.max(metadata?.attentionSeenAt ?? 0, metadata?.promptedAt ?? 0);

  const pull = createdPull ?? transcript?.pullRequest;

  const key = pull && pullSummaryKey(pull);

  const cached = key
    ? preload.pulls
      ? preload.pulls.get(key)
      : await storage.get<CachedPullSummary>(key)
    : undefined;

  const pullFields = pullRow({
    namesPull: pull !== undefined,
    cached,
    now,
    created: createdPull !== undefined,
    waitingOn: waits,
    running: live,
  });

  const attentionInputs = live
    ? undefined
    : {
        running: false,
        failed: await runFailure(harness, storage, conversationId, secrets, state),
        question: status?.ask ? { at: status.at, text: redact(status.ask, secrets) } : undefined,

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

  const backfilled = { mutated: false };

  const promptedAt =
    metadata?.promptedAt ??
    (ctx.backfill && (!parentId || parentId === ctx.chief || metadata?.kept) && updatedAt
      ? await backfillPromptedAt(storage, conversationId, updatedAt, backfilled)
      : undefined);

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

  const id = (await aliasOf(conversationId)) ?? String(conversationId);

  const row = currentSessionModels({
    id,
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
    ...(!metadata?.archived &&
      metadata?.standingProposals?.connection && { connectionProposal: true }),
    ...(metadata?.pinnedAt && { pinnedAt: metadata.pinnedAt }),
    ...(parentId && { parentId }),
    ...((parent || preload.spawned) && metadata?.kept && { kept: true }),
    ...(metadata?.orchestrator && { orchestrator: true }),
    ...(metadata?.orchestrator &&
      (metadata.scopeDescription === undefined || metadata.legacyScope) &&
      transcript?.title && { area: transcript.title }),
    ...((metadata?.orchestrator || metadata?.chief || id === ctx.chief) && {
      ...(metadata?.scopeDescription && {
        scopeDescription: redact(metadata.scopeDescription, secrets),
      }),
      ...(metadata?.scopeChange &&
        metadata.scopeChange.current === metadata.scopeDescription && {
          scopeChange: {
            updatedBy: metadata.scopeChange.updatedBy,
            updatedAt: metadata.scopeChange.updatedAt,
            previous:
              metadata.scopeChange.previous === null
                ? null
                : redact(metadata.scopeChange.previous, secrets),
          },
        }),
    }),
    ...(run && !parent && { automationRun: { id: run.automationId, name: run.name } }),

    ...(isReadOnly(workspace) &&
      !run &&
      !(parentId && parentId === ctx.chief) && { automation: "review" as const }),
    running: live,
    ...(activity && { activity }),

    ...(status &&
      waits && {
        status: { text: redact(status.text, secrets), waitingOn: waits, at: status.at },
      }),
    pullRequest:
      pull !== undefined && pullFields.summary !== undefined
        ? { ...pull, ...pullFields.summary }
        : pull,
    ...(attention && { attention }),
  });

  if (ctx.work) ctx.work.rowsBuilt++;

  return {
    conversationId: String(conversationId),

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

async function readPullCache(
  storage: DurableObjectStorage,
  into: Map<string, CachedPullSummary>,
  key: string,
) {
  if (into.has(key)) return;
  const cached = await storage.get<CachedPullSummary>(key);

  if (cached) into.set(key, cached);
}

export async function listSessions(
  harness: Harness,
  storage: DurableObjectStorage,
  secrets: readonly string[],

  pending: (conversationId: ConversationId) => Promise<PendingWork>,

  chief?: string,

  scope: SessionScope = "all",

  only?: string,

  chiefTitle?: string,

  remote?: RemoteSessionsView,

  now = Date.now(),
  work?: SessionListWork,
): Promise<{
  sessions: SavedSession[];

  built: BuiltSessionRow[];

  lineage: SessionLineage;
  mutated: boolean;
  counts: SessionListCounts;
}> {
  const aliases = new Map<ConversationId, string>();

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
    work,
  };

  const built: BuiltSessionRow[] = [];
  let cursor: Cursor | undefined;

  do {
    const page = await harness.commit(async (tx) => {
      const page = await tx.scanConversations({}, 100, cursor);
      const index = await tx.doc(SessionIndex);
      const records = [];

      for (const record of page.items) {
        if (!Object.hasOwn(index.ids, record.id)) {
          index.ids[record.id] = record.id;
          state.mutated = true;
        }

        records.push({ record, tip: await tx.latestEntryId(record.id) });
      }

      return { records, next: page.next };
    }, BACKGROUND_CONTEXT);

    if (work) work.sessionsEnumerated += page.records.length;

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

      if (scope === "pinned") return review && !archived && metadata?.pinnedAt !== undefined;

      if (scope === "reviews") return review;

      if (scope === "archived") return archived && !review;

      return !archived && !review;
    });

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

    const pulls = new Map<string, CachedPullSummary>();

    for (const { record } of included) {
      const pull =
        createdPulls.get(`session-created-pr:${record.id}`) ??
        summaries.get(transcriptSummaryKey(record.id))?.pullRequest;

      if (pull) await readPullCache(storage, pulls, pullSummaryKey(pull));
    }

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

  if (backfill && scope === "all" && only === undefined) {
    await storage.put(PROMPTED_BACKFILL_KEY, Date.now());
    state.mutated = true;
  }

  const ancestors = new Set<string>();

  if (remote !== undefined) {
    const locals = new Set(lineage.keys());

    for (const edge of lineage.values())
      if (edge.parentId !== undefined && !locals.has(edge.parentId)) ancestors.add(edge.parentId);
  }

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

    counts: remote?.counts === undefined ? counts : addCounts(counts, remote.counts),
  };
}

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
