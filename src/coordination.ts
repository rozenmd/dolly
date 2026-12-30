import {
  activeTask,
  assignedTask,
  deliverTaskInput,
  INITIAL_TASK,
  taskAssignment,
} from "./task-state";
import { ASK_OWNER_TOOL_NAME } from "./attention";
import { BACKGROUND_CONTEXT, withAbortSignal, type Context } from "@earendil-works/chord/context";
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
  compile,
  int,
  obj,
  oneOf,
  opt,
  str,
  type Schema as JsonSchema,
  type Static,
} from "@earendil-works/pi-schema";
import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  ConversationWorkspace,
  READ_ONLY_TOOLS,
  isReadOnly,
  workspaceConfig,
  type WorkspaceState,
} from "./workspace";
import {
  DEFAULT_THINKING_LEVEL,
  SessionModel,
  SessionModelInput,
  canonicalModel,
  modelProvider,
  type Speed,
} from "./models";
import { fallbackEffort, normalizeEffort, type Effort } from "./model-capabilities";
import { attempt, isMissingRpcMessage, OperationError } from "./operations";
import {
  DELIVERY_UNCONFIRMED,
  durableObjectStorageReset,
  deliveryAttempt,
  retryDeliveryRpc,
} from "./delivery-retry";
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
  REPORT_EVIDENCE_ENTRIES,
  REPORT_EVIDENCE_MS,
  evidenceFromTranscript,
  formatHandoffEvidence,
  lastReply,
  lastReplyTail,
  type ChildCheckout,
  type EvidenceState,
  type HandoffEvidence,
} from "./child-report";

export const MAX_SPAWN_DEPTH = 2;

const SESSION_MESSAGE_MAX = 32_768;
const sessionMessageFits = compile(str({ maxLength: SESSION_MESSAGE_MAX })).check;

const sessionMessageHint =
  "Send a summary with a path or link the recipient can read, or split it into numbered parts (1/N, 2/N, …), each at most 32,768 characters.";

const SESSION_SEND_PARAMETERS = obj({
  id: str({ description: "The target session's id." }),
  message: str({
    minLength: 1,
    maxLength: SESSION_MESSAGE_MAX,
    description: `The message to deliver. ${sessionMessageHint}`,
  }),
  delivery_id: opt(
    str({
      maxLength: 128,
      description:
        "Optional caller-generated correlation id. Omit to receive a generated delivery receipt.",
    }),
  ),
});

const oldestRemote = (children: Readonly<Record<string, Child>>) =>
  Object.values(children)
    .filter(isRemote)
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
    .slice(0, REMOTE_STATUS_LOOKUPS)
    .map(refOf);

const crowdedChildren = (children: Readonly<Record<string, Child>>) =>
  Object.keys(children).length >= CHILDREN_KEPT ||
  JSON.stringify(children).length >= CHILDREN_BYTES - 1024;

export const CHILDREN_LISTED = 50;

type ParentLookup = { checked: boolean; value?: string };

const REMOTE_STATUS_LOOKUPS = 10;

async function currentModel(harness: Harness, id: ConversationId): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    const model = await Promise.race([
      harness
        .conversation(id, BACKGROUND_CONTEXT)
        .then(
          async (conversation) => (await conversation?.agent(BACKGROUND_CONTEXT))?.model?.modelId,
        ),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 3_000);
      }),
    ]);

    return model === undefined ? undefined : canonicalModel(model);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export const REMOTE_STOP_LOOKUPS = 10;

export const CHILDREN_KEPT = 500;
export const CHILDREN_BYTES = 256 * 1024;

const recordBytes = (key: string, child: Child) => key.length + JSON.stringify(child).length + 4;

export function pruneChildren(
  state: ChildrenState,
  working: ReadonlyMap<string, unknown>,
  keep: string,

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

    if (isRemote(child) && !settledRemote.has(refOf(child))) continue;

    bytes -= recordBytes(key, child);
    count--;
    delete state.children[key];
    pruned.push(String(child.id));
  }

  return pruned;
}

const REPORT_GRACE_MS = 2 * 60_000;

const BEACON_THROTTLE_MS = 10 * 60_000;

const EVIDENCE_SCAN_ENTRIES = 2_000;

export type ChildMode = "ask" | "code" | "scratch";

export const SessionIndex = defineDoc<{ ids: Record<string, ConversationId> }>({
  kind: "app.session-index",
  version: 1,
  scope: "session",
  initial: () => ({ ids: {} }),
  checkpointWhen: () => false,
});

type ChildFields = {
  task?: string;
  model: string;

  content?: string;

  title?: string;

  digest?: string;

  mode?: ChildMode;
  createdAt?: number;

  lastReportAt?: number;

  notifiedAt?: number;

  notifiedRun?: string;
};

type LocalChild = ChildFields & { id: ConversationId; remote?: false };

type RemoteChildEntry = ChildFields & { id: string; remote: true };

type Child = LocalChild | RemoteChildEntry;

const isRemote = (child: Child): child is RemoteChildEntry => child.remote === true;

const isLocal = (child: Child): child is LocalChild => child.remote !== true;

const refOf = (child: Child) => String(child.id);

type Reached =
  | { ok: true; target: ConversationId; remote?: undefined; child?: Child; parent: boolean }
  | { ok: true; target?: undefined; remote: string; child: RemoteChildEntry; parent: false }
  | { ok: false; error: string; target?: undefined; remote?: undefined; child?: undefined };

const REMOTE_STATES: Record<RemoteStatus["state"], "running" | "done" | "error"> = {
  running: "running",
  error: "error",
  idle: "done",
};

const REMOTE_DELIVERY_RECEIPT =
  "It runs in its own session object, so the message was handed to the object hosting it: whether it joined a turn already in progress isn't visible from here.";

export function messageNotTaken(id: string) {
  return `\`${id}\` did not take the message.`;
}

export const noSuchSession = (id: string) => `No task/session with id \`${id}\`.`;

export const notOwnTask = (id: string) =>
  `\`${id}\` is not a task this session spawned or its parent.`;

export type DeliveryStatus = "sent" | "steered" | "started";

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

export type ChildStart = Pick<WorkerSettings, "speed" | "autoFallback"> & {
  spawned?: boolean;
  ownerChiefSpawn?: true;
  followsParentSettings?: boolean;
  fallbackTarget?: { model: string; thinkingLevel?: Effort; speed?: Speed };

  startedOn?: { from: string; to: string; returnThinkingLevel: Effort };
};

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

const firstLine = (content: string) => content.trim().split("\n")[0] ?? "";

const title = (content: string, secrets: readonly string[]) =>
  redact(firstLine(content), secrets).slice(0, 80);

const titleOf = (child: Child, secrets: readonly string[]) => {
  if (child.title !== undefined) return child.title;

  return redact(firstLine(child.content ?? ""), secrets).slice(0, 80);
};

const UNTITLED_TASK = "Spawned task";

export async function childPromptDigest(text: string) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));

  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const samePrompt = (child: Child, prompt: string, digest: string) =>
  child.digest === undefined ? child.content === prompt : child.digest === digest;

type LiveTaskId = Awaited<ReturnType<Tx["scanTasks"]>>["items"][number]["id"];

export async function workingChildren(tx: Tx, parent: ConversationId) {
  const working = new Map<string, LiveTaskId[]>();

  const under = new Map<string, string | null>();

  const childOf = async (id: ConversationId) => {
    const known = under.get(String(id));

    if (known !== undefined) return known;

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
      for (const task of (await scanLive(tx, query)).items) {
        const child = await childOf(task.conversationId);

        if (child !== null) working.set(child, [...(working.get(child) ?? []), task.id]);
      }
    }

  return working;
}

const LIVE = ["pending", "running", "waiting", "sleeping", "completing"] as const;

export async function isWorking(tx: Tx, id: ConversationId) {
  for (const status of LIVE) {
    if (await anyLive(tx, { conversationId: id, status, background: false })) return true;

    if (await anyLive(tx, { conversationId: id, status, kind: DELIVERY })) return true;
  }

  return false;
}

export async function subtreeOf(
  harness: Harness,
  id: ConversationId,
  context: Context,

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

export async function remoteChildrenOf(harness: Harness, id: ConversationId, context: Context) {
  const state = await harness.snapshot(Children, id, context);

  return Object.values(state?.children ?? {})
    .filter(isRemote)
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))
    .map(refOf);
}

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

export async function childrenOf(harness: Harness, id: ConversationId, context: Context) {
  return (await childrenByHome(harness, id, context)).local;
}

export async function workingIn(tx: Tx, ids: readonly ConversationId[]) {
  for (const id of ids) if (await isWorking(tx, id)) return id;

  return undefined;
}

export async function pendingDelivery(tx: Tx, id: ConversationId) {
  for (const status of LIVE) {
    const delivery = await anyLive(tx, { conversationId: id, status, kind: DELIVERY });

    if (delivery) return delivery.id;
  }

  return undefined;
}

const parentOf = async (tx: Tx, id: ConversationId) =>
  (await tx.conversation(id))?.owner?.conversationId;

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

export function transcriptTail(
  entries: readonly EntryRecord[],
  lines: number,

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

    if (message.role === "toolResult")
      items.push(
        `• tool_result${message.isError ? " ✗" : ""}: ${clip(blockText(message.content))}`,
      );
  }

  return items.length ? items.slice(-lines).join("\n") : "_(no transcript yet)_";
}

export type SpawnInput = {
  prompt: string;
  requestId: string;
  repo?: string;
  branch?: string;
  isolatedWorktree?: boolean;
  mode?: ChildMode;
  model?: string | null;
};

export type OwnerSpawn = {
  model?: string;
  explicit?: true;
};

export type SpawnResult =
  | {
      ok: true;
      taskId: string;
      model: string;
      url: string;
      createdAt: number;

      remote?: true;
    }
  | { ok: false; error: string };

const depthRefusal = (depth: number) =>
  `spawn_task refused: this session is already ${depth} spawn hops from a human-created session (max ${MAX_SPAWN_DEPTH}). Do the work here, or report back to your parent instead of delegating further.`;

type ConversationHandle = NonNullable<Awaited<ReturnType<Harness["conversation"]>>>;

type RemotePlan =
  | { state: "recorded"; existing: Child }
  | { state: "fresh"; depth: number; task: string }
  | { state: "refused"; error: string };

type SpawnDiagnostic = { depth?: number };

type RemoteSpawn = {
  diagnostic?: SpawnDiagnostic;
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
  requestedModel: string | undefined;
  toolRefusal: string | undefined;
  ownerSpawn?: true;
  parentWorkspace: WorkspaceState | undefined;

  childTitle: string;
};

export type WorkerSettings = {
  model?: string;
  thinkingLevel?: string;
  speed?: Speed;
  autoFallback?: boolean;

  fallback?: { model: string; thinkingLevel?: string | null; speed?: Speed | null };

  startedOn?: { from: string; reason: string };

  error?: string;
};

export function resolveWorkerSettings(
  worker: WorkerSettings,
  agent: { model?: { modelId: string }; thinkingLevel?: string },
  own: Pick<WorkerSettings, "thinkingLevel" | "speed" | "autoFallback"> | undefined,
  requestedModel?: string,
) {
  const model = Schema.decodeUnknownSync(SessionModelInput)(
    requestedModel ?? worker.model ?? agent.model?.modelId,
  );

  const onFallback = requestedModel === undefined && worker.startedOn !== undefined;
  const effort = worker.thinkingLevel ?? own?.thinkingLevel;

  const thinkingLevel = onFallback
    ? fallbackEffort(model, worker.fallback?.thinkingLevel)
    : effort === undefined
      ? undefined
      : normalizeEffort(model, effort);

  return {
    model,
    thinkingLevel,
    speed: worker.speed ?? own?.speed,
    autoFallback: worker.autoFallback ?? own?.autoFallback,
    onFallback,
    effort,
  };
}

export type ParentReport = {
  to: string;

  send(input: {
    message: string;
    deliveryId: string;
  }): Promise<{ ok: true; deliveryId: string; message: string } | { ok: false; error: string }>;
};

const SUBREQUEST_DEPTH_LIMIT = "Subrequest depth limit exceeded";

const isSubrequestDepthLimit = (message: string) =>
  message.replace(/^(?:remote exception: )+/, "").split(".", 1)[0] === SUBREQUEST_DEPTH_LIMIT;

function spawnStage(operation: string) {
  switch (operation) {
    case "child.remote_create":
    case "child.create":
      return "create";
    case "child.remote_publish":
      return "publish";
    case "child.record":
      return "record";
    case "children.prune":
      return "prune";
    default:
      return "preflight";
  }
}

export type CoordinationDeps = {
  hosting?: "homed" | "owner-hosted";

  spawnInvocation?: () => "alarm" | "direct";

  depth?: (id: ConversationId) => Promise<number | undefined>;

  worker?: (id: ConversationId) => Promise<boolean | undefined>;

  report?: () => ParentReport | undefined;

  repository?: (name: string, context: Context) => Promise<string>;

  reachesAll?: (id: ConversationId) => Promise<boolean>;

  issueLink?: (input: {
    parent: ConversationId;
    issue: string;
    child: string;
    requestId: string;
  }) => Promise<{ linked: boolean; reason?: string }>;

  homedTarget?: (id: string) => Promise<string | undefined>;

  homedPossible?: (id: string) => boolean;

  deliverFrom?: (input: {
    to: string;

    requestId: string;
    content: string;
    resumeTask?: string;
    whenBusy?: "steer" | "followUp";
    automated?: true;
  }) => Promise<{ ok: true; status?: DeliveryStatus } | { ok: false; error: string }>;

  elsewhereId?: (id: string) => boolean;

  statusElsewhere?: (
    caller: ConversationId,
    id: string,
    lines: number,
    readOnly: () => Promise<boolean>,
  ) => Promise<RemoteStatus | { error: string } | undefined>;

  stopped?: (id: ConversationId) => Promise<void>;

  cancelElsewhere?: (id: string) => Promise<string | undefined>;

  link?: (id: string) => Promise<string>;

  title?: (id: ConversationId) => Promise<string | undefined>;

  childrenAskOwner?: (id: ConversationId) => Promise<boolean>;

  prepareResume?: (id: ConversationId) => Promise<void>;

  workerSettings?: (id: ConversationId) => Promise<WorkerSettings>;

  ownSettings?: (
    id: ConversationId,
  ) => Promise<Pick<WorkerSettings, "thinkingLevel" | "speed" | "autoFallback">>;

  modelUnavailable?: (model: string, listAccepted?: true) => Promise<string | undefined>;

  defaultThinkingLevel?: () => Promise<string | null>;

  alias?: (id: string) => Promise<ConversationId | undefined>;

  spawned?: (id: ConversationId, createdAt: number, start: ChildStart) => Promise<void>;

  started?: (id: ConversationId, start: ChildStart) => Promise<void>;

  workspaceName?: (id: ConversationId) => Promise<string>;

  address?: (id: ConversationId) => Promise<string>;

  remote?: RemoteSessions;

  remoteParentOf?: (publicId: string) => Promise<string | undefined>;

  titleSecrets?: () => Promise<readonly string[]>;

  titled?: (id: ConversationId, prompt: string) => void;
  now?: () => number;
};

const branchName = (branch: string) =>
  /^(?!\/|.*\/\/|.*\.\.|.*@\{|.*\.lock$)[\w./-]{1,200}$/.test(branch);

export const WORKER_CHOICE_FIELDS = [
  "workerModel",
  "thinkingLevel",
  "effort",
  "speed",
  "autoFallback",
  "workerThinkingLevel",
  "workerSpeed",
  "workerAutoFallback",
] as const;

export function isWorkerChoiceField(field: string) {
  const name = field.toLowerCase();

  return (
    field !== "model" &&
    (name.includes("model") ||
      name.startsWith("worker") ||
      /effort|speed|fallback|thinking/.test(name))
  );
}

export const MAX_SPAWN_MODEL_ID_LENGTH = 100;

const SPAWN_MODEL_GUIDANCE =
  "Use the optional model only when the owner asked for a specific model for this task; otherwise leave it out to use this session's Workers model, or this session's own model if unset. Use an exact model id: unknown or unavailable ids are refused with the accepted list. Thinking effort, speed and auto-fallback remain the owner's settings.";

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
  model: opt(
    str({
      maxLength: MAX_SPAWN_MODEL_ID_LENGTH,
      description: "Exact model id for this task, only when the owner asked.",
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

export function refuseWorkerChoices<Args>(parameters: JsonSchema<Args>) {
  const { properties } = parameters;

  const offered = Predicate.isObject(properties)
    ? Object.keys(properties).filter(isWorkerChoiceField)
    : [];

  if (offered.length > 0)
    throw new Error(
      `spawn_task's schema may only offer model as a worker setting: it offers ${offered.join(", ")}`,
    );

  return (args: ToolCall["arguments"]): Args => {
    const named = Predicate.isObject(args) ? Object.keys(args).filter(isWorkerChoiceField) : [];

    if (named.length > 0)
      throw new Error(
        `spawn_task refused: it doesn't take ${named.join(", ")}. ${SPAWN_MODEL_GUIDANCE} No task was created: spawn again without ${named.join(", ")}.`,
      );

    const model = Predicate.isObject(args) && "model" in args ? args.model : undefined;

    if (Predicate.isString(model) && model.length > MAX_SPAWN_MODEL_ID_LENGTH)
      throw new Error(
        `spawn_task refused: model ids must be at most ${MAX_SPAWN_MODEL_ID_LENGTH} characters.`,
      );

    const prepared =
      model !== undefined && !Predicate.isString(model)
        ? { ...args, model: model === null ? undefined : "" }
        : args;

    // SAFETY: the arguments are not validated yet, as the model sent them. Pi validates them against
    // `parameters` before execute() sees them.
    return prepared as Args;
  };
}

export class Coordination {
  private readonly delivery: Delivery;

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

  private async settledRemote(oldest: readonly string[]) {
    const remote = this.deps.remote;
    const settled = new Set<string>();

    if (!remote) return settled;

    for (const publicId of oldest) {
      try {
        const status = await remote.status(publicId, 1, { stateOnly: true });

        if (status.state !== "running") settled.add(publicId);
      } catch {}
    }

    return settled;
  }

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

        const working = await workingChildren(tx, parent);

        pruneChildren(state, working, key, settled);
      }, context);
    } catch {}
  }

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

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

  private async hostedChild(
    caller: ConversationId,
    id: string,
    context: Context,
    knownParent?: ParentLookup,
  ) {
    const remoteParentOf = this.deps.remoteParentOf;

    if (remoteParentOf) {
      const parent = await remoteParentOf(id);

      if (knownParent) {
        knownParent.checked = true;
        knownParent.value = parent;
      }

      if (parent === undefined) return undefined;

      const callerName = this.deps.address ? await this.deps.address(caller) : String(caller);

      if (parent !== callerName) return undefined;
    }

    const state = await this.harness.snapshot(Children, caller, context);

    return Object.values(state?.children ?? {}).find(
      (child): child is RemoteChildEntry => isRemote(child) && refOf(child) === id,
    );
  }

  private async reach(
    caller: ConversationId,
    id: string,
    context: Context,
    knownParent?: ParentLookup,
  ): Promise<Reached> {
    const index = await this.harness.snapshot(SessionIndex, context);

    const indexed = (key: string) =>
      Object.hasOwn(index?.ids ?? {}, key) ? index?.ids[key] : undefined;

    const alias = await this.deps.alias?.(id);
    const target = indexed(id) ?? (alias === undefined ? undefined : indexed(String(alias)));

    if (target === undefined) {
      const hosted = await this.hostedChild(caller, id, context, knownParent);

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

  private async homed(
    caller: ConversationId,
    id: string,
    context: Context,
  ): Promise<string | undefined> {
    const homedTarget = this.deps.homedTarget;
    const possible = this.deps.homedPossible;

    if (homedTarget === undefined || possible === undefined) return undefined;

    if (!possible(id)) return undefined;

    if (isReadOnly(await this.harness.snapshot(ConversationWorkspace, caller, context)))
      return undefined;

    if (!(await this.deps.reachesAll?.(caller))) return undefined;

    return await homedTarget(id);
  }

  private async deliverToObject(
    caller: ConversationId,
    input: { id: string; message: string; deliveryId: string },
    target: string,
    relation: "Your parent session" | "Session",
    resumeTask: string | undefined,
    signal: AbortSignal,
  ): Promise<
    { ok: true; deliveryId: string; status: "sent"; message: string } | { ok: false; error: string }
  > {
    const remote = this.deps.remote;

    if (!remote)
      return {
        ok: false,
        error: `\`${input.id}\` runs in its own session object, which this object cannot deliver to.`,
      };

    const from = this.deps.address ? await this.deps.address(caller) : String(caller);

    const delivered = await remote.deliver(
      target,
      {
        requestId:
          relation === "Your parent session"
            ? `session-message:${input.deliveryId}`
            : `session-message:from:${from}:${input.deliveryId}`,
        content: sessionNoticeMessage({ from, relation, message: input.message }),
        ...(resumeTask !== undefined && { resumeTask }),
      },
      signal,
    );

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

  watchable = async (caller: ConversationId, id: string, context: Context) => {
    const reached = await this.reach(caller, id, context);

    if (!reached.ok) return { error: reached.error };

    if (reached.remote !== undefined) return { remote: reached.remote };

    return { target: reached.target };
  };

  private async titleSecretsOrUndefined(): Promise<readonly string[] | undefined> {
    try {
      return (await this.deps.titleSecrets?.()) ?? [];
    } catch {
      return undefined;
    }
  }

  private async titleOfRecord(child: Child): Promise<string> {
    if (child.title !== undefined) return child.title;

    const secrets = await this.titleSecretsOrUndefined();

    return secrets === undefined ? UNTITLED_TASK : titleOf(child, secrets);
  }

  childTitle = async (id: ConversationId) => {
    const parent = await this.harness.commit((tx) => parentOf(tx, id), BACKGROUND_CONTEXT);

    if (parent === undefined) return undefined;

    const record = findChild(await this.harness.snapshot(Children, parent, BACKGROUND_CONTEXT), id);

    return record ? await this.titleOfRecord(record) : undefined;
  };

  spawn = Effect.fn("Coordination.spawn")(function* (
    this: Coordination,
    parent: ConversationId,
    input: SpawnInput,
    context = BACKGROUND_CONTEXT,
    owner: OwnerSpawn = {},
    diagnostic?: SpawnDiagnostic,
  ) {
    if (!input.prompt.trim())
      return { ok: false, error: "Need a prompt to spawn a task." } satisfies SpawnResult;

    const toolModel = input.model == null ? undefined : canonicalModel(input.model);
    const requestedModel = owner.model ?? toolModel;
    const unavailable = this.deps.modelUnavailable;

    const toolModelError =
      toolModel === undefined
        ? undefined
        : unavailable
          ? yield* attempt("child.model", () => unavailable(toolModel, true))
          : "Model availability could not be checked. Accepted model ids: none.";

    const modelRefusal =
      toolModelError === undefined ? undefined : `spawn_task refused: ${toolModelError}`;

    if (toolModel !== undefined && !Schema.is(SessionModel)(toolModel))
      return {
        ok: false,
        error: modelRefusal ?? "spawn_task refused: expected an exact model id.",
      } satisfies SpawnResult;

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

    const readWorker = this.deps.workerSettings;

    const worker: WorkerSettings = readWorker
      ? yield* attempt("parent.worker_settings", () => readWorker(parent))
      : {};

    if (requestedModel === undefined && worker.error !== undefined)
      return { ok: false, error: worker.error } satisfies SpawnResult;

    const toolRefusal =
      modelRefusal ??
      (toolModel !== undefined && worker.model === undefined ? worker.error : undefined);

    const readOwn = this.deps.ownSettings;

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

    const resolved = resolveWorkerSettings(worker, agent, own, requestedModel);
    const { model, speed, autoFallback, onFallback, effort } = resolved;
    const readDefaultEffort = this.deps.defaultThinkingLevel;

    const thinkingLevel =
      toolModel !== undefined && toolRefusal === undefined && resolved.thinkingLevel === undefined
        ? normalizeEffort(
            model,
            (readDefaultEffort
              ? yield* attempt("child.default_effort", readDefaultEffort)
              : null) ?? DEFAULT_THINKING_LEVEL,
          )
        : resolved.thinkingLevel;

    const start: ChildStart = {
      ...(speed !== undefined && { speed }),
      ...(autoFallback !== undefined && { autoFallback }),
      spawned: true,
      followsParentSettings: requestedModel === undefined,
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

    const refused =
      unavailable && !(toolModel !== undefined && model === toolModel)
        ? yield* attempt("child.model", () => unavailable(model))
        : undefined;

    if (refused) return { ok: false, error: refused } satisfies SpawnResult;

    const parentWorkspace = yield* attempt("parent.workspace", () =>
      this.harness.snapshot(ConversationWorkspace, parent, context),
    );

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
        Effect.catch((error) => {
          const cause: unknown = error.cause;
          const message = cause instanceof Error ? cause.message : cause;

          if (
            diagnostic !== undefined &&
            Predicate.isString(message) &&
            isSubrequestDepthLimit(message)
          )
            return Effect.fail(
              new OperationError({ operation: "parent.repository", message, details: null }),
            );

          return Effect.succeed({ error: error instanceof Error ? error.message : String(error) });
        }),
      );

      if ("error" in resolved) {
        return {
          ok: false,
          error: `Could not use ${requested}: ${resolved.error}`,
        } satisfies SpawnResult;
      }

      repository = resolved.name;
    }

    const now = this.now();
    const digest = yield* Effect.promise(() => childPromptDigest(input.prompt));

    const keepsAskOwner = yield* attempt(
      "children.ask_owner",
      async () => (await this.deps.childrenAskOwner?.(parent)) === true,
    );

    let spawned: ConversationId | undefined;

    const secrets = yield* attempt(
      "child.title_secrets",
      async () => (await this.deps.titleSecrets?.()) ?? [],
    ).pipe(Effect.orElseSucceed((): readonly string[] | undefined => undefined));

    const childTitle = secrets === undefined ? UNTITLED_TASK : title(input.prompt, secrets);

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
        diagnostic,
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
        requestedModel,
        toolRefusal,
        ownerSpawn: owner.explicit,
        parentWorkspace,
        childTitle,
      });

    const localStart: ChildStart =
      keepsAskOwner && owner.explicit ? { ...start, ownerChiefSpawn: true } : start;

    let deferred: { key: string; oldest: string[] } | undefined;

    const created = yield* attempt("child.create", () =>
      conversation.commit(async (tx): Promise<SpawnResult> => {
        spawned = undefined;
        deferred = undefined;
        const state = await tx.doc(Children, parent);
        const key = input.requestId;

        if (Object.hasOwn(state.children, key)) {
          const existing = state.children[key];

          return samePrompt(existing, input.prompt, digest) &&
            (requestedModel === undefined || canonicalModel(existing.model) === model)
            ? {
                ok: true,
                taskId: String(existing.id),
                model: canonicalModel(existing.model),
                url: "",
                createdAt: existing.createdAt ?? now,

                ...(isRemote(existing) && { remote: true as const }),
              }
            : { ok: false, error: "requestId already used with different content or model" };
        }

        if (toolRefusal !== undefined) return { ok: false, error: toolRefusal };

        const depth = await depthOf(tx, parent);

        if (diagnostic !== undefined) diagnostic.depth = depth;

        if (depth >= MAX_SPAWN_DEPTH) return { ok: false, error: depthRefusal(depth) };

        const crowded = crowdedChildren(state.children);

        const working = crowded ? await workingChildren(tx, parent) : undefined;

        const anchor = await tx.createTask(Anchor, null, {
          ownership: { kind: "conversation" },
          background: true,
        });

        const child = await tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
        await configure(tx, child.id, {
          model: { provider: modelProvider(model), modelId: model },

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

        if (isReadOnly(parentWorkspace))
          (await tx.doc(AgentDoc, child.id)).tools = [...READ_ONLY_TOOLS, "send_to_session"];

        if (!keepsAskOwner)
          (await tx.doc(AgentDoc, child.id)).modelTools = { remove: [ASK_OWNER_TOOL_NAME] };

        await tx.createTask(
          this.delivery,
          {
            childId: child.id,
            ...(Object.keys(localStart).length > 0 && { start: localStart }),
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
          task: await taskAssignment(tx, parent, "child", String(child.id), now),
          model,
          title: childTitle,
          digest,
          mode,
          createdAt: now,
        };

        const remotes = crowded ? oldestRemote(state.children) : [];

        if (remotes.length > 0) deferred = { key, oldest: remotes };
        else if (working) pruneChildren(state, working, key);

        spawned = child.id;

        return { ok: true, taskId: String(child.id), model, url: "", createdAt: now };
      }, context),
    );

    if (!created.ok) return created;

    const overdue = deferred;

    if (overdue !== undefined)
      yield* attempt("children.prune", () =>
        this.pruneSettledRemote(parent, overdue.key, overdue.oldest, context),
      );

    const child = spawned;

    if (child !== undefined && this.deps.spawned) {
      const record = this.deps.spawned;

      yield* Effect.promise(() =>
        record(child, created.createdAt, localStart).catch(() => undefined),
      );
    }

    if (child !== undefined) this.deps.titled?.(child, input.prompt);

    const url = yield* Effect.promise(() => this.link(created.taskId));

    return { ...created, url } satisfies SpawnResult;
  });

  private spawnRemotely = Effect.fn("Coordination.spawnRemotely")(function* (
    this: Coordination,
    params: RemoteSpawn,
  ) {
    const {
      diagnostic,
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
      requestedModel,
      toolRefusal,
      ownerSpawn,
      parentWorkspace,
      childTitle,
    } = params;

    const parentAddress = yield* attempt("parent.address", () =>
      this.deps.address ? this.deps.address(parent) : Promise.resolve(String(parent)),
    );

    const parentWorkspaceName = yield* attempt("parent.workspace_name", () =>
      this.deps.workspaceName ? this.deps.workspaceName(parent) : Promise.resolve(String(parent)),
    );

    const recordedDepth = yield* attempt("parent.depth", async () =>
      this.deps.depth ? await this.deps.depth(parent) : undefined,
    );

    if (diagnostic !== undefined && recordedDepth !== undefined) diagnostic.depth = recordedDepth;

    const planned = yield* attempt("child.plan", () =>
      conversation.commit(async (tx): Promise<RemotePlan> => {
        const state = await tx.doc(Children, parent);
        const existing = state.children[input.requestId];

        if (existing !== undefined)
          return samePrompt(existing, input.prompt, digest) &&
            (requestedModel === undefined || canonicalModel(existing.model) === model)
            ? { state: "recorded", existing: { ...existing } }
            : { state: "refused", error: "requestId already used with different content or model" };

        if (toolRefusal !== undefined) return { state: "refused", error: toolRefusal };

        const depth = recordedDepth ?? (await depthOf(tx, parent));

        if (diagnostic !== undefined) diagnostic.depth = depth;

        return depth >= MAX_SPAWN_DEPTH
          ? { state: "refused", error: depthRefusal(depth) }
          : { state: "fresh", depth, task: await activeTask(tx, parent) };
      }, context),
    );

    if (planned.state === "refused")
      return { ok: false, error: planned.error } satisfies SpawnResult;

    if (planned.state === "recorded") {
      const existing = planned.existing;

      if (isRemote(existing))
        yield* attempt("child.remote_publish", () => remote.publish(refOf(existing)));

      return {
        ok: true,
        taskId: refOf(existing),
        model: canonicalModel(existing.model),
        url: yield* Effect.promise(() => this.link(refOf(existing))),
        createdAt: existing.createdAt ?? now,
        ...(isRemote(existing) && { remote: true as const }),
      } satisfies SpawnResult;
    }

    const { workspace, checkout } = childWorkspace({
      parent: parentWorkspace,

      parentId: parentWorkspaceName,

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
      ...(isReadOnly(parentWorkspace) && {
        tools: [...READ_ONLY_TOOLS, "send_to_session"],
      }),
      keepsAskOwner,
      start,
      title: childTitle,
    };

    const created = yield* attempt("child.remote_create", () =>
      remote.create(
        {
          spawnKey: input.requestId,
          parentPublicId: parentAddress,
          model,
          ...(thinkingLevel !== undefined && { thinkingLevel }),
          prompt: buildChildSessionPrompt({
            prompt: input.prompt,

            parentSessionId: parentAddress,
            checkout,
          }),

          contentDigest: digest,
          requestId: input.requestId,
          workspace: config,
          mode,
          depth: planned.depth,
        },
        ownerSpawn,
      ),
    );

    if ("error" in created) return { ok: false, error: created.error } satisfies SpawnResult;

    let deferred: { key: string; oldest: string[] } | undefined;

    const recorded = yield* attempt("child.record", () =>
      conversation.commit(async (tx): Promise<SpawnResult> => {
        deferred = undefined;
        const state = await tx.doc(Children, parent);
        const key = input.requestId;
        const concurrent = state.children[key];

        if (concurrent !== undefined)
          return samePrompt(concurrent, input.prompt, digest) &&
            (requestedModel === undefined || canonicalModel(concurrent.model) === model)
            ? {
                ok: true,
                taskId: refOf(concurrent),
                model: canonicalModel(concurrent.model),
                url: "",
                createdAt: concurrent.createdAt ?? now,
                ...(isRemote(concurrent) && { remote: true as const }),
              }
            : { ok: false, error: "requestId already used with different content or model" };

        const crowded = crowdedChildren(state.children);

        const working = crowded ? await workingChildren(tx, parent) : undefined;

        state.children[key] = {
          id: created.publicId,
          task: await taskAssignment(tx, parent, "child", created.publicId, now, planned.task),
          remote: true,
          model,
          title: childTitle,
          digest,
          mode,
          createdAt: now,
        };

        const remotes = crowded ? oldestRemote(state.children) : [];

        if (remotes.length > 0) deferred = { key, oldest: remotes };
        else if (working) pruneChildren(state, working, key);

        return { ok: true, taskId: created.publicId, model, url: "", createdAt: now, remote: true };
      }, context),
    );

    if (!recorded.ok) return recorded;

    if (recorded.remote === true)
      yield* attempt("child.remote_publish", () => remote.publish(recorded.taskId));

    const overdue = deferred;

    if (overdue !== undefined)
      yield* attempt("children.prune", () =>
        this.pruneSettledRemote(parent, overdue.key, overdue.oldest, context),
      );

    const url = yield* Effect.promise(() => this.link(recorded.taskId));

    return { ...recorded, url } satisfies SpawnResult;
  });

  send = Effect.fn("Coordination.send")(function* (
    this: Coordination,
    caller: ConversationId,
    input: { id: string; message: string; deliveryId: string },
    context = BACKGROUND_CONTEXT,
  ) {
    if (!input.message.trim())
      return { ok: false as const, error: "Nothing to send (empty message)." };

    const report = this.deps.report?.();

    if (report !== undefined && input.id.trim() === report.to) {
      const sent = yield* attempt("parent.report", (signal) =>
        retryDeliveryRpc(
          () => report.send({ message: input.message, deliveryId: input.deliveryId }),
          signal,
        ),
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

    const knownParent: ParentLookup = { checked: false };

    const reached = yield* attempt("session.reach", () =>
      this.reach(caller, input.id, context, knownParent),
    );

    if (!reached.ok) {
      const homed = yield* attempt("session.homed", () => this.homed(caller, input.id, context));

      if (homed !== undefined) {
        const callerName = this.deps.address
          ? yield* Effect.promise(() => Promise.resolve(this.deps.address!(caller)))
          : String(caller);

        const parent =
          knownParent.checked && homed === input.id
            ? knownParent.value
            : yield* Effect.promise(
                () => this.deps.remoteParentOf?.(homed) ?? Promise.resolve(undefined),
              );

        const task =
          parent === callerName
            ? yield* attempt("sender.task", () =>
                this.harness.commit((tx) => activeTask(tx, caller), context),
              ).pipe(Effect.catch(() => Effect.succeed(undefined)))
            : undefined;

        return yield* attempt("session.homed_deliver", (signal) =>
          this.deliverToObject(caller, input, homed, "Session", task, signal),
        ).pipe(
          Effect.catch((error) => Effect.succeed({ ok: false as const, error: error.message })),
        );
      }

      const deliverFrom = this.deps.deliverFrom;

      if (deliverFrom === undefined) return { ok: false as const, error: reached.error };

      const readOnly = yield* attempt("session.read_only", () =>
        this.harness.snapshot(ConversationWorkspace, caller, context),
      );

      if (isReadOnly(readOnly)) return { ok: false as const, error: reached.error };

      const from = yield* attempt("session.address", () =>
        Promise.resolve(this.deps.address ? this.deps.address(caller) : String(caller)),
      );

      const resumeTask = yield* attempt("sender.task", () =>
        this.harness.commit((tx) => activeTask(tx, caller), context),
      ).pipe(Effect.catch(() => Effect.succeed(undefined)));

      const delivered = yield* attempt("session.deliver_from", (signal) =>
        retryDeliveryRpc(
          () =>
            deliverFrom({
              to: input.id,
              resumeTask,

              requestId: `session-message:from:${from}:${input.deliveryId}`,
              content: sessionNoticeMessage({ from, relation: "Session", message: input.message }),
              whenBusy: "steer",
            }),
          signal,
        ),
      ).pipe(
        Effect.catch(({ message }) =>
          Effect.succeed({
            ok: false as const,
            error: isMissingRpcMessage(message, "deliverFrom")
              ? reached.error
              : DELIVERY_UNCONFIRMED,
          }),
        ),
      );

      if (!delivered.ok) return delivered;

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

    if (reached.remote !== undefined) {
      const task = reached.child
        ? yield* attempt("sender.task", () =>
            this.harness.commit((tx) => activeTask(tx, caller), context),
          ).pipe(Effect.catch(() => Effect.succeed(undefined)))
        : undefined;

      return yield* attempt("target.remote_deliver", (signal) =>
        this.deliverToObject(caller, input, reached.remote, "Your parent session", task, signal),
      );
    }

    const target = reached.target;

    const conversation = yield* attempt("target.open", () =>
      this.harness.conversation(target, context),
    );

    if (!conversation) return { ok: false as const, error: `No session with id \`${input.id}\`.` };

    if (this.deps.prepareResume)
      yield* attempt("target.prepare", () => this.deps.prepareResume!(target));

    const unavailable = this.deps.modelUnavailable;

    if (unavailable && !reached.parent) {
      const agent = yield* attempt("target.model", () => conversation.agent(context));
      const model = agent.model?.modelId;

      const refused = model
        ? yield* attempt("target.model.check", () => unavailable(model))
        : undefined;

      if (refused) return { ok: false as const, error: refused };
    }

    const content = reached.parent
      ? workerReportMessage({
          child: String(caller),
          message: input.message,
          evidence: yield* this.reportEvidence(caller, context),
        })
      : sessionNoticeMessage({
          from: String(caller),
          relation: reached.child ? "Your parent session" : "Session",
          message: input.message,
        });

    const now = this.now();

    const subtree = reached.child
      ? yield* attempt("target.subtree", () => subtreeOf(this.harness, target, context))
      : [target];

    const resumeTask = reached.child
      ? yield* attempt("sender.task", () =>
          this.harness.commit((tx) => activeTask(tx, caller), context),
        ).pipe(Effect.catch(() => Effect.succeed(undefined)))
      : undefined;

    const status = yield* deliveryAttempt("target.deliver", () =>
      conversation.commit(async (tx) => {
        const busy = await workingIn(tx, subtree);

        const record = reached.parent
          ? findChild(await tx.doc(Children, target), caller)
          : undefined;

        const task = reached.parent
          ? (record?.task ??
            (await assignedTask(tx, target, "child", String(caller))) ??
            INITIAL_TASK)
          : undefined;

        const delivery = await deliverTaskInput(tx, conversation, {
          resumeTask,
          kind: reached.parent ? "child" : "message",
          sourceId: reached.parent ? String(caller) : undefined,
          outcome: "reported",
          task,
          content,
          receipt: busy ? "steered" : "started",
          requestId: `session-message:${input.deliveryId}`,
          whenBusy: "steer",
          at: now,
        });

        if (record && !delivery.duplicate) record.lastReportAt = now;

        return delivery.receipt ?? (busy ? "steered" : "started");
      }, context),
    ).pipe(
      Effect.catch((error) =>
        durableObjectStorageReset(error) ? Effect.succeed(undefined) : Effect.fail(error),
      ),
    );

    if (status === undefined) return { ok: false as const, error: DELIVERY_UNCONFIRMED };

    return {
      ok: true as const,
      deliveryId: input.deliveryId,
      status,
      message: deliveryReceipt(status),
    };
  });

  private reportEvidence(id: ConversationId, context: Context) {
    return this.evidence(id, "running", context, REPORT_EVIDENCE_ENTRIES).pipe(
      Effect.map(formatHandoffEvidence),
      Effect.timeoutOption(REPORT_EVIDENCE_MS),
      Effect.map(Option.getOrElse(() => "")),
      Effect.catch(() => Effect.succeed("")),
    );
  }

  evidence = Effect.fn("Coordination.evidence")(function* (
    this: Coordination,
    id: ConversationId,
    state: EvidenceState | undefined,
    context = BACKGROUND_CONTEXT,
    limit = EVIDENCE_SCAN_ENTRIES,
  ) {
    const [entries, workspace] = yield* attempt("session.evidence", (signal) => {
      const readContext = withAbortSignal(signal, context);

      return Promise.all([
        readTranscript(this.harness, id, limit, readContext),
        this.harness.snapshot(ConversationWorkspace, id, readContext),
      ]);
    });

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

    const all = Object.values(state?.children ?? {}).sort(
      (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0),
    );

    const shown = all.slice(0, CHILDREN_LISTED);

    const working = yield* attempt("children.working", () =>
      this.harness.commit((tx) => workingChildren(tx, parent), BACKGROUND_CONTEXT),
    );

    const remote = this.deps.remote;

    const remoteStates = yield* Effect.promise(async () => {
      const found = new Map<string, RemoteStatus>();
      const asked = shown.filter(isRemote).slice(0, REMOTE_STATUS_LOOKUPS);

      await Promise.all(
        asked.map(async (child) => {
          if (!remote) return;

          try {
            const status = await remote.status(refOf(child), 1, {
              stateOnly: true,
              includeModel: true,
            });

            found.set(refOf(child), status);
          } catch {}
        }),
      );

      return found;
    });

    const stateOf = (child: Child): "running" | "idle" | "unknown" => {
      if (isRemote(child)) {
        const status = remoteStates.get(refOf(child));

        return status === undefined ? "unknown" : status.state === "running" ? "running" : "idle";
      }

      return working.has(refOf(child)) ? "running" : "idle";
    };

    const current = yield* attempt("children.models", () =>
      Promise.all(
        shown.map(async (child) => {
          if (!isLocal(child)) {
            const model = remoteStates.get(refOf(child))?.model;

            return model ? canonicalModel(model) : `${child.model} (spawn model; current unknown)`;
          }

          const conversation = await this.harness.conversation(child.id, BACKGROUND_CONTEXT);
          const agent = conversation && (await conversation.agent(BACKGROUND_CONTEXT));

          return canonicalModel(agent?.model?.modelId ?? child.model);
        }),
      ),
    );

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
        model: current[index] ?? canonicalModel(child.model),
        title: titles[index] ?? UNTITLED_TASK,
        mode: child.mode ?? "code",
        state: stateOf(child),
      })),
      total: all.length,
      running: all.filter((child) => stateOf(child) === "running").length,
      ...(all.length > shown.length && { notShown: all.length - shown.length }),
    };
  });

  status = Effect.fn("Coordination.status")(function* (
    this: Coordination,
    caller: ConversationId,
    id: string,
    lines = 12,
    context = BACKGROUND_CONTEXT,
  ) {
    const reached = yield* attempt("session.reach", () => this.reach(caller, id, context));

    if (!reached.ok) {
      const elsewhere = yield* attempt("session.status_elsewhere", () =>
        this.statusElsewhere(caller, id, lines, context),
      );

      if (elsewhere === undefined) return { ok: false as const, error: reached.error };

      if ("error" in elsewhere) return { ok: false as const, error: elsewhere.error };

      return yield* attempt("session.status_text", () => this.remoteStatusText(id, elsewhere));
    }

    if (reached.remote !== undefined) {
      const remote = this.deps.remote;
      const target = reached.remote;

      if (!remote)
        return {
          ok: false as const,
          error: `\`${id}\` runs in its own session object, which this object cannot read.`,
        };

      const status = yield* attempt("session.remote_status", () =>
        remote.status(target, lines, { includeModel: reached.child !== undefined }),
      );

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
      ...(model ? [canonicalModel(model)] : []),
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

    parts.push(formatHandoffEvidence(evidence, { title: "*Evidence* (server-computed):" }));
    parts.push(`*Recent transcript:*\n${transcriptTail(entries, lines)}`);

    return { ok: true as const, text: parts.join("\n"), state, title: named ?? "" };
  });

  private async remoteStatusText(id: string, status: RemoteStatus, child?: Child) {
    const state = REMOTE_STATES[status.state];

    const named = child === undefined ? (status.title ?? "") : await this.titleOfRecord(child);

    const model = status.model;

    const meta = [
      status.state,
      ...(child?.mode ? [child.mode] : []),
      ...(child
        ? [
            model === undefined
              ? `${child.model} (spawn model; current unknown)`
              : canonicalModel(model),
          ]
        : []),
      ...(child?.createdAt ? [`createdAt=${iso(child.createdAt)}`] : []),
    ];

    const parts = [
      `Task \`${id}\` — *${state}* (${status.state})`,
      `${status.state === "running" ? "🟢" : "⚪"} *${named || "(untitled)"}*  \`${id}\`\n   ${meta.join(" · ")}`,
    ];

    if (state === "error" && status.lastAssistant) parts.push(`*Error:* ${status.lastAssistant}`);

    if (status.evidence) parts.push(status.evidence);

    parts.push(
      `*Recent transcript:*\n${status.tail.length ? status.tail.join("\n") : "_(no transcript yet)_"}`,
    );

    return { ok: true as const, text: parts.join("\n"), state, title: named };
  }

  hostedStatus = Effect.fn("Coordination.hosted_status")(function* (
    this: Coordination,
    id: ConversationId,
    publicId: string,
    lines: number,
    options: { stateOnly?: boolean; includeModel?: boolean } = {},
  ) {
    const working = yield* attempt("session.hosted_working", () =>
      this.subtreeWorking(id, BACKGROUND_CONTEXT),
    );

    const model = options.includeModel
      ? yield* Effect.promise(() => currentModel(this.harness, id))
      : undefined;

    if (options.stateOnly === true)
      return {
        ...(model && { model }),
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

    const facts = evidenceFromTranscript(entries, masked);

    const failed = !working && facts.lastRunError !== undefined;
    const state = working ? ("running" as const) : failed ? ("error" as const) : ("idle" as const);
    const evidenceState: EvidenceState = working ? "running" : failed ? "error" : "done";
    const config = workspace?.config;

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
      ...(model && { model }),
      ...(stopped !== undefined && { stopped }),
      ...(errorMessage !== undefined && { errorMessage: redact(errorMessage, secrets) }),

      ...(reply.trim() && { lastAssistant: lastReplyTail(redact(reply, secrets)) }),

      tail: transcriptTail(entries, lines, (text) => redact(text, secrets)).split("\n"),
      evidence,
    } satisfies RemoteStatus;
  });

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

      if (elsewhere !== undefined && this.deps.elsewhereId?.(id) === true) {
        const answered = yield* Effect.orElseSucceed(
          attempt("session.cancel_elsewhere", () => elsewhere(id)),
          () => undefined,
        );

        if (answered !== undefined) return answered;
      }

      return `\`${id}\` was not spawned by this session; cancel_task only cancels tasks this session started with spawn_task.`;
    }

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

  stopTask(target: ConversationId, id: string, context: Context = BACKGROUND_CONTEXT) {
    return Effect.gen({ self: this }, function* (this: Coordination) {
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

      const remote = this.deps.remote;
      let stopped = 0;
      let failed = 0;

      for (let index = 0; remote && index < hosted.length; index += REMOTE_STOP_LOOKUPS) {
        const batch = hosted.slice(index, index + REMOTE_STOP_LOOKUPS);

        const results = yield* attempt("target.remote_stops", () =>
          Promise.all(
            batch.map(async (publicId) => {
              if (!remote) return 0;

              let state: RemoteStatus["state"];

              try {
                state = (await remote.status(publicId, 1, { stateOnly: true })).state;
              } catch {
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

  notifyParentOfFailedRun = async (child: ConversationId, error: string, resumeTask?: string) => {
    try {
      const parent = await this.harness.commit((tx) => parentOf(tx, child), BACKGROUND_CONTEXT);

      if (parent === undefined) return "no-parent";
      const now = this.now();

      const record = findChild(
        await this.harness.snapshot(Children, parent, BACKGROUND_CONTEXT),
        child,
      );

      if (!record || isRemote(record)) return "no-parent";

      if (record.lastReportAt !== undefined && now - record.lastReportAt < REPORT_GRACE_MS)
        return "already-reported";

      if (record.notifiedAt !== undefined && now - record.notifiedAt < BEACON_THROTTLE_MS)
        return "throttled";

      const evidence = await Effect.runPromise(this.evidence(child, "error"));
      const conversation = await this.harness.conversation(parent, BACKGROUND_CONTEXT);

      if (!conversation) return "no-parent";

      await this.deps.prepareResume?.(parent);

      await conversation.commit(async (tx) => {
        const current = findChild(await tx.doc(Children, parent), child);

        const delivery = await deliverTaskInput(tx, conversation, {
          kind: "child",
          sourceId: String(child),
          outcome: "failed",
          task:
            resumeTask ??
            current?.task ??
            (await assignedTask(tx, parent, "child", String(child))) ??
            INITIAL_TASK,
          at: now,
          content: workerFailureMessage({
            child: String(child),
            error,
            evidence: formatHandoffEvidence(evidence),
          }),
          requestId: `worker-failure:${child}:${Math.floor(now / BEACON_THROTTLE_MS)}`,
          whenBusy: "steer",
        });

        if (current && !delivery.duplicate) current.notifiedAt = now;
      }, BACKGROUND_CONTEXT);

      return "sent";
    } catch {
      return "failed";
    }
  };

  notifyRemoteParentOfFailedRun = async (input: {
    parent: ConversationId;
    child: string;

    runKey: string;
    error: string;
    resumeTask?: string;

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

      if (record !== undefined && !isRemote(record)) return "no-parent";

      if (record?.notifiedRun === input.runKey) return "already-notified";

      if (record?.lastReportAt !== undefined && now - record.lastReportAt < REPORT_GRACE_MS)
        return "already-reported";

      if (record?.notifiedAt !== undefined && now - record.notifiedAt < BEACON_THROTTLE_MS)
        return "throttled";

      const conversation = await this.harness.conversation(input.parent, BACKGROUND_CONTEXT);

      if (!conversation) return "no-parent";

      await this.deps.prepareResume?.(input.parent);

      await conversation.commit(async (tx) => {
        const current = findChild(await tx.doc(Children, input.parent), input.child);

        const delivery = await deliverTaskInput(tx, conversation, {
          kind: "child",
          sourceId: input.child,
          outcome: "failed",
          task:
            input.resumeTask ??
            current?.task ??
            (await assignedTask(tx, input.parent, "child", input.child)) ??
            INITIAL_TASK,
          at: now,
          content: workerFailureMessage({
            child: input.child,
            error: input.error,
            evidence: input.evidence ?? "",
          }),
          requestId: `worker-failure:${input.child}:${input.runKey}`,
          whenBusy: "steer",
        });

        if (current && !delivery.duplicate) {
          current.notifiedAt = now;
          current.notifiedRun = input.runKey;
        }
      }, BACKGROUND_CONTEXT);

      return "sent";
    } catch {
      return "failed";
    }
  };

  private diagnosticSpawnDepth(caller: ConversationId, context: Context) {
    return attempt(
      "parent.diagnostic_depth",
      async () =>
        (await this.deps.depth?.(caller)) ??
        (await this.harness.commit((tx) => depthOf(tx, caller), context)),
    ).pipe(
      Effect.timeout("250 millis"),
      Effect.orElseSucceed(() => undefined),
    );
  }

  private spawnToolError(error: OperationError, depth: number | "unknown") {
    const { operation } = error;
    const stage = spawnStage(operation);
    const hosting = this.deps.hosting ?? "owner-hosted";
    const invocation = this.deps.spawnInvocation?.();

    const event = "spawn_task_subrequest_depth";
    console.warn(event, { event, stage, operation, depth, hosting, invocation });

    const guidance =
      stage === "preflight"
        ? "If the child is absent, re-issue that one spawn alone in a later step."
        : "A missing entry does not prove the child did not start. Do not re-issue the spawn based only on its absence.";

    return new OperationError({
      operation,
      details: error.details,
      message: `${SUBREQUEST_DEPTH_LIMIT} during spawn_task ${stage} (${operation}; logical depth ${depth}; ${hosting}). Call list_children first to check for the child. ${guidance}`,
    });
  }

  tools(): ToolRegistration[] {
    const text = (value: string): ToolExecutionResult => ({
      output: [{ type: "text", text: value }],
    });

    const run = <A>(effect: Effect.Effect<A, unknown>, context: Context) =>
      Effect.runPromise(effect, { signal: context.abortSignal });

    return [
      defineTool({
        name: "spawn_task",
        description: `Delegate a self-contained task to a child session and return IMMEDIATELY with {taskId, url}. The child is linked as a child of this session and is told to report back here with send_to_session. Inspect it with task_status and stop it with cancel_task. Mode defaults to 'code': the child shares this session's checkout (same sandbox and branch, so it sees your uncommitted work) unless you pass isolatedWorktree true or a branch, which give it its own checkout, or a repo other than yours. An isolated code checkout starts from the pushed branch if it exists on origin, otherwise from your base ref (or the other repo's default ref). Use 'ask' for read-only investigation and 'scratch' for no repository. Loop guard: spawned children may delegate one further level, then spawn_task refuses (depth ≥ ${MAX_SPAWN_DEPTH}). ${SPAWN_MODEL_GUIDANCE} Calls naming thinkingLevel, effort, speed or autoFallback are refused without creating a task. Effort and speed come from the owner’s Workers settings; unset values come from this session’s own settings if it is a worker, or the owner’s default effort and standard speed otherwise. Naming model pins the child’s model and opts it out of all later changes to this session’s Workers settings. A spawned worker’s own children use its Workers model or its current model if unset. A spawn can fail with the platform subrequest depth limit; check list_children first, then re-issue the spawn alone in a later step only if it failed in preflight and the child is absent.`,
        parameters: SPAWN_TASK_PARAMETERS,
        prepareArguments: refuseWorkerChoices(SPAWN_TASK_PARAMETERS),
        replay: "safe",
        executionMode: "sequential",
        execute: async (input, api, context) => {
          const diagnostic: SpawnDiagnostic = {};

          const result = await run(
            this.spawn(
              api.conversationId,
              {
                prompt: input.prompt,
                ...(input.model !== undefined && { model: input.model }),
                ...(input.repo !== undefined && { repo: input.repo }),
                ...(input.branch !== undefined && { branch: input.branch }),
                ...(input.isolatedWorktree !== undefined && {
                  isolatedWorktree: input.isolatedWorktree,
                }),
                ...(input.mode !== undefined && { mode: input.mode }),
                requestId: `tool:${api.taskId}`,
              },
              context,
              {},
              diagnostic,
            ).pipe(
              Effect.catchTag("OperationError", (error) => {
                if (!isSubrequestDepthLimit(error.message)) return Effect.fail(error);

                if (diagnostic.depth !== undefined)
                  return Effect.fail(this.spawnToolError(error, diagnostic.depth));

                return this.diagnosticSpawnDepth(api.conversationId, context).pipe(
                  Effect.flatMap((depth) =>
                    Effect.fail(this.spawnToolError(error, depth ?? "unknown")),
                  ),
                );
              }),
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
            `Spawned task \`${result.taskId}\` — ${result.url}\nMetadata: model=${result.model} · createdAt=${iso(result.createdAt)}. It runs in the background. You can register wait_for kind=session_turn with session_id=${result.taskId}. task_status(taskId) returns its state; cancel_task stops it.${issueNote}`,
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
      defineTool<object>({
        name: "send_to_session",
        description:
          "Send a message to another session: a task you spawned, your parent (a worker reporting back), or, in sessions started from the web app, any other session. If it's mid-run it's folded into the current turn (picked up at the next stopping point); if it's idle it starts a new turn. A wait_for kind=session_turn observes a turn ending, which may be an interim status rather than a callback or a completed task. A report to your own parent gets a server-computed evidence block appended.",
        parameters: SESSION_SEND_PARAMETERS,
        prepareArguments: (args) => {
          if (
            Predicate.hasProperty(args, "message") &&
            Schema.is(Schema.String)(args.message) &&
            !sessionMessageFits(args.message)
          )
            throw new Error(`Message exceeds 32,768 characters. ${sessionMessageHint}`);

          return args;
        },
        replay: "safe",
        executionMode: "sequential",
        execute: async (
          { id, message, delivery_id }: Static<typeof SESSION_SEND_PARAMETERS>,
          api,
          context,
        ) => {
          const deliveryId = delivery_id?.trim() || `tool:${api.taskId}`;

          const result = await run(
            this.send(api.conversationId, { id, message, deliveryId }, context),
            context,
          );

          if (!result.ok && result.error === DELIVERY_UNCONFIRMED)
            return {
              ...text(
                `Delivery is UNKNOWN for \`${deliveryId}\`: it may or may not have been recorded. Resending with the same delivery_id is safe and will not duplicate the delivery.`,
              ),
              isError: true,
            };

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

type ChildPlacement = { workspace?: WorkspaceState; checkout: ChildCheckout };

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

  const inherited = isReadOnly(input.parent);
  const readOnly = input.mode === "ask" || inherited;
  const repository = input.repository ?? (inherited ? parentConfig?.repository : undefined);

  if ((input.mode === "scratch" && !inherited) || !repository)
    return {
      checkout: { kind: "none" },
      ...(readOnly && { workspace: { config: null, readOnly: true } }),
    };

  const ref = input.sameRepository && parentConfig ? parentConfig.ref : "HEAD";

  if (readOnly) {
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
