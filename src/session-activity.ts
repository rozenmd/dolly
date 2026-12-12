import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  LiveDoc,
  type ConversationId,
  type Cursor,
  type Harness,
  type LiveState,
} from "@earendil-works/pi-durable";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { redact } from "./diagnostics";
import { Live, Message } from "./transcript";
import { stepDetail, stepSummary, type ToolCall } from "./tool-activity";

const TAIL = 4;

const MAX_SCAN = 32;

type LiveView = typeof Live.Type;

function lastToolCall(message: typeof Message.Type | undefined): ToolCall | undefined {
  if (!message || Schema.is(Schema.String)(message.content)) return undefined;

  return message.content.findLast((block) => block.type === "toolCall" && block.name);
}

function toolCallById(message: typeof Message.Type, callId: string): ToolCall | undefined {
  if (Schema.is(Schema.String)(message.content)) return undefined;

  return message.content.find(
    (block) => block.type === "toolCall" && block.name && block.id === callId,
  );
}

function currentSlot(live: LiveView | undefined) {
  return live?.tools?.find((tool) => tool.status !== "done") ?? live?.tools?.at(-1);
}

const decodeMessage = Schema.decodeUnknownOption(Message);
const decodeLive = Schema.decodeUnknownOption(Live);

async function savedToolCall(harness: Harness, id: ConversationId, live: LiveView | undefined) {
  const conversation = await harness.conversation(id, BACKGROUND_CONTEXT);

  if (!conversation) return undefined;

  const slot = currentSlot(live);

  let cursor: Cursor | undefined;
  let read = 0;

  do {
    const page = await conversation.entries(
      { order: "descending" },
      TAIL + (live?.tools?.length ?? 0),
      cursor,
      BACKGROUND_CONTEXT,
    );

    for (const entry of page.items) {
      for (const message of [...(entry.model ?? [])].reverse()) {
        if (message.role === "user") return undefined;

        if (message.role !== "assistant") continue;

        const decoded = Option.getOrUndefined(decodeMessage(message));

        if (!decoded) continue;

        const call = (slot && toolCallById(decoded, slot.callId)) ?? lastToolCall(decoded);

        if (call) return call;
      }
    }

    read += page.items.length;
    cursor = page.next;
  } while (cursor && read < MAX_SCAN);

  return undefined;
}

export function liveStepKey(doc: Readonly<LiveState> | undefined): string {
  const live = Option.getOrUndefined(decodeLive(doc));
  const generating = lastToolCall(live?.generation?.message);

  return JSON.stringify([
    generating?.name && stepSummary({ name: generating.name, ...stepDetail(generating) }),
    currentSlot(live)?.callId,
  ]);
}

export async function sessionActivity(
  harness: Harness,
  id: ConversationId,
  secrets: readonly string[],
): Promise<string | undefined> {
  const live = Option.getOrUndefined(
    decodeLive(await harness.snapshot(LiveDoc, id, BACKGROUND_CONTEXT)),
  );

  const slot = currentSlot(live);

  const call =
    lastToolCall(live?.generation?.message) ??
    (await savedToolCall(harness, id, live)) ??
    (slot && { name: slot.name });

  if (!call?.name) return undefined;

  const { detail, file } = stepDetail(call);

  return stepSummary({
    name: call.name,
    detail: redact(detail, secrets),
    file: file && { path: redact(file.path, secrets) },
  });
}
