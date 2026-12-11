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

/**
 * The feed from a session object's own transcript index into its search object
 * (src/transcript-feed.ts, `Agent.feedTranscript`), against real Durable Objects and real storage:
 * `session-<public id>` adopts with a shard, a turn writes the local index, and the shard stores what
 * the object pushed.
 *
 * Nothing passes a shard in production yet, so these tests are the feed's first caller. The pure
 * module's contract (contiguous parts, the push limits, how an answer settles the cursor) is checked
 * on its own; everything else runs with objects: a turn's text arriving and being found, a long
 * transcript continuing over several pushes and the alarm, a rejected push backing off and then
 * landing, a restart between the push and the cursor write, the work an object with no shard does
 * (none), and each version-skew shape. Only the model provider's responses are faked.
 */

/** The shard these tests feed. Any `search-<name>` is a shard; nothing chooses one in production. */
const SHARD = "search-feed-a";

/** An OpenAI catalogue model, so the fake provider answers the Responses API. */
const MODEL = "gpt-6-luna";

/** A Sign in with ChatGPT access token the Codex provider accepts. */
const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** A Codex Responses SSE stream answering `text`, as the fake provider answers. */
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

/** The search object the feed pushes to. */
const shard = () => env.SEARCH.getByName(SHARD);

/** The object that hosts a session: its home, named by the public id `owner` mints. */
const home = (name: string) => env.AGENT.getByName(name);

/** One key of an object's own storage, as it is stored. */
function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

/** The shard's counters: the sessions, rows and bytes it says it holds. */
async function stats() {
  return decodeStats(await shard().stats());
}

/** One page of the shard's own search, decoded with the wire contract. */
async function search(match: string, extra: Partial<SearchQuery> = {}) {
  return decodeQuery(await shard().query({ match, limit: 10, offset: 0, ...extra }));
}

/** The shard's stored text rows, read from its own SQLite. */
function shardRows() {
  return runInDurableObject(shard(), (_, state) =>
    state.storage.sql
      .exec<{ session: string; seq: number; entry: number; role: string; text: string }>(
        `SELECT session, seq, entry, role, text FROM app_search_text ORDER BY session, seq`,
      )
      .toArray(),
  );
}

/** How many rows a session object's own index holds: the feed's input, read from its SQLite. */
function localRows(name: string) {
  return runInDurableObject(
    env.AGENT.getByName(name),
    (_, state) =>
      state.storage.sql
        .exec<{ rows: number }>(`SELECT count(*) AS rows FROM app_transcript_text`)
        .toArray()[0]?.rows ?? 0,
  );
}

/**
 * Append rows to a session object's own index, the way its index pass writes them.
 *
 * The feed's input is that table, so this is how a transcript longer than one pass pushes is set up
 * without running a turn per part. Only the text table is written: the feed reads it and never the
 * local FTS index beside it.
 */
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

/** A transcript view of one session, as text: the turn's own record. */
async function transcriptOf(stub: DurableObjectStub<Agent>, publicId: string) {
  return JSON.stringify(await stub.transcript(publicId));
}

/** A session object with an id minted for one, as `owner` mints it before the object exists. */
function spawned() {
  const publicId = mintObjectSessionId();

  return {
    publicId,
    name: sessionObjectNameOf(publicId),
    stub: home(sessionObjectNameOf(publicId)),
  };
}

/**
 * Adopt the session in its object the way `owner` does: the shard the feed pushes to, or none —
 * which is what every object adopted today gets. A parent is recorded first, so the object's own
 * facts push has the shape a spawn gives it.
 */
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

/**
 * Everything a feed could do to a Durable Object, counted on the shared prototypes of the runtime's
 * storage and SQLite and on the shard's own class — installed from *before* the object under test
 * starts, so its start-up gate is watched too: every key-value call (whatever the key), every
 * statement (whatever its shape), every alarm call, every transaction and every push.
 */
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

/** Everything a watched runtime has done so far: keys, statements, alarms, transactions, pushes. */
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

/** What a watched runtime did between two readings of it. */
function between(before: Io, after: Io): Io {
  return {
    keys: after.keys.slice(before.keys.length),
    statements: after.statements.slice(before.statements.length),
    alarms: after.alarms - before.alarms,
    transactions: after.transactions - before.transactions,
    pushes: after.pushes - before.pushes,
  };
}

/**
 * The statements the feed reads the index with, whatever cursor or offset it starts from. The
 * object's own index pass only ever inserts into that table and reads its meta and watermark, so
 * any statement shaped like a read of the text table is the feed's.
 */
const FEED_STATEMENT = /FROM app_transcript_text\s+(WHERE|ORDER BY)/;

/** No key of the feed's own, no read of the index and no push: nothing the feed could have done. */
function expectNoFeedCall(delta: Io) {
  expect(delta.keys.filter((key) => key.includes("search-feed"))).toEqual([]);
  expect(delta.statements.filter((statement) => FEED_STATEMENT.test(statement))).toEqual([]);
  expect(delta.pushes).toBe(0);
}

/** Nothing at all: no key-value call, no statement, no alarm call, no transaction, no push. */
function expectNothing(delta: Io) {
  expect(delta).toEqual({ keys: [], statements: [], alarms: 0, transactions: 0, pushes: 0 });
}

/**
 * The refusal shape the guard change answers with instead of throwing: the shard's watermark, no
 * stored part, and a reason. It is an ANSWER, so its watermark is the only position the feed takes
 * from it; a thrown push carries none.
 */
const refusalAt = (watermark: number): SearchPushAnswer & { error: string } => ({
  watermark,
  stored: 0,
  error: "a push must start at watermark + 1",
});

/** A storage whose batched read of the feed's own keys fails, and whose other reads are real. */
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

/** One local index row, as the feed reads it. */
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

  // `owner` is the only object that stores a credential: the turn's model request borrows it.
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
  // The rows are the parts: the same entry, role, kind and text, in the same order.
  expect(batch?.push.parts.map((part) => part.text)).toEqual(rows.slice(0, 64).map((r) => r.text));
  expect(batch?.more).toBe(true);
  expect(batch?.next).toEqual({ local: { entryId: 64, seq: 1 }, pushed: 64 });
  // No metadata is sent when the caller knows none: the shape an older caller sends, which a shard
  // stores as no metadata at all.
  expect(Object.keys(batch!.push).sort()).toEqual(["after", "parts", "session"]);

  // A cursor mid-stream: the parts continue from it, and nothing is left over.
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

  // 3 × 20,000 = 60,000 code units: a fourth part would pass the 65,536 a push may carry.
  expect(batch?.sent).toHaveLength(3);
  expect(batch?.more).toBe(true);

  // One maximum part is 32,000 code units of text plus the 11-code-unit clip marker `entryParts`
  // appends (tool text is 8,000 + 11), well inside the budget, so it is carried whole.
  const maximum = feedBatch({
    session: "k3n8m2v7q5x1q2w3",
    cursor: FEED_START,
    rows: [row(1, big(32_011))],
  });

  expect(maximum?.push.parts[0]?.text).toHaveLength(32_011);

  // A tool name only when the index has one: the OpenAI Completions adapter can persist a streamed
  // call with an empty name, and the shard's schema refuses a part whose `tool` is `""` — the whole
  // push, on every retry and after every restart. So the part keeps its text and its sequence and
  // drops the empty name, and the body the shard is asked to accept still decodes.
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

  // And the first row of a push is taken whatever its size: a push that could carry nothing would
  // be refused for ever, so nothing the index could hold is ever stuck behind the budget.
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

  // The whole list, and the primary in the older singular field so a shard built before the list
  // still filters by it; the parts themselves are untouched.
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

  // Names are trimmed, a repeat goes, and `false` is sent — it is the value that corrects a stale
  // `true`, so it must not be dropped for looking like "nothing to say".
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

  // More names than a push may carry are cut at the shard's bound, and the flag is forced false:
  // it was computed over names the shard will not hold, and a name it cannot see is never public.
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

  // A list that says nothing at all (only blank names) is sent as no list, and its flag is false.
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

  // The primary repository matches, case-insensitively; the one it attached does not.
  expect((await search("heliotrope", { repository: "EXAMPLE-ORG/App" })).total).toBe(1);
  expect((await search("heliotrope", { repository: "example-org/notes" })).total).toBe(0);

  // A public-only page is narrowed and echoes the names the caller has to re-check.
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

  // A replay after a lost cursor write: the shard already held the first two, so its watermark
  // names the second row, and the next push starts at the third.
  expect(feedSettled(cursor, batch.sent, 102)).toEqual({
    local: { entryId: 11, seq: 1 },
    pushed: 102,
  });
  // Everything stored: the shard's watermark is the last part of this push.
  expect(feedSettled(cursor, batch.sent, 103)).toEqual({
    local: { entryId: 12, seq: 1 },
    pushed: 103,
  });
  // Nothing new: the position does not move, and the caller must not read anything into it.
  expect(feedSettled(cursor, batch.sent, 100)).toBe(cursor);
  // Past every part this push carried: no local row can be named, so the caller must not advance.
  expect(feedSettled(cursor, batch.sent, 104)).toBeUndefined();
});

it("pushes a turn's indexed parts to the shard, where a query and the counters find them", async () => {
  mockFetch(async () => answer("Noted, the lantern stays green"));

  const { publicId, name, stub } = spawned();
  await adopt(stub, publicId, SHARD);
  await stub.prompt(publicId, "Remember the heliotrope lantern", crypto.randomUUID());

  await expect.poll(() => localRows(name), { timeout: 20_000 }).toBe(2);
  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 20_000 }).toBe(2);

  // The text is searchable in the shard, under this session's id, with the role the index gave it.
  expect((await search("heliotrope")).hits).toMatchObject([
    { session: publicId, role: "user", entry: expect.any(Number) },
  ]);
  expect((await search("lantern")).total).toBeGreaterThan(0);
  expect(await stats()).toMatchObject({ sessions: 1, rows: 2 });

  // The feed as wired today passes no metadata (agent.ts has to read the workspace and the
  // visibility for that), so the shard was told nothing about this session: the filters never
  // claim it is public or in a repository, whatever its row happens to say.
  expect((await search("heliotrope", { publicOnly: true })).total).toBe(0);
  expect((await search("heliotrope", { repository: "example-org/app" })).total).toBe(0);

  // Every local row was pushed, the cursor is where the shard says, and nothing was sent twice.
  expect(await stored<FeedCursor>(name, FEED_CURSOR_KEY)).toMatchObject({
    pushed: 2,
    local: { entryId: expect.any(Number), seq: 1 },
  });
  expect((await shardRows()).map((stored) => stored.seq)).toEqual([1, 2]);
}, 40_000);

it("pushes a row whose tool call has no name, instead of stranding the feed on it", async () => {
  const { publicId, name, stub } = spawned();
  const adopted = await adopt(stub, publicId, SHARD);

  // The shape the Completions adapter can persist: a tool call whose streamed deltas carried no name,
  // so the index holds the empty string and the arguments as the part's text.
  await runInDurableObject(home(name), (_, state) => {
    state.storage.sql.exec(
      `INSERT INTO app_transcript_text (entry_id, seq, conversation_id, role, kind, tool, at, text)
       VALUES (1, 1, ?, 'assistant', 'toolCall', '', NULL, '{"path":"src/agent.ts"}')`,
      Number(adopted.conversationId),
    );
  });

  const pushes = vi.spyOn(TranscriptSearch.prototype, "push");

  await runInDurableObject(home(name), (agent) => agent["feedTranscript"]());

  // The shard took it: the part is stored, no refusal, no give-up marker, and the feed's cursor moved
  // past the row — so every part after it is reachable too.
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

  // The one new call between objects, counted on the class the RPC dispatches to.
  const pushes = vi.spyOn(TranscriptSearch.prototype, "push");

  await stub.prompt(publicId, "Anything at all", crypto.randomUUID());
  await expect.poll(() => pushes.mock.calls.length, { timeout: 20_000 }).toBeGreaterThan(0);

  // The `session` a push carries is the object's own adoption record: no tool input, no
  // model-chosen value and no other object's id can reach it, and the shard stores what it is told.
  expect(pushes.mock.calls[0]![0].session).toBe(recorded?.publicId);
  expect(pushes.mock.calls[0]![0].session).toBe(publicId);
  expect(adopted.publicId).toBe(publicId);
  expect((await shardRows()).every((stored) => stored.session === publicId)).toBe(true);
}, 40_000);

it("continues a long transcript over several pushes and the alarm", async () => {
  mockFetch(async () => answer("Started"));

  const { publicId, name, stub } = spawned();
  const adopted = await adopt(stub, publicId, SHARD);

  // More rows than one pass pushes (4 × 64), so the rest has to come from the object's alarm.
  const many = Array.from({ length: 300 }, (_, index) => ({
    entryId: 1_000_000 + index,
    text: `line ${index} of a long transcript`,
  }));

  await appendRows(name, Number(adopted.conversationId), many);

  // Each push's `after` says where it started, so the sequence shows a pass of four batches and
  // then the alarm carrying on from 256 rather than a single unbounded pass.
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

  // A search object older than this class has no `push` at all: the call rejects, and that has to
  // be a retry — never a failed turn, never a crash.
  const rejected = vi.spyOn(TranscriptSearch.prototype, "push").mockImplementation(async () => {
    throw new Error("push is not implemented by this object");
  });

  await stub.prompt(publicId, "The first message the shard never sees", crypto.randomUUID());

  await expect
    .poll(() => runInDurableObject(stub, (agent) => agent["feedFailures"]), { timeout: 20_000 })
    .toBe(1);

  // Nothing was recorded: the cursor stays where it was, and the turn's own work is untouched.
  expect(await stored(name, FEED_CURSOR_KEY)).toBeUndefined();
  expect(await transcriptOf(stub, publicId)).toContain("Recorded");

  // The retry is on the object's one alarm slot, five seconds out.
  const armed = await runInDurableObject(stub, (_, state) => state.storage.getAlarm());

  expect(armed).toBeGreaterThan(Date.now() + 3_000);
  expect(armed).toBeLessThan(Date.now() + 7_000);

  // One more failure doubles the wait, so an object that cannot reach its shard stops asking
  // every five seconds.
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

  // The shard answers again (a deploy moved past the older object). Bring the retry window forward
  // rather than waiting it out, then let the alarm make the push.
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

  // The push landed and the cursor write did not: exactly what an eviction between the two leaves,
  // and the same thing as a cursor the object never managed to record.
  await runInDurableObject(home(name), (_, state) => state.storage.delete(FEED_CURSOR_KEY));
  await abortAllDurableObjects();

  // A fresh instance starts from no cursor, replays the rows, and the shard's answer is what puts
  // the cursor back where the stream really is. (The stub from before the abort is dead, so this
  // asks the runtime for the object again, exactly as a request would.)
  mockFetch(async () => answer("Acknowledged again"));
  await home(name).prompt(publicId, "The second heliotrope", crypto.randomUUID());

  await expect.poll(() => localRows(name), { timeout: 20_000 }).toBe(4);
  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 20_000 }).toBe(4);

  // No duplicate (four parts, not six), no gap (the watermark reaches the last local row), and no
  // text lost or doubled: one hit per user message that says "heliotrope".
  expect(await stored<FeedCursor>(name, FEED_CURSOR_KEY)).toMatchObject({ pushed: 4 });
  expect((await search("heliotrope")).total).toBe(2);
  expect((await shardRows()).map((stored) => stored.seq)).toEqual([1, 2, 3, 4]);
}, 40_000);

it("recovers a backlog a stopped instance left, with no turn to trigger it", async () => {
  const { publicId, name, stub } = spawned();
  const adopted = await adopt(stub, publicId, SHARD);

  // The whole backlog is indexed and nothing has been pushed: the instance stops before any of it
  // goes out, and no turn will ever run again to notice.
  await appendRows(
    name,
    Number(adopted.conversationId),
    Array.from({ length: 300 }, (_, index) => ({
      entryId: 1000 + index,
      text: `line ${index} of a backlog nobody pushed`,
    })),
  );
  await abortAllDurableObjects();

  // Any request starts the object again, and its start is where the recovery runs: it finds the
  // backlog from the durable cursor and hands it to the alarm, which catches up on its own.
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

  // The shard answers again, and the failed push's deadline is still in the future: the next turn
  // leaves its rows to that deadline rather than spending an RPC the back-off forbids. (The
  // deadline is pushed out so a slow machine cannot let it come due mid-test.)
  rejected.mockRestore();

  const pushes = vi.spyOn(TranscriptSearch.prototype, "push");

  await runInDurableObject(stub, (agent) => {
    agent["feedRetryAt"] = Date.now() + 60_000;
  });
  await stub.prompt(publicId, "The second message", crypto.randomUUID());
  await expect.poll(() => localRows(name), { timeout: 20_000 }).toBe(4);

  expect(pushes).not.toHaveBeenCalled();
  expect((await stats()).rows).toBe(0);

  // The deadline passes, and the alarm sends every row the index holds — both turns' worth.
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

  // The shard loses the session — a forget, or its storage reset — so it holds nothing while this
  // object's cursor says both parts are stored. (A session that never writes again cannot notice:
  // the feed never polls the shard, it only reads its answers.)
  expect(await shard().forget({ session: publicId })).toMatchObject({ removed: 2 });
  expect((await stats()).rows).toBe(0);

  await stub.prompt(publicId, "The second heliotrope note", crypto.randomUUID());

  // The push after the cursor is answered with watermark 0, the cursor rewinds to the start, and
  // the shard is refilled part for part: nothing twice, nothing skipped.
  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 30_000 }).toBe(4);
  expect(await stored<FeedCursor>(name, FEED_CURSOR_KEY)).toMatchObject({ pushed: 4 });
  expect((await shardRows()).map((row) => row.seq)).toEqual([1, 2, 3, 4]);
  expect((await search("heliotrope")).total).toBe(2);
}, 60_000);

it("converges when the cursor was lost and the shard is further ahead than one push", async () => {
  mockFetch(async () => answer("Filed"));

  const { publicId, name, stub } = spawned();
  const adopted = await adopt(stub, publicId, SHARD);

  // 200 rows of backlog reach the shard, so it is far ahead of the cursor that then disappears.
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

  // The cursor write never landed: the key goes, and the object restarts so its in-memory copy goes
  // with it (a live instance would keep using the value it already read).
  await runInDurableObject(home(name), (_, state) => state.storage.delete(FEED_CURSOR_KEY));
  await abortAllDurableObjects();

  // The next push starts at part 1 with the shard at part 202: more than the 64 parts a push
  // carries, so the watermark is past every part it sent. The row it names is found by its offset
  // and the feed carries on from there, storing nothing twice.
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

  // The guard change's shape: an answer that says the shard holds only part 1, not the two this
  // object believes it pushed.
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

  // The real object, with no fake in the way: a push that skips a part (4 and 5 while it holds 1
  // and 2) is refused as an answer naming the watermark to replay from.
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

  // The state a shard rolled back to an older copy leaves behind: the cursor says four parts are
  // stored, the shard holds two. Written by hand, because the feed never creates this itself.
  await runInDurableObject(home(name), (_, state) =>
    state.storage.put(FEED_CURSOR_KEY, { local: { entryId: 9, seq: 1 }, pushed: 4 }),
  );
  await abortAllDurableObjects();

  // The feed pushes parts 5 and up at the real object, earns the same refusal, takes the watermark
  // that answer carries (2), finds that position in its own index and pushes parts 3 and up.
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

  // A refusal at the position the cursor already holds: there is nowhere to advance to, so it is a
  // refusal — the cursor stays, the failure backs off, and no part is skipped or repeated.
  const refused = vi.spyOn(TranscriptSearch.prototype, "push").mockResolvedValueOnce(refusalAt(2));

  await stub.prompt(publicId, "The second heliotrope line", crypto.randomUUID());
  await expect
    .poll(() => runInDurableObject(stub, (agent) => agent["feedRefusals"]), { timeout: 20_000 })
    .toBe(1);

  expect(refused).toHaveBeenCalled();
  expect(await stored<FeedCursor>(name, FEED_CURSOR_KEY)).toMatchObject({ pushed: 2 });
  expect((await stats()).rows).toBe(2);

  // And the retry lands the rows the refusal held back.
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

  // The shard's schema refuses a part: the same push would be refused for ever.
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

  // Five refusals and the feed stops: the marker holds where it stopped and a reason code, no text,
  // and no further push happens however many turns run.
  const stuck = await stored<FeedStuck>(name, FEED_STUCK_KEY);

  expect(stuck).toMatchObject({ pushed: 0, reason: "invalid_push" });
  expect(JSON.stringify(stuck)).not.toContain("refuses");
  expect(await stored(name, FEED_CURSOR_KEY)).toBeUndefined();

  const attempts = refused.mock.calls.length;

  await stub.prompt(publicId, "A second message that changes nothing", crypto.randomUUID());
  await expect.poll(() => localRows(name), { timeout: 20_000 }).toBe(4);
  expect(refused.mock.calls.length).toBe(attempts);

  // A restart is the re-check the give-up promised: the marker goes and the feed tries once more.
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

  // The start-up re-check's read throws: the object starts anyway, and its turn runs and indexes.
  await home(name).prompt(publicId, "A turn that still works", crypto.randomUUID());
  await expect.poll(() => localRows(name), { timeout: 20_000 }).toBe(2);
  expect(await transcriptOf(home(name), publicId)).toContain("Noted");

  expect(await runInDurableObject(home(name), (agent) => agent["feedCursorLoaded"])).toBe(false);
  expect((await stats()).rows).toBe(0);

  // The read works again: the failure's own retry slot carries the rows out, and nothing was lost
  // but the attempts that failed.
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

  // The answer a shard may refuse with says whatever it likes; none of it may reach the marker or
  // the log, which carry a code from a closed set instead.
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

  // Parts this object's index has no rows for (the most one push carries): a shard restored from
  // other history, or one whose numbering this object can never reach. No retry can place them.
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

  // A deploy older than the search object has no such binding at all: this object's environment is
  // given none, exactly as that build's would be.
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

  // The turn is untouched and nothing was recorded, so the rows are still there to send.
  expect(await transcriptOf(stub, publicId)).toContain("Recorded");
  expect(await stored(name, FEED_CURSOR_KEY)).toBeUndefined();

  // A restart is a deploy that has the binding: the start-up re-check finds the backlog and the
  // alarm sends it.
  await abortAllDurableObjects();
  await runInDurableObject(home(name), (agent) => agent["feedFailures"]);
  await expect.poll(() => stats().then((counters) => counters.rows), { timeout: 20_000 }).toBe(2);
}, 60_000);

it("does no feed work at all in owner, from its start through a turn", async () => {
  mockFetch(async () => answer("Noted"));

  // Watched from before the restart below: that is the only way to see a start-up gate at all.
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

  // The measurement is live: this object's start and its turn really did touch storage and SQLite,
  // so an empty scan below cannot be a scan that saw nothing.
  expect(life.keys.length).toBeGreaterThan(10);
  expect(life.statements.length).toBeGreaterThan(10);

  // `owner` hosts the session and indexes it exactly as before: the feed is not part of its start
  // or its turn, by any key it could read or any statement it could run.
  expectNoFeedCall(life);

  // And the gates are inert even when they do run: both entry points, called directly in the
  // object, touch no key, statement, alarm, transaction or shard.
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

  // A record with no shard is every object adopted today, and reads as "no feed" for good.
  expect(await stored(name, "session-home:adopted")).not.toHaveProperty("shard");

  const watched = await watchRuntime();
  const start = ioOf(watched);

  await abortAllDurableObjects();

  await home(name).prompt(publicId, "Nothing to feed for this one either", crypto.randomUUID());
  await expect.poll(() => localRows(name), { timeout: 20_000 }).toBe(2);

  const life = between(start, ioOf(watched));

  // The measurement is live: the restarted object's start and the turn really did touch storage and
  // SQLite, so an empty scan below cannot be a scan that saw nothing.
  expect(life.keys.length).toBeGreaterThan(10);
  expect(life.statements.length).toBeGreaterThan(10);

  // The restarted object's start and the turn's index pass ran; the feed behind them did nothing.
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

  // Rewrite the record the way an object adopted by an older build has it: the same, without the
  // shard. No code adds one back, so this object feeds nothing from now on.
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

  // A bad name can never fail a spawn: it is dropped, and the session adopts with no feed.
  expect(adopted.publicId).toBe(publicId);
  expect(await stored(name, "session-home:adopted")).not.toHaveProperty("shard");
});
