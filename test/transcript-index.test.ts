import { env } from "cloudflare:workers";
import { SELF, abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { CompactionEntry, type ConversationId, type EntryDraft } from "@earendil-works/pi-durable";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { headers, signIn } from "./session";
import { resetStorage } from "./storage";
import { mockFetch } from "./titles";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** A secret the owner has stored (a connected Claude API key), so redact() knows it by value. */
const storedSecret = "stored-owner-secret-value-7f3a9c";

/** Credential formats redact() must catch without knowing them. Made up; none is real. */
const leaks = {
  aws: "AKIAZZTESTEXAMPLE7QX",
  github: `ghp_${"T3stT0ken".repeat(4)}`,
  openai: `sk-proj-${"Q9xTestKey".repeat(3)}`,
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ0ZXN0LXVzZXIifQ.c2lnbmF0dXJldGVzdHZhbHVl",
  pem: "-----BEGIN RSA PRIVATE KEY-----\nMIIBOgIBAAJBAKjtestpemblockbodyQQ\n-----END RSA PRIVATE KEY-----",
  assignment: "DB_PASSWORD=hunter2zebra",
  /** Quoted with spaces: JSON escaping its quotes must not hide it from redaction. */
  quoted: 'export DB_PASSWORD="dollar test password"',
};

type CodexOutput =
  | {
      type: "message";
      id: string;
      role: "assistant";
      status: "completed";
      content: { type: "output_text"; text: string; annotations: never[] }[];
    }
  | { type: "function_call"; id: string; call_id: string; name: string; arguments: string };

function sse(item: CodexOutput) {
  const events = [
    { type: "response.created", response: { id: "resp_test", status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_test",
        status: "completed",
        output: [item],
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      },
    },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

const answer = (text: string) => () =>
  sse({
    type: "message",
    id: "msg_test",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  });

const callTool = (name: string, args: Record<string, string | number | boolean>) => () =>
  sse({
    type: "function_call",
    id: `fc_${crypto.randomUUID()}`,
    call_id: `call_${crypto.randomUUID()}`,
    name,
    arguments: JSON.stringify(args),
  });

function model(responses: Array<() => Response>) {
  mockFetch(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    const next = responses.shift();

    if (!next) throw new Error(`Unexpected model request ${url}`);

    return next();
  }, "");
}

const agent = () => env.AGENT.getByName("owner");

async function session() {
  const created = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });

  return (await created.json<{ id: string }>()).id;
}

async function conversationOf(id: string) {
  return runInDurableObject(
    agent(),
    async (_, state) => (await state.storage.get<ConversationId>(`session:${id}`))!,
  );
}

type Row = {
  entry_id: number;
  seq: number;
  conversation_id: number;
  role: string;
  kind: string;
  tool: string | null;
  text: string;
};

async function rows(conversationId?: ConversationId) {
  return runInDurableObject(agent(), (_, state) =>
    state.storage.sql
      .exec<Row>(
        `SELECT entry_id, seq, conversation_id, role, kind, tool, text FROM app_transcript_text
         ${conversationId === undefined ? "" : "WHERE conversation_id = ?"} ORDER BY entry_id, seq`,
        ...(conversationId === undefined ? [] : [conversationId]),
      )
      .toArray(),
  );
}

/** Send a prompt; resolves once the message is queued. */
async function send(id: string, content: string) {
  const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
  });

  expect(sent.status).toBe(202);

  return conversationOf(id);
}

/** Wait until a conversation's index has a row `found` accepts. */
async function indexed(conversationId: ConversationId, found: (row: Row) => boolean) {
  await expect
    .poll(async () => (await rows(conversationId)).some(found), { timeout: 10_000 })
    .toBe(true);
}

/** Send a prompt and wait until its turn has been indexed through its final answer. */
async function run(id: string, content: string, final: string) {
  const conversationId = await send(id, content);

  await indexed(conversationId, (row) => row.text === final);

  return conversationId;
}

/** Every term the FTS index holds, read through fts5vocab rather than the content table. */
async function vocabulary() {
  return runInDurableObject(agent(), (_, state) => {
    state.storage.sql.exec(
      `CREATE VIRTUAL TABLE IF NOT EXISTS test_transcript_vocab USING fts5vocab(app_transcript_fts, row)`,
    );

    return state.storage.sql
      .exec<{ term: string }>(`SELECT term FROM test_transcript_vocab`)
      .toArray()
      .map((row) => row.term);
  });
}

beforeEach(async () => {
  await resetStorage();
  await signIn();
  await runInDurableObject(agent(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
    await state.storage.put("credential:anthropic", { type: "api_key", key: storedSecret });
  });
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("indexes a turn's text, tool calls and tool results when it ends", async () => {
  model([
    callTool("schedule_prompt", { prompt: "Check the flamingo backfill", in_minutes: 60 }),
    callTool("dolly", { action: "usage" }),
    answer("The flamingo migration is done"),
  ]);

  const id = await session();

  const conversationId = await run(
    id,
    "Run the flamingo migration",
    "The flamingo migration is done",
  );

  const indexed = await rows(conversationId);

  expect(indexed).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ role: "user", kind: "text", text: "Run the flamingo migration" }),
      expect.objectContaining({
        role: "assistant",
        kind: "toolCall",
        tool: "schedule_prompt",
        text: 'schedule_prompt {"prompt":"Check the flamingo backfill","in_minutes":60}',
      }),
      expect.objectContaining({
        role: "toolResult",
        kind: "toolResult",
        tool: "schedule_prompt",
        text: expect.any(String),
      }),
      expect.objectContaining({ role: "assistant", kind: "text" }),
    ]),
  );

  // The dolly tool's calls and results (copies of other sessions) are left out.
  expect(indexed.some((row) => row.tool === "dolly")).toBe(false);

  // The FTS index finds it, ranked, with a snippet.
  const hits = await runInDurableObject(agent(), (_, state) =>
    state.storage.sql
      .exec<{ role: string; snippet: string }>(
        `SELECT t.role, snippet(app_transcript_fts, 0, '[', ']', '…', 8) AS snippet
         FROM app_transcript_fts JOIN app_transcript_text t ON t.id = app_transcript_fts.rowid
         WHERE app_transcript_fts MATCH 'flamingo' ORDER BY bm25(app_transcript_fts)`,
      )
      .toArray(),
  );

  expect(hits.map((hit) => hit.role).sort()).toEqual(["assistant", "assistant", "user"]);
  expect(hits[0]?.snippet).toContain("[flamingo]");

  // A second turn indexes only what is new: the watermark moved past the first.
  model([answer("Rolled the flamingo migration back")]);
  await run(id, "Roll it back", "Rolled the flamingo migration back");
  const again = await rows(conversationId);

  expect(new Set(again.map((row) => `${row.entry_id}:${row.seq}`)).size).toBe(again.length);
  expect(again.length).toBe(indexed.length + 2);
});

it("indexes compaction summaries and skips thinking", async () => {
  model([answer("Ready")]);
  const id = await session();
  const conversationId = await run(id, "Start", "Ready");

  await runInDurableObject(agent(), async (instance) => {
    const harness = instance["harness"];
    const now = Date.now();

    const thinking: AssistantMessage = {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "private pondering about pelicans" },
        { type: "text", text: "Visible answer about herons" },
      ],
      api: "openai-codex-responses",
      provider: "openai",
      model: "test",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: now,
    };

    const summary: EntryDraft = {
      kind: CompactionEntry.kind,
      model: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "The conversation history before this point was compacted into the following summary:\n\n<summary>\nWe renamed the osprey service\n</summary>",
            },
          ],
          timestamp: now,
        },
      ],
      data: { reason: "threshold" },
    };

    await harness.commit(async (tx) => {
      await tx.appendEntry(conversationId, { kind: "pi.assistant", model: [thinking] });
      await tx.appendEntry(conversationId, summary);
    }, BACKGROUND_CONTEXT);
    await instance["transcripts"].index(conversationId);
  });

  const indexed = await rows(conversationId);

  expect(indexed).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ role: "assistant", text: "Visible answer about herons" }),
      expect.objectContaining({
        role: "compaction",
        kind: "summary",
        text: "We renamed the osprey service",
      }),
    ]),
  );
  expect(JSON.stringify(indexed)).not.toContain("pelicans");
  expect(await vocabulary()).not.toContain("pelican");
});

it("never writes a known secret or a credential shape into the index", async () => {
  const prompt = [
    `Deploy with ${storedSecret} and ${access}`,
    `AWS ${leaks.aws}, GitHub ${leaks.github}, OpenAI ${leaks.openai}, JWT ${leaks.jwt}`,
    leaks.pem,
    `export ${leaks.assignment}`,
    leaks.quoted,
  ].join("\n");

  model([callTool("schedule_prompt", { prompt, in_minutes: 60 }), answer(`Echo: ${prompt}`)]);
  const id = await session();
  const conversationId = await send(id, prompt);

  // The final answer is redacted too, so wait for the row that starts with it.
  await indexed(conversationId, (row) => row.text.startsWith("Echo:"));

  // A tool result serialized as JSON, as shell's is, with a quoted credential in its output.
  await runInDurableObject(agent(), async (instance) => {
    const result: ToolResultMessage = {
      role: "toolResult",
      toolCallId: "call_shell",
      toolName: "shell",
      content: [
        {
          type: "text",
          text: JSON.stringify({
            exitCode: 0,
            stdout: `${leaks.quoted}\nAPI_TOKEN='zanzibar marmalade'\nEnvironment="DB_PASSWORD=opaque-unit-value"\n`,
          }),
        },
      ],
      isError: false,
      timestamp: Date.now(),
    };

    // A structured MCP result: an opaque token known only by its field name.
    const structured: ToolResultMessage = {
      ...result,
      toolCallId: "call_mcp",
      toolName: "mcp",
      content: [
        {
          type: "text",
          text: JSON.stringify({ access_token: "opaque-quokka-value", expires_in: 3600 }),
        },
      ],
    };

    await instance["harness"].commit(
      (tx) =>
        tx.appendEntry(conversationId, { kind: "pi.tool-result", model: [result, structured] }),
      BACKGROUND_CONTEXT,
    );
    await instance["transcripts"].index(conversationId);
  });
  await indexed(conversationId, (row) => row.tool === "mcp");

  const text = JSON.stringify(await rows());
  const terms = await vocabulary();

  const secrets = [
    storedSecret,
    access,
    leaks.aws,
    leaks.github,
    leaks.openai,
    leaks.jwt,
    "testpemblockbodyqq",
    "hunter2zebra",
    "dollar test password",
    "zanzibar marmalade",
    "opaque-unit-value",
    "opaque-quokka-value",
  ];

  expect(text).toContain("[redacted");

  for (const secret of secrets) {
    expect(text.toLowerCase()).not.toContain(secret.toLowerCase());
    expect(terms.some((term) => secret.toLowerCase().includes(term) && term.length > 12)).toBe(
      false,
    );
  }

  expect(terms).not.toContain("hunter2zebra");
  expect(terms).not.toContain("dollar");
  expect(terms).not.toContain("zanzibar");
  expect(terms).not.toContain("quokka");
  expect(terms).not.toContain(leaks.aws.toLowerCase());
});

it("backfills existing sessions in slices and resumes after an interruption", async () => {
  model([
    answer("First answer about walruses"),
    answer("Second answer about narwhals"),
    answer("Third answer about belugas"),
  ]);

  const first = await run(await session(), "Ask about walruses", "First answer about walruses");
  await run(await session(), "Ask about narwhals", "Second answer about narwhals");
  await run(await session(), "Ask about belugas", "Third answer about belugas");

  const before = await rows();

  // Forget the index, as if these sessions predated it.
  await runInDurableObject(agent(), async (_, state) => {
    state.storage.sql.exec(`DELETE FROM app_transcript_text`);
    state.storage.sql.exec(
      `INSERT INTO app_transcript_fts (app_transcript_fts) VALUES ('delete-all')`,
    );
    state.storage.sql.exec(`DELETE FROM app_transcript_watermark`);
    await state.storage.delete("migration:transcript-index");
  });

  // One small slice stops partway through the first session.
  const partial = await runInDurableObject(agent(), async (instance, state) => ({
    done: await instance["transcripts"].backfillSlice(1),
    cursor: await state.storage.get<number>("transcript-index:backfill-cursor"),
  }));

  expect(partial).toEqual({ done: false, cursor: first });
  expect((await rows()).every((row) => row.conversation_id === first)).toBe(true);
  expect((await rows()).length).toBeGreaterThan(0);
  expect((await rows()).length).toBeLessThan(before.length);

  // Evicted mid-backfill: the restarted object resumes it by itself and finishes it.
  await abortAllDurableObjects();
  await SELF.fetch("https://worker/api/sessions", { headers });

  await expect
    .poll(
      () =>
        runInDurableObject(agent(), (_, state) => state.storage.get("migration:transcript-index")),
      { timeout: 10_000 },
    )
    .toBe(true);

  // Exactly what turn-end indexing wrote, nothing twice, and the FTS index agrees.
  expect(await rows()).toEqual(before);
  await runInDurableObject(agent(), (_, state) => {
    state.storage.sql.exec(
      `INSERT INTO app_transcript_fts (app_transcript_fts) VALUES ('integrity-check')`,
    );
  });
  expect(await vocabulary()).toEqual(expect.arrayContaining(["walrus", "narwhal", "beluga"]));
});
