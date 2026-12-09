import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { SEARCH_ROLES, TranscriptIndex, type SearchFilter } from "../src/transcript-index";

const agent = () => env.AGENT.getByName("owner");

/** Sessions the index is seeded with, and entries in each; every entry indexes two parts. */
const SESSIONS = 40;
const ENTRIES = 40;
const PARTS = SESSIONS * ENTRIES * 2;

const BASE = Date.UTC(2026, 0, 1);

const user = (text: string, timestamp: number): Message => ({
  role: "user",
  content: text,
  timestamp,
});

function assistant(text: string, timestamp: number): Message {
  return {
    role: "assistant",
    content: [{ type: "text", text }],
    api: "openai-responses",
    provider: "openai",
    model: "gpt-6-sol",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp,
  } satisfies AssistantMessage;
}

/**
 * Seed the index through its own write path: sessions in Pi's store, then `index()` over each.
 * `common` is in every part and `alpha` in one, so a search can ask for few or many matches.
 */
async function seed() {
  return runInDurableObject(agent(), async (instance) => {
    const harness = instance["harness"];

    for (let session = 0; session < SESSIONS; session += 1) {
      const conversation = await harness.createConversation(
        { ownership: { kind: "ownerless" } },
        BACKGROUND_CONTEXT,
      );

      await harness.commit(async (tx) => {
        for (let entry = 0; entry < ENTRIES; entry += 1) {
          const at = BASE + (session * ENTRIES + entry) * 60_000;
          const rare = session === 5 && entry === 3 ? " alpha" : "";
          const bounded = session === 0 && entry < 5 ? " bravo" : "";

          await tx.appendEntry(conversation.id, {
            kind: "pi.user",
            model: [
              user(`session ${session} entry ${entry} notes common words${rare}${bounded}`, at),
            ],
          });
          await tx.appendEntry(conversation.id, {
            kind: "pi.assistant",
            model: [assistant(`reply ${session}-${entry} with common words`, at)],
          });
        }
      }, BACKGROUND_CONTEXT);

      await instance["transcripts"].index(conversation.id);
    }
  });
}

/** A `SqlStorage` that records every statement and the rows each one read. */
function record(sql: SqlStorage) {
  const statements: { query: string; cursor: { rowsRead: number } }[] = [];

  const recording: SqlStorage = {
    exec: <T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]) => {
      const cursor = sql.exec<T>(query, ...bindings);

      statements.push({ query, cursor });

      return cursor;
    },
    get databaseSize() {
      return sql.databaseSize;
    },
    Cursor: sql.Cursor,
    Statement: sql.Statement,
  };

  return {
    sql: recording,
    take() {
      const reads = statements.map(({ query, cursor }) => ({
        query: query.replace(/\s+/g, " "),
        rowsRead: cursor.rowsRead,
      }));

      statements.length = 0;

      return {
        rowsRead: reads.reduce((sum, read) => sum + read.rowsRead, 0),
        reads,
      };
    },
  };
}

/**
 * Run `work` against a TranscriptIndex over this object's own SQLite, and report the rows read:
 * the index is the real one, so this measures what a `search_sessions` response costs.
 */
async function reads<T>(work: (index: TranscriptIndex) => T) {
  return runInDurableObject(agent(), (instance, state) => {
    const recorder = record(state.storage.sql);

    const index = new TranscriptIndex(recorder.sql, {
      harness: () => instance["harness"],
      storage: state.storage,
      secrets: async () => [],
    });

    // The constructor's CREATE TABLE IF NOT EXISTS statements are setup, not a search.
    recorder.take();

    const value = work(index);

    return { value, ...recorder.take() };
  });
}

const filter = (query: string, offset = 0, limit = 10): SearchFilter => ({
  query,
  roles: SEARCH_ROLES,
  limit,
  offset,
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

// On main, over this index: few 5, common 16000, page 2 16000, indexedThrough 3200.
it("answers a search and indexedThrough without reading the whole index", async () => {
  await seed();

  const few = await reads((index) => index.search(filter("alpha")));
  const common = await reads((index) => index.search(filter("common")));
  const page2 = await reads((index) => index.search(filter("common", 10)));
  const through = await reads((index) => index.indexedThrough());

  // Results are unchanged: one hit, and every part for the word in all of them.
  expect(few.value).toMatchObject({ total: 1, hits: [{ entry: expect.any(Number) }] });
  expect(common.value.total).toBe(PARTS);
  expect(page2.value.total).toBe(PARTS);
  expect(page2.value.hits.map((hit) => hit.entry)).not.toEqual(
    common.value.hits.map((hit) => hit.entry),
  );
  expect(through.value).toBe(BASE + (SESSIONS * ENTRIES - 1) * 60_000);

  // A search that finds one part reads a handful of rows, not one per indexed part.
  expect(few.rowsRead).toBeLessThanOrEqual(4);

  // A search that matches every part reads the matches once (ranked page, then one count): four
  // reads per part, and no more for a later page.
  expect(common.rowsRead).toBeLessThanOrEqual(PARTS * 4 + 64);
  expect(page2.rowsRead).toBeLessThanOrEqual(PARTS * 4 + 64);

  // indexedThrough() is one row, not a scan of the index.
  expect(through.rowsRead).toBeLessThanOrEqual(4);
});

it("reports the same total at every paging boundary", async () => {
  await seed();

  const pages = [
    { limit: 10, offset: 0 },
    { limit: 5, offset: 0 },
    { limit: 2, offset: 0 },
    { limit: 2, offset: 2 },
    { limit: 2, offset: 4 },
    { limit: 1, offset: 5 },
    { limit: 2, offset: 6 },
  ];

  const answered = [];

  for (const { limit, offset } of pages) {
    const result = await reads((index) => index.search(filter("bravo", offset, limit)));

    answered.push([limit, offset, result.value.total, result.value.hits.length]);
  }

  // Five parts hold the word. A short page ends the results (the total comes from it), a full page
  // counts them, and a page past the end still reports the real total rather than its offset.
  expect(answered).toEqual([
    [10, 0, 5, 5],
    [5, 0, 5, 5],
    [2, 0, 5, 2],
    [2, 2, 5, 2],
    [2, 4, 5, 1],
    [1, 5, 5, 0],
    [2, 6, 5, 0],
  ]);
});

it("keeps the newest indexed time when a write lands before the first read after upgrade", async () => {
  await seed();

  const newest = BASE + (SESSIONS * ENTRIES - 1) * 60_000;

  // An object from before the meta row whose startup backfill resumes an older conversation: the
  // write lands before any search reads the index.
  await runInDurableObject(agent(), async (instance, state) => {
    state.storage.sql.exec(`DELETE FROM app_transcript_meta`);

    const older = await instance["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    await instance["harness"].commit(
      (tx) =>
        tx.appendEntry(older.id, {
          kind: "pi.user",
          model: [user("a conversation from the day before", BASE - 86_400_000)],
        }),
      BACKGROUND_CONTEXT,
    );

    await instance["transcripts"].index(older.id);
  });

  // The write alone must not put the kept time below the rows already indexed.
  expect((await reads((index) => index.indexedThrough())).value).toBe(newest);
});

it("seeds the newest indexed time once for an index written before it was kept", async () => {
  await seed();

  // An object from before the meta row: its parts are indexed, its newest time is not recorded.
  await runInDurableObject(agent(), (_, state) =>
    state.storage.sql.exec(`DELETE FROM app_transcript_meta`),
  );

  const first = await reads((index) => index.indexedThrough());
  const second = await reads((index) => index.indexedThrough());

  // One scan of the index fills it in, and the value is the same one `max(at)` gives.
  expect(first.value).toBe(BASE + (SESSIONS * ENTRIES - 1) * 60_000);
  expect(first.rowsRead).toBeLessThanOrEqual(PARTS + 2);
  expect(second).toMatchObject({ value: first.value });
  expect(second.rowsRead).toBeLessThanOrEqual(2);
});
