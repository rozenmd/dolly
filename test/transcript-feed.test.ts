import { env } from "cloudflare:workers";
import {
  abortAllDurableObjects,
  reset,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import * as Schema from "effect/Schema";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { Agent } from "../src/agent";
import { TranscriptSearch } from "../src/transcript-search";
import {
  FEED_CURSOR_KEY,
  FEED_START,
  FEED_STUCK_KEY,
  feedBatch,
  feedSettled,
  type FeedCursor,
  type FeedRow,
  type FeedStuck,
} from "../src/transcript-feed";
import {
  MAX_SESSION_REPOSITORIES,
  SearchPushInput,
  SearchQueryAnswerSchema,
  SearchStatsAnswerSchema,
  type SearchPushAnswer,
  type SearchQuery,
} from "../src/search-shard";
import { remoteParentKey } from "../src/session-facts";
import { mintObjectSessionId } from "../src/session-id";
import { sessionObjectNameOf } from "./session-id";
import { mockFetch } from "./titles";

const SHARD = "search-feed-a";

const MODEL = "gpt-6-luna";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_feed",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_feed", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_feed",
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

const decodeStats = Schema.decodeUnknownSync(SearchStatsAnswerSchema);

const decodeQuery = Schema.decodeUnknownSync(SearchQueryAnswerSchema);

const owner = () => env.AGENT.getByName("owner");

const shard = () => env.SEARCH.getByName(SHARD);

const home = (name: string) => env.AGENT.getByName(name);

function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

async function stats() {
  return decodeStats(await shard().stats());
}

async function search(match: string, extra: Partial<SearchQuery> = {}) {
  return decodeQuery(await shard().query({ match, limit: 10, offset: 0, ...extra }));
}

function shardRows() {
  return runInDurableObject(shard(), (_, state) =>
    state.storage.sql
      .exec<{ session: string; seq: number; entry: number; role: string; text: string }>(
        `SELECT session, seq, entry, role, text FROM app_search_text ORDER BY session, seq`,
      )
      .toArray(),
  );
}

function localRows(name: string) {
  return runInDurableObject(
    env.AGENT.getByName(name),
    (_, state) =>
      state.storage.sql
        .exec<{ rows: number }>(`SELECT count(*) AS rows FROM app_transcript_text`)
        .toArray()[0]?.rows ?? 0,
  );
}

function appendRows(
  name: string,
  conversation: number,
  rows: readonly { entryId: number; text: string }[],
) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => {
    for (const row of rows)
      state.storage.sql.exec(
        `INSERT INTO app_transcript_text (entry_id, seq, conversation_id, role, kind, tool, at, text)
         VALUES (?, 1, ?, 'user', 'text', NULL, NULL, ?)`,
        row.entryId,
        conversation,
        row.text,
      );
  });
}

async function transcriptOf(stub: DurableObjectStub<Agent>, publicId: string) {
  return JSON.stringify(await stub.transcript(publicId));
}

function spawned() {
  const publicId = mintObjectSessionId();

  return {
    publicId,
    name: sessionObjectNameOf(publicId),
    stub: home(sessionObjectNameOf(publicId)),
  };
}

async function adopt(stub: DurableObjectStub<Agent>, publicId: string, searchShard?: string) {
  const parent = await owner().createSession({});

  if (!("id" in parent)) throw new Error("owner could not create a parent session");

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(remoteParentKey(publicId), parent.id),
  );

  const adopted = await stub.adopt({
    publicId,
    spawnKey: crypto.randomUUID(),
    model: MODEL,
    ...(searchShard !== undefined && { searchShard }),
  });

  if ("error" in adopted) throw new Error(`adopt refused: ${adopted.error}`);

  return adopted;
}

function watchRuntime() {
  return runInDurableObject(owner(), (_, state) => {
    // SAFETY: the runtime's storage and SQLite objects answer their methods from these prototypes,
    // and a spy has to sit in front of the method every instance calls to see the call at all.
    const storage = Object.getPrototypeOf(state.storage) as DurableObjectStorage;
    // SAFETY: as above, for the SQLite handle the object's statements run through.
    const sql = Object.getPrototypeOf(state.storage.sql) as SqlStorage;

    return {
      get: vi.spyOn(storage, "get"),
      put: vi.spyOn(storage, "put"),
      delete: vi.spyOn(storage, "delete"),
      list: vi.spyOn(storage, "list"),
      getAlarm: vi.spyOn(storage, "getAlarm"),
      setAlarm: vi.spyOn(storage, "setAlarm"),
      deleteAlarm: vi.spyOn(storage, "deleteAlarm"),
      transaction: vi.spyOn(storage, "transaction"),
      transactionSync: vi.spyOn(storage, "transactionSync"),
      exec: vi.spyOn(sql, "exec"),
      push: vi.spyOn(TranscriptSearch.prototype, "push"),
    };
  });
}

type Watched = Awaited<ReturnType<typeof watchRuntime>>;

function ioOf(watched: Watched) {
  return {
    keys: [watched.get, watched.put, watched.delete, watched.list].flatMap((spy) =>
      spy.mock.calls.map((args) => JSON.stringify(args[0])),
    ),
    statements: watched.exec.mock.calls.map((args) => String(args[0])),
    alarms:
      watched.getAlarm.mock.calls.length +
      watched.setAlarm.mock.calls.length +
      watched.deleteAlarm.mock.calls.length,
    transactions: watched.transaction.mock.calls.length + watched.transactionSync.mock.calls.length,
    pushes: watched.push.mock.calls.length,
  };
}

type Io = ReturnType<typeof ioOf>;

function between(before: Io, after: Io): Io {
  return {
    keys: after.keys.slice(before.keys.length),
    statements: after.statements.slice(before.statements.length),
    alarms: after.alarms - before.alarms,
    transactions: after.transactions - before.transactions,
    pushes: after.pushes - before.pushes,
  };
}

const FEED_STATEMENT = /FROM app_transcript_text\s+(WHERE|ORDER BY)/;

function expectNoFeedCall(delta: Io) {
  expect(delta.keys.filter((key) => key.includes("search-feed"))).toEqual([]);
  expect(delta.statements.filter((statement) => FEED_STATEMENT.test(statement))).toEqual([]);
  expect(delta.pushes).toBe(0);
}

function expectNothing(delta: Io) {
  expect(delta).toEqual({ keys: [], statements: [], alarms: 0, transactions: 0, pushes: 0 });
}

const refusalAt = (watermark: number): SearchPushAnswer & { error: string } => ({
  watermark,
  stored: 0,
  error: "a push must start at watermark + 1",
});

function breakFeedReads() {
  return runInDurableObject(owner(), (_, state) => {
    // SAFETY: the runtime answers `get` from this prototype, which is where a spy has to sit.
    const storage = Object.getPrototypeOf(state.storage) as DurableObjectStorage;
    const read = storage.get;

    // SAFETY: `read` is the runtime's own `get`, called below on the instance the caller used and
    // with the argument shape the caller gave it (a bound instance would cross Durable Objects).
    const forward = read as (
      key: string | readonly string[],
    ) => Promise<Map<string, string> | undefined>;

    // SAFETY: the implementation answers the same overloads the runtime's `get` does.
    return vi.spyOn(storage, "get").mockImplementation(function (
      this: DurableObjectStorage,
      key: string | readonly string[],
    ) {
      if (Array.isArray(key) && key.includes(FEED_CURSOR_KEY))
        return Promise.reject(new Error("storage unavailable"));

      return forward.call(this, key);
    } as typeof storage.get);
  });
}

const row = (index: number, text = `part ${index}`, fields: Partial<FeedRow> = {}): FeedRow => ({
  entryId: index,
  seq: 1,
  role: "user",
  kind: "text",
  text,
  ...fields,
});

beforeEach(async () => {
  await reset();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 30 * 86_400_000,
    }),
  );
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("builds one contiguous push of at most 64 parts and says when rows are left over", () => {
  const rows = Array.from({ length: 70 }, (_, index) => row(index + 1));
  const batch = feedBatch({ session: "k3n8m2v7q5x1q2w3", cursor: FEED_START, rows });

  expect(batch?.sent).toHaveLength(64);
  expect(batch?.push.after).toBe(0);
  expect(batch?.push.parts.map((part) => part.seq)).toEqual(
    Array.from({ length: 64 }, (_, index) => index + 1),
  );
                                                                                    
  expect(batch?.push.parts.map((part) => part.text)).toEqual(rows.slice(0, 64).map((r) => r.text));
  expect(batch?.more).toBe(true);
  expect(batch?.next).toEqual({ local: { entryId: 64, seq: 1 }, pushed: 64 });

  expect(Object.keys(batch!.push).sort()).toEqual(["after", "parts", "session"]);

  const cursor: FeedCursor = { local: { entryId: 9, seq: 1 }, pushed: 100 };
  const next = feedBatch({ session: "k3n8m2v7q5x1q2w3", cursor, rows: [row(10), row(11)] });

  expect(next?.push.after).toBe(100);
  expect(next?.push.parts.map((part) => part.seq)).toEqual([101, 102]);
  expect(next?.more).toBe(false);
  expect(next?.next).toEqual({ local: { entryId: 11, seq: 1 }, pushed: 102 });
});

it("stops a push at the code-unit budget, and always carries one maximum part", () => {
  const big = (units: number) => "x".repeat(units);
  const rows = [row(1, big(20_000)), row(2, big(20_000)), row(3, big(20_000)), row(4, big(20_000))];
  const batch = feedBatch({ session: "k3n8m2v7q5x1q2w3", cursor: FEED_START, rows });

  expect(batch?.sent).toHaveLength(3);
  expect(batch?.more).toBe(true);

  const maximum = feedBatch({
    session: "k3n8m2v7q5x1q2w3",
    cursor: FEED_START,
    rows: [row(1, big(32_011))],
  });

  expect(maximum?.push.parts[0]?.text).toHaveLength(32_011);

  const unnamed = feedBatch({
    session: "k3n8m2v7q5x1q2w3",
    cursor: FEED_START,
    rows: [row(1, '{"path":"src/agent.ts"}', { role: "assistant", kind: "toolCall", tool: "" })],
  });

  expect(unnamed?.push.parts[0]).toEqual({
    seq: 1,
    entry: 1,
    role: "assistant",
    kind: "toolCall",
    text: '{"path":"src/agent.ts"}',
  });
  expect(unnamed?.push.parts[0]).not.toHaveProperty("tool");
  expect(Schema.decodeUnknownSync(SearchPushInput)(unnamed?.push)).toMatchObject({
    parts: [{ seq: 1, text: '{"path":"src/agent.ts"}' }],
  });

  const single = feedBatch({
    session: "k3n8m2v7q5x1q2w3",
    cursor: FEED_START,
    rows: [row(1, big(70_000)), row(2, "next")],
  });

  expect(single?.sent).toHaveLength(1);
  expect(single?.more).toBe(true);
});

it("signs a push with the repositories and public flag the caller knows", () => {
  const session = "k3n8m2v7q5x1q2w3";

  const signed = feedBatch({
    session,
    cursor: FEED_START,
    rows: [row(1), row(2)],
    repositories: ["example-org/app", "example-org/notes"],
    public: true,
  });

  expect(signed?.push).toMatchObject({
    repository: "example-org/app",
    repositories: ["example-org/app", "example-org/notes"],
    public: true,
  });
  expect(signed?.push.parts).toHaveLength(2);
  expect(Schema.decodeUnknownSync(SearchPushInput)(signed?.push).repositories).toEqual([
    "example-org/app",
    "example-org/notes",
  ]);

  const messy = feedBatch({
    session,
    cursor: FEED_START,
    rows: [row(1)],
    repositories: [" example-org/app ", "EXAMPLE-ORG/App", "", "example-org/notes"],
    public: false,
  });

  expect(messy?.push.repositories).toEqual(["example-org/app", "example-org/notes"]);
  expect(messy?.push).toMatchObject({
    repository: "example-org/app",
    public: false,
  });

  const many = Array.from(
    { length: MAX_SESSION_REPOSITORIES + 5 },
    (_, index) => `example-org/repo-${index}`,
  );

  const cut = feedBatch({
    session,
    cursor: FEED_START,
    rows: [row(1)],
    repositories: many,
    public: true,
  });

  expect(cut?.push.repositories).toHaveLength(MAX_SESSION_REPOSITORIES);
  expect(cut?.push.public).toBe(false);

  const blank = feedBatch({
    session,
    cursor: FEED_START,
    rows: [row(1)],
    repositories: ["  "],
    public: true,
  });

  expect(blank?.push).not.toHaveProperty("repositories");
  expect(blank?.push).not.toHaveProperty("repository");
  expect(blank?.push.public).toBe(false);
});

it("pushes a caller's metadata to the shard, where the filters find the session", async () => {
  const session = "k3n8m2v7q5x1q2w3";

  const batch = feedBatch({
    session,
    cursor: FEED_START,
    rows: [row(1, "the heliotrope lantern")],
    repositories: ["example-org/app", "example-org/notes"],
    public: true,
  })!;

  expect(await shard().push(batch.push)).toMatchObject({ watermark: 1, stored: 1 });

  expect((await search("heliotrope", { repository: "EXAMPLE-ORG/App" })).total).toBe(1);
  expect((await search("heliotrope", { repository: "example-org/notes" })).total).toBe(0);

  const publicOnly = await search("heliotrope", { publicOnly: true });

  expect(publicOnly.total).toBe(1);
  expect(publicOnly.applied).toEqual({ publicOnly: true });
  expect(publicOnly.sessions).toEqual({
    [session]: { repositories: ["example-org/app", "example-org/notes"] },
  });
});

it("settles the cursor on the part the shard's watermark names, and never guesses past the push", () => {
  const cursor: FeedCursor = { local: { entryId: 9, seq: 1 }, pushed: 100 };

  const batch = feedBatch({
    session: "k3n8m2v7q5x1q2w3",
    cursor,
    rows: [row(10), row(11), row(12)],
  })!;

  expect(feedSettled(cursor, batch.sent, 102)).toEqual({
    local: { entryId: 11, seq: 1 },
    pushed: 102,
  });
                                                                            
  expect(feedSettled(cursor, batch.sent, 103)).toEqual({
    local: { entryId: 12, seq: 1 },
    pushed: 103,
  });
                                                                                            
  expect(feedSettled(cursor, batch.sent, 100)).toBe(cursor);
                                                                                                  
  expect(feedSettled(cursor, batch.sent, 104)).toBeUndefined();
});

it("pushes a turn's indexed parts to the shard, where a query and the counters find them", async () => {
  mockFetch(async () => answer("Noted, the lantern stays green"));

  const { publicId, name, stub } = spawned();
  await adopt(stub, publicId, SHARD);
  await stub.prompt(publicId, "Remember the heliotrope lantern", crypto.randomUUID());

  await expect.poll(() => localRows(name), { timeout: 20_000 }).toBe(2);
  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 20_000 }).toBe(2);

  expect((await search("heliotrope")).hits).toMatchObject([
    { session: publicId, role: "user", entry: expect.any(Number) },
  ]);
  expect((await search("lantern")).total).toBeGreaterThan(0);
  expect(await stats()).toMatchObject({ sessions: 1, rows: 2 });

  expect((await search("heliotrope", { publicOnly: true })).total).toBe(0);
  expect((await search("heliotrope", { repository: "example-org/app" })).total).toBe(0);

  expect(await stored<FeedCursor>(name, FEED_CURSOR_KEY)).toMatchObject({
    pushed: 2,
    local: { entryId: expect.any(Number), seq: 1 },
  });
  expect((await shardRows()).map((stored) => stored.seq)).toEqual([1, 2]);
}, 40_000);

it("pushes a row whose tool call has no name, instead of stranding the feed on it", async () => {
  const { publicId, name, stub } = spawned();
  const adopted = await adopt(stub, publicId, SHARD);

  await runInDurableObject(home(name), (_, state) => {
    state.storage.sql.exec(
      `INSERT INTO app_transcript_text (entry_id, seq, conversation_id, role, kind, tool, at, text)
       VALUES (1, 1, ?, 'assistant', 'toolCall', '', NULL, '{"path":"src/agent.ts"}')`,
      Number(adopted.conversationId),
    );
  });

  const pushes = vi.spyOn(TranscriptSearch.prototype, "push");

  await runInDurableObject(home(name), (agent) => agent["feedTranscript"]());

  expect(pushes).toHaveBeenCalledTimes(1);
  expect(pushes.mock.calls[0]![0].parts[0]).not.toHaveProperty("tool");
  expect(await shardRows()).toMatchObject([{ session: publicId, seq: 1, role: "assistant" }]);
  expect(await stored(name, FEED_CURSOR_KEY)).toMatchObject({ pushed: 1 });
  expect(await stored(name, FEED_STUCK_KEY)).toBeUndefined();
}, 60_000);

it("names the session by this object's own stored id, never by anything in the turn", async () => {
  mockFetch(async () => answer("Fine"));

  const { publicId, name, stub } = spawned();
  const adopted = await adopt(stub, publicId, SHARD);
  const recorded = await stored<{ publicId: string }>(name, "session-home:adopted");

  const pushes = vi.spyOn(TranscriptSearch.prototype, "push");

  await stub.prompt(publicId, "Anything at all", crypto.randomUUID());
  await expect.poll(() => pushes.mock.calls.length, { timeout: 20_000 }).toBeGreaterThan(0);

  expect(pushes.mock.calls[0]![0].session).toBe(recorded?.publicId);
  expect(pushes.mock.calls[0]![0].session).toBe(publicId);
  expect(adopted.publicId).toBe(publicId);
  expect((await shardRows()).every((stored) => stored.session === publicId)).toBe(true);
}, 40_000);

it("continues a long transcript over several pushes and the alarm", async () => {
  mockFetch(async () => answer("Started"));

  const { publicId, name, stub } = spawned();
  const adopted = await adopt(stub, publicId, SHARD);

  const many = Array.from({ length: 300 }, (_, index) => ({
    entryId: 1_000_000 + index,
    text: `line ${index} of a long transcript`,
  }));

  await appendRows(name, Number(adopted.conversationId), many);

  const pushes = vi.spyOn(TranscriptSearch.prototype, "push");

  await stub.prompt(publicId, "Start the long one", crypto.randomUUID());

  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 30_000 }).toBe(302);

  expect(pushes.mock.calls.map((call) => call[0].after)).toEqual([0, 64, 128, 192, 256]);

  const rows = await localRows(name);

  expect(rows).toBe(302);
  expect(await stored<FeedCursor>(name, FEED_CURSOR_KEY)).toMatchObject({ pushed: 302 });
  expect((await search("transcript")).total).toBe(300);
}, 60_000);

it("backs off from a rejected push, keeps the cursor, and retries it from the alarm", async () => {
  mockFetch(async () => answer("Recorded"));

  const { publicId, name, stub } = spawned();
  await adopt(stub, publicId, SHARD);

  const rejected = vi.spyOn(TranscriptSearch.prototype, "push").mockImplementation(async () => {
    throw new Error("push is not implemented by this object");
  });

  await stub.prompt(publicId, "The first message the shard never sees", crypto.randomUUID());

  await expect
    .poll(() => runInDurableObject(stub, (agent) => agent["feedFailures"]), { timeout: 20_000 })
    .toBe(1);

  expect(await stored(name, FEED_CURSOR_KEY)).toBeUndefined();
  expect(await transcriptOf(stub, publicId)).toContain("Recorded");

  const armed = await runInDurableObject(stub, (_, state) => state.storage.getAlarm());

  expect(armed).toBeGreaterThan(Date.now() + 3_000);
  expect(armed).toBeLessThan(Date.now() + 7_000);

  await runInDurableObject(stub, (agent) => {
    agent["feedRetryAt"] = Date.now() - 1;
  });
  await runDurableObjectAlarm(stub);
  await expect
    .poll(() => runInDurableObject(stub, (agent) => agent["feedFailures"]), { timeout: 20_000 })
    .toBeGreaterThanOrEqual(2);
  expect(
    (await runInDurableObject(stub, (agent) => agent["feedRetryAt"] ?? 0)) - Date.now(),
  ).toBeGreaterThan(8_000);

  rejected.mockRestore();
  await runInDurableObject(stub, (agent) => {
    agent["feedRetryAt"] = Date.now() - 1;
  });

  await runDurableObjectAlarm(stub);
  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 20_000 }).toBe(2);
  expect(await stored<FeedCursor>(name, FEED_CURSOR_KEY)).toMatchObject({ pushed: 2 });
}, 40_000);

it("resumes after a restart between the push and the cursor write, with no duplicate and no gap", async () => {
  mockFetch(async () => answer("Acknowledged"));

  const { publicId, name, stub } = spawned();
  await adopt(stub, publicId, SHARD);
  await stub.prompt(publicId, "The first heliotrope", crypto.randomUUID());

  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 20_000 }).toBe(2);
  expect(await localRows(name)).toBe(2);

  await runInDurableObject(home(name), (_, state) => state.storage.delete(FEED_CURSOR_KEY));
  await abortAllDurableObjects();

  mockFetch(async () => answer("Acknowledged again"));
  await home(name).prompt(publicId, "The second heliotrope", crypto.randomUUID());

  await expect.poll(() => localRows(name), { timeout: 20_000 }).toBe(4);
  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 20_000 }).toBe(4);

  expect(await stored<FeedCursor>(name, FEED_CURSOR_KEY)).toMatchObject({ pushed: 4 });
  expect((await search("heliotrope")).total).toBe(2);
  expect((await shardRows()).map((stored) => stored.seq)).toEqual([1, 2, 3, 4]);
}, 40_000);

it("recovers a backlog a stopped instance left, with no turn to trigger it", async () => {
  const { publicId, name, stub } = spawned();
  const adopted = await adopt(stub, publicId, SHARD);

  await appendRows(
    name,
    Number(adopted.conversationId),
    Array.from({ length: 300 }, (_, index) => ({
      entryId: 1000 + index,
      text: `line ${index} of a backlog nobody pushed`,
    })),
  );
  await abortAllDurableObjects();

  await runInDurableObject(home(name), (agent) => agent["feedFailures"]);
  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 30_000 }).toBe(300);

  expect(await stored<FeedCursor>(name, FEED_CURSOR_KEY)).toMatchObject({ pushed: 300 });
  expect((await search("backlog")).total).toBe(300);
}, 60_000);

it("waits out a failed push's back-off instead of pushing again on the next turn", async () => {
  mockFetch(async () => answer("Recorded"));

  const { publicId, name, stub } = spawned();
  await adopt(stub, publicId, SHARD);

  const rejected = vi.spyOn(TranscriptSearch.prototype, "push").mockImplementation(async () => {
    throw new Error("push is not implemented by this object");
  });

  await stub.prompt(publicId, "The first message", crypto.randomUUID());
  await expect
    .poll(() => runInDurableObject(stub, (agent) => agent["feedFailures"]), { timeout: 20_000 })
    .toBe(1);

  rejected.mockRestore();

  const pushes = vi.spyOn(TranscriptSearch.prototype, "push");

  await runInDurableObject(stub, (agent) => {
    agent["feedRetryAt"] = Date.now() + 60_000;
  });
  await stub.prompt(publicId, "The second message", crypto.randomUUID());
  await expect.poll(() => localRows(name), { timeout: 20_000 }).toBe(4);

  expect(pushes).not.toHaveBeenCalled();
  expect((await stats()).rows).toBe(0);

  await runInDurableObject(stub, (agent) => {
    agent["feedRetryAt"] = Date.now() - 1;
  });
  await runDurableObjectAlarm(stub);
  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 20_000 }).toBe(4);
  expect(await stored<FeedCursor>(name, FEED_CURSOR_KEY)).toMatchObject({ pushed: 4 });
}, 40_000);

it("refills a shard that forgot the session, from the next row it has to push", async () => {
  mockFetch(async () => answer("Remembered"));

  const { publicId, name, stub } = spawned();
  await adopt(stub, publicId, SHARD);
  await stub.prompt(publicId, "The first heliotrope note", crypto.randomUUID());
  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 20_000 }).toBe(2);

  expect(await shard().forget({ session: publicId })).toMatchObject({ removed: 2 });
  expect((await stats()).rows).toBe(0);

  await stub.prompt(publicId, "The second heliotrope note", crypto.randomUUID());

  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 30_000 }).toBe(4);
  expect(await stored<FeedCursor>(name, FEED_CURSOR_KEY)).toMatchObject({ pushed: 4 });
  expect((await shardRows()).map((row) => row.seq)).toEqual([1, 2, 3, 4]);
  expect((await search("heliotrope")).total).toBe(2);
}, 60_000);

it("converges when the cursor was lost and the shard is further ahead than one push", async () => {
  mockFetch(async () => answer("Filed"));

  const { publicId, name, stub } = spawned();
  const adopted = await adopt(stub, publicId, SHARD);

  await appendRows(
    name,
    Number(adopted.conversationId),
    Array.from({ length: 200 }, (_, index) => ({
      entryId: 1_000_000 + index,
      text: `backlog line ${index}`,
    })),
  );
  await stub.prompt(publicId, "Push the backlog", crypto.randomUUID());
  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 40_000 }).toBe(202);

  await runInDurableObject(home(name), (_, state) => state.storage.delete(FEED_CURSOR_KEY));
  await abortAllDurableObjects();

  await appendRows(name, Number(adopted.conversationId), [
    { entryId: 2_000_000, text: "one more line" },
  ]);
  await home(name).prompt(publicId, "And one more", crypto.randomUUID());

  await expect.poll(() => localRows(name), { timeout: 20_000 }).toBe(205);
  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 40_000 }).toBe(205);
  expect(await stored<FeedCursor>(name, FEED_CURSOR_KEY)).toMatchObject({ pushed: 205 });
}, 60_000);

it("rewinds to a refusal's watermark when it sits below the cursor, and refills from there", async () => {
  mockFetch(async () => answer("Recorded"));

  const { publicId, name, stub } = spawned();
  await adopt(stub, publicId, SHARD);
  await stub.prompt(publicId, "The first heliotrope line", crypto.randomUUID());
  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 20_000 }).toBe(2);

  const refused = vi.spyOn(TranscriptSearch.prototype, "push").mockResolvedValueOnce(refusalAt(1));

  await stub.prompt(publicId, "The second heliotrope line", crypto.randomUUID());

  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 30_000 }).toBe(4);
  expect(refused).toHaveBeenCalled();
  expect(await stored<FeedCursor>(name, FEED_CURSOR_KEY)).toMatchObject({ pushed: 4 });
  expect((await shardRows()).map((row) => row.seq)).toEqual([1, 2, 3, 4]);
  expect((await search("heliotrope")).total).toBe(2);
}, 60_000);

it("rewinds from the real guard's refusal of an out-of-order push and recovers", async () => {
  mockFetch(async () => answer("Recorded"));

  const { publicId, name, stub } = spawned();
  await adopt(stub, publicId, SHARD);
  await stub.prompt(publicId, "The first heliotrope line", crypto.randomUUID());
  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 20_000 }).toBe(2);

  const refused = await shard().push({
    session: publicId,
    after: 2,
    parts: [
      { seq: 4, entry: 1, role: "user", kind: "text", text: "out of order fourth" },
      { seq: 5, entry: 1, role: "user", kind: "text", text: "out of order fifth" },
    ],
  });

  expect(refused).toMatchObject({
    watermark: 2,
    stored: 0,
    error: expect.stringContaining("continue the stored watermark"),
  });
  expect((await stats()).rows).toBe(2);

  await runInDurableObject(home(name), (_, state) =>
    state.storage.put(FEED_CURSOR_KEY, { local: { entryId: 9, seq: 1 }, pushed: 4 }),
  );
  await abortAllDurableObjects();

  await home(name).prompt(publicId, "The second heliotrope line", crypto.randomUUID());

  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 30_000 }).toBe(4);
  expect(await stored<FeedCursor>(name, FEED_CURSOR_KEY)).toMatchObject({ pushed: 4 });
  expect((await shardRows()).map((row) => row.seq)).toEqual([1, 2, 3, 4]);
  expect((await search("heliotrope")).total).toBe(2);
}, 60_000);

it("does not move the cursor when a refusal names the position it already holds", async () => {
  mockFetch(async () => answer("Recorded"));

  const { publicId, name, stub } = spawned();
  await adopt(stub, publicId, SHARD);
  await stub.prompt(publicId, "The first heliotrope line", crypto.randomUUID());
  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 20_000 }).toBe(2);

  const refused = vi.spyOn(TranscriptSearch.prototype, "push").mockResolvedValueOnce(refusalAt(2));

  await stub.prompt(publicId, "The second heliotrope line", crypto.randomUUID());
  await expect
    .poll(() => runInDurableObject(stub, (agent) => agent["feedRefusals"]), { timeout: 20_000 })
    .toBe(1);

  expect(refused).toHaveBeenCalled();
  expect(await stored<FeedCursor>(name, FEED_CURSOR_KEY)).toMatchObject({ pushed: 2 });
  expect((await stats()).rows).toBe(2);

  refused.mockRestore();
  await runInDurableObject(stub, (agent) => {
    agent["feedRetryAt"] = Date.now() - 1;
  });
  await runDurableObjectAlarm(stub);
  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 20_000 }).toBe(4);
}, 60_000);

it("gives up on a body the shard always refuses, records why, and tries again after a restart", async () => {
  mockFetch(async () => answer("Recorded"));

  const { publicId, name, stub } = spawned();
  await adopt(stub, publicId, SHARD);

  const refused = vi.spyOn(TranscriptSearch.prototype, "push").mockImplementation(async () => {
    throw new Error("Invalid push (parts)");
  });

  await stub.prompt(publicId, "A message the shard refuses", crypto.randomUUID());
  await expect
    .poll(() => runInDurableObject(stub, (agent) => agent["feedRefusals"]), { timeout: 20_000 })
    .toBe(1);

  for (let attempt = 2; attempt <= 5; attempt += 1) {
    await runInDurableObject(stub, (agent) => {
      agent["feedRetryAt"] = Date.now() - 1;
    });
    await runDurableObjectAlarm(stub);
    await expect
      .poll(() => runInDurableObject(stub, (agent) => agent["feedRefusals"]), { timeout: 20_000 })
      .toBe(attempt);
  }

  const stuck = await stored<FeedStuck>(name, FEED_STUCK_KEY);

  expect(stuck).toMatchObject({ pushed: 0, reason: "invalid_push" });
  expect(JSON.stringify(stuck)).not.toContain("refuses");
  expect(await stored(name, FEED_CURSOR_KEY)).toBeUndefined();

  const attempts = refused.mock.calls.length;

  await stub.prompt(publicId, "A second message that changes nothing", crypto.randomUUID());
  await expect.poll(() => localRows(name), { timeout: 20_000 }).toBe(4);
  expect(refused.mock.calls.length).toBe(attempts);

  refused.mockRestore();
  await abortAllDurableObjects();
  await home(name).prompt(publicId, "After the restart", crypto.randomUUID());

  await expect.poll(() => localRows(name), { timeout: 20_000 }).toBe(6);
  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 20_000 }).toBe(6);
  expect(await stored(name, FEED_STUCK_KEY)).toBeUndefined();
}, 60_000);

it("starts normally when the feed's start-up read fails", async () => {
  mockFetch(async () => answer("Noted"));

  const { publicId, name, stub } = spawned();
  await adopt(stub, publicId, SHARD);

  const broken = await breakFeedReads();

  await abortAllDurableObjects();

  await home(name).prompt(publicId, "A turn that still works", crypto.randomUUID());
  await expect.poll(() => localRows(name), { timeout: 20_000 }).toBe(2);
  expect(await transcriptOf(home(name), publicId)).toContain("Noted");

  expect(await runInDurableObject(home(name), (agent) => agent["feedCursorLoaded"])).toBe(false);
  expect((await stats()).rows).toBe(0);

  broken.mockRestore();
  await runInDurableObject(home(name), (agent) => {
    agent["feedRetryAt"] = Date.now() - 1;
  });
  await runDurableObjectAlarm(home(name));
  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 20_000 }).toBe(2);
}, 60_000);

it("records a closed-set reason code, never a search object's own text", async () => {
  mockFetch(async () => answer("Recorded"));

  const { publicId, name, stub } = spawned();
  await adopt(stub, publicId, SHARD);

  const token = "arbitrary-refusal-text-1f4c";

  const refused = vi.spyOn(TranscriptSearch.prototype, "push").mockImplementation(async () => ({
    watermark: 0,
    stored: 0,
    error: `${token}: this shard will not take that body`,
  }));

  const logged = vi.spyOn(console, "warn");

  await stub.prompt(publicId, "A message the shard refuses with prose", crypto.randomUUID());
  await expect
    .poll(() => runInDurableObject(stub, (agent) => agent["feedRefusals"]), { timeout: 20_000 })
    .toBe(1);

  for (const attempt of [2, 3, 4, 5]) {
    await runInDurableObject(stub, (agent) => {
      agent["feedRetryAt"] = Date.now() - 1;
    });
    await runDurableObjectAlarm(stub);
    await expect
      .poll(() => runInDurableObject(stub, (agent) => agent["feedRefusals"]), { timeout: 20_000 })
      .toBe(attempt);
  }

  const stuck = await stored<FeedStuck>(name, FEED_STUCK_KEY);

  expect(refused).toHaveBeenCalled();
  expect(stuck).toMatchObject({ pushed: 0, reason: "refused" });
  expect(JSON.stringify(stuck)).not.toContain(token);
  expect(JSON.stringify(logged.mock.calls)).not.toContain(token);
}, 60_000);

it("gives up when the shard names a part this object's index has no row for", async () => {
  mockFetch(async () => answer("Recorded"));

  const { publicId, name, stub } = spawned();
  await adopt(stub, publicId, SHARD);

  await shard().push({
    session: publicId,
    after: 0,
    parts: Array.from({ length: 64 }, (_, index) => ({
      seq: index + 1,
      entry: 1,
      role: "user" as const,
      kind: "text" as const,
      text: `foreign line ${index}`,
    })),
  });

  await stub.prompt(publicId, "A message whose parts are behind the shard", crypto.randomUUID());
  await expect
    .poll(() => runInDurableObject(stub, (agent) => agent["feedRefusals"]), { timeout: 20_000 })
    .toBe(1);

  for (const attempt of [2, 3, 4, 5]) {
    await runInDurableObject(stub, (agent) => {
      agent["feedRetryAt"] = Date.now() - 1;
    });
    await runDurableObjectAlarm(stub);
    await expect
      .poll(() => runInDurableObject(stub, (agent) => agent["feedRefusals"]), { timeout: 20_000 })
      .toBe(attempt);
  }

  expect(await stored<FeedStuck>(name, FEED_STUCK_KEY)).toMatchObject({
    pushed: 0,
    reason: "position_missing",
  });
  expect(await runInDurableObject(stub, (agent) => agent["feedRetryAt"])).toBeUndefined();
  expect(await stored(name, FEED_CURSOR_KEY)).toBeUndefined();
}, 60_000);

it("treats a missing SEARCH binding as a failure to retry, not a crash", async () => {
  mockFetch(async () => answer("Recorded"));

  const { publicId, name, stub } = spawned();
  await adopt(stub, publicId, SHARD);

  await runInDurableObject(home(name), (agent) => {
    // SAFETY: `env` is the record of bindings the runtime handed this object; copying its own
    // properties and blanking one gives exactly the environment a build without SEARCH would have.
    const bindings = { ...(agent["env"] as object) };

    Object.defineProperty(agent, "env", {
      value: { ...bindings, SEARCH: undefined },
      configurable: true,
    });
  });

  await stub.prompt(publicId, "A message with no shard to push to", crypto.randomUUID());
  await expect
    .poll(() => runInDurableObject(stub, (agent) => agent["feedFailures"]), { timeout: 20_000 })
    .toBe(1);

  expect(await transcriptOf(stub, publicId)).toContain("Recorded");
  expect(await stored(name, FEED_CURSOR_KEY)).toBeUndefined();

  await abortAllDurableObjects();
  await runInDurableObject(home(name), (agent) => agent["feedFailures"]);
  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 20_000 }).toBe(2);
}, 60_000);

it("does no feed work at all in owner, from its start through a turn", async () => {
  mockFetch(async () => answer("Noted"));

  const watched = await watchRuntime();
  const start = ioOf(watched);

  await abortAllDurableObjects();

  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error("owner could not create a session");

  await owner().prompt(created.id, "Nothing to feed for this one", crypto.randomUUID());
  await expect
    .poll(async () => (await transcriptOf(owner(), created.id)).includes("Noted"), {
      timeout: 20_000,
    })
    .toBe(true);

  const life = between(start, ioOf(watched));

  expect(life.keys.length).toBeGreaterThan(10);
  expect(life.statements.length).toBeGreaterThan(10);

  expectNoFeedCall(life);

  expectNothing(
    await runInDurableObject(owner(), async (agent) => {
      const before = ioOf(watched);

      await agent["feedStart"]();
      await agent["feedTranscript"]();

      return between(before, ioOf(watched));
    }),
  );
  expect(await runInDurableObject(owner(), (agent) => agent["feedCursorLoaded"])).toBe(false);
}, 60_000);

it("does no feed work at all in a session object adopted without a shard, from its start", async () => {
  mockFetch(async () => answer("Noted"));

  const { publicId, name, stub } = spawned();
  await adopt(stub, publicId);

  expect(await stored(name, "session-home:adopted")).not.toHaveProperty("shard");

  const watched = await watchRuntime();
  const start = ioOf(watched);

  await abortAllDurableObjects();

  await home(name).prompt(publicId, "Nothing to feed for this one either", crypto.randomUUID());
  await expect.poll(() => localRows(name), { timeout: 20_000 }).toBe(2);

  const life = between(start, ioOf(watched));

  expect(life.keys.length).toBeGreaterThan(10);
  expect(life.statements.length).toBeGreaterThan(10);

  expectNoFeedCall(life);

  expectNothing(
    await runInDurableObject(home(name), async (agent) => {
      const before = ioOf(watched);

      await agent["feedStart"]();
      await agent["feedTranscript"]();

      return between(before, ioOf(watched));
    }),
  );
  expect(await runInDurableObject(home(name), (agent) => agent["feedCursorLoaded"])).toBe(false);
  expect(await stored(name, FEED_CURSOR_KEY)).toBeUndefined();
}, 60_000);

it("reads an adoption record without a shard as no feed, the shape every older object has", async () => {
  mockFetch(async () => answer("Noted"));

  const { publicId, name, stub } = spawned();
  await adopt(stub, publicId, SHARD);

  await runInDurableObject(home(name), async (_, state) => {
    const record = await state.storage.get<{ shard?: string }>("session-home:adopted");

    if (record === undefined) throw new Error("no adoption record");

    delete record.shard;

    await state.storage.put("session-home:adopted", record);
  });
  await abortAllDurableObjects();

  expect(await stored(name, "session-home:adopted")).not.toHaveProperty("shard");

  await home(name).prompt(publicId, "The older shape feeds nothing", crypto.randomUUID());
  await expect.poll(() => localRows(name), { timeout: 20_000 }).toBe(2);

  expect(await stored(name, FEED_CURSOR_KEY)).toBeUndefined();
  expect((await stats()).rows).toBe(0);
}, 40_000);

it("drops a searchShard that is not a search object name, and adopts anyway", async () => {
  const { publicId, name, stub } = spawned();
  const adopted = await adopt(stub, publicId, "not-a-search-name");

  expect(adopted.publicId).toBe(publicId);
  expect(await stored(name, "session-home:adopted")).not.toHaveProperty("shard");
});
