import type { CiWaitOutcome } from "./ci-wait-message";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  defineDoc,
  defineDocFamily,
  LiveDoc,
  type ConversationHandle,
  type ConversationId,
  type Harness,
  type Tx,
} from "@earendil-works/pi-durable";
import { InstructionContext } from "./instruction-context";

export const INITIAL_TASK = "initial";
const RECENT_DELIVERIES = 12;
const MAX_TASK_STATE_BYTES = 4096;
const utf8 = new TextEncoder();

type DeliveryKind = "child" | "message" | "ci" | "session" | "shell" | "schedule";

type DeliveryOutcome = CiWaitOutcome | "reported";

type DeliveryReceipt = "sent" | "started" | "steered";

type LedgerRecord = {
  receipt?: DeliveryReceipt;
  sourceId: string;
  outcome?: DeliveryOutcome;
  task: string;
  kind: DeliveryKind;
  at: number;
  status: "assigned" | "delivered" | "late";
};

type DeliveryPointer = LedgerRecord & { id: string };

export const TaskLedger = defineDocFamily<{ record?: LedgerRecord }, null>({
  kind: "app.task-ledger",
  version: 1,
  scope: "conversation",
  family: true,
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: () => true,
});

export const RecentTaskDeliveries = defineDoc<{ late: DeliveryPointer[] }>({
  kind: "app.task-deliveries",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ late: [] }),
  checkpointWhen: () => true,
});

export const ResumedTask = defineDoc<{ submission?: string; task?: string }>({
  kind: "app.resumed-task",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: () => true,
});

export async function resumedTaskForRun(harness: Harness, id: ConversationId, runKey: string) {
  const run = (await harness.snapshot(LiveDoc, id, BACKGROUND_CONTEXT))?.run;
  const first = run?.inputs[0];

  if (run === undefined || String(run.taskId) !== runKey || first === undefined) return undefined;

  const resumed = await harness.snapshot(ResumedTask, id, BACKGROUND_CONTEXT);

  return resumed?.submission === String(first) ? resumed.task : undefined;
}

export async function activeTask(tx: Tx, id: ConversationId) {
  return (await tx.doc(InstructionContext, id)).taskId ?? INITIAL_TASK;
}

async function ledgerKey(type: "assignment" | "delivery", requestId: string) {
  const digest = await crypto.subtle.digest("SHA-256", utf8.encode(`${type}:${requestId}`));

  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function taskAssignment(
  tx: Tx,
  id: ConversationId,
  kind: DeliveryKind,
  subject: string,
  at: number,
  task?: string,
) {
  const key = await ledgerKey("assignment", `${kind}:${subject}`);
  const registration = await tx.doc(TaskLedger, id, key, null);
  registration.record ??= {
    kind,
    sourceId: subject,
    task: task ?? (await activeTask(tx, id)),
    status: "assigned",
    at,
  };

  return registration.record.task;
}

export async function assignedTask(
  tx: Tx,
  id: ConversationId,
  kind: DeliveryKind,
  subject: string,
) {
  const key = await ledgerKey("assignment", `${kind}:${subject}`);

  return (await tx.doc(TaskLedger, id, key, null)).record?.task;
}

export async function deliverTaskInput(
  tx: Tx,
  conversation: ConversationHandle,
  event: {
    kind: DeliveryKind;
    sourceId?: string;
    outcome?: DeliveryOutcome;
    task?: string;
    requestId: string;
    content: string;
    whenBusy: "steer" | "followUp";
    receipt?: Exclude<DeliveryReceipt, "sent">;
    resumeTask?: string;
    at: number;
  },
) {
  const id = await ledgerKey("delivery", event.requestId);
  const delivery = await tx.doc(TaskLedger, conversation.id, id, null);

  if (delivery.record !== undefined)
    return {
      duplicate: true,
      status: delivery.record.status,
      receipt: delivery.record.receipt ?? (delivery.record.status === "late" ? "sent" : undefined),
    } as const;

  const current = await activeTask(tx, conversation.id);
  const task = event.task ?? current;
  const status = current === task ? "delivered" : "late";

  const record = {
    kind: event.kind,
    sourceId: event.sourceId ?? id,
    outcome: event.outcome ?? "reported",
    task,
    status,
    at: event.at,
    ...(status === "delivered" && event.receipt !== undefined && { receipt: event.receipt }),
  } as const;

  if (status === "delivered") {
    const live =
      event.resumeTask === undefined ? undefined : await tx.doc(LiveDoc, conversation.id);

    const wasIdle = live !== undefined && live.run === undefined;

    const submission = await conversation.submit(tx, {
      type: "input",
      requestId: event.requestId,
      content: event.content,
      whenBusy: event.whenBusy,
    });

    if (wasIdle && live?.run?.inputs[0] === submission) {
      const resumed = await tx.doc(ResumedTask, conversation.id);
      resumed.submission = String(submission);
      resumed.task = event.resumeTask;
    }
  } else {
    const recent = await tx.doc(RecentTaskDeliveries, conversation.id);
    recent.late.push({ id, ...record });
    recent.late.splice(0, Math.max(0, recent.late.length - RECENT_DELIVERIES));
  }

  delivery.record = record;

  return { duplicate: false, status, receipt: status === "late" ? "sent" : event.receipt } as const;
}

export type TaskState = {
  task: string;
  children: { id: string; task: string; at?: number; reportedAt?: number }[];
  waits: { id: string; task: string; kind: string; deadline: number }[];
  schedules: { id: string; task: string; at: number }[];
  pulls: { repository: string; number: number }[];
  issues: { key: string; status: string }[] | undefined;
  late: readonly DeliveryPointer[];
  unavailable: string[];
};

export function taskStateJson(state: TaskState) {
  const output: TaskState = {
    task: state.task,
    children: [],
    waits: [],
    schedules: [],
    pulls: [],
    issues: state.issues === undefined ? undefined : [],
    late: [],
    unavailable: state.unavailable,
  };

  const encode = (value: TaskState) =>
    JSON.stringify(
      Object.fromEntries(Object.entries(value).filter(([key]) => !state.unavailable.includes(key))),
    ).replaceAll("<", "\\u003c");

  let json = encode(output);

  const add = <K extends Exclude<keyof TaskState, "task" | "unavailable">>(key: K) => {
    for (const row of state[key] ?? []) {
      const next = { ...output, [key]: [...(output[key] ?? []), row] };
      const encoded = encode(next);

      if (utf8.encode(encoded).byteLength > MAX_TASK_STATE_BYTES) break;
      Object.assign(output, next);
      json = encoded;
    }
  };

  add("waits");
  add("pulls");
  add("issues");
  add("late");
  add("schedules");
  add("children");

  return json;
}
