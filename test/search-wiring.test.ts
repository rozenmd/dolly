import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ConversationId } from "@earendil-works/pi-durable";
import { TranscriptSearch } from "../src/transcript-search";
import { SEARCH_SHARD_CURRENT_KEY } from "../src/search-assignment";
import { remoteFactsKey, type SessionFacts } from "../src/session-facts";
import { mintObjectSessionId, sessionObjectName, type PublicSessionId } from "../src/session-id";
import { SNIPPET_WITHHELD } from "../src/transcript-index";
import type { SearchParts } from "../src/search-shard";
import { selfQuery, type SelfQueryRequest } from "../src/self-query";
import { mockFetch } from "./titles";
import { headers, signIn } from "./session";

/**
 * The `owner` half of session search: supplying `search_sessions`'s `homedSearch` provider
 * (self-query.ts) so a session that lives in its own object is searchable too (search-wiring.ts).
 *
 * Real Durable Objects, real storage and real RPC throughout: `owner` is the real object, the
 * search objects are real `TranscriptSearch` instances with real SQLite and FTS, the session rows
 * are real `remote-facts:` records, and the secrets are written through the real credential store.
 * What is fake is only what a test must fake: the model (nothing here runs a turn), and the search
 * objects' own methods in the tests that make one fail, time out or answer an older shape.
 *
 * The counting tests are the point of the first and last of them: a deployment with no session in
 * its own object must pay exactly what it paid on main — no key read, no statement, no RPC — and a
 * deployment with `n` search objects must pay exactly one key read, `n` query RPCs and at most
 * `PARTS_READS_PER_QUERY` parts RPCs, and nothing else.
 */

const owner = () => env.AGENT.getByName("owner");

/** The repository-read cap a public-only query is bounded by (agent.ts's constant). */
const LIVE_VISIBILITY_LOOKUPS = 20;

/**
 * The two methods a merged query makes an RPC to. They are patched on the class's prototype, not on
 * an instance: one patch serves every search object, and it is the same method the stub calls.
 */
const spyOnQuery = () => vi.spyOn(TranscriptSearch.prototype, "query");
const spyOnParts = () => vi.spyOn(TranscriptSearch.prototype, "parts");

let queries: ReturnType<typeof spyOnQuery>;
let reads: ReturnType<typeof spyOnParts>;

/** A secret the tests push text with before it is configured: the "configured since" case. */
const LATER_SECRET = `later-configured-${"b".repeat(24)}`;

/** A credential the caller's searches are redacted against from the start. */
const EARLIER_SECRET = `earlier-configured-${"c".repeat(24)}`;

/** A connected ChatGPT account, so `owner` can create the web session that does the searching. */
const ACCESS = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

beforeEach(async () => {
  await reset();
  await signIn();
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("credential:openai", {
      type: "oauth",
      access: ACCESS,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    }),
  );
  // Any model request fails the test: nothing here runs a turn, so a request is a bug in it.
  mockFetch(() => {
    throw new Error("no model request expected");
  });
  queries = spyOnQuery();
  reads = spyOnParts();
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

/** A session in its own object: an id `owner` could have minted, and a row only it decides. */
function factsFor(
  id: PublicSessionId,
  title: string,
  repository = "example-org/app",
): SessionFacts {
  const now = Date.now();

  return {
    publicId: id,
    seq: 1,
    row: { id, model: "gpt-6-sol", title, repository, updatedAt: now },
    running: false,
    at: now,
  };
}

/**
 * What a real creation of a session in its own object leaves in `owner`: the home, the flag the
 * gate reads, and the row its object pushed. The flag is also set in memory, which is exactly what
 * a creation does (`homesRecorded`), so the next request sees a deployment with a session homed.
 */
async function home(id: PublicSessionId, facts = factsFor(id, "A session in its own object")) {
  await runInDurableObject(owner(), async (agent, state) => {
    agent["homesRecorded"] = true;
    await state.storage.put({
      "homes:any": true,
      [`home:${id}`]: sessionObjectName(id),
      [remoteFactsKey(id)]: facts,
    });
  });
}

/** How many numbered search objects exist: `search-shard:current`, as a creation writes it. */
async function objects(n: number) {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(SEARCH_SHARD_CURRENT_KEY, { n }),
  );
}

/** One session's parts, pushed to a search object as its own object's feed would. */
async function push(
  name: string,
  session: PublicSessionId,
  texts: readonly { entry: number; text: string }[],
) {
  await env.SEARCH.getByName(name).push({
    session,
    after: 0,
    repository: "example-org/app",
    parts: texts.map(({ entry, text }, index) => ({
      seq: index + 1,
      entry,
      role: "user" as const,
      kind: "text" as const,
      at: Date.now(),
      text,
    })),
  });
}

/** A session started from the web app, as `owner` holds one: the only caller that may read others. */
async function webCaller(): Promise<ConversationId> {
  const created = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });

  if (!created.ok)
    throw new Error(`create failed ${created.status} ${await created.clone().text()}`);
  expect(created.ok).toBe(true);

  const { id } = await created.json<{ id: string }>();

  const conversation = await runInDurableObject(owner(), (_, state) =>
    state.storage.get<number>(`session:${id}`),
  );

  expect(conversation).toBeDefined();

  // SAFETY: a web creation writes this alias as its conversation id, which is what it is.
  return conversation as ConversationId;
}

/** The keys one `get` call read: the batched array of keys, or the single key. */
function getKeys(call: readonly unknown[]): string[] {
  const [first] = call;

  return Array.isArray(first) ? first.map(String) : [String(first)];
}

/** A `search_sessions` answer, as these tests read it. */
const Answer = Schema.Struct({
  ok: Schema.Boolean,
  error: Schema.optional(Schema.String),
  total: Schema.optional(Schema.Number),
  partial: Schema.optional(Schema.Literal(true)),
  hits: Schema.optional(
    Schema.Array(
      Schema.Struct({
        session: Schema.String,
        title: Schema.String,
        repository: Schema.NullOr(Schema.String),
        kind: Schema.String,
        entry: Schema.Number,
        role: Schema.String,
        snippet: Schema.String,
      }),
    ),
  ),
});

type Answer = typeof Answer.Type;

/** What one search cost `owner` and its search objects, counted rather than assumed. */
type Counts = {
  get: number;
  list: number;
  statements: number;
  /** Reads of `search-shard:current`, the one key a merged query adds. */
  shardKey: number;
  query: number;
  parts: number;
  /** The harness reads and commits the answer's row lookups make (`snapshot`/`commit`). */
  snapshot: number;
  commit: number;
};

/**
 * Run one `dolly` search through `owner`'s real deps, counting everything it costs. `merged: false`
 * hands `selfQuery` the same deps with the provider removed, which is exactly the object `main`
 * served: the baseline a merged query is measured against.
 */
async function search(request: SelfQueryRequest, caller: ConversationId, merged = true) {
  return runInDurableObject(owner(), async (agent, state) => {
    const spies = {
      get: vi.spyOn(state.storage, "get"),
      list: vi.spyOn(state.storage, "list"),
      snapshot: vi.spyOn(agent["harness"], "snapshot"),
      commit: vi.spyOn(agent["harness"], "commit"),
    };

    const statements = () =>
      agent["rows"].snapshot().keys.reduce((sum, key) => sum + key.statements, 0);

    const started = {
      statements: statements(),
      query: queries.mock.calls.length,
      parts: reads.mock.calls.length,
    };

    const deps = agent["selfQueryDeps"](caller);

    const reply = Schema.decodeUnknownSync(Answer)(
      merged
        ? await selfQuery(request, deps)
        : await selfQuery(request, { ...deps, homedSearch: undefined }),
    );

    const counts: Counts = {
      get: spies.get.mock.calls.length,
      list: spies.list.mock.calls.length,
      statements: statements() - started.statements,
      shardKey: spies.get.mock.calls
        .flatMap((call) => getKeys(call))
        .filter((key) => key === SEARCH_SHARD_CURRENT_KEY).length,
      query: queries.mock.calls.length - started.query,
      parts: reads.mock.calls.length - started.parts,
      snapshot: spies.snapshot.mock.calls.length,
      commit: spies.commit.mock.calls.length,
    };

    for (const spy of Object.values(spies)) spy.mockRestore();

    return { reply, counts };
  });
}

const hitsOf = (answer: Answer) => answer.hits ?? [];

/**
 * What one `search_sessions` costs `owner` on a deployment with nothing homed: measured once by
 * printing the counters, then pinned so that any work added to the path changes a number.
 */
const MEASURED_NOTHING_HOMED: Counts = {
  get: 28,
  list: 3,
  statements: 100,
  shardKey: 0,
  query: 0,
  parts: 0,
  snapshot: 22,
  commit: 11,
};

/** One hit as a search object answers it: the fields a page carries, and its part's key. */
function hit(session: string, seq: number, snippet: string) {
  return {
    session,
    seq,
    entry: seq,
    role: "user" as const,
    time: Date.now(),
    snippet,
    rank: -1,
  };
}

it("makes no call and reads no key while nothing homed exists", async () => {
  const caller = await webCaller();

  // The gate itself: no session lives in its own object, so no provider is handed over at all.
  await runInDurableObject(owner(), (agent) => {
    expect("homedSearch" in agent["selfQueryDeps"](caller)).toBe(false);
  });

  const { reply, counts } = await search({ action: "search_sessions", query: "needle" }, caller);

  expect(reply.ok).toBe(true);
  // The numbers a search costs on a deployment with no session in its own object: no read of the
  // shard key, no call to one, and nothing about the provider anywhere in it. They are asserted
  // exactly, so any work added to this path shows up as a changed number rather than as a shape.
  expect(counts).toEqual({
    get: MEASURED_NOTHING_HOMED.get,
    list: MEASURED_NOTHING_HOMED.list,
    statements: MEASURED_NOTHING_HOMED.statements,
    shardKey: 0,
    query: 0,
    parts: 0,
    snapshot: MEASURED_NOTHING_HOMED.snapshot,
    commit: MEASURED_NOTHING_HOMED.commit,
  });
});

it("adds one key read, n query RPCs and one parts RPC per session, and nothing else", async () => {
  const caller = await webCaller();

  const first = mintObjectSessionId();
  const second = mintObjectSessionId();

  await objects(2);
  await home(first);
  await home(second);
  await push("search-1", first, [{ entry: 7, text: "a needle in the first object" }]);
  await push("search-2", second, [{ entry: 9, text: "a needle in the second object" }]);

  // Warm: the first search of a fresh object creates the local index's tables, which is not a cost
  // of a merged query either way. Both runs below then answer the same fixture, so their difference
  // is exactly what supplying the provider costs.
  await search({ action: "search_sessions", query: "needle" }, caller);

  const withoutProvider = await search(
    { action: "search_sessions", query: "needle" },
    caller,
    false,
  );

  const withProvider = await search({ action: "search_sessions", query: "needle" }, caller, true);

  expect(withProvider.reply.ok).toBe(true);
  expect(hitsOf(withProvider.reply)).toHaveLength(2);
  // The provider's whole cost: one read of `search-shard:current`, one query per object, one parts
  // read per session with a hit. No added statement, no list, no other key of `owner`'s.
  expect(withProvider.counts.shardKey - withoutProvider.counts.shardKey).toBe(1);
  expect(withProvider.counts.get - withoutProvider.counts.get).toBe(1);
  expect(withProvider.counts.list - withoutProvider.counts.list).toBe(0);
  expect(withProvider.counts.statements - withoutProvider.counts.statements).toBe(0);
  expect(withProvider.counts.query - withoutProvider.counts.query).toBe(2);
  expect(withProvider.counts.parts - withoutProvider.counts.parts).toBe(2);
});

it("serves a homed session's hit with owner's own row, and its snippet once the part is checked", async () => {
  const caller = await webCaller();
  const id = mintObjectSessionId();

  await objects(1);
  await home(id, factsFor(id, "Notes from a homed session", "example-org/dolly"));
  await push("search-1", id, [{ entry: 12, text: "the needle is here" }]);

  const { reply } = await search({ action: "search_sessions", query: "needle" }, caller);
  const [hit] = hitsOf(reply);

  expect(hit).toMatchObject({
    session: id,
    title: "Notes from a homed session",
    repository: "example-org/dolly",
    entry: 12,
    role: "user",
  });
  expect(hit?.snippet).toContain("needle");
  expect(hit?.snippet).not.toBe(SNIPPET_WITHHELD);
});

it("drops a hit for a session owner lists no row for, silently", async () => {
  const caller = await webCaller();
  const known = mintObjectSessionId();
  const unknown = mintObjectSessionId();

  await objects(1);
  await home(known);
  await push("search-1", known, [{ entry: 3, text: "a needle for a listed session" }]);
  await push("search-1", unknown, [{ entry: 5, text: "a needle for nobody" }]);

  const { reply } = await search({ action: "search_sessions", query: "needle" }, caller);
  const sessions = hitsOf(reply).map((hit) => hit.session);

  expect(sessions).toEqual([known]);

  // The dropped hit is still inside the total the object counted, so the source cannot claim that
  // total: it reports `partial` and says nothing else about the drop — no count, which would answer
  // a question about a session `owner` does not list.
  const [source] = await sources({ query: "needle" });

  expect(source?.hits.map((hit) => hit.session)).toEqual([known]);
  expect(source?.total).toBe(2);
  expect(source?.partial).toBe(true);
  expect(reply.partial).toBe(true);
});

it("returns nothing and asks nothing for a caller that may not read sessions", async () => {
  const id = mintObjectSessionId();

  await objects(1);
  await home(id);
  await push("search-1", id, [{ entry: 3, text: "a needle" }]);

  // A conversation this object does not host: `canReadSessions` refuses it, before any RPC. The
  // number is the type's own (a conversation id is a decimal integer), and no conversation has it.
  // SAFETY: `ConversationId` is a decimal integer, which this literal is.
  const stranger = 987_654 as ConversationId;

  const { reply, counts } = await search({ action: "search_sessions", query: "needle" }, stranger);

  expect(reply.ok).toBe(false);
  expect(reply.error).toContain("only available to sessions started from the Dolly web app");
  expect(counts.query).toBe(0);
  expect(counts.shardKey).toBe(0);
});

it("serves every hit of a session whose row owner has, and withholds one it cannot check", async () => {
  const caller = await webCaller();
  const id = mintObjectSessionId();

  await objects(1);
  await home(id);
  await push("search-1", id, [
    { entry: 1, text: "the first needle" },
    { entry: 2, text: "the second needle" },
  ]);

  // The second part never answers: a `parts` read that carries one of two, cut short.
  reads.mockResolvedValueOnce({ parts: [{ seq: 1, text: "the first needle" }], partial: true });

  const { reply } = await search({ action: "search_sessions", query: "needle" }, caller);
  const hits = hitsOf(reply);
  const snippet = (entry: number) => hits.find((hit) => hit.entry === entry)?.snippet;

  expect(hits).toHaveLength(2);
  expect(snippet(1)).toContain("first");
  expect(snippet(1)).not.toBe(SNIPPET_WITHHELD);
  expect(snippet(2)).toBe(SNIPPET_WITHHELD);
});

it("withholds a snippet when the object has no parts method (an older search object)", async () => {
  const caller = await webCaller();
  const id = mintObjectSessionId();

  await objects(1);
  await home(id);
  await push("search-1", id, [{ entry: 4, text: "a needle" }]);

  // What a search object built before `parts` does to the call: the RPC is not answered at all.
  reads.mockImplementationOnce(() => {
    throw new Error("The Durable Object does not implement the method 'parts'");
  });

  const { reply } = await search({ action: "search_sessions", query: "needle" }, caller);
  const [hit] = hitsOf(reply);

  // The match is real, so the hit is kept: only its text may not be shown.
  expect(hit?.session).toBe(id);
  expect(hit?.snippet).toBe(SNIPPET_WITHHELD);
});

it("withholds a snippet whose text holds a secret configured after it was pushed", async () => {
  const caller = await webCaller();
  const id = mintObjectSessionId();

  await runInDurableObject(owner(), (agent) =>
    Effect.runPromise(
      agent["credentials"].put("anthropic", { type: "api_key", key: EARLIER_SECRET }),
    ),
  );

  await objects(1);
  await home(id);
  await push("search-1", id, [
    { entry: 1, text: "a needle with nothing secret in it" },
    { entry: 2, text: `a needle with ${LATER_SECRET} in it` },
  ]);

  const snippetsOf = (answer: Answer) => {
    const hits = hitsOf(answer);

    return (entry: number) => hits.find((hit) => hit.entry === entry)?.snippet;
  };

  const before = snippetsOf(
    (await search({ action: "search_sessions", query: "needle" }, caller)).reply,
  );

  // Nothing is configured yet, so nothing is hidden: the pushed text was clean when it was pushed.
  expect(before(1)).not.toBe(SNIPPET_WITHHELD);
  expect(before(2)).not.toBe(SNIPPET_WITHHELD);

  // The secret is configured now: a fresh write through the credential store, which is what drops
  // owner's in-memory list.
  await runInDurableObject(owner(), (agent) =>
    Effect.runPromise(
      agent["credentials"].put("anthropic", { type: "api_key", key: LATER_SECRET }),
    ),
  );

  const after = snippetsOf(
    (await search({ action: "search_sessions", query: "needle" }, caller)).reply,
  );

  // The part whose text holds the newly configured secret is withheld; the clean one is still shown.
  expect(after(1)).not.toBe(SNIPPET_WITHHELD);
  expect(after(2)).toBe(SNIPPET_WITHHELD);
  // Nothing the search object was sent carries a secret.
  expect(JSON.stringify(queries.mock.calls)).not.toContain(LATER_SECRET);
  expect(JSON.stringify(reads.mock.calls)).not.toContain(LATER_SECRET);
});

it("contributes nothing from an object that fails, times out or answers a malformed value", async () => {
  const caller = await webCaller();
  const id = mintObjectSessionId();
  const other = mintObjectSessionId();

  await objects(2);
  await home(id);
  await home(other);
  await push("search-1", id, [{ entry: 3, text: "a needle here" }]);
  await push("search-2", other, [{ entry: 4, text: "a needle there" }]);

  // `search-1` is asked first, so each of these replaces exactly its answer: a malformed value, a
  // clean error, and a call that never settles. The other object answers for real every time.
  // SAFETY: a page whose `hits` is not an array is exactly the malformed answer this test is about,
  // and the wire schema is what refuses it.
  const malformedAnswer = { hits: "not a page", total: 0 } as never;

  queries.mockResolvedValueOnce(malformedAnswer);

  const malformed = await search({ action: "search_sessions", query: "needle" }, caller);

  expect(malformed.reply.ok).toBe(true);
  // The object that could answer still does, and the answer says it is short.
  expect(hitsOf(malformed.reply).map((hit) => hit.session)).toEqual([other]);
  expect(malformed.reply.partial).toBe(true);

  queries.mockResolvedValueOnce({ hits: [], total: 0, error: "the expression is not valid FTS5" });

  const errored = await search({ action: "search_sessions", query: "needle" }, caller);

  expect(hitsOf(errored.reply).map((hit) => hit.session)).toEqual([other]);
  expect(errored.reply.partial).toBe(true);

  queries.mockImplementationOnce(() => new Promise(() => {}));

  const stuck = await search({ action: "search_sessions", query: "needle" }, caller);

  expect(stuck.reply.ok).toBe(true);
  expect(hitsOf(stuck.reply).map((hit) => hit.session)).toEqual([other]);
  expect(stuck.reply.partial).toBe(true);
}, 20_000);

it("asks every object for a public-only request, and serves only what it can prove", async () => {
  const caller = await webCaller();
  const proved = mintObjectSessionId();
  const unproven = mintObjectSessionId();
  const privateRow = mintObjectSessionId();

  await objects(2);
  await home(proved, factsFor(proved, "Public notes", "example-org/public"));
  await home(unproven, factsFor(unproven, "Unproven notes", "example-org/public"));
  await home(privateRow, factsFor(privateRow, "Private notes", "example-org/secret"));
  await push("search-1", proved, [{ entry: 3, text: "a public needle" }]);
  await push("search-1", privateRow, [{ entry: 5, text: "a private needle" }]);

  // The objects are asked with `publicOnly`, and each answer says which filter it applied.
  queries
    // `search-1` applied it, and echoes the session's names as a public-only page must.
    .mockResolvedValueOnce({
      hits: [hit(proved, 3, "a public needle"), hit(privateRow, 5, "a private needle")],
      total: 2,
      applied: { publicOnly: true },
      sessions: {
        [proved]: { repositories: ["example-org/public"] },
        [privateRow]: { repositories: ["example-org/public"] },
      },
    })
    // `search-2` is an older object: it ignored the filter, so none of its hits may be served.
    .mockResolvedValueOnce({
      hits: [hit(unproven, 7, "an unproven needle")],
      total: 1,
    });
  reads.mockResolvedValue({ parts: [] });

  // GitHub's live answer now: the public repository is public, the private one is not. The cached
  // list says every one is public, which must not be enough to certify anything.
  await runInDurableObject(owner(), (agent) => {
    agent["repositoryVisibilities"] = async (names: readonly string[]) =>
      Object.fromEntries(names.map((name) => [name, "public"]));
    agent["publicWriteContext"] = async (repository: string) =>
      repository === "example-org/public"
        ? { public: true as const, repositories: [] }
        : { public: false as const };
  });

  const { reply, counts } = await search(
    { action: "search_sessions", query: "needle", visibility: "public" },
    caller,
  );

  expect(reply.ok).toBe(true);
  // Both objects were asked, with the filter named.
  expect(counts.query).toBe(2);
  expect(JSON.stringify(queries.mock.calls)).toContain('"publicOnly":true');
  // One hit is proved public; the row whose repository is private now is dropped even though its
  // object echoed the filter, and the older object's unfiltered page contributes nothing.
  expect(hitsOf(reply).map((hit) => hit.session)).toEqual([proved]);
  expect(reply.partial).toBe(true);
});

it("drops a hit when a repository name the answer lists is private now", async () => {
  const caller = await webCaller();
  const id = mintObjectSessionId();

  await objects(1);
  await home(id, factsFor(id, "Notes", "example-org/public"));
  await push("search-1", id, [{ entry: 3, text: "a public needle" }]);

  queries.mockResolvedValueOnce({
    hits: [hit(id, 3, "a public needle")],
    total: 1,
    applied: { publicOnly: true },
    // The primary is public; a repository attached since the row was pushed is not.
    sessions: { [id]: { repositories: ["example-org/public", "example-org/secret"] } },
  });
  reads.mockResolvedValue({ parts: [] });

  await runInDurableObject(owner(), (agent) => {
    agent["publicWriteContext"] = async (repository: string) =>
      repository === "example-org/public"
        ? { public: true as const, repositories: [] }
        : { public: false as const };
  });

  const { reply } = await search(
    { action: "search_sessions", query: "needle", visibility: "public" },
    caller,
  );

  expect(hitsOf(reply)).toEqual([]);
});

it("serves a repository-filtered hit only when owner's own row agrees", async () => {
  const caller = await webCaller();
  const inside = mintObjectSessionId();
  const outside = mintObjectSessionId();

  await objects(1);
  await home(inside, factsFor(inside, "Inside", "example-org/wanted"));
  await home(outside, factsFor(outside, "Outside", "example-org/other"));
  await push("search-1", inside, [{ entry: 3, text: "a wanted needle" }]);
  await push("search-1", outside, [{ entry: 5, text: "another wanted needle" }]);

  // An older object: it applied neither the repository filter nor anything else.
  queries.mockResolvedValueOnce({
    hits: [hit(inside, 3, "a wanted needle"), hit(outside, 5, "another wanted needle")],
    total: 2,
  });
  reads.mockResolvedValue({ parts: [] });

  const { reply } = await search(
    { action: "search_sessions", query: "needle", repository: "example-org/wanted" },
    caller,
  );

  expect(hitsOf(reply).map((hit) => hit.session)).toEqual([inside]);
  // SAFETY: the request named the repository, so the merged hit carries the row's own.
  expect(hitsOf(reply)[0]?.repository).toBe("example-org/wanted");
});

it("serves an older object's page in today's shape, and ignores a field it does not know", async () => {
  const caller = await webCaller();
  const id = mintObjectSessionId();

  await objects(1);
  await home(id);

  // An object built before today's fields: the answer today's shape asks for, plus one this build
  // has never heard of, which must be ignored rather than refused.
  // SAFETY: the extra fields are what an answer this build cannot fully know looks like; the wire
  // schema ignores them, which is the property under test.
  const older = {
    hits: [
      {
        session: id,
        seq: 1,
        entry: 21,
        role: "assistant",
        time: Date.now(),
        snippet: "…a needle…",
        rank: -1.5,
        somethingNew: { later: true },
      },
    ],
    total: 1,
    laterField: "ignored",
  } as never;

  queries.mockResolvedValueOnce(older);
  reads.mockResolvedValueOnce({ parts: [{ seq: 1, text: "a needle in the text" }] });

  const { reply } = await search({ action: "search_sessions", query: "needle" }, caller);
  const [hit] = hitsOf(reply);

  expect(hit).toMatchObject({ session: id, entry: 21, role: "assistant" });
  expect(hit?.snippet).toBe("…a needle…");
});

/**
 * The metadata a batch carries beside its parts (`feedMetadata`, agent.ts): every repository the
 * session's text can come from, primary first, and `public` only when GitHub says all of them are
 * public now. The workspace document and GitHub's answer are stubbed because this reads two things
 * only a live checkout and a live GitHub connection provide; nothing else about the helper is.
 */
/**
 * The workspace document `feedMetadata` reads: the repository names of each of its checkouts, which
 * is all of a real one it touches. A live checkout's other fields are not part of this.
 */
function workspaceDocument(repositories: readonly string[]) {
  // SAFETY: `feedMetadata` reads `config.repository` and `attached[].repository` and nothing else of
  // a workspace state, so these fields are the whole document as far as it is concerned.
  return {
    config: repositories.length ? { repository: repositories[0], ref: "main" } : null,
    attached: repositories
      .slice(1)
      .map((repository) => ({ repository, ref: "main", networkHosts: [], branch: "b" })),
  } as never;
}

/**
 * One session object's `feedMetadata` calls, in order, with the visibility read counted: the point
 * of the cache is that many passes inside the window cost one read.
 */
async function feedMetadataPasses(
  names: readonly (readonly string[])[],
  visibility: Readonly<Record<string, string>> | undefined,
) {
  return runInDurableObject(owner(), async (agent) => {
    let reads = 0;
    const answers: { repositories: string[]; public: boolean }[] = [];

    // SAFETY: this object hosts no session, so nothing else reads the adoption record. The kept
    // answer starts empty: an instance keeps it between passes, which is the behaviour under test.
    agent["adopted"] = { conversation: 1 } as never;
    agent["feedMetadataSeen"] = undefined;

    agent["repositoryVisibility"] = async () => {
      reads += 1;

      // SAFETY: GitHub's answer for these names is exactly what `repositoryVisibility` returns: a
      // record of visibilities, empty when it cannot say.
      return (visibility ?? {}) as never;
    };

    for (const repositories of names) {
      agent["harness"].snapshot = async () => workspaceDocument(repositories);

      answers.push(await agent["feedMetadata"]());
    }

    return { answers, reads };
  });
}

async function feedMetadata(
  repositories: readonly string[] | undefined,
  visibility: Readonly<Record<string, string>> | undefined,
) {
  return runInDurableObject(owner(), async (agent) => {
    // SAFETY: this object hosts no session, so nothing else reads the adoption record: the helper
    // takes the conversation from it and nothing more.
    agent["adopted"] = { conversation: 1 } as never;

    // SAFETY: the document below is the two fields `feedMetadata` reads of a workspace state (its
    // checkouts' repository names); the rest of the state is what a live checkout would add.
    agent["harness"].snapshot = (async () =>
      repositories === undefined
        ? undefined
        : {
            config: repositories.length ? { repository: repositories[0], ref: "main" } : null,
            attached: repositories
              .slice(1)
              .map((repository) => ({ repository, ref: "main", networkHosts: [], branch: "b" })),
          }) as never;

    // SAFETY: GitHub's answer for those names is exactly what `repositoryVisibility` returns: a
    // record of visibilities, empty when it cannot say.
    agent["repositoryVisibility"] = async () => (visibility ?? {}) as never;

    return agent["feedMetadata"]();
  });
}

it("calls a batch public only when every repository it names is public now", async () => {
  const allPublic = await feedMetadata(["example-org/one", "example-org/two"], {
    "example-org/one": "public",
    "example-org/two": "public",
  });

  expect(allPublic).toEqual({
    repositories: ["example-org/one", "example-org/two"],
    public: true,
  });

  // The primary is public; a repository it attached is not.
  expect(
    await feedMetadata(["example-org/public", "example-org/secret"], {
      "example-org/public": "public",
      "example-org/secret": "private",
    }),
  ).toEqual({ repositories: ["example-org/public", "example-org/secret"], public: false });
});

it("never calls a batch public when the primary is private, unknown or unreadable", async () => {
  const cases = [
    // A private primary checkout.
    { visibility: { "example-org/app": "private" } },
    // GitHub does not answer for it, which is not public.
    { visibility: { "example-org/app": "unknown" } },
    // The visibility read failed: `repositoryVisibility` answers an empty map.
    { visibility: undefined },
  ];

  for (const { visibility } of cases)
    expect(await feedMetadata(["example-org/app"], visibility)).toEqual({
      repositories: ["example-org/app"],
      public: false,
    });

  // No checkout at all names nothing and is never public.
  expect(await feedMetadata([], {})).toEqual({ repositories: [], public: false });
  expect(await feedMetadata(undefined, {})).toEqual({ repositories: [], public: false });
});

/**
 * The dep's own contract with `search_sessions`: what each source says it applied, and a total that
 * is never overstated. Called directly, because that is the boundary the merge trusts.
 */
async function sources(
  filter: { query: string; repository?: string; publicOnly?: true },
  depth = 10,
) {
  return runInDurableObject(owner(), async (agent) => {
    const rows = await agent["sessions"]();

    return agent["homedSearch"](
      { roles: ["user", "assistant", "tool", "compaction"], depth, ...filter },
      rows,
    );
  });
}

it("never asks an object for a repository filter, and decides it from owner's row", async () => {
  const inside = mintObjectSessionId();
  const outside = mintObjectSessionId();

  await objects(1);
  await home(inside, factsFor(inside, "Inside", "example-org/wanted"));
  await home(outside, factsFor(outside, "Outside", "example-org/other"));

  // The page carries a hit whose row is elsewhere, and one the row agrees with.
  queries.mockResolvedValueOnce({
    hits: [hit(inside, 1, "inside"), hit(outside, 2, "outside")],
    total: 2,
    applied: { repository: "example-org/wanted" },
  });
  reads.mockResolvedValue({ parts: [] });

  const [source] = await sources({ query: "needle", repository: "example-org/wanted" });

  // The request never named the repository: a shard narrowing on its own metadata would hide a
  // session the row says is in it, which no answer could even report.
  expect(JSON.stringify(queries.mock.calls)).not.toContain('"repository"');
  // The row that disagreed is gone, and nothing claims the filter was applied: `total` is a floor.
  expect(source?.hits.map((hit) => hit.session)).toEqual([inside]);
  expect(source?.applied).toBeUndefined();
});

it("checks every hit of a session-scoped query on one object, however deep the page", async () => {
  const id = mintObjectSessionId();

  await objects(1);
  await home(id);

  // 250 parts (the deepest page a search object answers) in ONE session, pushed as its feed would:
  // 64 parts a push, each continuing the last.
  for (let start = 0; start < 250; start += 64) {
    const size = Math.min(64, 250 - start);

    await env.SEARCH.getByName("search-1").push({
      session: id,
      after: start,
      repository: "example-org/app",
      parts: Array.from({ length: size }, (_, index) => ({
        seq: start + index + 1,
        entry: start + index + 1,
        role: "user" as const,
        kind: "text" as const,
        at: Date.now(),
        text: `part ${start + index + 1} mentions the needle`,
      })),
    });
  }

  const [source] = await sources({ query: "needle" }, 250);

  // Everything the object answered was checked: 250 parts is four `parts` calls of 64.
  expect(source?.hits.length).toBeGreaterThan(64);
  expect(source?.hits.every((hit) => hit.snippet !== SNIPPET_WITHHELD)).toBe(true);
  expect(reads.mock.calls.length).toBeLessThanOrEqual(4);
  expect(reads.mock.calls.length).toBeGreaterThan(1);
}, 20_000);

it("withholds every snippet past the bound, and shows none it did not read", async () => {
  const sessions = Array.from({ length: 10 }, () => mintObjectSessionId());

  await objects(1);

  for (const [index, id] of sessions.entries()) {
    await home(id, factsFor(id, `Session ${index}`));
    await push("search-1", id, [{ entry: index + 1, text: "a needle in this session" }]);
  }

  // Ten sessions in one object's page: the bound is eight calls, one session each.
  const [source] = await sources({ query: "needle" });
  const withheld = (source?.hits ?? []).filter((hit) => hit.snippet === SNIPPET_WITHHELD);
  const shown = (source?.hits ?? []).filter((hit) => hit.snippet !== SNIPPET_WITHHELD);

  expect(source?.hits).toHaveLength(10);
  expect(reads.mock.calls.length).toBe(8);
  expect(shown).toHaveLength(8);
  expect(withheld).toHaveLength(2);

  // The parts each call asked for, by session and sequence: what was really read back.
  const read = new Set(
    reads.mock.calls.flatMap((call) => {
      const [value] = call;

      // SAFETY: the spy wraps the real method, so its first argument is the `SearchParts` the
      // provider built.
      const parts = value as SearchParts | undefined;

      return (parts?.seqs ?? []).map((seq) => `${parts?.session}:${seq}`);
    }),
  );

  const wasRead = (hit: { session: string; seq?: number }) =>
    hit.seq !== undefined && read.has(`${hit.session}:${hit.seq}`);

  // Every shown snippet is one whose part was read back, and the two the bound left out are not.
  expect(shown.every(wasRead)).toBe(true);
  expect(withheld.every((hit) => !wasRead(hit))).toBe(true);
}, 20_000);

it("asks for visibility once inside the window, and again when the names or the window move", async () => {
  const visibility = { "example-org/one": "public", "example-org/two": "public" };

  // Three passes with rows inside thirty minutes: one lookup, and the same answer three times.
  const steady = await feedMetadataPasses(
    [["example-org/one"], ["example-org/one"], ["example-org/one"]],
    visibility,
  );

  expect(steady.reads).toBe(1);
  expect(steady.answers).toEqual([
    { repositories: ["example-org/one"], public: true },
    { repositories: ["example-org/one"], public: true },
    { repositories: ["example-org/one"], public: true },
  ]);

  // A repository attached since the last read recomputes BEFORE that push: its text must never be
  // pushed as public once, so the pass that first sees the private name already answers false.
  const attached = await feedMetadataPasses(
    [["example-org/one"], ["example-org/one", "example-org/two"]],
    { "example-org/one": "public", "example-org/two": "private" },
  );

  expect(attached.reads).toBe(2);
  expect(attached.answers).toEqual([
    { repositories: ["example-org/one"], public: true },
    { repositories: ["example-org/one", "example-org/two"], public: false },
  ]);
});

it("recomputes a kept answer once its window has passed, and never before", async () => {
  const { answers, reads } = await runInDurableObject(owner(), async (agent) => {
    let reads = 0;

    // SAFETY: this object hosts no session, so nothing else reads the adoption record.
    agent["adopted"] = { conversation: 1 } as never;

    agent["harness"].snapshot = async () => workspaceDocument(["example-org/one"]);

    agent["repositoryVisibility"] = async () => {
      reads += 1;

      // SAFETY: a visibility record for the name is exactly what the read returns.
      return { "example-org/one": "public" } as never;
    };

    const answers = [await agent["feedMetadata"]()];

    // The kept answer moves back past its window: the next pass reads again.
    // SAFETY: a pass above has just stored the kept answer.
    const kept = agent["feedMetadataSeen"]!;

    kept.at -= 31 * 60_000;
    answers.push(await agent["feedMetadata"]());

    return { answers, reads };
  });

  expect(reads).toBe(2);
  expect(answers.map((answer) => answer.public)).toEqual([true, true]);
});

it("drops a public-only hit when the fresh visibility read fails, or the cap leaves it unread", async () => {
  const caller = await webCaller();
  const failed = mintObjectSessionId();

  await objects(1);
  await home(failed, factsFor(failed, "Notes", "example-org/one"));
  await push("search-1", failed, [{ entry: 3, text: "a public needle" }]);

  queries.mockResolvedValue({
    hits: [hit(failed, 3, "a public needle")],
    total: 1,
    applied: { publicOnly: true },
    sessions: { [failed]: { repositories: ["example-org/one"] } },
  });
  reads.mockResolvedValue({ parts: [] });

  // The cached list answers public; the live read throws, so nothing can be proven.
  await runInDurableObject(owner(), (agent) => {
    agent["repositoryVisibilities"] = async (names: readonly string[]) =>
      Object.fromEntries(names.map((name) => [name, "public"]));
    agent["publicWriteContext"] = async () => {
      throw new Error("GitHub is unreachable");
    };
  });

  const unread = await search(
    { action: "search_sessions", query: "needle", visibility: "public" },
    caller,
  );

  expect(hitsOf(unread.reply)).toEqual([]);

  // More names than the cap: the session whose name falls past it is never certified.
  const many = Array.from({ length: LIVE_VISIBILITY_LOOKUPS + 1 }, () => mintObjectSessionId());

  const lookups: string[] = [];

  await runInDurableObject(owner(), async (agent, state) => {
    agent["homesRecorded"] = true;

    for (const id of many)
      await state.storage.put({
        "homes:any": true,
        [remoteFactsKey(id)]: factsFor(id, "Notes", `example-org/need-${id}`),
      });

    agent["publicWriteContext"] = async (repository: string) => {
      lookups.push(repository);

      return { public: true as const, repositories: [] };
    };
  });

  queries.mockResolvedValue({
    hits: many.map((id, index) => hit(id, index + 1, "a public needle")),
    total: many.length,
    applied: { publicOnly: true },
    sessions: Object.fromEntries(
      many.map((id) => [id, { repositories: [`example-org/need-${id}`] }]),
    ),
  });

  const [source] = await sources({ query: "needle", publicOnly: true }, 250);

  // At most the cap in live reads, and no more hits than it could prove.
  expect(lookups.length).toBeLessThanOrEqual(LIVE_VISIBILITY_LOOKUPS);
  expect(source?.hits.length).toBeLessThan(many.length);
  expect(source?.partial).toBe(true);
}, 20_000);

it("finds a session indexed before metadata existed through a repository filter", async () => {
  const caller = await webCaller();
  const old = mintObjectSessionId();

  await objects(1);
  await home(old, factsFor(old, "Old notes", "example-org/wanted"));

  // Pushed the way the feed on main pushed: parts only, no repositories and no public flag.
  await env.SEARCH.getByName("search-1").push({
    session: old,
    after: 0,
    parts: [
      {
        seq: 1,
        entry: 4,
        role: "user" as const,
        kind: "text" as const,
        at: Date.now(),
        text: "a needle from before the metadata",
      },
    ],
  });

  const { reply } = await search(
    { action: "search_sessions", query: "needle", repository: "example-org/wanted" },
    caller,
  );

  // The object was never asked to narrow, so the session it indexed without metadata is still found
  // and `owner`'s row is what decides the filter.
  expect(JSON.stringify(queries.mock.calls)).not.toContain('"repository"');
  expect(hitsOf(reply).map((hit) => hit.session)).toEqual([old]);
  // Nothing claims the filter was applied, so the total is a floor and the answer says so.
  expect(reply.partial).toBe(true);
});
