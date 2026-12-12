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
import {
  AUTH_DEVICES_PATH,
  BUILD_HEADER,
  SIGNED_OUT_ELSEWHERE,
  type AuthDeviceList,
} from "../../../src/auth-contract";
import { reportBuild, reportSignedOut } from "./auth-state";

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
  /** Joining the running turn at its next step boundary, rather than waiting for the next turn. */
  steering: boolean;
  /** Text the owner typed here, so it can go back into the composer. */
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
          // Screenshots, PDFs and other files can't go back into a draft.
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

/** Whether a user text block stands for an attachment (a PDF or other files), not the owner's words. */
const attached = (text: string) => Boolean(parseDocumentBlock(text) || parseFilesNote(text));

const WorkspaceSelection = Schema.Struct({
  repository: Schema.String,
  ref: Schema.optional(Schema.String),
  networkHosts: Schema.optional(Schema.Array(Schema.String)),
});

export function sessionBody(source: SavedSession, snapshot: typeof Snapshot.Type | null): ApiBody {
  // Model, effort, speed and auto-fallback start from the owner's defaults, not the open session.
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
  /** The file a step reads or writes, shown as a file label instead of raw detail. */
  file?: { prefix: string; path: string };
  /** Lines a file tool added and removed, from its result (`+added -removed`). */
  diff?: DiffStats;
  /** When the model issued the call and when its result arrived, for the step's duration. */
  startedAt?: number;
  endedAt?: number;
};

export type DiffStats = { added: number; removed: number };

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/** A file tool's result, such as write_file's or edit_file's `{ path, added, removed }`. */
const DiffResult = Schema.fromJsonString(Schema.Struct({ added: Count, removed: Count }));

function stepDiff(output: string) {
  const result = Option.getOrUndefined(Schema.decodeUnknownOption(DiffResult)(output));

  return result && { added: result.added, removed: result.removed };
}

/** Total lines added and removed by steps, or undefined when no step changed a file. */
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
  /** The session ran out of usage on `from` and switched to `to` (auto-fallback). */
  | { kind: "fallback"; id: string; from: string; to: string; returned: boolean; text?: string }
  | { kind: "notice"; id: string; text: string };

export type Turn = {
  id: string;
  /**
   * A compaction summary at its place in the transcript: a notice, not the owner's message. Nobody
   * typed it, so it is no prompt, no rail mark and nothing to send again.
   */
  compaction?: { id: string; text: string; at?: number };
  prompt?: {
    text: string;
    at?: number;
    /** Attached images, served from the private screenshot route. */
    images?: { src: string; name: string }[];
    /** Attached PDFs, shown as chips. */
    documents?: DocumentSummary[];
    /** Other attached files, written into the sandbox and shown as chips. */
    files?: AttachedFile[];
    /** Delivered by a schedule rather than typed: shown as a notice, not the owner's bubble. */
    scheduled?: { id: string; at: number };
    /** A wait's wake-up (CI or another session's turn), written for the model: shown as a notice of its outcome. */
    ciWait?: {
      kind: "ci" | "session_turn" | "shell_job";
      outcome: CiWaitOutcome;
      headline: string;
      trigger: string;
    };
    /** Another session's send_to_session (a worker's report, or a session's message): shown as a card linking it. */
    sessionMessage?: SessionMessage;
    /** Sent from Slack to the chief of staff: who sent it, and "DM" or the channel. */
    slack?: { name: string; place: string };
  };
  items: TurnItem[];
  answer?: { id: string; text: string };
  /** A settled turn's last successful ask_owner question, shown where an answer would be. */
  ownerQuestion?: { id: string; text: string };
  steps: number;
  startedAt?: number;
  endedAt?: number;
  running: boolean;
  /** Stopped by "Interrupt and send now" to deliver the next turn's message. */
  interrupted?: boolean;
  activity?: string;
  failure?: typeof RunFailure.Type;
  retry?: { readonly at: number; readonly error: string };
};

/** The `app.slack` entry kind (slack-chief.ts SLACK_ENTRY_KIND) and the data the label needs. */
const SLACK_ENTRY = "app.slack";

/** A notice the run left: why it could not go on (src/model-defaults.ts MODEL_NOTICE_ENTRY). */
const MODEL_NOTICE_KIND = "dolly.model-notice";

const SlackOrigin = Schema.Struct({
  userId: Schema.String,
  name: Schema.NullOr(Schema.String),
  place: Schema.String,
});

/** A screenshot-only message has no text; label it so the queue row is not blank. */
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

/** Text of a message's text blocks; an attached PDF's or file's block is a chip, not its text. */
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

/** What ask_owner returns (agent.ts's askOwner): `ok` says whether the question was accepted. */
const AskResult = Schema.Struct({ ok: Schema.Boolean, question: Schema.optional(Schema.String) });

const AskOwnerArguments = Schema.Struct({ question: Schema.String });

/** The question an ask_owner call's arguments carry, when it is one and they hold a question. */
function askedQuestion(block: { name?: string | undefined; arguments?: unknown }) {
  if (block.name !== ASK_OWNER_TOOL_NAME) return undefined;

  const input = Option.getOrUndefined(
    Schema.decodeUnknownOption(AskOwnerArguments)(block.arguments),
  );

  return input?.question.trim() || undefined;
}

/**
 * The last successful ask_owner call in a turn: its question, keyed by the step it became. A failed
 * or refused call (a spawned session answers `ok: false`) doesn't count.
 */
function lastQuestion(turn: Turn, asked: Map<string, string>) {
  for (const item of [...turn.items].reverse()) {
    if (item.kind !== "steps") continue;

    for (const step of [...item.steps].reverse()) {
      if (step.name !== ASK_OWNER_TOOL_NAME || step.status !== "done") continue;

      const result = Option.getOrUndefined(
        Schema.decodeUnknownOption(Schema.fromJsonString(AskResult))(step.output),
      );

      if (result?.ok !== true) continue;

      // The tool's result repeats what the call asked, for a window that starts after the call.
      const text = (asked.get(step.id) ?? result.question ?? "").trim();

      return text ? { id: step.id, text } : undefined;
    }
  }

  return undefined;
}

/** Groups a flat Pi transcript into prompt/response turns, folding tool calls into steps. */
export function turnsFromSnapshot(snapshot: typeof Snapshot.Type): Turn[] {
  const turns: Turn[] = [];
  const calls = new Map<string, Step>();
  // The question each ask_owner call asked, by the step it became, until its result says whether
  // it counted. The transcript's arguments are redacted like the rest of the view.
  const asked = new Map<string, string>();
  const entryTurns = new Map<number, Turn>();
  // Turns whose latest saved assistant message ended the reply (`stop`): its text is the answer
  // even while the run winds down, so it doesn't jump from the work log once the run ends.
  const replied = new Set<Turn>();
  const live = liveFromSnapshot(snapshot);

  function current(id: string) {
    const last = turns.at(-1);

    if (last) return last;

    const turn: Turn = { id, items: [], steps: 0, running: false };
    turns.push(turn);

    return turn;
  }

  // A group is keyed by its first tool call, which keeps the same id while a
  // message streams live and after it is saved, so the UI never remounts it.
  // Set by hidden live text: the next step starts a new group, as it will once the text is saved.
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
      // An interrupting message's delivery note is for the model; the owner sees their words.
      const text = stripInterruptNote(raw);
      const previous = turns.at(-1);

      // The turn it cut short didn't finish or fail: the owner stopped it to send this.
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
          // Backticks mark ids for the model; the notice shows them as plain text.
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

    // System/context entries are model input, not an assistant response.
    if (message.role !== "assistant" && message.role !== "toolResult") return;
    const turn = current(id);
    touch(turn, message.timestamp);

    // Pi treats a reply cut off at the output limit as finished too.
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

    // The same predicate the turn index uses: an odd entry stays the owner's message in both.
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

    // A Slack message to the chief: labelled with its sender and place, shown without its header.
    if (slack && turn?.prompt && turn.id === `${entry.id}-0`) {
      turn.prompt.slack = { name: slack.name ?? slack.userId, place: slack.place };
      turn.prompt.text = slackMessageBody(turn.prompt.text);
    }

    if (turn) entryTurns.set(entry.id, turn);
  }

  // The in-flight message's text is not shown until it is saved, so replies appear in one
  // piece instead of streaming in and shifting the layout; its tool calls still show as they start.
  const generating = live?.generation?.message;

  // Its text still splits step groups, so live tools land in the groups they will have once saved.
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

    // A settled turn whose last tool call left no reply still leaves the owner the question it
    // asked: not a stopped or failed turn, and never instead of a reply that is already there.
    // Only the newest turn: a stop lives in the live run failure, which the next prompt clears, so
    // an older stopped turn can't be told from one that ended after its call.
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
  /** The owner opened the session showing attention from this time: up to it is seen. */
  seen?: number;
  /** A session's new title, as the owner typed it; the server trims and checks it. */
  title?: string;
  content?: string;
  /** The issue tracker's writes: a status move, a description, the comment a move may need. */
  status?: string;
  description?: string | null;
  comment?: string;
  /** A tracker comment's body; the API calls it `text`. */
  text?: string;
  /** A linked pull request's number. */
  number?: number;
  /** A project's code, and a rename's new code. */
  code?: string;
  newCode?: string;
  /** The epic an issue belongs to; null takes it out of one. */
  epic?: number | null;
  /**
   * A message's own idempotency key, and on `POST /sessions` the start's: a retried request that
   * carries the same one is the same turn, or the same session, never a second one.
   */
  requestId?: string;
  /** When a scheduled message is sent, as ISO 8601. */
  at?: string;
  images?: readonly { mimeType: string; data: string; name?: string }[];
  /** Attached PDFs, sent to the model as the files themselves. */
  documents?: readonly { name: string; mimeType: string; pages: number; data: string }[];
  /** Other files, written into the session's sandbox for the agent to read. */
  files?: readonly { name: string; data: string }[];
  /** While a run works: join it at its next step instead of queueing for the next turn. */
  steer?: boolean;
  /** Start a new session as an orchestrator, listed under the chief of staff. */
  orchestrator?: boolean;
  /** The sidebar's section of workspaces the chief of staff started is open (preferences). */
  chiefWorkspacesOpen?: boolean;
  /** The queued follow-ups' submission IDs, in their new order. */
  order?: readonly number[];
  model?: string | null;
  /** An OpenCode Console API key, saved after OpenCode Go accepts it. */
  key?: string;
  thinkingLevel?: string | null;
  speed?: Speed | null;
  autoFallback?: boolean | null;
  /** What an orchestrator's new workers start on; `null` clears one back to Inherit. */
  workerModel?: string | null;
  workerThinkingLevel?: string | null;
  workerSpeed?: Speed | null;
  workerAutoFallback?: boolean | null;
  /** The worker fallback: what new workers run on when their worker model can't run; `null` clears it. */
  workerFallbackModel?: string | null;
  workerFallbackThinkingLevel?: string | null;
  workerFallbackSpeed?: Speed | null;
  /** A session's repository; `null` clears an automation's. */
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
  /** An MCP server's transport, or how Claude requests go out. */
  transport?: "http" | ClaudeTransport;
  headers?: Record<string, string>;
  /** Automations (lib/automations.ts); `null` clears a field. */
  prompt?: string;
  schedule?: string | null;
  timeZone?: string | null;
  runAt?: string | null;
  /** The event an automation runs on instead of a schedule; `null` clears it. */
  event?: "pull_request" | null;
  readOnly?: boolean;
  mcpServers?: readonly string[];
  /** An automation's access as the editor saw it; the save is refused if it has changed. */
  accessWas?: {
    readOnly: boolean;
    mcpServers: readonly string[];
    repository: string | null;
    ref: string | null;
  };
  /** An automation's webhook URL: give one, revoke it, or replace its secret. */
  webhook?: boolean | "rotate";
};

export const DefaultModel = Schema.Struct({
  /** The owner's saved choice; `null` means the built-in default. */
  model: Schema.NullOr(Schema.String),
  /** What a new session without a model would use right now. */
  effective: Schema.String,
  /** Effort, speed and auto-fallback new sessions start with. */
  thinkingLevel: Schema.String,
  speed: Schema.Literals(SPEEDS),
  autoFallback: Schema.Boolean,
  /** The ChatGPT login is on a plan that serves Ultrafast (Pro). */
  ultrafastAvailable: Schema.Boolean,
  /** Whether the saved default can run now; false while its subscription is not connected. */
  usable: Schema.Boolean,
  /** The fallback a session moves onto when its own model can't run, with the effort and speed saved with it. */
  fallback: Schema.Struct({
    model: Schema.NullOr(Schema.String),
    thinkingLevel: Schema.NullOr(Schema.String),
    speed: Schema.NullOr(Schema.Literals(SPEEDS)),
    usable: Schema.Boolean,
  }),
});

export type DefaultModel = typeof DefaultModel.Type;

/** A change to the defaults for new sessions; `null` restores one built-in default. */
export type DefaultModelChange = {
  model?: string | null;
  thinkingLevel?: string | null;
  speed?: Speed | null;
  autoFallback?: boolean | null;
  fallbackModel?: string | null;
  fallbackThinkingLevel?: string | null;
  fallbackSpeed?: Speed | null;
};

/** Reads the defaults for new sessions, or saves a change to them. */
export async function defaultModel(change?: DefaultModelChange) {
  const text =
    change === undefined
      ? await request("/settings/model")
      : await request("/settings/model", change, undefined, "PUT");

  return Schema.decodeUnknownSync(Schema.fromJsonString(DefaultModel))(text);
}

export const ChiefSettings = Schema.Struct({ name: Schema.String });

/** Reads, or with a name renames, the chief of staff: the sidebar's standing session. */
export async function chiefSettings(name?: string) {
  const text =
    name === undefined
      ? await request("/settings/chief")
      : await request("/settings/chief", { name }, undefined, "PUT");

  return Schema.decodeUnknownSync(Schema.fromJsonString(ChiefSettings))(text);
}

/** The owner's interface preferences, saved on the server so they follow the owner across browsers. */
export const Preferences = Schema.Struct({
  /** Whether the sidebar's section of workspaces the chief of staff started is expanded. */
  chiefWorkspacesOpen: Schema.Boolean,
  /** Retired: sending while the agent works always steers it, whatever is saved here. */
  busySend: Schema.Literals(["steer", "queue"]),
});

export type Preferences = typeof Preferences.Type;

/** Reads the owner's preferences, or saves a change to some of them and returns them all. */
export async function preferences(change?: Partial<Preferences>) {
  const text =
    change === undefined
      ? await request("/settings/preferences")
      : await request("/settings/preferences", change, undefined, "PUT");

  return Schema.decodeUnknownSync(Schema.fromJsonString(Preferences))(text);
}

/** How Claude requests go out: straight from the Worker, or through the real Claude Code. */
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

/** One Go model the account may use, as the Worker describes it (model-capabilities.ts). */
export const GoModel = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  efforts: Schema.Array(Effort),
  tier: Schema.Number,
  cost: Schema.Struct({ input: Schema.Number, output: Schema.Number }),
  keepsFiles: Schema.Boolean,
});

/**
 * Whether an OpenCode Go API key is saved and, if so, the models it may use: the account's own
 * list (`live`), or DeepSeek alone while Dolly has none (`fallback`), with the last read's error.
 */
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

/** Reads the account's Go model list now and answers with the new status. */
export async function refreshOpenCodeGoModels() {
  return Schema.decodeUnknownSync(Schema.fromJsonString(OpenCodeGoStatus))(
    await request("/auth/opencode-go/models", {}),
  );
}

/** Saves how Claude requests go out; the next request of every session uses it. */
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

/** Reads, starts (POST) or cancels and signs out of (DELETE) Sign in with ChatGPT. */
export async function chatgptLogin(method: "GET" | "POST" | "DELETE" = "GET") {
  const text = await request("/auth/chatgpt", undefined, undefined, method);

  return Schema.decodeUnknownSync(Schema.fromJsonString(ChatGPTStatus))(text);
}

/** Finishes sign-in with the address ChatGPT redirected the browser to. */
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
  /**
   * The build answering (src/build.ts): `null` or absent when the build cannot name itself, and
   * absent on a server older than the build stamp.
   */
  build: Schema.optional(Schema.NullOr(Schema.String)),
  /**
   * This sign-in's sid: the string for the browser asking, `null` when it is signed out, and absent
   * on a server older than the devices list.
   */
  sid: Schema.optional(Schema.NullOr(Schema.String)),
  /**
   * The 200 a revoked sign-in gets (src/index.ts): the same `error` and `code` as the API's 401
   * (src/auth-contract.ts). A plain signed-out answer carries neither.
   */
  error: Schema.optional(Schema.String),
  code: Schema.optional(Schema.String),
});

export type AuthState = typeof AuthState.Type;

/** Up to one page of transcript entries at or before `through`, oldest first. */
export async function historyPage(session: string, through: number, signal?: AbortSignal) {
  return Schema.decodeUnknownSync(Schema.fromJsonString(HistoryPage))(
    await request(
      `/sessions/${encodeURIComponent(session)}/history?through=${through}`,
      undefined,
      signal,
    ),
  );
}

/** Every prompt at or before `through`, oldest first: the rail's marks for turns not yet loaded. */
export async function promptIndex(session: string, through: number, signal?: AbortSignal) {
  return Schema.decodeUnknownSync(Schema.fromJsonString(PromptIndex))(
    await request(
      `/sessions/${encodeURIComponent(session)}/prompts?through=${through}`,
      undefined,
      signal,
    ),
  ).prompts;
}

/**
 * Whether a GitHub App exists, whether dolly has an owner, and who this browser is signed in as.
 * The answer also names the build on the server and this sign-in's sid, which an older server
 * leaves out.
 */
export async function authState() {
  const state = Schema.decodeUnknownSync(Schema.fromJsonString(AuthState))(await request("/auth"));
  // The header says the same thing; an answer is read as a whole so a proxy that drops the header
  // still reports the deploy.
  reportBuild(state.build);

  return state;
}

/**
 * The browsers signed in to dolly, this one included. A server older than the list answers 404, and
 * one that cannot reach its records answers 502 (src/auth-contract.ts's route).
 */
const AuthDeviceBody = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  country: Schema.NullOr(Schema.String),
  createdAt: Schema.Number,
  lastUsedAt: Schema.Number,
  adopted: Schema.Boolean,
  current: Schema.Boolean,
});

const AuthDeviceListBody = Schema.Struct({ devices: Schema.Array(AuthDeviceBody) });

/** The contract's device route without the `/api` prefix `request` adds to every path. */
const DEVICES = AUTH_DEVICES_PATH.replace(/^\/api/, "");

/** Every browser signed in to dolly; the shape `src/auth-contract.ts` names as AuthDeviceList. */
export async function authDevices(signal?: AbortSignal): Promise<AuthDeviceList> {
  return Schema.decodeUnknownSync(Schema.fromJsonString(AuthDeviceListBody))(
    await request(DEVICES, undefined, signal),
  );
}

/** Signs one browser out by its sid: an unknown id answers 404, an unreachable server 502. */
export async function signOutDevice(id: string) {
  await request(`${DEVICES}/${encodeURIComponent(id)}`, undefined, undefined, "DELETE");
}

/** Signs every browser out, this one included. */
export async function signOutEverywhere() {
  await request(DEVICES, undefined, undefined, "DELETE");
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

/** Starts (POST) or checks (GET) this browser's GitHub device sign-in. */
export async function githubSignIn(method: "GET" | "POST" = "GET") {
  const text = await request("/auth/github", undefined, undefined, method);

  return Schema.decodeUnknownSync(Schema.fromJsonString(GitHubSignIn))(text);
}

/**
 * Whether a failure is the one a revoked sign-in gets: a 401 carrying `code: "session_revoked"`
 * (src/auth-contract.ts). Every other 401 — an older server's, a request with no sign-in — is a
 * refusal the page already handles, so this is the only one that changes what the page shows.
 */
export function sessionRevoked(cause: Error) {
  return (
    cause instanceof RequestError &&
    cause.status === 401 &&
    cause.code === SIGNED_OUT_ELSEWHERE.code
  );
}

/**
 * Whether a `/api/auth` answer is the one a sign-in revoked somewhere else gets: the contract's
 * code on an answer with no user. A plain signed-out answer — an older server's, or one with no
 * sign-in at all — carries no code, and must stay a plain gate.
 */
export function authRevoked(state: AuthState) {
  return state.user === null && state.code === SIGNED_OUT_ELSEWHERE.code;
}

/** A failed API call, keeping the HTTP status so callers can tell a refusal from an outage. */
export class RequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The refusal's machine-readable reason, when the answer carries one (`session_revoked`). */
    readonly code?: string,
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

  // Every answer carries the build that served it (src/auth-contract.ts): a value that differs
  // from the one this page loaded is a deploy, and the page offers a reload.
  reportBuild(response.headers.get(BUILD_HEADER));

  const text = await response.text();

  if (response.ok && !response.headers.get("content-type")?.includes("application/json")) {
    throw new Error("The API did not return JSON. Check that /api routes to the dolly Worker.");
  }

  if (!response.ok) {
    const failure = Option.getOrNull(
      Schema.decodeUnknownOption(
        Schema.fromJsonString(
          Schema.Union([
            Schema.Struct({ error: Schema.String, code: Schema.optional(Schema.String) }),
            Schema.Struct({ message: Schema.String, code: Schema.optional(Schema.String) }),
          ]),
        ),
      )(text),
    );

    const message = failure && ("error" in failure ? failure.error : failure.message);
    const code = failure?.code;

    const error = new RequestError(
      message ?? `Request failed (${response.status}). Check your connection.`,
      response.status,
      code,
    );

    // Noted here because every request can be the one that finds this browser's sign-in revoked.
    if (sessionRevoked(error)) reportSignedOut();

    throw error;
  }

  return text;
}

export type SessionScope = "active" | "archived" | "reviews" | "pinned" | "all";

/**
 * The Worker's 409 for a per-session route a session hosted by its own object cannot answer yet
 * (`SESSION_NOT_HOME` in src/session-home.ts): the session's transcript, prompts and messages work,
 * but that one panel is not available for it until the route moves. Spelled here because that module
 * is written against Durable Object types the web build does not load; keep the two in step.
 */
export const SESSION_UNAVAILABLE = "Not available for this session yet";

export type SessionCounts = { active: number; archived: number; reviews: number; all: number };

/** The list plus the server version it describes, or a 304 that leaves the held list untouched. */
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

/** A single row for a deep link into a scope that has not been loaded yet. */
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

/** Older clients used zero for a list with no parseable ETag. It never identifies a body. */
export function isListVersion(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0;
}

/** The list route's ETag. The browser only sends it when it holds a cached list for this scope. */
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

/**
 * The browser cache is written by this app, so it does not need the full Effect Schema decode on
 * every mount (thousands of rows cost tens of milliseconds before the first paint). Reject a
 * malformed cache as a whole, as the schema decoder did, and keep the fields the sidebar reads.
 */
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

    // Strip fields this version doesn't know, as the schema decoder did: an old cache must not
    // smuggle a token or another stale shape into the app.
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

/** A successful parse of the entire envelope (including every row) is required for a validator. */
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

/** Subscription limits per provider; `refresh` asks each provider for current numbers. */
export async function usage(refresh = false) {
  return Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ providers: Schema.Array(UsageReport) })),
  )(await request(refresh ? "/usage?refresh=1" : "/usage")).providers;
}
