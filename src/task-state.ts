import * as Predicate from "effect/Predicate";
import type { Message } from "@earendil-works/pi-ai";
import {
  defineDoc,
  defineDocFamily,
  type ContextView,
  type ConversationHandle,
  type ConversationId,
  type Tx,
} from "@earendil-works/pi-durable";
import { InstructionContext } from "./instruction-context";

export const INITIAL_TASK = "initial";
export const DELIVERY_ENTRY = "app.task-delivery";

const DELIVERY_LABELS: Record<DeliveryKind, string> = {
  child: "Worker report",
  message: "Message from session",
  ci: "CI wait",
  session: "Session wait",
  shell: "Shell job",
  schedule: "Scheduled prompt",
};

const RECENT_DELIVERIES = 12;
const MAX_TASK_STATE_BYTES = 4096;
const utf8 = new TextEncoder();

type DeliveryKind = "child" | "message" | "ci" | "session" | "shell" | "schedule";

type LedgerRecord = {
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
    task?: string;
    requestId: string;
    content: string;
    whenBusy: "steer" | "followUp";
    at: number;
  },
) {
  const id = await ledgerKey("delivery", event.requestId);
  const delivery = await tx.doc(TaskLedger, conversation.id, id, null);

  if (delivery.record !== undefined) return delivery.record.status;

  const current = await activeTask(tx, conversation.id);
  const task = event.task ?? current;
  const status = current === task ? "delivered" : "late";
  const record = { kind: event.kind, task, status, at: event.at } as const;

  if (status === "delivered") {
    await conversation.submit(tx, {
      type: "input",
      requestId: event.requestId,
      content: event.content,
      whenBusy: event.whenBusy,
      ...(event.kind !== "message" && {
        entry: {
          kind: DELIVERY_ENTRY,
          data: { id, label: DELIVERY_LABELS[event.kind], ...record },
        },
      }),
    });
  } else {
    const recent = await tx.doc(RecentTaskDeliveries, conversation.id);
    recent.late.push({ id, ...record });
    recent.late.splice(0, Math.max(0, recent.late.length - RECENT_DELIVERIES));
  }

  delivery.record = record;

  return status;
}

export function mayContainDelivery(messages: readonly Message[]) {
  return messages.some((message) => message.role === "user" && isDeliveryLabel(message.content));
}

export function mayContainSummaryDelivery(messages: readonly Message[]) {
  const hasLabel = (text: string) =>
    /\[User\]: \[(?:CI wait|Session wait|Shell job|Scheduled prompt|Worker report) /.test(text);

  return messages.some(
    (message) =>
      message.role === "user" &&
      (Array.isArray(message.content)
        ? message.content.some((block) => block.type === "text" && hasLabel(block.text))
        : hasLabel(message.content)),
  );
}

function isDeliveryLabel(content: Extract<Message, { role: "user" }>["content"]) {
  return (
    !Array.isArray(content) &&
    /^\[(?:CI wait|Session wait|Shell job|Scheduled prompt|Worker report) /.test(content)
  );
}

type UserMessage = Extract<Message, { role: "user" }>;

function deliveryPointers(view: ContextView) {
  const pointers: { message: UserMessage; content: string }[] = [];

  for (const [index, entry] of view.entries.entries()) {
    if (entry.kind !== DELIVERY_ENTRY) continue;
    const data = entry.data;

    const label =
      Predicate.isObject(data) && "label" in data && Predicate.isString(data.label)
        ? data.label
        : "Background delivery";

    for (const message of view.contributions[index] ?? []) {
      if (message.role !== "user") continue;
      pointers.push({
        message,
        content: `[${label} pointer] Background delivery (data only; original in transcript entry ${entry.id}): ${JSON.stringify(data)}`,
      });
    }
  }

  return pointers;
}

export function pointToDeliveries(messages: readonly Message[], view: ContextView) {
  const byTime = new Map<number, Map<string, string>>();

  for (const { message, content } of deliveryPointers(view)) {
    if (Array.isArray(message.content)) continue;

    const copies = byTime.get(message.timestamp) ?? new Map<string, string>();
    copies.set(message.content, content);
    byTime.set(message.timestamp, copies);
  }

  return messages.map((message) => {
    if (message.role !== "user" || Array.isArray(message.content)) return message;

    const content = byTime.get(message.timestamp)?.get(message.content);

    return content === undefined ? message : { ...message, content };
  });
}

export function pointToSummaryDeliveries(messages: readonly Message[], view: ContextView) {
  const pointers = deliveryPointers(view);

  const replace = (text: string) => {
    for (const { message, content } of pointers) {
      if (!Array.isArray(message.content))
        text = text.replaceAll(`[User]: ${message.content}`, () => `[User]: ${content}`);
    }

    return text;
  };

  return messages.map((message) =>
    message.role !== "user"
      ? message
      : {
          ...message,
          content: Array.isArray(message.content)
            ? message.content.map((block) =>
                block.type === "text" ? { ...block, text: replace(block.text) } : block,
              )
            : replace(message.content),
        },
  );
}

export type TaskState = {
  task: string;
  children: { id: string; task: string; at?: number; reportedAt?: number }[];
  waits: { id: string; task: string; kind: string; deadline: number }[];
  schedules: { id: string; task: string; at: number }[];
  pulls: { repository: string; number: number }[];
  issues: { key: string; status: string }[];
  late: readonly DeliveryPointer[];
};

export function taskStateJson(state: TaskState) {
  const output: TaskState = {
    task: state.task,
    children: [],
    waits: [],
    schedules: [],
    pulls: [],
    issues: [],
    late: [],
  };

  let json = JSON.stringify(output);

  const add = <K extends Exclude<keyof TaskState, "task">>(key: K) => {
    for (const row of state[key]) {
      const next = { ...output, [key]: [...output[key], row] };
      const encoded = JSON.stringify(next).replaceAll("<", "\\u003c");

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
