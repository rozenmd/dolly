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
  feedBatch,
  feedSettled,
  type FeedCursor,
  type FeedRow,
} from "../src/transcript-feed";
import { SearchQueryAnswerSchema, SearchStatsAnswerSchema } from "../src/search-shard";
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
async function search(match: string) {
  return decodeQuery(await shard().query({ match, limit: 10, offset: 0 }));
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
 * Every way the feed could leave a mark on an object, counted where the runtime's calls land: the
 * key-value methods of its storage and `exec` on its SQLite, which the object's metered handle calls
 * through. The one RPC it could make is counted on the shard's class, which an RPC dispatches to.
 * A feed that does nothing leaves every list here empty, which is what the zero-cost tests read.
 */
function countEffects(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => {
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
      exec: vi.spyOn(sql, "exec"),
      push: vi.spyOn(TranscriptSearch.prototype, "push"),
    };
  });
}

type Counted = Awaited<ReturnType<typeof countEffects>>;

/** The keys a counted object's key-value calls named, as text. */
function keysOf(counted: Counted) {
  return [counted.get, counted.put, counted.delete, counted.list].flatMap((spy) =>
    spy.mock.calls.map((args) => JSON.stringify(args[0])),
  );
}

/** The statements a counted object ran that read the local index from a cursor: the feed's own. */
function feedStatements(counted: Counted) {
  return counted.exec.mock.calls
    .map((args) => String(args[0]))
    .filter((statement) => /FROM app_transcript_text\s+WHERE entry_id >/.test(statement));
}

/** The feed's work on one object: no key of its own, no statement, no push. */
function expectNoFeedWork(counted: Counted) {
  expect(keysOf(counted).filter((key) => key.includes("search-feed"))).toEqual([]);
  expect(feedStatements(counted)).toEqual([]);
  expect(counted.push).not.toHaveBeenCalled();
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
  // Neither `public` nor `repository` is sent: the feed decides neither.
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

  // Every local row was pushed, the cursor is where the shard says, and nothing was sent twice.
  expect(await stored<FeedCursor>(name, FEED_CURSOR_KEY)).toMatchObject({
    pushed: 2,
    local: { entryId: expect.any(Number), seq: 1 },
  });
  expect((await shardRows()).map((stored) => stored.seq)).toEqual([1, 2]);
}, 40_000);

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
    entryId: 1000 + index,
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

it("does no feed work at all in owner", async () => {
  mockFetch(async () => answer("Noted"));

  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error("owner could not create a session");

  const counted = await countEffects("owner");

  await owner().prompt(created.id, "Nothing to feed for this one", crypto.randomUUID());

  // `owner` hosts the session and indexes it exactly as before: the feed is not part of its turn.
  await expect
    .poll(async () => (await transcriptOf(owner(), created.id)).includes("Noted"), {
      timeout: 20_000,
    })
    .toBe(true);
  expectNoFeedWork(counted);
}, 40_000);

it("does no feed work at all in a session object adopted without a shard", async () => {
  mockFetch(async () => answer("Noted"));

  const { publicId, name, stub } = spawned();
  await adopt(stub, publicId);

  // A record with no shard is every object adopted today, and reads as "no feed" for good.
  expect(await stored(name, "session-home:adopted")).not.toHaveProperty("shard");

  const counted = await countEffects(name);

  await stub.prompt(publicId, "Nothing to feed for this one either", crypto.randomUUID());
  await expect.poll(() => localRows(name), { timeout: 20_000 }).toBe(2);

  // The turn's index pass ran and wrote both rows; the feed behind it did nothing at all.
  expectNoFeedWork(counted);
  expect(await runInDurableObject(stub, (agent) => agent["feedCursorLoaded"])).toBe(false);
  expect(await stored(name, FEED_CURSOR_KEY)).toBeUndefined();
}, 40_000);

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
