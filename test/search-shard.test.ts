import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";
import {
  MAX_PARTS_LOOKUPS,
  MAX_PUSH_PARTS,
  MAX_PUSH_UNITS,
  MAX_QUERY_ANSWER_CHARS,
  MAX_QUERY_HITS,
  MAX_SESSION_REPOSITORIES,
  SEARCH_SCHEMA_VERSION,
  SearchForgetAnswerSchema,
  SearchPartsAnswerSchema,
  SearchPushAnswerSchema,
  SearchPushInput,
  SearchQueryAnswerSchema,
  SearchStatsAnswerSchema,
  filtersApplied,
  type SearchPart,
  type SearchParts,
  type SearchQueryAnswer,
  type SearchPush,
  type SearchQuery,
} from "../src/search-shard";

const shard = (name = "search-0") => env.SEARCH.getByName(name);

const decodePush = Schema.decodeUnknownSync(SearchPushAnswerSchema);
const decodeQuery = Schema.decodeUnknownSync(SearchQueryAnswerSchema);
const decodeParts = Schema.decodeUnknownSync(SearchPartsAnswerSchema);
const decodeForget = Schema.decodeUnknownSync(SearchForgetAnswerSchema);
const decodeStats = Schema.decodeUnknownSync(SearchStatsAnswerSchema);

const alpha = "k3n8m2v7q5x1";
const beta = "b7t4r9w2z6c5";
const gamma = "g2x9h5j3l8p4";
const delta = "d5w1s9r4t7y3";

const AT = Date.UTC(2026, 0, 1);

const encoder = new TextEncoder();

const bytes = (...texts: readonly string[]) =>
  texts.reduce((total, text) => total + encoder.encode(text).length, 0);

const part = (seq: number, text: string, fields: Partial<SearchPart> = {}): SearchPart => ({
  seq,
  entry: 1,
  role: "user",
  kind: "text",
  text,
  ...fields,
});

async function push(value: SearchPush, name = "search-0") {
  return decodePush(await shard(name).push(value));
}

async function search(match: string, extra: Partial<SearchQuery> = {}, name = "search-0") {
  return decodeQuery(await shard(name).query({ match, limit: 10, offset: 0, ...extra }));
}

async function readParts(value: SearchParts, name = "search-0") {
  return decodeParts(await shard(name).parts(value));
}

async function forget(session: string, name = "search-0") {
  return decodeForget(await shard(name).forget({ session }));
}

async function stats(name = "search-0") {
  return decodeStats(await shard(name).stats());
}

async function refusal<A>(call: Promise<A>) {
  try {
    await call;

    return "the call resolved";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function store(
  session: string,
  parts: readonly SearchPart[],
  extra: Partial<SearchPush> = {},
  name = "search-0",
) {
  return push({ session, after: 0, parts, ...extra }, name);
}

type StoredRow = {
  session: string;
  entry: number;
  seq: number;
  role: string;
  kind: string;
  tool: string | null;
  at: number | null;
  repository: string | null;
  public: number;
  text: string;
};

async function storedRows(name = "search-0") {
  return runInDurableObject(shard(name), (_, state) =>
    state.storage.sql
      .exec<StoredRow>(
        `SELECT session, entry, seq, role, kind, tool, at, repository, public, text
         FROM app_search_text ORDER BY session, seq`,
      )
      .toArray(),
  );
}

type SessionRow = {
  session: string;
  watermark: number;
  row_count: number;
  byte_count: number;
  updated_at: number;
};

async function sessionRows(name = "search-0") {
  return runInDurableObject(shard(name), (_, state) =>
    state.storage.sql
      .exec<SessionRow>(
        `SELECT session, watermark, row_count, byte_count, updated_at
         FROM app_search_session ORDER BY session`,
      )
      .toArray(),
  );
}

type SessionMetaRow = {
  session: string;
  primary_repository: string | null;
  repositories: string;
  public: number;
  updated_at: number;
};

async function sessionMeta(name = "search-0") {
  return runInDurableObject(shard(name), (_, state) =>
    state.storage.sql
      .exec<SessionMetaRow>(
        `SELECT session, primary_repository, repositories, public, updated_at
         FROM app_search_session_meta ORDER BY session`,
      )
      .toArray(),
  );
}

async function integrityCheck(name = "search-0") {
  await runInDurableObject(shard(name), (_, state) => {
    state.storage.sql.exec(
      `INSERT INTO app_search_fts (app_search_fts) VALUES ('integrity-check')`,
    );
  });
}

async function seedCorpus() {
  await store(
    alpha,
    [
      part(1, "The albatross colony census began", { entry: 1, at: AT }),
      part(2, "albatross albatross albatross nests counted", {
        entry: 2,
        role: "assistant",
        at: AT + 60_000,
      }),
      part(3, 'schedule_prompt {"prompt":"check the pelican count"}', {
        entry: 2,
        role: "assistant",
        kind: "toolCall",
        tool: "schedule_prompt",
        at: AT + 60_000,
      }),
      part(4, "scheduled the pelican recount", {
        entry: 2,
        role: "toolResult",
        kind: "toolResult",
        tool: "schedule_prompt",
        at: AT + 60_000,
      }),
      part(5, "compacted: pelicans roosting notes", {
        entry: 1,
        role: "compaction",
        kind: "summary",
        at: AT + 120_000,
      }),
    ],
    { repository: "example-org/bird-survey", public: true },
  );

  await store(
    beta,
    [
      part(1, "The pangolin rollout is staged", { entry: 1, at: AT + 600_000 }),
      part(2, "pangolin docs published; albatross policy noted", {
        entry: 2,
        role: "assistant",
        at: AT + 660_000,
      }),
    ],
    { repository: "example-org/secret-app" },
  );
}

it("creates its tables once, with a schema version, and answers empty counters", async () => {
  expect(await stats()).toEqual({
    schemaVersion: SEARCH_SCHEMA_VERSION,
    sessions: 0,
    rows: 0,
    textBytes: 0,
  });

  await store(alpha, [part(1, "the albatross colony")]);

  const version = await runInDurableObject(shard(), (_, state) =>
    state.storage.sql
      .exec<{ value: string }>(
        `SELECT value FROM app_search_meta WHERE key = 'schema-version' ORDER BY key`,
      )
      .toArray(),
  );

  expect(version).toEqual([{ value: String(SEARCH_SCHEMA_VERSION) }]);
  expect(await stats()).toMatchObject({
    schemaVersion: SEARCH_SCHEMA_VERSION,
    sessions: 1,
    rows: 1,
  });

  await abortAllDurableObjects();

  expect(await stats()).toMatchObject({
    schemaVersion: SEARCH_SCHEMA_VERSION,
    sessions: 1,
    rows: 1,
  });
  expect((await search("albatross")).hits).toHaveLength(1);
});

it("accepts search- names only, and refuses every method on any other", async () => {
  const accepted = ["search-0", "search-a", `search-${"a".repeat(48)}`, "search-night-shard-2"];

  for (const name of accepted) expect(await stats(name)).toMatchObject({ sessions: 0, rows: 0 });

  const refused = [
    "owner",
    "search",
    "search-",
    `search-${"a".repeat(49)}`,
    "search-Upper",
    "search-a_b",
    "session-k3n8m2v7q5x1",
  ];

  for (const name of refused) {
    const stub = shard(name);

    expect(await refusal(stub.stats())).toMatch(/Not a search object/);
    expect(await refusal(stub.push({ session: alpha, after: 0, parts: [part(1, "x")] }))).toMatch(
      /Not a search object/,
    );
    expect(await refusal(stub.query({ match: "x", limit: 1, offset: 0 }))).toMatch(
      /Not a search object/,
    );
    expect(await refusal(stub.forget({ session: alpha }))).toMatch(/Not a search object/);
  }
});

it("stores a push's parts and advances the watermark", async () => {
  const pushed = await push({
    session: alpha.toUpperCase(),
    after: 0,
    repository: "example-org/bird-survey",
    public: true,
    parts: [
      part(1, "The albatross colony census began", { entry: 4, at: AT }),
      part(2, 'schedule_prompt {"prompt":"count the albatross nests"}', {
        entry: 4,
        role: "assistant",
        kind: "toolCall",
        tool: "schedule_prompt",
        at: AT,
      }),
      part(3, "Counted three albatross nests", { entry: 5, role: "assistant", at: AT + 1 }),
    ],
  });

  expect(pushed).toEqual({ watermark: 3, stored: 3 });

  expect(await storedRows()).toEqual([
    {
      session: alpha,
      entry: 4,
      seq: 1,
      role: "user",
      kind: "text",
      tool: null,
      at: AT,
      repository: "example-org/bird-survey",
      public: 1,
      text: "The albatross colony census began",
    },
    {
      session: alpha,
      entry: 4,
      seq: 2,
      role: "assistant",
      kind: "toolCall",
      tool: "schedule_prompt",
      at: AT,
      repository: "example-org/bird-survey",
      public: 1,
      text: 'schedule_prompt {"prompt":"count the albatross nests"}',
    },
    {
      session: alpha,
      entry: 5,
      seq: 3,
      role: "assistant",
      kind: "text",
      tool: null,
      at: AT + 1,
      repository: "example-org/bird-survey",
      public: 1,
      text: "Counted three albatross nests",
    },
  ]);

  const stored = bytes(
    "The albatross colony census began",
    'schedule_prompt {"prompt":"count the albatross nests"}',
    "Counted three albatross nests",
  );

  expect(await sessionRows()).toEqual([
    {
      session: alpha,
      watermark: 3,
      row_count: 3,
      byte_count: stored,
      updated_at: expect.any(Number),
    },
  ]);
  expect(await stats()).toEqual({
    schemaVersion: SEARCH_SCHEMA_VERSION,
    sessions: 1,
    rows: 3,
    textBytes: stored,
  });

  expect((await search("nests")).hits).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ session: alpha, entry: 5, role: "assistant", time: AT + 1 }),
      expect.objectContaining({
        session: alpha,
        entry: 4,
        role: "toolCall",
        tool: "schedule_prompt",
      }),
    ]),
  );

  const hit = (await search("nests", { session: alpha })).hits.find((one) => one.entry === 5);

  expect(hit).toMatchObject({
    session: alpha,
    seq: 3,
    entry: 5,
    snippet: "Counted three albatross «nests»",
    rank: expect.any(Number),
  });
  expect(hit).not.toHaveProperty("text");
});

it("stores a repeated push once, and ignores parts at or below the watermark", async () => {
  const first: SearchPush = {
    session: alpha,
    after: 0,
    parts: [part(1, "albatross one"), part(2, "albatross two")],
  };

  expect(await push(first)).toEqual({ watermark: 2, stored: 2 });
  expect(await push(first)).toEqual({ watermark: 2, stored: 0 });

  expect(
    await push({
      session: alpha,
      after: 2,
      parts: [part(2, "albatross two again"), part(3, "albatross three")],
    }),
  ).toEqual({ watermark: 3, stored: 1 });

  expect(await push({ session: alpha, after: 9, parts: [part(4, "albatross four")] })).toEqual({
    watermark: 3,
    stored: 0,
  });
  expect((await storedRows()).map((row) => row.text)).toEqual([
    "albatross one",
    "albatross two",
    "albatross three",
  ]);

  expect(await push({ session: alpha, after: 3, parts: [part(4, "albatross four")] })).toEqual({
    watermark: 4,
    stored: 1,
  });
  expect(await push({ session: alpha, after: 4, parts: [part(5, "albatross five")] })).toEqual({
    watermark: 5,
    stored: 1,
  });

  expect((await storedRows()).map((row) => row.text)).toEqual([
    "albatross one",
    "albatross two",
    "albatross three",
    "albatross four",
    "albatross five",
  ]);
  expect((await search("albatross")).total).toBe(5);
  expect(await stats()).toMatchObject({
    sessions: 1,
    rows: 5,
    textBytes: bytes(
      "albatross one",
      "albatross two",
      "albatross three",
      "albatross four",
      "albatross five",
    ),
  });

  await integrityCheck();
});

it("starts a session's sequence at 1, refusing a first push that begins later", async () => {

  expect(await push({ session: alpha, after: 0, parts: [part(2, "albatross two")] })).toEqual({
    watermark: 0,
    stored: 0,
    error: expect.stringContaining("it is 0, so the next part is 1, and this push starts at 2"),
  });

  expect(await storedRows()).toEqual([]);
  expect(await sessionRows()).toEqual([]);
  expect(await stats()).toEqual({
    schemaVersion: SEARCH_SCHEMA_VERSION,
    sessions: 0,
    rows: 0,
    textBytes: 0,
  });

  expect(await store(alpha, [part(1, "albatross one"), part(2, "albatross two")])).toEqual({
    watermark: 2,
    stored: 2,
  });
});

it("refuses a jump, a hole or a step back above the watermark, writing nothing", async () => {
  await store(alpha, [part(1, "albatross one"), part(2, "albatross two")]);

  const settled = await stats();

  expect(await push({ session: alpha, after: 2, parts: [part(4, "albatross four")] })).toEqual({
    watermark: 2,
    stored: 0,
    error: expect.stringContaining("it is 2, so the next part is 3, and this push starts at 4"),
  });

  expect(
    await push({
      session: alpha,
      after: 0,
      parts: [part(3, "albatross three"), part(5, "albatross five")],
    }),
  ).toEqual({
    watermark: 2,
    stored: 0,
    error: expect.stringContaining("this push has 3 then 5"),
  });

  expect(
    await push({
      session: alpha,
      after: 0,
      parts: [part(1, "albatross one"), part(2, "albatross two"), part(4, "albatross four")],
    }),
  ).toEqual({
    watermark: 2,
    stored: 0,
    error: expect.stringContaining("this push starts at 4"),
  });

  expect(await push({ session: alpha, after: 3, parts: [part(4, "albatross four")] })).toEqual({
    watermark: 2,
    stored: 0,
    error: expect.stringContaining("this push starts at 4"),
  });

  expect(await push({ session: alpha, after: 9, parts: [part(3, "albatross three")] })).toEqual({
    watermark: 2,
    stored: 0,
  });

  await expect(
    push({ session: alpha, after: 2, parts: [part(3, "albatross three"), part(3, "again")] }),
  ).rejects.toThrow(/strictly increasing/);
  await expect(
    push({ session: alpha, after: 2, parts: [part(3, "albatross three"), part(2, "two")] }),
  ).rejects.toThrow(/strictly increasing/);

  expect(await stats()).toEqual(settled);
  expect(await stats()).toEqual({
    schemaVersion: SEARCH_SCHEMA_VERSION,
    sessions: 1,
    rows: 2,
    textBytes: bytes("albatross one", "albatross two"),
  });
  expect((await storedRows()).map((row) => row.seq)).toEqual([1, 2]);
  expect((await sessionRows()).map((row) => row.watermark)).toEqual([2]);

  expect(await push({ session: alpha, after: 2, parts: [part(3, "albatross three")] })).toEqual({
    watermark: 3,
    stored: 1,
  });
  expect(await push({ session: alpha, after: 3, parts: [part(4, "albatross four")] })).toEqual({
    watermark: 4,
    stored: 1,
  });
  expect((await search("albatross")).total).toBe(4);

  await integrityCheck();
});

it("accepts a replay of stored parts with fresh contiguous ones, storing only the fresh ones", async () => {
  await store(alpha, [part(1, "albatross one"), part(2, "albatross two")]);

  expect(
    await push({
      session: alpha,
      after: 1,
      parts: [
        part(1, "albatross one"),
        part(2, "albatross two"),
        part(3, "albatross three"),
        part(4, "albatross four"),
      ],
    }),
  ).toEqual({ watermark: 4, stored: 2 });

  expect((await storedRows()).map((row) => row.text)).toEqual([
    "albatross one",
    "albatross two",
    "albatross three",
    "albatross four",
  ]);
  expect(await stats()).toMatchObject({
    sessions: 1,
    rows: 4,
    textBytes: bytes("albatross one", "albatross two", "albatross three", "albatross four"),
  });

  expect(
    await push({
      session: alpha,
      after: 0,
      parts: [part(1, "albatross one"), part(2, "albatross two")],
    }),
  ).toEqual({ watermark: 4, stored: 0 });

  await integrityCheck();
});

it("answers an empty push as a no-write probe of the watermark", async () => {

  expect(await push({ session: alpha, after: 0, parts: [] })).toEqual({ watermark: 0, stored: 0 });
  expect(await sessionRows()).toEqual([]);
  expect(await stats()).toEqual({
    schemaVersion: SEARCH_SCHEMA_VERSION,
    sessions: 0,
    rows: 0,
    textBytes: 0,
  });

  await store(alpha, [part(1, "albatross one"), part(2, "albatross two")]);

  expect(await push({ session: alpha, after: 0, parts: [] })).toEqual({ watermark: 2, stored: 0 });
  expect(await push({ session: alpha, after: 9, parts: [] })).toEqual({ watermark: 2, stored: 0 });
  expect((await storedRows()).map((row) => row.seq)).toEqual([1, 2]);
  expect(await stats()).toMatchObject({
    sessions: 1,
    rows: 2,
    textBytes: bytes("albatross one", "albatross two"),
  });
});

it("refuses more parts or more text than one push may carry", async () => {
  const full = Array.from({ length: MAX_PUSH_PARTS }, (_, index) =>
    part(index + 1, `part ${index + 1}`),
  );

  expect(await push({ session: alpha, after: 0, parts: full })).toEqual({
    watermark: MAX_PUSH_PARTS,
    stored: MAX_PUSH_PARTS,
  });

  await expect(
    push({ session: beta, after: 0, parts: [...full, part(MAX_PUSH_PARTS + 1, "one too many")] }),
  ).rejects.toThrow(/at most 64 parts/);

  const clipped = part(1, "漢".repeat(32_000));

  expect(await push({ session: gamma, after: 0, parts: [clipped] })).toEqual({
    watermark: 1,
    stored: 1,
  });

  expect(
    await push({ session: beta, after: 0, parts: [part(1, "a".repeat(MAX_PUSH_UNITS))] }),
  ).toEqual({ watermark: 1, stored: 1 });
  await expect(
    push({ session: delta, after: 0, parts: [part(1, "a".repeat(MAX_PUSH_UNITS + 1))] }),
  ).rejects.toThrow(/at most 65536 UTF-16 code units/);

  await expect(
    push({ session: gamma, after: 0, parts: [part(2, "two"), part(1, "one")] }),
  ).rejects.toThrow(/strictly increasing/);

  expect(await stats()).toEqual({
    schemaVersion: SEARCH_SCHEMA_VERSION,
    sessions: 3,
    rows: MAX_PUSH_PARTS + 2,
    textBytes: bytes(...full.map((item) => item.text)) + MAX_PUSH_UNITS + 96_000,
  });
});

it("searches with the syntax the existing search accepts: a word, a phrase, OR, NOT and a prefix", async () => {
  await seedCorpus();

  expect((await search("pangolin")).total).toBe(2);
  expect((await search("pangolin")).hits.map((hit) => hit.session)).toEqual([beta, beta]);
  expect((await search('"pangolin rollout"')).hits.map((hit) => hit.session)).toEqual([beta]);
  expect((await search('"rollout pangolin"')).total).toBe(0);

  expect((await search("pangolin OR albatross")).total).toBe(4);

  expect((await search("pelican")).total).toBe(3);
  expect((await search("pelican NOT compaction")).total).toBe(2);
  expect((await search("nest*")).total).toBe(1);
  expect((await search('"no such phrase"')).total).toBe(0);
});

it("ranks the obvious best match first and marks the match in its snippet", async () => {
  await seedCorpus();

  const { hits, total } = await search("albatross");

  expect(total).toBe(3);
  expect(hits[0]).toMatchObject({
    session: alpha,
    entry: 2,
    role: "assistant",
    time: AT + 60_000,
    snippet: expect.stringContaining("«albatross»"),
  });
  expect(new Set(hits.slice(1).map((hit) => hit.session))).toEqual(new Set([alpha, beta]));
  expect(hits.slice(1).every((hit) => hit.snippet.includes("«albatross»"))).toBe(true);

  const ranks = hits.map((hit) => hit.rank);

  expect(ranks).toEqual(ranks.toSorted((left, right) => left - right));
  expect(hits[0]!.rank).toBeLessThan(hits[1]!.rank);

  const untimed = await search("albatross", { session: beta });

  expect(untimed.hits[0]).not.toHaveProperty("tool");
  expect(untimed.hits.every((hit) => hit.time !== undefined)).toBe(true);

  const long = `albatross ${"filler ".repeat(200)}`;

  await store(gamma, [part(1, long)]);

  const carried = (await search("albatross", { session: gamma })).hits[0]!;

  expect(carried.snippet.length).toBeLessThan(long.length);
  expect(carried).not.toHaveProperty("text");
  expect(JSON.stringify(carried).length).toBeLessThan(long.length / 2);
});

it("filters by session, repository, role, time range and public", async () => {
  await seedCorpus();

  expect((await search("pangolin", { session: beta })).total).toBe(2);
  expect((await search("pangolin", { session: gamma })).total).toBe(0);

  expect((await search("pangolin", { repository: "example-org/secret-app" })).total).toBe(2);
  expect((await search("pangolin", { repository: "EXAMPLE-ORG/Secret-App" })).total).toBe(2);
  expect((await search("pangolin", { repository: "example-org/bird-survey" })).total).toBe(0);

  expect((await search("pelican", { roles: ["tool"] })).hits.map((hit) => hit.role).sort()).toEqual(
    ["toolCall", "toolResult"],
  );
  expect((await search("pelican", { roles: ["compaction"] })).total).toBe(1);
  expect((await search("albatross", { roles: ["assistant"] })).total).toBe(2);

  expect((await search("pangolin", { since: AT + 600_000 })).total).toBe(2);
  expect((await search("pangolin", { since: AT + 600_001 })).total).toBe(1);
  expect((await search("pangolin", { until: AT + 600_000 })).total).toBe(1);

  expect((await search("pangolin", { publicOnly: true })).total).toBe(0);
  expect((await search("albatross", { publicOnly: true })).total).toBe(2);
});

it("answers a public-only page naming more sessions than one statement may bind", async () => {

  const many = (index: number) => `k3n8m2v7q5${index.toString(36).padStart(2, "0")}`;
  const at = (index: number) => [`example-org/repo-${index}`, `example-org/attached-${index}`];

  for (const count of [101, 200, MAX_QUERY_HITS]) {
    const name = `search-${count}`;

    for (let index = 0; index < count; index += 1)
      await store(
        many(index),
        [part(1, `albatross note ${index}`)],
        { repositories: at(index), public: true },
        name,
      );

    const answer = await search("albatross", { publicOnly: true, limit: MAX_QUERY_HITS }, name);
    const echoed = answer.sessions ?? {};

    expect(answer.error).toBeUndefined();
    expect(answer.total).toBe(count);
    expect(answer.hits.length).toBeGreaterThan(50);

    expect(Object.keys(echoed).sort()).toEqual(answer.hits.map((hit) => hit.session).sort());

    for (const hit of answer.hits)
      expect(echoed[hit.session]).toEqual({
        repositories: at(Number.parseInt(hit.session.slice(10), 36)),
      });

    expect(answer.partial === true).toBe(answer.hits.length < count);
    expect(JSON.stringify(answer).length).toBeLessThanOrEqual(MAX_QUERY_ANSWER_CHARS);
  }
});

it("names each hit's part exactly, so a caller can read the text it must mask", async () => {

  await store(alpha, [
    part(1, 'schedule_prompt {"prompt":"check the albatross count"}', {
      entry: 7,
      role: "assistant",
      kind: "toolCall",
      tool: "schedule_prompt",
      at: AT,
    }),
    part(2, 'schedule_prompt {"prompt":"export the albatross report"}', {
      entry: 7,
      role: "assistant",
      kind: "toolCall",
      tool: "schedule_prompt",
      at: AT,
    }),
  ]);

  const { hits } = await search("albatross");

  expect(hits).toHaveLength(2);
  expect(hits.every((hit) => hit.entry === 7)).toBe(true);
  expect(hits.every((hit) => hit.snippet.includes("«albatross»"))).toBe(true);

  expect(new Set(hits.map((hit) => `${hit.session}:${hit.seq}`)).size).toBe(2);
  expect(hits.map((hit) => hit.seq).sort()).toEqual([1, 2]);

  const stored = await storedRows();

  for (const hit of hits) {
    const same = stored.filter((row) => row.session === hit.session && row.seq === hit.seq);

    expect(same).toHaveLength(1);
    expect(same[0]).toMatchObject({ entry: hit.entry, role: "assistant", tool: "schedule_prompt" });
    expect(same[0]!.text).toContain("albatross");
  }
});

it("reads back whole parts by key, one session only, and writes nothing", async () => {
  await store(alpha, [
    part(1, "The albatross colony census began", { entry: 1, at: AT }),
    part(2, "albatross albatross nests counted", { entry: 2, role: "assistant", at: AT + 60_000 }),
    part(3, 'schedule_prompt {"prompt":"count the nests"}', {
      entry: 2,
      role: "assistant",
      kind: "toolCall",
      tool: "schedule_prompt",
      at: AT + 60_000,
    }),
  ]);
                                                                                    
  await store(beta, [part(1, "The pangolin rollout is staged", { entry: 1, at: AT })]);

  const before = { stats: await stats(), sessions: await sessionRows(), rows: await storedRows() };

  const [hit] = (await search("census", { session: alpha })).hits;

  expect(hit).toMatchObject({ session: alpha, seq: 1 });
  expect((await readParts({ session: hit!.session, seqs: [hit!.seq] })).parts).toEqual([
    { seq: 1, text: "The albatross colony census began" },
  ]);

  expect(await readParts({ session: alpha, seqs: [3, 1] })).toEqual({
    parts: [
      { seq: 1, text: "The albatross colony census began" },
      { seq: 3, text: 'schedule_prompt {"prompt":"count the nests"}' },
    ],
  });

  expect(await readParts({ session: alpha, seqs: [2, 2, 1] })).toEqual({
    parts: [
      { seq: 1, text: "The albatross colony census began" },
      { seq: 2, text: "albatross albatross nests counted" },
    ],
  });

  expect(await readParts({ session: alpha, seqs: [1, 99] })).toEqual({
    parts: [{ seq: 1, text: "The albatross colony census began" }],
  });
  expect(await readParts({ session: alpha, seqs: [99] })).toEqual({ parts: [] });

  expect(await readParts({ session: gamma, seqs: [1, 2] })).toEqual({ parts: [] });
  expect(await readParts({ session: alpha, seqs: [] })).toEqual({ parts: [] });

  expect(await readParts({ session: alpha.toUpperCase(), seqs: [1] })).toEqual({
    parts: [{ seq: 1, text: "The albatross colony census began" }],
  });
  expect(await readParts({ session: beta, seqs: [1, 2] })).toEqual({
    parts: [{ seq: 1, text: "The pangolin rollout is staged" }],
  });

  expect(await stats()).toEqual(before.stats);
  expect(await sessionRows()).toEqual(before.sessions);
  expect(await storedRows()).toEqual(before.rows);
  await integrityCheck();
});

it("caps one read at its sequence count, naming the limit instead of failing", async () => {
  const wave = Array.from({ length: MAX_PARTS_LOOKUPS }, (_, index) =>
    part(index + 1, `albatross note ${index + 1}`, { entry: index + 1 }),
  );

  await store(alpha, wave);

  const all = await readParts({ session: alpha, seqs: wave.map((one) => one.seq) });

  expect(all).toEqual({ parts: wave.map((one) => ({ seq: one.seq, text: one.text })) });

  const tooMany = await readParts({
    session: alpha,
    seqs: Array.from({ length: MAX_PARTS_LOOKUPS + 1 }, (_, index) => index + 1),
  });

  expect(tooMany).toEqual({
    parts: [],
    error: expect.stringContaining(`at most ${MAX_PARTS_LOOKUPS} seqs`),
  });
  expect(tooMany).not.toHaveProperty("partial");

  expect(await stats()).toMatchObject({ sessions: 1, rows: MAX_PARTS_LOOKUPS });
});

it("bounds a read by its answer size, keeping whole parts and saying it was cut", async () => {

  const texts = ["first", "second", "third"].map((word) => `${word} ${"note ".repeat(4_000)}`);

  await store(
    alpha,
    texts.map((text, index) => part(index + 1, text, { entry: index + 1 })),
  );

  const answer = await readParts({ session: alpha, seqs: [1, 2, 3] });

  expect(answer.partial).toBe(true);
  expect(answer.parts.length).toBeGreaterThan(0);
  expect(answer.parts.length).toBeLessThan(3);
  expect(JSON.stringify(answer).length).toBeLessThanOrEqual(MAX_QUERY_ANSWER_CHARS);

  for (const one of answer.parts) expect(one.text).toBe(texts[one.seq - 1]);

  const missing = [1, 2, 3].filter((seq) => !answer.parts.some((one) => one.seq === seq));

  expect(missing.length).toBeGreaterThan(0);

  for (const seq of missing)
    expect(await readParts({ session: alpha, seqs: [seq] })).toEqual({
      parts: [{ seq, text: texts[seq - 1] }],
    });

  const escaped = "a".repeat(32_000 - 7_960) + "\n".repeat(7_960);

  await store(gamma, [part(1, escaped)]);

  const fits = await readParts({ session: gamma, seqs: [1] });

  expect(fits).toEqual({ parts: [{ seq: 1, text: escaped }] });
  expect(fits).not.toHaveProperty("partial");
  expect(JSON.stringify(fits).length).toBeLessThanOrEqual(MAX_QUERY_ANSWER_CHARS);
  expect(JSON.stringify(fits).length).toBeGreaterThan(MAX_QUERY_ANSWER_CHARS - 100);

  const huge = "a".repeat(MAX_QUERY_ANSWER_CHARS + 1);

  await store(beta, [part(1, huge)]);

  expect(await readParts({ session: beta, seqs: [1] })).toEqual({ parts: [], partial: true });
});

it("answers an invalid read as an error value rather than failing the call", async () => {
  await store(alpha, [part(1, "albatross census")]);

  // SAFETY: the call carries no argument at all; the boundary must answer, not throw.
  const nothing = undefined as never;

  expect(await readParts(nothing)).toEqual({
    parts: [],
    error: expect.stringContaining("Invalid parts (session, seqs)"),
  });

  expect(await readParts({ session: "owner", seqs: [1] })).toEqual({
    parts: [],
    error: expect.stringContaining("public session id"),
  });

  const longSession = await readParts({ session: "x".repeat(40_000), seqs: [1] });

  expect(longSession).toEqual({
    parts: [],
    error: expect.stringContaining("public session id"),
  });
  expect(JSON.stringify(longSession).length).toBeLessThanOrEqual(MAX_QUERY_ANSWER_CHARS);

  // SAFETY: seqs is a list of non-negative integers in the contract; these stand in to prove the
  // boundary refuses a pattern, a fractional number, a negative one and a non-number.
  for (const seqs of ["1-3", "1,2", ["1", "2"], [1, 2.5], [-1], [Number.NaN], [{}]] as never[]) {
    expect(await readParts({ session: alpha, seqs })).toEqual({
      parts: [],
      error: expect.stringContaining("seqs"),
    });
  }

  // SAFETY: a session is a string; a number stands in to prove the boundary refuses it.
  expect(await readParts({ session: 7, seqs: [1] } as never)).toEqual({
    parts: [],
    error: expect.stringContaining("session"),
  });

  expect(await readParts({ session: alpha, seqs: [1] })).toEqual({
    parts: [{ seq: 1, text: "albatross census" }],
  });
});

it("refuses a parts read on an object that is not a shard", async () => {
  expect(await refusal(shard("owner").parts({ session: alpha, seqs: [1] }))).toMatch(
    /Not a search object/,
  );

  const nameless = env.SEARCH.get(env.SEARCH.newUniqueId());

  expect(await refusal(nameless.parts({ session: alpha, seqs: [1] }))).toMatch(
    /Not a search object/,
  );
});

it("reports the same total at every paging boundary", async () => {
  await store(
    alpha,
    [1, 2, 3, 4, 5].map((seq) => part(seq, `albatross note ${seq}`, { entry: seq })),
  );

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
    const answer = await search("albatross", { limit, offset });

    answered.push([limit, offset, answer.total, answer.hits.length]);
  }

  expect(answered).toEqual([
    [10, 0, 5, 5],
    [5, 0, 5, 5],
    [2, 0, 5, 2],
    [2, 2, 5, 2],
    [2, 4, 5, 1],
    [1, 5, 5, 0],
    [2, 6, 5, 0],
  ]);

  const whole = await search("albatross", { limit: 10, offset: 0 });
  const walked: number[] = [];

  for (const offset of [0, 2, 4]) {
    const page = await search("albatross", { limit: 2, offset });

    walked.push(...page.hits.map((hit) => hit.entry));
  }

  expect(walked).toEqual(whole.hits.map((hit) => hit.entry));
  expect(new Set(walked).size).toBe(5);
  expect(whole.hits).toHaveLength(whole.total);
});

it("stops at the depth cap instead of paging forever", async () => {
  const texts = Array.from(
    { length: MAX_QUERY_HITS + 1 },
    (_, index) => `albatross note ${index + 1}`,
  );

  for (let start = 0; start < texts.length; start += MAX_PUSH_PARTS) {
    const batch = texts.slice(start, start + MAX_PUSH_PARTS);

    await push({
      session: alpha,
      after: start,
      parts: batch.map((text, index) =>
        part(start + index + 1, text, { entry: start + index + 1 }),
      ),
    });
  }

  const deepest = await search("albatross", { limit: 1, offset: MAX_QUERY_HITS - 1 });

  expect(deepest).toMatchObject({ total: MAX_QUERY_HITS + 1 });
  expect(deepest.hits).toHaveLength(1);
  expect(deepest.partial).toBeUndefined();

  for (const page of [
    { limit: 1, offset: MAX_QUERY_HITS },
    { limit: MAX_QUERY_HITS, offset: MAX_QUERY_HITS },
  ]) {
    const past = await search("albatross", page);

    expect(past.hits).toHaveLength(0);
    expect(past.total).toBe(MAX_QUERY_HITS + 1);
    expect(past.partial).toBe(true);
  }
});

it("bounds an answer by its size and says the page was cut", async () => {
  const wave = Array.from({ length: MAX_PUSH_PARTS }, (_, index) =>
    part(index + 1, `albatross ${"note ".repeat(120)}`, { entry: index + 1 }),
  );

  await store(alpha, wave);
  await push({
    session: alpha,
    after: MAX_PUSH_PARTS,
    parts: wave.map((item, index) => ({
      ...item,
      seq: MAX_PUSH_PARTS + index + 1,
      entry: MAX_PUSH_PARTS + index + 1,
    })),
  });

  const page = await search("albatross", { limit: 128, offset: 0 });

  expect(page.total).toBe(128);
  expect(page.hits.length).toBeGreaterThan(0);
  expect(page.hits.length).toBeLessThan(128);
  expect(page.partial).toBe(true);
  expect(JSON.stringify(page).length).toBeLessThanOrEqual(MAX_QUERY_ANSWER_CHARS);

  const next = await search("albatross", { limit: 128, offset: page.hits.length });
  const walked = [...page.hits, ...next.hits].map((hit) => hit.entry);

  expect(new Set(walked).size).toBe(walked.length);

  const small = await search("albatross", { limit: 5, offset: 0 });

  expect(small.hits).toHaveLength(5);
  expect(small.partial).toBeUndefined();
});

it("answers a time filter that is not a finite instant cleanly", async () => {
  await seedCorpus();

  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    expect(await search("pangolin", { since: value })).toMatchObject({
      hits: [],
      total: 0,
      error: expect.stringContaining("finite"),
    });
    expect(await search("pangolin", { until: value })).toMatchObject({
      hits: [],
      total: 0,
      error: expect.stringContaining("finite"),
    });
  }

  expect((await search("pangolin", { since: AT })).total).toBe(2);
});

it("breaks a rank tie by the newest part, then by the newest row", async () => {
                                                                                     
  await store(alpha, [
    part(1, "albatross note older", { entry: 1, at: AT }),
    part(2, "albatross note newer", { entry: 2, at: AT + 1 }),
  ]);

  expect((await search("albatross")).hits.map((hit) => hit.entry)).toEqual([2, 1]);

  await store(beta, [
    part(1, "albatross note first", { entry: 1 }),
    part(2, "albatross note second", { entry: 2 }),
  ]);

  expect((await search("albatross", { session: beta })).hits.map((hit) => hit.entry)).toEqual([
    2, 1,
  ]);
});

it("refuses a call with no argument, rather than failing on a missing field", async () => {
  // SAFETY: the call carries no argument at all; the boundary must refuse it, not throw a TypeError.
  const nothing = undefined as never;

  expect(await refusal(shard().push(nothing))).toMatch(/Invalid push \(session, after, parts\)/);
  expect(await refusal(shard().query(nothing))).toMatch(/Invalid query \(match, limit, offset\)/);
  expect(await refusal(shard().forget(nothing))).toMatch(/Invalid forget \(session\)/);

  expect(await store(alpha, [part(1, "albatross census")])).toEqual({ watermark: 1, stored: 1 });
});

it("refuses an object id that has no name", async () => {
  const nameless = env.SEARCH.get(env.SEARCH.newUniqueId());

  expect(await refusal(nameless.stats())).toMatch(/Not a search object/);
  expect(await refusal(nameless.push({ session: alpha, after: 0, parts: [part(1, "x")] }))).toMatch(
    /Not a search object/,
  );
  expect(await refusal(nameless.query({ match: "x", limit: 1, offset: 0 }))).toMatch(
    /Not a search object/,
  );
  expect(await refusal(nameless.forget({ session: alpha }))).toMatch(/Not a search object/);
});

it("returns at most 250 results per call and answers the page that would pass it short", async () => {
  const wave = Array.from({ length: MAX_PUSH_PARTS }, (_, index) =>
    part(index + 1, `albatross in wave ${index + 1}`),
  );

  for (let round = 0; round < 4; round += 1)
    await push({
      session: alpha,
      after: round * MAX_PUSH_PARTS,
      parts: wave.map((item, index) => ({ ...item, seq: round * MAX_PUSH_PARTS + index + 1 })),
    });

  const deepest = await search("albatross", { limit: MAX_QUERY_HITS, offset: 0 }, "search-0");

  expect(deepest.total).toBe(256);
  expect(deepest.partial).toBeUndefined();
  expect(deepest.hits).toHaveLength(MAX_QUERY_HITS);

  const past = await search("albatross", { limit: 100, offset: 200 });

  expect(past.total).toBe(256);
  expect(past.hits).toHaveLength(MAX_QUERY_HITS - 200);
  expect(past.partial).toBe(true);

  const beyond = await search("albatross", { limit: 10, offset: MAX_QUERY_HITS });

  expect(beyond).toMatchObject({ hits: [], total: 256, partial: true });

  expect(
    await refusal(shard().query({ match: "albatross", limit: MAX_QUERY_HITS + 1, offset: 0 })),
  ).toMatch(/Invalid query \(limit\)/);
});

it("answers a malformed expression cleanly instead of failing the call", async () => {
  await seedCorpus();

  const malformed = await search('albatross "colony');

  expect(malformed.quoted).toBe(true);
  expect(malformed.error).toBeUndefined();
  expect(malformed.hits.map((hit) => hit.session)).toEqual([alpha]);

  const star = await search("*");

  expect(star).toMatchObject({ hits: [], total: 0, quoted: true });
  expect(star.error).toBeUndefined();

  const unsearchable = await search("\u0000");

  expect(unsearchable).toMatchObject({ hits: [], total: 0 });
  expect(unsearchable.error).toContain("not valid FTS5 syntax");

  expect(await search("   ")).toMatchObject({ hits: [], total: 0, error: "match is required." });

  expect(await search("albatross", { session: "owner" })).toMatchObject({
    hits: [],
    total: 0,
    error: expect.stringContaining("public session id"),
  });
});

it("keeps counters that match what was pushed", async () => {
  await store(alpha, [part(1, "albatross one"), part(2, "albatross two")]);
  await store(beta, [part(1, "pangolin one")]);
  await push({ session: alpha, after: 2, parts: [part(3, "albatross three")] });

  const total = bytes("albatross one", "albatross two", "pangolin one", "albatross three");

  expect(await stats()).toEqual({
    schemaVersion: SEARCH_SCHEMA_VERSION,
    sessions: 2,
    rows: 4,
    textBytes: total,
  });

  expect(await sessionRows()).toEqual([
    {
      session: beta,
      watermark: 1,
      row_count: 1,
      byte_count: bytes("pangolin one"),
      updated_at: expect.any(Number),
    },
    {
      session: alpha,
      watermark: 3,
      row_count: 3,
      byte_count: bytes("albatross one", "albatross two", "albatross three"),
      updated_at: expect.any(Number),
    },
  ]);

  expect((await storedRows()).reduce((sum, row) => sum + bytes(row.text), 0)).toBe(total);
});

it("forgets one session, and leaves every other one and the counters right", async () => {
  await store(alpha, [part(1, "albatross one"), part(2, "albatross two")], {
    repository: "example-org/bird-survey",
    public: true,
  });
  await store(beta, [part(1, "pangolin one")]);

  expect(await forget(alpha)).toEqual({ removed: 2 });
  expect(await stats()).toEqual({
    schemaVersion: SEARCH_SCHEMA_VERSION,
    sessions: 1,
    rows: 1,
    textBytes: bytes("pangolin one"),
  });
  expect(await sessionRows()).toEqual([
    {
      session: beta,
      watermark: 1,
      row_count: 1,
      byte_count: bytes("pangolin one"),
      updated_at: expect.any(Number),
    },
  ]);

  expect((await search("albatross")).total).toBe(0);
  expect((await search("albatross", { session: alpha })).total).toBe(0);
  expect((await search("pangolin")).total).toBe(1);

  await integrityCheck();

  expect(await forget(alpha)).toEqual({ removed: 0 });
  expect(await stats()).toMatchObject({ sessions: 1, rows: 1 });

  expect(await store(alpha, [part(1, "albatross returns")])).toEqual({ watermark: 1, stored: 1 });
  expect(await stats()).toMatchObject({ sessions: 2, rows: 2 });
});

it("keeps two shards' rows apart", async () => {
  await store(alpha, [part(1, "albatross in the first shard")], {}, "search-a");
  await store(alpha, [part(1, "albatross in the second shard")], {}, "search-b");

  expect((await search("albatross", {}, "search-a")).hits.map((hit) => hit.snippet)).toEqual([
    "«albatross» in the first shard",
  ]);
  expect((await search("albatross", {}, "search-b")).hits.map((hit) => hit.snippet)).toEqual([
    "«albatross» in the second shard",
  ]);

  expect(await forget(alpha, "search-a")).toEqual({ removed: 1 });
  expect(await stats("search-a")).toMatchObject({ sessions: 0, rows: 0, textBytes: 0 });
  expect(await stats("search-b")).toMatchObject({
    sessions: 1,
    rows: 1,
    textBytes: bytes("albatross in the second shard"),
  });
});

it("ignores an unknown field and refuses a wrong type", async () => {
                                                                                           
  // SAFETY: the extra field is deliberately outside the contract; decoding drops it.
  const ahead = {
    session: alpha,
    after: 0,
    parts: [part(1, "albatross census")],
    shardHint: "search-9",
  } as never;

  expect(await push(ahead)).toEqual({ watermark: 1, stored: 1 });

  // SAFETY: the extra field is deliberately outside the query contract; decoding drops it.
  const explaining = { match: "albatross", limit: 10, offset: 0, explain: true } as never;

  expect(decodeQuery(await shard().query(explaining))).toMatchObject({ total: 1 });

  // SAFETY: parts must be an array; a string stands in to prove the boundary refuses it.
  const notParts = { session: alpha, after: 0, parts: "not parts" } as never;

  await expect(push(notParts)).rejects.toThrow(/Invalid push \(parts\)/);

  // SAFETY: a session is a string; a number stands in to prove the boundary refuses it.
  const numberedSession = { session: 7, after: 0, parts: [part(1, "x")] } as never;

  await expect(push(numberedSession)).rejects.toThrow(/Invalid push \(session\)/);

  // SAFETY: a role is one of four names; an unknown one stands in to prove the boundary refuses it.
  const unknownPartRole = {
    session: alpha,
    after: 0,
    parts: [{ ...part(1, "x"), role: "system" }],
  } as never;

  await expect(push(unknownPartRole)).rejects.toThrow(/Invalid push \(parts\)/);

  // SAFETY: a limit is a number; a string stands in to prove the boundary refuses it.
  const stringLimit = { match: "albatross", limit: "ten", offset: 0 } as never;

  expect(await refusal(shard().query(stringLimit))).toMatch(/Invalid query \(limit\)/);

  // SAFETY: a role filter is one of the four roles; an unknown one proves the boundary refuses it.
  const unknownRole = { match: "albatross", limit: 10, offset: 0, roles: ["system"] } as never;

  expect(await refusal(shard().query(unknownRole))).toMatch(/Invalid query \(roles\)/);

  expect(await stats()).toMatchObject({
    sessions: 1,
    rows: 1,
    textBytes: bytes("albatross census"),
  });
});

it("stores a session's repositories once, and filters by its primary one", async () => {
  await store(
    alpha,
    [
      part(1, "albatross census", { entry: 1, at: AT }),
      part(2, "albatross nests", { entry: 2, at: AT + 1_000 }),
    ],
    {
      repository: "example-org/bird-survey",
      repositories: ["example-org/bird-survey", "example-org/notes"],
      public: true,
    },
  );

  await store(beta, [part(1, "albatross policy", { at: AT })], {
    repositories: ["example-org/secret-app", "example-org/bird-survey"],
  });

  const meta = await sessionMeta();
  const row = (session: string) => meta.find((item) => item.session === session);

  expect(meta).toHaveLength(2);
  expect(row(alpha)).toMatchObject({
    session: alpha,
    primary_repository: "example-org/bird-survey",
    public: 1,
  });
  expect(JSON.parse(row(alpha)!.repositories)).toEqual([
    "example-org/bird-survey",
    "example-org/notes",
  ]);
  expect(row(beta)).toMatchObject({
    session: beta,
    primary_repository: "example-org/secret-app",
    public: 0,
  });

  expect((await search("albatross", { repository: "example-org/bird-survey" })).total).toBe(2);
  expect((await search("albatross", { repository: "EXAMPLE-ORG/Bird-Survey" })).total).toBe(2);
  expect((await search("albatross", { repository: "example-org/secret-app" })).total).toBe(1);

  expect((await search("albatross", { repository: "example-org/notes" })).total).toBe(0);
  expect(
    (await search("albatross", { repository: "example-org/bird-survey", publicOnly: true })).total,
  ).toBe(2);

  expect(
    (await storedRows())
      .filter((row) => row.session === alpha)
      .every((row) => row.repository === "example-org/bird-survey"),
  ).toBe(true);
});

it("takes the newest push's metadata, so a stale repository or public flag is corrected", async () => {
  await store(alpha, [part(1, "albatross one")], {
    repositories: ["example-org/app"],
    public: true,
  });

  expect((await search("albatross", { publicOnly: true })).total).toBe(1);

  await store(alpha, [part(2, "albatross two")], {
    repositories: ["example-org/app", "example-org/secret"],
    public: false,
  });

  expect((await search("albatross", { publicOnly: true })).total).toBe(0);
  expect((await search("albatross", { repository: "example-org/app" })).total).toBe(2);

  expect(
    await push({
      session: alpha,
      after: 2,
      repositories: ["example-org/other"],
      public: true,
      parts: [],
    }),
  ).toEqual({ watermark: 2, stored: 0 });

  const corrected = await search("albatross", { publicOnly: true });

  expect(corrected.total).toBe(2);
  expect(corrected.sessions).toEqual({ [alpha]: { repositories: ["example-org/other"] } });
  expect((await search("albatross", { repository: "example-org/app" })).total).toBe(0);
  expect((await search("albatross", { repository: "example-org/other" })).total).toBe(2);

  await store(alpha, [part(3, "albatross three")], { public: false });

  expect(await sessionMeta()).toEqual([
    {
      session: alpha,
      primary_repository: null,
      repositories: "[]",
      public: 0,
      updated_at: expect.any(Number),
    },
  ]);
  expect((await search("albatross", { repository: "example-org/other" })).total).toBe(0);
  expect((await search("albatross", { publicOnly: true })).total).toBe(0);
  expect((await search("albatross")).total).toBe(3);
});

it("never matches a filter for a session whose metadata was never pushed or is unknown", async () => {
                                                                     
  await store(gamma, [part(1, "albatross gamma")]);
                                                                                      
  await store(delta, [part(1, "albatross delta")], { repositories: [], public: true });
                                       
  await store(alpha, [part(1, "albatross alpha")], { repositories: ["   "], public: true });

  expect((await search("albatross")).total).toBe(3);
  expect((await search("albatross", { repository: "example-org/app" })).total).toBe(0);
  expect((await search("albatross", { publicOnly: true })).total).toBe(0);

  for (const session of [gamma, delta, alpha]) {
    expect((await search("albatross", { session, repository: "example-org/app" })).total).toBe(0);
    expect((await search("albatross", { session, publicOnly: true })).total).toBe(0);
    expect((await search("albatross", { session })).total).toBe(1);
  }

  const meta = await sessionMeta();

  expect(meta.map((row) => row.session).sort()).toEqual([alpha, delta].sort());
  expect(meta.every((row) => row.primary_repository === null && row.public === 0)).toBe(true);
});

it("carries metadata on a push with no parts, and forgets it with the session", async () => {
  await store(alpha, [part(1, "albatross one")], {
    repositories: ["example-org/app"],
    public: true,
  });

  expect(
    await push({
      session: beta,
      after: 0,
      repositories: ["example-org/secret-app"],
      public: false,
      parts: [],
    }),
  ).toEqual({ watermark: 0, stored: 0 });

  expect(await stats()).toMatchObject({ sessions: 1, rows: 1 });
  expect((await sessionMeta()).map((row) => row.session).sort()).toEqual([alpha, beta].sort());

  expect(await forget(alpha)).toEqual({ removed: 1 });
  expect((await search("albatross", { repository: "example-org/app" })).total).toBe(0);
  expect((await sessionMeta()).map((row) => row.session)).toEqual([beta]);

  expect(await forget(beta)).toEqual({ removed: 0 });
  expect(await sessionMeta()).toEqual([]);

  await store(alpha, [part(1, "albatross again")]);

  expect((await search("albatross", { repository: "example-org/app" })).total).toBe(0);
  expect((await search("albatross", { publicOnly: true })).total).toBe(0);
  expect((await search("albatross")).total).toBe(1);
});

it("echoes the filters it applied, so a caller can tell a narrowed page from an old shard's", async () => {
  await store(alpha, [part(1, "albatross one")], {
    repositories: ["example-org/app", "example-org/notes"],
    public: true,
  });
  await store(beta, [part(1, "albatross two")], {
    repositories: ["example-org/secret-app"],
    public: false,
  });

  const plain = await search("albatross");

  expect(plain).not.toHaveProperty("applied");
  expect(plain).not.toHaveProperty("sessions");

  const byRepository = await search("albatross", { repository: "EXAMPLE-ORG/App" });

  expect(byRepository.applied).toEqual({ repository: "example-org/app" });
  expect(byRepository.hits.map((hit) => hit.session)).toEqual([alpha]);
                                                                          
  expect(byRepository).not.toHaveProperty("sessions");

  const publicOnly = await search("albatross", { publicOnly: true, repository: "example-org/app" });

  expect(publicOnly.applied).toEqual({ repository: "example-org/app", publicOnly: true });
  expect(publicOnly.sessions).toEqual({
    [alpha]: { repositories: ["example-org/app", "example-org/notes"] },
  });

  expect(await search("nothingmatches", { publicOnly: true })).toMatchObject({
    hits: [],
    total: 0,
    applied: { publicOnly: true },
    sessions: {},
  });

  const notFiltered = await search("albatross", { publicOnly: false });

  expect(notFiltered).not.toHaveProperty("applied");
  expect(notFiltered.total).toBe(2);

  expect(await search("albatross", { repository: "   " })).not.toHaveProperty("applied");

  expect(filtersApplied({}, plain)).toBe(true);
  expect(filtersApplied({ repository: "EXAMPLE-ORG/App" }, byRepository)).toBe(true);
  expect(filtersApplied({ repository: "example-org/app", publicOnly: true }, publicOnly)).toBe(
    true,
  );
  expect(filtersApplied({ publicOnly: false }, plain)).toBe(true);
  expect(filtersApplied({ repository: "example-org/app" }, plain)).toBe(false);
  expect(filtersApplied({ publicOnly: true }, byRepository)).toBe(false);
  expect(
    filtersApplied({ repository: "example-org/app" }, { applied: { repository: "example-org/x" } }),
  ).toBe(false);
  const empty: SearchQueryAnswer = { hits: [], total: 0 };

  expect(filtersApplied({ publicOnly: true }, empty)).toBe(false);
});

it("bounds the public-only echo by the answer size, cutting hits and saying it was cut", async () => {

  const name = (session: number, index: number) =>
    `example-org/${session}${String(index).padStart(2, "0")}-${"x".repeat(178)}`;

  const sessions = [
    alpha,
    beta,
    gamma,
    delta,
    "k3n8m2v7q5x2",
    "k3n8m2v7q5x3",
    "k3n8m2v7q5x4",
    "k3n8m2v7q5x5",
  ];

  for (const [index, session] of sessions.entries())
    await store(session, [part(1, `albatross ${index}`)], {
      repositories: Array.from({ length: MAX_SESSION_REPOSITORIES }, (_, at) => name(index, at)),
      public: true,
    });

  const answer = await search("albatross", { publicOnly: true });
  const echoed = answer.sessions ?? {};

  expect(JSON.stringify(answer).length).toBeLessThanOrEqual(MAX_QUERY_ANSWER_CHARS);
  expect(answer.partial).toBe(true);
  expect(answer.hits.length).toBeGreaterThan(0);
  expect(answer.hits.length).toBeLessThan(sessions.length);
  expect(answer.total).toBe(sessions.length);

  expect(Object.keys(echoed).sort()).toEqual(answer.hits.map((hit) => hit.session).sort());

  for (const hit of answer.hits)
    expect(echoed[hit.session]?.repositories).toHaveLength(MAX_SESSION_REPOSITORIES);
});

it("upgrades a version-1 store in place: adds the metadata table, keeps every row, filters nothing it was not told", async () => {
  const name = "search-v1";
  const text = "albatross before the metadata";
  const byteCount = bytes(text);

  await runInDurableObject(shard(name), (_, state) => {
    const sql = state.storage.sql;

    sql.exec(`CREATE TABLE app_search_meta (key TEXT PRIMARY KEY, value TEXT)`);
    sql.exec(`INSERT INTO app_search_meta (key, value) VALUES ('schema-version', '1')`);
    sql.exec(
      `INSERT INTO app_search_meta (key, value) VALUES ('rows', '1'), ('text-bytes', '${byteCount}'), ('sessions', '1')`,
    );
    sql.exec(`CREATE TABLE app_search_text (
      id INTEGER PRIMARY KEY, session TEXT NOT NULL, entry INTEGER NOT NULL, seq INTEGER NOT NULL,
      role TEXT NOT NULL, kind TEXT NOT NULL, tool TEXT, at INTEGER, repository TEXT,
      public INTEGER NOT NULL, text TEXT NOT NULL, UNIQUE (session, seq))`);
    sql.exec(`CREATE VIRTUAL TABLE app_search_fts USING fts5(
      text, content = 'app_search_text', content_rowid = 'id', tokenize = 'porter unicode61')`);
    sql.exec(`CREATE TABLE app_search_session (
      session TEXT PRIMARY KEY, watermark INTEGER NOT NULL, row_count INTEGER NOT NULL,
      byte_count INTEGER NOT NULL, updated_at INTEGER NOT NULL)`);
    sql.exec(
      `INSERT INTO app_search_text (id, session, entry, seq, role, kind, tool, at, repository, public, text)
       VALUES (1, ?, 1, 1, 'user', 'text', NULL, NULL, 'example-org/app', 1, ?)`,
      alpha,
      text,
    );
    sql.exec(`INSERT INTO app_search_fts (rowid, text) VALUES (1, ?)`, text);
    sql.exec(
      `INSERT INTO app_search_session (session, watermark, row_count, byte_count, updated_at)
       VALUES (?, 1, 1, ?, 1)`,
      alpha,
      byteCount,
    );
  });

  expect(await stats(name)).toMatchObject({
    schemaVersion: SEARCH_SCHEMA_VERSION,
    sessions: 1,
    rows: 1,
    textBytes: byteCount,
  });
  expect((await storedRows(name))[0]).toMatchObject({
    text,
    repository: "example-org/app",
    public: 1,
  });

  expect((await search("albatross", {}, name)).total).toBe(1);
  expect((await search("albatross", { repository: "example-org/app" }, name)).total).toBe(0);
  expect((await search("albatross", { publicOnly: true }, name)).total).toBe(0);

  await push(
    {
      session: alpha,
      after: 1,
      repositories: ["example-org/app"],
      public: true,
      parts: [part(2, "albatross after the metadata", { entry: 2 })],
    },
    name,
  );

  expect((await search("albatross", { repository: "example-org/app" }, name)).total).toBe(2);
  expect((await search("albatross", { publicOnly: true }, name)).total).toBe(2);
  expect(await sessionMeta(name)).toHaveLength(1);
});

it("accepts a newer sender's metadata on a build that predates it, and reads an older shard's answer as unfiltered", async () => {

  const OlderPush = Schema.Struct({
    session: Schema.String,
    after: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    repository: Schema.optional(Schema.String.check(Schema.isMinLength(1))),
    public: Schema.optional(Schema.Boolean),
    parts: Schema.Array(
      Schema.Struct({
        seq: Schema.Int,
        entry: Schema.Int,
        role: Schema.String,
        kind: Schema.String,
        text: Schema.String,
      }),
    ),
  });

  const newer = {
    session: alpha,
    after: 0,
    repository: "example-org/app",
    repositories: ["example-org/app", "example-org/notes"],
    public: true,
    parts: [part(1, "albatross")],
  };

  expect(Schema.decodeUnknownSync(OlderPush)(newer)).not.toHaveProperty("repositories");
  expect(Schema.decodeUnknownSync(SearchPushInput)(newer).repositories).toEqual([
    "example-org/app",
    "example-org/notes",
  ]);

  const OlderQuery = Schema.Struct({
    match: Schema.String,
    limit: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    offset: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  });

  const filtered = {
    match: "albatross",
    repository: "example-org/app",
    publicOnly: true,
    limit: 10,
    offset: 0,
  };

  expect(Schema.decodeUnknownSync(OlderQuery)(filtered)).toEqual({
    match: "albatross",
    limit: 10,
    offset: 0,
  });

  const older: SearchQueryAnswer = { hits: [], total: 3 };

  expect(decodeQuery(older)).toEqual({ hits: [], total: 3 });
  expect(filtersApplied(filtered, older)).toBe(false);

  await store(alpha, [part(1, "albatross one")], {
    repositories: ["example-org/app"],
    public: true,
  });
  await store(beta, [part(1, "albatross two")], { repositories: ["example-org/secret-app"] });

  const narrowed = await search("albatross", { repository: "example-org/app" });

  expect(filtersApplied(filtered, narrowed)).toBe(false);
  expect(filtersApplied({ repository: "example-org/app" }, narrowed)).toBe(true);
});

it("refuses metadata it could not store whole, and stores an accepted list once", async () => {
  const full = Array.from(
    { length: MAX_SESSION_REPOSITORIES },
    (_, index) => `example-org/repo-${index}`,
  );

  await expect(
    push({
      session: alpha,
      after: 0,
      repositories: [...full, "example-org/one-too-many"],
      parts: [part(1, "albatross")],
    }),
  ).rejects.toThrow(/Invalid push \(repositories\)/);

  await expect(
    push({ session: alpha, after: 0, repositories: [""], parts: [part(1, "albatross")] }),
  ).rejects.toThrow(/Invalid push \(repositories\)/);

  await expect(
    push({
      session: alpha,
      after: 0,
      repositories: [`example-org/${"x".repeat(200)}`],
      parts: [part(1, "albatross")],
    }),
  ).rejects.toThrow(/Invalid push \(repositories\)/);

  expect(await stats()).toMatchObject({ sessions: 0, rows: 0, textBytes: 0 });
  expect(await storedRows()).toEqual([]);
  expect(await sessionMeta()).toEqual([]);

  expect(
    await push({
      session: alpha,
      after: 0,
      repositories: [...full.slice(0, MAX_SESSION_REPOSITORIES - 1), full[0]!.toUpperCase()],
      public: true,
      parts: [part(1, "albatross")],
    }),
  ).toEqual({ watermark: 1, stored: 1 });

  // SAFETY: the push above stored this shard's names as a JSON array of strings; anything else
  // would have failed the push's own schema.
  const stored = JSON.parse((await sessionMeta())[0]!.repositories) as string[];

  expect(stored).toHaveLength(MAX_SESSION_REPOSITORIES - 1);
  expect(stored[0]).toBe("example-org/repo-0");
});
