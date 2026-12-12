import { ASK_OWNER_TOOL_NAME } from "./attention";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  AgentDoc,
  configure,
  defineDoc,
  defineTask,
  defineTool,
  type ConversationId,
  type Cursor,
  type EntryRecord,
  type Harness,
  type ToolExecutionResult,
  type ToolRegistration,
  type Tx,
} from "@earendil-works/pi-durable";
import type { ToolCall } from "@earendil-works/pi-ai";
import {
  bool,
  int,
  obj,
  oneOf,
  opt,
  str,
  type Schema as JsonSchema,
} from "@earendil-works/pi-schema";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import {
  ConversationWorkspace,
  READ_ONLY_TOOLS,
  isReadOnly,
  workspaceConfig,
  type WorkspaceState,
} from "./workspace";
import { DEFAULT_THINKING_LEVEL, SessionModel, modelProvider, type Speed } from "./models";
import { fallbackEffort, normalizeEffort, type Effort } from "./model-capabilities";
import { attempt } from "./operations";
import { redact } from "./diagnostics";
import {
  REMOTE_CHILD_PLACEHOLDER,
  type RemoteChildConfig,
  type RemoteSessions,
  type RemoteStatus,
} from "./session-remote";
import { anyLive, scanLive } from "./task-scans";
import {
  sessionNoticeMessage,
  workerFailureMessage,
  workerReportMessage,
} from "./child-report-message";
import {
  buildChildSessionPrompt,
  evidenceFromTranscript,
  formatHandoffEvidence,
  lastReply,
  lastReplyTail,
  type ChildCheckout,
  type EvidenceState,
  type HandoffEvidence,
} from "./child-report";

/**
 * Child sessions: spawn_task, send_to_session, task_status and cancel_task.
 *
 * A session delegates a self-contained task with spawn_task and gets the child's id back at once;
 * the child runs in the background and its parent is never held open waiting. The child is told
 * to report back as its last action with send_to_session, which attaches facts computed from its
 * transcript (child-report.ts). The parent can end its turn and wait with wait_for kind
 * session_turn (ci-wait.ts), look in with task_status, follow up with send_to_session and stop it
 * with cancel_task. A worker whose run dies can't report, so the server tells its parent once.
 */

/** A session at this spawn depth may not spawn further: a spawned child may spawn one grandchild. */
export const MAX_SPAWN_DEPTH = 2;

/**
 * The oldest remote children in `children`, at most REMOTE_STATUS_LOOKUPS of them: the ones a
 * prune may ask about, since `pruneChildren` forgets the oldest entries first.
 */
const oldestRemote = (children: Readonly<Record<string, Child>>) =>
  Object.values(children)
    .filter(isRemote)
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
    .slice(0, REMOTE_STATUS_LOOKUPS)
    .map(refOf);

/** Whether a children document is at a bound, so a spawn must prune before recording another. */
const crowdedChildren = (children: Readonly<Record<string, Child>>) =>
  Object.keys(children).length >= CHILDREN_KEPT ||
  JSON.stringify(children).length >= CHILDREN_BYTES - 1024;

/** list_children and the children HTTP route show at most this many, newest first, and a count. */
export const CHILDREN_LISTED = 50;

/**
 * How many remote children one list_children asks the object hosting each of them about: every
 * answer is a round trip to another object, so a page of them stays cheap and the rest read as
 * unknown.
 */
const REMOTE_STATUS_LOOKUPS = 10;

/**
 * How many remote children one cancel_task stops at a time: each is a round trip to another
 * object, so they go in batches of this many, and the cancel still reaches every one of them.
 */
export const REMOTE_STOP_LOOKUPS = 10;

/**
 * A session's Children document keeps at most this many children, and at most CHILDREN_BYTES of
 * them: it is one stored value (2 MB at most), rewritten on every spawn and read on every list,
 * wait and status. A spawn past either bound forgets the oldest settled children (pruneChildren).
 */
export const CHILDREN_KEPT = 500;
export const CHILDREN_BYTES = 256 * 1024;

const recordBytes = (key: string, child: Child) => key.length + JSON.stringify(child).length + 4;

/**
 * Forget the oldest settled children while the document is past CHILDREN_KEPT or CHILDREN_BYTES.
 * A child still working (or with work under it) is never forgotten, nor is `keep`. A remote child
 * runs in its own object, so it is forgotten only when `settledRemote` says a state-only read from
 * that object reported it not running (read before this commit, bounded); one that is running,
 * unknown or unreachable is kept, so the document can only pass its soft bounds while they run.
 * A forgotten
 * child stays a session: it leaves list_children and the HTTP children routes, task_status and
 * send_to_session reach it only as any other session, cancel_task and a no-id wait no longer
 * cover it, a retry of its requestId spawns anew, and a Slack thread stops hearing its reports.
 *
 * A remote child has no live task here, so it counts as settled whenever its entry is the oldest:
 * whether it works is its own object's business. Its report and status still name it by the id
 * recorded here, so forgetting one only loses the parent's record of it, as for a local child.
 */
export function pruneChildren(
  state: ChildrenState,
  working: ReadonlyMap<string, unknown>,
  keep: string,
  /** Remote children a state-only read reported not running: the only ones it may forget. */
  settledRemote: ReadonlySet<string> = new Set(),
) {
  const entries = Object.entries(state.children);
  let count = entries.length;
  let bytes = entries.reduce((sum, [key, child]) => sum + recordBytes(key, child), 0);
  const pruned: string[] = [];

  if (count <= CHILDREN_KEPT && bytes <= CHILDREN_BYTES) return pruned;

  entries.sort(([, a], [, b]) => (a.createdAt ?? 0) - (b.createdAt ?? 0));

  for (const [key, child] of entries) {
    if (count <= CHILDREN_KEPT && bytes <= CHILDREN_BYTES) break;

    if (key === keep || working.has(String(child.id))) continue;

    // A remote child works in its own object: only one that object said is not running goes.
    if (isRemote(child) && !settledRemote.has(refOf(child))) continue;

    bytes -= recordBytes(key, child);
    count--;
    delete state.children[key];
    pruned.push(String(child.id));
  }

  return pruned;
}

/** A worker that reported this recently doesn't need the server repeating it. */
const REPORT_GRACE_MS = 2 * 60_000;

/** Ceiling on failure notices per worker, so a session failing in a loop can't spam its parent. */
const BEACON_THROTTLE_MS = 10 * 60_000;

/** How much of a transcript one evidence read scans, newest first. */
const EVIDENCE_SCAN_ENTRIES = 2_000;

export type ChildMode = "ask" | "code" | "scratch";

/** Pi's ownership edges are authoritative for ancestry and recursive cancellation. */
export const SessionIndex = defineDoc<{ ids: Record<string, ConversationId> }>({
  kind: "app.session-index",
  version: 1,
  scope: "session",
  initial: () => ({ ids: {} }),
  checkpointWhen: () => false,
});

/** What a spawn records for a child, whichever object hosts it. */
type ChildFields = {
  model: string;
  /**
   * The task as the parent wrote it, without the worker briefing. Only children recorded before
   * titles and digests: a session may have hundreds of children, and every prompt kept here would
   * grow this one document past what a stored value may hold.
   */
  content?: string;
  /** The task's first line, as list_children and the sidebar title it. */
  title?: string;
  /** SHA-256 of the task, so a retry with the same requestId is matched to it. */
  digest?: string;
  /** Absent for children started before modes existed: they had their own checkout. */
  mode?: ChildMode;
  createdAt?: number;
  /** When the child last reported to this parent with send_to_session. */
  lastReportAt?: number;
  /** When the server last told this parent the child's run died. */
  notifiedAt?: number;
  /**
   * The run a remote child's failure notice was sent for (`notifyRemoteParentOfFailedRun`): a
   * retried notice for the same run finds it and sends nothing. Local children never write it.
   */
  notifiedRun?: string;
};

/**
 * A child in this object, as every child recorded before remote spawns was: its conversation id
 * is its name here. (Outside `owner` a conversation id is not a name at all: ids are small
 * integers per object and collide.) `remote` is absent on those records and nothing rewrites
 * them, so an old record keeps meaning exactly what it did.
 */
type LocalChild = ChildFields & { id: ConversationId; remote?: false };

/**
 * A child that runs in its own session object (`session-<public id>`). Its public id is the only
 * name that is unique, so `id` holds that, and no conversation here is its.
 */
type RemoteChildEntry = ChildFields & { id: string; remote: true };

type Child = LocalChild | RemoteChildEntry;

const isRemote = (child: Child): child is RemoteChildEntry => child.remote === true;

const isLocal = (child: Child): child is LocalChild => child.remote !== true;

/** A child's name outside its object: its public id when remote, its conversation id otherwise. */
const refOf = (child: Child) => String(child.id);

/**
 * What `reach` answers: a conversation of this object, or a remote child — which has no
 * conversation here, so it is named by the public id that its own object serves it under.
 */
type Reached =
  | { ok: true; target: ConversationId; remote?: undefined; child?: Child; parent: boolean }
  | { ok: true; target?: undefined; remote: string; child: RemoteChildEntry; parent: false }
  | { ok: false; error: string; target?: undefined; remote?: undefined; child?: undefined };

/** A remote child's own state, in task_status's words. */
const REMOTE_STATES: Record<RemoteStatus["state"], "running" | "done" | "error"> = {
  running: "running",
  error: "error",
  idle: "done",
};

/**
 * What a sender is told when its message went to the object hosting the target: that object owns the
 * target's turn, so whether the message joined one already in progress is nothing this object sees.
 */
const REMOTE_DELIVERY_RECEIPT =
  "It runs in its own session object, so the message was handed to the object hosting it: whether it joined a turn already in progress isn't visible from here.";

/**
 * The refusal a sender is told when the object hosting the target did not take the message: one
 * answer this build does not know, or a preflight that could not say. It names the target and no
 * other object, so a reader learns nothing about which side refused, and no raw operation message
 * ever stands in for a refusal.
 */
export function messageNotTaken(id: string) {
  return `\`${id}\` did not take the message.`;
}

/**
 * What a sender is told about a name no record places: `reach`'s answer for a name this object
 * cannot resolve, and `owner`'s for one its own records do not place in `deliverFrom`. One wording,
 * so a session object's refusals read exactly as they did before its last rung existed.
 */
export const noSuchSession = (id: string) => `No task/session with id \`${id}\`.`;

/** What a sender is told about a name outside its own family: `reach`'s refusal. */
export const notOwnTask = (id: string) =>
  `\`${id}\` is not a task this session spawned or its parent.`;

/** What a delivery did: handed to another object, folded into a running turn, or started one. */
export type DeliveryStatus = "sent" | "steered" | "started";

/** The words a sender is told for a status: the same whichever object delivered the message. */
export function deliveryReceipt(status: DeliveryStatus) {
  if (status === "sent") return REMOTE_DELIVERY_RECEIPT;

  return status === "steered"
    ? "It is mid-run, so the message is folded into its current turn at the next stopping point."
    : "It was idle, so the message started a new turn.";
}

export const Children = defineDoc<{ children: Record<string, Child> }>({
  kind: "app.children",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ children: {} }),
  checkpointWhen: () => false,
});

type ChildrenState = { children: Record<string, Child> };

// A completed background anchor retains the child ownership edge without keeping the parent busy.
export const Anchor = defineTask<null, { phase: "done" }, null>({
  name: "app.child-anchor",
  version: 1,
  initial: () => ({ phase: "done" }),
  phases: {
    done: (_, runtime, context) =>
      runtime.commit(
        () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
        context,
      ),
  },
  abort: (_, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
});

const DELIVERY = "app.child-delivery";

/**
 * The worker settings a child starts with: the speed and auto-fallback it runs at, and the worker
 * fallback its parent had saved (`fallbackTarget`), with `startedOn` when its worker model can't run
 * and it starts on that fallback instead. Its model and effort are not copied here: a spawned
 * worker hands its own children the ones it runs on at the time (Coordination.spawn).
 */
export type ChildStart = Pick<WorkerSettings, "speed" | "autoFallback"> & {
  /** The child is a spawned worker: its only fallback is the worker fallback its parent saved. */
  spawned?: boolean;
  fallbackTarget?: { model: string; thinkingLevel?: Effort; speed?: Speed };
  /** The child starts on its fallback because its worker model can't run: `from` is the model it should run on. */
  startedOn?: { from: string; to: string; returnThinkingLevel: Effort };
};

/**
 * Admits a child's first message. A conversation created in a commit can't take a submission in
 * that same commit (it must come before the commit's first table write), so this background task
 * admits it in its own. Deliveries from before reports went through send_to_session waited for the
 * answer here; rerun after an upgrade, they are admitted once more under the same request id.
 *
 * `start` carries the worker speed and auto-fallback in the task's durable input, and `prepare`
 * records them beside the child before its prompt goes in, so a restart between the spawn's
 * commit and its metadata write can't start the child without them. `prepare` must be idempotent.
 */
const deliveryTask = (prepare?: (child: ConversationId, start: ChildStart) => Promise<void>) =>
  defineTask<
    { childId: ConversationId; content: string; start?: ChildStart },
    { phase: "deliver" },
    { status: "delivered" }
  >({
    name: DELIVERY,
    version: 1,
    initial: () => ({ phase: "deliver" }),
    phases: {
      deliver: async (task, runtime, context) => {
        const child = await runtime.conversation(task.input.childId, context);

        if (!child) throw new Error("Child conversation missing");

        if (task.input.start && prepare) await prepare(task.input.childId, task.input.start);

        await runtime.commit(async (tx) => {
          await child.submit(tx, {
            type: "input",
            content: task.input.content,
            requestId: `delivery:${task.id}`,
            whenBusy: "steer",
          });

          return {
            status: "terminal",
            outcome: { status: "completed", result: { status: "delivered" } },
          };
        }, context);
      },
    },
    abort: (_, runtime, context) =>
      runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  });

type Delivery = ReturnType<typeof deliveryTask>;

export async function indexSession(tx: Tx, id: ConversationId) {
  (await tx.doc(SessionIndex)).ids[id] = id;
}

const findChild = (state: ChildrenState | undefined, id: ConversationId | string) =>
  Object.values(state?.children ?? {}).find((child) => String(child.id) === String(id));

/** A task's first line, as long as it is. */
const firstLine = (content: string) => content.trim().split("\n")[0] ?? "";

/**
 * The title stored with a child, from its task: its first line, redacted and then cut to 80
 * characters. In that order, as session-list.ts does for first-line titles: a secret cut at the
 * limit no longer matches the list it was cut from, so truncating first would store (and later
 * serve) a fragment of it that nothing redacts.
 */
const title = (content: string, secrets: readonly string[]) =>
  redact(firstLine(content), secrets).slice(0, 80);

/**
 * A child's title, from its record of either shape. A record with none is an older one: its task
 * line, masked with the list titles are stored against and only then cut, in the order {@link title}
 * stores them. Cutting first would leave a fragment of a secret crossing the limit that nothing
 * matches, and this line is served as a session's own title (`childTitle`), so it travels to
 * `owner`'s status answer and to another object's tool result.
 *
 * `secrets` is the list the caller already read: this helper never reads it, and a record with a
 * title does not use it at all. `Coordination.titleOfRecord` is the single-record reader, which
 * reads the list only for a record that has no title.
 */
const titleOf = (child: Child, secrets: readonly string[]) => {
  if (child.title !== undefined) return child.title;

  return redact(firstLine(child.content ?? ""), secrets).slice(0, 80);
};

/**
 * A child's title when the secrets to redact it against could not be read: it names nothing of the
 * task, because a list that failed half way holds none of the credentials read before it failed,
 * and a first line stored against it would keep a fragment of one for good.
 */
const UNTITLED_TASK = "Spawned task";

/** SHA-256 of a task, so a retry with the same request id is matched to the same content. */
export async function childPromptDigest(text: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));

  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Whether a stored child is the one `prompt` asked for. */
const samePrompt = (child: Child, prompt: string, digest: string) =>
  child.digest === undefined ? child.content === prompt : child.digest === digest;

type LiveTaskId = Awaited<ReturnType<Tx["scanTasks"]>>["items"][number]["id"];

/**
 * The direct children of `parent` that are working, or have a working session under them, each
 * with the live tasks that keep it working: read from the live tasks, not by visiting every
 * child, so a session with hundreds of finished children costs no more than one with a few. By
 * ownership, so a child no longer in Children (one an older version retired) can appear: callers
 * match it against the children they list. A task read: before the commit's first table write.
 *
 * A remote child never appears: it runs in its own object, where its live tasks are, and ownership
 * here records only conversations of this object. Callers therefore never see one as working,
 * which is why the sidebar's running dot for a remote child is a later change.
 */
export async function workingChildren(tx: Tx, parent: ConversationId) {
  const working = new Map<string, LiveTaskId[]>();
  // Each conversation's child of `parent`, or null when it is under none.
  const under = new Map<string, string | null>();

  const childOf = async (id: ConversationId) => {
    const known = under.get(String(id));

    if (known !== undefined) return known;

    // Up the ownership chain to the child of `parent` it sits under, if any.
    let current: ConversationId | undefined = id;
    let found: string | null = null;

    for (let hops = 0; current !== undefined && hops <= MAX_SPAWN_DEPTH; hops++) {
      const owner = await parentOf(tx, current);

      if (owner !== undefined && String(owner) === String(parent)) {
        found = String(current);

        break;
      }

      current = owner;
    }

    under.set(String(id), found);

    return found;
  };

  for (const status of LIVE)
    for (const query of [
      { status, background: false },
      { status, kind: DELIVERY },
    ]) {
      // The status alone reaches the query: filtering `background` or `kind` there walks the
      // object's whole task history (task-scans.ts).
      for (const task of (await scanLive(tx, query)).items) {
        const child = await childOf(task.conversationId);

        if (child !== null) working.set(child, [...(working.get(child) ?? []), task.id]);
      }
    }

  return working;
}

const LIVE = ["pending", "running", "waiting", "sleeping", "completing"] as const;

/**
 * Whether a conversation is working: a live run, or a first message still being admitted. Read
 * from task state, not a cached summary, so a prompt that is queued but not yet started counts.
 * A task read, so call it before the commit's first table write.
 *
 * Only this object's conversations are ever passed: a remote child's public id names no
 * conversation here, and subtreeOf/childrenOf leave remote children out, so no scan can match one
 * by number and read another object's session of the same id.
 */
export async function isWorking(tx: Tx, id: ConversationId) {
  for (const status of LIVE) {
    if (await anyLive(tx, { conversationId: id, status, background: false })) return true;

    if (await anyLive(tx, { conversationId: id, status, kind: DELIVERY })) return true;
  }

  return false;
}

/**
 * A session and every session under it, from each one's own Children doc. A session whose turn
 * ended while a child it spawned is still running is still working on its task.
 *
 * A remote child is left out: it runs in another object, so it is not a conversation here, and
 * nothing about it may be read as one (its public id is not a conversation id).
 */
export async function subtreeOf(
  harness: Harness,
  id: ConversationId,
  context: Context,
  /** Filled with the remote children of every session in the subtree, by public id. */
  remote: string[] = [],
) {
  const ids = [id];

  for (let index = 0; index < ids.length; index++) {
    const state = await harness.snapshot(Children, ids[index], context);

    for (const child of Object.values(state?.children ?? {}))
      if (isRemote(child)) remote.push(refOf(child));
      else ids.push(child.id);
  }

  return ids;
}

/** The sessions `id` spawned that run in their own objects, by public id. */
export async function remoteChildrenOf(harness: Harness, id: ConversationId, context: Context) {
  const state = await harness.snapshot(Children, id, context);

  return Object.values(state?.children ?? {})
    .filter(isRemote)
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
    .map(refOf);
}

/**
 * The sessions `id` spawned directly, oldest first, split by where they run: the conversations of
 * this object, and the public ids of children in their own session objects. One read of the
 * registry answers both, so a caller that must consider every child reads nothing twice.
 */
export async function childrenByHome(harness: Harness, id: ConversationId, context: Context) {
  const state = await harness.snapshot(Children, id, context);

  const entries = Object.values(state?.children ?? {}).sort(
    (a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0),
  );

  return {
    local: entries.filter(isLocal).map((child) => child.id),
    remote: entries.filter(isRemote).map(refOf),
  };
}

/**
 * The sessions `id` spawned directly, oldest first. Remote children are left out: every caller
 * reads a conversation here (what it is doing, when its turn ends), and a remote child's public
 * id names no conversation in this object.
 */
export async function childrenOf(harness: Harness, id: ConversationId, context: Context) {
  return (await childrenByHome(harness, id, context)).local;
}

/** The first of `ids` that is working, if any. Task reads: before the commit's first table write. */
export async function workingIn(tx: Tx, ids: readonly ConversationId[]) {
  for (const id of ids) if (await isWorking(tx, id)) return id;

  return undefined;
}

/** The first message still being admitted to a conversation, if any. Local conversations only. */
export async function pendingDelivery(tx: Tx, id: ConversationId) {
  for (const status of LIVE) {
    const delivery = await anyLive(tx, { conversationId: id, status, kind: DELIVERY });

    if (delivery) return delivery.id;
  }

  return undefined;
}

const parentOf = async (tx: Tx, id: ConversationId) =>
  (await tx.conversation(id))?.owner?.conversationId;

/**
 * Spawn hops from a session the owner started: 0 for a root session. Walked in this object's own
 * conversations, and only ever called for the session spawning here, which is local: a remote
 * child's public id resolves to no conversation and no owner.
 */
async function depthOf(tx: Tx, id: ConversationId) {
  let depth = 0;
  let record = await tx.conversation(id);

  while (record?.owner) {
    depth++;
    record = await tx.conversation(record.owner.conversationId);
  }

  return depth;
}

async function readTranscript(
  harness: Harness,
  id: ConversationId,
  limit: number,
  context: Context,
) {
  const conversation = await harness.conversation(id, context);

  if (!conversation) return [];
  const items: EntryRecord[] = [];
  let cursor: Cursor | undefined;

  do {
    const page = await conversation.entries({ order: "descending" }, 200, cursor, context);
    items.push(...page.items);
    cursor = page.next;
  } while (cursor && items.length < limit);

  return items.slice(0, limit).reverse();
}

const iso = (at: number) => new Date(at).toISOString();

function relTime(at: number, now: number) {
  const secs = Math.round((now - at) / 1000);

  if (secs < 60) return `${secs}s ago`;
  const mins = Math.round(secs / 60);

  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);

  if (hours < 24) return `${hours}h ago`;

  return `${Math.round(hours / 24)}d ago`;
}

const TEXT_LIMIT = 280;

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, TEXT_LIMIT);

const blockText = (content: readonly { type: string; text?: string }[]) =>
  content.flatMap((block) => (block.type === "text" && block.text ? [block.text] : [])).join(" ");

/** The newest `lines` transcript items, one per line: who, whether it failed, and its text. */
export function transcriptTail(
  entries: readonly EntryRecord[],
  lines: number,
  /**
   * Applied to each item's WHOLE text, before `oneLine` clips it: an answer that leaves this object
   * is masked first and cut second, because a secret cut at the limit no longer matches the stored
   * value and its fragment would be served (session-list.ts and `title` order it the same way).
   * Passed by both readers whose answer leaves — `Agent.status` and `Coordination.hostedStatus` —
   * and absent for the text a `task_status` renders inside this object.
   */
  mask?: (text: string) => string,
) {
  const clip = (text: string) => oneLine(mask === undefined ? text : mask(text));
  const items: string[] = [];

  for (const message of entries.flatMap((entry) => entry.model ?? [])) {
    if (message.role === "user")
      items.push(
        `• user: ${clip(Schema.is(Schema.String)(message.content) ? message.content : blockText(message.content))}`,
      );

    if (message.role === "assistant")
      for (const block of message.content) {
        if (block.type === "text" && block.text.trim())
          items.push(`• assistant: ${clip(block.text)}`);

        if (block.type === "toolCall")
          items.push(`• tool:${block.name}: ${clip(JSON.stringify(block.arguments))}`);
      }

    // An errored tool call rendering identically to a successful one is misleading in a status view.
    if (message.role === "toolResult")
      items.push(
        `• tool_result${message.isError ? " ✗" : ""}: ${clip(blockText(message.content))}`,
      );
  }

  return items.length ? items.slice(-lines).join("\n") : "_(no transcript yet)_";
}

/**
 * What may be asked of spawn: the task, and where and how it runs. It has no model, effort, speed
 * or fallback: those are the owner's (CoordinationDeps.workerSettings), and the tool's execute
 * names these fields one by one, so a call replayed from a checkpoint can't carry one in.
 */
export type SpawnInput = {
  prompt: string;
  requestId: string;
  repo?: string;
  branch?: string;
  isolatedWorktree?: boolean;
  mode?: ChildMode;
};

/**
 * The owner's own choice for a child, apart from spawn_task's input: only the owner's HTTP route
 * (Agent.spawnChild, POST /api/sessions/:id/children) may name the child's model.
 */
export type OwnerSpawn = {
  model?: string;
};

export type SpawnResult =
  | {
      ok: true;
      taskId: string;
      model: string;
      url: string;
      createdAt: number;
      /** The child runs in its own session object: its public id is the only name it has here. */
      remote?: true;
    }
  | { ok: false; error: string };

/** Why a session at `depth` may not spawn another child: the loop guard (MAX_SPAWN_DEPTH). */
const depthRefusal = (depth: number) =>
  `spawn_task refused: this session is already ${depth} spawn hops from a human-created session (max ${MAX_SPAWN_DEPTH}). Do the work here, or report back to your parent instead of delegating further.`;

/** A conversation this object serves, as spawn holds it once it has confirmed it exists. */
type ConversationHandle = NonNullable<Awaited<ReturnType<Harness["conversation"]>>>;

/**
 * What a remote spawn reads before it creates anything: the child a retry already recorded, the
 * depth a new child starts at, or why the spawn is refused. Nothing here writes.
 */
type RemotePlan =
  | { state: "recorded"; existing: Child }
  | { state: "fresh"; depth: number }
  | { state: "refused"; error: string };

/**
 * Everything spawn resolved before the child's own object takes over: the same model, effort,
 * worker start, workspace and repository a local child would get, so the two paths differ only in
 * where the child runs and which object writes its documents.
 */
type RemoteSpawn = {
  remote: RemoteSessions;
  parent: ConversationId;
  conversation: ConversationHandle;
  input: SpawnInput;
  context: Context;
  model: string;
  thinkingLevel: string | undefined;
  start: ChildStart;
  keepsAskOwner: boolean;
  mode: ChildMode;
  repository: string | undefined;
  sameRepository: boolean;
  branch: string | undefined;
  digest: string;
  now: number;
  ownerModel: string | undefined;
  parentWorkspace: WorkspaceState | undefined;
  /** The title the child is begun with and recorded under: its task's first line, redacted. */
  childTitle: string;
};

/** What a session's worker settings give its new children; see CoordinationDeps.workerSettings. */
export type WorkerSettings = {
  /** The model new children start on: the saved worker model while it runs, else its fallback. */
  model?: string;
  thinkingLevel?: string;
  speed?: Speed;
  autoFallback?: boolean;
  /** The worker fallback the owner saved for this session's children, when one is set. */
  fallback?: { model: string; thinkingLevel?: string | null; speed?: Speed | null };
  /** The saved worker model can't run, so children start on `fallback`, which stands in for `from`. */
  startedOn?: { from: string; reason: string };
  /** Why no child can start: the worker model can't run and no worker fallback takes its place. */
  error?: string;
};

/**
 * Where a session reports to the parent that spawned it, when that parent does not live in this
 * object: `owner` decides the destination from its own record and writes the report into the
 * parent's conversation (`childReport`), so a session object only relays the words.
 */
export type ParentReport = {
  /** The id of the parent this session reports to: the session that spawned it. */
  to: string;
  /** Hand the report to the object that writes it. Idempotent on `deliveryId`. */
  send(input: {
    message: string;
    deliveryId: string;
  }): Promise<{ ok: true; deliveryId: string; message: string } | { ok: false; error: string }>;
};

export type CoordinationDeps = {
  /**
   * The spawn depth this object records for a session, or undefined when it keeps none and the
   * conversation walk (`depthOf`) is the record — `owner`, where a session's depth is its chain of
   * parent conversations. A session object records the depth its adoption wrote, because the one
   * conversation it hosts has no parent conversation here to walk.
   */
  depth?: (id: ConversationId) => Promise<number | undefined>;
  /**
   * Whether a session is itself a spawned worker, whose own effort, speed and auto-fallback its
   * children start with — or undefined when this object cannot say and the conversation's own parent
   * is the record (`owner`). A session object was spawned by definition: its adoption record names
   * the parent, so its conversations have no owner here.
   */
  worker?: (id: ConversationId) => Promise<boolean | undefined>;
  /**
   * Where this object's session reports to its parent, when the parent lives in another object: a
   * session object's parent is the session that spawned it, and `owner` writes the report into that
   * parent's conversation. Undefined in `owner`, where a worker's parent is a conversation here and
   * `send` submits the report itself.
   */
  report?: () => ParentReport | undefined;
  /** Resolve a repository name the GitHub App can reach to its canonical owner/name, or throw. */
  repository?: (name: string, context: Context) => Promise<string>;
  /** Whether a session may reach sessions outside its own family: those started from the web app. */
  reachesAll?: (id: ConversationId) => Promise<boolean>;
  /**
   * Link the session a successful spawn named an issue for, or say why it could not. Called only
   * after the child exists, and never allowed to fail the spawn: the issue is metadata on the
   * child, and the answer says whether it was written.
   */
  issueLink?: (input: {
    parent: ConversationId;
    issue: string;
    child: string;
    requestId: string;
  }) => Promise<{ linked: boolean; reason?: string }>;
  /**
   * The session `id` names, when it is one `owner` created itself in an object of its own — a web
   * start, recorded by `home:` and `session-origin:` and no `child-parent:` — as the canonical
   * public id, or undefined. `send` asks it on a miss, so a sender that may reach every session can
   * message one of them; nothing else asks it, and it is a reach for a message only (task_status,
   * wait_for and cancel_task keep `reach`'s answer for such a session).
   *
   * `owner` answers from its own records alone, in one batched read, and without reading anything
   * when this deployment has recorded no home at all. It is the one object that keeps those
   * records: a session object answers nothing and touches no storage, because there `reachesAll`
   * reads any adopted conversation as web-started (its conversation is `ownerless`), so an answer
   * there would widen a spawned worker's reach to every session.
   */
  homedTarget?: (id: string) => Promise<string | undefined>;
  /**
   * Whether `id` could name a session in an object of its own on this deployment, answered from
   * memory: `owner` has recorded a home at all, and `id` has the 16-character shape
   * `mintObjectSessionId` is the only mint of. No storage read and no conversation read, and asked
   * before the sender's own origin and workspace are read, so a deployment that hosts nothing pays
   * nothing for a message that names nothing (and a target `owner` hosts pays nothing at all).
   */
  homedPossible?: (id: string) => boolean;
  /**
   * A session object's last rung in `send`, after `reach` and `homed` could not place `to`: ask
   * `owner` — the only object that keeps the `home:`, `child-parent:` and `session-origin:` records
   * deciding whether this session may message it — and answer what the delivery did. `owner`
   * delivers in the conversation it hosts, or forwards to the object hosting the target.
   *
   * Absent in `owner`: there `reach` and `homedTarget` already answer from its own records, so a
   * name neither could place costs no RPC. And nothing inside a session object may decide the
   * permission itself: there `reachesAll` reads the one adopted conversation as web-started whatever
   * spawned the session (it is `ownerless`), so an answer taken locally would widen every worker's
   * reach to every session.
   *
   * A build older than this field's `owner` does not answer the call at all: `send` then refuses in
   * `reach`'s words, the answer a miss had before this rung existed.
   */
  deliverFrom?: (input: {
    to: string;
    /** `session-message:from:<sender>:<deliveryId>`: unique per sender and message, so a retry is one. */
    requestId: string;
    content: string;
    whenBusy?: "steer" | "followUp";
    automated?: true;
  }) => Promise<{ ok: true; status?: DeliveryStatus } | { ok: false; error: string }>;
  /**
   * Whether `id` could name a session `statusElsewhere` answers for on this deployment, answered
   * from memory in either role. `statusElsewhere` asks it before it asks `owner` anything, so an id
   * that cannot name one costs no RPC and no read — including inside a session object, where
   * `homedPossible` answers false by design.
   *
   * In `owner` that is the 16-character shape a public id created in an object of its own has
   * (`mintObjectSessionId`): a session `owner` hosts is a conversation its own `reach` places. In a
   * session object it is any public id, because `owner` is the one object that can say whether such
   * an id names a session it hosts as a conversation (`statusFrom`'s own rung) or one in an object
   * of its own.
   */
  elsewhereId?: (id: string) => boolean;
  /**
   * `task_status` for a target that lives in an object of its own, when `reach` did not place it:
   * the "if every session were hosted in `owner`" rule, decided by the object that keeps the
   * records. `owner` answers it here from its own `home:`/`child-parent:`/`session-origin:` rows;
   * a session object relays it to `owner` (`statusFrom`), the only object that keeps them, so no
   * permission ever rests on a session object's own `reachesAll` — which reads every adopted
   * conversation as web-started. Undefined leaves `reach`'s refusal, and so does an `{ error }`.
   *
   * `readOnly` is the caller's own workspace, as a thunk: it lives in this object, so only this
   * object can read it, and it is asked only where main's veto would be — after the two family
   * edges, never before them. `owner` reads no workspace of its own: its widest leg
   * (`reachesEverySession`) already answers the same question from the same document, so it asks
   * the thunk not at all and a miss under a deployment that hosts nothing costs the reads it did.
   */
  statusElsewhere?: (
    caller: ConversationId,
    id: string,
    lines: number,
    readOnly: () => Promise<boolean>,
  ) => Promise<RemoteStatus | { error: string } | undefined>;
  /** A session's run is being stopped on purpose (cancel_task), so what it cuts off isn't a failure. */
  stopped?: (id: ConversationId) => Promise<void>;
  /**
   * `cancel_task` for a task `owner` hosts that `reach` could not place, asked by the session in an
   * object of its own that spawned it. `owner` decides from its own record of the target's parent
   * (`child-parent:`, the one thing main's rule needs) and answers in `cancel_task`'s own words;
   * undefined keeps this object's refusal, which is also main's answer for every task the caller
   * did not spawn.
   *
   * Absent in `owner`: a target it hosts is a conversation here, which `reach` places, and whether
   * it is the caller's child is the caller's own `Children` document — the same records main reads.
   * The caller is never an argument: a session object names itself from its own stored identity, as
   * on every call it makes (scripts/session-identity.test.mjs reads that at the call site).
   */
  cancelElsewhere?: (id: string) => Promise<string | undefined>;
  /** A session's link in the web app. */
  link?: (id: string) => Promise<string>;
  /** A session's title, as the sidebar shows it. */
  title?: (id: ConversationId) => Promise<string | undefined>;
  /**
   * Whether a session's children keep ask_owner: the chief of staff's, whose delegations start
   * workspaces of their own. Other workers hand decisions to their parent.
   */
  childrenAskOwner?: (id: ConversationId) => Promise<boolean>;
  /**
   * The owner's worker settings for a session's new children (Agent.workerSettings): the model
   * they get when no model is named, if it is usable now, and their effort, speed and
   * auto-fallback. Each absent field leaves children as they were before worker settings, and a
   * spawned worker hands its own settings down instead, its worker settings winning per field
   * (ownSettings).
   */
  workerSettings?: (id: ConversationId) => Promise<WorkerSettings>;
  /**
   * The effort, speed and auto-fallback a session has saved for its own runs (Agent.ownSettings):
   * what a spawned worker's own child starts with when the worker has no worker settings of its own.
   * On its fallback, that effort is the one it returns to. Its model is read from its agent, and
   * resolved by workerSettings above.
   */
  ownSettings?: (
    id: ConversationId,
  ) => Promise<Pick<WorkerSettings, "thinkingLevel" | "speed" | "autoFallback">>;
  /**
   * Why a child can't run on `model` now (its subscription isn't connected, or the account's
   * OpenCode Go list doesn't allow it), or undefined when it can.
   */
  modelUnavailable?: (model: string) => Promise<string | undefined>;
  /** The conversation a web app session's public id names, as list_sessions reports it. */
  alias?: (id: string) => Promise<ConversationId | undefined>;
  /**
   * Record a child just spawned at `createdAt` beside the owner's sessions (its metadata), with
   * the worker speed and auto-fallback it starts with.
   */
  spawned?: (id: ConversationId, createdAt: number, start: ChildStart) => Promise<void>;
  /**
   * Record the worker speed and auto-fallback a child starts with, where its metadata doesn't
   * have them yet; its first delivery calls it before the prompt goes in, and may call it again.
   */
  started?: (id: ConversationId, start: ChildStart) => Promise<void>;
  /**
   * The name a session's checkouts are named by outside this object (Agent.workspaceNameOf): the
   * sandbox that holds one and the branch it pushes, which a child that shares its parent's
   * checkout records as `sharedWith`. In `owner` the conversation id is already that name, so this
   * defaults to `String(id)`; a session object passes the id it adopted, or a shared child would
   * land in a sandbox named by a number that names another object's session.
   */
  workspaceName?: (id: ConversationId) => Promise<string>;
  /**
   * The address another session or `owner` reaches a session by (Agent.addressOf): what a remote
   * child records in `child-parent:` as its parent, what the session-objects allowlist names a
   * parent by, and the `from` a delivery carries. The same string as `workspaceName` today in both
   * homes, and defaulted the same way; asked separately so an address of its own never has to
   * rename a sandbox or a branch.
   */
  address?: (id: ConversationId) => Promise<string>;
  /**
   * Sessions that can be hosted in their own object (src/session-remote.ts, Agent). Absent, every
   * spawn creates a local conversation exactly as before; present, a spawn reads the stored
   * setting and may create the child in `session-<public id>` instead.
   */
  remote?: RemoteSessions;
  /**
   * The public id of the session that spawned the session object `publicId` names (the record
   * `create` keeps beside a remote child's home), or undefined when no such object was spawned
   * here. `reach` asks this before reading the caller's children document, so an id that names
   * nothing still costs one key read, as a misspelt one always did.
   */
  remoteParentOf?: (publicId: string) => Promise<string | undefined>;
  /**
   * The secrets every session title is redacted against, as titles are saved (Agent.titleSecrets:
   * the model credentials and the stored MCP secrets). A child's title is redacted before it is
   * cut, here and in its own object, so a stored title never holds half a secret the list it came
   * from can no longer match. Absent, titles are stored as their first line, as before.
   */
  titleSecrets?: () => Promise<readonly string[]>;
  /**
   * Name a child just spawned from its task, in the background: called without waiting, after its
   * metadata is recorded, while its first run starts. It must not throw.
   */
  titled?: (id: ConversationId, prompt: string) => void;
  now?: () => number;
};

const branchName = (branch: string) =>
  /^(?!\/|.*\/\/|.*\.\.|.*@\{|.*\.lock$)[\w./-]{1,200}$/.test(branch);

/**
 * The worker settings spawn_task may not name, one per setting the owner picks: the model, the
 * thinking effort (Pi's name for it), the speed and the auto-fallback. Every name here is a worker
 * choice by isWorkerChoiceField; none is offered in spawn_task's schema, and a call that names one
 * is refused.
 */
export const WORKER_CHOICE_FIELDS = [
  "model",
  "workerModel",
  "thinkingLevel",
  "effort",
  "speed",
  "autoFallback",
  "workerThinkingLevel",
  "workerSpeed",
  "workerAutoFallback",
] as const;

/**
 * Whether `field` names a worker's model, thinking effort, speed or fallback, which spawn_task
 * must neither offer nor accept. The rule covers these name families: `model` anywhere in the
 * name, a `worker` prefix, and `effort`, `speed`, `fallback` or `thinking` anywhere — so `modelId`,
 * `sessionModel`, `llmModel` and `workerFoo` are refused like `model` and `workerModel` are. It is
 * the schema's side of the guard: what guarantees a tool input cannot reach spawn is execute()'s
 * explicit field list, not this rule.
 */
export function isWorkerChoiceField(field: string) {
  const name = field.toLowerCase();

  return (
    name.includes("model") ||
    name.startsWith("worker") ||
    /effort|speed|fallback|thinking/.test(name)
  );
}

/** spawn_task's arguments as the model sees them: the task, and where and how it runs. */
const SPAWN_TASK_PARAMETERS = obj({
  prompt: str({
    minLength: 1,
    maxLength: 32_768,
    description:
      "Self-contained task prompt: scope, relevant files, constraints, acceptance criteria, and what to report.",
  }),
  repo: opt(
    str({
      maxLength: 201,
      description: "owner/name. Defaults to this session's repository.",
    }),
  ),
  branch: opt(
    str({
      maxLength: 200,
      description:
        "Branch for code mode when the child gets its own checkout. Implies its own checkout.",
    }),
  ),
  isolatedWorktree: opt(
    bool({
      description:
        "Code mode: give the child its own checkout and branch instead of sharing this session's, keeping the child/report-back link. The branch is dolly/session-<child id> unless branch is given.",
    }),
  ),
  mode: opt(
    oneOf(["ask", "code", "scratch"], {
      description:
        "'code' (default) can edit files and open PRs; 'ask' is read-only; 'scratch' has no repository.",
    }),
  ),
  issue: opt(
    str({
      maxLength: 32,
      description:
        "Optional issue key (e.g. ACME-12) in this session's own project; the spawned session is linked to it when the tracker accepts it.",
    }),
  ),
});

/**
 * spawn_task's guard, run when the tool is built and on every call: a schema that offers a worker's
 * model, effort, speed or fallback throws, so the tool never ships one; and a call that names one
 * is refused, with where the owner sets them, before anything runs. The closed schema would reject
 * it as an unknown field, and ignoring it would hide the attempt. Pi calls this before it validates
 * the arguments, and a throw settles the call as an invalid-arguments error the model reads, so no
 * task is created. Like dropUnknownFields (tool-schema.ts), it is pure, and Pi validates its result
 * against `parameters`. It is not the only layer: a checkpointed call is replayed into execute()
 * without this running again, so execute() names the fields spawn takes.
 */
export function refuseWorkerChoices<Args>(parameters: JsonSchema<Args>) {
  const { properties } = parameters;

  // Built here, not checked against a list: any field that names a worker's setting is refused.
  const offered = Predicate.isObject(properties)
    ? Object.keys(properties).filter(isWorkerChoiceField)
    : [];

  // Runs inside tools(): a guarded schema field fails tool registration for the whole session.
  if (offered.length > 0)
    throw new Error(
      `spawn_task's schema must not offer a worker's model, thinking effort or speed: it offers ${offered.join(", ")}`,
    );

  return (args: ToolCall["arguments"]): Args => {
    const named = Predicate.isObject(args) ? Object.keys(args).filter(isWorkerChoiceField) : [];

    if (named.length > 0)
      throw new Error(
        `spawn_task refused: it doesn't take ${named.join(", ")}. The owner sets a worker's model, thinking effort and speed in an orchestrator's or the chief's model menu, under Workers; otherwise a worker runs on this session's own model. No task was created: spawn again without ${named.join(", ")}.`,
      );

    // SAFETY: the arguments are not validated yet, as the model sent them. Pi validates them against
    // `parameters` before execute() sees them.
    return args as Args;
  };
}

export class Coordination {
  private readonly delivery: Delivery;

  /** Pi tasks to register with the harness: the child anchor and the first-message delivery. */
  readonly tasks: readonly [typeof Anchor, Delivery];

  constructor(
    private readonly getHarness: () => Harness,
    private readonly deps: CoordinationDeps = {},
  ) {
    this.delivery = deliveryTask(deps.started);
    this.tasks = [Anchor, this.delivery];
  }

  private get harness() {
    return this.getHarness();
  }

  /**
   * Which of `oldest` (remote children the spawn commit found over a bound) a state-only read from
   * their own object reports not running, for the prune that follows. Running, unknown and
   * unreachable children are left out, so they are kept.
   *
   * A child that starts a run between this read and the prune can be forgotten: its reports still
   * reach this object, which records them by the id it holds, but a request id that spilled out of
   * the registry no longer finds its entry — the durable spawn claim answers what it kept.
   */
  private async settledRemote(oldest: readonly string[]) {
    const remote = this.deps.remote;
    const settled = new Set<string>();

    if (!remote) return settled;

    for (const publicId of oldest) {
      try {
        const status = await remote.status(publicId, 1, { stateOnly: true });

        if (status.state !== "running") settled.add(publicId);
      } catch {
        // Unreachable is unknown, and unknown is kept.
      }
    }

    return settled;
  }

  /**
   * Prune a children document the spawn commit found over its bounds while holding remote
   * children: it can't ask their state inside a commit, so their state is read here and the prune
   * happens in a small commit of its own. Only a spawn at a bound pays for this. Best effort: the
   * child was created either way, so a failure leaves the document as it was.
   */
  private async pruneSettledRemote(
    parent: ConversationId,
    key: string,
    oldest: readonly string[],
    context: Context,
  ) {
    const settled = await this.settledRemote(oldest);

    try {
      const conversation = await this.harness.conversation(parent, context);

      await conversation?.commit(async (tx) => {
        const state = await tx.doc(Children, parent);

        if (!crowdedChildren(state.children)) return;

        // A task read, before this commit's first write.
        const working = await workingChildren(tx, parent);

        pruneChildren(state, working, key, settled);
      }, context);
    } catch {
      // The document keeps an entry it could have dropped; the next prune past the bound retries.
    }
  }

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  /**
   * Whether a session or any session under it is working: from the live tasks, so a session with
   * hundreds of children costs no more than one with none.
   */
  private async subtreeWorking(id: ConversationId, context: Context) {
    return this.harness.commit(
      async (tx) => (await isWorking(tx, id)) || (await workingChildren(tx, id)).size > 0,
      context,
    );
  }

  private async link(id: string) {
    return this.deps.link ? await this.deps.link(id) : `/session/${encodeURIComponent(id)}`;
  }

  resolve = Effect.fn("Coordination.resolve")((id: string) =>
    attempt("session.index", () => this.harness.snapshot(SessionIndex, BACKGROUND_CONTEXT)).pipe(
      Effect.map((index) => (Object.hasOwn(index?.ids ?? {}, id) ? index?.ids[id] : undefined)),
    ),
  );

  /**
   * A session `caller` may address: its own children and parent always, any other indexed
   * session only when it is allowed to reach every session.
   */
  /**
   * The remote child of `caller` named `id`, when it is one: the one name that reaches a session
   * running in its own object, which the session index cannot carry.
   *
   * A session object records the session it was spawned from, so an id that names nothing is
   * answered from that record and leaves the caller's children document unread; the registry is
   * read only for an id that record places here. An object that wires no record falls back to the
   * registry, which answers the same, only at the cost of one document read.
   */
  private async hostedChild(caller: ConversationId, id: string, context: Context) {
    const remoteParentOf = this.deps.remoteParentOf;

    if (remoteParentOf) {
      const parent = await remoteParentOf(id);

      if (parent === undefined) return undefined;

      // The recorded parent is an address, so the caller is named the same way.
      const callerName = this.deps.address ? await this.deps.address(caller) : String(caller);

      // Only the parent that spawned it may address it, as for a local child.
      if (parent !== callerName) return undefined;
    }

    const state = await this.harness.snapshot(Children, caller, context);

    return Object.values(state?.children ?? {}).find(
      (child): child is RemoteChildEntry => isRemote(child) && refOf(child) === id,
    );
  }

  private async reach(caller: ConversationId, id: string, context: Context): Promise<Reached> {
    const index = await this.harness.snapshot(SessionIndex, context);

    const indexed = (key: string) =>
      Object.hasOwn(index?.ids ?? {}, key) ? index?.ids[key] : undefined;

    const alias = await this.deps.alias?.(id);
    const target = indexed(id) ?? (alias === undefined ? undefined : indexed(String(alias)));

    if (target === undefined) {
      // A remote child of the caller: it has no conversation here, so the session index above
      // cannot name it. Its parent's registry does, by public id, and that id is how it is reached.
      const hosted = await this.hostedChild(caller, id, context);

      if (hosted) return { ok: true, remote: refOf(hosted), child: hosted, parent: false };

      return { ok: false as const, error: noSuchSession(id) };
    }

    const [state, parent] = await Promise.all([
      this.harness.snapshot(Children, caller, context),
      this.harness.commit((tx) => parentOf(tx, caller), context),
    ]);

    const child = findChild(state, target);

    if (child) return { ok: true as const, target, child, parent: false };

    if (parent !== undefined && String(parent) === String(target))
      return { ok: true as const, target, parent: true };

    // A read-only session (a reviewer, or a worker under one) stays within its own family: it
    // must not steer a writable session it didn't start.
    if (
      String(target) !== String(caller) &&
      !isReadOnly(await this.harness.snapshot(ConversationWorkspace, caller, context)) &&
      (await this.deps.reachesAll?.(caller))
    )
      return { ok: true as const, target, parent: false };

    return {
      ok: false as const,
      error: notOwnTask(id),
    };
  }

  /**
   * `send`'s last rung, after `reach` found nothing here: the session `id` names in an object of
   * its own, when `caller` may reach every session. `owner` created such a session itself, so it
   * has a home and an origin record and no parent, and it is no conversation here for `reach` to
   * name; `owner` is asked for it (`homedTarget`), in one batched read of those three records.
   *
   * The in-memory gate comes first and the permission second, and the batched read last: a
   * deployment with nothing homed, an id that cannot be one, and a sender that may not reach every
   * session each cost no storage read. A session object's `reachesAll` reads its adopted
   * conversation as web-started, which is why the answer has to come from `owner` and why its own
   * `homedTarget` answers nothing: nothing inside a session object may widen a worker's reach.
   */
  private async homed(
    caller: ConversationId,
    id: string,
    context: Context,
  ): Promise<string | undefined> {
    const homedTarget = this.deps.homedTarget;
    const possible = this.deps.homedPossible;

    if (homedTarget === undefined || possible === undefined) return undefined;

    // In memory first: `owner` answers whether it has recorded a home and whether `id` has the shape
    // of one, so a deployment that hosts nothing (or an id that cannot be homed) costs neither a
    // storage read nor a read of the sender's own origin and workspace.
    if (!possible(id)) return undefined;

    if (isReadOnly(await this.harness.snapshot(ConversationWorkspace, caller, context)))
      return undefined;

    if (!(await this.deps.reachesAll?.(caller))) return undefined;

    return await homedTarget(id);
  }

  /**
   * Hand `input.message` to the object hosting the session `target` names, and answer the sender
   * with the receipt. The one path to a session that lives in an object of its own: a remote child
   * of `caller` (`relation` says so), or a session `owner` created itself that `caller` may reach.
   *
   * The message's request id is what the target dedupes one submission in its object by. A remote
   * child's parent is the only session that message can come from, so the id is the delivery's own;
   * any other sender is named in it, because a delivery id is the caller's and two sessions' tool
   * task ids can be the same one. The `session-message:` prefix stays either way, so a chief's Slack
   * thread still attributes the delivery to the session its header names.
   *
   * The answer crosses an object boundary, so the shape it is read as is checked here: a build that
   * answers something this one does not know is refused in this object's words, rather than handed
   * to the tool as an empty error beside a delivery that never happened. A rejected call is left to
   * the caller, which decides whether it is a typed failure (a remote child, as before) or a
   * refusal the sender is told (a session created by `owner`, which has no other way to report it).
   */
  private async deliverToObject(
    caller: ConversationId,
    input: { id: string; message: string; deliveryId: string },
    target: string,
    relation: "Your parent session" | "Session",
  ): Promise<
    { ok: true; deliveryId: string; status: "sent"; message: string } | { ok: false; error: string }
  > {
    const remote = this.deps.remote;

    if (!remote)
      return {
        ok: false,
        error: `\`${input.id}\` runs in its own session object, which this object cannot deliver to.`,
      };

    // The target sees who sent it by the address it can reply to: its parent's address, or that of
    // a session allowed to address it.
    const from = this.deps.address ? await this.deps.address(caller) : String(caller);

    const delivered = await remote.deliver(target, {
      requestId:
        relation === "Your parent session"
          ? `session-message:${input.deliveryId}`
          : `session-message:from:${from}:${input.deliveryId}`,
      content: sessionNoticeMessage({ from, relation, message: input.message }),
    });

    if (delivered.ok)
      return {
        ok: true,
        deliveryId: input.deliveryId,
        status: "sent",
        message: REMOTE_DELIVERY_RECEIPT,
      };

    // SAFETY: a refusal is typed with `error`, but this answer crossed an object boundary: a build
    // that answers a shape this one does not know is refused in this object's own words.
    const answered = delivered as { error?: unknown };

    return {
      ok: false,
      error:
        Schema.is(Schema.String)(answered.error) && answered.error.length > 0
          ? answered.error
          : messageNotTaken(input.id),
    };
  }

  /**
   * The session `caller` may watch or read by `id`: task_status's rule, for session_turn waits.
   *
   * A remote child is answered by its public id (`remote`): its turn ends in the object hosting
   * it, which tells this one through the facts it pushes, so the wait is registered here and woken
   * by `CiWaiter.remoteTurnEnded` rather than by a conversation's live tasks.
   */
  watchable = async (caller: ConversationId, id: string, context: Context) => {
    const reached = await this.reach(caller, id, context);

    if (!reached.ok) return { error: reached.error };

    if (reached.remote !== undefined) return { remote: reached.remote };

    return { target: reached.target };
  };

  /**
   * The list a fallback title is masked with, read at most once per caller, or undefined when it
   * cannot be read: a list that failed half way holds none of the credentials read before it
   * failed, so the task line is not served at all then (`UNTITLED_TASK` names the record nothing of
   * its task, as a spawn whose list failed does).
   */
  private async titleSecretsOrUndefined(): Promise<readonly string[] | undefined> {
    try {
      return (await this.deps.titleSecrets?.()) ?? [];
    } catch {
      return undefined;
    }
  }

  /** One child's title, the list read only for a record that has none (see `titleOf`). */
  private async titleOfRecord(child: Child): Promise<string> {
    if (child.title !== undefined) return child.title;

    const secrets = await this.titleSecretsOrUndefined();

    return secrets === undefined ? UNTITLED_TASK : titleOf(child, secrets);
  }

  /** The title of a session as its parent knows it: its task's first line. */
  childTitle = async (id: ConversationId) => {
    const parent = await this.harness.commit((tx) => parentOf(tx, id), BACKGROUND_CONTEXT);

    if (parent === undefined) return undefined;

    const record = findChild(await this.harness.snapshot(Children, parent, BACKGROUND_CONTEXT), id);

    return record ? await this.titleOfRecord(record) : undefined;
  };

  /**
   * Spawn a child session. `owner` is the owner's own choice for the child (its model): only the
   * owner-only route, Agent.spawnChild (POST /api/sessions/:id/children), may pass it. spawn_task's
   * execute never does, so a tool call cannot name a child's model.
   */
  spawn = Effect.fn("Coordination.spawn")(function* (
    this: Coordination,
    parent: ConversationId,
    input: SpawnInput,
    context = BACKGROUND_CONTEXT,
    owner: OwnerSpawn = {},
  ) {
    if (!input.prompt.trim())
      return { ok: false, error: "Need a prompt to spawn a task." } satisfies SpawnResult;

    const mode = input.mode ?? "code";
    const branch = input.branch?.trim();

    if (branch !== undefined && !branchName(branch))
      return {
        ok: false,
        error: `\`${branch}\` is not a valid branch name.`,
      } satisfies SpawnResult;

    const conversation = yield* attempt("parent.open", () =>
      this.harness.conversation(parent, context),
    );

    if (!conversation) return { ok: false, error: "Session not found" } satisfies SpawnResult;
    const agent = yield* attempt("parent.model", () => conversation.agent(context));

    // The owner's own model (the HTTP route's, never spawn_task's) wins, then the parent's worker
    // model setting, then the parent's own model. The worker effort, speed and auto-fallback apply
    // to every new child, whatever its model.
    const readWorker = this.deps.workerSettings;

    const worker: WorkerSettings = readWorker
      ? yield* attempt("parent.worker_settings", () => readWorker(parent))
      : {};

    // A saved worker model that can't run, with no worker fallback to take its place, refuses the
    // spawn: a child never takes the parent's model in its place.
    if (owner.model === undefined && worker.error !== undefined)
      return { ok: false, error: worker.error } satisfies SpawnResult;

    // A spawned worker hands its own settings down: what the owner sees and changes in its own model
    // menu, not a copy frozen into its metadata, and its worker settings win per field. The model is
    // the one it is configured on, which the worker settings above resolve (a worker on its fallback
    // hands down the model it returns to, never the fallback it is running on), and the effort is the
    // one it returns to while it is on its fallback, else the one it is running at. A top-level
    // session, an orchestrator or the chief keeps today's resolution instead.
    const readOwn = this.deps.ownSettings;

    // Where the parent itself is a spawned worker, this object can say so without a walk: a session
    // object's adoption record names the parent that spawned it, and its conversation has no owner.
    const recordsWorker = this.deps.worker;

    const spawner =
      readOwn === undefined
        ? false
        : ((recordsWorker
            ? yield* attempt("parent.worker", () => recordsWorker(parent))
            : undefined) ??
          (yield* attempt("parent.owner", () =>
            this.harness.commit((tx) => parentOf(tx, parent), context),
          )) !== undefined);

    const own =
      spawner && readOwn !== undefined
        ? {
            thinkingLevel: agent.thinkingLevel,
            ...(yield* attempt("parent.own_settings", () => readOwn(parent))),
          }
        : undefined;

    const model = yield* Schema.decodeUnknownEffect(SessionModel)(
      owner.model ?? worker.model ?? agent.model?.modelId,
    ).pipe(Effect.orDie);

    // A child that starts on the worker fallback runs at the effort saved with it. Any other picked
    // effort, the worker's own or the one a spawned worker hands down, may meet another model here:
    // normalise it as the composer does.
    const onFallback = owner.model === undefined && worker.startedOn !== undefined;

    const effort = worker.thinkingLevel ?? own?.thinkingLevel;

    const thinkingLevel = onFallback
      ? fallbackEffort(model, worker.fallback?.thinkingLevel)
      : effort === undefined
        ? undefined
        : normalizeEffort(model, effort);

    const speed = worker.speed ?? own?.speed;
    const autoFallback = worker.autoFallback ?? own?.autoFallback;

    const start: ChildStart = {
      ...(speed !== undefined && { speed }),
      ...(autoFallback !== undefined && { autoFallback }),
      spawned: true,
      // SAFETY: a saved fallback effort is kept as the owner saved it; fallbackEffort checks it against the model when the fallback runs.
      ...(worker.fallback && {
        fallbackTarget: {
          model: worker.fallback.model,
          ...(worker.fallback.thinkingLevel && {
            thinkingLevel: worker.fallback.thinkingLevel as Effort,
          }),
          ...(worker.fallback.speed && { speed: worker.fallback.speed }),
        },
      }),
      ...(onFallback &&
        worker.startedOn && {
          startedOn: {
            from: worker.startedOn.from,
            to: model,
            returnThinkingLevel: normalizeEffort(
              worker.startedOn.from,
              effort ?? DEFAULT_THINKING_LEVEL,
            ),
          },
        }),
    };

    const unavailable = this.deps.modelUnavailable;

    const refused = unavailable
      ? yield* attempt("child.model", () => unavailable(model))
      : undefined;

    if (refused) return { ok: false, error: refused } satisfies SpawnResult;

    const parentWorkspace = yield* attempt("parent.workspace", () =>
      this.harness.snapshot(ConversationWorkspace, parent, context),
    );

    // A repository other than the parent's must be one the GitHub App can reach, as with checkout.
    const requested = input.repo?.trim();

    const sameRepository =
      !requested || requested.toLowerCase() === parentWorkspace?.config?.repository.toLowerCase();

    let repository = sameRepository ? parentWorkspace?.config?.repository : requested;

    if (!sameRepository && requested) {
      const resolve = this.deps.repository;

      if (!resolve)
        return {
          ok: false,
          error: "This session can't start children in another repository.",
        } satisfies SpawnResult;

      const resolved = yield* Effect.tryPromise(() => resolve(requested, context)).pipe(
        Effect.map((name) => ({ name })),
        Effect.catch((error) =>
          Effect.succeed({ error: error instanceof Error ? error.message : String(error) }),
        ),
      );

      if ("error" in resolved)
        return {
          ok: false,
          error: `Could not use ${requested}: ${resolved.error}`,
        } satisfies SpawnResult;

      repository = resolved.name;
    }

    const now = this.now();
    const digest = yield* Effect.promise(() => childPromptDigest(input.prompt));

    const keepsAskOwner = yield* attempt(
      "children.ask_owner",
      async () => (await this.deps.childrenAskOwner?.(parent)) === true,
    );

    // The child this call created, not one an earlier call with the same requestId did.
    let spawned: ConversationId | undefined;

    // The title the child is recorded (and, remotely, begun) with, from its task: one read of the
    // list every session title is redacted against, then redacted before it is cut. A read that
    // fails is not an empty list — the credentials loaded before it failed go with the whole list
    // — so the child gets a title naming nothing of the task instead of its bare first line.
    const secrets = yield* attempt(
      "child.title_secrets",
      async () => (await this.deps.titleSecrets?.()) ?? [],
    ).pipe(Effect.orElseSucceed((): readonly string[] | undefined => undefined));

    const childTitle = secrets === undefined ? UNTITLED_TASK : title(input.prompt, secrets);

    // The stored setting (off by default) gates new spawns only, and is read once per spawn. Off,
    // this call takes exactly the path it took before remote children existed. Its allowlist, when
    // it has one, names parents by their address: that is resolved only then, so the gate costs one
    // in-memory answer while the setting is off or on for every spawn.
    const remote = this.deps.remote;

    const hosted =
      remote !== undefined &&
      (yield* attempt("child.remote", () =>
        remote.enabled(() =>
          this.deps.address ? this.deps.address(parent) : Promise.resolve(String(parent)),
        ),
      ));

    if (hosted && remote !== undefined)
      return yield* this.spawnRemotely({
        remote,
        parent,
        conversation,
        input,
        context,
        model,
        thinkingLevel,
        start,
        keepsAskOwner,
        mode,
        repository,
        sameRepository,
        branch,
        digest,
        now,
        ownerModel: owner.model,
        parentWorkspace,
        childTitle,
      });

    // Only a spawn the commit below finds over a bound, holding remote children, prunes after it:
    // `deferred` carries the oldest of them so their state can be read outside the commit.
    let deferred: { key: string; oldest: string[] } | undefined;

    const created = yield* attempt("child.create", () =>
      conversation.commit(async (tx): Promise<SpawnResult> => {
        spawned = undefined;
        deferred = undefined;
        const state = await tx.doc(Children, parent);
        const key = input.requestId;

        if (Object.hasOwn(state.children, key)) {
          const existing = state.children[key];

          // A retry that names no model gets the child it created, even if the default it
          // resolved to (the worker model or the parent's model) has changed since.
          return samePrompt(existing, input.prompt, digest) &&
            (owner.model === undefined || existing.model === model)
            ? {
                ok: true,
                taskId: String(existing.id),
                model: existing.model,
                url: "",
                createdAt: existing.createdAt ?? now,
                // A child created while the setting was on stays reachable after it is turned off,
                // and a retry of its spawn finds it here.
                ...(isRemote(existing) && { remote: true as const }),
              }
            : { ok: false, error: "requestId already used with different content or model" };
        }

        const depth = await depthOf(tx, parent);

        if (depth >= MAX_SPAWN_DEPTH) return { ok: false, error: depthRefusal(depth) };

        // At a bound, which children are working: a task read, so before the first write.
        const crowded = crowdedChildren(state.children);

        const working = crowded ? await workingChildren(tx, parent) : undefined;

        const anchor = await tx.createTask(Anchor, null, {
          ownership: { kind: "conversation" },
          background: true,
        });

        const child = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
        await configure(tx, child.id, {
          model: { provider: modelProvider(model), modelId: model },
          // Unset, the child keeps the effort every new conversation starts with.
          ...(thinkingLevel !== undefined && { thinkingLevel }),
        });

        const { workspace, checkout } = childWorkspace({
          parent: parentWorkspace,
          parentId: String(parent),
          childId: String(child.id),
          mode,
          repository,
          sameRepository,
          ...(branch !== undefined && { branch }),
          isolated: input.isolatedWorktree === true,
        });

        if (workspace) Object.assign(await tx.doc(ConversationWorkspace, child.id), workspace);

        // A read-only parent's children get its tool allowlist too, plus send_to_session so they
        // can report back as their briefing says; it only delivers messages, never writes.
        if (parentWorkspace?.config?.readOnly)
          (await tx.doc(AgentDoc, child.id)).tools = [...READ_ONLY_TOOLS, "send_to_session"];

        // Only top-level sessions flag the owner (attention.ts): a worker's decisions go to its
        // parent. The chief's delegations start workspaces of their own, so they keep it.
        if (!keepsAskOwner)
          (await tx.doc(AgentDoc, child.id)).modelTools = { remove: [ASK_OWNER_TOOL_NAME] };

        await tx.createTask(
          this.delivery,
          {
            childId: child.id,
            ...(Object.keys(start).length > 0 && { start }),
            content: buildChildSessionPrompt({
              prompt: input.prompt,
              parentSessionId: String(parent),
              checkout,
            }),
          },
          { conversationId: child.id, ownership: { kind: "conversation" }, background: true },
        );

        state.children[key] = {
          id: child.id,
          model,
          title: childTitle,
          digest,
          mode,
          createdAt: now,
        };

        // A remote child's state is its own object's, which a commit cannot ask: the prune is
        // deferred to a small commit after this one, and only when there is one to ask about.
        const remotes = crowded ? oldestRemote(state.children) : [];

        if (remotes.length > 0) deferred = { key, oldest: remotes };
        else if (working) pruneChildren(state, working, key);

        spawned = child.id;

        return { ok: true, taskId: String(child.id), model, url: "", createdAt: now };
      }, context),
    );

    if (!created.ok) return created;

    // Read once: the commit above ran in a closure, so TS can't keep `deferred` narrowed.
    const overdue = deferred;

    if (overdue !== undefined)
      yield* attempt("children.prune", () =>
        this.pruneSettledRemote(parent, overdue.key, overdue.oldest, context),
      );

    // Like a session the owner creates, it records when it was created: the session list and a
    // chief-spawned workspace's tab order read it. Best effort: the child runs either way.
    const child = spawned;

    if (child !== undefined && this.deps.spawned) {
      const record = this.deps.spawned;

      yield* Effect.promise(() => record(child, created.createdAt, start).catch(() => undefined));
    }

    if (child !== undefined) this.deps.titled?.(child, input.prompt);

    const url = yield* Effect.promise(() => this.link(created.taskId));

    return { ...created, url } satisfies SpawnResult;
  });

  /**
   * Spawn the child into `session-<public id>` instead of creating a conversation here.
   *
   * `create` (src/session-remote.ts) mints the child's public id, records its home, adopts one
   * conversation there, writes its workspace and config, and delivers its first prompt, so
   * nothing about the child is written in this object. This object makes one commit for it: its
   * entry in the parent's Children doc, by public id and flagged remote. A retry converges: a
   * recorded child is answered as it is, and a child created but not recorded (this object died
   * between the two) is created again under the same spawn key, which the child's object answers
   * idempotently.
   */
  private spawnRemotely = Effect.fn("Coordination.spawnRemotely")(function* (
    this: Coordination,
    params: RemoteSpawn,
  ) {
    const {
      remote,
      parent,
      conversation,
      input,
      context,
      model,
      thinkingLevel,
      start,
      keepsAskOwner,
      mode,
      repository,
      sameRepository,
      branch,
      digest,
      now,
      ownerModel,
      parentWorkspace,
      childTitle,
    } = params;

    // What the parent is called outside this object — two questions, one string today.
    //
    // Its ADDRESS is what the child records as its parent (`child-parent:`) and what its briefing
    // tells it to reach: the parent's public address, never this object's conversation number.
    const parentAddress = yield* attempt("parent.address", () =>
      this.deps.address ? this.deps.address(parent) : Promise.resolve(String(parent)),
    );

    // Its WORKSPACE NAME is what the child's own checkout is named by when it shares the parent's
    // (`childWorkspace`'s `parentId` becomes the child's `sharedWith`, and `workspace.ts`'s
    // `sandboxFor` names the shared sandbox after it). An address of its own must never rename a
    // branch or move a child out of its parent's sandbox, so the workspace name is asked for here
    // rather than reused from the address.
    const parentWorkspaceName = yield* attempt("parent.workspace_name", () =>
      this.deps.workspaceName ? this.deps.workspaceName(parent) : Promise.resolve(String(parent)),
    );

    // The parent's own depth, read before the plan's commit: a session object records it (its
    // adopted conversation has no parent conversation to walk), and `owner` walks its own
    // conversations inside the commit below.
    const recordedDepth = yield* attempt("parent.depth", async () =>
      this.deps.depth ? await this.deps.depth(parent) : undefined,
    );

    const planned = yield* attempt("child.plan", () =>
      conversation.commit(async (tx): Promise<RemotePlan> => {
        const state = await tx.doc(Children, parent);
        const existing = state.children[input.requestId];

        if (existing !== undefined)
          // Copied out of the commit: a document value is only readable while its commit runs.
          return samePrompt(existing, input.prompt, digest) &&
            (ownerModel === undefined || existing.model === model)
            ? { state: "recorded", existing: { ...existing } }
            : { state: "refused", error: "requestId already used with different content or model" };

        const depth = recordedDepth ?? (await depthOf(tx, parent));

        return depth >= MAX_SPAWN_DEPTH
          ? { state: "refused", error: depthRefusal(depth) }
          : { state: "fresh", depth };
      }, context),
    );

    if (planned.state === "refused")
      return { ok: false, error: planned.error } satisfies SpawnResult;

    if (planned.state === "recorded") {
      const existing = planned.existing;

      // The parent's registry already holds it: a spawn that died between this entry and the
      // child's publication is repaired here, so a retried spawn still shows the one row.
      if (isRemote(existing))
        yield* attempt("child.remote_publish", () => remote.publish(refOf(existing)));

      return {
        ok: true,
        taskId: refOf(existing),
        model: existing.model,
        url: yield* Effect.promise(() => this.link(refOf(existing))),
        createdAt: existing.createdAt ?? now,
        ...(isRemote(existing) && { remote: true as const }),
      } satisfies SpawnResult;
    }

    const { workspace, checkout } = childWorkspace({
      parent: parentWorkspace,
      // The parent's workspace name: a shared checkout is named after it, and so is the sandbox.
      parentId: parentWorkspaceName,
      // The child's own branch is named after its public id, which `create` mints: the config and
      // the briefing carry REMOTE_CHILD_TOKEN where it goes, and its object resolves it with the
      // id it minted (session-remote.ts, resolveRemoteIds). A shared checkout names the parent's,
      // which is known here.
      childId: REMOTE_CHILD_PLACEHOLDER,
      mode,
      repository,
      sameRepository,
      ...(branch !== undefined && { branch }),
      isolated: input.isolatedWorktree === true,
    });

    const config: RemoteChildConfig = {
      ...(workspace && { workspace }),
      checkout,
      ...(parentWorkspace?.config?.readOnly && {
        tools: [...READ_ONLY_TOOLS, "send_to_session"],
      }),
      keepsAskOwner,
      start,
      title: childTitle,
    };

    const created = yield* attempt("child.remote_create", () =>
      remote.create({
        spawnKey: input.requestId,
        parentPublicId: parentAddress,
        model,
        ...(thinkingLevel !== undefined && { thinkingLevel }),
        prompt: buildChildSessionPrompt({
          prompt: input.prompt,
          // The child addresses its parent by its address, which is what `send_to_session` takes.
          parentSessionId: parentAddress,
          checkout,
        }),
        // The same value this object's registry compares, so the durable claim can refuse a
        // retried key whose task changed even when the entry itself was pruned.
        contentDigest: digest,
        requestId: input.requestId,
        workspace: config,
        mode,
        depth: planned.depth,
      }),
    );

    // A child that could not be created there is recorded nowhere: the parent is left as it was.
    if ("error" in created) return { ok: false, error: created.error } satisfies SpawnResult;

    let deferred: { key: string; oldest: string[] } | undefined;

    const recorded = yield* attempt("child.record", () =>
      conversation.commit(async (tx): Promise<SpawnResult> => {
        deferred = undefined;
        const state = await tx.doc(Children, parent);
        const key = input.requestId;
        const concurrent = state.children[key];

        // A duplicate that lost the race records nothing and answers the child that won it.
        if (concurrent !== undefined)
          return samePrompt(concurrent, input.prompt, digest) &&
            (ownerModel === undefined || concurrent.model === model)
            ? {
                ok: true,
                taskId: refOf(concurrent),
                model: concurrent.model,
                url: "",
                createdAt: concurrent.createdAt ?? now,
                ...(isRemote(concurrent) && { remote: true as const }),
              }
            : { ok: false, error: "requestId already used with different content or model" };

        // At a bound, which children are working: a task read, so before the first write.
        const crowded = crowdedChildren(state.children);

        const working = crowded ? await workingChildren(tx, parent) : undefined;

        state.children[key] = {
          id: created.publicId,
          remote: true,
          model,
          title: childTitle,
          digest,
          mode,
          createdAt: now,
        };

        // A remote child's state is its own object's, which a commit cannot ask: the prune is
        // deferred to a small commit after this one, and only when there is one to ask about.
        const remotes = crowded ? oldestRemote(state.children) : [];

        if (remotes.length > 0) deferred = { key, oldest: remotes };
        else if (working) pruneChildren(state, working, key);

        return { ok: true, taskId: created.publicId, model, url: "", createdAt: now, remote: true };
      }, context),
    );

    if (!recorded.ok) return recorded;

    // The parent's registry holds the child now: tell it, so its begun session may publish its
    // one sidebar row. A failure fails the spawn (the child is recorded, and a retry with the same
    // request id publishes it without a second first turn); it is never reported as success.
    if (recorded.remote === true)
      yield* attempt("child.remote_publish", () => remote.publish(recorded.taskId));

    // Read once: the commit above ran in a closure, so TS can't keep `deferred` narrowed.
    const overdue = deferred;

    if (overdue !== undefined)
      yield* attempt("children.prune", () =>
        this.pruneSettledRemote(parent, overdue.key, overdue.oldest, context),
      );

    const url = yield* Effect.promise(() => this.link(recorded.taskId));

    return { ...recorded, url } satisfies SpawnResult;
  });

  /**
   * Deliver a message from `caller` to a session it may reach. Reporting to its own parent gets
   * the server's evidence attached; every other delivery is labelled as a session's message. A
   * working target gets it in its current turn; an idle one starts a turn.
   */
  send = Effect.fn("Coordination.send")(function* (
    this: Coordination,
    caller: ConversationId,
    input: { id: string; message: string; deliveryId: string },
    context = BACKGROUND_CONTEXT,
  ) {
    if (!input.message.trim())
      return { ok: false as const, error: "Nothing to send (empty message)." };

    // A session object's report to the parent that spawned it: that parent does not live here, so
    // `owner` decides the destination from its own record and writes the report into its
    // conversation, evidence and all — the same report a local child's parent receives.
    const report = this.deps.report?.();

    if (report !== undefined && input.id.trim() === report.to) {
      const sent = yield* attempt("parent.report", () =>
        report.send({ message: input.message, deliveryId: input.deliveryId }),
      );

      return sent.ok
        ? {
            ok: true as const,
            deliveryId: sent.deliveryId,
            status: "sent" as const,
            message: sent.message,
          }
        : { ok: false as const, error: sent.error };
    }

    const reached = yield* attempt("session.reach", () => this.reach(caller, input.id, context));

    // A session `owner` created itself in an object of its own (a web start) is no conversation
    // here, so `reach` cannot name it; `owner`'s own records do, and a sender that may reach every
    // session may message it as it would a session here. Asked only after `reach` found nothing, so
    // a session here costs nothing more, and only for a message (`homed`).
    if (!reached.ok) {
      const homed = yield* attempt("session.homed", () => this.homed(caller, input.id, context));

      if (homed !== undefined)
        // It is no child of the caller — `owner` created it itself — so the label says which session
        // spoke rather than that a parent did. This sender has no task_status or wait_for to read a
        // failed run, so a delivery call that fails is a refusal it is told, not a failed tool call.
        return yield* attempt("session.homed_deliver", () =>
          this.deliverToObject(caller, input, homed, "Session"),
        ).pipe(
          Effect.catch((error) => Effect.succeed({ ok: false as const, error: error.message })),
        );

      // A session object's last rung: `owner` keeps the records that decide whether this session may
      // message a name `reach` cannot place here, and delivers it there or in the object hosting it.
      // Nothing in this object may answer that question: `reachesAll` reads the one adopted
      // conversation as web-started here whatever spawned the session, so its answer would let every
      // worker message every session. A refusal is the answer `reach` gave before this rung existed.
      const deliverFrom = this.deps.deliverFrom;

      if (deliverFrom === undefined) return { ok: false as const, error: reached.error };

      // A read-only session (a reviewer, or a worker under one) stays within its own family, as
      // `reach`'s rule says: this object knows its own workspace, while `owner` holds none for a
      // session that lives in an object of its own. It narrows only; what is allowed is `owner`'s.
      const readOnly = yield* attempt("session.read_only", () =>
        this.harness.snapshot(ConversationWorkspace, caller, context),
      );

      if (isReadOnly(readOnly)) return { ok: false as const, error: reached.error };

      const from = yield* attempt("session.address", () =>
        Promise.resolve(this.deps.address ? this.deps.address(caller) : String(caller)),
      );

      const delivered = yield* attempt("session.deliver_from", () =>
        deliverFrom({
          to: input.id,
          // Per sender and message: two sessions' tool task ids are numbered in their own objects,
          // so a delivery id alone would collide in the target's conversation, and a retry of one
          // call must be the same input there.
          requestId: `session-message:from:${from}:${input.deliveryId}`,
          content: sessionNoticeMessage({ from, relation: "Session", message: input.message }),
          whenBusy: "steer",
        }),
      ).pipe(Effect.catch(() => Effect.succeed({ ok: false as const, error: reached.error })));

      if (!delivered.ok) return delivered;

      // An older `owner` answers `{ ok: true }` with no status (it never had this rung): the receipt
      // it has always given for a delivery it hands to another object is `sent`, accepted as is.
      const status: DeliveryStatus =
        delivered.status === "steered" || delivered.status === "started"
          ? delivered.status
          : "sent";

      return {
        ok: true as const,
        deliveryId: input.deliveryId,
        status,
        message: deliveryReceipt(status),
      };
    }

    // A remote child of this one: nothing of its transcript is visible here, so the message is
    // handed to the object that hosts it. Only this object's own documents are ever written from
    // this side, and a delivery to a remote child writes none of them. A call that fails stays a
    // typed failure, exactly as it was: the tool records it as a failure, and the parent has
    // task_status and the child's failure notice to find out what happened.
    if (reached.remote !== undefined)
      return yield* attempt("target.remote_deliver", () =>
        this.deliverToObject(caller, input, reached.remote, "Your parent session"),
      );

    const target = reached.target;

    const conversation = yield* attempt("target.open", () =>
      this.harness.conversation(target, context),
    );

    if (!conversation) return { ok: false as const, error: `No session with id \`${input.id}\`.` };

    // A message would run the target on its model, so one it can't use now (a disconnected
    // subscription, or a Go model off the account's list) is refused, as the HTTP follow-up is.
    // A worker's report to its own parent is always delivered, so no report is lost.
    const unavailable = this.deps.modelUnavailable;

    if (unavailable && !reached.parent) {
      const agent = yield* attempt("target.model", () => conversation.agent(context));
      const model = agent.model?.modelId;

      const refused = model
        ? yield* attempt("target.model.check", () => unavailable(model))
        : undefined;

      if (refused) return { ok: false as const, error: refused };
    }

    // The facts are snapshotted at send time, so a redelivery repeats what the worker sent.
    const content = reached.parent
      ? workerReportMessage({
          child: String(caller),
          message: input.message,
          evidence: formatHandoffEvidence(yield* this.evidence(caller, "running", context)),
        })
      : sessionNoticeMessage({
          from: String(caller),
          relation: reached.child ? "Your parent session" : "Session",
          message: input.message,
        });

    const now = this.now();

    // A direct child is busy while anything under it runs; any other recipient (a worker's
    // parent, whose subtree holds the reporting worker itself) only while it runs. A remote
    // descendant is not consulted: its run is its own object's, and what this flag decides is
    // whether the message joins the recipient's turn here, so a settled local child stays idle.
    const subtree = reached.child
      ? yield* attempt("target.subtree", () => subtreeOf(this.harness, target, context))
      : [target];

    const status = yield* attempt("target.deliver", () =>
      conversation.commit(async (tx) => {
        const busy = await workingIn(tx, subtree);

        await conversation.submit(tx, {
          type: "input",
          content,
          requestId: `session-message:${input.deliveryId}`,
          whenBusy: "steer",
        });

        if (reached.parent) {
          const record = findChild(await tx.doc(Children, target), caller);

          if (record) record.lastReportAt = now;
        }

        return busy ? ("steered" as const) : ("started" as const);
      }, context),
    );

    return {
      ok: true as const,
      deliveryId: input.deliveryId,
      status,
      message: deliveryReceipt(status),
    };
  });

  /** The facts of a session's work, computed from its transcript. */
  evidence = Effect.fn("Coordination.evidence")(function* (
    this: Coordination,
    id: ConversationId,
    state: EvidenceState | undefined,
    context = BACKGROUND_CONTEXT,
  ) {
    const [entries, workspace] = yield* attempt("session.evidence", () =>
      Promise.all([
        readTranscript(this.harness, id, EVIDENCE_SCAN_ENTRIES, context),
        this.harness.snapshot(ConversationWorkspace, id, context),
      ]),
    );

    const facts = evidenceFromTranscript(entries);

    const working =
      state ??
      ((yield* attempt("session.working", () => this.subtreeWorking(id, context)))
        ? "running"
        : facts.lastRunError
          ? "error"
          : "done");

    const config = workspace?.config;

    const evidence: HandoffEvidence = {
      sessionId: String(id),
      state: working,
      files: facts.files,
      failures: facts.failures,
      commands: facts.commands,
      git: facts.git,
      turns: facts.turns,
      ...(facts.pr !== undefined && { pr: facts.pr }),
      ...(facts.lastRunError !== undefined && { lastRunError: facts.lastRunError }),
      ...(config && { branch: config.branch, repository: config.repository }),
      ...(workspace?.sharedWith !== undefined && { shared: true }),
    };

    return evidence;
  });

  /** Whether `id` is one of `parent`'s direct children: listed or not, however many it has. */
  isChild = Effect.fn("Coordination.isChild")(function* (
    this: Coordination,
    parent: ConversationId,
    id: string,
  ) {
    const state = yield* attempt("children.read", () =>
      this.harness.snapshot(Children, parent, BACKGROUND_CONTEXT),
    );

    return findChild(state, id) !== undefined;
  });

  list = Effect.fn("Coordination.list")(function* (this: Coordination, parent: ConversationId) {
    const state = yield* attempt("children.read", () =>
      this.harness.snapshot(Children, parent, BACKGROUND_CONTEXT),
    );

    // Newest first, a page of them: a session may have spawned hundreds.
    const all = Object.values(state?.children ?? {}).sort(
      (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0),
    );

    const shown = all.slice(0, CHILDREN_LISTED);

    const working = yield* attempt("children.working", () =>
      this.harness.commit((tx) => workingChildren(tx, parent), BACKGROUND_CONTEXT),
    );

    // A remote child's state is its own object's answer, so at most REMOTE_STATUS_LOOKUPS of the
    // page are asked; the rest read as unknown rather than guessed, and a failed read is unknown
    // too. Asking every child would make one list a hundred calls across objects.
    const remote = this.deps.remote;

    const remoteStates = yield* Effect.promise(async () => {
      const found = new Map<string, "running" | "idle" | "unknown">();
      const asked = shown.filter(isRemote).slice(0, REMOTE_STATUS_LOOKUPS);

      await Promise.all(
        asked.map(async (child) => {
          if (!remote) return;

          try {
            // A state-only read: one live-task check in the child's object, no evidence scan.
            const status = await remote.status(refOf(child), 1, { stateOnly: true });

            found.set(refOf(child), status.state === "running" ? "running" : "idle");
          } catch {
            found.set(refOf(child), "unknown");
          }
        }),
      );

      return found;
    });

    const stateOf = (child: Child): "running" | "idle" | "unknown" => {
      if (isRemote(child)) return remoteStates.get(refOf(child)) ?? "unknown";

      return working.has(refOf(child)) ? "running" : "idle";
    };

    // The model each local child is on now: a child that fell back runs on its fallback. A remote
    // child's model is the one it was spawned with; its own object would be the one to ask.
    const current = yield* attempt("children.models", () =>
      Promise.all(
        shown.map(async (child) => {
          if (!isLocal(child)) return child.model;

          const conversation = await this.harness.conversation(child.id, BACKGROUND_CONTEXT);
          const agent = conversation && (await conversation.agent(BACKGROUND_CONTEXT));

          return agent?.model?.modelId ?? child.model;
        }),
      ),
    );

    // A record written before titles were stored falls back to its task line, masked before it is
    // cut (`titleOf`). The list is read ONCE for the whole page — one `owner` RPC from a session
    // object, whatever the number of untitled children — and only when one of them needs it: a
    // page of modern records costs no read at all. A read that fails names those records nothing of
    // their task (`UNTITLED_TASK`) rather than failing the list.
    const needsSecrets = shown.some((child) => child.title === undefined);

    const secrets = needsSecrets
      ? yield* attempt("children.title_secrets", () => this.titleSecretsOrUndefined())
      : undefined;

    const titles = shown.map(
      (child) => child.title ?? (secrets === undefined ? UNTITLED_TASK : titleOf(child, secrets)),
    );

    return {
      children: shown.map((child, index) => ({
        id: refOf(child),
        model: current[index] ?? child.model,
        title: titles[index] ?? UNTITLED_TASK,
        mode: child.mode ?? "code",
        state: stateOf(child),
      })),
      total: all.length,
      running: all.filter((child) => stateOf(child) === "running").length,
      ...(all.length > shown.length && { notShown: all.length - shown.length }),
    };
  });

  /** One session's state, the server's evidence and its recent transcript, for task_status. */
  status = Effect.fn("Coordination.status")(function* (
    this: Coordination,
    caller: ConversationId,
    id: string,
    lines = 12,
    context = BACKGROUND_CONTEXT,
  ) {
    const reached = yield* attempt("session.reach", () => this.reach(caller, id, context));

    // A target in an object of its own that this object's records do not place: `owner`'s records
    // decide, as they would if every session were hosted here (see `statusElsewhere`). The refusal
    // when they do not is this object's own — main's — whether the target is unknown or out of
    // reach.
    if (!reached.ok) {
      const elsewhere = yield* attempt("session.status_elsewhere", () =>
        this.statusElsewhere(caller, id, lines, context),
      );

      if (elsewhere === undefined) return { ok: false as const, error: reached.error };

      if ("error" in elsewhere) return { ok: false as const, error: elsewhere.error };

      return yield* attempt("session.status_text", () => this.remoteStatusText(id, elsewhere));
    }

    // A child in its own session object: its transcript, its workspace and its runs are there, so
    // the object hosting it is the only one that can say what it is doing. The state and the tail
    // are its answer; the evidence block is included when it sends one.
    if (reached.remote !== undefined) {
      const remote = this.deps.remote;
      const target = reached.remote;

      if (!remote)
        return {
          ok: false as const,
          error: `\`${id}\` runs in its own session object, which this object cannot read.`,
        };

      const status = yield* attempt("session.remote_status", () => remote.status(target, lines));

      return yield* attempt("session.status_text", () =>
        this.remoteStatusText(target, status, reached.child),
      );
    }

    const target = reached.target;

    const conversation = yield* attempt("session.open", () =>
      this.harness.conversation(target, context),
    );

    if (!conversation) return { ok: false as const, error: noSuchSession(id) };

    const [entries, workspace, working, parent, agent, named] = yield* attempt("session.read", () =>
      Promise.all([
        readTranscript(this.harness, target, EVIDENCE_SCAN_ENTRIES, context),
        this.harness.snapshot(ConversationWorkspace, target, context),
        this.subtreeWorking(target, context),
        this.harness.commit((tx) => parentOf(tx, target), context),
        conversation.agent(context),
        reached.child ? this.titleOfRecord(reached.child) : this.deps.title?.(target),
      ]),
    );

    const facts = evidenceFromTranscript(entries);
    const state = working ? "running" : facts.lastRunError ? "error" : "done";
    const evidence = yield* this.evidence(target, state, context);
    const model = agent.model?.modelId ?? reached.child?.model;
    const last = entries.at(-1)?.model?.at(-1)?.timestamp;

    const meta = [
      working ? "running" : "idle",
      ...(reached.child?.mode ? [reached.child.mode] : []),
      ...(model ? [model] : []),
      ...(workspace?.config ? [`branch ${workspace.config.branch}`] : []),
      ...(parent !== undefined ? [`child of ${parent}`] : []),
      ...(reached.child?.createdAt ? [`createdAt=${iso(reached.child.createdAt)}`] : []),
      ...(last ? [relTime(last, this.now())] : []),
    ];

    const parts = [
      `Task \`${target}\` — *${state}* (${working ? "running" : "idle"})`,
      `${working ? "🟢" : "⚪"} *${named || "(untitled)"}*  \`${target}\`\n   ${meta.join(" · ")}`,
    ];

    if (state === "error" && facts.lastRunError) parts.push(`*Error:* ${facts.lastRunError}`);

    // Same block the child's report carries, so a poll and a handoff tell the same story.
    parts.push(formatHandoffEvidence(evidence, { title: "*Evidence* (server-computed):" }));
    parts.push(`*Recent transcript:*\n${transcriptTail(entries, lines)}`);

    return { ok: true as const, text: parts.join("\n"), state, title: named ?? "" };
  });

  /**
   * `task_status`'s text for a target in an object of its own, from that object's own answer.
   *
   * `child` is this object's own record of the target, when it has one (a child it spawned): the
   * mode, the model and the creation instant are the parent's facts, and only a child has them. A
   * target this object knows by id alone (`statusElsewhere`) shows what its own object answered —
   * state, title, evidence and transcript tail — and nothing the answer never carried, so a status
   * read of a session hosted elsewhere is a clearly labelled subset of the local one.
   */
  private async remoteStatusText(id: string, status: RemoteStatus, child?: Child) {
    const state = REMOTE_STATES[status.state];

    const named = child === undefined ? (status.title ?? "") : await this.titleOfRecord(child);

    const meta = [
      status.state,
      ...(child?.mode ? [child.mode] : []),
      ...(child ? [child.model] : []),
      ...(child?.createdAt ? [`createdAt=${iso(child.createdAt)}`] : []),
    ];

    const parts = [
      `Task \`${id}\` — *${state}* (${status.state})`,
      `${status.state === "running" ? "🟢" : "⚪"} *${named || "(untitled)"}*  \`${id}\`\n   ${meta.join(" · ")}`,
    ];

    if (state === "error" && status.lastAssistant) parts.push(`*Error:* ${status.lastAssistant}`);

    // Its own object formats the facts; no evidence (or an empty one) leaves the block out.
    if (status.evidence) parts.push(status.evidence);

    parts.push(
      `*Recent transcript:*\n${status.tail.length ? status.tail.join("\n") : "_(no transcript yet)_"}`,
    );

    return { ok: true as const, text: parts.join("\n"), state, title: named };
  }

  /**
   * A session `owner` hosts as a conversation, in the shape a session in an object of its own
   * answers its own status with (`RemoteStatus`, session-remote.ts): the state a local `task_status`
   * reads for it, its title, its evidence block and its transcript tail. A session object cannot
   * read one — a conversation is this object's storage, not another's — so this is what `owner`
   * hands a session object's `statusFrom`/`waitFrom` for such a target, and `remoteStatusText`
   * renders it exactly as it renders a session object's own answer.
   *
   * The state is the one a local read uses (`subtreeWorking`: a session whose own turn ended while a
   * child it spawned still runs is still working on its task), so the two hosts answer the same
   * thing for the same session. `stateOnly` is the cheap read a registration and a nap make: one
   * working check and no transcript, workspace, title or secrets read.
   *
   * Everything in the answer is redacted with the list `owner` itself redacts titles with
   * (`titleSecrets`: model credentials, MCP header values and tokens), at the object that holds
   * them, so this answer can leave for another object with nothing in it that `owner` would keep out
   * of its own transcript read. The target's own object applies the same redaction before its answer
   * leaves; this is that rule for a session that has no other object to ask.
   */
  hostedStatus = Effect.fn("Coordination.hosted_status")(function* (
    this: Coordination,
    id: ConversationId,
    publicId: string,
    lines: number,
    options: { stateOnly?: boolean } = {},
  ) {
    const working = yield* attempt("session.hosted_working", () =>
      this.subtreeWorking(id, BACKGROUND_CONTEXT),
    );

    if (options.stateOnly === true)
      return {
        state: working ? ("running" as const) : ("idle" as const),
        tail: [],
      } satisfies RemoteStatus;

    const [entries, workspace, title, secrets] = yield* attempt("session.hosted_read", () =>
      Promise.all([
        readTranscript(this.harness, id, EVIDENCE_SCAN_ENTRIES, BACKGROUND_CONTEXT),
        this.harness.snapshot(ConversationWorkspace, id, BACKGROUND_CONTEXT),
        this.deps.title?.(id),
        this.deps.titleSecrets?.() ?? Promise.resolve([]),
      ]),
    );

    const masked = (text: string) => redact(text, secrets);

    // The mask runs before the extraction's own clips (a command head's 60 characters, a failure
    // subject's 200, an error's head and tail, a commit summary's 80), so no fragment of a secret
    // survives one of them and reaches the caller.
    const facts = evidenceFromTranscript(entries, masked);
    // The status's own state, and the evidence block's wording for the same thing (`done`, as a
    // local read renders it, is `idle` to a session that runs in its own object).
    const failed = !working && facts.lastRunError !== undefined;
    const state = working ? ("running" as const) : failed ? ("error" as const) : ("idle" as const);
    const evidenceState: EvidenceState = working ? "running" : failed ? "error" : "done";
    const config = workspace?.config;

    // The same block a local read renders and a session object computes for itself, so a poll of
    // either host tells the same story. It is named by the target's PUBLIC id: a session in its own
    // object is told no `owner`-side conversation number, which names a conversation of this
    // object's own and nothing the caller ever holds.
    //
    // Its strings are masked BEFORE they are formatted, and the block is masked again after: the
    // formatter clips a long run error and each status line clips its text, so masking last would
    // serve the fragment of a secret that crossed a cutoff (`redact` matches the whole stored value,
    // not a fragment). The second call is a belt for text the formatter adds around them.
    const evidence = redact(
      formatHandoffEvidence({
        sessionId: publicId,
        state: evidenceState,
        files: facts.files.map(masked),
        failures: facts.failures.map((failure) => ({
          tool: masked(failure.tool),
          what: masked(failure.what),
          errorTail: masked(failure.errorTail),
          laterPassed: failure.laterPassed,
        })),
        commands: facts.commands.map(masked),
        git: facts.git.map(masked),
        turns: facts.turns,
        ...(facts.pr !== undefined && { pr: masked(facts.pr) }),
        ...(facts.lastRunError !== undefined && { lastRunError: masked(facts.lastRunError) }),
        ...(config && { branch: masked(config.branch), repository: masked(config.repository) }),
        ...(workspace?.sharedWith !== undefined && { shared: true }),
      }),
      secrets,
    );

    const reply = lastReply(entries);
    const named = redact(title ?? "", secrets).trim();

    // The newest assistant entry's stop reason, as `Agent.status` reads it: a turn the owner stopped
    // after it committed output is `aborted`, and a waiter's wake must say "cancelled" rather than
    // "finished" for it.
    const last = entries
      .flatMap((entry) => entry.model ?? [])
      .findLast((message) => message.role === "assistant");

    const stopReason = last?.role === "assistant" ? last.stopReason : undefined;
    const stopped = stopReason === "error" || stopReason === "aborted" ? stopReason : undefined;

    const errorMessage =
      stopped === "error" && last?.role === "assistant" ? last.errorMessage : undefined;

    return {
      state,
      ...(named.length > 0 && { title: named }),
      ...(stopped !== undefined && { stopped }),
      ...(errorMessage !== undefined && { errorMessage: redact(errorMessage, secrets) }),
      // Masked before the reply is clipped: a secret at the 600-character cutoff would otherwise be
      // served as a fragment.
      ...(reply.trim() && { lastAssistant: lastReplyTail(redact(reply, secrets)) }),
      // The tail masks each item's whole text before `oneLine` clips it, for the same reason.
      tail: transcriptTail(entries, lines, (text) => redact(text, secrets)).split("\n"),
      evidence,
    } satisfies RemoteStatus;
  });

  /**
   * The target in an object of its own that `reach` did not place, read through the rung that keeps
   * the records (`CoordinationDeps.statusElsewhere`): `owner`'s own in `owner`, and `owner` asked
   * from a session object, where nothing but `owner` has them.
   *
   * The in-memory shape gate comes first: it is the one `homed` asks for a message, so an id that
   * cannot name a session in an object of its own costs no read and no RPC — which is what a
   * deployment that hosts nothing sees. (In a session object the same gate also admits a public id
   * `owner` could host as a conversation: the rung behind `statusElsewhere` is the only place that
   * can place one, and a deployment that hosts nothing answers it in memory.) The caller's read-only
   * workspace travels as a thunk, so it is read only where the rung that keeps the records would use
   * it: a `reach`-shaped miss asks nothing of it, and the deployed path is the bytes it always was.
   * A rung that fails is a refusal in this object's words, never a failed call.
   */
  private async statusElsewhere(
    caller: ConversationId,
    id: string,
    lines: number,
    context: Context,
  ): Promise<RemoteStatus | { error: string } | undefined> {
    const elsewhere = this.deps.statusElsewhere;

    if (elsewhere === undefined || this.deps.elsewhereId?.(id) !== true) return undefined;

    try {
      return await elsewhere(caller, id, lines, async () =>
        isReadOnly(await this.harness.snapshot(ConversationWorkspace, caller, context)),
      );
    } catch {
      return undefined;
    }
  }

  cancel = Effect.fn("Coordination.cancel")(function* (
    this: Coordination,
    caller: ConversationId,
    id: string,
    context = BACKGROUND_CONTEXT,
  ) {
    const reached = yield* attempt("session.reach", () => this.reach(caller, id, context));

    if (!reached.ok || !reached.child) {
      const elsewhere = this.deps.cancelElsewhere;

      // A task `owner` hosts that this session spawned: `reach` cannot place a conversation in
      // another object's storage, and `owner`'s own record of the target's parent is what decides
      // it (main's rule, unchanged). Asked only for an id that could name one — in memory, so a
      // deployment that hosts nothing and a bare conversation id cost no RPC — and undefined keeps
      // this tool's refusal below.
      if (elsewhere !== undefined && this.deps.elsewhereId?.(id) === true) {
        // A rung that throws is this tool's refusal, never a failed tool call: an `owner` that
        // cannot answer is one that did not say this session spawned the target.
        const answered = yield* Effect.orElseSucceed(
          attempt("session.cancel_elsewhere", () => elsewhere(id)),
          () => undefined,
        );

        if (answered !== undefined) return answered;
      }

      return `\`${id}\` was not spawned by this session; cancel_task only cancels tasks this session started with spawn_task.`;
    }

    // A child in its own session object: its runs are that object's, so it stops them itself. It
    // answers whether anything was running; the sessions under it stop with it, as here.
    if (reached.remote !== undefined) {
      const remote = this.deps.remote;

      if (!remote)
        return `\`${id}\` runs in its own session object, which this object cannot reach.`;

      const stopped = yield* attempt("target.remote_stop", () => remote.stop(reached.remote));

      return stopped.ok
        ? `Cancelled task \`${id}\`.`
        : `Nothing to cancel on \`${id}\` (idle, done, or an external run this server doesn't own).`;
    }

    return yield* this.stopTask(reached.target, id, context);
  });

  /**
   * Stop one task `owner` hosts and everything under it, and answer the sentence `cancel_task` gives
   * (`Cancelled task …`, `Nothing to cancel on …`, `Nothing was running …`).
   *
   * The one path both callers take, so a stop reaches exactly the same runs and reads the same
   * whether the caller is a conversation here (`cancel`, after `reach` placed its child) or a
   * session in an object of its own (`cancelFrom`, after `owner`'s own record of the target's
   * parent said it spawned it).
   */
  stopTask(target: ConversationId, id: string, context: Context = BACKGROUND_CONTEXT) {
    return Effect.gen({ self: this }, function* (this: Coordination) {
      // A child whose own turn ended while one of its children still runs is still cancellable,
      // and cancelling it stops every session under it — including the ones that run in their own
      // objects, which the walk hands back by public id instead of adding to the local subtree.
      const hosted: string[] = [];

      const ids = yield* attempt("target.subtree", () =>
        subtreeOf(this.harness, target, context, hosted),
      );

      const working = yield* attempt("target.working", () =>
        Promise.all(
          ids.map((session) => this.harness.commit((tx) => isWorking(tx, session), context)),
        ),
      );

      const anyLocal = working.some(Boolean);

      // Local work is aborted first, exactly as before: a remote object that is slow to answer must
      // not keep a worker here running and writing to a shared checkout.
      for (const [index, session] of ids.entries()) {
        if (!working[index]) continue;

        const conversation = yield* attempt("target.open", () =>
          this.harness.conversation(session, context),
        );

        if (conversation) {
          yield* Effect.promise(async () => await this.deps.stopped?.(conversation.id));
          yield* attempt("target.abort", () => conversation.abort(context, { background: true }));
        }
      }

      // Then the remote children of the subtree, asked their state first in batches of
      // REMOTE_STOP_LOOKUPS (bounded round trips, and a retry still reaches the ones a first call
      // missed): only one its object says is running is stopped. These results only shape the reply.
      const remote = this.deps.remote;
      let stopped = 0;
      let failed = 0;

      for (let index = 0; remote && index < hosted.length; index += REMOTE_STOP_LOOKUPS) {
        const batch = hosted.slice(index, index + REMOTE_STOP_LOOKUPS);

        const results = yield* attempt("target.remote_stops", () =>
          Promise.all(
            batch.map(async (publicId) => {
              if (!remote) return 0;

              // A state-only read: its own object's answer, without its transcript or evidence.
              let state: RemoteStatus["state"];

              try {
                state = (await remote.status(publicId, 1, { stateOnly: true })).state;
              } catch {
                // Unreachable: try to stop it anyway rather than leave a run behind.
                state = "running";
              }

              if (state !== "running") return 0;

              try {
                return (await remote.stop(publicId)).ok ? 1 : -1;
              } catch {
                return -1;
              }
            }),
          ),
        );

        for (const result of results) {
          if (result > 0) stopped++;

          if (result < 0) failed++;
        }
      }

      const idleRemotes = hosted.length - stopped - failed;

      if (!anyLocal && stopped === 0 && failed === 0)
        return hosted.length === 0
          ? `Nothing to cancel on \`${id}\` (idle, done, or an external run this server doesn't own).`
          : `Nothing was running on \`${id}\` (its own tasks have finished, and its ${hosted.length} remote child(ren) are idle too).`;

      if (stopped === 0 && failed === 0) return `Cancelled task \`${id}\`.`;

      return `Cancelled task \`${id}\`. Its remote children run in their own session objects: it stopped ${stopped} of them${failed > 0 ? `, and ${failed} could not be stopped` : ""}${idleRemotes > 0 ? `, while ${idleRemotes} had nothing running` : ""}.`;
    });
  }

  /**
   * Tell a worker's parent that its run died here. A worker reports with send_to_session; one
   * whose run died can't call anything, and its parent is usually idle, so without this it would
   * wait forever. Failures only: success is the worker's own report. Never throws.
   */
  notifyParentOfFailedRun = async (child: ConversationId, error: string) => {
    try {
      const parent = await this.harness.commit((tx) => parentOf(tx, child), BACKGROUND_CONTEXT);

      if (parent === undefined) return "no-parent";
      const now = this.now();

      const record = findChild(
        await this.harness.snapshot(Children, parent, BACKGROUND_CONTEXT),
        child,
      );

      // A remote child's run fails in its own object, which reports its own failure: nothing here
      // can read it, and its id names no conversation of this object to attach evidence from.
      if (!record || isRemote(record)) return "no-parent";

      if (record.lastReportAt !== undefined && now - record.lastReportAt < REPORT_GRACE_MS)
        return "already-reported";

      if (record.notifiedAt !== undefined && now - record.notifiedAt < BEACON_THROTTLE_MS)
        return "throttled";

      const evidence = await Effect.runPromise(this.evidence(child, "error"));
      const conversation = await this.harness.conversation(parent, BACKGROUND_CONTEXT);

      if (!conversation) return "no-parent";

      await conversation.commit(async (tx) => {
        await conversation.submit(tx, {
          type: "input",
          content: workerFailureMessage({
            child: String(child),
            error,
            evidence: formatHandoffEvidence(evidence),
          }),
          requestId: `worker-failure:${child}:${Math.floor(now / BEACON_THROTTLE_MS)}`,
          whenBusy: "steer",
        });

        const current = findChild(await tx.doc(Children, parent), child);

        if (current) current.notifiedAt = now;
      }, BACKGROUND_CONTEXT);

      return "sent";
    } catch {
      return "failed";
    }
  };

  /**
   * Tell a remote worker's parent that one of its runs died, for the owner-side handler a session
   * object's failure reaches. The child runs in its own object, so this object has no transcript
   * to read: the message is the same one a local child's failed run produces (workerFailureMessage,
   * with the public id where the conversation id goes), and `evidence` is what the child's own
   * object computed for it (`status`).
   *
   * `parent` is resolved by the caller from owner's own `child-parent:` record, so a caller can
   * only ever notify the session that spawned the child. The dedupe mark, the message and the
   * submission are ONE commit against the parent: a repeated call for the same run finds the mark
   * and does nothing, so at-least-once calls notify exactly once. A worker that reported within
   * REPORT_GRACE_MS suppresses the notice as a local one's does, and the beacon throttle a local
   * child's parent gets still applies.
   */
  notifyRemoteParentOfFailedRun = async (input: {
    parent: ConversationId;
    child: string;
    /** Stable for one failed run, so a retried notice finds the mark the first one wrote. */
    runKey: string;
    error: string;
    /** The child's server-computed facts, from its own object when it could be read. */
    evidence?: string;
    now: number;
  }): Promise<
    "sent" | "already-reported" | "already-notified" | "throttled" | "no-parent" | "failed"
  > => {
    try {
      const now = input.now;

      const record = findChild(
        await this.harness.snapshot(Children, input.parent, BACKGROUND_CONTEXT),
        input.child,
      );

      // A local child's failure is not this path's, and a record that is here but local means the
      // caller named the wrong child: nothing to notify, however often it is retried.
      if (record !== undefined && !isRemote(record)) return "no-parent";

      // The parent's registry is where a local child's failure is read from. A remote child's
      // entry can be pruned once it is idle, so a missing one still notifies: the submission's
      // request id is the dedupe that keeps at-least-once retries to one notice.
      if (record?.notifiedRun === input.runKey) return "already-notified";

      if (record?.lastReportAt !== undefined && now - record.lastReportAt < REPORT_GRACE_MS)
        return "already-reported";

      if (record?.notifiedAt !== undefined && now - record.notifiedAt < BEACON_THROTTLE_MS)
        return "throttled";

      const conversation = await this.harness.conversation(input.parent, BACKGROUND_CONTEXT);

      // The parent session is not hosted here: no retry can find it, so this is terminal too.
      if (!conversation) return "no-parent";

      await conversation.commit(async (tx) => {
        await conversation.submit(tx, {
          type: "input",
          content: workerFailureMessage({
            child: input.child,
            error: input.error,
            evidence: input.evidence ?? "",
          }),
          requestId: `worker-failure:${input.child}:${input.runKey}`,
          whenBusy: "steer",
        });

        const current = findChild(await tx.doc(Children, input.parent), input.child);

        if (current) {
          current.notifiedAt = now;
          current.notifiedRun = input.runKey;
        }
      }, BACKGROUND_CONTEXT);

      return "sent";
    } catch {
      return "failed";
    }
  };

  tools(): ToolRegistration[] {
    const text = (value: string): ToolExecutionResult => ({
      output: [{ type: "text", text: value }],
    });

    const run = <A>(effect: Effect.Effect<A, unknown>, context: Context) =>
      Effect.runPromise(effect, { signal: context.abortSignal });

    return [
      defineTool({
        name: "spawn_task",
        description: `Delegate a self-contained task to a child session and return IMMEDIATELY with {taskId, url}. The child is linked as a child of this session and is told to report back here with send_to_session; to wait for it, register wait_for kind=session_turn with its id and end your turn; poll it with task_status and stop it with cancel_task. Mode defaults to 'code': the child shares this session's checkout (same sandbox and branch, so it sees your uncommitted work) unless you pass isolatedWorktree true or a branch, which give it its own checkout and branch cloned fresh from your base ref, or a repo other than yours; use 'ask' for read-only investigation and 'scratch' for no repository. Loop guard: spawned children may delegate one further level, then spawn_task refuses (depth ≥ ${MAX_SPAWN_DEPTH}). The owner, not you, sets a worker's model, thinking effort and speed. A child runs on the worker model the owner set for this session (in an orchestrator's or the chief's model menu, under Workers), or on this session's own model when none is set. A child's thinking effort and speed are the owner's worker effort and speed: where the owner's worker effort is unset a session the owner started (a top-level session, an orchestrator or the chief) starts its children at the owner's default effort, and where its worker speed is unset they run at standard speed. A spawned worker's own children start on its worker settings where the owner set them, and otherwise on its own current model, effort, speed and auto-fallback, so they follow changes the owner makes to it. A call that names a worker setting (model, thinkingLevel, effort, speed or autoFallback) is refused and creates no task.`,
        parameters: SPAWN_TASK_PARAMETERS,
        prepareArguments: refuseWorkerChoices(SPAWN_TASK_PARAMETERS),
        replay: "safe",
        executionMode: "sequential",
        execute: async (input, api, context) => {
          // Named field by field, never spread: recovery re-runs a checkpointed call here without
          // prepareArguments or validation, so arguments saved under an older schema can carry a
          // model, effort, speed or fallback that spawn must never see.
          const result = await run(
            this.spawn(
              api.conversationId,
              {
                prompt: input.prompt,
                ...(input.repo !== undefined && { repo: input.repo }),
                ...(input.branch !== undefined && { branch: input.branch }),
                ...(input.isolatedWorktree !== undefined && {
                  isolatedWorktree: input.isolatedWorktree,
                }),
                ...(input.mode !== undefined && { mode: input.mode }),
                requestId: `tool:${api.taskId}`,
              },
              context,
            ),
            context,
          );

          if (!result.ok) return text(result.error);

          const linked =
            input.issue === undefined
              ? undefined
              : await this.deps
                  .issueLink?.({
                    parent: api.conversationId,
                    issue: input.issue,
                    child: result.taskId,
                    // The task id is a session id, not a UUID, so it cannot be the request id.
                    // A fresh UUID is enough: the link is already the issue's current answer.
                    requestId: crypto.randomUUID(),
                  })
                  .catch(() => ({
                    linked: false,
                    reason: "the issue tracker is unavailable right now",
                  }));

          const issueNote =
            input.issue === undefined
              ? ""
              : linked?.linked === true
                ? `\nIssue: \`${input.issue}\` is linked to this session.`
                : `\nIssue: \`${input.issue}\` was not linked (${linked?.reason ?? "the issue tracker is unavailable right now"}); the task itself was created.`;

          return text(
            `Spawned task \`${result.taskId}\` — ${result.url}\nMetadata: model=${result.model} · createdAt=${iso(result.createdAt)}. It runs in the background. To wait for it, register wait_for kind=session_turn with session_id=${result.taskId} and end your turn; read its state with task_status(taskId) and stop it with cancel_task.${issueNote}`,
          );
        },
      }),
      defineTool({
        name: "task_status",
        description:
          "Status of a spawned task (or another session you can reach): running / done / error, the server-computed evidence (files written, commands run, failures the tools reported, git, PR) and the recent transcript tail.",
        parameters: obj({
          taskId: str({ description: "The task/session id returned by spawn_task." }),
          transcript_lines: opt(
            int({
              minimum: 1,
              maximum: 50,
              description: "Trailing transcript entries to include (default 12).",
            }),
          ),
        }),
        replay: "safe",
        execute: async ({ taskId, transcript_lines }, api, context) => {
          const status = await run(
            this.status(api.conversationId, taskId, transcript_lines ?? 12, context),
            context,
          );

          return text(status.ok ? status.text : status.error);
        },
      }),
      defineTool({
        name: "cancel_task",
        description:
          "Cancel a spawned task's in-flight run (drops queued messages too, and stops its own children). Only tasks this session started with spawn_task. The child can be resumed later with send_to_session.",
        parameters: obj({
          taskId: str({ description: "The task/session id returned by spawn_task." }),
        }),
        replay: "unsafe",
        executionMode: "sequential",
        execute: async ({ taskId }, api, context) =>
          text(await run(this.cancel(api.conversationId, taskId, context), context)),
      }),
      defineTool({
        name: "send_to_session",
        description:
          "Send a message to another session: a task you spawned, your parent (a worker reporting back), or, in sessions started from the web app, any other session. If it's mid-run it's folded into the current turn (picked up at the next stopping point); if it's idle it starts a new turn. Use this to redirect or follow up on a child without opening it. If you asked for a callback, no wait is needed. Use wait_for kind=session_turn only to observe a turn ending, which may be an interim status. A report to your own parent gets a server-computed evidence block appended.",
        parameters: obj({
          id: str({ description: "The target session's id." }),
          message: str({
            minLength: 1,
            maxLength: 32_768,
            description: "The message to deliver.",
          }),
          delivery_id: opt(
            str({
              maxLength: 128,
              description:
                "Optional caller-generated correlation id. Omit to receive a generated delivery receipt.",
            }),
          ),
        }),
        replay: "safe",
        executionMode: "sequential",
        execute: async ({ id, message, delivery_id }, api, context) => {
          const result = await run(
            this.send(
              api.conversationId,
              { id, message, deliveryId: delivery_id?.trim() || `tool:${api.taskId}` },
              context,
            ),
            context,
          );

          return text(
            result.ok
              ? `Delivery \`${result.deliveryId}\` status=${result.status}: ${result.message}`
              : result.error,
          );
        },
      }),
      defineTool({
        name: "list_children",
        description: `List the tasks this session spawned, newest first: id, model, mode, task title, and whether each is running or idle. At most ${CHILDREN_LISTED} are listed; total and running count them all, and notShown says how many older ones were left out.`,
        parameters: obj({}),
        replay: "safe",
        execute: async (_, api, context) =>
          text(JSON.stringify(await run(this.list(api.conversationId), context))),
      }),
    ];
  }
}

/** A child's workspace document, and how its briefing describes it. */
type ChildPlacement = { workspace?: WorkspaceState; checkout: ChildCheckout };

/**
 * Where a child works. Code mode shares the parent's checkout (its sandboxes) when the repository
 * matches and nothing asks for isolation; otherwise the child gets its own checkout and branch.
 * Ask mode is a read-only checkout of its own: a sandbox is configured once, so a read-only child
 * can't share a writable parent's.
 */
function childWorkspace(input: {
  parent: WorkspaceState | undefined;
  parentId: string;
  childId: string;
  mode: ChildMode;
  repository: string | undefined;
  sameRepository: boolean;
  branch?: string;
  isolated: boolean;
}): ChildPlacement {
  const parentConfig = input.parent?.config;

  // A read-only parent (such as a pull request reviewer) can't grant write access through a
  // child: whatever the mode or repository, the child gets a read-only checkout, never none.
  const inherited = parentConfig?.readOnly === true;
  const repository = input.repository ?? (inherited ? parentConfig.repository : undefined);

  if ((input.mode === "scratch" && !inherited) || !repository)
    return { checkout: { kind: "none" } };

  const ref = input.sameRepository && parentConfig ? parentConfig.ref : "HEAD";

  if (input.mode === "ask" || inherited) {
    const config = workspaceConfig({ repository, ref }, input.childId, {
      readOnly: true,
    });

    return {
      workspace: { config },
      checkout: { kind: "read-only", repository: config.repository, ref },
    };
  }

  if (
    input.sameRepository &&
    parentConfig &&
    !parentConfig.readOnly &&
    !input.isolated &&
    input.branch === undefined
  )
    return {
      workspace: {
        config: parentConfig,
        sharedWith: input.parent?.sharedWith ?? input.parentId,
        ...(input.parent?.attached && { attached: input.parent.attached }),
        ...(input.parent?.activeRepository && {
          activeRepository: input.parent.activeRepository,
        }),
      },
      checkout: {
        kind: "shared",
        repository: parentConfig.repository,
        branch: parentConfig.branch,
      },
    };

  const config = {
    ...workspaceConfig({ repository, ref }, input.childId),
    ...(input.sameRepository && parentConfig && { networkHosts: parentConfig.networkHosts }),
    ...(input.branch !== undefined && { branch: input.branch }),
  };

  return {
    workspace: { config },
    checkout: { kind: "isolated", repository: config.repository, branch: config.branch, ref },
  };
}
