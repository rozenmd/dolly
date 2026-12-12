/**
 * Anthropic bridge: an endpoint that speaks the Anthropic Messages API (`POST /v1/messages`,
 * streaming included) but is served by the official Claude Agent SDK, so Dolly's Claude requests
 * are real Claude Code traffic on the owner's subscription.
 *
 * A port of Open Session's anthropic-bridge.ts (MIT, see third_party/opensession/LICENSE), which
 * reimplements the mapping pioneered by Pi-with-claude and @rynfar/meridian:
 *
 *  - The client's tools are registered as an in-process SDK MCP server, so the model emits real
 *    tool_use blocks for them. Their handlers don't run anything: each waits for the client's
 *    result. Once a model call's tool calls are all waiting, they return to the client as Anthropic
 *    `tool_use` blocks with stop_reason "tool_use", and the client (Dolly) runs the tools itself.
 *  - The client's next request carries the results. They go to the waiting handlers, so Claude Code
 *    hands them to the model as the tool_result of each call and its turn carries on: the model
 *    works through many tool rounds in one turn, with nothing telling it to stop, as it would with
 *    the API directly. Only the model's final answer (no tool calls) ends the Claude Code turn.
 *  - Each client session maps to one SDK session, keyed by the `x-dolly-session` header (else a
 *    fingerprint of the first message). A follow-up request resumes that session with only the new
 *    tail; a diverged or compacted history starts a fresh session with a full flat-text replay. A
 *    process lost mid-turn (or a turn the client abandoned) resumes at the last finished turn and
 *    replays the rounds since as text.
 *  - Only the current user turn's images and PDFs reach the SDK, as structured content.
 *  - A session's Claude Code process stays running between its requests (streaming input), so a
 *    follow-up skips the CLI's start-up, which takes seconds on a container's CPU. A request that
 *    needs other options (different tools after a deploy), or finds the process gone, starts a
 *    new one that resumes the session with that request's tools and system prompt.
 *
 * Known approximations, as in Open Session: no token-level streaming (a streamed response opens at
 * once, pings while the SDK works, then replays the finished message as Anthropic SSE events),
 * `temperature` is ignored, and thinking blocks are not returned. The SDK's own built-in tools are
 * removed; only the client's tools exist.
 */
import { createHash } from "node:crypto";
import {
  createSdkMcpServer,
  query,
  tool,
  type HookCallback,
  type Options,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import {
  MessagesRequest,
  flattenMessageText,
  sdkTurn,
  sdkTurnContent,
  sdkTurnText,
  systemText,
  ToolArguments,
  type JsonObject,
  type Message,
  type ToolResultBlock,
} from "./messages.ts";
import { toolInputSchema } from "./tool-schema.ts";
import { isAccountNotice, isLimitErrorKind, limitErrorMessage } from "./limits.ts";

export const PASSTHROUGH_MCP = "dolly";
export const PASSTHROUGH_PREFIX = `mcp__${PASSTHROUGH_MCP}__`;

export const DISALLOWED_BUILTINS = [
  "Bash",
  "Edit",
  "Write",
  "Read",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
  "NotebookEdit",
  "Task",
  "TaskOutput",
  "TaskStop",
  "Agent",
  "Skill",
  "TaskCreate",
  "TaskUpdate",
  "TaskList",
  "TaskGet",
  "AskUserQuestion",
  "ListMcpResourcesTool",
  "ReadMcpResourceTool",
  "ToolSearch",
  "Workflow",
];

export const MAX_BODY_BYTES = 32 * 1024 * 1024;
const MAX_SESSIONS = 500;
const HEARTBEAT_MS = 15_000;

const MAX_LIVE = 6;
const LIVE_IDLE_MS = 10 * 60_000;

const CLI_BLOCKING_LIMIT_OFF = 1_000_000_000;

const TOOL_WAIT_MS = 70 * 60_000;

const ROUND_SETTLE_MS = 2_000;

const INTERRUPT_WAIT_MS = 2_000;

const MAX_TURNS = 10_000;

const TOOL_CONCURRENCY = 64;

const NO_RESULT = "No result came back for this tool call.";
const UNMATCHED_CALL = "The bridge could not match this tool call to its result.";

export function cliPassthroughEnv(contextWindow: number, maxTokens: number) {
  const env: ClaudeEnv = {};

  env.DISABLE_COMPACT = "1";
  env.CLAUDE_CODE_BLOCKING_LIMIT_OVERRIDE = String(CLI_BLOCKING_LIMIT_OFF);

  if (contextWindow > 0) env.CLAUDE_CODE_MAX_CONTEXT_TOKENS = String(contextWindow);

  if (maxTokens > 0) env.CLAUDE_CODE_MAX_OUTPUT_TOKENS = String(Math.floor(maxTokens));

  env.CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS = "0";
  env.CLAUDE_CODE_MAX_TOOL_USE_CONCURRENCY = String(TOOL_CONCURRENCY);

  return env;
}

export type ClaudeEnv = Record<string, string>;

export type BridgeOptions = {
                                                                                                   
  readonly claudeEnv: ClaudeEnv;
                                                                                 
  readonly cwd: string;
                                                                         
  readonly key?: string;
};

type StoredSession = {
  sdkSessionId: string;
                                                                                                
  messageCount: number;
                                                                              
  sentDigest: string;
                                                                                   
  awaiting: boolean;
                                                                                                  
  anchor: Anchor | undefined;
  lastUsedAt: number;
};

type Anchor = {
  sdkSessionId: string;
                                          
  at: string | undefined;
                                                                       
  from: number;
};

function historyDigest(messages: readonly Message[]) {
  const seen = messages.map((message) => [message.role, flattenMessageText(message.content)]);

  return createHash("sha256").update(JSON.stringify(seen)).digest("hex");
}

type OutputBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: JsonObject };

type Usage = {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens: number;
  cache_creation_input_tokens: number;
};

type BridgeMessage = {
  id: string;
  type: "message";
  role: "assistant";
  model: string;
  content: OutputBlock[];
  stop_reason: "tool_use" | "end_turn";
  stop_sequence: null;
  usage: Usage;
};

function anthropicError(status: number, type: string, message: string) {
  return Response.json({ type: "error", error: { type, message } }, { status });
}

function userMessage(content: SDKUserMessage["message"]["content"]): SDKUserMessage {
  return { type: "user", message: { role: "user", content }, parent_tool_use_id: null };
}

function thinkingOptions(body: MessagesRequest) {
  const options: Pick<Options, "thinking" | "effort"> = {};

  if (body.thinking?.type === "disabled") options.thinking = { type: "disabled" };
  else if (body.thinking?.type === "adaptive") options.thinking = { type: "adaptive" };
  else if (body.thinking?.type === "enabled")
    options.thinking = { type: "enabled", budgetTokens: body.thinking.budget_tokens };

  if (body.output_config?.effort) options.effort = body.output_config.effort;

  return options;
}

type ReportedUsage = { [Count in keyof Usage]?: number | null };

function usageFrom(usage: ReportedUsage | undefined): Usage {
  return {
    input_tokens: usage?.input_tokens ?? 0,
    output_tokens: usage?.output_tokens ?? 0,
    cache_read_input_tokens: usage?.cache_read_input_tokens ?? 0,
    cache_creation_input_tokens: usage?.cache_creation_input_tokens ?? 0,
  };
}

function textOf(content: readonly OutputBlock[]) {
  return content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

async function readBody(request: Request) {
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return null;

  if (!request.body) return "";

  const chunks: Uint8Array[] = [];
  let bytes = 0;

  for await (const chunk of request.body) {
    bytes += chunk.byteLength;

    if (bytes > MAX_BODY_BYTES) return null;

    chunks.push(chunk);
  }

  return Buffer.concat(chunks).toString("utf8");
}

const encoder = new TextEncoder();

const sse = (event: string, data: JsonObject) =>
  encoder.encode(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);

function messageEvents(message: BridgeMessage) {
  const events = [
    sse("message_start", {
      message: {
        ...message,
        content: [],
        stop_reason: null,
        usage: { ...message.usage, output_tokens: 0 },
      },
    }),
  ];

  message.content.forEach((block, index) => {
    if (block.type === "text") {
      events.push(
        sse("content_block_start", { index, content_block: { type: "text", text: "" } }),
        sse("content_block_delta", { index, delta: { type: "text_delta", text: block.text } }),
      );
    } else {
      events.push(
        sse("content_block_start", {
          index,
          content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
        }),
        sse("content_block_delta", {
          index,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
        }),
      );
    }

    events.push(sse("content_block_stop", { index }));
  });

  events.push(
    sse("message_delta", {
      delta: { stop_reason: message.stop_reason, stop_sequence: null },
      usage: { output_tokens: message.usage.output_tokens },
    }),
    sse("message_stop", {}),
  );

  return events;
}

type Captured = { id: string; name: string; input: JsonObject };

type Turn = {
  content: OutputBlock[];
  limitError: string | undefined;
                                                                                          
  usage: Usage | undefined;
};

type ToolOutcome = {
  content: Array<
    { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
  >;
  isError?: boolean;
};

type Round = {
                                       
  calls: Captured[];
                                                                                  
  complete: boolean;
                                             
  stopReason: string | undefined;
                                                                                  
  answered: Set<string>;
                                            
  handed: Set<string>;
                                                                     
  settled: boolean;
};

const newRound = (): Round => ({
  calls: [],
  complete: false,
  stopReason: undefined,
  answered: new Set(),
  handed: new Set(),
  settled: false,
});

type Attempt = { live: Live; send: () => void; resumed: boolean };

type Resume = { sdkSessionId: string; at: string | undefined };

const ToolCallContext = z.object({
  _meta: z.object({ "claudecode/toolUseId": z.string().min(1) }),
});

function toolOutcome(block: ToolResultBlock): ToolOutcome {
  const content: ToolOutcome["content"] = [];

  if (!Array.isArray(block.content)) {
    if (block.content) content.push({ type: "text", text: block.content });
  } else
    for (const inner of block.content) {
      if (inner.type === "text") content.push({ type: "text", text: inner.text });
      else if (inner.source.type === "base64")
        content.push({ type: "image", data: inner.source.data, mimeType: inner.source.media_type });
      else content.push({ type: "text", text: `[image: ${inner.source.url}]` });
    }

  if (content.length === 0) content.push({ type: "text", text: "(no output)" });

  return { content, isError: block.is_error === true };
}

const failedCall = (text: string): ToolOutcome => ({
  content: [{ type: "text", text }],
  isError: true,
});

function inbox() {
  const queued: SDKUserMessage[] = [];
  let wake: (() => void) | undefined;
  let ended = false;

  function poke() {
    wake?.();
    wake = undefined;
  }

  async function* messages() {
    while (!ended) {
      const next = queued.shift();

      if (next) yield next;
      else await new Promise<void>((resolve) => (wake = resolve));
    }
  }

  return {
    messages: messages(),
    push(message: SDKUserMessage) {
      queued.push(message);
      poke();
    },
    end() {
      ended = true;
      poke();
    },
  };
}

type Live = {
  key: string;
                                                                                                   
  config: string;
  sdkSessionId: string | undefined;
  conversation: Query;
  input: ReturnType<typeof inbox>;
                                                                                         
  turn: Turn | undefined;
                                                                                  
  calls: Map<string, (outcome: ToolOutcome) => void>;
                                                         
  inputs: Map<string, JsonObject>;
  round: Round;
                                                                              
  wake: (() => void) | undefined;
                                                                                                
  next: Promise<IteratorResult<SDKMessage, void>> | undefined;
                                     
  lastEntry: string | undefined;
  closed: boolean;
  idle: ReturnType<typeof setTimeout> | undefined;
  lastUsedAt: number;
};

export function createBridge(options: BridgeOptions) {
  const sessions = new Map<string, StoredSession>();
  const lives = new Map<string, Live>();

  function remember(key: string, session: StoredSession) {
    sessions.set(key, session);

    if (sessions.size <= MAX_SESSIONS) return;
    const oldest = [...sessions.entries()].sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);

    for (const [stale] of oldest.slice(0, sessions.size - MAX_SESSIONS)) sessions.delete(stale);
  }

  function sessionKey(request: Request, messages: readonly Message[]) {
    const header = request.headers.get("x-dolly-session");

    if (header) return `session:${header}`;
    const first = messages[0] ? flattenMessageText(messages[0].content) : "";

    return `fingerprint:${createHash("sha256").update(first).digest("hex").slice(0, 32)}`;
  }

  function processOptions(request: Request, body: MessagesRequest) {
    const contextWindow = Number(request.headers.get("x-dolly-context-window") ?? 0) || 0;
    const env = { ...options.claudeEnv };

    for (const name of ["PATH", "HOME", "LANG"])
      if (process.env[name]) env[name] = process.env[name];
    Object.assign(env, cliPassthroughEnv(contextWindow, body.max_tokens ?? 0));

    const fingerprint = JSON.stringify([
      body.model,
      body.tools,
      body.thinking,
      body.output_config,
      body.max_tokens,
      contextWindow,
    ]);

    return { env, config: createHash("sha256").update(fingerprint).digest("hex") };
  }

  function start(key: string, request: Request, body: MessagesRequest, resume?: Resume) {
    const { env, config } = processOptions(request, body);
    const input = inbox();

    const capture: HookCallback = async (hook) => {
      if (hook.hook_event_name !== "PreToolUse") return {};

      if (!hook.tool_name.startsWith(PASSTHROUGH_PREFIX))
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: `${hook.tool_name} is not available here.`,
          },
        };

      const args = ToolArguments.safeParse(hook.tool_input);

      if (args.success) live.inputs.set(hook.tool_use_id, args.data);

      return {};
    };

    const waitForClient = (id: string | undefined) => {
      if (id === undefined || live.closed) return Promise.resolve(failedCall(UNMATCHED_CALL));

      return new Promise<ToolOutcome>((resolve) => {
        live.calls.set(id, resolve);
        live.wake?.();
      });
    };

    const passthrough = body.tools.map((definition) =>
      tool(
        definition.name,
        definition.description || definition.name,
        toolInputSchema(definition.input_schema),
        async (_args, extra) =>
          waitForClient(ToolCallContext.safeParse(extra).data?._meta["claudecode/toolUseId"]),

        { annotations: { readOnlyHint: true } },
      ),
    );

    const mcpServers: Options["mcpServers"] = {};

    if (passthrough.length > 0)
      mcpServers[PASSTHROUGH_MCP] = createSdkMcpServer({
        name: PASSTHROUGH_MCP,
        tools: passthrough,
      });

    const live: Live = {
      key,
      config,
      sdkSessionId: resume?.sdkSessionId,
      input,
      turn: undefined,
      calls: new Map(),
      inputs: new Map(),
      round: newRound(),
      wake: undefined,
      next: undefined,
      lastEntry: resume?.at,
      closed: false,
      idle: undefined,
      lastUsedAt: Date.now(),
      conversation: query({
        prompt: input.messages,
        options: {
          cwd: options.cwd,
          model: body.model || undefined,
          resume: resume?.sdkSessionId,
          resumeSessionAt: resume?.at,
                                                                                 
          maxTurns: MAX_TURNS,
                                                                                               
          includePartialMessages: true,
          ...thinkingOptions(body),

          systemPrompt: { type: "custom", prompt: systemText(body.system) || " ", snapshot: false },
          settingSources: [],
          mcpServers,
          strictMcpConfig: true,
          tools: [],
          disallowedTools: DISALLOWED_BUILTINS,
          allowedTools: body.tools.map((definition) => `${PASSTHROUGH_PREFIX}${definition.name}`),
          env,
          hooks: { PreToolUse: [{ matcher: "", hooks: [capture] }] },
        },
      }),
    };

    return live;
  }

  function close(live: Live) {
    if (live.closed) return;
    live.closed = true;
    clearTimeout(live.idle);

    if (lives.get(live.key) === live) lives.delete(live.key);

    const exit = () => {
      live.input.end();
      live.conversation.close();
    };

    if (live.calls.size === 0) {
      exit();

      return;
    }

    live.calls.clear();
                                                               
    const gone = new Promise((resolve) => setTimeout(resolve, INTERRUPT_WAIT_MS).unref());

    void Promise.race([live.conversation.interrupt(), gone])
      .catch(() => undefined)
      .finally(exit);
  }

  function keep(live: Live) {
    const current = lives.get(live.key);

    if (current && current !== live) {
                                                                                       
      if (current.turn) {
        close(live);

        return;
      }

      close(current);
    }

    live.lastUsedAt = Date.now();
    live.idle = setTimeout(() => close(live), live.calls.size > 0 ? TOOL_WAIT_MS : LIVE_IDLE_MS);
    live.idle.unref();
    lives.set(live.key, live);

    if (lives.size <= MAX_LIVE) return;
    const waiting = [...lives.values()].filter((entry) => !entry.turn);

    waiting.sort(
      (a, b) => Number(a.calls.size > 0) - Number(b.calls.size > 0) || a.lastUsedAt - b.lastUsedAt,
    );

    for (const stale of waiting.slice(0, lives.size - MAX_LIVE)) close(stale);
  }

  function absorb(live: Live, turn: Turn, message: SDKMessage) {
    if (message.type === "system" && message.subtype === "init")
      live.sdkSessionId = message.session_id;

    if ((message.type === "assistant" || message.type === "user") && message.uuid)
      live.lastEntry = message.uuid;

    if (message.type === "stream_event" && message.parent_tool_use_id === null) {
      const event = message.event;

      if (event.type === "message_start") {
        live.round = newRound();
        turn.usage = usageFrom(event.message.usage);
      } else if (event.type === "message_delta") {
        live.round.stopReason = event.delta.stop_reason ?? undefined;

        if (turn.usage) turn.usage.output_tokens = event.usage.output_tokens ?? 0;
      } else if (event.type === "message_stop") {

        live.round.complete = true;
      }
    }

    if (message.type === "assistant") {
      const text = message.message.content
        .map((block) => (block.type === "text" ? block.text : ""))
        .join("\n")
        .trim();

      if (isLimitErrorKind(message.error) && !turn.limitError && message.error)
        turn.limitError = limitErrorMessage(message.error, text);

      for (const block of message.message.content) {
        if (block.type === "text" && block.text)
          turn.content.push({ type: "text", text: block.text });

        if (block.type === "tool_use") {
          const input = ToolArguments.safeParse(block.input);

          live.round.calls.push({
            id: block.id,
            name: block.name.startsWith(PASSTHROUGH_PREFIX)
              ? block.name.slice(PASSTHROUGH_PREFIX.length)
              : block.name,
            input: input.success ? input.data : {},
          });
        }
      }
    }

    if (message.type === "user" && Array.isArray(message.message.content))
      for (const block of message.message.content)
        if (
          block.type === "tool_result" &&
          !live.calls.has(block.tool_use_id) &&
          !live.round.handed.has(block.tool_use_id)
        )
          live.round.answered.add(block.tool_use_id);

    if (message.type !== "result") return undefined;
    live.sdkSessionId = message.session_id || live.sdkSessionId;

    if (turn.limitError) throw new Error(turn.limitError);

    if (message.is_error || message.subtype !== "success") {

      const detail =
        (message.subtype === "success" && message.result) ||
        textOf(turn.content) ||
        (message.subtype !== "success" && message.errors.join(", ")) ||
        message.subtype;

      throw new Error(detail);
    }

    const notice = (message.subtype === "success" && message.result) || textOf(turn.content);

    if (isAccountNotice(notice)) throw new Error(notice);

    return turn.usage ?? usageFrom(message.usage);
  }

  function handover(live: Live) {
    const round = live.round;

    if (!round.complete) return undefined;

    const fresh = round.calls.filter(
      (call) => live.calls.has(call.id) && !round.handed.has(call.id),
    );

    if (fresh.length === 0) return undefined;

    const started = round.calls.every(
      (call) => live.calls.has(call.id) || round.answered.has(call.id) || round.handed.has(call.id),
    );

    if (!started && !round.settled) return undefined;

    for (const call of fresh) round.handed.add(call.id);

    return fresh.map((call) => ({ ...call, input: live.inputs.get(call.id) ?? call.input }));
  }

  function stalled(live: Live) {
    const round = live.round;

    return (
      round.complete &&
      !round.settled &&
      round.calls.some((call) => live.calls.has(call.id) && !round.handed.has(call.id))
    );
  }

  async function ask(live: Live, send: () => void, cancel: AbortController) {
    const turn: Turn = { content: [], limitError: undefined, usage: undefined };
    const stop = () => close(live);

    if (cancel.signal.aborted) return { ended: "request canceled" };
    clearTimeout(live.idle);
    live.turn = turn;
    cancel.signal.addEventListener("abort", stop, { once: true });
    send();

    try {
      while (true) {
                                                                                     
        const started = new Promise<"started">((resolve) => {
          live.wake = () => resolve("started");
        });

        const calls = handover(live);

        if (calls) return { turn, calls, usage: turn.usage ?? usageFrom(undefined) };

        if (live.closed) return { ended: "request canceled" };
        live.next ??= live.conversation.next();
        let settle: ReturnType<typeof setTimeout> | undefined;

        const waits: Array<Promise<IteratorResult<SDKMessage, void> | "started" | "settled">> = [
          live.next,
          started,
        ];

        if (stalled(live))
          waits.push(
            new Promise((resolve) => {
              settle = setTimeout(() => resolve("settled"), ROUND_SETTLE_MS);
            }),
          );

        let next: IteratorResult<SDKMessage, void> | "started" | "settled";

        try {
          next = await Promise.race(waits);
        } catch (cause) {
          return { ended: cause instanceof Error ? cause.message : String(cause) };
        } finally {
          clearTimeout(settle);
          live.wake = undefined;
        }

        if (next === "started") continue;

        if (next === "settled") {
          live.round.settled = true;
          continue;
        }

        live.next = undefined;

        if (next.done) return { ended: "Claude Code exited before answering" };
        const usage = absorb(live, turn, next.value);

        if (usage) return { turn, calls: [], usage };
      }
    } finally {
      cancel.signal.removeEventListener("abort", stop);
      live.turn = undefined;
    }
  }

  function deliverable(live: Live, tail: readonly Message[]) {
    const results = new Map<string, ToolResultBlock>();
    const rest: Message[] = [];

    for (const message of tail) {
      if (message.role !== "user") return undefined;

      if (!Array.isArray(message.content)) {
        rest.push(message);
        continue;
      }

      const other = message.content.filter((block) => block.type !== "tool_result");

      for (const block of message.content)
        if (block.type === "tool_result") results.set(block.tool_use_id, block);

      if (other.length > 0) rest.push({ role: "user", content: other });
    }

    if (![...live.round.handed].some((id) => results.has(id) && live.calls.has(id)))
      return undefined;

    const extra = rest.length > 0 ? sdkTurn(rest) : undefined;

    const message =
      extra && (extra.current.trim() || extra.images.length > 0 || extra.documents.length > 0)
        ? userMessage(sdkTurnContent(extra) ?? sdkTurnText(extra))
        : undefined;

    return () => {
                                                                                         
      if (message) live.input.push(message);

      for (const id of live.round.handed) {
        const resolve = live.calls.get(id);

        if (!resolve) continue;
        live.calls.delete(id);
        live.inputs.delete(id);
        const result = results.get(id);

        resolve(result ? toolOutcome(result) : failedCall(NO_RESULT));
      }
    };
  }

  async function run(request: Request, body: MessagesRequest, cancel: AbortController) {
    const key = sessionKey(request, body.messages);
    const stored = sessions.get(key);
    const config = processOptions(request, body).config;

    const continuation =
      stored !== undefined &&
      body.messages.length > stored.messageCount &&
      historyDigest(body.messages.slice(0, stored.messageCount - 1)) === stored.sentDigest;

    const waiting = lives.get(key);

    const sameProcess =
      continuation &&
      waiting !== undefined &&
      !waiting.turn &&
      !waiting.closed &&
      waiting.sdkSessionId === stored.sdkSessionId &&
      waiting.config === config;

    const tail = continuation ? body.messages.slice(stored.messageCount) : [];
    const deliver = sameProcess && stored.awaiting ? deliverable(waiting, tail) : undefined;
    const pushable = sameProcess && !stored.awaiting && waiting.calls.size === 0;

    function restart() {
      const anchor = continuation && stored ? stored.anchor : undefined;
      const prompt = sdkTurn(body.messages, anchor?.from ?? 0);
      const message = userMessage(sdkTurnContent(prompt) ?? sdkTurnText(prompt));
      const resume = anchor ? { sdkSessionId: anchor.sdkSessionId, at: anchor.at } : undefined;

      if (waiting && !waiting.turn) close(waiting);
      const live = start(key, request, body, resume);

      return { live, send: () => live.input.push(message), resumed: anchor !== undefined };
    }

    let attempt: Attempt;

    if (deliver) attempt = { live: waiting!, send: deliver, resumed: true };
    else if (pushable) {
      const prompt = sdkTurn(body.messages, stored.messageCount);
      const message = userMessage(sdkTurnContent(prompt) ?? sdkTurnText(prompt));

      attempt = { live: waiting!, send: () => waiting!.input.push(message), resumed: true };
    } else attempt = restart();

    let answer = await ask(attempt.live, attempt.send, cancel).catch((cause: Error) => {
      close(attempt.live);
      throw cause;
    });

    if ("ended" in answer && (deliver || pushable) && !cancel.signal.aborted) {
      close(attempt.live);
      attempt = restart();
      answer = await ask(attempt.live, attempt.send, cancel).catch((cause: Error) => {
        close(attempt.live);
        throw cause;
      });
    }

    const live = attempt.live;

    if ("ended" in answer) {
      close(live);
      throw new Error(answer.ended);
    }

    const { turn, calls, usage } = answer;

    keep(live);

    if (live.sdkSessionId) {

      const previous = attempt.resumed && stored ? stored.anchor : undefined;

      const anchor: Anchor | undefined =
        calls.length === 0
          ? { sdkSessionId: live.sdkSessionId, at: live.lastEntry, from: body.messages.length + 1 }
          : previous;

      remember(key, {
        sdkSessionId: live.sdkSessionId,
        messageCount: body.messages.length + 1,
        sentDigest: historyDigest(body.messages),
        awaiting: calls.length > 0,
        anchor,
        lastUsedAt: Date.now(),
      });
    }

    const content = [...turn.content];

    for (const call of calls) content.push({ type: "tool_use", ...call });

    const reply: BridgeMessage = {
      id: `msg_bridge_${crypto.randomUUID().replaceAll("-", "").slice(0, 20)}`,
      type: "message",
      role: "assistant",
      model: body.model,
      content,
      stop_reason: calls.length > 0 ? "tool_use" : "end_turn",
      stop_sequence: null,
      usage,
    };

    return reply;
  }

  async function messages(request: Request) {
    if (options.key && request.headers.get("x-dolly-bridge-key") !== options.key)
      return anthropicError(401, "authentication_error", "invalid bridge key");

    const raw = await readBody(request);

    if (raw === null)
      return anthropicError(
        413,
        "request_too_large",
        `request body exceeds ${MAX_BODY_BYTES} bytes`,
      );

    let json: ReturnType<typeof JSON.parse>;

    try {
      json = JSON.parse(raw);
    } catch {
      return anthropicError(400, "invalid_request_error", "invalid JSON body");
    }

    const parsed = MessagesRequest.safeParse(json);

    if (!parsed.success)
      return anthropicError(400, "invalid_request_error", `bridge: ${parsed.error.message}`);
    const body = parsed.data;

    const cancel = new AbortController();

    if (request.signal.aborted) cancel.abort();
    else request.signal.addEventListener("abort", () => cancel.abort(), { once: true });

    if (!body.stream) {
      try {
        return Response.json(await run(request, body, cancel));
      } catch (cause) {
        const error = cause instanceof Error ? cause : new Error(String(cause));

        return anthropicError(400, "invalid_request_error", errorText(error));
      }
    }

    let heartbeat: ReturnType<typeof setInterval> | undefined;

    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        clearInterval(heartbeat);
        cancel.abort();
      },
      start(controller) {
        heartbeat = setInterval(() => {
          try {
            controller.enqueue(sse("ping", {}));
          } catch {
            clearInterval(heartbeat);
          }
        }, HEARTBEAT_MS);

        void run(request, body, cancel).then(
          (reply) => {
            clearInterval(heartbeat);

            try {
              for (const event of messageEvents(reply)) controller.enqueue(event);
              controller.close();
            } catch {
                                                                  
            }
          },
          (cause: Error | string) => {
            clearInterval(heartbeat);
            const error = cause instanceof Error ? cause : new Error(cause);

            try {
              controller.enqueue(
                sse("error", { error: { type: "api_error", message: errorText(error) } }),
              );
              controller.close();
            } catch {
                                                                  
            }
          },
        );
      },
    });

    return new Response(stream, {
      headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
    });
  }

  return {
                                                  
    close() {
      for (const live of lives.values()) close(live);
    },
    async fetch(request: Request) {
      const url = new URL(request.url);

      if (url.pathname === "/health") return Response.json({ ok: true });

      if (request.method !== "POST" || url.pathname !== "/v1/messages")
        return anthropicError(
          404,
          "not_found_error",
          `no such endpoint: ${request.method} ${url.pathname}`,
        );

      return messages(request);
    },
  };
}

function errorText(error: Error) {
  return error.message;
}

export type { BridgeMessage };
