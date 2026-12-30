import { CiWaits } from "../src/ci-wait";
import { Children } from "../src/coordination";
import { ScheduledPrompts } from "../src/schedule";
import { RecentTaskDeliveries, TaskLedger } from "../src/task-state";
import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as instructions from "../src/instructions";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { createRegistry, Harness, LiveDoc, ProviderDoc } from "@earendil-works/pi-durable";
import { INSTRUCTIONS_UNAVAILABLE, InstructionContext } from "../src/instruction-context";
import { TRANSIENT_RETRIES } from "../src/model-defaults";
import { InstructionRequests } from "../src/instruction-models";
import { storeImages } from "../src/images";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { CHIEF_KEY } from "../src/chief";
import { Agent } from "../src/agent";
import { GitHubThreads } from "../src/github-inbox";
import { SlackThreads } from "../src/slack-inbox";
import { AutomationRunDoc } from "../src/automations";
import { ConversationWorkspace, workspaceConfig } from "../src/workspace";
import { agentFor, homeKey } from "../src/session-home";
import { sessionOriginKey } from "../src/session-origin";
import { remoteParentKey } from "../src/session-facts";
import {
  isObjectSessionId,
  mintObjectSessionId,
  parsePublicId,
  sessionObjectName,
} from "../src/session-id";
import { headers, signIn } from "./session";
import { waitForTurnToSettle } from "./wait-for-turn";
import { mockFetch } from "./titles";
import { HistoryPage, Live, PromptIndex, Snapshot } from "../src/transcript";
import { extendTranscript, prependHistory } from "../web/src/lib/transcript-history";

const token = `sk-ant-oat01-${"a".repeat(64)}`;
const ROUNDS = 25;

type ClaudeBlock =
  | { type: "thinking"; thinking: string }
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: { action: string } | { title: string } };

type ClaudeEvent = { type: string } & Record<string, string | number | ClaudeEventValue>;

type ClaudeEventValue = { [key: string]: string | number | null | ClaudeEventValue | never[] };

function blockEvents(block: ClaudeBlock, index: number): ClaudeEvent[] {
  if (block.type === "text")
    return [
      { type: "content_block_start", index, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } },
    ];

  if (block.type === "thinking")
    return [
      { type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } },
      {
        type: "content_block_delta",
        index,
        delta: { type: "thinking_delta", thinking: block.thinking },
      },
      { type: "content_block_delta", index, delta: { type: "signature_delta", signature: "sig" } },
    ];

  return [
    {
      type: "content_block_start",
      index,
      content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
    },
    {
      type: "content_block_delta",
      index,
      delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
    },
  ];
}

function claude(blocks: ClaudeBlock[], stop: "tool_use" | "end_turn", inputTokens = 10) {
  const events: ClaudeEvent[] = [
    {
      type: "message_start",
      message: {
        id: "msg_long_turn",
        type: "message",
        role: "assistant",
        model: "claude-haiku-5-5",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: inputTokens, output_tokens: 0 },
      },
    },
    ...blocks.flatMap((block, index) => [
      ...blockEvents(block, index),
      { type: "content_block_stop", index },
    ]),
    {
      type: "message_delta",
      delta: { stop_reason: stop, stop_sequence: null },
      usage: { output_tokens: 1 },
    },
    { type: "message_stop" },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function longTurnModel(rounds = ROUNDS) {
  let round = 0;

  const fetch = mockFetch(async () => {
    round += 1;

    if (round > rounds)
      return claude(
        [
          { type: "thinking", thinking: "done" },
          { type: "text", text: "FINAL ANSWER" },
        ],
        "end_turn",
      );

    return claude(
      [
        { type: "thinking", thinking: "looking" },
        { type: "text", text: `Checking ${round}` },
        { type: "tool_use", id: `toolu_${round}a`, name: "papercuts", input: { action: "list" } },
        { type: "tool_use", id: `toolu_${round}b`, name: "papercuts", input: { action: "list" } },
      ],
      "tool_use",
    );
  });

  return { fetch, rounds: () => round };
}

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot));

const live = (snapshot: typeof Snapshot.Type) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(Live)(snapshot.docs["pi.live"]));

const settled = (snapshot: typeof Snapshot.Type) => {
  const state = live(snapshot);

  return state !== undefined && state.run === undefined && snapshot.entries.length > 2;
};

function expectFinalAnswer(snapshot: typeof Snapshot.Type) {
  expect(live(snapshot)?.runFailure).toBeUndefined();
  expect(snapshot.entries.at(-1)?.model?.at(-1)).toMatchObject({
    role: "assistant",
    stopReason: "stop",
    content: [
      { type: "thinking", thinking: "done" },
      { type: "text", text: "FINAL ANSWER" },
    ],
  });
}

function expectPrompt(snapshot: typeof Snapshot.Type) {
  expect(snapshot.entries.length).toBeGreaterThan(50);
  expect(snapshot.entries[0]?.kind).toBe("pi.user");
  expect(snapshot.entries[0]?.model?.[0]).toMatchObject({ role: "user", content: "Explore" });
}

async function openStream(id: string) {
  const stream = await SELF.fetch(`https://worker/api/sessions/${id}/events`, {
    headers: { ...headers, Upgrade: "websocket", Origin: "https://worker" },
  });

  const socket = stream.webSocket;

  if (!socket) throw new Error("Expected a session WebSocket");
  const updates: string[] = [];

  socket.addEventListener("message", (event) => {
    updates.push(String(event.data));
  });
  socket.accept();

  return { socket, updates };
}

async function claudeSession(orchestrator = false) {
  const saved = await SELF.fetch("https://worker/api/auth/anthropic", {
    method: "PUT",
    headers,
    body: JSON.stringify({ token }),
  });

  expect(saved.status).toBe(200);

  const created = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({
      model: "claude-haiku-5-5",
      workerModel: "claude-haiku-5-5",
      orchestrator,
    }),
  });

  return (await created.json<{ id: string }>()).id;
}

async function prompt(id: string, content = "Explore", steer = false, taskMode?: "new") {
  const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      content,
      requestId: crypto.randomUUID(),
      taskMode,
      ...(steer && { steer }),
    }),
  });

  expect(sent.status).toBe(202);
}

beforeEach(async () => {
  await reset();
  await signIn();
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:anthropic");
    await state.storage.delete("credential:openai");
  });
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it(
  "keeps the prompt and final answer of a long turn in a freshly opened view",
  { timeout: 30_000 },
  async () => {
    const model = longTurnModel();
    const id = await claudeSession();
    await prompt(id);

    const read = async () =>
      decode(await (await SELF.fetch(`https://worker/api/sessions/${id}`, { headers })).text());

    await expect.poll(async () => settled(await read()), { timeout: 30_000 }).toBe(true);
    expect(model.rounds()).toBe(ROUNDS + 1);
    const snapshot = await read();
    expectPrompt(snapshot);
    expectFinalAnswer(snapshot);
  },
);

it(
  "streams the final answer of a long turn over the live WebSocket",
  { timeout: 30_000 },
  async () => {
    const model = longTurnModel();
    const id = await claudeSession();

    const { socket, updates } = await openStream(id);

    try {
      await expect.poll(() => updates.length).toBeGreaterThan(0);
      await prompt(id);
      await expect.poll(() => model.rounds(), { timeout: 30_000 }).toBe(ROUNDS + 1);

      await expect
        .poll(() => settled(decode(updates.at(-1) ?? "")), { timeout: 10_000 })
        .toBe(true);

      expectFinalAnswer(decode(updates.at(-1) ?? ""));
    } finally {
      socket.close();
    }

    const reopened = await openStream(id);

    try {
      await expect.poll(() => reopened.updates.length).toBeGreaterThan(0);
      const snapshot = decode(reopened.updates[0] ?? "");
      expectPrompt(snapshot);
      expectFinalAnswer(snapshot);
    } finally {
      reopened.socket.close();
    }
  },
);

const decodePage = Schema.decodeUnknownSync(Schema.fromJsonString(HistoryPage));

async function history(id: string, through: number, limit?: number) {
  const query = new URLSearchParams({ through: String(through) });

  if (limit !== undefined) query.set("limit", String(limit));

  return SELF.fetch(`https://worker/api/sessions/${id}/history?${query}`, { headers });
}

async function scrollBack(id: string, snapshot: typeof Snapshot.Type, limit?: number) {
  let held = snapshot;
  let pages = 0;

  while (held.before !== undefined) {
    const through = held.before;
    const response = await history(id, through, limit);
    expect(response.status).toBe(200);
    held = prependHistory(held, through, decodePage(await response.text()));
    pages += 1;
  }

  return { held, pages };
}

it("pages a long turn's history back to its prompt, oldest first", async () => {
  longTurnModel();
  const id = await claudeSession();
  await prompt(id);

  const read = async () =>
    decode(await (await SELF.fetch(`https://worker/api/sessions/${id}`, { headers })).text());

  await expect.poll(async () => settled(await read()), { timeout: 30_000 }).toBe(true);
  const full = await read();
  const newest = full.entries.at(-1)?.id ?? 0;

  const { held, pages } = await scrollBack(
    id,
    { ...full, entries: full.entries.slice(-1), before: full.entries.at(-2)?.id },
    10,
  );

  expect(pages).toBe(Math.ceil((full.entries.length - 1) / 10));
  expect(held.entries.map((entry) => entry.id)).toEqual(full.entries.map((entry) => entry.id));
  expect(held.before).toBeUndefined();
  expectPrompt(held);
  expectFinalAnswer(held);

  const page = decodePage(await (await history(id, newest)).text());
  expect(page.before).toBeUndefined();
  expect(page.entries.map((entry) => entry.id)).toEqual(full.entries.map((entry) => entry.id));

  expect((await history(id, newest, 0)).status).toBe(400);
  expect((await history(id, newest, 201)).status).toBe(400);
  expect((await SELF.fetch(`https://worker/api/sessions/${id}/history`, { headers })).status).toBe(
    400,
  );
  expect((await history("missing", newest)).status).toBe(404);
});

const userMessages = (snapshot: typeof Snapshot.Type) =>
  snapshot.entries.flatMap((entry) =>
    (entry.model ?? []).flatMap((message, index) =>
      message.role === "user" ? [`${entry.id}-${index}`] : [],
    ),
  );

const decodeIndex = Schema.decodeUnknownSync(Schema.fromJsonString(PromptIndex));

const prompts = (id: string, through: number | string) =>
  SELF.fetch(`https://worker/api/sessions/${id}/prompts?through=${through}`, { headers });

it("indexes every prompt before a window, with each turn's answer, for the rail", async () => {
  longTurnModel();
  const id = await claudeSession();

  const read = async () =>
    decode(await (await SELF.fetch(`https://worker/api/sessions/${id}`, { headers })).text());

  await prompt(id);
  await expect.poll(async () => settled(await read()), { timeout: 30_000 }).toBe(true);
  await prompt(id, "Again");

  await expect
    .poll(
      async () => {
        const snapshot = await read();

        const messages = snapshot.entries.flatMap((entry) => entry.model ?? []);
        const again = messages.findIndex((message) => message.content === "Again");

        return (
          settled(snapshot) &&
          again >= 0 &&
          messages.at(-1)?.role === "assistant" &&
          messages.length - 1 > again
        );
      },
      { timeout: 30_000 },
    )
    .toBe(true);

  const { held } = await scrollBack(id, {
    ...(await read()),
    entries: [],
    before: (await read()).entries.at(-1)?.id,
  });

  const newest = held.entries.at(-1)?.id ?? 0;
  const all = decodeIndex(await (await prompts(id, newest)).text()).prompts;

  expect(all.map((mark) => mark.id)).toEqual(userMessages(held));
  expect(all).toMatchObject([
    { text: "Explore", reply: "FINAL ANSWER" },
    { text: "Again", reply: "FINAL ANSWER" },
  ]);
  expect(all[0]?.at).toBeTypeOf("number");

  const second = Number.parseInt(all[1]?.id ?? "", 10);
  const earlier = decodeIndex(await (await prompts(id, second - 1)).text()).prompts;
  expect(earlier).toEqual([all[0]]);

  expect((await prompts(id, -1)).status).toBe(400);
  expect((await prompts(id, "x")).status).toBe(400);
  expect((await prompts("missing", newest)).status).toBe(404);
});

it("keeps the live prompt after a turn outgrows the window", { timeout: 45_000 }, async () => {
  const rounds = 40;
  const model = longTurnModel(rounds);
  const id = await claudeSession();
  const { socket, updates } = await openStream(id);

  try {
    await expect.poll(() => updates.length).toBeGreaterThan(0);
    await prompt(id);
    await expect.poll(() => model.rounds(), { timeout: 30_000 }).toBe(rounds + 1);
    await expect.poll(() => settled(decode(updates.at(-1) ?? "")), { timeout: 10_000 }).toBe(true);
  } finally {
    socket.close();
  }

  const last = decode(updates.at(-1) ?? "");
  expect(last.before).toBeDefined();
  expect(last.entries.some((entry) => entry.kind === "pi.user")).toBe(false);

  const held = updates
    .map((update) => decode(update))
    .reduce<typeof Snapshot.Type | null>(extendTranscript, null);

  if (!held) throw new Error("Expected streamed snapshots");
  expect(held.before).toBeUndefined();
  expectPrompt(held);
  expectFinalAnswer(held);

  const { held: scrolled } = await scrollBack(id, last);
  expect(scrolled.entries.map((entry) => entry.id)).toEqual(held.entries.map((entry) => entry.id));
});

it.each(["threshold", "overflow"])(
  "automatically compacts on %s without losing the durable transcript",
  async (trigger) => {
    const policy = "SENTINEL_COMPACTION_POLICY";
    const oldest = "Original request: keep the files in src/";
    const recent = "Recent work to keep verbatim: " + "test fixture ".repeat(2_000).trimEnd();
    const priorAnswer = "Second answer: " + "more test output ".repeat(2_800).trimEnd();
    const latest = "Continue the work";
    const summary = "Checkpoint: the user wants the files kept in src/.";

    const replies = [
      () => claude([{ type: "text", text: "First answer" }], "end_turn"),

      () =>
        claude(
          [{ type: "text", text: priorAnswer }],
          "end_turn",
          trigger === "threshold" ? 450_000 : 10,
        ),
      ...(trigger === "overflow"
        ? [
            () =>
              Response.json(
                { error: { type: "invalid_request_error", message: "prompt is too long" } },
                { status: 400 },
              ),
          ]
        : []),
      () => claude([{ type: "text", text: summary }], "end_turn"),
      () => claude([{ type: "text", text: "Continued successfully" }], "end_turn"),
      () => claude([{ type: "text", text: "Answered after restart" }], "end_turn"),
    ];

    const requests: string[] = [];

    mockFetch(async (input, init) => {
      requests.push(
        await (input instanceof Request ? input.clone() : new Response(init?.body)).text(),
      );

      return (
        replies.shift()?.() ??
        Response.json({ error: { message: "Unexpected request" } }, { status: 400 })
      );
    });

    const id = await claudeSession();
    await editInstruction(id, "global", "AGENTS", null, policy);
    const url = `https://worker/api/sessions/${id}`;
    const read = async () => decode(await (await SELF.fetch(url, { headers })).text());

    const waitForAnswer = async (text: string) =>
      expect
        .poll(
          async () => {
            const snapshot = await read();

            return (
              !live(snapshot)?.run &&
              snapshot.entries.some((entry) =>
                entry.model?.some(
                  (message) =>
                    message.role === "assistant" &&
                    Array.isArray(message.content) &&
                    message.content.some((block) => block.type === "text" && block.text === text),
                ),
              )
            );
          },
          { timeout: 10_000 },
        )
        .toBe(true);

    await prompt(id, oldest);
    await waitForAnswer("First answer");
    await prompt(id, recent);
    await waitForAnswer(priorAnswer);
    expect(requests).toHaveLength(2);

    await prompt(id, latest);
    await waitForAnswer("Continued successfully");
    const snapshot = await read();

    expect(live(snapshot)?.runFailure).toBeUndefined();
    expect(snapshot.entries.filter((entry) => entry.kind === "pi.compaction")).toMatchObject([
      { data: { reason: trigger } },
    ]);
    expect(
      snapshot.entries.some((entry) => entry.model?.some((message) => message.content === oldest)),
    ).toBe(true);

    const summaryIndex = trigger === "overflow" ? 3 : 2;
    expect(requests).toHaveLength(summaryIndex + 2);
    expect(requests[summaryIndex]).toContain(oldest);
    expect(requests[summaryIndex]).not.toContain(recent);
    expect(requests[summaryIndex]).not.toContain(latest);
    expect(requests[summaryIndex + 1]).toContain(summary);
    expect(requests[summaryIndex + 1]).toContain(recent);
    expect(requests[summaryIndex + 1]).toContain(latest);
    expect(requests[summaryIndex + 1]).not.toContain(oldest);

    await abortAllDurableObjects();
    await prompt(id, "Resume after restart");
    await waitForAnswer("Answered after restart");
    expect(requests).toHaveLength(summaryIndex + 3);
    expect(requests.at(-1)).not.toContain(oldest);

    for (const [index, request] of requests.entries()) {
      const payload = parseProviderPayload(request);
      expect(occurrences(payload, policy)).toBe(index === summaryIndex ? 0 : 1);
    }

    const reopened = await read();

    expect(reopened.entries.find((entry) => entry.kind === "pi.compaction")?.model).toEqual(
      snapshot.entries.find((entry) => entry.kind === "pi.compaction")?.model,
    );
  },
  30_000,
);

const ProviderPayload = Schema.Record(Schema.String, Schema.Json);

type ProviderPayload = typeof ProviderPayload.Type;

const parseProviderPayload = Schema.decodeUnknownSync(Schema.fromJsonString(ProviderPayload));

const occurrences = (payload: ProviderPayload | undefined, text: string) =>
  JSON.stringify(payload ?? null).split(text).length - 1;

const readSession = async (id: string) =>
  decode(await (await SELF.fetch(`https://worker/api/sessions/${id}`, { headers })).text());

async function editInstruction(
  id: string,
  scope: instructions.InstructionScopeKey,
  file: instructions.InstructionFile,
  base: string | null,
  text: string,
  kind: "owner" | "agent" = "owner",
) {
  const result = await runInDurableObject(await agentFor(env, id), (agent) =>
    instructions.writeFile(agent["env"], scope, file, {
      base,
      reason: "payload fixture",
      text,
      actor: { kind },
    }),
  );

  if (result.kind !== "ok") throw new Error(`Expected R2 write to succeed: ${result.kind}`);

  return result.head.revisionId;
}

async function instructionStatus(id: string, action: "context" | "reset" = "context") {
  const response = await SELF.fetch(`https://worker/api/instructions/${id}/${action}`, {
    headers,
    method: action === "context" ? "GET" : "POST",
  });

  expect(response.status).toBe(200);

  return response.json<{ status: string; epoch: number; appliedAt: number | null }>();
}

async function finished(id: string, text: string, timeout?: number) {
  await expect
    .poll(
      async () => {
        const snapshot = await readSession(id);

        return live(snapshot)?.run === undefined && JSON.stringify(snapshot.entries).includes(text);
      },
      { timeout },
    )
    .toBe(true);
}

function capturePolicyPayloads(answer: (round: number) => Response | Promise<Response>) {
  const payloads: ProviderPayload[] = [];
  mockFetch(async (input, init) => {
    const request = new Request(input, init);

    if (!new URL(request.url).pathname.endsWith("/v1/messages"))
      return Response.json({
        private: false,
        visibility: "public",
        default_branch: "main",
        full_name: "octo/dolly",
      });
    payloads.push(parseProviderPayload(await request.text()));

    return answer(payloads.length);
  });

  return payloads;
}

function captureInstructionRefusals() {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

  return () =>
    warn.mock.calls.filter(([line]) => String(line).includes("instruction_request_refused"));
}

function expectStorageRefusal(
  refusals: unknown[][],
  reason: "storage_transient_exhausted" | "storage_read_error",
  attempts: instructions.InstructionReadDiagnostics["attempts"],
  elapsedMs?: number,
) {
  expect(refusals).toEqual([[expect.any(String)]]);
  const row: unknown = JSON.parse(String(refusals[0]?.[0]));

  expect(row).toEqual({
    event: "instruction_request_refused",
    reason,
    storageRead: {
      attempts,
      attemptCount: attempts.length,
      elapsedMs: elapsedMs ?? expect.any(Number),
    },
  });

  return row;
}

async function refusedGeneration(
  stub: ReturnType<typeof env.AGENT.getByName>,
  id: string,
  timeout?: number,
) {
  await expect
    .poll(
      () =>
        runInDurableObject(stub, async (agent) => {
          const conversation = await agent["conversationOf"](id);

          if (conversation === undefined) throw new Error("Missing session conversation");
          const state = await agent["harness"].snapshot(LiveDoc, conversation, BACKGROUND_CONTEXT);

          return state?.runFailure?.detail ?? "";
        }),
      { timeout },
    )
    .toContain("instruction files are unavailable");
}

it.each([false, true])(
  "recomposes policy on host object=%s without replaying a superseded tool result",
  async (ownObject) => {
    const owner = env.AGENT.getByName("owner");

    await owner.setSessionObjects(false, undefined, { orchestrator: ownObject, web: !ownObject });
    const old = "SENTINEL_OBSOLETE_INSTRUCTION";
    const fresh = "SENTINEL_NEW_INSTRUCTION";
    const notes = "SENTINEL_AGENT_IMPERATIVE";

    const requests = capturePolicyPayloads((round) =>
      round === 1
        ? claude(
            [{ type: "tool_use", id: "toolu_old", name: "retitle_session", input: { title: old } }],
            "tool_use",
          )
        : claude([{ type: "text", text: `Answer ${round}` }], "end_turn"),
    );

    const id = await claudeSession(true);
    expect(isObjectSessionId(id)).toBe(ownObject);

    const local = await runInDurableObject(await agentFor(env, id), (agent) =>
      agent["conversationOf"](id),
    );

    const scope = instructions.scopeKeyForAddress(ownObject ? id : String(local));

    if (scope === undefined) throw new Error("Expected a scope address");
    const firstPolicy = await editInstruction(id, "global", "AGENTS", null, old);
    const firstNote = await editInstruction(id, scope, "NOTES", null, old);

    const completeTurn = async (content: string, answer: string) => {
      await prompt(id, content);
      await waitForTurnToSettle(id);
      const snapshot = await readSession(id);

      expect(
        live(snapshot)?.run === undefined && JSON.stringify(snapshot.entries).includes(answer),
      ).toBe(true);
    };

    await completeTurn("Initial request", "Answer 2");
    expect(occurrences(requests[0], old)).toBe(2);
    expect(occurrences(requests[1], old)).toBeGreaterThan(2);
    expect(JSON.stringify(requests[1])).toMatch(/tool_result.*SENTINEL_OBSOLETE_INSTRUCTION/);
    const initial = await instructionStatus(id);

    const heldNote = await editInstruction(
      id,
      scope,
      "NOTES",
      firstNote,
      `${old}\n${notes}`,
      "agent",
    );

    await completeTurn("Notes-only request", "Answer 3");
    expect(await instructionStatus(id)).toEqual(initial);
    expect(occurrences(requests[2], notes)).toBe(1);
    expect(JSON.stringify(requests[2])).toContain("Initial request");

    const writer = ownObject ? await claudeSession() : await claudeSession(false);
    expect(isObjectSessionId(writer)).toBe(!ownObject);
    const edited = await editInstruction(writer, "global", "AGENTS", firstPolicy, fresh);
    expect(await (await agentFor(env, id)).effectiveInstructionContext(id, 1)).toMatchObject({
      status: "applied",
      sections: expect.arrayContaining([
        expect.objectContaining({
          source: "notes",
          status: "excluded",
          revisionId: heldNote,
          reason: "Held back: written before the latest policy change or reset.",
        }),
      ]),
    });
    await completeTurn("Edited request", "Answer 4");
    expect(occurrences(requests[3], old)).toBe(0);
    expect(occurrences(requests[3], fresh)).toBe(1);
    expect(occurrences(requests[3], notes)).toBe(0);
    expect(JSON.stringify(requests[3])).not.toContain("Initial request");
    expect(JSON.stringify((await readSession(id)).entries)).toContain(old);
    expect((await instructionStatus(id)).epoch).toBe(initial.epoch + 1);

    const noteBeforeRestore = await editInstruction(
      id,
      scope,
      "NOTES",
      heldNote,
      `${fresh}\n${notes}`,
    );

    const stub = await agentFor(env, id);

    await expect(stub.effectiveInstructionContext(id, 1)).resolves.toMatchObject({
      sections: expect.arrayContaining([
        expect.objectContaining({
          source: "notes",
          status: "included",
          revisionId: noteBeforeRestore,
        }),
      ]),
    });

    const restored = await runInDurableObject(await agentFor(env, id), (agent) =>
      instructions.restoreFile(agent["env"], "global", "AGENTS", {
        base: edited,
        revision: firstPolicy,
        reason: "restore payload fixture",
        actor: { kind: "owner" },
      }),
    );

    if (restored.kind !== "ok") throw new Error(`R2 restore failed: ${restored.kind}`);
    await expect(stub.effectiveInstructionContext(id, 1)).resolves.toMatchObject({
      sections: expect.arrayContaining([
        expect.objectContaining({
          source: "notes",
          status: "excluded",
          revisionId: noteBeforeRestore,
          text: "",
        }),
      ]),
    });
    await completeTurn("Restored request", "Answer 5");
    expect(occurrences(requests[4], old)).toBe(1);
    expect(occurrences(requests[4], fresh)).toBe(0);

    const empty = await editInstruction(id, "global", "AGENTS", restored.head.revisionId, "");
    await completeTurn("Empty policy request", "Answer 6");
    expect(occurrences(requests[5], old)).toBe(0);
    expect(occurrences(requests[5], fresh)).toBe(0);
    expect(requests).toHaveLength(6);
    expect(await instructionStatus(id)).toMatchObject({
      epoch: initial.epoch + 3,
      cause: "policy",
      lastReset: null,
    });

    const effective = await SELF.fetch(`https://worker/api/instructions/effective?session=${id}`, {
      headers,
    });

    expect(await effective.json()).toMatchObject({
      sections: expect.arrayContaining([
        expect.objectContaining({ source: "global", status: "absent", revisionId: empty }),
        expect.objectContaining({
          source: "notes",
          status: "excluded",
          revisionId: noteBeforeRestore,
        }),
      ]),
    });

    const kept = await SELF.fetch(`https://worker/api/instructions/orchestrator:${id}/NOTES`, {
      headers,
      method: "PUT",
      body: JSON.stringify({
        base: noteBeforeRestore,
        reason: "Keep notes",
        text: `${old}\n${notes}`,
      }),
    });

    expect(kept.status).toBe(200);
    const keptHead = await kept.json<{ head: { revisionId: string; reason: string } }>();
    expect(keptHead.head).toMatchObject({ reason: "Keep notes" });
    expect(keptHead.head.revisionId).not.toBe(noteBeforeRestore);
    const emptyEpoch = await instructionStatus(id);
    const nextPolicy = await editInstruction(writer, "global", "AGENTS", empty, fresh);

    const refreshed = await SELF.fetch(`https://worker/api/instructions/orchestrator:${id}/NOTES`, {
      headers,
      method: "PUT",
      body: JSON.stringify({ base: keptHead.head.revisionId, reason: "Keep notes", text: notes }),
    });

    expect(refreshed.status).toBe(200);
    await completeTurn("Owner kept notes before the policy cut", "Answer 7");
    expect(occurrences(requests[6], notes)).toBe(1);
    expect(occurrences(requests[6], old)).toBe(0);
    expect(occurrences(requests[6], fresh)).toBe(1);
    expect((await instructionStatus(id)).epoch).toBe(emptyEpoch.epoch + 1);
    const finalEpoch = await instructionStatus(id);
    const nextNotes = await refreshed.json<{ head: { revisionId: string } }>();
    await editInstruction(writer, scope, "NOTES", nextNotes.head.revisionId, notes);
    await completeTurn("Notes alone do not cut model context", "Answer 8");
    expect(occurrences(requests[7], notes)).toBe(1);
    expect(await instructionStatus(id)).toEqual(finalEpoch);
    expect(await (await agentFor(env, id)).effectiveInstructionContext(id, 1)).toMatchObject({
      sections: expect.arrayContaining([
        expect.objectContaining({ source: "global", revisionId: nextPolicy }),
        expect.objectContaining({ source: "notes", status: "included" }),
      ]),
    });
  },
);

const PREFLIGHT_HEAD = "v1/global/AGENTS/head";
const instructionGetError = () => new Error("R2 GET failed: 503 Service Unavailable");

async function instructionBucket(id: string) {
  return runInDurableObject(await agentFor(env, id), (agent) => {
    const bucket = agent["env"].INSTRUCTIONS;
    const original = bucket.get.bind(bucket);

    const conditional: { get(key: string, options?: R2GetOptions): Promise<R2Object | null> } =
      bucket;

    return { bucket, original, get: vi.spyOn(conditional, "get") };
  });
}

it("uses the fresh revision after an R2 read fails and sends only one generation request", async () => {
  const id = await claudeSession();
  const previous = await editInstruction(id, "global", "AGENTS", null, "PREFLIGHT_OLD_POLICY");

  const requests = capturePolicyPayloads((round) =>
    claude([{ type: "text", text: `Policy response ${round}` }], "end_turn"),
  );

  await prompt(id, "Load the original policy");
  await finished(id, "Policy response 1");
  expect(occurrences(requests[0], "PREFLIGHT_OLD_POLICY")).toBe(1);

  const { bucket, get, original } = await instructionBucket(id);
  const fresh = "PREFLIGHT_FRESH_POLICY";
  let attempts = 0;

  get.mockImplementation(async (key, options) => {
    if (key === PREFLIGHT_HEAD && ++attempts === 1) {
      const binding = { get: original, put: bucket.put.bind(bucket) };

      const saved = await instructions.writeFile({ INSTRUCTIONS: binding }, "global", "AGENTS", {
        base: previous,
        reason: "Edit during the failed read",
        text: fresh,
        actor: { kind: "owner" },
      });

      expect(saved.kind).toBe("ok");
      throw instructionGetError();
    }

    return original(key, options);
  });

  await prompt(id, "Use the updated policy");
  await finished(id, "Policy response 2");
  expect(attempts).toBe(2);
  expect(requests).toHaveLength(2);
  expect(occurrences(requests[1], fresh)).toBe(1);
  expect(occurrences(requests[1], "PREFLIGHT_OLD_POLICY")).toBe(0);
});

it("uses an instruction head that succeeds after the two-second retry budget", async () => {
  const id = await claudeSession();
  const policy = "PREFLIGHT_SLOW_BUT_READABLE_POLICY";
  await editInstruction(id, "global", "AGENTS", null, policy);
  const { get, original } = await instructionBucket(id);
  const refusals = captureInstructionRefusals();

  const requests = capturePolicyPayloads(() =>
    claude([{ type: "text", text: "Response after the slow read" }], "end_turn"),
  );

  get.mockImplementation(async (key, options) => {
    if (key === PREFLIGHT_HEAD) await new Promise((resolve) => setTimeout(resolve, 2_500));

    return original(key, options);
  });

  await prompt(id, "Wait for the instruction head");
  await finished(id, "Response after the slow read", 8_000);
  expect(get.mock.calls.filter(([key]) => key === PREFLIGHT_HEAD)).toHaveLength(1);
  expect(requests).toHaveLength(1);
  expect(occurrences(requests[0], policy)).toBe(1);
  expect(refusals()).toEqual([]);
});

it("does not retry or send a model request when a failed R2 read spends the retry budget", async () => {
  const id = await claudeSession();
  const { get, original } = await instructionBucket(id);
  const refusals = captureInstructionRefusals();

  const requests = capturePolicyPayloads(() =>
    claude([{ type: "text", text: "Unexpected response" }], "end_turn"),
  );

  let attempts = 0;

  get.mockImplementation(async (key, options) => {
    if (key === PREFLIGHT_HEAD && ++attempts === 1) {
      await new Promise((resolve) => setTimeout(resolve, 2_500));
      throw instructionGetError();
    }

    return original(key, options);
  });

  await prompt(id, "Wait for the instruction head");
  await finished(id, INSTRUCTIONS_UNAVAILABLE, 8_000);
  expect(attempts).toBe(1);
  expect(requests).toHaveLength(0);

  const row = expectStorageRefusal(refusals(), "storage_transient_exhausted", [
    { name: "Error", message: instructionGetError().message },
  ]);

  const timing = Schema.decodeUnknownSync(
    Schema.Struct({
      storageRead: Schema.Struct({ elapsedMs: Schema.Number }),
    }),
  )(row);

  expect(timing.storageRead.elapsedMs).toBeGreaterThanOrEqual(2_000);
});

it("reloads an R2 head when its body read fails and sends the instructions once", async () => {
  const id = await claudeSession();
  const policy = "PREFLIGHT_READABLE_AFTER_BODY_FAILURE";
  await editInstruction(id, "global", "AGENTS", null, policy);
  const { get, original } = await instructionBucket(id);
  const refusals = captureInstructionRefusals();

  const requests = capturePolicyPayloads(() =>
    claude([{ type: "text", text: "Response after body recovery" }], "end_turn"),
  );

  let attempts = 0;

  const bodyFailure = vi.fn(async () => {
    throw new Error("R2 text failed: 503 Service Unavailable");
  });

  get.mockImplementation(async (key, options) => {
    const object = await original(key, options);

    if (key !== PREFLIGHT_HEAD) return object;

    if (object === null || !("body" in object)) throw new Error("Missing fixture head body");

    if (++attempts === 1) vi.spyOn(object, "text").mockImplementation(bodyFailure);

    return object;
  });

  await prompt(id, "Read the full instruction head");
  await finished(id, "Response after body recovery");
  expect(bodyFailure).toHaveBeenCalledOnce();
  expect(attempts).toBe(2);
  expect(requests).toHaveLength(1);
  expect(occurrences(requests[0], policy)).toBe(1);
  expect(refusals()).toEqual([]);
});

it.each(["storage", "forbidden", "non-Error", "schema", "etag", "absent"] as const)(
  "distinguishes an unreadable R2 instruction head from an absent one (%s)",
  async (failure) => {
    const id = await claudeSession();

    const requests = capturePolicyPayloads((round) =>
      claude([{ type: "text", text: `Head response ${round}` }], "end_turn"),
    );

    if (failure !== "absent") {
      await editInstruction(id, "global", "AGENTS", null, "PREFLIGHT_CACHED_POLICY");
      await prompt(id, "Prime the previous instruction context");
      await finished(id, "Head response 1");
      expect(occurrences(requests[0], "PREFLIGHT_CACHED_POLICY")).toBe(1);
    }

    const { bucket, get, original } = await instructionBucket(id);
    const refusals = captureInstructionRefusals();
    let attempts = 0;

    const statusError = (attempt: number) => ({
      name: "R2Error",
      message: `Service unavailable (attempt ${attempt})`,
      status: 503,
      code: 10058,
    });

    const safeMessage =
      "Forbidden for [redacted instruction key] and [redacted instruction key]; password=[redacted] ";

    const padding = "extra context ".repeat(30);
    const forbiddenName = "R2PermissionError".repeat(8);

    if (failure === "schema" || failure === "etag")
      await bucket.put(PREFLIGHT_HEAD, JSON.stringify({ invalid: failure }));

    get.mockImplementation(async (key, options) => {
      if (key !== PREFLIGHT_HEAD) return original(key, options);
      attempts++;

      if (failure === "storage") throw Object.assign(new Error(), statusError(attempts));

      if (failure === "forbidden")
        throw Object.assign(
          new Error(
            `Forbidden for v1/local-fixture/AGENTS/head and v1/object-fixture/NOTES/rev/fixture-revision; password=fixture-secret ${padding}`,
          ),
          { name: forbiddenName, status: 403, code: "fixture-private-code" },
        );

      if (failure === "non-Error") throw { message: "fixture-private-value", status: 403 };

      if (failure === "etag") return original(key, { onlyIf: { etagMatches: "wrong-etag" } });

      return original(key, options);
    });

    const retries = failure === "storage" || failure === "forbidden" || failure === "non-Error";

    if (retries) vi.spyOn(Math, "random").mockReturnValue(0);
    await prompt(id, "Try the current head");

    if (failure === "absent") {
      await finished(id, "Head response 1");
      expect(requests).toHaveLength(1);
      expect(attempts).toBe(1);
      expect(refusals()).toEqual([]);

      return;
    }

    await finished(id, INSTRUCTIONS_UNAVAILABLE, retries ? 2_500 : undefined);
    expect(requests).toHaveLength(1);

    if (retries) {
      expect(attempts).toBeGreaterThan(1);
      expect(attempts).toBeLessThanOrEqual(3);

      const reason = failure === "storage" ? "storage_transient_exhausted" : "storage_read_error";

      const summaries = Array.from({ length: attempts }, (_, index) => {
        if (failure === "storage") return statusError(index + 1);

        if (failure === "forbidden")
          return {
            name: "Other",
            message: (safeMessage + padding).slice(0, 200),
            status: 403,
          };

        return { name: "NonError" };
      });

      expectStorageRefusal(refusals(), reason, summaries);
    } else {
      expect(refusals()).toEqual([
        ['{"event":"instruction_request_refused","reason":"storage_unavailable"}'],
      ]);

      if (failure === "etag")
        expect(get.mock.calls[0]).toEqual([
          PREFLIGHT_HEAD,
          { onlyIf: { etagDoesNotMatch: expect.any(String) } },
        ]);
      expect(attempts).toBe(1);
    }
  },
);

it.each(["exhaust", "abort"] as const)(
  "backs off before retrying R2 reads and bounds the request preflight (%s)",
  async (outcome) => {
    const id = await claudeSession();
    const { get } = await instructionBucket(id);

    await runInDurableObject(await agentFor(env, id), async (agent) => {
      const local = await agent["conversationOf"](id);

      if (local === undefined) throw new Error("Missing session conversation");
      const controller = new AbortController();
      const cancelled = new Error("Fixture request was aborted");
      const attempts: number[] = [];

      get.mockImplementation(async () => {
        attempts.push(Date.now());
        throw instructionGetError();
      });
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      const began = Date.now();
      const clock = vi.spyOn(performance, "now").mockImplementation(() => Date.now() - began);
      const random = vi.spyOn(Math, "random").mockReturnValue(0.5);

      try {
        const settled = vi.fn();

        const preflight = agent["prepareInstructionRequest"](
          local,
          [],
          { allowed: true, reason: "owner fixture" },
          withAbortSignal(controller.signal, BACKGROUND_CONTEXT),
          () => {},
        ).then(settled, settled);

        await vi.advanceTimersByTimeAsync(0);
        expect.soft(attempts).toHaveLength(1);

        if (outcome === "abort") {
          await vi.advanceTimersByTimeAsync(200);
          expect(attempts).toHaveLength(1);
          expect(settled).not.toHaveBeenCalled();
          controller.abort(cancelled);
          await vi.advanceTimersByTimeAsync(0);
          expect(settled).toHaveBeenCalledExactlyOnceWith(cancelled);
        }

        await vi.advanceTimersByTimeAsync(10_000);
        expect(settled).toHaveBeenCalledOnce();
        await preflight;

        if (outcome === "abort") {
          expect(attempts).toHaveLength(1);
          expect(settled).toHaveBeenCalledWith(cancelled);
        } else {
          expect(attempts.length).toBeGreaterThan(1);
          expect(attempts.length).toBeLessThanOrEqual(3);

          for (const [index, at] of attempts.slice(1).entries()) {
            expect(at).toBeGreaterThan(attempts[index] ?? began);
            expect(at - began).toBeLessThan(10_000);
          }

          expect(settled).toHaveBeenCalledWith(
            expect.objectContaining({ message: INSTRUCTIONS_UNAVAILABLE }),
          );
        }
      } finally {
        random.mockRestore();
        clock.mockRestore();
        vi.useRealTimers();
      }
    });
  },
);

it.each([false, true])(
  "fails closed without repeating an unclassified head failure or advancing the epoch (own object=%s)",
  async (remote) => {
    if (remote)
      await env.AGENT.getByName("owner").setSessionObjects(false, undefined, { web: true });

    const policy = "SENTINEL_FAIL_CLOSED_POLICY";

    const requests = capturePolicyPayloads((round) =>
      claude([{ type: "text", text: `Answer ${round}` }], "end_turn"),
    );

    const id = await claudeSession();
    expect(isObjectSessionId(id)).toBe(remote);
    await editInstruction(id, "global", "AGENTS", null, policy);
    await prompt(id, "Keep this history");
    await finished(id, "Answer 1");
    const original = await instructionStatus(id);
    const stub = await agentFor(env, id);

    const fail = vi.spyOn(instructions, "readHeads").mockResolvedValueOnce({ kind: "unavailable" });

    const refusals = captureInstructionRefusals();
    await prompt(id, "Fail closed");
    await expect
      .poll(async () => live(await readSession(id))?.runFailure?.detail)
      .toContain("instruction files are unavailable");
    expect(await instructionStatus(id)).toEqual(original);
    expect(requests).toHaveLength(1);
    expect(fail).toHaveBeenCalledOnce();
    expect(refusals()).toEqual([
      ['{"event":"instruction_request_refused","reason":"storage_unavailable"}'],
    ]);
    fail.mockRestore();
    expect(await stub.effectiveInstructionContext(id, 1)).toMatchObject({ status: "applied" });
    await prompt(id, "Storage recovered");
    await finished(id, "Answer 2");
    expect(refusals()).toHaveLength(1);

    for (const payload of requests) expect(occurrences(payload, policy)).toBe(1);
    expect(JSON.stringify(requests[1])).toContain("Keep this history");
  },
);

it.each([false, true])(
  "starts a fresh own-object child when provenance stalls (own-object parent=%s)",
  async (remoteParent) => {
    const owner = env.AGENT.getByName("owner");
    await owner.setSessionObjects(true, undefined, { orchestrator: remoteParent });
    const root = await claudeSession(true);
    expect(isObjectSessionId(root)).toBe(remoteParent);
    const parent = await agentFor(env, root);
    const policy = "SENTINEL_STALLED_OWNER_GLOBAL";
    const crew = "SENTINEL_STALLED_OWNER_CREW";
    await editInstruction(root, "global", "AGENTS", null, policy);

    const scope = remoteParent
      ? instructions.scopeKeyForObject(root)
      : await runInDurableObject(owner, async (agent) => {
          const local = await agent["conversationOf"](root);

          if (local === undefined) throw new Error("No local parent");

          return instructions.scopeKeyForLocal(local);
        });

    await editInstruction(root, scope, "CREW", null, crew);

    let providerAt: number | undefined;

    const requests = capturePolicyPayloads(() => {
      providerAt = Date.now();

      return claude([{ type: "text", text: "Child started during stall" }], "end_turn");
    });

    const stall = <T>(value: T) => new Promise<T>((resolve) => setTimeout(resolve, 52_000, value));

    const provenance = vi
      .spyOn(Agent.prototype, "instructionProvenance")
      .mockImplementation(() =>
        stall({ allowed: false, uncertain: true, reason: "simulated owner stall" }),
      );

    let transportAt: number | undefined;
    const transportReceiver: { ownerClaudeTransport(): string | Promise<string> } = Agent.prototype;

    const transport = vi.spyOn(transportReceiver, "ownerClaudeTransport").mockImplementation(() => {
      transportAt = Date.now();

      return stall("direct");
    });

    const child = await parent.spawnChild(root, {
      content: "Start during the simulated owner stall",
      requestId: crypto.randomUUID(),
    });

    if (!child || "error" in child) throw new Error(JSON.stringify(child));
    expect(isObjectSessionId(child.id)).toBe(true);
    await finished(child.id, "Child started during stall", 7_000);
    expect(provenance).not.toHaveBeenCalled();
    expect(transport).toHaveBeenCalledTimes(1);

    if (transportAt === undefined || providerAt === undefined)
      throw new Error("No request timings");
    expect(providerAt - transportAt).toBeGreaterThanOrEqual(1_490);
    expect(providerAt - transportAt).toBeLessThan(3_000);
    expect(requests).toHaveLength(1);
    expect(occurrences(requests[0], policy)).toBe(1);
    expect(occurrences(requests[0], crew)).toBe(1);

    transport.mockRestore();
    provenance.mockRestore();
    const lookup = vi.spyOn(Agent.prototype, "instructionProvenance");
    const worker = await agentFor(env, child.id);

    const grandchild = await worker.spawnChild(child.id, {
      content: "This worker's child does not inherit the grandparent's CREW",
      requestId: crypto.randomUUID(),
    });

    if (!grandchild || "error" in grandchild) throw new Error(JSON.stringify(grandchild));
    await finished(grandchild.id, "Child started during stall");
    expect(occurrences(requests[1], policy)).toBe(1);
    expect(occurrences(requests[1], crew)).toBe(0);
    expect(lookup).not.toHaveBeenCalled();
    await prompt(child.id, "The grant cannot cover a follow-up");
    await expect.poll(() => requests.length).toBe(3);
    expect(lookup).toHaveBeenCalledExactlyOnceWith(child.id);
  },
);

it.each([
  "timeout",
  "rejection",
  "uncertain",
  "legacy root",
  "old adoption",
  "old positive",
] as const)("uses the adoption fallback for %s", async (failure) => {
  const owner = env.AGENT.getByName("owner");
  await owner.setSessionObjects(true);
  const root = await claudeSession();

  if (failure === "legacy root") {
    await runInDurableObject(owner, async (agent, state) => {
      const local = await agent["conversationOf"](root);

      if (local === undefined) throw new Error("Missing legacy conversation");
      await state.storage.delete(`session-alias:${local}`);
    });
  }

  const refused = failure === "uncertain" || failure === "old positive";
  const healthy = failure === "legacy root" || failure === "old adoption";

  if (refused)
    vi.spyOn(Agent.prototype, "childRunFailed").mockResolvedValue({
      ok: false,
      retry: false,
      error: "The parent is not listening in this fixture",
    });
  const policy = "SENTINEL_LEGACY_ADOPTION_POLICY";
  await editInstruction(root, "global", "AGENTS", null, policy);

  const adopt = Agent.prototype.adopt;

  const oldHost = vi.spyOn(Agent.prototype, "adopt").mockImplementation(function (
    this: Agent,
    input,
  ) {
    const { spawnInstructionGrant: _unknownToOldHost, ...oldFormat } = input;

    return adopt.call(this, oldFormat);
  });

  const real = Agent.prototype.instructionProvenance;
  const attempts: number[] = [];
  const unavailable = { allowed: false, uncertain: true, reason: "No known origin" };
  const late = Promise.withResolvers<Awaited<ReturnType<Agent["instructionProvenance"]>>>();
  vi.spyOn(Agent.prototype, "instructionProvenance").mockImplementation(function (this: Agent, id) {
    attempts.push(Date.now());

    if (attempts.length > 1 || healthy) return real.call(this, id);

    if (failure === "timeout") return late.promise;

    if (failure === "rejection")
      return Promise.reject(new Error("Simulated transient RPC rejection"));

    return Promise.resolve(
      failure === "old positive"
        ? { allowed: true, reason: "Old owner's unchecked worker lineage" }
        : unavailable,
    );
  });

  const requests = capturePolicyPayloads(() =>
    claude([{ type: "text", text: "One model answer" }], "end_turn"),
  );

  const input = { content: "One original child submission", requestId: crypto.randomUUID() };

  try {
    const child = await owner.spawnChild(root, input);

    if (!child || "error" in child) throw new Error(JSON.stringify(child));
    const sentGrant = oldHost.mock.calls[0]?.[0].spawnInstructionGrant;

    if (failure === "legacy root") expect(sentGrant).toBeUndefined();
    else expect(sentGrant).toBeDefined();
    const stub = await agentFor(env, child.id);

    const persisted = await runInDurableObject(stub, (_, state) =>
      state.storage.get("session-home:adopted"),
    );

    expect(persisted).not.toHaveProperty("spawnInstructionGrant");

    if (refused) {
      await expect
        .poll(async () => live(await readSession(child.id))?.runFailure?.detail)
        .toContain("instruction files are unavailable");
      expect(attempts).toHaveLength(1);
      expect(requests).toHaveLength(0);

      return;
    }

    await finished(child.id, "One model answer", 6_000);
    expect(attempts).toHaveLength(healthy ? 1 : 2);

    if (!healthy) {
      const [first, second] = attempts;

      if (first === undefined || second === undefined) throw new Error("Retry did not run");
      expect(second - first).toBeGreaterThanOrEqual(failure === "timeout" ? 1_590 : 90);
    }

    expect(await owner.spawnChild(root, input)).toMatchObject({ id: child.id });
    expect(requests).toHaveLength(1);
    expect(occurrences(requests[0], input.content)).toBe(1);
    expect(occurrences(requests[0], policy)).toBe(1);
  } finally {
    late.resolve(unavailable);
  }
});

it("does not refresh an expired grant when the original claim repairs begin", async () => {
  const owner = env.AGENT.getByName("owner");
  await owner.setSessionObjects(true, undefined, { web: true });
  const root = await claudeSession();
  const policy = "SENTINEL_RESOLVED_AFTER_EXPIRY";
  await editInstruction(root, "global", "AGENTS", null, policy);

  const requests = capturePolicyPayloads(() =>
    claude([{ type: "text", text: "Started after checking provenance" }], "end_turn"),
  );

  const input = { content: "Retry original begin", requestId: crypto.randomUUID() };
  const adopt = vi.spyOn(Agent.prototype, "adopt");
  const provenance = vi.spyOn(Agent.prototype, "instructionProvenance");
  vi.spyOn(Agent.prototype, "begin").mockResolvedValueOnce({
    error: "Simulated interrupted begin",
  });
  const parent = await agentFor(env, root);
  expect(await parent.spawnChild(root, input)).toMatchObject({
    error: "Simulated interrupted begin",
  });
  const original = adopt.mock.calls[0]?.[0].spawnInstructionGrant;

  if (original === undefined) throw new Error("Original grant missing");
  const currentTime = Date.now;
  const clock = vi.spyOn(Date, "now").mockImplementation(() => currentTime() + 31_000);

  try {
    const child = await parent.spawnChild(root, input);
    expect(child).toMatchObject({ id: original.child });
    await finished(original.child, "Started after checking provenance");
    expect(adopt).toHaveBeenCalledTimes(2);
    expect(adopt.mock.calls[1]?.[0].spawnInstructionGrant).toBeUndefined();
    expect(provenance).toHaveBeenCalledExactlyOnceWith(original.child);
    expect(requests).toHaveLength(1);
    expect(occurrences(requests[0], policy)).toBe(1);

    const persisted = await runInDurableObject(await agentFor(env, original.child), (_, state) =>
      state.storage.get("session-home:adopted"),
    );

    expect(persisted).toMatchObject({ spawnInstructionGrant: original });
  } finally {
    clock.mockRestore();
  }
});

it("does not use a grant for another prompt admitted under the begin request ID", async () => {
  const owner = env.AGENT.getByName("owner");
  await owner.setSessionObjects(true);
  const root = await claudeSession();
  const policy = "SENTINEL_NOT_FOR_REPLACED_BEGIN";
  await editInstruction(root, "global", "AGENTS", null, policy);
  const begin = Agent.prototype.begin;
  vi.spyOn(Agent.prototype, "begin").mockImplementationOnce(async function (this: Agent, input) {
    if (input.kind !== undefined && input.kind !== "worker")
      throw new Error("Expected worker begin");
    await this.deliver({ requestId: input.requestId, content: "Different content, same key" });

    return begin.call(this, input);
  });

  const provenance = vi.spyOn(Agent.prototype, "instructionProvenance").mockResolvedValue({
    allowed: false,
    reason: "No owner policy for this fixture",
  });

  const requests = capturePolicyPayloads(() =>
    claude([{ type: "text", text: "Answered without the grant" }], "end_turn"),
  );

  const child = await owner.spawnChild(root, {
    requestId: crypto.randomUUID(),
    content: "The original begin",
  });

  if (!child || "error" in child) throw new Error(JSON.stringify(child));
  await finished(child.id, "Answered without the grant");
  expect(provenance).toHaveBeenCalledExactlyOnceWith(child.id);
  expect(requests).toHaveLength(1);
  expect(occurrences(requests[0], "Different content, same key")).toBe(1);
  expect(occurrences(requests[0], policy)).toBe(0);
});

it("blocks generation when a new session host borrows provenance from an old owner", async () => {
  const owner = env.AGENT.getByName("owner");

  await owner.setSessionObjects(false, undefined, { web: true });
  const id = await claudeSession();

  const requests = capturePolicyPayloads(() =>
    claude([{ type: "text", text: "Unexpected answer" }], "end_turn"),
  );

  expect(isObjectSessionId(id)).toBe(true);
  await editInstruction(id, "global", "AGENTS", null, "SENTINEL_POLICY_DURING_OWNER_SKEW");
  const original = await instructionStatus(id);
  const secret = "SENTINEL_RPC_ERROR_DO_NOT_EMIT";

  const lookup = vi
    .spyOn(Agent.prototype, "instructionProvenance")
    .mockRejectedValue(
      new TypeError(`The RPC receiver does not implement "instructionProvenance". ${secret}`),
    );

  const stub = await agentFor(env, id);
  const refusals = captureInstructionRefusals();

  await prompt(id, "Do not answer without policy");
  await refusedGeneration(stub, id);
  expect(requests).toHaveLength(0);
  expect(lookup.mock.calls.slice(0, 2)).toEqual([[id], [id]]);
  expect(refusals()).toEqual([
    ['{"event":"instruction_request_refused","reason":"revision_or_rpc_failure"}'],
  ]);

  for (const privateText of [id, `session-${id}`, secret, "SENTINEL_POLICY_DURING_OWNER_SKEW"])
    expect(JSON.stringify(refusals())).not.toContain(privateText);
  lookup.mockRestore();
  expect(await instructionStatus(id)).toEqual(original);
});

it.each([true, false])(
  "checks durable legacy child provenance after cold start (parent origin present=%s)",
  async (known) => {
    const owner = env.AGENT.getByName("owner");
    await owner.setSessionObjects(false, undefined, { orchestrator: true });
    const parent = await claudeSession(true);
    const parentId = parsePublicId(parent);

    if (parentId === undefined) throw new Error("Expected a public parent ID");
    expect(isObjectSessionId(parent)).toBe(true);

    const policy = "SENTINEL_COLD_LEGACY_OWNER_POLICY";
    const crew = "SENTINEL_COLD_LEGACY_PARENT_CREW";
    const scope = instructions.scopeKeyForAddress(parent);

    if (scope === undefined) throw new Error("Expected a parent scope");
    await editInstruction(parent, "global", "AGENTS", null, policy);
    await editInstruction(parent, scope, "CREW", null, crew);

    const requests = capturePolicyPayloads((round) =>
      claude([{ type: "text", text: `Cold fixture answer ${round}` }], "end_turn"),
    );

    const child = mintObjectSessionId();
    const childName = sessionObjectName(child);
    const stub = env.AGENT.getByName(childName);
    expect(
      await stub.adopt({
        publicId: child,
        parentPublicId: parent,
        parentDepth: 0,
        kind: "worker",
        spawnKey: crypto.randomUUID(),
        model: "claude-haiku-5-5",
      }),
    ).toMatchObject({ publicId: child });
    await runInDurableObject(owner, async (_, state) => {
      await state.storage.put({
        [remoteParentKey(child)]: parent,
        [homeKey(child)]: childName,
      });

      if (!known) await state.storage.delete(sessionOriginKey(parentId));
      state.storage.sql.exec("DELETE FROM session_list_meta WHERE key = 'filled'");
    });
    expect(requests).toHaveLength(0);
    await abortAllDurableObjects();
    const cold: Array<{ cached: boolean; filled: boolean }> = [];
    const lookup = Agent.prototype.instructionProvenance;

    const provenance = vi
      .spyOn(Agent.prototype, "instructionProvenance")
      .mockImplementation(function (this: Agent, id) {
        cold.push({
          cached: this["trustedFacts"].has(id),
          filled: this["sessionList"]["meta"]("filled") !== undefined,
        });

        return lookup.call(this, id);
      });

    const refusals = captureInstructionRefusals();
    await prompt(child, "First request with cold owner");

    if (!known) {
      await refusedGeneration(env.AGENT.getByName(childName), child);
      await refusedGeneration(await agentFor(env, parent), parent);
      expect(requests).toHaveLength(0);
      expect(provenance.mock.calls).toEqual([[child], [parent]]);
      expect(cold).toEqual([
        { cached: false, filled: false },
        { cached: false, filled: false },
      ]);

      for (const result of provenance.mock.results)
        expect(await result.value).toMatchObject({ allowed: false, uncertain: true });

      const warmOwner = env.AGENT.getByName("owner");
      await runInDurableObject(warmOwner, (agent) => agent["sessionList"].setFilled());
      expect(await warmOwner.instructionProvenance(child)).toMatchObject({
        allowed: false,
        uncertain: true,
      });
      expect(cold.at(-1)).toEqual({ cached: true, filled: true });
      const line = ['{"event":"instruction_request_refused","reason":"ancestry_unavailable"}'];

      const generation = [
        line,
        ['{"event":"instruction_request_refused","reason":"source_missing"}'],
      ];

      expect(refusals()).toEqual(generation);

      await runInDurableObject(env.AGENT.getByName(childName), async (agent) => {
        await expect(agent.effectiveInstructionContext(child, 1)).rejects.toThrow(
          "instruction files are unavailable",
        );
        expect(refusals()).toEqual([...generation, line]);
        await expect(agent.instructionContext(child, 1, true)).rejects.toThrow(
          "instruction files are unavailable",
        );
        expect(refusals()).toEqual([...generation, line, line]);
      });

      return;
    }

    await finished(child, "Cold fixture answer 1");
    expect(cold).toEqual([{ cached: false, filled: false }]);
    expect(provenance).toHaveBeenCalledExactlyOnceWith(child);
    expect(requests).toHaveLength(1);
    expect(occurrences(requests[0], policy)).toBe(1);
    expect(occurrences(requests[0], crew)).toBe(1);

    await prompt(child, "Second request with warm owner");
    await finished(child, "Cold fixture answer 2");
    expect(requests).toHaveLength(2);
    expect(occurrences(requests[1], policy)).toBe(1);
    expect(refusals()).toEqual([]);
  },
);

it.each(["source_missing", "home_mismatch"] as const)(
  "logs %s only at the final generation refusal",
  async (reason) => {
    const owner = env.AGENT.getByName("owner");
    await owner.setSessionObjects(false, undefined, { web: true });
    const id = await claudeSession();
    const publicId = parsePublicId(id);

    if (publicId === undefined) throw new Error("Expected a public session ID");
    await runInDurableObject(owner, async (_, state) => {
      if (reason === "source_missing") await state.storage.delete(sessionOriginKey(publicId));
      else await state.storage.put(homeKey(id), sessionObjectName(mintObjectSessionId()));
    });
    await abortAllDurableObjects();

    const requests = capturePolicyPayloads(() =>
      claude([{ type: "text", text: "Unexpected answer" }], "end_turn"),
    );

    const refusals = captureInstructionRefusals();
    const host = env.AGENT.getByName(sessionObjectName(publicId));

    expect(
      await host.deliver({ content: "Do not answer", requestId: crypto.randomUUID() }),
    ).toMatchObject({ ok: true });
    await refusedGeneration(host, id);
    expect(requests).toHaveLength(0);
    expect(refusals()).toEqual([[`{"event":"instruction_request_refused","reason":"${reason}"}`]]);
  },
);

async function promptWithImages(id: string, content: string, ...data: string[]) {
  const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      content,
      images: data.map((image) => ({ mimeType: "image/png", data: image })),
      requestId: crypto.randomUUID(),
    }),
  });

  expect(sent.status).toBe(202);
}

it.each(["head", "get"] as const)(
  "replaces a historical R2 %s miss in the provider request and keeps later prompts and storage intact",
  async (method) => {
    const id = await claudeSession();

    const requests = capturePolicyPayloads((round) =>
      claude([{ type: "text", text: `Fixture answer ${round}` }], "end_turn"),
    );

    const data = [btoa("missing image"), btoa("live image")];

    const [missing, retained] = await storeImages(
      env.SCREENSHOTS,
      data.map((image) => ({ mimeType: "image/png", data: image })),
    );

    const missingKey = missing.data.slice(5);

    await promptWithImages(id, "Review these images", ...data);
    await finished(id, "Fixture answer 1");
    expect(requests).toHaveLength(1);

    const stored = (await readSession(id)).entries[0];

    expect(stored.model?.[0]).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "Review these images" }, missing, retained],
    });

    if (method === "head") await env.SCREENSHOTS.delete(missingKey);
    else
      await runInDurableObject(await agentFor(env, id), (agent) => {
        const bucket = agent["env"].SCREENSHOTS;
        const get = bucket.get.bind(bucket);
        vi.spyOn(bucket, "get").mockImplementation((key) =>
          key === missingKey ? Promise.resolve(null) : get(key),
        );
      });

    const warn = vi.spyOn(console, "warn");

    for (const round of [2, 3]) {
      const content = `Follow-up ${round}`;
      await prompt(id, content);
      await finished(id, `Fixture answer ${round}`);
      expect(requests).toHaveLength(round);
      expect(requests[round - 1].messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: "user",
            content: [expect.objectContaining({ type: "text", text: content })],
          }),
        ]),
      );

      if (round === 2)
        expect(requests[round - 1].messages).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              role: "user",
              content: [
                expect.objectContaining({ type: "text", text: "Review these images" }),
                expect.objectContaining({
                  type: "text",
                  text: "[Dolly: an image attached earlier in this conversation is no longer available.]",
                }),
                expect.objectContaining({
                  type: "image",
                  source: { type: "base64", media_type: "image/png", data: data[1] },
                }),
              ],
            }),
          ]),
        );
      expect((await readSession(id)).entries[0]).toEqual(stored);
      expect(
        warn.mock.calls.filter(([line]) => String(line).includes("historical_images_missing")),
      ).toEqual(
        Array.from({ length: round - 1 }, () => [
          '{"event":"historical_images_missing","count":1,"position":"history"}',
        ]),
      );
    }
  },
);

it.each(["head", "get"] as const)(
  "refuses a fresh prompt with one live and one missing image at R2 %s before calling the provider",
  async (method) => {
    const id = await claudeSession();

    const requests = capturePolicyPayloads(() =>
      claude([{ type: "text", text: "Unexpected answer" }], "end_turn"),
    );

    const data = [btoa("missing image"), btoa("live image")];

    const [missing, retained] = await storeImages(
      env.SCREENSHOTS,
      data.map((image) => ({ mimeType: "image/png", data: image })),
    );

    const read = await runInDurableObject(await agentFor(env, id), (agent) => {
      const bucket = agent["env"].SCREENSHOTS;
      const original = bucket[method].bind(bucket);

      return vi
        .spyOn(bucket, method)
        .mockImplementation((key: string) =>
          key === missing.data.slice(5) ? Promise.resolve(null) : original(key),
        );
    });

    await promptWithImages(id, "Review these images", ...data);
    await expect
      .poll(async () => live(await readSession(id))?.runFailure?.detail)
      .toBe(
        "An image attached to this prompt is no longer available. No model request was made. Attach the image again or remove it.",
      );
    expect(read.mock.calls).toEqual([[retained.data.slice(5)], [missing.data.slice(5)]]);
    expect(requests).toHaveLength(0);
  },
);

it("lets an unrelated prompt proceed after a missing image refused the previous run", async () => {
  const id = await claudeSession();

  const requests = capturePolicyPayloads(() =>
    claude([{ type: "text", text: "Follow-up answered" }], "end_turn"),
  );

  await runInDurableObject(await agentFor(env, id), (agent) => {
    vi.spyOn(agent["env"].SCREENSHOTS, "head").mockResolvedValueOnce(null);
  });

  await promptWithImages(id, "Refused image input", btoa("image fixture"));
  await expect
    .poll(async () => live(await readSession(id))?.runFailure?.detail)
    .toBe(
      "An image attached to this prompt is no longer available. No model request was made. Attach the image again or remove it.",
    );
  expect(requests).toHaveLength(0);
  const [object] = (await env.SCREENSHOTS.list()).objects;

  await env.SCREENSHOTS.delete(object.key);
  await prompt(id, "Unrelated question");
  await finished(id, "Follow-up answered");
  expect(requests).toHaveLength(1);
  expect(requests[0].messages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        role: "user",
        content: [
          expect.objectContaining({ type: "text", text: "Refused image input" }),
          expect.objectContaining({
            type: "text",
            text: "[Dolly: an image attached earlier in this conversation is no longer available.]",
          }),
        ],
      }),
    ]),
  );
});

it("refuses an unanswered image steer even when a text steer follows it at the same boundary", async () => {
  const id = await claudeSession();
  const gate = Promise.withResolvers<void>();

  const requests = capturePolicyPayloads(async (round) => {
    if (round !== 1) return claude([{ type: "text", text: "Unexpected answer" }], "end_turn");
    await gate.promise;

    return claude(
      [
        {
          type: "tool_use",
          id: "toolu_fixture",
          name: "retitle_session",
          input: { title: "Fixture title" },
        },
      ],
      "tool_use",
    );
  });

  try {
    await prompt(id, "Start a turn");
    await expect.poll(() => requests.length).toBe(1);
    await promptWithImages(id, "Image steer", btoa("steered image"));
    await prompt(id, "Text steer", true);
    const [object] = (await env.SCREENSHOTS.list()).objects;

    await env.SCREENSHOTS.delete(object.key);
  } finally {
    gate.resolve();
  }

  await expect
    .poll(async () => live(await readSession(id))?.runFailure?.detail)
    .toBe(
      "An image attached to this prompt is no longer available. No model request was made. Attach the image again or remove it.",
    );
  expect(requests).toHaveLength(1);
  expect((await readSession(id)).entries.flatMap(({ model }) => model ?? [])).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ role: "user", content: "Text steer" }),
      expect.objectContaining({
        role: "user",
        content: [
          expect.objectContaining({ type: "text", text: "Image steer" }),
          expect.objectContaining({ type: "image", mimeType: "image/png" }),
        ],
      }),
    ]),
  );
});

it.each(["fresh", "retry", "legacy"] as const)(
  "refuses a missing screenshot within its %s tool run but substitutes it on the next prompt",
  { timeout: 15_000 },
  async (scenario) => {
    await abortAllDurableObjects();
    let screenshot: string | undefined;
    const release = Promise.withResolvers<void>();
    const open = Harness.open;
    const data = btoa("fixture screenshot");

    vi.spyOn(Harness, "open").mockImplementation((storage, options, context) => {
      const registry = createRegistry();

      for (const extension of options.registry.snapshot().installed())
        registry.install({
          ...extension,
          tools: extension.tools?.map((tool) =>
            tool.name === "retitle_session"
              ? {
                  ...tool,
                  execute: async () => {
                    const images = await storeImages(env.SCREENSHOTS, [
                      { mimeType: "image/png", data },
                    ]);

                    screenshot = images[0].data.slice(5);
                    await release.promise;

                    return { output: images };
                  },
                }
              : tool,
          ),
        });

      return open(storage, { ...options, registry }, context);
    });

    const id = await claudeSession();
    const duringRun = scenario === "retry" ? 2 : 1;

    const requests = capturePolicyPayloads(async (round) => {
      if (round === 1)
        return claude(
          [
            {
              type: "tool_use",
              id: "toolu_fixture",
              name: "retitle_session",
              input: { title: "Fixture" },
            },
          ],
          "tool_use",
        );

      if (scenario === "retry" && round === 2) {
        if (screenshot === undefined) throw new Error("Missing fixture screenshot");
        await env.SCREENSHOTS.delete(screenshot);

        return new Response(
          'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Provider overloaded"}}\n\n',
          { headers: { "content-type": "text/event-stream" } },
        );
      }

      return claude([{ type: "text", text: "Follow-up answered" }], "end_turn");
    });

    try {
      await prompt(id, "Start a tool round");
      await expect.poll(() => screenshot).toBeDefined();

      if (scenario === "legacy")
        await runInDurableObject(await agentFor(env, id), async (agent) => {
          const conversation = await agent["conversationOf"](id);

          if (conversation === undefined) throw new Error("Missing session conversation");
          await agent["harness"].commit(async (tx) => {
            const run = (await tx.doc(LiveDoc, conversation)).run;

            if (run?.turns !== 1) throw new Error("Expected a live tool round");
            run.turns = 0;
          }, BACKGROUND_CONTEXT);
        });

      if (screenshot === undefined) throw new Error("Missing fixture screenshot");

      if (scenario !== "retry") await env.SCREENSHOTS.delete(screenshot);
    } finally {
      release.resolve();
    }

    await expect
      .poll(async () => live(await readSession(id))?.runFailure?.detail, { timeout: 8_000 })
      .toBe(
        "A tool screenshot is no longer available. No model request was made. Run the tool again.",
      );
    expect(requests).toHaveLength(duringRun);

    await prompt(id, "Unrelated question");
    await finished(id, "Follow-up answered");
    expect(requests).toHaveLength(duringRun + 1);
    expect(requests.at(-1)?.messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "user",
          content: expect.arrayContaining([
            expect.objectContaining({
              type: "tool_result",
              tool_use_id: "toolu_fixture",
              content:
                "[Dolly: an image attached earlier in this conversation is no longer available.]",
            }),
          ]),
        }),
      ]),
    );
  },
);

it.each(["head", "get", "body"] as const)(
  "retries an R2 %s that throws once and sends the real image in exactly one provider request",
  async (method) => {
    const id = await claudeSession();

    const requests = capturePolicyPayloads(() =>
      claude([{ type: "text", text: "Image received" }], "end_turn"),
    );

    const read = await runInDurableObject(await agentFor(env, id), (agent) => {
      const bucket = agent["env"].SCREENSHOTS;
      const error = new Error("Read failed");

      if (method !== "body") return vi.spyOn(bucket, method).mockRejectedValueOnce(error);
      const get = bucket.get.bind(bucket);

      return vi.spyOn(bucket, "get").mockImplementationOnce(async (key) => {
        const object = await get(key);

        if (object) vi.spyOn(object, "arrayBuffer").mockRejectedValueOnce(error);

        return object;
      });
    });

    const data = btoa("image fixture");

    await promptWithImages(id, "Review this image", data);
    await finished(id, "Image received");
    expect(read).toHaveBeenCalledTimes(2);
    expect(requests).toHaveLength(1);
    expect(requests[0].messages).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: "user",
          content: [
            expect.objectContaining({ type: "text", text: "Review this image" }),
            expect.objectContaining({
              type: "image",
              source: { type: "base64", media_type: "image/png", data },
            }),
          ],
        }),
      ]),
    );
  },
);

it.each(["head", "get"] as const)(
  "refuses a later prompt when reading a historical image throws twice at the R2 %s",
  async (method) => {
    const id = await claudeSession();

    const requests = capturePolicyPayloads(() =>
      claude([{ type: "text", text: "Image received" }], "end_turn"),
    );

    await promptWithImages(id, "Review this image", btoa("image fixture"));
    await finished(id, "Image received");
    expect(requests).toHaveLength(1);

    const read = await runInDurableObject(await agentFor(env, id), (agent) =>
      vi.spyOn(agent["env"].SCREENSHOTS, method).mockRejectedValue(new Error("Read failed")),
    );

    const refusals = captureInstructionRefusals();

    await prompt(id, "Follow up on the image");
    await expect
      .poll(async () => live(await readSession(id))?.runFailure?.detail)
      .toBe(
        "An attachment in this conversation couldn't be loaded. No model request was made. Try again.",
      );
    expect(read).toHaveBeenCalledTimes(2);
    expect(requests).toHaveLength(1);
    expect(refusals()).toEqual([]);
  },
);

it("stops during attachment backoff without retrying or calling the model", async () => {
  const id = await claudeSession();

  const requests = capturePolicyPayloads(() =>
    claude([{ type: "text", text: "Unexpected answer" }], "end_turn"),
  );

  const refusals = captureInstructionRefusals();
  const headKeys: string[] = [];
  const realSetTimeout = globalThis.setTimeout;
  let waitingForBackoff = false;
  let heldTimer: ReturnType<typeof setTimeout> | undefined;

  await runInDurableObject(await agentFor(env, id), (agent) => {
    const bucket = agent["env"].SCREENSHOTS;
    const head = bucket.head.bind(bucket);

    vi.spyOn(bucket, "head").mockImplementation(async (key) => {
      headKeys.push(key);

      if (headKeys.length !== 1) return head(key);

      waitingForBackoff = true;
      throw new Error("Read failed");
    });
  });

  vi.spyOn(globalThis, "setTimeout").mockImplementation((handler, ms, ...args) => {
    if (!waitingForBackoff || ms === undefined || ms < 50 || ms > 150)
      return realSetTimeout(() => handler(...args), ms);

    waitingForBackoff = false;
    heldTimer = realSetTimeout(() => handler(...args), 15_000);

    return heldTimer;
  });

  const cancelTimer = vi.spyOn(globalThis, "clearTimeout");

  try {
    const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        content: "Review this screenshot",
        images: [{ mimeType: "image/png", data: btoa("image") }],
        requestId: crypto.randomUUID(),
      }),
    });

    expect(sent.status).toBe(202);
    await expect.poll(() => heldTimer).toBeDefined();
    const timer = heldTimer;

    expect(live(await readSession(id))?.run).toBeDefined();

    const stopped = await SELF.fetch(`https://worker/api/sessions/${id}/abort`, {
      method: "POST",
      headers,
    });

    expect(stopped.status).toBe(200);
    await expect.poll(() => cancelTimer.mock.calls.some(([id]) => id === timer)).toBe(true);
    await expect.poll(async () => live(await readSession(id))?.run).toBeUndefined();
    expect(live(await readSession(id))?.runFailure).toMatchObject({ reason: "aborted" });
    expect(headKeys).toHaveLength(1);
    expect(requests).toHaveLength(0);
    expect(refusals()).toEqual([]);
  } finally {
    clearTimeout(heldTimer);
  }
});

it("aborts an in-flight image retry and does not let that image poison the next run", async () => {
  const id = await claudeSession();

  const requests = capturePolicyPayloads(() =>
    claude([{ type: "text", text: "Follow-up answered" }], "end_turn"),
  );

  const held = Promise.withResolvers<null>();

  const head = await runInDurableObject(await agentFor(env, id), (agent) =>
    vi
      .spyOn(agent["env"].SCREENSHOTS, "head")
      .mockRejectedValueOnce(new Error("Read failed"))
      .mockReturnValueOnce(held.promise),
  );

  try {
    await promptWithImages(id, "Review this image", btoa("image fixture"));
    await expect.poll(() => head.mock.calls.length).toBe(2);
    expect(live(await readSession(id))?.run).toBeDefined();

    const stopped = await SELF.fetch(`https://worker/api/sessions/${id}/abort`, {
      method: "POST",
      headers,
    });

    expect(stopped.status).toBe(200);
    await expect.poll(async () => live(await readSession(id))?.run).toBeUndefined();
    expect(live(await readSession(id))?.runFailure).toMatchObject({ reason: "aborted" });
    expect(head).toHaveBeenCalledTimes(2);
    expect(requests).toHaveLength(0);
  } finally {
    held.resolve(null);
  }

  const [object] = (await env.SCREENSHOTS.list()).objects;
  await env.SCREENSHOTS.delete(object.key);
  await prompt(id, "Unrelated question");
  await finished(id, "Follow-up answered");
  expect(requests).toHaveLength(1);
  expect(requests[0].messages).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        role: "user",
        content: [
          expect.objectContaining({ type: "text", text: "Review this image" }),
          expect.objectContaining({
            type: "text",
            text: "[Dolly: an image attached earlier in this conversation is no longer available.]",
          }),
        ],
      }),
    ]),
  );
});

it("does not retry an image GET after using its one retry to recover HEAD", async () => {
  const id = await claudeSession();

  const requests = capturePolicyPayloads(() =>
    claude([{ type: "text", text: "Unexpected answer" }], "end_turn"),
  );

  const { head, get } = await runInDurableObject(await agentFor(env, id), (agent) => {
    const bucket = agent["env"].SCREENSHOTS;

    return {
      head: vi.spyOn(bucket, "head").mockRejectedValueOnce(new Error("HEAD failed")),
      get: vi.spyOn(bucket, "get").mockRejectedValueOnce(new Error("GET failed")),
    };
  });

  await promptWithImages(id, "Review this image", btoa("image fixture"));
  await expect
    .poll(async () => live(await readSession(id))?.runFailure?.detail)
    .toBe(
      "An attachment in this conversation couldn't be loaded. No model request was made. Try again.",
    );
  expect(head).toHaveBeenCalledTimes(2);
  expect(get).toHaveBeenCalledTimes(1);
  expect(requests).toHaveLength(0);
});

it.each(["recover", "exhaust", "mixed"] as const)(
  "logs head recoveries independently of the final refusal after both retry paths (%s)",
  async (outcome) => {
    await env.AGENT.getByName("owner").setSessionObjects(false, undefined, {
      web: true,
      orchestrator: outcome === "mixed",
    });
    const id = await claudeSession(outcome === "mixed");
    const policy = "SENTINEL_POLICY_AFTER_RETRIES";
    const scope = instructions.scopeKeyForAddress(id);

    if (scope === undefined) throw new Error("Missing fixture instruction scope");
    const agentsHead = `v1/${scope}/AGENTS/head`;
    const notesHead = `v1/${scope}/NOTES/head`;

    if (outcome === "mixed") await editInstruction(id, scope, "NOTES", null, "Fixture notes");
    await editInstruction(id, "global", "AGENTS", null, policy);

    const requests = capturePolicyPayloads(() =>
      claude([{ type: "text", text: "Recovered answer" }], "end_turn"),
    );

    const provenance = vi
      .spyOn(Agent.prototype, "instructionProvenance")
      .mockRejectedValueOnce(new Error("Transient provenance RPC failure"));

    const { get, original } = await instructionBucket(id);
    let attempts = 0;
    let notesAttempts = 0;
    const notesError = new Error("R2 GET failed: 504 Fixture notes unavailable");

    get.mockImplementation(async (key, options) => {
      if (outcome === "mixed" ? key === agentsHead : key === PREFLIGHT_HEAD) {
        if (++attempts === 1 || outcome === "exhaust") throw instructionGetError();

        if (outcome === "mixed") return null;
      }

      if (outcome === "mixed" && key === notesHead) {
        notesAttempts++;
        throw notesError;
      }

      return original(key, options);
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    const refusals = () =>
      warn.mock.calls.filter(([line]) => String(line).includes("instruction_request_refused"));

    vi.spyOn(Math, "random").mockReturnValue(0);
    await prompt(id, "Exercise both retry paths");

    if (outcome === "recover") {
      await finished(id, "Recovered answer");
      expect(requests).toHaveLength(1);
      expect(occurrences(requests[0], policy)).toBe(1);
      expect(refusals()).toEqual([]);
    } else {
      await refusedGeneration(await agentFor(env, id), id, 2_500);
      expect(requests).toHaveLength(0);
      expectStorageRefusal(
        refusals(),
        "storage_transient_exhausted",
        Array.from({ length: outcome === "mixed" ? notesAttempts : attempts }, () => ({
          name: "Error",
          message: outcome === "mixed" ? notesError.message : instructionGetError().message,
        })),
      );
    }

    const recoveries = warn.mock.calls.filter(([line]) =>
      String(line).includes("instruction_read_recovered"),
    );

    if (outcome === "exhaust") {
      expect(recoveries).toEqual([]);
    } else {
      expect(recoveries).toEqual([[expect.any(String)]]);
      const row: unknown = JSON.parse(String(recoveries[0]?.[0]));
      expect(row).toEqual({
        event: "instruction_read_recovered",
        storageRead: {
          attempts: [{ name: "Error", message: instructionGetError().message }],
          attemptCount: 2,
          elapsedMs: expect.any(Number),
        },
      });
    }

    if (outcome === "mixed") expect(notesAttempts).toBe(3);
    expect(provenance.mock.calls).toEqual([[id], [id]]);
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(attempts).toBeLessThanOrEqual(3);
  },
);

it.each([true, false])(
  "waits for Pi to settle a retry-classified provenance error (recovers=%s)",
  { timeout: 30_000 },
  async (recovers) => {
    const id = await claudeSession();
    const stub = await agentFor(env, id);
    const detail = "internal error: SENTINEL_LOCAL_PROVENANCE_ERROR";

    const requests = capturePolicyPayloads(() =>
      claude([{ type: "text", text: "Recovered provenance" }], "end_turn"),
    );

    const refusals = captureInstructionRefusals();

    const lookup = await runInDurableObject(stub, (agent) => {
      const read = vi.fn(agent["instructionLocalSource"].bind(agent));
      agent["instructionLocalSource"] = read;

      return recovers
        ? read.mockRejectedValueOnce(new Error(detail))
        : read.mockRejectedValue(new Error(detail));
    });

    await prompt(id, "Retry local provenance");
    const retries = recovers ? 1 : TRANSIENT_RETRIES;

    for (let attempt = 1; attempt <= retries; attempt += 1) {
      const retry = async () => live(await readSession(id))?.generation;
      await expect
        .poll(retry, { timeout: 10_000 })
        .toMatchObject({ attempt, retry: { error: detail } });
      expect(refusals()).toEqual([]);
      expect(requests).toHaveLength(0);
    }

    if (recovers) {
      await expect.poll(() => requests.length, { timeout: 5_000 }).toBe(1);
      await finished(id, "Recovered provenance");
      expect(requests).toHaveLength(1);
      expect(refusals()).toEqual([]);
      expect(lookup).toHaveBeenCalledTimes(2);
    } else {
      await expect
        .poll(async () => live(await readSession(id))?.runFailure?.detail, { timeout: 10_000 })
        .toBe(detail);
      expect(requests).toHaveLength(0);
      expect(lookup).toHaveBeenCalledTimes(retries + 1);
      await expect
        .poll(refusals)
        .toEqual([['{"event":"instruction_request_refused","reason":"revision_or_rpc_failure"}']]);
    }
  },
);

it.each([false, true])(
  "settles the original overflow-classified refusal after compaction (recovers=%s)",
  async (recovers) => {
    const id = await claudeSession();
    const stub = await agentFor(env, id);
    const policy = "SENTINEL_OVERFLOW_PROVENANCE_POLICY";
    const base = await editInstruction(id, "global", "AGENTS", null, policy);
    const detail = "prompt is too long: SENTINEL_OVERFLOW_PROVENANCE_ERROR";
    const priorAnswer = "Prior answer: " + "more test output ".repeat(2800);
    const summary = "Compaction summary after the overflow";
    const answer = "Continued after overflow compaction";

    const requests = capturePolicyPayloads((round) =>
      claude(
        [
          {
            type: "text",
            text: ["First answer", priorAnswer, summary, answer][round - 1] ?? "Unexpected request",
          },
        ],
        "end_turn",
      ),
    );

    await prompt(id, "Old prompt to compact");
    await finished(id, "First answer");
    await prompt(id, "Recent work: " + "test fixture ".repeat(2000));
    await finished(id, priorAnswer);
    const refusals = captureInstructionRefusals();

    const lookup = await runInDurableObject(stub, (agent) => {
      const read = agent["instructionAudience"].bind(agent);
      const fixture = vi.fn(read).mockRejectedValueOnce(new Error(detail));

      if (!recovers) {
        fixture.mockImplementationOnce(async (target) => {
          expect(refusals()).toEqual([]);

          const edit = await instructions.writeFile(agent["env"], "global", "AGENTS", {
            base,
            reason: "Make the existing compaction policy stale",
            text: "Updated fixture policy",
            actor: { kind: "owner" },
          });

          expect(edit.kind).toBe("ok");

          return read(target);
        });
      }

      agent["instructionAudience"] = fixture;

      return fixture;
    });

    await prompt(id, "Continue after provenance failure");

    if (recovers) {
      await finished(id, answer);
      expect(requests).toHaveLength(4);
      expect(occurrences(requests[2], policy)).toBe(0);
      expect(occurrences(requests[3], policy)).toBe(1);
      expect(
        (await readSession(id)).entries.filter((entry) => entry.kind === "pi.compaction"),
      ).toMatchObject([{ data: { reason: "overflow" } }]);
      expect(refusals()).toEqual([]);
    } else {
      await expect.poll(async () => live(await readSession(id))?.runFailure?.detail).toBe(detail);
      expect(lookup).toHaveBeenCalledTimes(2);
      expect(requests).toHaveLength(2);
      expect(refusals()).toEqual([
        ['{"event":"instruction_request_refused","reason":"revision_or_rpc_failure"}'],
      ]);
    }
  },
);

it("counts a compaction decline without counting the degraded effective context", async () => {
  const id = await claudeSession();
  const stub = await agentFor(env, id);
  const filler = "long fixture answer ".repeat(3000);

  const requests = capturePolicyPayloads((round) =>
    claude([{ type: "text", text: round === 1 ? "Initial answer" : filler }], "end_turn"),
  );

  await prompt(id, "First range entry");
  await finished(id, "Initial answer");
  await prompt(id, "Second range entry");
  await finished(id, filler);
  const refusals = captureInstructionRefusals();
  const heads = vi.spyOn(instructions, "readHeads").mockResolvedValue({ kind: "unavailable" });
  const effective = await stub.effectiveInstructionContext(id, 1);
  expect(effective).toMatchObject({
    status: "applied",
    sections: expect.arrayContaining([expect.objectContaining({ status: "unavailable" })]),
  });
  expect(refusals()).toEqual([]);
  heads.mockClear();

  await runInDurableObject(stub, async (agent) => {
    const local = await agent["conversationOf"](id);

    if (local === undefined) throw new Error("Session missing");
    const handle = await agent["harness"].conversation(local, BACKGROUND_CONTEXT);

    if (handle === undefined) throw new Error("Conversation missing");
    const task = await handle.compact(undefined, BACKGROUND_CONTEXT);
    await agent["harness"].waitForTask(task, BACKGROUND_CONTEXT);
  });
  expect(requests).toHaveLength(2);
  expect(heads).toHaveBeenCalledOnce();
  expect(refusals()).toEqual([
    ['{"event":"instruction_request_refused","reason":"storage_unavailable"}'],
  ]);
});

it.each([
  ["decline", false],
  ["decline", true],
  ["storage decline", false],
  ["storage decline", true],
  ["summary pre", false],
  ["summary pre", true],
  ["summary post", false],
  ["storage summary post", false],
  ["rejected lookup", true],
  ["rejected lookup", false],
] as const)(
  "counts only committed compaction outcomes (%s, recovers=%s)",
  async (point, recovers) => {
    const id = await claudeSession();
    const stub = await agentFor(env, id);
    const filler = "long fixture answer ".repeat(3000);
    const policy = "SENTINEL_COMPACTION_GENERATION_ONLY";
    await editInstruction(id, "global", "AGENTS", null, policy);

    const requests = capturePolicyPayloads((round) => {
      const text = ["Initial answer", filler][round - 1] ?? "Fixture summary";

      return claude([{ type: "text", text }], "end_turn");
    });

    await prompt(id, "First compacted entry");
    await finished(id, "Initial answer");
    await prompt(id, "Second compacted entry");
    await finished(id, filler);
    expect(occurrences(requests[0], policy)).toBe(1);
    expect(occurrences(requests[1], policy)).toBe(1);
    const refusals = captureInstructionRefusals();
    let interrupted: number | undefined;
    let closed: string | undefined;
    const heads = instructions.readHeads;
    const decline = point === "decline" || point === "storage decline";
    const summaryPost = point === "summary post" || point === "storage summary post";
    const restart = decline || point === "summary pre";
    const storageFailure = point.startsWith("storage ");
    const attempts = [{ name: "Error", message: "Forbidden", status: 403 }];
    let reads = 0;

    vi.spyOn(instructions, "readHeads").mockImplementation((...args) => {
      reads++;

      if (
        (decline && (!recovers || reads === 1)) ||
        (point === "summary pre" && reads > 1 && (!recovers || reads === 2)) ||
        (summaryPost && requests.length >= 3)
      )
        return Promise.resolve(
          storageFailure
            ? {
                kind: "unavailable",
                reason: "storage_read_error",
                storageRead: { attempts, attemptCount: 1, elapsedMs: 20 },
              }
            : { kind: "unavailable" },
        );

      return heads(...args);
    });

    const task = await runInDurableObject(stub, async (agent) => {
      if (point === "rejected lookup") {
        const lookup = vi.fn(agent["instructionAudience"].bind(agent));
        const error = new Error("SENTINEL_REJECTED_COMPACTION_LOOKUP");
        agent["instructionAudience"] = recovers
          ? lookup.mockRejectedValueOnce(error)
          : lookup.mockRejectedValue(error);
      }

      if (restart) {
        const stage = agent["stageInstructionRefusal"].bind(agent);
        agent["stageInstructionRefusal"] = (task, refusal) => {
          stage(task, refusal);
          interrupted = task;
          void agent["harness"].closed.then((end) => {
            closed = end.kind;
          });
          void agent["harness"].close(BACKGROUND_CONTEXT);
        };
      }

      const local = await agent["conversationOf"](id);

      if (local === undefined) throw new Error("Session missing");
      const handle = await agent["harness"].conversation(local, BACKGROUND_CONTEXT);

      if (handle === undefined) throw new Error("Conversation missing");

      return handle.compact(undefined, BACKGROUND_CONTEXT);
    });

    if (restart) {
      await expect.poll(() => interrupted).toBe(task);
      await expect.poll(() => closed).toBe("closed");
      expect(refusals()).toEqual([]);
      expect(requests).toHaveLength(2);
      await abortAllDurableObjects();
    }

    const outcome = await runInDurableObject(await agentFor(env, id), async (agent) => {
      const result = await agent["harness"].waitForTask(task, BACKGROUND_CONTEXT);

      return result.state.outcome;
    });

    expect(requests).toHaveLength(recovers || summaryPost ? 3 : 2);

    if (requests.length === 3) expect(occurrences(requests[2], policy)).toBe(0);

    if (recovers) {
      expect(outcome).toMatchObject({
        status: "completed",
        result: { submissionId: expect.any(Number) },
      });
      expect(refusals()).toEqual([]);
    } else {
      expect(outcome.status).toBe(decline ? "completed" : "failed");

      if (storageFailure) {
        expectStorageRefusal(refusals(), "storage_read_error", attempts, 20);

        return;
      }

      const reason =
        point === "rejected lookup" ? "revision_or_rpc_failure" : "storage_unavailable";

      expect(refusals()).toEqual([
        [JSON.stringify({ event: "instruction_request_refused", reason })],
      ]);
    }
  },
);

it.each([
  ["summary", "pre"],
  ["summary", "post"],
  ["deferred", "pre"],
  ["deferred", "post"],
] as const)("fences %s %s without logging outside a Pi task", async (purpose, point) => {
  const id = await claudeSession();

  const requests = capturePolicyPayloads(() =>
    claude([{ type: "text", text: "Fence setup answer" }], "end_turn"),
  );

  await prompt(id, "Create a provider session");
  await finished(id, "Fence setup answer");
  const refusals = captureInstructionRefusals();

  await runInDurableObject(await agentFor(env, id), async (agent) => {
    const local = await agent["conversationOf"](id);

    if (local === undefined) throw new Error("Session missing");
    const provider = await agent["harness"].snapshot(ProviderDoc, local, BACKGROUND_CONTEXT);
    const model = anthropicProvider().getModels()[0];

    if (provider === undefined || model === undefined) throw new Error("Provider fixture missing");
    const registry = createModels();

    const result: AssistantMessage = {
      role: "assistant",
      provider: model.provider,
      api: model.api,
      model: model.id,
      stopReason: "stop",
      timestamp: Date.now(),
      content: [{ type: "text", text: "Discarded result" }],
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };

    const heads = vi.spyOn(instructions, "readHeads");

    const failHeads = () => heads.mockResolvedValueOnce({ kind: "unavailable" });

    const complete = async () => {
      if (point === "post") failHeads();

      return result;
    };

    const summary = vi.spyOn(registry, "completeSimple").mockImplementation(complete);
    const poll = vi.spyOn(registry, "fetchDeferred").mockImplementation(complete);
    const cancel = vi.spyOn(registry, "cancelDeferred").mockResolvedValue(undefined);

    const wrapped = new InstructionRequests().wrap(registry, (session, use) =>
      agent["checkInstructionEpoch"](session, use),
    );

    if (point === "pre") failHeads();

    const answer =
      purpose === "summary"
        ? await wrapped.completeSimple(model, { messages: [] }, { sessionId: provider.sessionId })
        : await wrapped.fetchDeferred(model, {
            provider: model.provider,
            api: model.api,
            modelId: model.id,
            id: "fence-fixture",
            data: { instructionProviderSession: provider.sessionId },
          });

    expect(answer).toMatchObject({
      stopReason: "error",
      errorMessage: INSTRUCTIONS_UNAVAILABLE,
      content: [],
    });
    expect(summary).toHaveBeenCalledTimes(point === "post" && purpose === "summary" ? 1 : 0);
    expect(poll).toHaveBeenCalledTimes(point === "post" && purpose === "deferred" ? 1 : 0);
    expect(cancel).toHaveBeenCalledTimes(point === "pre" && purpose === "deferred" ? 1 : 0);
    expect(heads).toHaveBeenCalledTimes(point === "pre" ? 1 : 2);
    expect(await agent["checkInstructionEpoch"]("missing-context", purpose)).toBe(
      "The model request has no instruction context.",
    );
    expect(await agent["checkInstructionEpoch"](`${provider.sessionId}:stale`, purpose)).toBe(
      "Context changed; the previous model result was discarded.",
    );
  });
  expect(requests).toHaveLength(1);
  expect(refusals()).toEqual([]);
});

const fenceRefusals = ["pre", "post", "storage-pre", "storage-post"] as const;

it.each(fenceRefusals)("logs the committed deferred %s-fence refusal", async (phase) => {
  const typed = phase.startsWith("storage-");
  const point = phase.endsWith("pre") ? "pre" : "post";

  const resultFor = (
    model: Pick<AssistantMessage, "provider" | "api"> & { id: string },
  ): AssistantMessage => ({
    role: "assistant",
    provider: model.provider,
    api: model.api,
    model: model.id,
    stopReason: "stop",
    timestamp: Date.now(),
    content: [{ type: "text", text: "Uncommitted deferred response" }],
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  });

  const heads = vi.spyOn(instructions, "readHeads");

  const attempts = [{ name: "Error", message: "Service unavailable", status: 503 }];

  const failHeads = () =>
    heads.mockResolvedValueOnce(
      typed
        ? {
            kind: "unavailable",
            reason: "storage_transient_exhausted",
            storageRead: { attempts, attemptCount: 1, elapsedMs: 20 },
          }
        : { kind: "unavailable" },
    );

  const refusals = captureInstructionRefusals();
  const calls = { stream: 0, fetch: 0, cancel: 0 };
  const wrap = InstructionRequests.prototype.wrap;

  vi.spyOn(InstructionRequests.prototype, "wrap").mockImplementation(function (
    this: InstructionRequests,
    models,
    check,
    ...exclusions
  ) {
    vi.spyOn(models, "streamSimple").mockImplementation((model) => {
      calls.stream++;
      const stream = createAssistantMessageEventStream();
      stream.end({
        ...resultFor(model),
        stopReason: "deferred",
        content: [],
        deferred: {
          provider: model.provider,
          api: model.api,
          modelId: model.id,
          id: "fixture",
          pollAfterMs: 1,
        },
      });

      return stream;
    });
    vi.spyOn(models, "fetchDeferred").mockImplementation(async (model) => {
      calls.fetch++;

      if (point === "post") failHeads();

      return resultFor(model);
    });
    vi.spyOn(models, "cancelDeferred").mockImplementation(async () => {
      calls.cancel++;
    });

    return wrap.call(
      this,
      models,
      (session, purpose) => {
        if (purpose === "deferred" && point === "pre") failHeads();

        return check(session, purpose);
      },
      ...exclusions,
    );
  });
  await abortAllDurableObjects();
  const id = await claudeSession();
  await prompt(id, "Require deferred instructions");
  await expect
    .poll(async () => live(await readSession(id))?.runFailure?.detail)
    .toBe(INSTRUCTIONS_UNAVAILABLE);
  expect(calls).toEqual({
    stream: 1,
    fetch: point === "post" ? 1 : 0,
    cancel: point === "pre" ? 1 : 0,
  });

  if (typed) expectStorageRefusal(refusals(), "storage_transient_exhausted", attempts, 20);
  else
    expect(refusals()).toEqual([
      ['{"event":"instruction_request_refused","reason":"storage_unavailable"}'],
    ]);
});

it("reports unsupported host and caller revisions without resetting", async () => {
  const id = await claudeSession();
  vi.spyOn(Agent.prototype, "effectiveInstructionContext").mockRejectedValueOnce(
    new TypeError('The RPC receiver does not implement "effectiveInstructionContext".'),
  );
  vi.spyOn(Agent.prototype, "instructionContext").mockRejectedValueOnce(
    new TypeError('The RPC receiver does not implement "instructionContext".'),
  );

  const effective = await SELF.fetch(`https://worker/api/instructions/effective?session=${id}`, {
    headers,
  });

  expect(await effective.json()).toMatchObject({ status: "not-applied", sections: [] });

  const reset = await SELF.fetch(`https://worker/api/instructions/${id}/reset`, {
    method: "POST",
    headers,
  });

  expect(reset.status).toBe(409);
  const stub = await agentFor(env, id);
  expect(await stub.instructionContext(id, 0, true)).toEqual({ status: "not-applied" });
  expect(await stub.effectiveInstructionContext(id, 0)).toEqual({ status: "not-applied" });
  expect(await instructionStatus(id)).toEqual({
    epoch: 0,
    status: "applied",
    appliedAt: null,
    cause: null,
    lastReset: null,
  });
});

it.each([false, true])(
  "applies a busy reset at its boundary and an idle reset immediately (own object=%s)",
  async (remote) => {
    if (remote)
      await env.AGENT.getByName("owner").setSessionObjects(false, undefined, {
        orchestrator: true,
      });

    const policy = "SENTINEL_MANUAL_RESET_POLICY";
    const old = "SENTINEL_RESET_NOTES";
    const busy = Promise.withResolvers<void>();

    const requests = capturePolicyPayloads(async (round) => {
      if (round === 1) await busy.promise;

      return claude(
        [{ type: "text", text: round === 1 ? "In-flight answer" : `Answer ${round}` }],
        "end_turn",
      );
    });

    const id = await claudeSession(true);
    expect(isObjectSessionId(id)).toBe(remote);
    const agent = await agentFor(env, id);
    const local = await runInDurableObject(agent, (instance) => instance["conversationOf"](id));
    const scope = instructions.scopeKeyForAddress(remote ? id : String(local));

    if (scope === undefined) throw new Error("Expected a scope address");
    await editInstruction(id, "global", "AGENTS", null, policy);
    const originalNote = await editInstruction(id, scope, "NOTES", null, old);
    await prompt(id, "Before busy reset");
    await expect.poll(() => requests.length).toBe(1);
    const pending = await instructionStatus(id, "reset");
    expect(pending.status).toBe("pending");
    expect(await instructionStatus(id, "reset")).toEqual(pending);
    expect(await instructionStatus(id)).toMatchObject({
      status: "pending",
      cause: null,
      lastReset: null,
    });

    const pendingNote = await editInstruction(
      id,
      scope,
      "NOTES",
      originalNote,
      `${old} pending edit`,
    );

    const effectiveWhilePending = await agent.effectiveInstructionContext(id, 1);
    busy.resolve();
    await finished(id, "In-flight answer");
    expect(await instructionStatus(id)).toMatchObject({
      epoch: pending.epoch,
      status: "applied",
      cause: "reset",
      lastReset: { epoch: pending.epoch, appliedAt: expect.any(Number) },
    });
    await prompt(id, "After busy reset");
    await finished(id, "Answer 2");
    expect(effectiveWhilePending).toMatchObject({
      sections: expect.arrayContaining([
        expect.objectContaining({ source: "notes", revisionId: pendingNote, status: "excluded" }),
      ]),
    });
    expect(occurrences(requests[0], old)).toBe(1);
    expect(occurrences(requests[1], old)).toBe(0);
    expect(await agent.effectiveInstructionContext(id, 1)).toMatchObject({
      sections: expect.arrayContaining([
        expect.objectContaining({ source: "notes", revisionId: pendingNote, status: "excluded" }),
      ]),
    });
    expect(await instructionStatus(id, "reset")).toMatchObject({
      epoch: pending.epoch + 1,
      status: "applied",
    });
    await prompt(id, "After idle reset");
    await finished(id, "Answer 3");

    for (const payload of requests) expect(occurrences(payload, policy)).toBe(1);
    expect(requests).toHaveLength(3);
    expect(occurrences(requests[2], old)).toBe(0);
    expect(JSON.stringify(requests[1])).not.toContain("Before busy reset");
    expect(JSON.stringify(requests[2])).not.toContain("After busy reset");
    expect(JSON.stringify((await readSession(id)).entries)).toContain("Before busy reset");
  },
);

it("fences warm requests independently for two conversations sharing the owner host", async () => {
  const original = "SENTINEL_WARM_OLD_POLICY";
  const edited = "SENTINEL_WARM_EDITED_POLICY";

  const requests = capturePolicyPayloads((round) =>
    claude([{ type: "text", text: `Answer ${round}` }], "end_turn"),
  );

  const first = await claudeSession();
  const other = await claudeSession();

  expect(isObjectSessionId(first)).toBe(false);
  expect(isObjectSessionId(other)).toBe(false);
  const head = await editInstruction(first, "global", "AGENTS", null, original);
  await prompt(first, "First conversation history");
  await finished(first, "Answer 1");
  await prompt(other, "Other conversation history");
  await finished(other, "Answer 2");

  expect(await instructionStatus(first, "reset")).toMatchObject({ epoch: 1, status: "applied" });
  await prompt(first, "First conversation after reset");
  await finished(first, "Answer 3");
  await prompt(other, "Other conversation stays warm");
  await finished(other, "Answer 4");
  expect(occurrences(requests[2], original)).toBe(1);
  expect(JSON.stringify(requests[2])).not.toContain("First conversation history");
  expect(occurrences(requests[3], original)).toBe(1);
  expect(JSON.stringify(requests[3])).toContain("Other conversation history");
  expect((await instructionStatus(other)).epoch).toBe(0);

  await editInstruction(first, "global", "AGENTS", head, edited);
  await prompt(other, "Other conversation after edit");
  await finished(other, "Answer 5");
  expect(occurrences(requests[4], original)).toBe(0);
  expect(occurrences(requests[4], edited)).toBe(1);
  expect(JSON.stringify(requests[4])).not.toContain("Other conversation history");
  expect((await instructionStatus(other)).epoch).toBe(1);
  expect(await instructionStatus(first)).toMatchObject({ lastReset: { epoch: 1 } });
});

it.each([false, true])(
  "isolates a manual compaction request and discards its in-flight summary after New task (own object=%s)",
  async (remote) => {
    if (remote)
      await env.AGENT.getByName("owner").setSessionObjects(false, undefined, {
        orchestrator: true,
      });

    const old = "SENTINEL_MANUAL_COMPACTION_OLD";
    const ghost = "SENTINEL_STALE_COMPACTION_SUMMARY";
    const delayed = Promise.withResolvers<void>();
    const filler = "large answer ".repeat(3000);

    const requests = capturePolicyPayloads(async (round) => {
      if (round === 3) await delayed.promise;
      const text = ["", "Answer 1", filler, ghost, "Answer 4"][round] ?? "Unexpected answer";

      return claude([{ type: "text", text }], "end_turn");
    });

    const id = await claudeSession(true);
    expect(isObjectSessionId(id)).toBe(remote);
    const agent = await agentFor(env, id);
    const local = await runInDurableObject(agent, (instance) => instance["conversationOf"](id));
    const scope = instructions.scopeKeyForAddress(remote ? id : String(local));

    if (scope === undefined) throw new Error("Expected a scope address");
    await editInstruction(id, "global", "AGENTS", null, old);
    await editInstruction(id, scope, "NOTES", null, old);
    await prompt(id, "First range entry");
    await finished(id, "Answer 1");
    await prompt(id, "Follow-up range entry");
    await finished(id, filler);

    const task = await runInDurableObject(agent, async (instance) => {
      const conversation = await instance["conversationOf"](id);

      if (conversation === undefined) throw new Error("Session missing");
      const handle = await instance["harness"].conversation(conversation, BACKGROUND_CONTEXT);

      if (!handle) throw new Error("Conversation missing");

      return handle.compact(undefined, BACKGROUND_CONTEXT);
    });

    await expect.poll(() => requests.length).toBe(3);
    expect(occurrences(requests[2], old)).toBe(0);
    expect(JSON.stringify(requests[2])).toContain("context summarization assistant");

    try {
      const started = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          content: "Boundary while compacting",
          requestId: crypto.randomUUID(),
          taskMode: "new",
        }),
      });

      expect(started.status).toBe(202);
      await finished(id, "Answer 4");
    } finally {
      delayed.resolve();
    }

    await runInDurableObject(agent, (instance) =>
      instance["harness"].waitForTask(task, BACKGROUND_CONTEXT),
    );
    expect(requests).toHaveLength(4);
    expect(await instructionStatus(id)).toMatchObject({ epoch: 1, cause: "reset" });
    expect(occurrences(requests[0], old)).toBe(2);
    expect(occurrences(requests[1], old)).toBe(2);
    expect(occurrences(requests[3], old)).toBe(1);
    expect(JSON.stringify(requests[3])).not.toContain("First range entry");
    expect(JSON.stringify(requests[3])).not.toContain(filler);
    expect(occurrences(requests[3], ghost)).toBe(0);
    expect(JSON.stringify((await readSession(id)).entries)).not.toContain(ghost);
  },
);

it.each([false, true])(
  "shares only direct CREW with a worker on a public repository (own object=%s)",
  async (remoteWorker) => {
    const requests = capturePolicyPayloads((round) =>
      claude([{ type: "text", text: `Answer ${round}` }], "end_turn"),
    );

    const owner = env.AGENT.getByName("owner");

    if (remoteWorker) await owner.setSessionObjects(true);
    const id = await claudeSession(true);
    const review = await claudeSession();
    const comment = await claudeSession();
    const repository = "octo/dolly";

    const leader = await runInDurableObject(owner, async (agent) => {
      const parent = await agent["conversationOf"](id);
      const reviewId = await agent["conversationOf"](review);
      const commentId = await agent["conversationOf"](comment);

      if (parent === undefined || reviewId === undefined || commentId === undefined)
        throw new Error("Session not found");
      await agent["harness"].commit(async (tx) => {
        (await tx.doc(ConversationWorkspace, parent)).config = workspaceConfig({ repository }, id);
        (await tx.doc(ConversationWorkspace, reviewId)).config = workspaceConfig(
          { repository },
          review,
        );
        (await tx.doc(ConversationWorkspace, commentId)).config = workspaceConfig(
          { repository },
          comment,
        );
        const threads = (await tx.doc(GitHubThreads)).threads;
        threads[`review:octo/dolly#1@${"a".repeat(40)}`] = { id: reviewId, events: {} };
        threads["octo/dolly#2"] = { id: commentId, events: {} };
      }, BACKGROUND_CONTEXT);

      return instructions.scopeKeyForLocal(parent);
    });

    const global = "SENTINEL_PUBLIC_GLOBAL";
    const scope = "SENTINEL_PUBLIC_LEADER";
    const note = "SENTINEL_PRIVATE_NOTES";
    const crew = "SENTINEL_PARENT_CREW";
    await editInstruction(id, "global", "AGENTS", null, global);
    await editInstruction(id, leader, "AGENTS", null, scope);
    await editInstruction(id, leader, "NOTES", null, note, "agent");
    await editInstruction(id, leader, "CREW", null, crew);
    await prompt(id, "Parent generation on public repository");
    await finished(id, "Answer 1");

    const claimedExclusion = {
      content: "Direct child generation",
      requestId: crypto.randomUUID(),
      inheritedInstructionExclusion: "github-review",
    };

    const spawned = await owner.spawnChild(id, claimedExclusion);

    if (spawned === undefined || "error" in spawned) throw new Error(JSON.stringify(spawned));
    expect(isObjectSessionId(spawned.id)).toBe(remoteWorker);
    await finished(spawned.id, "Answer 2");
    await prompt(review, "Review generation on the same repository");
    await finished(review, "Answer 3");
    await prompt(comment, "Comment generation on the same repository");
    await finished(comment, "Answer 4");
    expect(requests).toHaveLength(4);

    for (const [index, expected] of [
      [0, [1, 1, 1, 0]],
      [1, [1, 0, 0, 1]],
      [2, [0, 0, 0, 0]],
      [3, [0, 0, 0, 0]],
    ] as const)
      expect(
        [global, scope, note, crew].map((sentinel) => occurrences(requests[index], sentinel)),
      ).toEqual(expected);

    const effective = await SELF.fetch(
      `https://worker/api/instructions/effective?session=${review}`,
      { headers },
    );

    expect(await effective.json()).toMatchObject({
      sections: expect.arrayContaining([
        expect.objectContaining({
          source: "global",
          status: "excluded",
          reason: "Excluded: GitHub review session.",
        }),
      ]),
    });
  },
);

it.each([
  { remote: false, legacy: false },
  { remote: true, legacy: false },
  { remote: true, legacy: true },
])(
  "keeps a GitHub descendant outside the policy epoch (own object=$remote, legacy=$legacy)",
  async ({ remote, legacy }) => {
    const owner = env.AGENT.getByName("owner");
    const root = await claudeSession();
    const policy = "SENTINEL_POLICY_NOT_FOR_GITHUB_DESCENDANTS";

    const requests = capturePolicyPayloads(() =>
      claude([{ type: "text", text: "Excluded descendant answer" }], "end_turn"),
    );

    await runInDurableObject(owner, async (agent) => {
      const id = await agent["conversationOf"](root);

      if (id === undefined) throw new Error("Missing GitHub root");
      await agent["harness"].commit(async (tx) => {
        (await tx.doc(GitHubThreads)).threads["octo/dolly#99"] = { id, events: {} };
      }, BACKGROUND_CONTEXT);
    });
    await editInstruction(root, "global", "AGENTS", null, policy);

    if (remote) await owner.setSessionObjects(true);

    if (legacy) {
      const adopt = Agent.prototype.adopt;

      vi.spyOn(Agent.prototype, "adopt").mockImplementation(function (this: Agent, input) {
        const { inheritedInstructionExclusion: _unknownToOldParent, ...legacyInput } = input;

        return adopt.call(this, legacyInput);
      });
    }

    const provenance = vi.spyOn(Agent.prototype, "instructionProvenance");

    const claimedOrigin = {
      content: "Excluded GitHub child",
      requestId: crypto.randomUUID(),
      inheritedInstructionExclusion: "web",
    };

    const child = await owner.spawnChild(root, claimedOrigin);

    if (child === undefined || "error" in child) throw new Error(JSON.stringify(child));
    expect(isObjectSessionId(child.id)).toBe(remote);
    await finished(child.id, "Excluded descendant answer");
    expect(provenance).toHaveBeenCalledTimes(legacy ? 1 : 0);
    expect(requests).toHaveLength(1);
    expect(occurrences(requests[0], policy)).toBe(0);
    expect(occurrences(requests[0], "policy-revision")).toBe(0);
    const stub = await agentFor(env, child.id);

    const epoch = await runInDurableObject(stub, async (agent) => {
      const id = await agent["conversationOf"](child.id);

      if (id === undefined) throw new Error("Missing GitHub descendant");

      return agent["harness"].snapshot(InstructionContext, id, BACKGROUND_CONTEXT);
    });

    expect(epoch).toBeUndefined();
    expect(await stub.effectiveInstructionContext(child.id, 1)).toMatchObject({
      status: "not-applied",
      reason: "GitHub comment session",
      sections: expect.arrayContaining([
        expect.objectContaining({ source: "global", status: "excluded" }),
      ]),
    });
    expect(provenance).toHaveBeenCalledTimes(legacy ? 1 : 0);
  },
);

it.each(["automation", "slack", "github-review"] as const)(
  "drops spoofed facts from a %s root",
  async (origin) => {
    const owner = env.AGENT.getByName("owner");
    await owner.setSessionObjects(true);
    const root = await claudeSession(true);

    const local = await runInDurableObject(owner, async (agent) => {
      const id = await agent["conversationOf"](root);

      if (id === undefined) throw new Error("Missing root");
      await agent["harness"].commit(async (tx) => {
        if (origin === "automation")
          (await tx.doc(AutomationRunDoc, id)).run = {
            automationId: "fixture",
            name: "Fixture",
            trigger: "manual",
            mcpServers: [],
          };

        if (origin === "slack") (await tx.doc(SlackThreads)).threads["C1:1.0"] = { id, events: {} };

        if (origin === "github-review")
          (await tx.doc(GitHubThreads)).threads["review:octo/dolly#42"] = { id, events: {} };
      }, BACKGROUND_CONTEXT);

      return id;
    });

    const global = "SENTINEL_EXCLUDED_GLOBAL";
    const crew = "SENTINEL_EXCLUDED_CREW";
    const note = "SENTINEL_EXCLUDED_NOTE";
    const scope = instructions.scopeKeyForLocal(local);
    await editInstruction(root, "global", "AGENTS", null, global);
    await editInstruction(root, scope, "CREW", null, crew);
    await editInstruction(root, scope, "NOTES", null, note, "agent");
    const adopt = vi.spyOn(Agent.prototype, "adopt");
    const provenance = vi.spyOn(Agent.prototype, "instructionProvenance");

    const requests = capturePolicyPayloads(() =>
      claude([{ type: "text", text: "Responded unscoped" }], "end_turn"),
    );

    const requestId = crypto.randomUUID();

    const claimed = {
      requestId,
      content: "A child from an excluded root",
      spawnInstructionGrant: {
        parent: String(local),
        requestId,
        expiresAt: Date.now() + 60_000,
        parentLeader: scope,
      },
    };

    const child = await owner.spawnChild(root, claimed);

    if (!child || "error" in child) throw new Error(JSON.stringify(child));
    expect(isObjectSessionId(child.id)).toBe(true);
    await finished(child.id, "Responded unscoped");
    expect(adopt.mock.calls[0]?.[0]).toMatchObject({ inheritedInstructionExclusion: origin });
    expect(adopt.mock.calls[0]?.[0].spawnInstructionGrant).toBeUndefined();
    expect(provenance).not.toHaveBeenCalled();
    expect(requests).toHaveLength(1);

    for (const sentinel of [global, crew, note]) expect(occurrences(requests[0], sentinel)).toBe(0);
  },
);

it.each([false, true])(
  "adds a ProviderDoc lookup only for cold excluded compaction (cold=%s)",
  async (cold) => {
    const owner = env.AGENT.getByName("owner");
    const id = await claudeSession();

    const local = await runInDurableObject(owner, async (agent) => {
      const conversation = await agent["conversationOf"](id);

      if (conversation === undefined) throw new Error("Missing GitHub session");
      await agent["harness"].commit(async (tx) => {
        (await tx.doc(GitHubThreads)).threads["octo/dolly#99"] = { id: conversation, events: {} };
      }, BACKGROUND_CONTEXT);

      return conversation;
    });

    const privatePolicy = "SENTINEL_POLICY_NOT_FOR_GITHUB_COMPACTION";
    const filler = "large answer ".repeat(3000);
    await editInstruction(id, "global", "AGENTS", null, privatePolicy);

    const requests = capturePolicyPayloads((round) => {
      const text =
        ["", "Initial answer", filler, "GitHub compaction summary"][round] ?? "Unexpected answer";

      return claude([{ type: "text", text }], "end_turn");
    });

    const heads = vi.spyOn(instructions, "readHeads");
    await prompt(id, "First range entry");
    await finished(id, "Initial answer");
    await prompt(id, "Second range entry");
    await finished(id, filler);

    if (cold) await abortAllDurableObjects();

    const stub = await agentFor(env, id);

    const reads = await runInDurableObject(stub, (agent) => vi.spyOn(agent["harness"], "snapshot"));

    await runInDurableObject(stub, async (agent) => {
      const handle = await agent["harness"].conversation(local, BACKGROUND_CONTEXT);

      if (handle === undefined) throw new Error("Missing GitHub conversation");
      const task = await handle.compact(undefined, BACKGROUND_CONTEXT);
      await agent["harness"].waitForTask(task, BACKGROUND_CONTEXT);
    });
    expect(requests).toHaveLength(3);
    expect(JSON.stringify(requests[2])).toContain("context summarization assistant");

    expect(requests.map((payload) => occurrences(payload, privatePolicy))).toEqual([0, 0, 0]);
    expect(heads).not.toHaveBeenCalled();
    expect(
      reads.mock.calls.filter(([doc, id]) => Object.is(doc, ProviderDoc) && Object.is(id, local)),
    ).toHaveLength(cold ? 2 : 1);
  },
);

it.each([false, true])(
  "carries policy but not pending-reset notes on a generation retry (own object=%s)",
  async (remote) => {
    if (remote)
      await env.AGENT.getByName("owner").setSessionObjects(false, undefined, {
        orchestrator: true,
      });

    const policy = "SENTINEL_RETRY_POLICY";
    const notes = "SENTINEL_PENDING_RESET_RETRY_NOTES";
    const gate = Promise.withResolvers<void>();

    const requests = capturePolicyPayloads(async (round) => {
      if (round === 1) {
        await gate.promise;

        return Response.json(
          { error: { type: "overloaded_error", message: "Overloaded" } },
          { status: 529 },
        );
      }

      return claude([{ type: "text", text: "Recovered generation" }], "end_turn");
    });

    const id = await claudeSession(true);
    expect(isObjectSessionId(id)).toBe(remote);
    const stub = await agentFor(env, id);
    const local = await runInDurableObject(stub, (agent) => agent["conversationOf"](id));
    const scope = instructions.scopeKeyForAddress(remote ? id : String(local));

    if (scope === undefined) throw new Error("Expected a scope address");
    await editInstruction(id, "global", "AGENTS", null, policy);

    try {
      await prompt(id, "Retry fixture");
      await expect.poll(() => requests.length).toBe(1);
      expect(await instructionStatus(id, "reset")).toMatchObject({ status: "pending" });
      await editInstruction(id, scope, "NOTES", null, notes);
    } finally {
      gate.resolve();
    }

    const retry = async () => live(await readSession(id))?.generation?.retry?.at;
    await expect.poll(retry).toBeGreaterThan(0);
    const due = await retry();

    if (due === undefined) throw new Error("Expected a scheduled model retry");
    const now = Date.now;
    const offset = Math.max(0, due - now() + 1);
    vi.spyOn(Date, "now").mockImplementation(() => now() + offset);
    await abortAllDurableObjects();
    await runInDurableObject(await agentFor(env, id), (agent) => agent.alarm());
    await finished(id, "Recovered generation");
    expect(requests).toHaveLength(2);

    for (const payload of requests) {
      expect(occurrences(payload, policy)).toBe(1);
      expect(occurrences(payload, "<policy-revision>")).toBe(1);
      expect(occurrences(payload, notes)).toBe(0);
    }
  },
);

it("revalidates cross-host policy edits without another warm owner provenance RPC", async () => {
  const writer = await claudeSession();
  await env.AGENT.getByName("owner").setSessionObjects(false, undefined, { orchestrator: true });
  const reader = await claudeSession(true);
  expect(isObjectSessionId(reader)).toBe(true);
  expect(isObjectSessionId(writer)).toBe(false);
  const first = "SENTINEL_CACHED_AUDIENCE_FIRST";
  const second = "SENTINEL_CACHED_AUDIENCE_SECOND";
  const base = await editInstruction(writer, "global", "AGENTS", null, first);

  const requests = capturePolicyPayloads((round) =>
    claude([{ type: "text", text: `Answer ${round}` }], "end_turn"),
  );

  await prompt(reader, "Warm policy and provenance");
  await finished(reader, "Answer 1");
  const rpc = vi.spyOn(Agent.prototype, "instructionProvenance");
  await editInstruction(writer, "global", "AGENTS", base, second);
  await prompt(reader, "Use the edit from the other host");
  await finished(reader, "Answer 2");
  await prompt(reader, "Steady warm request");
  await finished(reader, "Answer 3");
  expect(rpc).not.toHaveBeenCalled();
  expect(occurrences(requests[0], first)).toBe(1);
  expect(requests.slice(1).map((payload) => occurrences(payload, first))).toEqual([0, 0]);
  expect(requests.slice(1).map((payload) => occurrences(payload, second))).toEqual([1, 1]);
});

it("returns the provider stream and polls raw deferred handles on durably excluded hosts", async () => {
  const registry = createModels();
  const model = anthropicProvider().getModels()[0];

  if (model === undefined) throw new Error("Anthropic fixture model not found");

  const handle = {
    provider: model.provider,
    api: model.api,
    modelId: model.id,
    id: "excluded-pending",
    data: { fixture: true },
  };

  const pending: AssistantMessage = {
    role: "assistant",
    provider: model.provider,
    api: model.api,
    model: model.id,
    stopReason: "deferred",
    timestamp: Date.now(),
    content: [],
    deferred: handle,
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };

  const stream = createAssistantMessageEventStream();
  stream.end(pending);
  vi.spyOn(registry, "streamSimple").mockReturnValue(stream);

  const fetchDeferred = vi.spyOn(registry, "fetchDeferred").mockResolvedValue(pending);
  const checkEpoch = vi.fn(async () => null);
  const fence = new InstructionRequests();

  const wrapped = fence.wrap(
    registry,
    checkEpoch,
    () => true,
    () => true,
  );

  const ordinary = fence.wrap(registry, checkEpoch);
  const messages = fence.allowUnscoped([{ role: "system", content: "", timestamp: Date.now() }]);
  const context = { messages };
  const options = { sessionId: "excluded-provider-session" };

  expect(wrapped.streamSimple(model, context, options)).toBe(stream);
  expect(await wrapped.fetchDeferred(model, handle)).toBe(pending);

  const legacy = ordinary.streamSimple(model, context, options);

  expect(legacy).not.toBe(stream);
  const { deferred } = await legacy.result();

  if (deferred === undefined) throw new Error("Missing legacy deferred handle");
  expect((await wrapped.fetchDeferred(model, deferred)).deferred).toEqual(deferred);
  expect(await ordinary.fetchDeferred(model, handle)).toMatchObject({ stopReason: "error" });
  expect(fetchDeferred.mock.calls.map(([, deferred]) => deferred)).toEqual([handle, handle]);
  expect(checkEpoch).not.toHaveBeenCalled();
});

it.each(["edit", "reset"] as const)(
  "discards a deferred provider result superseded by %s",
  async (change) => {
    const old = "SENTINEL_DEFERRED_OLD_POLICY";
    const fresh = "SENTINEL_DEFERRED_NEW_POLICY";
    const stale = "SENTINEL_STALE_DEFERRED_RESULT";

    const requests = capturePolicyPayloads((round) =>
      claude([{ type: "text", text: `Answer ${round}` }], "end_turn"),
    );

    const id = await claudeSession();
    const base = await editInstruction(id, "global", "AGENTS", null, old);
    await prompt(id, "Before deferred provider result");
    await finished(id, "Answer 1");
    await runInDurableObject(await agentFor(env, id), async (agent) => {
      const local = await agent["conversationOf"](id);

      if (local === undefined) throw new Error("Session not found");
      const provider = await agent["harness"].snapshot(ProviderDoc, local, BACKGROUND_CONTEXT);

      if (provider === undefined) throw new Error("Provider session not found");
      const registry = createModels();
      const model = anthropicProvider().getModels()[0];

      if (model === undefined) throw new Error("Anthropic fixture model not found");

      const result: AssistantMessage = {
        role: "assistant",
        provider: model.provider,
        api: model.api,
        model: model.id,
        stopReason: "stop",
        timestamp: Date.now(),
        content: [{ type: "text", text: stale }],
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      };

      const deferred = {
        provider: model.provider,
        api: model.api,
        modelId: model.id,
        id: "pending-fixture",
        data: { fixture: true },
      };

      vi.spyOn(registry, "streamSimple").mockImplementationOnce(() => {
        const stream = createAssistantMessageEventStream();
        stream.end({ ...result, stopReason: "deferred", content: [], deferred });

        return stream;
      });

      const fetchDeferred = vi
        .spyOn(registry, "fetchDeferred")
        .mockImplementationOnce(async (passedModel, handle) => {
          expect(passedModel.id).toBe(model.id);
          expect(handle).toEqual(deferred);

          if (change === "reset") {
            expect(await agent.instructionContext(id, 1, true)).toMatchObject({
              status: "applied",
              epoch: 1,
            });
          } else {
            expect(
              (
                await instructions.writeFile(agent["env"], "global", "AGENTS", {
                  base,
                  reason: "supersede deferred fixture",
                  text: fresh,
                  actor: { kind: "owner" },
                })
              ).kind,
            ).toBe("ok");
          }

          return result;
        });

      const cancelDeferred = vi.spyOn(registry, "cancelDeferred").mockResolvedValue(undefined);
      const fence = new InstructionRequests();

      const wrapped = fence.wrap(registry, (session, purpose) =>
        agent["checkInstructionEpoch"](session, purpose),
      );

      const messages = fence.allow([{ role: "system", content: old, timestamp: Date.now() }]);

      const queued = await wrapped
        .streamSimple(model, { messages }, { sessionId: provider.sessionId })
        .result();

      if (queued.deferred === undefined) throw new Error("Deferred fixture has no provider handle");
      expect(await wrapped.fetchDeferred(model, queued.deferred)).toMatchObject({
        stopReason: "error",
        content: [],
      });
      expect(await wrapped.fetchDeferred(model, queued.deferred)).toMatchObject({
        stopReason: "error",
        content: [],
      });
      expect(fetchDeferred).toHaveBeenCalledTimes(1);
      expect(cancelDeferred.mock.calls[0]?.[1]).toEqual(deferred);
    });
    await prompt(id, "After deferred result was discarded");
    await finished(id, "Answer 2");
    expect(requests).toHaveLength(2);
    expect(occurrences(requests[0], old)).toBe(1);
    expect(occurrences(requests[1], old)).toBe(change === "reset" ? 1 : 0);
    expect(occurrences(requests[1], stale)).toBe(0);
    expect(occurrences(requests[1], fresh)).toBe(change === "edit" ? 1 : 0);
  },
);

it("refreshes NOTES between tool rounds without resetting history, children or waits", async () => {
  const old = "SENTINEL_OLD_WORKING_NOTE";
  const fresh = "SENTINEL_NEW_WORKING_NOTE";
  const childGate = Promise.withResolvers<void>();
  const parentGate = Promise.withResolvers<void>();

  const requests = capturePolicyPayloads(async (round) => {
    if (round === 3) await childGate.promise;

    if (round === 4) {
      await parentGate.promise;

      return claude(
        [
          {
            type: "tool_use",
            id: "toolu_notes",
            name: "retitle_session",
            input: { title: "Notes round" },
          },
        ],
        "tool_use",
      );
    }

    return claude([{ type: "text", text: `Answer ${round}` }], "end_turn");
  });

  const owner = env.AGENT.getByName("owner");
  const id = await claudeSession(true);
  const local = await runInDurableObject(owner, (agent) => agent["conversationOf"](id));

  if (local === undefined) throw new Error("Leader not found");
  const scope = instructions.scopeKeyForLocal(local);
  await prompt(id, "Start an explicit task", false, "new");
  await finished(id, "Answer 1");

  const note = await editInstruction(id, scope, "NOTES", null, old, "agent");
  await prompt(id, "Prompt before notes edit");
  await finished(id, "Answer 2");
  const epoch = await instructionStatus(id);

  const child = await owner.spawnChild(id, {
    content: "Watch this child",
    requestId: crypto.randomUUID(),
  });

  if (child === undefined || "error" in child) throw new Error(JSON.stringify(child));

  try {
    await expect.poll(() => requests.length).toBe(3);

    const wait = await runInDurableObject(owner, (agent) =>
      agent["ciWaiter"].waitFor(local, { kind: "session_turn", session_id: child.id }),
    );

    if (!("id" in wait)) throw new Error(JSON.stringify(wait));

    const scopedReads = await runInDurableObject(owner, (agent) => {
      const reads = vi.spyOn(agent["harness"], "snapshot");
      const prepare = agent["prepareInstructionRequest"].bind(agent);
      const storage = vi.spyOn(agent["ctx"].storage, "get");

      const scopedReads: { live: number; documents: number[]; pulls: number; issues: number }[] =
        [];

      let issues = 0;

      agent["taskTrackerLinks"] = async () => {
        issues++;
        throw new Error("Tracker unavailable in this fixture");
      };

      agent["prepareInstructionRequest"] = async (...args) => {
        const first = reads.mock.calls.length;
        const firstGet = storage.mock.calls.length;
        const firstIssue = issues;
        const result = await prepare(...args);
        const [id, , , context] = args;

        if (id === local) {
          const count = (
            token:
              | typeof LiveDoc
              | typeof Children
              | typeof CiWaits
              | typeof ScheduledPrompts
              | typeof RecentTaskDeliveries,
          ) =>
            reads.mock.calls
              .slice(first)
              .filter(
                ([doc, readId, readContext]) =>
                  Object.is(doc, token) && Object.is(readId, id) && Object.is(readContext, context),
              ).length;

          scopedReads.push({
            live: count(LiveDoc),
            documents: [Children, CiWaits, ScheduledPrompts, RecentTaskDeliveries].map(count),
            pulls: storage.mock.calls
              .slice(firstGet)
              .filter(([keys]) => Array.isArray(keys) && keys.includes(`session-created-pr:${id}`))
              .length,
            issues: issues - firstIssue,
          });
        }

        return result;
      };

      return scopedReads;
    });

    await prompt(id, "Prompt spanning the notes edit");
    await expect.poll(() => requests.length).toBe(4);
    await editInstruction(id, scope, "NOTES", note, fresh, "agent");
    parentGate.resolve();
    await finished(id, "Answer 5");
    expect(await instructionStatus(id)).toEqual(epoch);
    expect(
      await runInDurableObject(owner, (agent) => agent["ciWaiter"].current(local)),
    ).toMatchObject({ id: wait.id });
    expect(live(await readSession(child.id))?.run).toBeDefined();
    expect(requests).toHaveLength(5);
    expect(scopedReads).toEqual([
      { live: 1, documents: [1, 1, 1, 1], pulls: 1, issues: 1 },
      { live: 1, documents: [0, 0, 0, 0], pulls: 0, issues: 0 },
    ]);
    const degraded = JSON.stringify(requests[3]);

    expect(degraded).toContain('\\"unavailable\\":[\\"issues\\"]');
    expect(degraded).not.toContain('\\"issues\\":');
    expect(requests.map((payload) => occurrences(payload, old))).toEqual([0, 1, 0, 1, 0]);
    expect(requests.map((payload) => occurrences(payload, fresh))).toEqual([0, 0, 0, 0, 1]);
    expect(JSON.stringify(requests[4])).toContain("Prompt before notes edit");
    expect(JSON.stringify(requests[4])).toContain("tool_result");
    expect(JSON.stringify((await readSession(id)).entries)).not.toContain(fresh);
    expect((await instructionStatus(id, "reset")).status).toBe("applied");
    expect(
      await runInDurableObject(owner, (agent) => agent["ciWaiter"].current(local)),
    ).toMatchObject({ id: wait.id });
    expect(live(await readSession(child.id))?.run).toBeDefined();
  } finally {
    childGate.resolve();
    parentGate.resolve();
  }

  await finished(child.id, "Answer 3");
});

it("shares one task-state deadline across the restricted epoch, run, and parallel sections", async () => {
  const gate = Promise.withResolvers<void>();

  const requests = capturePolicyPayloads(async () => {
    await gate.promise;

    return claude([{ type: "text", text: "Slow projection checked" }], "end_turn");
  });

  const owner = env.AGENT.getByName("owner");
  const id = await claudeSession(true);
  const local = await runInDurableObject(owner, (agent) => agent["conversationOf"](id));

  if (local === undefined) throw new Error("Missing conversation");

  try {
    await prompt(id, "Open run for slow projection", false, "new");
    await expect.poll(() => requests.length).toBe(1);
    await runInDurableObject(owner, async (agent) => {
      const harness = agent["harness"];
      const snapshot = harness.snapshot;

      harness.snapshot = new Proxy(snapshot, {
        async apply(read, receiver, args: Parameters<typeof snapshot>) {
          const [token] = args;

          if (
            Object.is(token, InstructionContext) ||
            Object.is(token, LiveDoc) ||
            Object.is(token, Children)
          ) {
            const delay = Object.is(token, Children) ? 1_100 : 525;

            await new Promise<void>((resolve) => setTimeout(resolve, delay));
          }

          return read.bind(receiver)(...args);
        },
      });

      try {
        const start = performance.now();
        const messages = await agent["prepareUnscopedTaskRequest"](local, [], BACKGROUND_CONTEXT);
        const elapsed = performance.now() - start;

        expect(elapsed).toBeGreaterThanOrEqual(1_450);
        expect(elapsed).toBeLessThan(1_800);
        expect(messages[0]).toMatchObject({
          content: expect.stringContaining('"unavailable":["children"]'),
        });
        expect(messages[0]).toMatchObject({ content: expect.stringContaining('"waits":[]') });
        expect(messages[0]).not.toMatchObject({ content: expect.stringContaining('"children":') });
      } finally {
        harness.snapshot = snapshot;
      }
    });
  } finally {
    gate.resolve();
  }

  await finished(id, "Slow projection checked");
});

it("distinguishes a rejected tracker origin lookup from an explicit denial in task state", async () => {
  const owner = env.AGENT.getByName("owner");
  const id = await claudeSession(true);
  const local = await runInDurableObject(owner, (agent) => agent["conversationOf"](id));

  if (local === undefined) throw new Error("Missing conversation");

  await runInDurableObject(owner, async (agent) => {
    const origin = agent["sessionOrigin"];

    const project = () => agent["projectTaskState"](local, "test-task", BACKGROUND_CONTEXT, true);

    try {
      agent["sessionOrigin"] = async () => {
        throw new Error("Origin unavailable in this fixture");
      };

      const unavailable = await project();

      expect(unavailable).toContain('"unavailable":["issues"]');
      expect(unavailable).not.toContain('"issues":');
      expect((await agent["issuesActor"](local))?.canRead).toBe(false);
      agent["sessionOrigin"] = async () => ({ kind: "github", review: true });

      const denied = await project();

      expect(denied).toContain('"unavailable":[]');
      expect(denied).not.toContain('"issues":');
    } finally {
      agent["sessionOrigin"] = origin;
    }
  });
});

it("marks issues unavailable when the remote owner origin RPC rejects", async () => {
  const owner = env.AGENT.getByName("owner");
  await owner.setSessionObjects(false, undefined, { orchestrator: true });

  const id = await claudeSession(true);

  expect(isObjectSessionId(id)).toBe(true);

  const stub = await agentFor(env, id);

  const origin = vi
    .spyOn(Agent.prototype, "issuesOrigin")
    .mockRejectedValueOnce(new Error("Owner origin RPC unavailable in this fixture"));

  try {
    await runInDurableObject(stub, async (agent) => {
      const local = await agent["conversationOf"](id);

      if (local === undefined) throw new Error("Missing conversation");

      const projected = await agent["projectTaskState"](
        local,
        "test-task",
        BACKGROUND_CONTEXT,
        true,
      );

      expect(projected).toContain('"unavailable":["issues"]');
      expect(projected).not.toContain('"issues":');
    });

    expect(origin).toHaveBeenCalledOnce();
  } finally {
    origin.mockRestore();
  }
});

it("keeps pre-upgrade model history when no owner policy is configured", async () => {
  const requests = capturePolicyPayloads((round) =>
    claude([{ type: "text", text: `Answer ${round}` }], "end_turn"),
  );

  const id = await claudeSession();
  await prompt(id, "Legacy prompt, retained on upgrade");
  await finished(id, "Answer 1");
  const previous = crypto.randomUUID();
  const now = Date.now;
  vi.spyOn(Date, "now").mockImplementation(() => now() + instructions.INSTRUCTION_CACHE_TTL_MS + 1);
  await abortAllDurableObjects();
  const session = await agentFor(env, id);
  await runInDurableObject(session, async (agent) => {
    const local = await agent["conversationOf"](id);

    if (local === undefined) throw new Error("Session not found");
    await agent["harness"].commit(async (tx) => {
      delete (await tx.doc(InstructionContext, local)).revisions;
      (await tx.doc(ProviderDoc, local)).sessionId = previous;
    }, BACKGROUND_CONTEXT);
  });
  await prompt(id, "Continue legacy history");
  await finished(id, "Answer 2");
  expect(requests).toHaveLength(2);
  expect(JSON.stringify(requests[1])).toContain("Legacy prompt, retained on upgrade");
  expect(await instructionStatus(id)).toEqual({
    epoch: 0,
    status: "applied",
    appliedAt: null,
    cause: null,
    lastReset: null,
  });

  const provider = await runInDurableObject(session, async (agent) => {
    const local = await agent["conversationOf"](id);

    if (local === undefined) throw new Error("Session not found");

    return agent["harness"].snapshot(ProviderDoc, local, BACKGROUND_CONTEXT);
  });

  expect(provider?.sessionId).toMatch(/^dolly:/);
});

it("retains every steer admitted at a policy-change boundary", async () => {
  const old = "SENTINEL_BEFORE_STEER_POLICY";
  const fresh = "SENTINEL_AFTER_STEER_POLICY";
  const prior = "SENTINEL_PREVIOUS_CONTEXT";
  const one = "SENTINEL_FIRST_STEER";
  const two = "SENTINEL_SECOND_STEER";
  const gate = Promise.withResolvers<void>();

  const requests = capturePolicyPayloads(async (round) => {
    if (round === 2) {
      await gate.promise;

      return claude(
        [
          {
            type: "tool_use",
            id: "toolu_steer",
            name: "retitle_session",
            input: { title: "Before the steer" },
          },
        ],
        "tool_use",
      );
    }

    return claude([{ type: "text", text: `Answer ${round}` }], "end_turn");
  });

  const id = await claudeSession();
  const base = await editInstruction(id, "global", "AGENTS", null, old);
  await prompt(id, prior);
  await finished(id, "Answer 1");

  try {
    await prompt(id, "Turn to steer");
    await expect.poll(() => requests.length).toBe(2);
    await editInstruction(id, "global", "AGENTS", base, fresh);
    await prompt(id, one, true);
    await prompt(id, two, true);
  } finally {
    gate.resolve();
  }

  await finished(id, "Answer 3");
  await prompt(id, "Follow up with both steers");
  await finished(id, "Answer 4");
  expect(requests).toHaveLength(4);

  for (const payload of requests.slice(2)) {
    const serialized = JSON.stringify(payload);
    expect(serialized).not.toContain(prior);
    expect(occurrences(payload, one)).toBe(1);
    expect(occurrences(payload, two)).toBe(1);
    expect(serialized.indexOf(one)).toBeLessThan(serialized.indexOf(two));
  }

  expect(requests.map((payload) => occurrences(payload, old))).toEqual([1, 1, 0, 0]);
  expect(requests.map((payload) => occurrences(payload, fresh))).toEqual([0, 0, 1, 1]);
});

it("resolves a chief reset without provisioning one or changing an orchestrator", async () => {
  const leader = await claudeSession(true);
  const owner = env.AGENT.getByName("owner");

  const key = () =>
    runInDurableObject(owner, (_, state) => state.storage.get<{ session: string }>(CHIEF_KEY));

  const url = "https://worker/api/instructions/chief/reset";
  expect(await key()).toBeUndefined();
  expect((await SELF.fetch(url, { method: "POST", headers })).status).toBe(404);
  expect(await key()).toBeUndefined();
  await runInDurableObject(owner, (_, state) =>
    state.storage.put("credential:openai", {
      type: "oauth",
      access: "fixture-access",
      refresh: "fixture-refresh",
      expires: Date.now() + 86_400_000,
    }),
  );
  expect((await SELF.fetch("https://worker/api/sessions", { headers })).status).toBe(200);
  const chief = await key();

  if (chief === undefined) throw new Error("Expected a chief session");
  const foreign = new Headers(headers);
  foreign.set("Origin", "https://foreign.example");
  expect((await SELF.fetch(url, { method: "POST", headers: foreign })).status).toBe(403);
  expect(
    (await SELF.fetch(`https://worker/api/instructions/effective?session=${chief.session}`)).status,
  ).toBe(403);
  expect((await instructionStatus(chief.session)).epoch).toBe(0);
  expect(await instructionStatus("chief", "reset")).toMatchObject({ epoch: 1, status: "applied" });
  expect((await instructionStatus(chief.session)).epoch).toBe(1);
  expect((await instructionStatus(leader)).epoch).toBe(0);
});

it.each([false, true])(
  "starts new tasks without prior provider context and records late deliveries (own object=%s)",
  async (remote) => {
    if (remote)
      await env.AGENT.getByName("owner").setSessionObjects(false, undefined, {
        orchestrator: true,
      });
    const id = await claudeSession(true);
    expect(isObjectSessionId(id)).toBe(remote);
    let stub = await agentFor(env, id);
    const stalePrompt = "SENTINEL_PREVIOUS_TASK_USER";
    const staleAnswer = "SENTINEL_PREVIOUS_TASK_ASSISTANT";
    const scheduleBody = "SENTINEL_SCHEDULE_BODY";
    const first = Promise.withResolvers<void>();

    const requests = capturePolicyPayloads(async (round) => {
      if (round === 1) await first.promise;

      return claude(
        [{ type: "text", text: round === 1 ? staleAnswer : `Task answer ${round}` }],
        "end_turn",
      );
    });

    const post = (
      content: string,
      requestId: string,
      taskMode: "new" | "continue",
      name?: string,
    ) =>
      SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          content,
          requestId,
          taskMode,
          ...(name && { files: [{ name, data: btoa(name) }] }),
        }),
      });

    const local = await runInDurableObject(stub, (agent) => agent["conversationOf"](id));

    if (local === undefined) throw new Error("Missing conversation");

    const sandbox = await runInDurableObject(stub, (agent) => agent["workspaceNameOf"](local));

    const staged = () =>
      runInDurableObject(env.SANDBOX.getByName(sandbox), (_, state) =>
        state.storage.get("attachments:staged"),
      );

    const snapshots = await runInDurableObject(stub, (agent) =>
      vi.spyOn(agent["harness"], "snapshot"),
    );

    const requestId = crypto.randomUUID();
    await prompt(id, stalePrompt);
    await expect.poll(() => requests.length).toBe(1);
    expect(JSON.stringify(requests[0])).not.toContain("<task-state>");
    expect(
      snapshots.mock.calls.filter(
        ([doc, id]) =>
          Object.is(id, local) &&
          [Children, CiWaits, ScheduledPrompts, RecentTaskDeliveries].some((token) =>
            Object.is(doc, token),
          ),
      ),
    ).toHaveLength(0);
    snapshots.mockRestore();

    try {
      const refused = await post("New task input", requestId, "new", "rejected.txt");
      expect(refused.status).toBe(409);
      expect(await refused.text()).toContain("Finish or stop the current run");
      expect(await staged()).toBeUndefined();
    } finally {
      first.resolve();
    }

    await finished(id, staleAnswer);
    const now = Date.now.bind(Date);
    const at = now() + 120_000;

    const scheduled = await SELF.fetch(`https://worker/api/sessions/${id}/scheduled`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        content: scheduleBody,
        requestId: crypto.randomUUID(),
        at: new Date(at).toISOString(),
      }),
    });

    expect(scheduled.status).toBe(201);
    const registration = await scheduled.json<{ id: string }>();
    const accepted = await post("New task input", requestId, "new", "accepted.txt");
    expect(accepted.status).toBe(202);
    const ack = await accepted.json<{ submissionId: number }>();
    await finished(id, "Task answer 2");
    const before = await stub.instructionContext(id, 1, false);
    expect(before).toMatchObject({ epoch: 1 });
    const files = await staged();
    expect(JSON.stringify(files)).toContain("accepted.txt");
    const detach = vi.fn(async () => {});

    await runInDurableObject(stub, (agent) => {
      agent["runningShells"].set(String(local), new Map([["foreground", detach]]));
    });

    const retry = await post("New task input", requestId, "new", "duplicate.txt");
    expect(retry.status).toBe(202);
    expect(await retry.json()).toMatchObject({ submissionId: ack.submissionId });
    expect(await stub.instructionContext(id, 1, false)).toEqual(before);
    expect(await staged()).toEqual(files);
    expect(detach).not.toHaveBeenCalled();

    const block = (payload: ProviderPayload | undefined, nearLimit = false) => {
      const text = JSON.stringify(payload);
      const start = text.indexOf("<task-state>\\n");
      const end = text.indexOf("\\n</task-state>", start);
      const guidance = text.indexOf("</repository-guidance>");
      expect(guidance).toBeGreaterThanOrEqual(0);
      expect(text).toContain("Repository skills are files, not the tool list.");
      expect(start).toBeGreaterThan(guidance);
      expect(end).toBeGreaterThan(start);

      const decoded = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.String))(
        `"${text.slice(start + "<task-state>\\n".length, end)}"`,
      );

      const bytes = new TextEncoder().encode(decoded).byteLength;
      expect(bytes).toBeLessThanOrEqual(4096);

      if (nearLimit) expect(bytes).toBeGreaterThan(3650);

      return Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))(decoded);
    };

    const second = JSON.stringify(requests[1]);

    for (const sentinel of [stalePrompt, staleAnswer, scheduleBody])
      expect(second).not.toContain(sentinel);
    expect(second).toContain("New task input");
    expect(block(requests[1])).toMatchObject({
      task: requestId,
      schedules: [{ id: registration.id, task: "initial" }],
      late: [],
    });

    const records = (kind: string) =>
      runInDurableObject(stub, async (agent) => {
        const local = await agent["conversationOf"](id);

        if (local === undefined) throw new Error("Missing conversation");

        const storage = agent["piStorage"];

        const page = await storage.scanDocuments(
          { kind, scope: { kind: "conversation", conversationId: local }, at: "current" },
          10,
          undefined,
          BACKGROUND_CONTEXT,
        );

        return Promise.all(
          page.items.map((row) => storage.document(row.id, "current", BACKGROUND_CONTEXT)),
        );
      });

    const assigned = await records(TaskLedger.definition.kind);
    expect(assigned).toHaveLength(1);
    expect(assigned[0]?.value).toMatchObject({
      record: { kind: "schedule", status: "assigned", task: "initial", sourceId: registration.id },
    });
    expect(new TextEncoder().encode(JSON.stringify(assigned[0]?.value)).byteLength).toBe(
      100 + registration.id.length,
    );
    expect(await records(RecentTaskDeliveries.definition.kind)).toEqual([]);

    vi.spyOn(Date, "now").mockImplementation(() => Math.max(now(), at + 1));
    await abortAllDurableObjects();
    stub = await agentFor(env, id);
    await runInDurableObject(stub, async (agent) => {
      const history = vi.spyOn(agent["piStorage"], "scanEntries");

      try {
        await agent.alarm();
        expect(history).not.toHaveBeenCalled();
      } finally {
        history.mockRestore();
      }
    });
    await expect.poll(() => stub.scheduledPrompts(id)).toMatchObject({ scheduled: [] });
    expect(requests).toHaveLength(2);
    const delivered = await records(TaskLedger.definition.kind);
    expect(delivered).toHaveLength(2);
    expect(delivered[0]).toEqual(assigned[0]);
    const [recent] = await records(RecentTaskDeliveries.definition.kind);
    expect(recent?.record.createdAt).toBe(delivered[1]?.record.createdAt);

    expect((await post("Continue input", crypto.randomUUID(), "continue")).status).toBe(202);
    await finished(id, "Task answer 3");
    expect(await records(TaskLedger.definition.kind)).toEqual(delivered);
    expect(await records(RecentTaskDeliveries.definition.kind)).toEqual([recent]);
    await runInDurableObject(stub, async (agent) => {
      const storage = agent["piStorage"];
      const commits = vi.spyOn(storage, "commit");
      const history = vi.spyOn(storage, "scanEntries");
      const reads = vi.spyOn(agent["harness"], "snapshot");

      try {
        const projected = await agent["projectTaskState"](
          local,
          requestId,
          BACKGROUND_CONTEXT,
          false,
        );

        expect(projected).toContain(registration.id);
        expect(commits).not.toHaveBeenCalled();
        expect(history).not.toHaveBeenCalled();
        expect(
          reads.mock.calls.filter(
            ([doc, id]) => Object.is(id, local) && Object.is(doc, RecentTaskDeliveries),
          ),
        ).toHaveLength(1);
      } finally {
        commits.mockRestore();
        history.mockRestore();
        reads.mockRestore();
      }
    });

    const third = JSON.stringify(requests[2]);
    expect(third).toContain("New task input");

    for (const sentinel of [stalePrompt, staleAnswer, scheduleBody])
      expect(third).not.toContain(sentinel);
    const state = block(requests[2]);
    expect(state).toMatchObject({
      task: requestId,
      late: [
        {
          kind: "schedule",
          task: "initial",
          status: "late",
          sourceId: registration.id,
          outcome: "finished",
        },
      ],
    });

    const late = Schema.decodeUnknownSync(
      Schema.Struct({ late: Schema.Array(Schema.Struct({ id: Schema.String })) }),
    )(state).late[0];

    if (!late) throw new Error("Missing late delivery");
    await runInDurableObject(stub, async (agent) => {
      const local = await agent["conversationOf"](id);

      if (local === undefined) throw new Error("Missing conversation");

      const record = await agent["harness"].snapshot(
        TaskLedger,
        local,
        late.id,
        BACKGROUND_CONTEXT,
      );

      expect(record?.record).toEqual({
        task: "initial",
        kind: "schedule",
        status: "late",
        sourceId: registration.id,
        outcome: "finished",
        at: expect.any(Number),
      });
      expect(new TextEncoder().encode(JSON.stringify(record)).byteLength).toBe(
        117 + registration.id.length,
      );
    });

    await runInDurableObject(stub, (agent) =>
      agent["harness"].commit(async (tx) => {
        const state = await tx.doc(RecentTaskDeliveries, local);
        const original = state.late[0];

        if (original === undefined) throw new Error("Missing late delivery");

        for (let index = 0; index < 11; index++)
          state.late.push({
            ...original,
            id: `utf8-${index}`,
            sourceId: `${index}-${"🙂".repeat(100)}`,
          });
      }, BACKGROUND_CONTEXT),
    );
    expect(
      (await post("Continue with bounded state", crypto.randomUUID(), "continue")).status,
    ).toBe(202);
    await finished(id, "Task answer 4");

    const bounded = Schema.decodeUnknownSync(
      Schema.Struct({
        late: Schema.Array(Schema.Struct({ sourceId: Schema.String })),
      }),
    )(block(requests[3], true));

    expect(bounded.late.length).toBeGreaterThan(1);
    expect(bounded.late.length).toBeLessThan(12);
    expect(bounded.late[0]?.sourceId).toBe(registration.id);
    expect(bounded.late[1]?.sourceId).toBe(`0-${"🙂".repeat(100)}`);

    const history = JSON.stringify((await readSession(id)).entries);
    expect(history).toContain(stalePrompt);
    expect(history).toContain(staleAnswer);
    expect(history).not.toContain(scheduleBody);
  },
);
