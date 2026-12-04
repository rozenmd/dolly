import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import * as Schema from "effect/Schema";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import type { SavedSession } from "../src/session-contracts";
import { Snapshot } from "../src/transcript";

// The needs-attention signal (attention.ts) through the real Worker, Agent Durable Object and Pi
// harness; only the model's HTTP responses are faked.

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

type CodexItem =
  | {
      type: "message";
      id: string;
      role: "assistant";
      status: "completed";
      content: { type: "output_text"; text: string; annotations: never[] }[];
    }
  | { type: "function_call"; id: string; call_id: string; name: string; arguments: string };

function sse(item: CodexItem) {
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

const answer = (text: string) =>
  sse({
    type: "message",
    id: "msg_test",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  });

const toolCall = (name: string, args: Record<string, string>, id = name) =>
  sse({
    type: "function_call",
    id: `fc_${id}`,
    call_id: `call_${id}`,
    name,
    arguments: JSON.stringify(args),
  });

const failure = () =>
  new Response(JSON.stringify({ error: { message: "Invalid request: bad tool" } }), {
    status: 400,
    headers: { "Content-Type": "application/json" },
  });

const ModelRequest = Schema.fromJsonString(
  Schema.Struct({
    input: Schema.Array(Schema.Unknown),
  }),
);

/** What a faked model request carries: the newest user message, its turn's tool outputs, tools. */
async function modelRequest(init: RequestInit | undefined) {
  const raw = new TextDecoder().decode(
    new Uint8Array(await new Response(init?.body).arrayBuffer()),
  );

  const request = Schema.decodeUnknownSync(ModelRequest)(raw);

  const at = request.input.findLastIndex((item) => JSON.stringify(item).includes('"role":"user"'));

  return {
    first: JSON.stringify(
      request.input.find((item) => JSON.stringify(item).includes('"role":"user"')) ?? "",
    ),
    last: JSON.stringify(request.input[at] ?? ""),
    // Tool outputs after the newest user message: this turn's.
    outputs: request.input.slice(at + 1).filter((item) => JSON.stringify(item).includes("output")),
    // The Codex request declares its tools inside the body, not as a top-level list.
    offersAskOwner: raw.includes('"ask_owner"'),
  };
}

let roots: string[] = [];

beforeEach(async () => {
  await reset();
  await signIn();
  roots = [];
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });
});

afterEach(async () => {
  for (const id of roots)
    await SELF.fetch(`https://worker/api/sessions/${id}/abort`, { method: "POST", headers });
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

async function root() {
  const response = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
  const { id } = await response.json<{ id: string }>();
  roots.push(id);

  return id;
}

async function listed(id: string) {
  const response = await SELF.fetch("https://worker/api/sessions", { headers });
  expect(response.status).toBe(200);

  return (await response.json<SavedSession[]>()).find((session) => session.id === id);
}

/** Send the owner's prompt; callers poll the listing for how its run ended. */
async function prompt(id: string, content: string) {
  const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
  });

  expect(sent.status).toBe(202);
}

const settled = (id: string, check: (session: SavedSession | undefined) => boolean) =>
  expect.poll(async () => check(await listed(id)), { timeout: 8000 }).toBe(true);

/** The owner opening a session that showed attention from `at`, as the web app reports it. */
function open(id: string, at: number) {
  return SELF.fetch(`https://worker/api/sessions/${id}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ seen: at }),
  });
}

it("lights a question only for the run that asked, until the owner opens or prompts the session", async () => {
  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.last.includes("Pick a database")) {
      if (!request.outputs.length)
        return toolCall("ask_owner", { question: "Postgres or SQLite for the cache?" });

      return answer("I need a decision: Postgres or SQLite for the cache?");
    }

    return answer("Done: the cache uses SQLite.");
  });

  const id = await root();
  await prompt(id, "Pick a database");
  await settled(id, (session) => session?.attention?.reason === "question");

  expect((await listed(id))?.attention).toMatchObject({
    reason: "question",
    detail: "Postgres or SQLite for the cache?",
  });
  // waitingOn alone stays the owner's, as before.
  expect((await listed(id))?.status?.waitingOn).toBe("owner");

  // Opening the session sees it, for every tab: the server keeps it seen after eviction.
  const first = (await listed(id))?.attention?.at ?? 0;
  const seen = await open(id, first);
  expect(seen.status).toBe(200);
  expect(await seen.json()).toEqual({ seen: first });
  expect((await listed(id))?.attention).toBeUndefined();
  await abortAllDurableObjects();
  expect((await listed(id))?.attention).toBeUndefined();

  // Asking again lights it again; the owner's next prompt (a run that doesn't ask) clears it.
  await prompt(id, "Pick a database");
  await settled(
    id,
    (session) => session?.attention?.reason === "question" && session.attention.at > first,
  );

  // A browser still showing the first question acknowledges only that one, not the newer one.
  await open(id, first);
  expect((await listed(id))?.attention?.reason).toBe("question");

  await prompt(id, "SQLite");
  await settled(
    id,
    (session) =>
      !session?.running &&
      session?.status?.text === "Done: the cache uses SQLite." &&
      session.attention === undefined,
  );
});

it("keeps a redacted ask_owner result valid JSON for the browser", async () => {
  // A masked token followed by an escaped newline is what a second, text-level redaction eats:
  // the result must survive both the assignment and the `Bearer` pattern intact.
  const question =
    'Should I set DB_PASSWORD="example value" and send Authorization: Bearer\tabc123\n?';

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.last.includes("Pick a database")) {
      if (!request.outputs.length) return toolCall("ask_owner", { question });

      return answer(`I need a decision: ${question}`);
    }

    return answer("Noted.");
  });

  const id = await root();
  await prompt(id, "Pick a database");
  await settled(id, (session) => !session?.running && session?.status?.text !== undefined);

  // The view the browser reads: its ask_owner result must still be JSON, with the question
  // redacted value by value rather than corrupted inside the encoded string.
  const response = await SELF.fetch(`https://worker/api/sessions/${id}`, { headers });
  expect(response.status).toBe(200);

  const snapshot = Schema.decodeUnknownSync(Snapshot)(await response.json());

  const results = snapshot.entries
    .flatMap((entry) => entry.model ?? [])
    .filter((message) => message.role === "toolResult" && message.toolName === "ask_owner");

  expect(results).toHaveLength(1);

  const content = results[0]!.content;

  const text = Schema.is(Schema.String)(content)
    ? content
    : content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");

  // The note after the question proves a second, text-level redaction did not eat the fields
  // after the masked token; a shell result would lose its `stderr` and `exitCode` the same way.
  const parsed = Schema.decodeUnknownSync(
    Schema.fromJsonString(
      Schema.Struct({ ok: Schema.Boolean, question: Schema.String, note: Schema.String }),
    ),
  )(text);

  expect(parsed.ok).toBe(true);
  expect(parsed.question).toContain("DB_PASSWORD=[redacted]");
  expect(parsed.question).toContain("Bearer [redacted]");
  expect(parsed.question).not.toContain("example value");
  expect(parsed.question).not.toContain("abc123");
  expect(parsed.note).toContain("End your turn now with the question in your reply");
});

it("keeps a pasted JSON log out of JSON redaction", async () => {
  // Parsing and re-encoding this would round `recordId`, and a `[redacted]` in it is just text.
  const log = '{"recordId":9223372036854775807,"customer":"[redacted]"}';

  mockFetch(async () => answer(log));

  const id = await root();
  await prompt(id, log);
  await settled(id, (session) => !session?.running && session?.status?.text !== undefined);

  const response = await SELF.fetch(`https://worker/api/sessions/${id}`, { headers });
  expect(response.status).toBe(200);

  const snapshot = Schema.decodeUnknownSync(Snapshot)(await response.json());

  const texts = snapshot.entries
    .flatMap((entry) => entry.model ?? [])
    .flatMap((message) =>
      Schema.is(Schema.String)(message.content)
        ? [message.content]
        : message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
    );

  // The owner's message and the reply, both kept exactly as text.
  expect(texts.filter((text) => text === log)).toHaveLength(2);
});

it("masks a credential used as a JSON key in another tool's result", async () => {
  const id = await root();

  // mcp-codemode returns the object itself: a credential inventory keyed by its access-key ID.
  await runInDurableObject(env.AGENT.getByName("owner"), async (instance, state) => {
    const conversation = (await state.storage.get<ConversationId>(`session:${id}`))!;

    const result: ToolResultMessage = {
      role: "toolResult",
      toolCallId: "call_mcp",
      toolName: "mcp",
      content: [{ type: "text", text: JSON.stringify({ AKIAIOSFODNN7EXAMPLE: { read: true } }) }],
      isError: false,
      timestamp: Date.now(),
    };

    await instance["harness"].commit(
      (tx) => tx.appendEntry(conversation, { kind: "pi.tool-result", model: [result] }),
      BACKGROUND_CONTEXT,
    );
  });

  const response = await SELF.fetch(`https://worker/api/sessions/${id}`, { headers });
  expect(response.status).toBe(200);

  const snapshot = Schema.decodeUnknownSync(Snapshot)(await response.json());

  const texts = snapshot.entries
    .flatMap((entry) => entry.model ?? [])
    .filter((message) => message.role === "toolResult")
    .flatMap((message) =>
      Schema.is(Schema.String)(message.content)
        ? [message.content]
        : message.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
    )
    .join("\n");

  // Redacted as text, as on main: a JSON key can carry the credential.
  expect(texts).not.toContain("AKIAIOSFODNN7EXAMPLE");
  expect(texts).toContain("[redacted AWS key]");
});

it("lights a failed run, not a stopped one, and clears it when the owner prompts", async () => {
  let fail = true;

  mockFetch(async () => (fail ? failure() : answer("Recovered.")));

  const id = await root();
  await prompt(id, "Upgrade the runner");
  await settled(id, (session) => session?.attention?.reason === "failed");
  expect((await listed(id))?.attention?.detail).toContain("model_error");

  // It keeps the time it was first seen, so opening it stays seen across listings.
  const at = (await listed(id))?.attention?.at;
  expect((await listed(id))?.attention?.at).toBe(at);

  fail = false;
  await prompt(id, "Try again");
  await settled(id, (session) => !session?.running && session?.attention === undefined);
  expect((await listed(id))?.status?.text).toBe("Recovered.");

  // A run the owner stops is not a failure to flag.
  let release: (() => void) | undefined;

  mockFetch(
    (_, init) =>
      new Promise<Response>((_, reject) => {
        release = () => reject(new DOMException("Aborted", "AbortError"));
        init?.signal?.addEventListener("abort", () => release?.(), { once: true });
      }),
  );

  await prompt(id, "Long job");
  await settled(id, (session) => session?.running === true);
  await SELF.fetch(`https://worker/api/sessions/${id}/abort`, { method: "POST", headers });
  await settled(id, (session) => session?.running === false);
  expect((await listed(id))?.attention).toBeUndefined();
});

it("offers ask_owner to top-level sessions only, and lights a worker's failure", async () => {
  const offered = new Map<string, boolean>();

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.first.includes("Worker job")) {
      offered.set("worker", request.offersAskOwner);

      return failure();
    }

    offered.set("root", request.offersAskOwner);

    return answer("Noted.");
  });

  const parent = await root();
  await prompt(parent, "Plan the work");
  await settled(parent, (session) => session?.status !== undefined);

  const spawned = await SELF.fetch(`https://worker/api/sessions/${parent}/children`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content: "Worker job", requestId: crypto.randomUUID() }),
  });

  expect(spawned.status).toBe(202);
  const { id: child } = await spawned.json<{ id: string }>();

  await settled(child, (session) => session?.attention?.reason === "failed");
  expect(offered.get("root")).toBe(true);
  expect(offered.get("worker")).toBe(false);
  // The worker's dot is its own: the parent shows none.
  expect((await listed(parent))?.attention).toBeUndefined();

  // The owner's message to the worker sees it.
  const sent = await SELF.fetch(
    `https://worker/api/sessions/${parent}/children/${child}/messages`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({ content: "Retry", requestId: crypto.randomUUID() }),
    },
  );

  expect(sent.status).toBe(202);
  await settled(child, (session) => !session?.running);
  // It failed again, but after the owner's message only a newer failure would show; this one is
  // newer, so it lights again: the owner sees the retry failed too.
  await settled(child, (session) => session?.attention?.reason === "failed");
});

it("refuses ask_owner in a spawned session even when called", async () => {
  const outputs: string[] = [];

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.first.includes("Worker job")) {
      if (!request.outputs.length) return toolCall("ask_owner", { question: "Which one?" });
      outputs.push(JSON.stringify(request.outputs));

      return answer("Asked my parent instead.");
    }

    return answer("Noted.");
  });

  const parent = await root();

  const spawned = await SELF.fetch(`https://worker/api/sessions/${parent}/children`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content: "Worker job", requestId: crypto.randomUUID() }),
  });

  const { id: child } = await spawned.json<{ id: string }>();

  await settled(child, (session) => session?.status?.text === "Asked my parent instead.");
  expect((await listed(child))?.attention).toBeUndefined();
});
