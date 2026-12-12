import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import {
  Block,
  HistoryPage,
  PromptIndex,
  Message,
  Snapshot,
  Live,
  FallbackNote,
  ModelNotice,
  type RunFailure,
} from "../../../src/transcript";
import { SPEEDS, type Speed } from "../../../src/model-capabilities";
import { parseScheduledMessage } from "../../../src/schedule-message";
import { parseCiWaitMessage, type CiWaitOutcome } from "../../../src/ci-wait-message";
import { parseSessionMessage, type SessionMessage } from "../../../src/child-report-message";
import { slackMessageBody } from "../../../src/slack-message";
import { stepDetail } from "../../../src/tool-activity";
import { compactionSummary } from "../../../src/compaction-summary";
import { ASK_OWNER_TOOL_NAME } from "../../../src/attention";
import { interrupts, stripInterruptNote } from "../../../src/interrupt-message";

export { Snapshot } from "../../../src/transcript";

export function liveFromSnapshot(snapshot: typeof Snapshot.Type) {
  return Option.getOrNull(Schema.decodeUnknownOption(Live)(snapshot.docs["pi.live"]));
}

const QueuedInput = Schema.Struct({
  id: Schema.Number,
  mode: Schema.Literals(["followUp", "steer"]),
  content: Schema.Union([Schema.String, Schema.Array(Block)]),
});

export type QueuedMessage = {
  id: number;
  text: string;
                                                                                                   
  steering: boolean;
                                                                        
  editable: boolean;
};

const OwnerInputs = Schema.Struct({ submissions: Schema.Array(Schema.Number) });

export function queueFromSnapshot(snapshot: typeof Snapshot.Type): QueuedMessage[] {
  const inbox = Schema.decodeUnknownOption(Schema.Struct({ items: Schema.Array(Schema.Unknown) }))(
    snapshot.docs["pi.inbox"],
  );

  if (Option.isNone(inbox)) return [];

  const owned = new Set(
    Option.match(Schema.decodeUnknownOption(OwnerInputs)(snapshot.docs["app.owner-inputs"]), {
      onNone: () => [],
      onSome: (value) => value.submissions,
    }),
  );

  return inbox.value.items.flatMap((item) => {
    const input = Schema.decodeUnknownOption(QueuedInput)(item);

    if (Option.isNone(input)) return [];

    const { content } = input.value;

    return [
      {
        id: input.value.id,
        text: queuedText(content),
        steering: input.value.mode === "steer",
        editable:
          owned.has(input.value.id) &&
                                                                          
          (Schema.is(Schema.String)(content) ||
            content.every(
              (block) => block.type === "text" && !(block.text && attached(block.text)),
            )),
      },
    ];
  });
}

export const Session = Schema.Struct({
  id: Schema.String,
  workspaceId: Schema.optional(Schema.String),
  model: Schema.String,
  thinkingLevel: Schema.optional(Schema.String),
  speed: Schema.optional(Schema.Literals(SPEEDS)),
  autoFallback: Schema.optional(Schema.Boolean),
  workerModel: Schema.optional(Schema.String),
  workerThinkingLevel: Schema.optional(Schema.String),
  workerSpeed: Schema.optional(Schema.Literals(SPEEDS)),
  workerAutoFallback: Schema.optional(Schema.Boolean),
  workerFallbackModel: Schema.optional(Schema.String),
  workerFallbackThinkingLevel: Schema.optional(Schema.String),
  workerFallbackSpeed: Schema.optional(Schema.Literals(SPEEDS)),
});

export {
  SavedSession,
  SessionRenameResult,
  SessionUpdateResult,
} from "../../../src/session-contracts";

import { SavedSession } from "../../../src/session-contracts";
import { parseDocumentBlock, type DocumentSummary } from "./documents";
import { parseFilesNote, type AttachedFile } from "../../../src/attachment-files";

const attached = (text: string) => Boolean(parseDocumentBlock(text) || parseFilesNote(text));

const WorkspaceSelection = Schema.Struct({
  repository: Schema.String,
  ref: Schema.optional(Schema.String),
  networkHosts: Schema.optional(Schema.Array(Schema.String)),
});

export function sessionBody(source: SavedSession, snapshot: typeof Snapshot.Type | null): ApiBody {
                                                                                                  
  const body: ApiBody = {};
  const state = snapshot?.docs["app.workspace"];

  if (state !== undefined) {
    const context = Schema.decodeUnknownOption(
      Schema.Struct({ config: Schema.NullOr(WorkspaceSelection) }),
    )(state);

    if (Option.isSome(context)) {
      if (context.value.config) body.workspace = context.value.config;

      return body;
    }
  }

  if (source.repository) {
    body.workspace = { repository: source.repository };

    if (source.ref) body.workspace.ref = source.ref;
  }

  return body;
}

export type Step = {
  id: string;
  name: string;
  detail: string;
  output: string;
  images?: string[];
  status: "pending" | "running" | "done" | "error";
                                                                                      
  file?: { prefix: string; path: string };
                                                                                  
  diff?: DiffStats;
                                                                                             
  startedAt?: number;
  endedAt?: number;
};

export type DiffStats = { added: number; removed: number };

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

const DiffResult = Schema.fromJsonString(Schema.Struct({ added: Count, removed: Count }));

function stepDiff(output: string) {
  const result = Option.getOrUndefined(Schema.decodeUnknownOption(DiffResult)(output));

  return result && { added: result.added, removed: result.removed };
}

export function diffTotal(steps: readonly Step[]): DiffStats | undefined {
  const diffs = steps.flatMap((step) => (step.diff ? [step.diff] : []));

  if (diffs.length === 0) return undefined;

  return {
    added: diffs.reduce((sum, diff) => sum + diff.added, 0),
    removed: diffs.reduce((sum, diff) => sum + diff.removed, 0),
  };
}

export type TurnItem =
  | { kind: "text"; id: string; text: string }
  | { kind: "steps"; id: string; steps: Step[] }
                                                                                     
  | { kind: "fallback"; id: string; from: string; to: string; returned: boolean; text?: string }
  | { kind: "notice"; id: string; text: string };

export type Turn = {
  id: string;

  compaction?: { id: string; text: string; at?: number };
  prompt?: {
    text: string;
    at?: number;
                                                                     
    images?: { src: string; name: string }[];
                                         
    documents?: DocumentSummary[];
                                                                             
    files?: AttachedFile[];
                                                                                                
    scheduled?: { id: string; at: number };
                                                                                                                    
    ciWait?: {
      kind: "ci" | "session_turn" | "shell_job";
      outcome: CiWaitOutcome;
      headline: string;
      trigger: string;
    };
                                                                                                                     
    sessionMessage?: SessionMessage;
                                                                                       
    slack?: { name: string; place: string };
  };
  items: TurnItem[];
  answer?: { id: string; text: string };
                                                                                             
  ownerQuestion?: { id: string; text: string };
  steps: number;
  startedAt?: number;
  endedAt?: number;
  running: boolean;
                                                                                
  interrupted?: boolean;
  activity?: string;
  failure?: typeof RunFailure.Type;
  retry?: { readonly at: number; readonly error: string };
};

const SLACK_ENTRY = "app.slack";

const MODEL_NOTICE_KIND = "dolly.model-notice";

const SlackOrigin = Schema.Struct({
  userId: Schema.String,
  name: Schema.NullOr(Schema.String),
  place: Schema.String,
});

function queuedText(content: typeof QueuedInput.Type.content) {
  const text = messageText({ role: "user", content });

  if (text || Schema.is(Schema.String)(content)) return text;

  const images = content.filter((block) => block.type === "image").length;
  const documents = messageDocuments(content).length;
  const files = messageFiles(content).length;

  const labels = [
    ...(images ? [`${images} screenshot${images === 1 ? "" : "s"}`] : []),
    ...(documents ? [`${documents} PDF${documents === 1 ? "" : "s"}`] : []),
    ...(files ? [`${files} file${files === 1 ? "" : "s"}`] : []),
  ];

  return labels.length ? `📎 ${labels.join(", ")}` : text;
}

function messageText(message: typeof Message.Type) {
  return Schema.is(Schema.String)(message.content)
    ? message.content
    : message.content
        .flatMap((block) =>
          block.text && (message.role !== "user" || !attached(block.text)) ? [block.text] : [],
        )
        .join("\n\n");
}

function messageFiles(content: (typeof Message.Type)["content"]) {
  return Schema.is(Schema.String)(content)
    ? []
    : content.flatMap((block) =>
        block.type === "text" && block.text ? (parseFilesNote(block.text) ?? []) : [],
      );
}

function messageDocuments(content: (typeof Message.Type)["content"]) {
  return Schema.is(Schema.String)(content)
    ? []
    : content.flatMap((block) => {
        const document = block.type === "text" && block.text && parseDocumentBlock(block.text);

        return document ? [document] : [];
      });
}

const AskResult = Schema.Struct({ ok: Schema.Boolean, question: Schema.optional(Schema.String) });

const AskOwnerArguments = Schema.Struct({ question: Schema.String });

function askedQuestion(block: { name?: string | undefined; arguments?: unknown }) {
  if (block.name !== ASK_OWNER_TOOL_NAME) return undefined;

  const input = Option.getOrUndefined(
    Schema.decodeUnknownOption(AskOwnerArguments)(block.arguments),
  );

  return input?.question.trim() || undefined;
}

function lastQuestion(turn: Turn, asked: Map<string, string>) {
  for (const item of [...turn.items].reverse()) {
    if (item.kind !== "steps") continue;

    for (const step of [...item.steps].reverse()) {
      if (step.name !== ASK_OWNER_TOOL_NAME || step.status !== "done") continue;

      const result = Option.getOrUndefined(
        Schema.decodeUnknownOption(Schema.fromJsonString(AskResult))(step.output),
      );

      if (result?.ok !== true) continue;

      const text = (asked.get(step.id) ?? result.question ?? "").trim();

      return text ? { id: step.id, text } : undefined;
    }
  }

  return undefined;
}

export function turnsFromSnapshot(snapshot: typeof Snapshot.Type): Turn[] {
  const turns: Turn[] = [];
  const calls = new Map<string, Step>();

  const asked = new Map<string, string>();
  const entryTurns = new Map<number, Turn>();

  const replied = new Set<Turn>();
  const live = liveFromSnapshot(snapshot);

  function current(id: string) {
    const last = turns.at(-1);

    if (last) return last;

    const turn: Turn = { id, items: [], steps: 0, running: false };
    turns.push(turn);

    return turn;
  }

  let split = false;

  function addStep(turn: Turn, step: Step) {
    const last = turn.items.at(-1);

    if (last?.kind === "steps" && !split) last.steps.push(step);
    else turn.items.push({ kind: "steps", id: `steps-${step.id}`, steps: [step] });

    split = false;

    turn.steps += 1;
    calls.set(step.id, step);
  }

  function touch(turn: Turn, at?: number) {
    if (at === undefined) return;

    turn.startedAt ??= at;
    turn.endedAt = at;
  }

  function add(message: typeof Message.Type, id: string, hideText = false) {
    if (message.role === "user") {
      const raw = messageText(message);
                                                                                              
      const text = stripInterruptNote(raw);
      const previous = turns.at(-1);

      if (previous && interrupts(raw)) {
        previous.interrupted = true;
        delete previous.failure;
      }

      const scheduled = parseScheduledMessage(text);
      const wake = parseCiWaitMessage(text);
      const delivered = parseSessionMessage(text);

      const prompt: NonNullable<Turn["prompt"]> = {
        text: scheduled?.prompt ?? wake?.prompt ?? delivered?.text ?? text,
        at: message.timestamp,
      };

      if (delivered) prompt.sessionMessage = delivered;

      if (scheduled) prompt.scheduled = { id: scheduled.id, at: scheduled.at };

      if (wake)
        prompt.ciWait = {
          kind: wake.kind,
          outcome: wake.outcome,
                                                                                   
          headline: wake.headline.replaceAll("`", ""),
          trigger: wake.trigger,
        };

      const images = Schema.is(Schema.String)(message.content)
        ? []
        : message.content.flatMap((block) => {
            const match =
              block.type === "image" && block.data
                ? /^r2:\/\/screenshots\/(png|jpeg|gif|webp)\/([a-f0-9]{64})$/.exec(block.data)
                : null;

            if (!match) return [];
            const extension = match[1] === "jpeg" ? "jpg" : match[1];

            return [
              {
                src: `/api/screenshots/${match[1]}/${match[2]}`,
                name: block.name || `image.${extension}`,
              },
            ];
          });

      if (images.length) prompt.images = images;

      const documents = messageDocuments(message.content);

      if (documents.length) prompt.documents = documents;

      const files = messageFiles(message.content);

      if (files.length) prompt.files = files;

      turns.push({
        id,
        prompt,
        items: [],
        steps: 0,
        running: false,
      });

      return;
    }

    if (message.role !== "assistant" && message.role !== "toolResult") return;
    const turn = current(id);
    touch(turn, message.timestamp);

    if (
      message.role === "assistant" &&
      (message.stopReason === "stop" || message.stopReason === "length")
    )
      replied.add(turn);
    else replied.delete(turn);

    if (
      message.role === "assistant" &&
      (message.stopReason === "error" || message.stopReason === "aborted" || message.errorMessage)
    ) {
      turn.failure = {
        reason: message.stopReason === "aborted" ? "aborted" : "model_error",
        detail: message.errorMessage || "The model response ended before completing an answer.",
      };
    } else if (message.role === "assistant") delete turn.failure;

    if (message.role === "toolResult") {
      const step = message.toolCallId ? calls.get(message.toolCallId) : undefined;
      const output = messageText(message);
      const status = message.isError ? "error" : "done";

      const images = Schema.is(Schema.String)(message.content)
        ? []
        : message.content.flatMap((block) => {
            const match =
              block.type === "image" && block.data
                ? /^r2:\/\/screenshots\/(png|jpeg|gif|webp)\/([a-f0-9]{64})$/.exec(block.data)
                : null;

            return match ? [`/api/screenshots/${match[1]}/${match[2]}`] : [];
          });

      const imageOutput = images.length ? { images } : {};

      const target: Step = step ?? {
        id: message.toolCallId ?? id,
        name: message.toolName ?? "tool",
        detail: "",
        output,
        status,
      };

      Object.assign(target, { output, status, ...imageOutput });

      if (message.timestamp !== undefined) target.endedAt = message.timestamp;

      if (!step) addStep(turn, target);

      return;
    }

    if (Schema.is(Schema.String)(message.content)) {
      if (message.content) turn.items.push({ kind: "text", id, text: message.content });

      return;
    }

    for (const [index, block] of message.content.entries()) {
      const blockId = `${id}-${index}`;

      if (block.type === "toolCall" && block.name) {
        const step: Step = {
          id: block.id ?? blockId,
          name: block.name,
          ...stepDetail(block),
          output: "",
          status: "running",
        };

        if (message.timestamp !== undefined) step.startedAt = message.timestamp;
        addStep(turn, step);

        const question = askedQuestion(block);

        if (question) asked.set(step.id, question);
      } else if (block.text && hideText) split = true;
      else if (block.text) {
        const last = turn.items.at(-1);

        if (last?.kind === "text") last.text += `\n\n${block.text}`;
        else turn.items.push({ kind: "text", id: blockId, text: block.text });
      }
    }
  }

  for (const entry of snapshot.entries) {
    const slack =
      entry.kind === SLACK_ENTRY
        ? Option.getOrUndefined(Schema.decodeUnknownOption(SlackOrigin)(entry.data))
        : undefined;

    const fallback =
      entry.kind === "dolly.fallback"
        ? Option.getOrUndefined(Schema.decodeUnknownOption(FallbackNote)(entry.data))
        : undefined;

    if (fallback)
      current(String(entry.id)).items.push({
        kind: "fallback",
        id: String(entry.id),
        from: fallback.from,
        to: fallback.to,
        returned: fallback.returned === true,
        ...(fallback.text !== undefined && { text: fallback.text }),
      });

    const notice =
      entry.kind === MODEL_NOTICE_KIND
        ? Option.getOrUndefined(Schema.decodeUnknownOption(ModelNotice)(entry.data))
        : undefined;

    if (notice)
      current(String(entry.id)).items.push({
        kind: "notice",
        id: String(entry.id),
        text: notice.text,
      });

    const summary = compactionSummary(entry);

    if (summary) {
      const compaction: NonNullable<Turn["compaction"]> = {
        id: String(entry.id),
        text: summary.text,
      };

      if (summary.at !== undefined) compaction.at = summary.at;

      turns.push({ id: `${entry.id}-0`, compaction, items: [], steps: 0, running: false });
    } else
      for (const [index, message] of (entry.model ?? []).entries())
        add(message, `${entry.id}-${index}`);
    const turn = turns.at(-1);

    if (slack && turn?.prompt && turn.id === `${entry.id}-0`) {
      turn.prompt.slack = { name: slack.name ?? slack.userId, place: slack.place };
      turn.prompt.text = slackMessageBody(turn.prompt.text);
    }

    if (turn) entryTurns.set(entry.id, turn);
  }

  const generating = live?.generation?.message;

  if (generating && !Schema.is(Schema.String)(generating.content)) add(generating, "live", true);

  for (const tool of live?.tools ?? []) {
    const step = calls.get(tool.callId);

    const status: Step["status"] =
      tool.status === "done" || tool.status === "error" || tool.status === "pending"
        ? tool.status
        : "running";

    if (step) Object.assign(step, { status, output: tool.output ?? step.output });
    else if (status !== "done")
      addStep(current("live"), {
        id: tool.callId,
        name: tool.name,
        detail: "",
        output: tool.output ?? "",
        status,
      });
  }

  const last = turns.at(-1);

  if (last && live?.run) {
    last.running = true;
    delete last.failure;

    const activeTool = live.tools?.find((tool) => tool.status === "running");
    const message = live.generation?.message;
    last.activity = activeTool
      ? `Running ${activeTool.name}`
      : message && messageText(message)
        ? "Responding"
        : live.generation
          ? "Thinking"
          : "Working";
  }

  if (last && live?.generation?.retry) last.retry = live.generation.retry;

  if (live?.runFailure) {
    const failure = live.runFailure;
    const failedTurn = failure.first === undefined ? undefined : entryTurns.get(failure.first);
    const target = failedTurn ?? (!live.run ? (last ?? current("failure")) : undefined);

    if (target) target.failure = failure;
  }

  for (const turn of turns) {
    const tail = turn.items.at(-1);

    if ((!turn.running || replied.has(turn)) && !turn.failure && tail?.kind === "text") {
      turn.items.pop();
      turn.answer = { id: tail.id, text: tail.text };
    }

    for (const item of turn.items)
      if (item.kind === "steps")
        for (const step of item.steps) {
          if (!turn.running && (step.status === "running" || step.status === "pending"))
            step.status = "done";

          const diff = step.status === "done" ? stepDiff(step.output) : undefined;

          if (diff) step.diff = diff;
        }

    if (
      turn === turns.at(-1) &&
      !turn.running &&
      !turn.failure &&
      !turn.interrupted &&
      !turn.answer
    ) {
      const ownerQuestion = lastQuestion(turn, asked);

      if (ownerQuestion) turn.ownerQuestion = ownerQuestion;
    }
  }

  return turns;
}

export type ApiBody = {
  workspaceId?: string;
  sessions?: readonly SavedSession[];
  archived?: boolean;
  kept?: boolean;
  pinned?: boolean;
                                                                                         
  seen?: number;
                                                                                      
  title?: string;
  content?: string;
                                                                                               
  status?: string;
  description?: string | null;
  comment?: string;
                                                           
  text?: string;
                                        
  number?: number;
                                                   
  code?: string;
  newCode?: string;
                                                                
  epic?: number | null;

  requestId?: string;
                                                       
  at?: string;
  images?: readonly { mimeType: string; data: string; name?: string }[];
                                                                  
  documents?: readonly { name: string; mimeType: string; pages: number; data: string }[];
                                                                               
  files?: readonly { name: string; data: string }[];
                                                                                           
  steer?: boolean;
                                                                                 
  orchestrator?: boolean;
                                                                                              
  chiefWorkspacesOpen?: boolean;
                                                                   
  order?: readonly number[];
  model?: string | null;
                                                                         
  key?: string;
  thinkingLevel?: string | null;
  speed?: Speed | null;
  autoFallback?: boolean | null;
                                                                                        
  workerModel?: string | null;
  workerThinkingLevel?: string | null;
  workerSpeed?: Speed | null;
  workerAutoFallback?: boolean | null;
                                                                                                          
  workerFallbackModel?: string | null;
  workerFallbackThinkingLevel?: string | null;
  workerFallbackSpeed?: Speed | null;
                                                               
  workspace?: { repository: string; ref?: string; networkHosts?: readonly string[] } | null;
  repository?: string;
  owner?: string;
  ownerType?: "personal" | "organization";
  ingress?: string;
  url?: string;
  accounts?: readonly string[];
  senders?: readonly string[];
  token?: string;
  enabled?: boolean;
  botToken?: string;
  signingSecret?: string;
  members?: readonly { slackId: string; github: string | null }[];
  defaultRepository?: string;
  callbackUrl?: string;
  name?: string;
                                                                  
  transport?: "http" | ClaudeTransport;
  headers?: Record<string, string>;
                                                                 
  prompt?: string;
  schedule?: string | null;
  timeZone?: string | null;
  runAt?: string | null;
                                                                                 
  event?: "pull_request" | null;
  readOnly?: boolean;
  mcpServers?: readonly string[];
                                                                                            
  accessWas?: {
    readOnly: boolean;
    mcpServers: readonly string[];
    repository: string | null;
    ref: string | null;
  };
                                                                                 
  webhook?: boolean | "rotate";
};

export const DefaultModel = Schema.Struct({
                                                                     
  model: Schema.NullOr(Schema.String),
                                                                
  effective: Schema.String,
                                                                 
  thinkingLevel: Schema.String,
  speed: Schema.Literals(SPEEDS),
  autoFallback: Schema.Boolean,
                                                                    
  ultrafastAvailable: Schema.Boolean,
                                                                                              
  usable: Schema.Boolean,
                                                                                                                 
  fallback: Schema.Struct({
    model: Schema.NullOr(Schema.String),
    thinkingLevel: Schema.NullOr(Schema.String),
    speed: Schema.NullOr(Schema.Literals(SPEEDS)),
    usable: Schema.Boolean,
  }),
});

export type DefaultModel = typeof DefaultModel.Type;

export type DefaultModelChange = {
  model?: string | null;
  thinkingLevel?: string | null;
  speed?: Speed | null;
  autoFallback?: boolean | null;
  fallbackModel?: string | null;
  fallbackThinkingLevel?: string | null;
  fallbackSpeed?: Speed | null;
};

export async function defaultModel(change?: DefaultModelChange) {
  const text =
    change === undefined
      ? await request("/settings/model")
      : await request("/settings/model", change, undefined, "PUT");

  return Schema.decodeUnknownSync(Schema.fromJsonString(DefaultModel))(text);
}

export const ChiefSettings = Schema.Struct({ name: Schema.String });

export async function chiefSettings(name?: string) {
  const text =
    name === undefined
      ? await request("/settings/chief")
      : await request("/settings/chief", { name }, undefined, "PUT");

  return Schema.decodeUnknownSync(Schema.fromJsonString(ChiefSettings))(text);
}

export const Preferences = Schema.Struct({
                                                                                            
  chiefWorkspacesOpen: Schema.Boolean,
                                                                                         
  busySend: Schema.Literals(["steer", "queue"]),
});

export type Preferences = typeof Preferences.Type;

export async function preferences(change?: Partial<Preferences>) {
  const text =
    change === undefined
      ? await request("/settings/preferences")
      : await request("/settings/preferences", change, undefined, "PUT");

  return Schema.decodeUnknownSync(Schema.fromJsonString(Preferences))(text);
}

export const ClaudeTransport = Schema.Literals(["direct", "claude-code"]);

export type ClaudeTransport = typeof ClaudeTransport.Type;

export async function anthropicStatus() {
  return Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({ connected: Schema.Boolean, transport: Schema.optional(ClaudeTransport) }),
    ),
  )(await request("/auth/anthropic"));
}

const Effort = Schema.Literals(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

export const GoModel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  efforts: Schema.Array(Effort),
  tier: Schema.Number,
  cost: Schema.Struct({ input: Schema.Number, output: Schema.Number }),
  keepsFiles: Schema.Boolean,
});

export const OpenCodeGoStatus = Schema.Struct({
  connected: Schema.Boolean,
  models: Schema.optional(Schema.Array(GoModel)),
  source: Schema.optional(Schema.Literals(["live", "fallback"])),
  fetchedAt: Schema.optional(Schema.NullOr(Schema.Number)),
  error: Schema.optional(Schema.NullOr(Schema.String)),
  hidden: Schema.optional(Schema.Array(Schema.String)),
});

export type OpenCodeGoStatus = typeof OpenCodeGoStatus.Type;

export async function opencodeGoStatus() {
  return Schema.decodeUnknownSync(Schema.fromJsonString(OpenCodeGoStatus))(
    await request("/auth/opencode-go"),
  );
}

export async function refreshOpenCodeGoModels() {
  return Schema.decodeUnknownSync(Schema.fromJsonString(OpenCodeGoStatus))(
    await request("/auth/opencode-go/models", {}),
  );
}

export async function setClaudeTransport(transport: ClaudeTransport) {
  return Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ transport: ClaudeTransport })),
  )(await request("/auth/anthropic/transport", { transport }, undefined, "PUT")).transport;
}

export const ChatGPTStatus = Schema.Union([
  Schema.Struct({ state: Schema.Literals(["connected", "not_connected", "expired"]) }),
  Schema.Struct({
    state: Schema.Literal("awaiting_redirect"),
    authorizeUrl: Schema.String,
    redirectUri: Schema.String,
    expiresAt: Schema.Number,
  }),
]);

export type ChatGPTStatus = typeof ChatGPTStatus.Type;

export async function chatgptLogin(method: "GET" | "POST" | "DELETE" = "GET") {
  const text = await request("/auth/chatgpt", undefined, undefined, method);

  return Schema.decodeUnknownSync(Schema.fromJsonString(ChatGPTStatus))(text);
}

export async function completeChatGPTLogin(callbackUrl: string) {
  const text = await request("/auth/chatgpt", { callbackUrl }, undefined, "PUT");

  return Schema.decodeUnknownSync(Schema.fromJsonString(ChatGPTStatus))(text);
}

const GitHubApp = Schema.Union([
  Schema.Struct({ connected: Schema.Literal(false) }),
  Schema.Struct({
    connected: Schema.Literal(true),
    owner: Schema.String,
    appSlug: Schema.String,
    installUrl: Schema.String,
    settingsUrl: Schema.String,
    ingress: Schema.NullOr(Schema.String),
    senders: Schema.Array(Schema.String),
  }),
]);

export const AuthState = Schema.Struct({
  github: GitHubApp,
  ownerClaimed: Schema.Boolean,
  user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
});

export type AuthState = typeof AuthState.Type;

export async function historyPage(session: string, through: number, signal?: AbortSignal) {
  return Schema.decodeUnknownSync(Schema.fromJsonString(HistoryPage))(
    await request(
      `/sessions/${encodeURIComponent(session)}/history?through=${through}`,
      undefined,
      signal,
    ),
  );
}

export async function promptIndex(session: string, through: number, signal?: AbortSignal) {
  return Schema.decodeUnknownSync(Schema.fromJsonString(PromptIndex))(
    await request(
      `/sessions/${encodeURIComponent(session)}/prompts?through=${through}`,
      undefined,
      signal,
    ),
  ).prompts;
}

export async function authState() {
  return Schema.decodeUnknownSync(Schema.fromJsonString(AuthState))(await request("/auth"));
}

export const GitHubSignIn = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("awaiting_code"),
    verificationUri: Schema.String,
    userCode: Schema.String,
    expiresAt: Schema.Number,
    pollAfterSeconds: Schema.Number,
  }),
  Schema.Struct({ state: Schema.Literal("expired") }),
  Schema.Struct({ state: Schema.Literal("signed_in"), login: Schema.String }),
]);

export type GitHubSignIn = typeof GitHubSignIn.Type;

export async function githubSignIn(method: "GET" | "POST" = "GET") {
  const text = await request("/auth/github", undefined, undefined, method);

  return Schema.decodeUnknownSync(Schema.fromJsonString(GitHubSignIn))(text);
}

export class RequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function request(
  path: string,
  body?: ApiBody,
  signal?: AbortSignal,
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE" = body ? "POST" : "GET",
) {
  const headers = new Headers();

  if (body) headers.set("Content-Type", "application/json");

  const init: RequestInit = {
    method,
    headers,
    signal,
    credentials: "same-origin",
    redirect: "error",
  };

  if (body) init.body = JSON.stringify(body);

  const response = await fetch(`/api${path}`, init);

  const text = await response.text();

  if (response.ok && !response.headers.get("content-type")?.includes("application/json")) {
    throw new Error("The API did not return JSON. Check that /api routes to the dolly Worker.");
  }

  if (!response.ok) {
    const error = Schema.decodeUnknownOption(
      Schema.fromJsonString(
        Schema.Union([
          Schema.Struct({ error: Schema.String }),
          Schema.Struct({ message: Schema.String }),
        ]),
      ),
    )(text).pipe(Option.map((value) => ("error" in value ? value.error : value.message)));

    throw new RequestError(
      Option.getOrElse(error, () => `Request failed (${response.status}). Check your connection.`),
      response.status,
    );
  }

  return text;
}

export type SessionScope = "active" | "archived" | "reviews" | "pinned" | "all";

export const SESSION_UNAVAILABLE = "Not available for this session yet";

export type SessionCounts = { active: number; archived: number; reviews: number; all: number };

export type SessionsPage =
  | { notModified: true; version: number; counts: SessionCounts; pinned: number }
  | {
      notModified: false;
      sessions: readonly SavedSession[];
      version: number | undefined;
      counts: SessionCounts;
      pinned: number;
    };

const NO_COUNTS: SessionCounts = { active: 0, archived: 0, reviews: 0, all: 0 };

export async function sessionRow(
  id: string,
  signal?: AbortSignal,
): Promise<SavedSession | undefined> {
  const response = await fetch(`/api/sessions/${encodeURIComponent(id)}/row`, {
    signal,
    credentials: "same-origin",
    redirect: "error",
  });

  if (response.status === 404) return undefined;

  if (!response.ok) throw new Error(`Session row failed (${response.status})`);

  return Schema.decodeUnknownSync(Schema.fromJsonString(SavedSession))(await response.text());
}

export function isListVersion(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0;
}

export async function sessionsPage(
  scope: SessionScope,
  version?: number,
  signal?: AbortSignal,
): Promise<SessionsPage> {
  const headers = new Headers();

  const offered = isListVersion(version) ? version : undefined;

  if (offered !== undefined) headers.set("If-None-Match", `"${offered}:${scope}"`);

  const response = await fetch(`/api/sessions?scope=${scope}`, {
    headers,
    signal,
    credentials: "same-origin",
    redirect: "error",
  });

  const etag = response.headers.get("ETag");
  const parsed = etag === null ? undefined : /^(?:W\/)?"(\d+):([a-z]+)"$/.exec(etag);
  const value = parsed?.[2] === scope ? Number(parsed[1]) : NaN;
  const nextVersion = isListVersion(value) ? value : undefined;

  const counts = Schema.decodeUnknownOption(
    Schema.fromJsonString(
      Schema.Struct({
        active: Schema.Number,
        archived: Schema.Number,
        reviews: Schema.Number,
        all: Schema.Number,
      }),
    ),
  )(response.headers.get("X-Dolly-Counts") ?? "").pipe(Option.getOrElse(() => NO_COUNTS));

  const pinned = Number(response.headers.get("X-Dolly-Pinned") ?? "0") || 0;

  if (response.status === 304) {
    if (offered === undefined || (etag !== null && nextVersion !== offered))
      throw new Error("Session list returned a mismatched validator");

    return { notModified: true, version: offered, counts, pinned };
  }

  const text = await response.text();

  if (!response.ok) {
    const error = Schema.decodeUnknownOption(
      Schema.fromJsonString(
        Schema.Union([
          Schema.Struct({ error: Schema.String }),
          Schema.Struct({ message: Schema.String }),
        ]),
      ),
    )(text).pipe(Option.map((value) => ("error" in value ? value.error : value.message)));

    throw new RequestError(
      Option.getOrElse(error, () => `Request failed (${response.status}). Check your connection.`),
      response.status,
    );
  }

  return {
    notModified: false,
    sessions: Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(SavedSession)))(text),
    version: nextVersion,
    counts,
    pinned,
  };
}

const sessionFields = [
  "id",
  "model",
  "thinkingLevel",
  "speed",
  "autoFallback",
  "workerModel",
  "workerThinkingLevel",
  "workerSpeed",
  "workerAutoFallback",
  "workerFallbackModel",
  "workerFallbackThinkingLevel",
  "workerFallbackSpeed",
  "title",
  "repository",
  "chief",
  "orchestrator",
  "area",
  "updatedAt",
  "promptedAt",
  "archived",
  "pinnedAt",
  "workspaceId",
  "createdAt",
  "parentId",
  "sidebarParentId",
  "kept",
  "automation",
  "ref",
  "automationRun",
  "running",
  "activity",
  "status",
  "attention",
  "pullRequest",
] as const;

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

type JsonObject = { [key: string]: JsonValue };

const isJsonObject = (value: JsonValue): value is JsonObject => {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- this is the cached JSON boundary.
  return typeof value === "object" && value !== null;
};

const isJsonString = (value: JsonValue): value is string => {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- this is the cached JSON boundary.
  return typeof value === "string";
};

const isJsonNumber = (value: JsonValue): value is number => {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- this is the cached JSON boundary.
  return typeof value === "number";
};

const optionalString = (value: JsonValue | undefined) => value === undefined || isJsonString(value);

const optionalNumber = (value: JsonValue | undefined) => value === undefined || isJsonNumber(value);

const isJsonBoolean = (value: JsonValue): value is boolean => {
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- this is the cached JSON boundary.
  return typeof value === "boolean";
};

const optionalBoolean = (value: JsonValue | undefined) =>
  value === undefined || isJsonBoolean(value);

const optionalSpeed = (value: JsonValue | undefined) =>
  value === undefined || (isJsonString(value) && SPEEDS.some((speed) => speed === value));

const isAutomationRun = (value: JsonValue | undefined) =>
  value === undefined ||
  (isJsonObject(value) && isJsonString(value.id) && isJsonString(value.name));

const isStatus = (value: JsonValue | undefined) =>
  value === undefined ||
  (isJsonObject(value) &&
    isJsonString(value.text) &&
    isJsonNumber(value.at) &&
    ["ci", "session", "schedule", "owner"].some((waitingOn) => waitingOn === value.waitingOn));

const isAttention = (value: JsonValue | undefined) =>
  value === undefined ||
  (isJsonObject(value) &&
    ["question", "pr_ready", "failed"].some((reason) => reason === value.reason) &&
    isJsonNumber(value.at) &&
    optionalString(value.detail));

const isPullRequest = (value: JsonValue | undefined) => {
  if (value === undefined) return true;

  if (!isJsonObject(value)) return false;

  if (
    !isJsonString(value.repository) ||
    !isJsonNumber(value.number) ||
    !isJsonString(value.url) ||
    !optionalString(value.title) ||
    !optionalNumber(value.additions) ||
    !optionalNumber(value.deletions) ||
    !optionalNumber(value.changedFiles)
  )
    return false;

  return (
    value.state === undefined ||
    ["open", "draft", "merged", "closed"].some((state) => state === value.state)
  );
};

const pickFields = (value: JsonValue, fields: readonly string[]) => {
  if (!isJsonObject(value)) return value;

  const picked: Record<string, JsonValue> = {};

  for (const field of fields) if (Object.hasOwn(value, field)) picked[field] = value[field];

  return picked;
};

function decodeCachedRows(parsed: JsonValue): readonly SavedSession[] | undefined {
  if (!Array.isArray(parsed)) return undefined;

  const sessions: SavedSession[] = [];

  for (const item of parsed) {
    if (!isJsonObject(item)) return undefined;

    const source = item;

    if (
      !isJsonString(source.id) ||
      !isJsonString(source.model) ||
      !isJsonString(source.title) ||
      !isJsonString(source.repository) ||
      !isJsonNumber(source.updatedAt) ||
      !optionalString(source.thinkingLevel) ||
      !optionalSpeed(source.speed) ||
      !optionalBoolean(source.autoFallback) ||
      !optionalString(source.workerModel) ||
      !optionalString(source.workerThinkingLevel) ||
      !optionalSpeed(source.workerSpeed) ||
      !optionalBoolean(source.workerAutoFallback) ||
      !optionalString(source.workerFallbackModel) ||
      !optionalString(source.workerFallbackThinkingLevel) ||
      !optionalSpeed(source.workerFallbackSpeed) ||
      !optionalBoolean(source.chief) ||
      !optionalBoolean(source.orchestrator) ||
      !optionalString(source.area) ||
      !optionalNumber(source.promptedAt) ||
      !optionalBoolean(source.archived) ||
      !optionalNumber(source.pinnedAt) ||
      !optionalString(source.workspaceId) ||
      !optionalNumber(source.createdAt) ||
      !optionalString(source.parentId) ||
      !optionalString(source.sidebarParentId) ||
      !optionalBoolean(source.kept) ||
      (source.automation !== undefined && source.automation !== "review") ||
      !optionalString(source.ref) ||
      !isAutomationRun(source.automationRun) ||
      !optionalBoolean(source.running) ||
      !optionalString(source.activity) ||
      !isStatus(source.status) ||
      !isAttention(source.attention) ||
      !isPullRequest(source.pullRequest)
    )
      return undefined;

    // SAFETY: source passed the object and required-string/number checks immediately above.
    const row = pickFields(source, sessionFields) as JsonObject;

    row.automationRun = pickFields(row.automationRun, ["id", "name"]);
    row.status = pickFields(row.status, ["text", "waitingOn", "at"]);
    row.attention = pickFields(row.attention, ["reason", "at", "detail"]);
    row.pullRequest = pickFields(row.pullRequest, [
      "repository",
      "number",
      "url",
      "state",
      "title",
      "additions",
      "deletions",
      "changedFiles",
    ]);
    // SAFETY: every field was copied through the SavedSession field whitelist above.
    sessions.push(row as SavedSession);
  }

  return sessions;
}

export function readSessions(value: string): readonly SavedSession[] {
  try {
    // SAFETY: JSON.parse returns a JSON value; decodeCachedRows checks the fields the app reads.
    return decodeCachedRows(JSON.parse(value) as JsonValue) ?? [];
  } catch {
    return [];
  }
}

export function readSessionCache(value: string) {
  try {
    // SAFETY: parsed JSON is checked as an object, then each row is checked by decodeCachedRows.
    const entry = JSON.parse(value) as JsonValue;

    if (!isJsonObject(entry) || !Array.isArray(entry.rows)) return undefined;
    const rows = decodeCachedRows(entry.rows);

    if (!rows) return undefined;

    const count = entry.activeCount;

    const proof =
      isJsonNumber(entry.version) &&
      isListVersion(entry.version) &&
      isJsonNumber(count) &&
      Number.isSafeInteger(count) &&
      count >= 0 &&
      count <= rows.length
        ? { version: entry.version, activeCount: count }
        : undefined;

    return { rows, proof, invalidVersion: entry.version !== undefined && !proof };
  } catch {
    return undefined;
  }
}

const UsageWindow = Schema.Struct({
  label: Schema.String,
  usedPercent: Schema.Finite,
  resetsAt: Schema.NullOr(Schema.Finite),
});

const UsageReport = Schema.Struct({
  providerId: Schema.Literals(["openai", "anthropic", "opencode-go"]),
  connected: Schema.Boolean,
  usage: Schema.NullOr(
    Schema.Struct({
      windows: Schema.Array(UsageWindow),
      observedAt: Schema.Finite,
      source: Schema.Literals(["live", "headers"]),
    }),
  ),
  error: Schema.optional(Schema.String),
});

export type UsageReport = typeof UsageReport.Type;

export async function usage(refresh = false) {
  return Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ providers: Schema.Array(UsageReport) })),
  )(await request(refresh ? "/usage?refresh=1" : "/usage")).providers;
}
