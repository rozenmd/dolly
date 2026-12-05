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
import { ConversationWorkspace, isReadOnly } from "./workspace";
import { redact } from "./diagnostics";
import type { SavedSession } from "./session-contracts";
import { SessionIndex } from "./coordination";
import { sessionMetadataKey, type SessionMetadata } from "./model-defaults";
import { AutomationRunDoc } from "./automations";
import { sessionActivity } from "./session-activity";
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
 * Titles for automatic pull request reviews, from the GitHub thread that started each one. Their
 * first prompt is the shared review instructions, so without this every review reads the same.
 */
export function reviewTitles(threads: Readonly<Record<string, { id: ConversationId }>> = {}) {
  const titles = new Map<string, string>();

  for (const [key, thread] of Object.entries(threads)) {
    const match = REVIEW_THREAD.exec(key);

    if (!match) continue;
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

type TranscriptSummary = {
  tip: EntryId;
  redaction: string;
  title: string;
  updatedAt: number;
  pullRequest?: PullRequestRef;
};

type Conversation = NonNullable<Awaited<ReturnType<Harness["conversation"]>>>;

/** Reuse the projection until the transcript advances or the redaction inputs change. */
async function summarizeTranscript(
  conversation: Conversation,
  storage: DurableObjectStorage,
  tip: EntryId | undefined,
  secrets: readonly string[],
  redaction: string,
): Promise<TranscriptSummary | undefined> {
  if (tip === undefined) return undefined;
  const key = `session-transcript-summary:${conversation.id}`;
  const saved = await storage.get<TranscriptSummary>(key);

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

/** Discover history, not just sessions created after this feature was deployed. */
export async function listSessions(
  harness: Harness,
  storage: DurableObjectStorage,
  secrets: readonly string[],
  /** What may wake a session by itself (agent.ts pendingWork), for its status's `waitingOn`. */
  pending: (conversationId: ConversationId) => Promise<PendingWork>,
  /** The chief of staff's session id: the sessions it spawns start workspaces of their own. */
  chief?: string,
  /** When a pull request was first seen ready to merge on its current head (attention.ts). */
  pullReadySince?: (pull: PullRequestRef) => Promise<number | undefined>,
): Promise<{ sessions: SavedSession[]; mutated: boolean }> {
  const aliases = new Map<ConversationId, string>();
  const state = { mutated: false };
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

  const redaction = Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(secrets))),
    ),
  ).join(",");

  const running = await harness.commit(async (tx) => {
    const live = new Set<ConversationId>();

    for (const status of LIVE_STATUSES) {
      let cursor: Cursor | undefined;

      do {
        const page = await tx.scanTasks({ status, background: false }, 100, cursor);

        for (const task of page.items) live.add(task.conversationId);
        cursor = page.next;
      } while (cursor);
    }

    return live;
  }, BACKGROUND_CONTEXT);

  const backfill = !(await storage.get(PROMPTED_BACKFILL_KEY));

  const reviews = reviewTitles(
    (await harness.snapshot(GitHubThreads, BACKGROUND_CONTEXT))?.threads,
  );

  const sessions: SavedSession[] = [];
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

    // Keep cold backfill bounded without serializing every storage read across all sessions.
    for (let offset = 0; offset < page.records.length; offset += 8) {
      const batch = await Promise.all(
        page.records.slice(offset, offset + 8).map(async ({ record, tip }) => {
          const conversation = await harness.conversation(record.id, BACKGROUND_CONTEXT);

          if (!conversation) return;

          const live = running.has(record.id);

          const [
            agent,
            workspace,
            metadata,
            transcript,
            createdPull,
            automation,
            activity,
            status,
          ] = await Promise.all([
            conversation.agent(BACKGROUND_CONTEXT),
            harness.snapshot(ConversationWorkspace, record.id, BACKGROUND_CONTEXT),
            storage.get<SessionMetadata>(sessionMetadataKey(record.id)),
            summarizeTranscript(conversation, storage, tip, secrets, redaction),
            storage.get<PullRequestRef>(`session-created-pr:${record.id}`),
            harness.snapshot(AutomationRunDoc, record.id, BACKGROUND_CONTEXT),
            // Only running sessions say what they are doing; it costs a few newest entries.
            live ? sessionActivity(harness, record.id, secrets).catch(() => undefined) : undefined,
            storage.get<SessionStatus>(sessionStatusKey(record.id)),
          ]);

          // Read now, not when the run ended: waits and schedules end without an answered run too.
          const waits = (status || createdPull) && waitingOn(await pending(record.id));

          // Needs attention (attention.ts): never while running, nor for what the owner has seen.
          const attention = live
            ? undefined
            : sessionAttention({
                running: false,
                failed: await runFailure(harness, storage, record.id, secrets, state),
                question: status?.ask
                  ? { at: status.at, text: redact(status.ask, secrets) }
                  : undefined,
                // Only a PR it opened, once it no longer waits on CI or another session: a
                // pr_checks wait settles only after the automatic review has posted.
                pullReadySince:
                  createdPull && (waits === "owner" || waits === "schedule")
                    ? await pullReadySince?.(createdPull)
                    : undefined,
                // Opening the session, or the owner prompting it (promptedAt), sees it.
                seenAt: Math.max(metadata?.attentionSeenAt ?? 0, metadata?.promptedAt ?? 0),
              });

          const run = automation?.run;

          const parent = record.owner?.conversationId;
          const parentId = parent && (aliases.get(parent) ?? String(parent));
          const updatedAt = Math.max(transcript?.updatedAt ?? 0, metadata?.createdAt ?? 0);

          // Workers are listed by creation until the owner prompts one, so only the sessions a
          // workspace ordered by (roots, the chief's, and workers kept as tabs) keep their order.
          const promptedAt =
            metadata?.promptedAt ??
            (backfill && (!parentId || parentId === chief || metadata?.kept) && updatedAt
              ? await backfillPromptedAt(storage, record.id, updatedAt, state)
              : undefined);

          return {
            id: aliases.get(record.id) ?? String(record.id),
            ...(metadata?.workspaceId && { workspaceId: metadata.workspaceId }),
            ...(metadata?.createdAt && { createdAt: metadata.createdAt }),
            model: agent.model?.modelId ?? "Existing session",
            thinkingLevel: agent.thinkingLevel,
            ...(metadata?.speed && { speed: metadata.speed }),
            ...(metadata?.autoFallback !== undefined && { autoFallback: metadata.autoFallback }),
            ...(metadata?.workerModel && { workerModel: metadata.workerModel }),
            ...(metadata?.workerThinkingLevel && {
              workerThinkingLevel: metadata.workerThinkingLevel,
            }),
            ...(metadata?.workerSpeed && { workerSpeed: metadata.workerSpeed }),
            ...(metadata?.workerAutoFallback !== undefined && {
              workerAutoFallback: metadata.workerAutoFallback,
            }),
            title:
              (metadata?.title && redact(metadata.title, secrets)) ||
              reviews.get(String(record.id)) ||
              transcript?.title ||
              "Untitled session",
            repository: workspace?.config?.repository ?? "",
            ref: workspace?.config?.ref,
            updatedAt,
            ...(promptedAt !== undefined && { promptedAt }),
            archived: metadata?.archived ?? false,
            ...(metadata?.pinnedAt && { pinnedAt: metadata.pinnedAt }),
            ...(parentId && { parentId }),
            ...(parent && metadata?.kept && { kept: true }),
            ...(metadata?.orchestrator && { orchestrator: true }),
            ...(metadata?.orchestrator && transcript?.title && { area: transcript.title }),
            ...(run && !parent && { automationRun: { id: run.automationId, name: run.name } }),
            // Automatic reviews (github-inbox.ts admitGitHub) are the read-only sessions that no
            // automation run started; read-only automation runs stay in the sidebar, and so do
            // the chief's read-only (ask) delegations, which start workspaces of their own.
            ...(isReadOnly(workspace) &&
              !run &&
              !(parentId && parentId === chief) && { automation: "review" as const }),
            running: live,
            ...(activity && { activity }),
            // Saved redacted; redact again so a secret added since stays hidden too.
            ...(status &&
              waits && {
                status: { text: redact(status.text, secrets), waitingOn: waits, at: status.at },
              }),
            pullRequest: createdPull ?? transcript?.pullRequest,
            ...(attention && { attention }),
          } satisfies SavedSession;
        }),
      );

      for (const session of batch) if (session) sessions.push(session);
    }

    cursor = page.next;
  } while (cursor);

  if (backfill) {
    await storage.put(PROMPTED_BACKFILL_KEY, Date.now());
    state.mutated = true;
  }

  return {
    sessions: withWorkspaces(sessions, chief).sort(
      (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id),
    ),
    mutated: state.mutated,
  };
}

/**
 * Every session's workspace: spawned sessions join their root's, and a root recorded before
 * workspaces existed is a workspace of its own, keyed by its session ID. The chief of staff has
 * no repository to work in, so a session it spawns is a root: it starts its own workspace.
 */
export function withWorkspaces(sessions: readonly SavedSession[], chief?: string): SavedSession[] {
  const byId = new Map(sessions.map((session) => [session.id, session]));

  return sessions.map((session) => {
    let root = session;
    const seen = new Set([session.id]);

    while (root.parentId && root.parentId !== chief && !seen.has(root.parentId)) {
      const parent = byId.get(root.parentId);

      if (!parent) break;
      seen.add(parent.id);
      root = parent;
    }

    return { ...session, workspaceId: root.workspaceId ?? root.id };
  });
}
