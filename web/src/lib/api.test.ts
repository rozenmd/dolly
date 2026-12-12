import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import type { Live } from "../../../src/transcript";
import { onBuildChanged, onSignedOut } from "./auth-state";
import { sessionNoticeMessage, workerReportMessage } from "../../../src/child-report-message";
import { sessionWaitMessage } from "../../../src/ci-wait-message";
import { INTERRUPT_NOTE_BLOCK } from "../../../src/interrupt-message";
import {
  authDevices,
  authState,
  readSessions,
  request,
  RequestError,
  authRevoked,
  Snapshot,
  turnsFromSnapshot,
  sessionBody,
  queueFromSnapshot,
} from "./api";
import { spawnedThreadId } from "./session-threads";
import {
  COMPACTION_ENTRY_KIND,
  SUMMARY_LEAD_IN,
  summaryText,
} from "../../../src/compaction-summary";
import { pendingSends } from "./pending-sends";
import { railMarks } from "./turn-rail";

/** What ask_owner returns in these fixtures (src/session-status.ts's AskResult). */
type AskResult = { ok: boolean; question?: string; error?: string };

describe("queued messages", () => {
  it("reads durable inputs in order, including steering state, but not queued writes", () => {
    expect(
      queueFromSnapshot({
        entries: [],
        docs: {
          "pi.inbox": {
            items: [
              { id: 2, mode: "followUp", content: "Next task" },
              { id: 3, mode: "write", entry: { kind: "note" } },
              { id: 4, mode: "steer", content: [{ type: "text", text: "Correction" }] },
            ],
          },
        },
      }),
    ).toEqual([
      { id: 2, text: "Next task", steering: false, editable: false },
      { id: 4, text: "Correction", steering: true, editable: false },
    ]);
  });

  it("offers editing only for text the owner typed", () => {
    expect(
      queueFromSnapshot({
        entries: [],
        docs: {
          "pi.inbox": {
            items: [
              { id: 2, mode: "followUp", content: "Typed" },
              { id: 3, mode: "followUp", content: "Review feedback" },
              {
                id: 4,
                mode: "followUp",
                content: [
                  { type: "text", text: "With a screenshot" },
                  { type: "image", data: "r2://screenshots/png/abc", mimeType: "image/png" },
                ],
              },
              {
                id: 5,
                mode: "followUp",
                content: [
                  { type: "text", text: "With a PDF" },
                  {
                    type: "text",
                    text: '<document name="a.pdf" type="application/pdf" pages="1" ref="r2://documents/pdf/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" />',
                  },
                ],
              },
            ],
          },
          "app.owner-inputs": { submissions: [2, 4, 5] },
        },
      }).map(({ id, text, editable }) => ({ id, text, editable })),
    ).toEqual([
      { id: 2, text: "Typed", editable: true },
      { id: 3, text: "Review feedback", editable: false },
      { id: 4, text: "With a screenshot", editable: false },
      { id: 5, text: "With a PDF", editable: false },
    ]);
  });

  it("handles absent inboxes and removes consumed inputs on the next snapshot", () => {
    expect(queueFromSnapshot({ entries: [], docs: {} })).toEqual([]);
    expect(queueFromSnapshot({ entries: [], docs: { "pi.inbox": { items: [] } } })).toEqual([]);
  });
});

describe("new session context", () => {
  const source = {
    id: "session",
    model: "gpt-6-sol",
    thinkingLevel: "high",
    speed: "fast" as const,
    title: "Task",
    repository: "org/primary",
    updatedAt: 1,
  };

  it("inherits the primary repo and policy, never the active attachment or model settings", () => {
    expect(
      sessionBody(source, {
        entries: [],
        docs: {
          "app.workspace": {
            config: {
              repository: "org/primary",
              ref: "develop",
              networkHosts: ["registry.npmjs.org"],
              branch: "dolly/old",
            },
            activeRepository: "org/secondary",
          },
        },
      }),
    ).toEqual({
      workspace: {
        repository: "org/primary",
        ref: "develop",
        networkHosts: ["registry.npmjs.org"],
      },
    });
  });

  it("preserves repo-less context and can initialize before the first snapshot", () => {
    expect(
      sessionBody(source, { entries: [], docs: { "app.workspace": { config: null } } }),
    ).toEqual({});
    expect(sessionBody(source, null)).toEqual({ workspace: { repository: source.repository } });
    expect(sessionBody({ ...source, model: "Existing session", repository: "" }, null)).toEqual({});
  });
});

describe("session transcript", () => {
  it("shows another session's messages and session waits as notices, not the owner's prompts", () => {
    const user = (id: number, content: string) => ({
      id,
      kind: "pi.user",
      model: [{ role: "user", content, timestamp: id }],
    });

    const evidence =
      "— evidence for `sdk` (computed by the server, not written by the worker) —\nstate: running · no repository checkout · 2 turn(s)";

    const snapshot = Schema.decodeUnknownSync(Snapshot)({
      entries: [
        user(1, workerReportMessage({ child: "sdk", message: "Bumped the SDK.", evidence })),
        user(
          2,
          sessionNoticeMessage({
            from: "root",
            relation: "Your parent session",
            message: "Also the docs",
          }),
        ),
        user(
          3,
          sessionWaitMessage("42", {
            outcome: "finished",
            headline: "Session `sdk` is idle (turn finished).",
            detail: "Last assistant message (tail):\nDone.\n\nTwo paragraphs.",
            prompt: "Decide the next step.",
          }),
        ),
      ],
      docs: {},
    });

    const [report, message, wake] = turnsFromSnapshot(snapshot).map((turn) => turn.prompt);

    expect(report).toMatchObject({
      text: "Bumped the SDK.",
      sessionMessage: { kind: "report", session: "sdk", failed: false, evidence },
    });
    expect(message).toMatchObject({
      text: "Also the docs",
      sessionMessage: { kind: "message", session: "root", text: "Also the docs" },
    });
    expect(wake).toMatchObject({
      text: "Decide the next step.",
      ciWait: {
        kind: "session_turn",
        outcome: "finished",
        headline: "Session sdk is idle (turn finished).",
        trigger: "Last assistant message (tail):\nDone.\n\nTwo paragraphs.",
      },
    });
  });

  it("reads the spawned session from spawn_task's text result and from older JSON results", () => {
    expect(
      spawnedThreadId(
        "spawn_task",
        "done",
        "Spawned task `abc` — https://x/session/abc\nMetadata: …",
      ),
    ).toBe("abc");
    expect(spawnedThreadId("spawn_task", "done", '{"id":"old","model":"gpt-6-sol"}')).toBe("old");
    expect(spawnedThreadId("spawn_task", "done", "Session not found")).toBeNull();
    expect(spawnedThreadId("spawn_task", "running", "Spawned task `abc`")).toBeNull();
  });

  it("renders only validated private screenshot references from tool results", () => {
    const hash = "a".repeat(64);

    const snapshot = Schema.decodeUnknownSync(Snapshot)({
      entries: [
        {
          id: 1,
          kind: "tool",
          model: [
            {
              role: "toolResult",
              toolName: "preview",
              toolCallId: "capture",
              content: [
                { type: "text", text: "Screenshot" },
                { type: "image", mimeType: "image/png", data: `r2://screenshots/png/${hash}` },
                { type: "image", data: "https://untrusted.test/image.png" },
                { type: "image", data: "r2://other/key" },
              ],
            },
          ],
        },
      ],
      docs: {},
    });

    expect(turnsFromSnapshot(snapshot)[0]?.items).toMatchObject([
      {
        kind: "steps",
        steps: [{ output: "Screenshot", images: [`/api/screenshots/png/${hash}`] }],
      },
    ]);
  });

  it("reports live activity without exposing reasoning, including sequential queued tools", () => {
    const entries = [{ id: 1, kind: "pi.user", model: [{ role: "user", content: "Run tests" }] }];

    const snapshot = (live: typeof Live.Type) =>
      Schema.decodeUnknownSync(Snapshot)({ entries, docs: { "pi.live": live } });

    const [thinking] = turnsFromSnapshot(
      snapshot({
        run: {},
        generation: {
          message: {
            role: "assistant",
            content: [{ type: "thinking", thinking: "Private reasoning" }],
          },
        },
      }),
    );

    expect(thinking?.activity).toBe("Thinking");
    expect(thinking?.items).toEqual([]);

    const [responding] = turnsFromSnapshot(
      snapshot({
        run: {},
        generation: { message: { role: "assistant", content: "Checking tests." } },
      }),
    );

    expect(responding?.activity).toBe("Responding");
    // Text still streaming in is held back so the reply appears in one piece.
    expect(responding?.items).toEqual([]);

    const [tools] = turnsFromSnapshot(
      snapshot({
        run: {},
        tools: [
          { callId: "1", name: "shell", status: "running", output: "Testing" },
          { callId: "2", name: "workspace", status: "pending" },
        ],
      }),
    );

    expect(tools?.activity).toBe("Running shell");
    expect(tools?.items[0]).toMatchObject({
      steps: [{ status: "running", output: "Testing" }, { status: "pending" }],
    });
    expect(turnsFromSnapshot(snapshot({}))[0]?.activity).toBeUndefined();
  });

  it("shows provider failures with empty assistant content instead of silently dropping them", () => {
    const snapshot = Schema.decodeUnknownSync(Snapshot)({
      entries: [
        { id: 22, kind: "pi.user", model: [{ role: "user", content: "hi" }] },
        {
          id: 25,
          kind: "pi.system",
          model: [{ role: "system", content: "Internal instructions that must not render" }],
        },
        {
          id: 27,
          kind: "pi.assistant",
          model: [
            {
              role: "assistant",
              content: [],
              stopReason: "error",
              errorMessage: "Model unavailable",
            },
          ],
        },
      ],
      docs: {
        "pi.live": {
          runFailure: {
            taskId: 26,
            inputs: [21],
            first: 22,
            reason: "model_error",
            detail: "Model unavailable",
          },
        },
      },
    });

    const [turn] = turnsFromSnapshot(snapshot);
    expect(turn?.prompt?.text).toBe("hi");
    expect(turn?.failure).toMatchObject({ reason: "model_error", detail: "Model unavailable" });
    expect(turn?.running).toBe(false);
    expect(turn?.answer).toBeUndefined();
    expect(turn?.items).toEqual([]);
  });

  it("shows run failures even without an assistant entry or a failure detail", () => {
    const snapshot = Schema.decodeUnknownSync(Snapshot)({
      entries: [],
      docs: { "pi.live": { runFailure: { reason: "no_model" } } },
    });

    expect(turnsFromSnapshot(snapshot)[0]?.failure?.reason).toBe("no_model");
  });

  it("clears transient provider errors after recovery and exposes retry backoff while running", () => {
    const entries = [
      { id: 1, kind: "pi.user", model: [{ role: "user", content: "hi" }] },
      {
        id: 2,
        kind: "pi.assistant",
        model: [
          { role: "assistant", content: [], stopReason: "error", errorMessage: "Rate limited" },
        ],
      },
    ];

    const retry = { at: 5_000, error: "Rate limited" };

    const pending = Schema.decodeUnknownSync(Snapshot)({
      entries,
      docs: { "pi.live": { run: {}, generation: { retry } } },
    });

    const [running] = turnsFromSnapshot(pending);
    expect(running?.retry).toEqual(retry);
    expect(running?.running).toBe(true);
    expect(running?.failure).toBeUndefined();

    const recovered = Schema.decodeUnknownSync(Snapshot)({
      entries: [
        ...entries,
        {
          id: 3,
          kind: "pi.assistant",
          model: [
            { role: "assistant", content: [{ type: "text", text: "Hello!" }], stopReason: "stop" },
          ],
        },
      ],
      docs: { "pi.live": {} },
    });

    const [completed] = turnsFromSnapshot(recovered);
    expect(completed?.answer?.text).toBe("Hello!");
    expect(completed?.failure).toBeUndefined();
  });

  it("attaches a retained failure to its original prompt rather than a newer queued message", () => {
    const snapshot = Schema.decodeUnknownSync(Snapshot)({
      entries: [
        { id: 1, kind: "pi.user", model: [{ role: "user", content: "First task" }] },
        { id: 2, kind: "pi.user", model: [{ role: "user", content: "Next task" }] },
      ],
      docs: {
        "pi.live": {
          run: {},
          runFailure: { first: 1, reason: "model_error", detail: "Failed first task" },
        },
      },
    });

    const turns = turnsFromSnapshot(snapshot);
    expect(turns[0]?.failure?.detail).toBe("Failed first task");
    expect(turns[1]?.failure).toBeUndefined();
    expect(turns[1]?.running).toBe(true);
  });

  it("shows a settled turn's last successful ask_owner question when it has no reply of its own", () => {
    const call = (id: string, question: string) => ({
      type: "toolCall",
      id,
      name: "ask_owner",
      arguments: { question },
    });

    const result = (id: string, value: AskResult) => ({
      role: "toolResult",
      toolCallId: id,
      toolName: "ask_owner",
      content: [{ type: "text", text: JSON.stringify(value) }],
    });

    const [turn] = turnsFromSnapshot(
      Schema.decodeUnknownSync(Snapshot)({
        entries: [
          { id: 1, kind: "pi.input", model: [{ role: "user", content: "Check the cache" }] },
          {
            id: 2,
            kind: "pi.message",
            model: [
              {
                role: "assistant",
                stopReason: "toolUse",
                content: [call("call-1", "Postgres or SQLite for the cache?")],
              },
              result("call-1", { ok: true, question: "Postgres or SQLite for the cache?" }),
              {
                role: "assistant",
                stopReason: "toolUse",
                content: [call("call-2", "  Ship it today, or wait for the review?  ")],
              },
              result("call-2", { ok: true, question: "Ship it today, or wait for the review?" }),
            ],
          },
        ],
        docs: {},
      }),
    );

    // The last successful call wins, trimmed; nothing before it is promoted to the answer.
    expect(turn?.answer).toBeUndefined();
    expect(turn?.ownerQuestion).toEqual({
      id: "call-2",
      text: "Ship it today, or wait for the review?",
    });
  });

  it("keeps a reply after ask_owner as the answer instead of showing the question twice", () => {
    const question = "Postgres or SQLite for the cache?";

    const [turn] = turnsFromSnapshot(
      Schema.decodeUnknownSync(Snapshot)({
        entries: [
          { id: 1, kind: "pi.input", model: [{ role: "user", content: "Pick a database" }] },
          {
            id: 2,
            kind: "pi.message",
            model: [
              {
                role: "assistant",
                stopReason: "toolUse",
                content: [
                  { type: "toolCall", id: "call-1", name: "ask_owner", arguments: { question } },
                ],
              },
              {
                role: "toolResult",
                toolCallId: "call-1",
                toolName: "ask_owner",
                content: [{ type: "text", text: JSON.stringify({ ok: true, question }) }],
              },
              {
                role: "assistant",
                stopReason: "stop",
                content: [{ type: "text", text: `I need a decision: ${question}` }],
              },
            ],
          },
        ],
        docs: {},
      }),
    );

    expect(turn?.answer?.text).toBe(`I need a decision: ${question}`);
    expect(turn?.ownerQuestion).toBeUndefined();
  });

  it("only shows a question from a successful, settled ask_owner call", () => {
    const question = "Postgres or SQLite for the cache?";

    const call = {
      role: "assistant",
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: "call-1", name: "ask_owner", arguments: { question } }],
    };

    const result = (value: AskResult, isError = false) => ({
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "ask_owner",
      isError,
      content: [{ type: "text", text: JSON.stringify(value) }],
    });

    const prompt = { id: 1, kind: "pi.user", model: [{ role: "user", content: "Pick one" }] };

    const snapshot = (entries: object[], live: typeof Live.Type = {}) =>
      Schema.decodeUnknownSync(Snapshot)({
        entries: [prompt, { id: 2, kind: "pi.message", model: entries }],
        docs: { "pi.live": live },
      });

    const ok = result({ ok: true, question });

    // A spawned session's refused call still answers normally, with `ok: false`.
    const refused = turnsFromSnapshot(
      snapshot([call, result({ ok: false, error: "Hand it to your parent session instead." })]),
    )[0];

    expect(refused?.ownerQuestion).toBeUndefined();

    // A tool error doesn't count, even if its output looks successful.
    const errored = turnsFromSnapshot(snapshot([call, result({ ok: true, question }, true)]))[0];
    expect(errored?.ownerQuestion).toBeUndefined();

    // The run is still going: the question waits until it settles.
    const running = turnsFromSnapshot(snapshot([call, ok], { run: {} }))[0];
    expect(running?.running).toBe(true);
    expect(running?.ownerQuestion).toBeUndefined();

    const failed = turnsFromSnapshot(
      snapshot([
        call,
        ok,
        { role: "assistant", content: [], stopReason: "error", errorMessage: "Model unavailable" },
      ]),
    )[0];

    expect(failed?.failure?.reason).toBe("model_error");
    expect(failed?.ownerQuestion).toBeUndefined();

    const stopped = turnsFromSnapshot(
      snapshot([call, ok, { role: "assistant", content: [], stopReason: "aborted" }]),
    )[0];

    expect(stopped?.failure?.reason).toBe("aborted");
    expect(stopped?.ownerQuestion).toBeUndefined();

    const interrupted = turnsFromSnapshot(
      Schema.decodeUnknownSync(Snapshot)({
        entries: [
          prompt,
          { id: 2, kind: "pi.message", model: [call, ok] },
          {
            id: 3,
            kind: "pi.user",
            model: [{ role: "user", content: `Stop that\n\n${INTERRUPT_NOTE_BLOCK}` }],
          },
        ],
        docs: {},
      }),
    )[0];

    expect(interrupted?.interrupted).toBe(true);
    expect(interrupted?.ownerQuestion).toBeUndefined();
  });

  it("does not bring a stopped turn's question back after the next prompt", () => {
    const question = "Postgres or SQLite for the cache?";
    const prompt = { id: 1, kind: "pi.user", model: [{ role: "user", content: "Pick one" }] };

    const asked = {
      id: 2,
      kind: "pi.message",
      model: [
        {
          role: "assistant",
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "call-1", name: "ask_owner", arguments: { question } }],
        },
        {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "ask_owner",
          content: [{ type: "text", text: JSON.stringify({ ok: true, question }) }],
        },
      ],
    };

    // Stopped before a reply: the abort lives in the live run failure, with no aborted message.
    const stopped = turnsFromSnapshot(
      Schema.decodeUnknownSync(Snapshot)({
        entries: [prompt, asked],
        docs: { "pi.live": { runFailure: { first: 1, reason: "aborted" } } },
      }),
    )[0];

    expect(stopped?.failure?.reason).toBe("aborted");
    expect(stopped?.ownerQuestion).toBeUndefined();

    // The next prompt clears the run failure; the old turn must not claim its question now.
    const turns = turnsFromSnapshot(
      Schema.decodeUnknownSync(Snapshot)({
        entries: [
          prompt,
          asked,
          { id: 3, kind: "pi.user", model: [{ role: "user", content: "Skip staging for now." }] },
        ],
        docs: {},
      }),
    );

    expect(turns[0]?.failure).toBeUndefined();
    expect(turns[0]?.ownerQuestion).toBeUndefined();
    expect(turns[1]?.prompt?.text).toBe("Skip staging for now.");
  });

  it("groups each prompt with its tool steps and final answer", () => {
    const snapshot = Schema.decodeUnknownSync(Snapshot)({
      entries: [
        {
          id: 1,
          kind: "pi.input",
          model: [{ role: "user", content: "Run tests", timestamp: 1_000 }],
        },
        {
          id: 2,
          kind: "pi.message",
          model: [
            {
              role: "assistant",
              timestamp: 2_000,
              content: [
                { type: "thinking", thinking: "Private reasoning" },
                { type: "text", text: "Checking now." },
                {
                  type: "toolCall",
                  id: "call-1",
                  name: "bash",
                  arguments: { command: "pnpm test" },
                },
              ],
            },
            {
              role: "toolResult",
              toolCallId: "call-1",
              toolName: "bash",
              timestamp: 3_000,
              content: [{ type: "text", text: "3 tests passed" }],
            },
            {
              role: "assistant",
              timestamp: 61_000,
              content: [{ type: "text", text: "All green." }],
            },
          ],
        },
        { id: 3, kind: "bookkeeping" },
      ],
      before: 0,
      docs: {},
    });

    expect(turnsFromSnapshot(snapshot)).toEqual([
      {
        id: "1-0",
        prompt: { text: "Run tests", at: 1_000 },
        items: [
          { kind: "text", id: "2-0-1", text: "Checking now." },
          {
            kind: "steps",
            id: "steps-call-1",
            steps: [
              {
                id: "call-1",
                name: "bash",
                detail: "pnpm test",
                output: "3 tests passed",
                status: "done",
                startedAt: 2000,
                endedAt: 3000,
              },
            ],
          },
        ],
        answer: { id: "2-2-0", text: "All green." },
        steps: 1,
        startedAt: 2_000,
        endedAt: 61_000,
        running: false,
      },
    ]);
  });

  it("serves referenced screenshots without exposing their storage references as prompt text", () => {
    const png = "a".repeat(64);
    const jpeg = "b".repeat(64);

    const snapshot = Schema.decodeUnknownSync(Snapshot)({
      entries: [
        {
          id: 1,
          kind: "pi.user",
          model: [
            {
              role: "user",
              timestamp: 1000,
              content: [
                { type: "text", text: "Review this" },
                {
                  type: "image",
                  mimeType: "image/png",
                  data: `r2://screenshots/png/${png}`,
                  name: "shot.png",
                },
                { type: "image", mimeType: "image/jpeg", data: `r2://screenshots/jpeg/${jpeg}` },
                { type: "image", mimeType: "image/png", data: "r2://screenshots/png/not-a-hash" },
              ],
            },
          ],
        },
      ],
      docs: {},
    });

    expect(turnsFromSnapshot(snapshot)[0]?.prompt).toEqual({
      text: "Review this",
      at: 1000,
      images: [
        { src: `/api/screenshots/png/${png}`, name: "shot.png" },
        { src: `/api/screenshots/jpeg/${jpeg}`, name: "image.jpg" },
      ],
    });
  });

  it("rejects malformed API snapshots instead of assuming their shape", () => {
    expect(() =>
      Schema.decodeUnknownSync(Snapshot)({ entries: [{ model: "bad" }], docs: {} }),
    ).toThrow();
  });

  it("keeps a running turn open with running tools, holding back live text and finished tools", () => {
    const snapshot = Schema.decodeUnknownSync(Snapshot)({
      entries: [{ id: 1, kind: "pi.input", model: [{ role: "user", content: "Fix it" }] }],
      docs: {
        "pi.live": {
          run: {},
          generation: {
            message: {
              role: "assistant",
              content: [{ type: "text", text: "Working on the fix." }],
            },
          },
          tools: [
            { callId: "1", name: "shell", status: "running", output: "Running tests" },
            { callId: "2", name: "workspace", status: "done", output: "Already in transcript" },
          ],
        },
      },
    });

    const [turn] = turnsFromSnapshot(snapshot);

    expect(turn?.running).toBe(true);
    expect(turn?.answer).toBeUndefined();
    expect(turn?.items).toEqual([
      {
        kind: "steps",
        id: "steps-1",
        steps: [{ id: "1", name: "shell", detail: "", output: "Running tests", status: "running" }],
      },
    ]);
  });

  it("holds back streaming text, then shows the saved final reply as the answer at once", () => {
    const prompt = { id: 1, kind: "pi.input", model: [{ role: "user", content: "Fix it" }] };

    const looked = [
      {
        role: "assistant",
        stopReason: "toolUse",
        content: [
          { type: "text", text: "Looking." },
          { type: "toolCall", id: "1", name: "shell", arguments: { command: "ls" } },
        ],
      },
      { role: "toolResult", toolCallId: "1", content: "ok" },
    ];

    const [working] = turnsFromSnapshot(
      Schema.decodeUnknownSync(Snapshot)({
        entries: [prompt, { id: 2, kind: "pi.message", model: looked }],
        docs: {
          "pi.live": {
            run: {},
            generation: {
              message: {
                role: "assistant",
                content: [
                  { type: "text", text: "Half a sen" },
                  { type: "toolCall", id: "2", name: "shell", arguments: { command: "pwd" } },
                ],
              },
            },
          },
        },
      }),
    );

    // The live tool call shows; its message's streaming text does not.
    expect(working?.answer).toBeUndefined();
    expect(working?.items).toMatchObject([
      { kind: "text", text: "Looking." },
      { kind: "steps", steps: [{ id: "1" }] },
      { kind: "steps", id: "steps-2", steps: [{ id: "2", status: "running" }] },
    ]);

    const final = {
      role: "assistant",
      stopReason: "stop",
      content: [{ type: "text", text: "Fixed." }],
    };

    const [winding] = turnsFromSnapshot(
      Schema.decodeUnknownSync(Snapshot)({
        entries: [prompt, { id: 2, kind: "pi.message", model: [...looked, final] }],
        docs: { "pi.live": { run: {} } },
      }),
    );

    // Saved before the run ends: already the answer, so it doesn't move out of the work log later.
    expect(winding?.running).toBe(true);
    expect(winding?.answer).toEqual({ id: "2-2-0", text: "Fixed." });
  });
  it("puts a live tool after hidden text in the group it will have once saved", () => {
    const prompt = { id: 1, kind: "pi.input", model: [{ role: "user", content: "Fix it" }] };

    const first = {
      role: "assistant",
      stopReason: "toolUse",
      content: [{ type: "toolCall", id: "call-1", name: "shell", arguments: { command: "ls" } }],
    };

    const result = { role: "toolResult", toolCallId: "call-1", content: "ok" };

    const second = {
      role: "assistant",
      content: [
        { type: "text", text: "Now running the tests." },
        { type: "toolCall", id: "call-2", name: "shell", arguments: { command: "pnpm test" } },
      ],
    };

    const groups = (turn: ReturnType<typeof turnsFromSnapshot>[number] | undefined) =>
      turn?.items.flatMap((item) =>
        item.kind === "steps" ? [[item.id, item.steps.map((step) => step.id)]] : [],
      );

    const [live] = turnsFromSnapshot(
      Schema.decodeUnknownSync(Snapshot)({
        entries: [prompt, { id: 2, kind: "pi.message", model: [first, result] }],
        docs: { "pi.live": { run: {}, generation: { message: second } } },
      }),
    );

    const [saved] = turnsFromSnapshot(
      Schema.decodeUnknownSync(Snapshot)({
        entries: [
          prompt,
          {
            id: 2,
            kind: "pi.message",
            model: [first, result, { ...second, stopReason: "toolUse" }],
          },
        ],
        docs: { "pi.live": { run: {} } },
      }),
    );

    expect(groups(live)).toEqual([
      ["steps-call-1", ["call-1"]],
      ["steps-call-2", ["call-2"]],
    ]);
    expect(groups(saved)).toEqual(groups(live));
    expect(live?.items.some((item) => item.kind === "text")).toBe(false);
  });

  it("shows a saved reply cut off at the output limit as the answer while the run winds down", () => {
    const [turn] = turnsFromSnapshot(
      Schema.decodeUnknownSync(Snapshot)({
        entries: [
          { id: 1, kind: "pi.input", model: [{ role: "user", content: "Explain" }] },
          {
            id: 2,
            kind: "pi.message",
            model: [
              {
                role: "assistant",
                stopReason: "length",
                content: [{ type: "text", text: "Long" }],
              },
            ],
          },
        ],
        docs: { "pi.live": { run: {} } },
      }),
    );

    expect(turn?.running).toBe(true);
    expect(turn?.answer).toEqual({ id: "2-0-0", text: "Long" });
  });
});

describe("compaction summaries", () => {
  const summary = (id: number, text: string, timestamp = id) => ({
    id,
    kind: COMPACTION_ENTRY_KIND,
    model: [{ role: "user", content: [{ type: "text", text }], timestamp }],
  });

  const wrapped = (body: string) => `${SUMMARY_LEAD_IN}\n\n<summary>\n${body}\n</summary>`;

  const transcript = (entries: unknown[]) =>
    Schema.decodeUnknownSync(Snapshot)({ entries, docs: {} });

  it("shows a summary as a notice in its place, never as the owner's prompt", () => {
    const turns = turnsFromSnapshot(
      transcript([
        summary(1, wrapped("## Goal\nShip the sample dashboard.")),
        {
          id: 2,
          kind: "pi.user",
          model: [{ role: "user", content: "Next task", timestamp: 2 }],
        },
        { id: 3, kind: "pi.assistant", model: [{ role: "assistant", content: "Done" }] },
      ]),
    );

    // The notice keeps the entry's place in the transcript, and carries the summary alone.
    expect(turns[0]).toEqual({
      id: "1-0",
      compaction: { id: "1", text: "## Goal\nShip the sample dashboard.", at: 1 },
      items: [],
      steps: 0,
      running: false,
    });
    expect(turns[0]?.prompt).toBeUndefined();
    expect(turns[1]?.prompt).toEqual({ text: "Next task", at: 2 });

    // Not the owner's: no rail mark (nothing to jump to, nothing to show in the list).
    expect(railMarks(turns)).toEqual([
      expect.objectContaining({ id: "2-0", preview: "Next task" }),
    ]);

    // Nor a prompt a pending send can settle against, and never one it matches by its text.
    const sending = (content: string, after: number) => ({
      requestId: content,
      session: "s",
      content,
      attachments: [],
      after,
    });

    expect(pendingSends([sending("Next task", 1)], "s", turns, [])).toEqual([]);
    expect(
      pendingSends([sending("## Goal\nShip the sample dashboard.", 1)], "s", turns, []),
    ).toHaveLength(1);
  });

  it("gives a reply after a summary to the notice's turn, leaving the prompt before it without one", () => {
    const turns = turnsFromSnapshot(
      transcript([
        {
          id: 1,
          kind: "pi.user",
          model: [{ role: "user", content: "Continue the work", timestamp: 1 }],
        },
        summary(2, wrapped("Earlier: the sample dashboard."), 2),
        {
          id: 3,
          kind: "pi.assistant",
          model: [
            {
              role: "assistant",
              content: [{ type: "text", text: "Continued successfully" }],
              stopReason: "stop",
              timestamp: 3,
            },
          ],
        },
      ]),
    );

    // The compaction starts a turn of its own, as it does in the transcript: the reply is its
    // answer, so the rail card for the prompt before it carries no reply (the server's index
    // agrees, which is what keeps an indexed card the same as the loaded one).
    expect(turns[1]?.answer).toEqual({ id: "3-0-0", text: "Continued successfully" });
    expect(turns[0]?.answer).toBeUndefined();
    expect(railMarks(turns)).toEqual([
      expect.objectContaining({ id: "1-0", preview: "Continue the work" }),
    ]);
    expect(railMarks(turns)[0]?.reply).toBeUndefined();
  });

  it("strips the lead-in and the wrapper, and shows a summary stored without them as it stands", () => {
    const [wrappedTurn, bareTurn, leadInTurn] = turnsFromSnapshot(
      transcript([
        summary(1, wrapped("Plain summary")),
        summary(2, "Plain summary"),
        summary(
          3,
          "The conversation history before this point was compacted into the following summary: Plain summary",
        ),
      ]),
    );

    expect(wrappedTurn?.compaction?.text).toBe("Plain summary");
    expect(bareTurn?.compaction?.text).toBe("Plain summary");
    expect(leadInTurn?.compaction?.text).toBe(" Plain summary");
  });

  it("leaves a transcript without a compaction entry exactly as it was", () => {
    expect(
      turnsFromSnapshot(
        transcript([
          {
            id: 1,
            kind: "pi.user",
            model: [{ role: "user", content: "Explain the build", timestamp: 1 }],
          },
          {
            id: 2,
            kind: "pi.assistant",
            model: [{ role: "assistant", content: "It bundles the app.", timestamp: 2 }],
          },
        ]),
      ),
    ).toEqual([
      {
        id: "1-0",
        prompt: { text: "Explain the build", at: 1 },
        items: [],
        steps: 0,
        running: false,
        startedAt: 2,
        endedAt: 2,
        answer: { id: "2-0", text: "It bundles the app." },
      },
    ]);
  });

  it("falls back to today's rendering for a compaction entry it cannot read", () => {
    const [assistantEntry, emptyEntry, twoMessages] = turnsFromSnapshot(
      transcript([
        {
          id: 1,
          kind: COMPACTION_ENTRY_KIND,
          model: [{ role: "assistant", content: [{ type: "text", text: "Not a summary" }] }],
        },
        {
          id: 2,
          kind: COMPACTION_ENTRY_KIND,
          model: [{ role: "user", content: [{ type: "text", text: "" }], timestamp: 2 }],
        },
        {
          id: 3,
          kind: COMPACTION_ENTRY_KIND,
          model: [
            {
              role: "user",
              content: "Not the shape: one message, or it is the owner's",
              timestamp: 3,
            },
            { role: "user", content: "Both of them", timestamp: 4 },
          ],
        },
      ]),
    );

    // An entry whose message is not the summary is mapped as it always was: shown, not dropped.
    expect(assistantEntry?.compaction).toBeUndefined();
    expect(assistantEntry?.answer).toEqual({ id: "1-0-0", text: "Not a summary" });

    // An empty summary is still a user-role message, so it keeps today's (empty) prompt.
    expect(emptyEntry?.compaction).toBeUndefined();
    expect(emptyEntry?.prompt).toEqual({ text: "", at: 2 });

    // More than one message is no notice either: both stay the owner's prompts, and the turn index
    // treats the entry the same way (test/conversation.test.ts asks its route the same question).
    expect(twoMessages?.compaction).toBeUndefined();
    expect(twoMessages?.prompt).toEqual({
      text: "Not the shape: one message, or it is the owner's",
      at: 3,
    });
  });

  it("strips only Pi's wrapper, whatever shape the stored summary has", () => {
    const plain = "Ship the sample dashboard.";

    const markdown = [
      "## Goal",
      "Use <b>bold</b> and `code`, with <not-a-tag> and 5 < 6 in the text.",
      "A wrapper mentioned in prose, <summary>, stays.",
    ].join("\n");

    const long = Array.from({ length: 400 }, (_, line) => `Line ${line} of a long summary.`).join(
      "\n",
    );

    const stored: { name: string; text: string; expected: string }[] = [
      {
        name: "the full wrapper",
        text: `${SUMMARY_LEAD_IN}\n\n<summary>\n${plain}\n</summary>`,
        expected: plain,
      },
      {
        name: "only an opening tag",
        text: `${SUMMARY_LEAD_IN}\n\n<summary>\n${plain}`,
        expected: plain,
      },
      {
        name: "text after the closing tag",
        text: `${SUMMARY_LEAD_IN}\n\n<summary>\n${plain}\n</summary>\nAnd a note after it.`,
        // Every word is kept; the stray tag an odd shape left is not guessed about.
        expected: `${plain}\n</summary>\nAnd a note after it.`,
      },
      {
        name: "a very long summary",
        text: `${SUMMARY_LEAD_IN}\n\n<summary>\n${long}\n</summary>`,
        expected: long,
      },
      {
        name: "markdown and HTML-looking text",
        text: `${SUMMARY_LEAD_IN}\n\n<summary>\n${markdown}\n</summary>`,
        expected: markdown,
      },
    ];

    for (const { name, text, expected } of stored) expect(summaryText(text), name).toBe(expected);
  });
});

describe("browser session index", () => {
  it("recovers from invalid JSON and old or malformed records", () => {
    expect(readSessions("not json")).toEqual([]);
    expect(readSessions('[{"id":"missing-fields"}]')).toEqual([]);
  });

  it("rejects a row when a known optional field has the wrong shape", () => {
    const base = {
      id: "session-1",
      model: "gpt-6-sol",
      title: "Fix tests",
      repository: "owner/repo",
      updatedAt: 1,
    };

    expect(readSessions(JSON.stringify([{ ...base, archived: "yes" }]))).toEqual([]);
    expect(readSessions(JSON.stringify([{ ...base, status: { text: "Waiting", at: 1 } }]))).toEqual(
      [],
    );
    expect(readSessions(JSON.stringify([{ ...base, automation: "review-ish" }]))).toEqual([]);
    expect(
      readSessions(
        JSON.stringify([
          {
            ...base,
            pullRequest: { repository: "owner/repo", number: "1", url: "https://example.com" },
          },
        ]),
      ),
    ).toEqual([]);
  });

  it("keeps metadata and strips unrecognized fields", () => {
    expect(
      readSessions(
        JSON.stringify([
          {
            id: "session-1",
            model: "gpt-6-sol",
            title: "Fix tests",
            repository: "owner/repo",
            updatedAt: 1,
            token: "never-store-this",
          },
        ]),
      ),
    ).toEqual([
      {
        id: "session-1",
        model: "gpt-6-sol",
        title: "Fix tests",
        repository: "owner/repo",
        updatedAt: 1,
      },
    ]);
  });
});

/** One API answer, as the Worker sends it: JSON, a status, and whatever headers it carries. */
function answer<Body>(
  body: Body,
  { status = 200, headers = {} }: { status?: number; headers?: Record<string, string> } = {},
) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("sign-in answers", () => {
  it("raises the reload prompt only for a build that differs from the first one seen", async () => {
    const builds: string[] = [];
    const stop = onBuildChanged((build) => builds.push(build));

    const send = async (build?: string) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () =>
          answer({ ok: true }, build ? { headers: { "X-Dolly-Build": build } } : {}),
        ),
      );

      await request("/anything").catch(() => undefined);
    };

    // The first answer's value is the baseline this page runs; two answers later, a different one
    // is a deploy and an answer with no stamp at all is not.
    await send("wiring-one");
    const baseline = builds.length;

    await send();
    expect(builds).toHaveLength(baseline);

    await send("wiring-two");
    expect(builds.slice(baseline)).toEqual(["wiring-two"]);

    await send("wiring-two");
    await send();
    expect(builds.slice(baseline)).toEqual(["wiring-two"]);

    stop();
  });

  it("reads the build from /api/auth's answer when the header is missing", async () => {
    const builds: string[] = [];
    const stop = onBuildChanged((build) => builds.push(build));
    const github = { connected: false } as const;

    const read = async (build?: string) => {
      const body =
        build === undefined
          ? { github, ownerClaimed: false, user: null }
          : { github, ownerClaimed: false, user: null, build };

      vi.stubGlobal(
        "fetch",
        vi.fn(async () => answer(body)),
      );

      await authState();
    };

    await read("auth-one");
    const baseline = builds.length;

    await read("auth-one");
    await read();
    expect(builds).toHaveLength(baseline);

    await read("auth-two");
    expect(builds.slice(baseline)).toEqual(["auth-two"]);

    stop();
  });

  it("names a revoked sign-in's code and tells the app, and leaves other 401s alone", async () => {
    const signedOut = vi.fn();
    const stop = onSignedOut(signedOut);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        answer({ error: "Signed out on another device", code: "session_revoked" }, { status: 401 }),
      ),
    );

    const revoked = await request("/auth").catch((cause: Error) => cause);

    expect(revoked).toBeInstanceOf(RequestError);

    if (!(revoked instanceof RequestError)) throw new Error("expected a RequestError");

    expect(revoked.status).toBe(401);
    expect(revoked.code).toBe("session_revoked");
    expect(revoked.message).toBe("Signed out on another device");
    expect(signedOut).toHaveBeenCalledTimes(1);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer({ error: "Sign in to dolly." }, { status: 401 })),
    );

    const plain = await request("/auth").catch((cause: Error) => cause);

    if (!(plain instanceof RequestError)) throw new Error("expected a RequestError");

    expect(plain.status).toBe(401);
    expect(plain.code).toBeUndefined();
    // Today's behaviour: a 401 without the code changes nothing about the sign-in.
    expect(signedOut).toHaveBeenCalledTimes(1);

    stop();
  });

  it("reads a signed-out answer, which names the build and a null sid", async () => {
    const github = {
      connected: true,
      owner: "octocat",
      appSlug: "dolly-test",
      installUrl: "https://github.com/apps/dolly-test/installations/new",
      settingsUrl: "https://github.com/settings/apps/dolly-test",
      ingress: null,
      senders: ["octocat"],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        answer({ github, ownerClaimed: true, user: null, sid: null, build: "a1b2c3d" }),
      ),
    );

    const state = await authState();

    // The Worker sends `sid: null` when nothing is signed in; the page has to parse that, or the
    // gate it just reached would read as an unreachable server.
    expect(state.user).toBeNull();
    expect(state.sid).toBeNull();
    expect(state.build).toBe("a1b2c3d");
  });

  it("reads the 200 a revoked sign-in gets, and names it without re-reading", async () => {
    const signedOut = vi.fn();
    const stop = onSignedOut(signedOut);

    const github = {
      connected: true,
      owner: "octocat",
      appSlug: "dolly-test",
      installUrl: "https://github.com/apps/dolly-test/installations/new",
      settingsUrl: "https://github.com/settings/apps/dolly-test",
      ingress: null,
      senders: ["octocat"],
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        answer({
          github,
          ownerClaimed: true,
          user: null,
          sid: null,
          build: "a1b2c3d",
          error: "Signed out on another device",
          code: "session_revoked",
        }),
      ),
    );

    const state = await authState();

    expect(state.user).toBeNull();
    expect(state.error).toBe("Signed out on another device");
    expect(authRevoked(state)).toBe(true);
    // A 200 is not a refusal: nothing re-reads `/api/auth` off the back of this answer.
    expect(signedOut).not.toHaveBeenCalled();

    stop();
  });

  it("keeps a plain signed-out answer, and an older server's, as a plain gate", async () => {
    const github = { connected: false } as const;

    const read = async (body: Parameters<typeof answer>[0]) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => answer(body)),
      );

      return authState();
    };

    // Signed out, naming the build and a null sid, but no reason: today's plain gate.
    expect(authRevoked(await read({ github, ownerClaimed: true, user: null, sid: null }))).toBe(
      false,
    );
    // An older server: no build, no sid, and no code either.
    expect(authRevoked(await read({ github, ownerClaimed: false, user: null }))).toBe(false);
    // A signed-in answer is never a revocation.
    expect(
      authRevoked(
        await read({
          github,
          ownerClaimed: true,
          user: { login: "octocat" },
          sid: "currentbrowserid000022",
          build: null,
        }),
      ),
    ).toBe(false);
  });

  it("reads an older server's /api/auth answer, which names neither a build nor a sid", async () => {
    const builds = vi.fn();
    const stop = onBuildChanged(builds);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        answer({
          github: {
            connected: true,
            owner: "octocat",
            appSlug: "dolly-test",
            installUrl: "https://github.com/apps/dolly-test/installations/new",
            settingsUrl: "https://github.com/settings/apps/dolly-test",
            ingress: null,
            senders: ["octocat"],
          },
          ownerClaimed: true,
          user: { login: "octocat" },
        }),
      ),
    );

    const state = await authState();

    expect(state.user).toEqual({ login: "octocat" });
    expect(state.build).toBeUndefined();
    expect(state.sid).toBeUndefined();
    // No build anywhere in the answer, so no reload prompt: a new page on an older server is quiet.
    expect(builds).not.toHaveBeenCalled();

    stop();
  });

  it("reads the device list as the contract names it", async () => {
    const calls: string[] = [];

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        calls.push(String(input));

        return answer({
          devices: [
            {
              id: "currentbrowserid000022",
              label: "Firefox on macOS",
              country: "IE",
              createdAt: 1,
              lastUsedAt: 2,
              adopted: false,
              current: true,
            },
            {
              id: "otherbrowserid00000002",
              label: "",
              country: null,
              createdAt: 3,
              lastUsedAt: 4,
              adopted: true,
              current: false,
            },
          ],
        });
      }),
    );

    const list = await authDevices();

    // The contract names the route with its `/api` prefix once: `request` adds the one on the wire.
    expect(calls).toEqual(["/api/auth/devices"]);
    expect(list.devices.map((device) => [device.id, device.current, device.country])).toEqual([
      ["currentbrowserid000022", true, "IE"],
      ["otherbrowserid00000002", false, null],
    ]);
  });

  it("refuses an answer that is not a device list, and keeps the outage's status", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer({ error: "Unavailable" }, { status: 502 })),
    );

    const failure = await authDevices().catch((cause: Error) => cause);

    expect(failure).toBeInstanceOf(RequestError);

    if (!(failure instanceof RequestError)) throw new Error("expected a RequestError");

    expect(failure.status).toBe(502);

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => answer({ devices: "one" })),
    );
    await expect(authDevices()).rejects.toThrow();
  });
});
