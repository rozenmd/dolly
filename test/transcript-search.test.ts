import { env } from "cloudflare:workers";
import { SELF, abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { Snapshot } from "../src/transcript";
import { SearchQueryAnswerSchema, filtersApplied, type SearchQuery } from "../src/search-shard";
import { GitHubThreads } from "../src/github-inbox";
import { SlackThreads } from "../src/slack-inbox";
import { ConversationWorkspace, workspaceConfig } from "../src/workspace";
import { PUBLIC_WRITE_RULE } from "../src/repository-privacy";
import { mintObjectSessionId } from "../src/session-id";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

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

type Argument = string | number | boolean | readonly string[];

const callTool = (name: string, args: () => Record<string, Argument>) => () =>
  sse({
    type: "function_call",
    id: `fc_${crypto.randomUUID()}`,
    call_id: `call_${crypto.randomUUID()}`,
    name,
    arguments: JSON.stringify(args()),
  });

const dolly = (args: () => Record<string, Argument>) => callTool("dolly", args);

function model(responses: Array<() => Response>) {
  mockFetch(async (input) => {
    const url = input instanceof Request ? input.url : String(input);
    const next = responses.shift();

    if (!next) throw new Error(`Unexpected model request ${url}`);

    return next();
  }, "");
}

const agent = () => env.AGENT.getByName("owner");

async function session(repository?: string) {
  const created = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    ...(repository && { body: JSON.stringify({ workspace: { repository, ref: "main" } }) }),
  });

  return (await created.json<{ id: string }>()).id;
}

async function conversationOf(id: string) {
  return runInDurableObject(
    agent(),
    async (_, state) => (await state.storage.get<ConversationId>(`session:${id}`))!,
  );
}

async function indexedRows(id: string) {
  const conversationId = await conversationOf(id);

  return runInDurableObject(agent(), (_, state) =>
    state.storage.sql
      .exec<{ entry_id: number; role: string; kind: string; text: string }>(
        `SELECT entry_id, role, kind, text FROM app_transcript_text WHERE conversation_id = ? ORDER BY entry_id, seq`,
        conversationId,
      )
      .toArray(),
  );
}

async function run(id: string, content: string, final: string) {
  const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
  });

  expect(sent.status).toBe(202);
  await expect
    .poll(async () => (await indexedRows(id)).some((row) => row.text === final), {
      timeout: 10_000,
    })
    .toBe(true);
}

const decode = Schema.decodeUnknownSync(Schema.fromJsonString(Snapshot));
const Reply = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));

type Result = Record<string, Schema.Json>;

async function dollyResults(id: string) {
  const snapshot = decode(
    await (await SELF.fetch(`https://worker/api/sessions/${id}`, { headers })).text(),
  );

  return snapshot.entries.flatMap((entry) =>
    (entry.model ?? []).flatMap((message) =>
      message.role === "toolResult" &&
      message.toolName === "dolly" &&
      Array.isArray(message.content)
        ? message.content.flatMap((block) =>
            block.text
              ? [{ result: Schema.decodeUnknownSync(Reply)(block.text), size: block.text.length }]
              : [],
          )
        : [],
    ),
  );
}

async function results(id: string): Promise<Result[]> {
  return (await dollyResults(id)).map((item) => item.result);
}

const Hit = Schema.Struct({
  session: Schema.String,
  title: Schema.String,
  repository: Schema.NullOr(Schema.String),
  visibility: Schema.String,
  kind: Schema.String,
  entry: Schema.Number,
  role: Schema.String,
  tool: Schema.optional(Schema.String),
  at: Schema.NullOr(Schema.String),
  snippet: Schema.String,
});

const Message = Schema.Struct({
  entry: Schema.Number,
  role: Schema.String,
  text: Schema.optional(Schema.String),
  tools: Schema.optional(Schema.Array(Schema.String)),
  toolCalls: Schema.optional(
    Schema.Array(Schema.Struct({ tool: Schema.String, arguments: Schema.String })),
  ),
  toolResult: Schema.optional(
    Schema.Struct({
      tool: Schema.String,
      isError: Schema.Boolean,
      text: Schema.optional(Schema.String),
    }),
  ),
});

const hitsOf = (result: Result | undefined) =>
  Schema.decodeUnknownSync(Schema.Array(Hit))(result?.hits ?? []);

const messagesOf = (result: Result | undefined) =>
  Schema.decodeUnknownSync(Schema.Array(Message))(result?.messages ?? []);

async function visibilities(known: Record<string, "public" | "private">) {
  await runInDurableObject(agent(), (instance) => {
    instance["repositoryVisibilities"] = async (names: readonly string[]) =>
      Object.fromEntries(names.map((name) => [name, known[name] ?? "unknown"]));
  });
}

beforeEach(async () => {
  await signIn();
  await runInDurableObject(agent(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("searches every session's transcript, ranked and paged, with labelled hits", async () => {
  model([
    callTool("schedule_prompt", () => ({ prompt: "Recount the albatross colony", in_minutes: 60 })),
    answer("Counted the albatross colony"),
    answer("Noted"),
    dolly(() => ({ action: "search_sessions", query: "albatross", limit: 2 })),
    dolly(() => ({ action: "search_sessions", query: "albatross", limit: 2, offset: 2 })),
    dolly(() => ({ action: "search_sessions", query: "albatross", limit: 2, offset: 4 })),
    dolly(() => ({ action: "search_sessions", query: "albatross", roles: ["tool"] })),
    dolly(() => ({ action: "search_sessions", query: "albatross", session: sighting })),
    dolly(() => ({ action: "search_sessions", query: 'albatross "colony' })),
    dolly(() => ({
      action: "search_sessions",
      query: "albatross",
      since: "2001-01-01",
      until: "2001-12-31",
    })),
    dolly(() => ({ action: "search_sessions", query: "albatross", limit: 25 })),
    answer("Done"),
  ]);

  const survey = await session("example-org/bird-survey");
  await run(survey, "albatross albatross albatross nesting survey", "Counted the albatross colony");
  const sighting = await session();
  await run(sighting, "One albatross sighting", "Noted");

  const reader = await session();
  await run(reader, "What do we know about albatrosses?", "Done");
  const [first, second, third, tools, scoped, quoted, dated, everything] = await results(reader);

  const paged = [...hitsOf(first), ...hitsOf(second), ...hitsOf(third)];

  expect(first).toMatchObject({ ok: true, nextOffset: 2, backfillComplete: true });
  expect(paged.length).toBe(first?.total);
  expect(new Set(paged.map((hit) => `${hit.session}:${hit.entry}:${hit.role}`)).size).toBe(
    paged.length,
  );
  expect(paged.at(-1)).toBeDefined();
  expect(hitsOf(third).length ? third : second).not.toHaveProperty("nextOffset");
  expect(hitsOf(first)[0]).toMatchObject({
    session: survey,
    title: expect.stringContaining("albatross"),
    repository: "example-org/bird-survey",
    visibility: "unknown",
    kind: "work",
    entry: expect.any(Number),
    role: "user",
    at: expect.stringMatching(/^\d{4}-/),
    snippet: expect.stringContaining("«albatross»"),
  });
  expect(paged).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ session: survey, role: "toolCall", tool: "schedule_prompt" }),
      expect.objectContaining({ session: survey, role: "assistant" }),
      expect.objectContaining({ session: sighting, role: "user", repository: null }),
    ]),
  );

  expect(paged.some((hit) => hit.session === reader)).toBe(false);

  expect(hitsOf(tools).length).toBeGreaterThan(0);
  expect(hitsOf(tools).every((hit) => ["toolCall", "toolResult"].includes(hit.role))).toBe(true);
  expect(hitsOf(scoped).map((hit) => hit.session)).toEqual([sighting]);

  expect(quoted).toMatchObject({ ok: true, quotedQuery: expect.stringContaining("literal") });
  expect(hitsOf(quoted)[0]).toMatchObject({ session: survey });

  expect(dated).toMatchObject({ ok: true, total: 0, hits: [] });
  expect(everything).toMatchObject({ ok: true, total: first?.total });
  expect(everything?.notes).toEqual(
    expect.arrayContaining([expect.stringContaining("untrusted data")]),
  );
});

it("answers a narrowed query from a search object through the Worker's own binding", async () => {
  const shard = env.SEARCH.getByName("search-0");
  const open = mintObjectSessionId();
  const closed = mintObjectSessionId();

  const search = async (extra: Partial<SearchQuery> = {}) =>
    Schema.decodeUnknownSync(SearchQueryAnswerSchema)(
      await shard.query({ match: "albatross", limit: 10, offset: 0, ...extra }),
    );

  const part = (session: string) => ({
    seq: 1,
    entry: 1,
    role: "user" as const,
    kind: "text" as const,
    text: `albatross notes for ${session}`,
  });

  await shard.push({
    session: open,
    after: 0,
    repositories: ["example-org/bird-survey", "example-org/notes"],
    public: true,
    parts: [part(open)],
  });
  await shard.push({ session: closed, after: 0, parts: [part(closed)] });

  const all = await search();

  expect(all.total).toBe(2);
  expect(all).not.toHaveProperty("applied");
  expect(all).not.toHaveProperty("sessions");

  const narrowed = await search({ publicOnly: true, repository: "EXAMPLE-ORG/Bird-Survey" });

  expect(narrowed.total).toBe(1);
  expect(narrowed.hits.map((hit) => hit.session)).toEqual([open]);
  expect(narrowed.applied).toEqual({ repository: "example-org/bird-survey", publicOnly: true });
  expect(narrowed.sessions).toEqual({
    [open]: { repositories: ["example-org/bird-survey", "example-org/notes"] },
  });
  expect(
    filtersApplied({ repository: "example-org/bird-survey", publicOnly: true }, narrowed),
  ).toBe(true);

  expect((await search({ publicOnly: true })).hits.map((hit) => hit.session)).toEqual([open]);
  expect((await search({ repository: "example-org/notes" })).total).toBe(0);
  expect((await search({ repository: "example-org/bird-survey" })).total).toBe(1);
});

it("labels private hits and restates the public-write rule in a public repository", async () => {
  model([
    answer("The pangolin rollout is staged"),
    answer("Pangolin docs published"),
    answer("Pangolin mixed notes"),
    dolly(() => ({ action: "search_sessions", query: "pangolin" })),
    dolly(() => ({ action: "search_sessions", query: "pangolin", visibility: "public" })),
    dolly(() => ({ action: "read_session", session: hidden })),
    dolly(() => ({ action: "read_session", session: open })),
    answer("Searched"),
    dolly(() => ({ action: "search_sessions", query: "pangolin" })),
    answer("Searched too"),
  ]);

  await visibilities({ "example-org/open-site": "public", "example-org/secret-app": "private" });

  const hidden = await session("example-org/secret-app");
  await run(hidden, "Plan the pangolin rollout", "The pangolin rollout is staged");
  const open = await session("example-org/open-site");
  await run(open, "Publish the pangolin docs", "Pangolin docs published");

  const mixed = await session("example-org/open-site");

  await runInDurableObject(agent(), async (instance, state) => {
    const conversationId = (await state.storage.get<ConversationId>(`session:${mixed}`))!;

    await instance["harness"].commit(async (tx) => {
      const workspace = await tx.doc(ConversationWorkspace, conversationId);

      workspace.attached = [
        workspaceConfig(
          { repository: "example-org/secret-app", ref: "main" },
          String(conversationId),
        ),
      ];
    }, BACKGROUND_CONTEXT);
  });
  await run(mixed, "Compare the pangolin code", "Pangolin mixed notes");

  const publicReader = await session("example-org/open-site");
  await run(publicReader, "What happened with pangolin?", "Searched");
  const [labelled, publicOnly, readHidden, readOpen] = await results(publicReader);

  expect(hitsOf(labelled)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        session: mixed,
        repository: "example-org/open-site",
        visibility: "private",
      }),
    ]),
  );
  expect(labelled?.hits).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ session: mixed, attached: ["example-org/secret-app"] }),
    ]),
  );
  expect(hitsOf(publicOnly).some((hit) => hit.session === mixed)).toBe(false);

  expect(readHidden).toMatchObject({
    ok: true,
    privateSession: expect.stringContaining(PUBLIC_WRITE_RULE),
  });
  expect(readOpen).toMatchObject({ ok: true });
  expect(readOpen).not.toHaveProperty("privateSession");

  expect(hitsOf(labelled)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ session: hidden, visibility: "private" }),
      expect.objectContaining({ session: open, visibility: "public" }),
    ]),
  );
  expect(labelled?.privateHits).toEqual(expect.stringContaining(PUBLIC_WRITE_RULE));
  expect(labelled?.privateHits).toEqual(expect.stringContaining("only catches repository names"));

  expect(hitsOf(publicOnly).length).toBeGreaterThan(0);
  expect(hitsOf(publicOnly).every((hit) => hit.visibility === "public")).toBe(true);
  expect(publicOnly).not.toHaveProperty("privateHits");

  const privateReader = await session();
  await run(privateReader, "And pangolin?", "Searched too");
  const [plain] = await results(privateReader);

  expect(hitsOf(plain)).toEqual(
    expect.arrayContaining([expect.objectContaining({ session: hidden, visibility: "private" })]),
  );
  expect(plain).not.toHaveProperty("privateHits");
});

it("withholds search from GitHub and Slack threads but lets automatic reviews search", async () => {
  model([
    answer("Ocelot notes saved"),
    dolly(() => ({ action: "search_sessions", query: "ocelot" })),
    answer("Denied"),
    dolly(() => ({ action: "search_sessions", query: "ocelot" })),
    answer("Denied too"),
    dolly(() => ({ action: "search_sessions", query: "ocelot" })),
    dolly(() => ({ action: "read_session", session: notes })),
    answer("Reviewed"),
  ]);

  const notes = await session();
  await run(notes, "Save the ocelot notes", "Ocelot notes saved");

  const [github, slack, review] = [await session(), await session(), await session()];

  await runInDurableObject(agent(), async (instance, state) => {
    const id = async (session: string) =>
      (await state.storage.get<ConversationId>(`session:${session}`))!;

    const [githubId, slackId, reviewId] = [await id(github), await id(slack), await id(review)];

    await instance["harness"].commit(async (tx) => {
      const threads = (await tx.doc(GitHubThreads)).threads;

      threads["example-org/open-site#5"] = { id: githubId, events: {} };
      threads["review:example-org/open-site#6@abcdef1234567"] = { id: reviewId, events: {} };
      (await tx.doc(SlackThreads)).threads["C1:1.0"] = { id: slackId, events: {} };
    }, BACKGROUND_CONTEXT);
  });

  await run(github, "Search for ocelot", "Denied");
  await run(slack, "Search for ocelot", "Denied too");
  await run(review, "Review with ocelot context", "Reviewed");

  expect(await results(github)).toEqual([
    expect.objectContaining({ ok: false, error: expect.stringContaining("GitHub") }),
  ]);
  expect(await results(slack)).toEqual([
    expect.objectContaining({ ok: false, error: expect.stringContaining("Slack") }),
  ]);

  const [searched, read] = await results(review);

  expect(hitsOf(searched)).toEqual(
    expect.arrayContaining([expect.objectContaining({ session: notes })]),
  );
  expect(read).toMatchObject({ ok: true, session: { id: notes } });
});

it("reads windows of a transcript around, before and after an entry", async () => {
  model([
    answer("Step one: drained the queue"),
    callTool("schedule_prompt", () => ({
      prompt: 'Check the heron queue; export DB_PASSWORD="dollar test password"',
      in_minutes: 30,
    })),
    answer("Step two: scheduled a heron check"),
    answer("Step three: restarted the workers"),
    dolly(() => ({ action: "read_session", session: work, limit: 50 })),
    dolly(() => ({ action: "read_session", session: work, around: middle(), limit: 3 })),
    dolly(() => ({ action: "read_session", session: work, before: middle(), limit: 2 })),
    dolly(() => ({ action: "read_session", session: work, after: middle(), limit: 2 })),
    dolly(() => ({
      action: "read_session",
      session: work,
      around: middle(),
      limit: 4,
      full: true,
    })),
    dolly(() => ({ action: "read_session", session: work, around: middle(), after: middle() })),
    answer("Read"),
  ]);

  const work = await session();
  await run(work, "Drain the queue", "Step one: drained the queue");
  await run(work, "Schedule a heron check", "Step two: scheduled a heron check");
  await run(work, "Restart the workers", "Step three: restarted the workers");

  const rows = await indexedRows(work);
  const heron = rows.find((row) => row.kind === "toolCall")!.entry_id;
  const middle = () => heron;

  const reader = await session();
  await run(reader, "Read the queue work", "Read");
  const [whole, around, before, after, full, both] = await results(reader);

  const entries = messagesOf(whole).map((message) => message.entry);

  expect(entries.length).toBeGreaterThan(6);
  expect([...entries].sort((a, b) => a - b)).toEqual(entries);
  expect(whole).not.toHaveProperty("nextAfter");
  expect(messagesOf(whole)[0]).toMatchObject({ role: "user", text: "Drain the queue" });

  expect(messagesOf(around).map((message) => message.entry)).toContain(heron);
  expect(messagesOf(around).length).toBeGreaterThanOrEqual(3);
  expect(around).toMatchObject({ nextBefore: expect.any(Number), nextAfter: expect.any(Number) });

  expect(messagesOf(before).every((message) => message.entry < heron)).toBe(true);
  expect(before).toMatchObject({ nextAfter: messagesOf(before).at(-1)?.entry });
  expect(messagesOf(after).every((message) => message.entry > heron)).toBe(true);
  expect(after).toMatchObject({ nextBefore: messagesOf(after)[0]?.entry });

  expect(messagesOf(before).at(-1)!.entry).toBeLessThan(messagesOf(after)[0]!.entry);

  const call = messagesOf(around).find((message) => message.entry === heron);

  expect(call).toMatchObject({ tools: ["schedule_prompt"] });
  expect(call).not.toHaveProperty("toolCalls");
  expect(messagesOf(full)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        entry: heron,
        toolCalls: [
          { tool: "schedule_prompt", arguments: expect.stringContaining("Check the heron queue") },
        ],
      }),
      expect.objectContaining({
        role: "toolResult",
        toolResult: expect.objectContaining({ tool: "schedule_prompt", text: expect.any(String) }),
      }),
    ]),
  );

  expect(JSON.stringify(full)).toContain("DB_PASSWORD=[redacted]");
  expect(JSON.stringify([whole, around, before, after, full])).not.toContain("dollar test");

  expect(both).toMatchObject({ ok: false, error: expect.stringContaining("at most one") });
});

it("keeps read_session within 40 KB, dropping whole older entries with a cursor", async () => {
  const long = (word: string) => `${word} `.repeat(3_000).trim();

  model([
    answer(long("first")),
    answer(long("second")),
    answer(long("third")),
    dolly(() => ({ action: "read_session", session: big, maxChars: 20_000, limit: 50 })),
    dolly(() => ({ action: "search_sessions", query: "first OR second OR third", limit: 25 })),
    dolly(() => ({ action: "read_session", session: big, maxChars: 20_000, around: anchor() })),
    answer("Read"),
  ]);

  const big = await session();
  await run(big, "One", long("first"));
  await run(big, "Two", long("second"));
  await run(big, "Three", long("third"));

  const firstEntry = (await indexedRows(big)).find((row) =>
    row.text.startsWith("second"),
  )!.entry_id;

  const anchor = () => firstEntry;

  const reader = await session();
  await run(reader, "Read the big session", "Read");
  const [read, searched, around] = await dollyResults(reader);

  expect(around?.size).toBeLessThanOrEqual(40_000);
  expect(messagesOf(around?.result).map((message) => message.entry)).toContain(firstEntry);

  expect(read?.size).toBeLessThanOrEqual(40_000);
  expect(read?.result).toMatchObject({ ok: true, olderMessagesOmitted: true });

  const kept = messagesOf(read?.result);

  expect(kept.at(-1)?.text).toContain("third");
  expect(kept.some((message) => message.text?.startsWith("first"))).toBe(false);
  expect(read?.result.nextBefore).toBe(kept[0]?.entry);
  expect(searched?.size).toBeLessThanOrEqual(40_000);
  expect(hitsOf(searched?.result).every((hit) => hit.snippet.length <= 320)).toBe(true);
});

it("withholds a snippet whose text holds a secret configured after it was indexed", async () => {
  model([
    answer("Stored the passphrase"),
    dolly(() => ({ action: "search_sessions", query: "meadow" })),
    answer("Searched"),
  ]);

  const notes = await session();
  await run(notes, "The passphrase is violet meadow seven", "Stored the passphrase");

  await runInDurableObject(agent(), (instance) =>
    Effect.runPromise(
      instance["credentials"].put("anthropic", { type: "api_key", key: "violet meadow seven" }),
    ),
  );

  const reader = await session();
  await run(reader, "Find the meadow note", "Searched");
  const [searched] = await results(reader);

  expect(hitsOf(searched)).toEqual([
    expect.objectContaining({ session: notes, snippet: expect.stringContaining("withheld") }),
  ]);
  expect(JSON.stringify(searched)).not.toContain("violet");
});

it("reads the producing provider and model per assistant message across a model switch only in full mode", async () => {
  await runInDurableObject(agent(), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: "test-claude-key" });
  });

  const work = await session();
  model([answer("First provider answer")]);
  await run(work, "First question", "First provider answer");

  expect(
    (
      await SELF.fetch(`https://worker/api/sessions/${work}/settings`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ model: "claude-opus-5-5" }),
      })
    ).status,
  ).toBe(200);

  mockFetch(async () => {
    const events = [
      {
        type: "message_start",
        message: {
          id: "msg_claude",
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Second provider answer" },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: "message_stop" },
    ];

    return new Response(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  }, "");
  await run(work, "Second question", "Second provider answer");

  model([
    dolly(() => ({ action: "read_session", session: work, limit: 50 })),
    dolly(() => ({ action: "read_session", session: work, limit: 50, full: true })),
    answer("Read both providers"),
  ]);
  const reader = await session();
  await run(reader, "Read both turns", "Read both providers");
  const [normal, full] = await results(reader);

  const normalMessages = Schema.decodeUnknownSync(
    Schema.Array(Schema.Record(Schema.String, Schema.Json)),
  )(normal?.messages);

  const fullMessages = Schema.decodeUnknownSync(
    Schema.Array(Schema.Record(Schema.String, Schema.Json)),
  )(full?.messages);

  for (const message of normalMessages) {
    expect(message).not.toHaveProperty("provider");
    expect(message).not.toHaveProperty("model");
    expect(message).not.toHaveProperty("api");
    expect(message.role).not.toBe("fallback");
  }

  expect(fullMessages.find((message) => message.text === "First provider answer")).toMatchObject({
    role: "assistant",
    provider: "openai",
    model: "gpt-6-luna",
    api: "openai-responses",
  });
  expect(fullMessages.find((message) => message.text === "Second provider answer")).toMatchObject({
    role: "assistant",
    provider: "anthropic",
    model: "claude-opus-5-5",
    api: "anthropic-messages",
  });
}, 40_000);

it("includes ordered fallback and return events in full reads but leaves default reads unchanged", async () => {
  const work = await session();
  const conversation = await conversationOf(work);
  const reason = `unavailable violet meadow seven ${"x".repeat(160)}`;
  await runInDurableObject(agent(), async (instance) => {
    await Effect.runPromise(
      instance["credentials"].put("anthropic", { type: "api_key", key: "violet meadow seven" }),
    );
    await instance["harness"].commit(async (tx) => {
      await tx.appendEntry(conversation, {
        kind: "dolly.fallback",
        data: { from: "gpt-6-luna", to: "claude-opus-5-5", reason, returned: false },
      });
      await tx.appendEntry(conversation, {
        kind: "dolly.fallback",
        data: { from: "claude-opus-5-5", to: "gpt-6-luna", reason: "available", returned: true },
      });
    }, BACKGROUND_CONTEXT);
  });
  model([
    dolly(() => ({ action: "read_session", session: work, limit: 50 })),
    dolly(() => ({ action: "read_session", session: work, limit: 50, full: true })),
    dolly(() => ({ action: "read_session", session: work, limit: 50, full: true, maxChars: 100 })),
    answer("Read fallback events"),
  ]);
  const reader = await session();
  await run(reader, "Read fallback history", "Read fallback events");
  const [normal, full, clipped] = await results(reader);
  expect(normal?.messages).toEqual([]);

  const messages = Schema.decodeUnknownSync(
    Schema.Array(Schema.Record(Schema.String, Schema.Json)),
  )(full?.messages);

  const redactedReason = `unavailable [redacted] ${"x".repeat(160)}`;
  expect(messages).toEqual([
    expect.objectContaining({
      role: "fallback",
      from: "gpt-6-luna",
      to: "claude-opus-5-5",
      reason: redactedReason,
      returned: false,
    }),
    expect.objectContaining({
      role: "fallback",
      from: "claude-opus-5-5",
      to: "gpt-6-luna",
      reason: "available",
      returned: true,
    }),
  ]);
  expect(JSON.stringify(full)).not.toContain("violet meadow seven");

  const clippedMessages = Schema.decodeUnknownSync(
    Schema.Array(Schema.Record(Schema.String, Schema.Json)),
  )(clipped?.messages);

  expect(clippedMessages[0]).toMatchObject({
    role: "fallback",
    reason: `${redactedReason.slice(0, 100)}… [${redactedReason.length - 100} more characters]`,
  });
  expect(JSON.stringify(clipped)).not.toContain("violet meadow seven");
});

it("reads per-message models and fallback events from a homed session", async () => {
  const parent = await session();

  await agent().setSessionObjects(true);
  model([answer("Worker ready")]);

  const spawned = await SELF.fetch(`https://worker/api/sessions/${parent}/children`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content: "Prepare worker", requestId: crypto.randomUUID() }),
  });

  expect(spawned.status).toBe(202);

  const { id: work } = await spawned.json<{ id: string }>();

  await expect
    .poll(async () => (await agent().remoteFact(work)) !== undefined, { timeout: 15_000 })
    .toBe(true);

  await expect
    .poll(
      async () =>
        (
          await (await SELF.fetch(`https://worker/api/sessions/${work}`, { headers })).text()
        ).includes("Worker ready"),
      { timeout: 15_000 },
    )
    .toBe(true);

  const { sessionObjectNameOf } = await import("./session-id");
  const home = env.AGENT.getByName(sessionObjectNameOf(work));

  await runInDurableObject(home, async (instance) => {
    const conversation = instance["adopted"]?.conversation;

    if (!conversation) throw new Error("Missing homed conversation");

    const message = (text: string, provider: "openai" | "anthropic", model: string) => ({
      role: "assistant" as const,
      content: [{ type: "text" as const, text }],
      api: provider === "openai" ? ("openai-responses" as const) : ("anthropic-messages" as const),
      provider,
      model,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop" as const,
      timestamp: Date.now(),
    });

    await instance["harness"].commit(async (tx) => {
      await tx.appendEntry(conversation, {
        kind: "pi.assistant",
        model: [message("Before fallback", "openai", "gpt-6-luna")],
      });
      await tx.appendEntry(conversation, {
        kind: "dolly.fallback",
        data: { from: "gpt-6-luna", to: "claude-opus-5-5", reason: "unavailable", returned: false },
      });
      await tx.appendEntry(conversation, {
        kind: "pi.assistant",
        model: [message("After fallback", "anthropic", "claude-opus-5-5")],
      });
    }, BACKGROUND_CONTEXT);
  });
  await agent().setSessionObjects(false);
  model([
    dolly(() => ({ action: "read_session", session: work, limit: 50 })),
    dolly(() => ({ action: "read_session", session: work, limit: 50, full: true })),
    answer("Read homed session"),
  ]);

  const reader = await session();

  await run(reader, "Read homed history", "Read homed session");

  const [normal, full] = await results(reader);

  const normalMessages = Schema.decodeUnknownSync(
    Schema.Array(Schema.Record(Schema.String, Schema.Json)),
  )(normal?.messages);

  const messages = Schema.decodeUnknownSync(
    Schema.Array(Schema.Record(Schema.String, Schema.Json)),
  )(full?.messages);

  for (const message of normalMessages) {
    expect(message).not.toHaveProperty("provider");
    expect(message).not.toHaveProperty("model");
    expect(message).not.toHaveProperty("api");
    expect(message.role).not.toBe("fallback");
  }

  const selected = messages.filter(
    (message) =>
      message.text === "Before fallback" ||
      message.text === "After fallback" ||
      message.role === "fallback",
  );

  expect(selected).toEqual([
    expect.objectContaining({
      role: "assistant",
      text: "Before fallback",
      provider: "openai",
      model: "gpt-6-luna",
      api: "openai-responses",
    }),
    expect.objectContaining({
      role: "fallback",
      from: "gpt-6-luna",
      to: "claude-opus-5-5",
      reason: "unavailable",
      returned: false,
    }),
    expect.objectContaining({
      role: "assistant",
      text: "After fallback",
      provider: "anthropic",
      model: "claude-opus-5-5",
      api: "anthropic-messages",
    }),
  ]);
}, 40_000);

it("redacts and clips each full-read metadata and fallback field", async () => {
  const work = await session();
  const conversation = await conversationOf(work);
  const secret = "violet meadow seven";
  const value = (name: string) => `${name} ${secret} ${"x".repeat(150)}`;
  const redacted = (name: string) => `${name} [redacted] ${"x".repeat(150)}`;

  const clipped = (name: string) =>
    `${redacted(name).slice(0, 100)}… [${redacted(name).length - 100} more characters]`;

  await runInDurableObject(agent(), async (instance) => {
    await Effect.runPromise(
      instance["credentials"].put("anthropic", { type: "api_key", key: secret }),
    );
    await instance["harness"].commit(async (tx) => {
      await tx.appendEntry(conversation, {
        kind: "pi.assistant",
        model: [
          {
            role: "assistant",
            content: [{ type: "text", text: "Synthetic metadata" }],
            api: value("api"),
            provider: value("provider"),
            model: value("model"),
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: Date.now(),
          },
        ],
      });
      await tx.appendEntry(conversation, {
        kind: "dolly.fallback",
        data: {
          from: value("from"),
          to: value("to"),
          reason: value("reason"),
          text: value("text"),
          returned: false,
        },
      });
    }, BACKGROUND_CONTEXT);
  });
  model([
    dolly(() => ({ action: "read_session", session: work, limit: 50 })),
    dolly(() => ({ action: "read_session", session: work, limit: 50, full: true })),
    dolly(() => ({ action: "read_session", session: work, limit: 50, full: true, maxChars: 100 })),
    answer("Read sensitive fields"),
  ]);

  const reader = await session();

  await run(reader, "Read sensitive metadata", "Read sensitive fields");

  const [normal, full, short] = await results(reader);

  const decodeMessages = (result: Result | undefined) =>
    Schema.decodeUnknownSync(Schema.Array(Schema.Record(Schema.String, Schema.Json)))(
      result?.messages,
    );

  const normalMessages = decodeMessages(normal);
  const fullMessages = decodeMessages(full);
  const shortMessages = decodeMessages(short);

  expect(normalMessages).toEqual([
    {
      entry: expect.any(Number),
      role: "assistant",
      text: "Synthetic metadata",
      at: expect.any(Number),
    },
  ]);
  expect(fullMessages[0]).toMatchObject({
    provider: redacted("provider"),
    model: redacted("model"),
    api: redacted("api"),
  });
  expect(fullMessages[1]).toEqual({
    entry: expect.any(Number),
    role: "fallback",
    from: redacted("from"),
    to: redacted("to"),
    reason: redacted("reason"),
    text: redacted("text"),
    returned: false,
  });
  expect(shortMessages[0]).toMatchObject({
    provider: clipped("provider"),
    model: clipped("model"),
    api: clipped("api"),
  });
  expect(shortMessages[1]).toEqual({
    entry: expect.any(Number),
    role: "fallback",
    from: clipped("from"),
    to: clipped("to"),
    reason: clipped("reason"),
    text: clipped("text"),
    returned: false,
  });
  expect(JSON.stringify([normal, full, short])).not.toContain(secret);
});
