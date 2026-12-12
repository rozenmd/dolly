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

const owner = () => env.AGENT.getByName("owner");

const LIVE_VISIBILITY_LOOKUPS = 20;

const spyOnQuery = () => vi.spyOn(TranscriptSearch.prototype, "query");
const spyOnParts = () => vi.spyOn(TranscriptSearch.prototype, "parts");

let queries: ReturnType<typeof spyOnQuery>;
let reads: ReturnType<typeof spyOnParts>;

const LATER_SECRET = `later-configured-${"b".repeat(24)}`;

const EARLIER_SECRET = `earlier-configured-${"c".repeat(24)}`;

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

async function objects(n: number) {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(SEARCH_SHARD_CURRENT_KEY, { n }),
  );
}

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

function getKeys(call: readonly unknown[]): string[] {
  const [first] = call;

  return Array.isArray(first) ? first.map(String) : [String(first)];
}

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

type Counts = {
  get: number;
  list: number;
  statements: number;
                                                                          
  shardKey: number;
  query: number;
  parts: number;
                                                                                           
  snapshot: number;
  commit: number;
};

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

  await runInDurableObject(owner(), (agent) => {
    expect("homedSearch" in agent["selfQueryDeps"](caller)).toBe(false);
  });

  const { reply, counts } = await search({ action: "search_sessions", query: "needle" }, caller);

  expect(reply.ok).toBe(true);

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

  await search({ action: "search_sessions", query: "needle" }, caller);

  const withoutProvider = await search(
    { action: "search_sessions", query: "needle" },
    caller,
    false,
  );

  const withProvider = await search({ action: "search_sessions", query: "needle" }, caller, true);

  expect(withProvider.reply.ok).toBe(true);
  expect(hitsOf(withProvider.reply)).toHaveLength(2);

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

  reads.mockImplementationOnce(() => {
    throw new Error("The Durable Object does not implement the method 'parts'");
  });

  const { reply } = await search({ action: "search_sessions", query: "needle" }, caller);
  const [hit] = hitsOf(reply);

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

  expect(before(1)).not.toBe(SNIPPET_WITHHELD);
  expect(before(2)).not.toBe(SNIPPET_WITHHELD);

  await runInDurableObject(owner(), (agent) =>
    Effect.runPromise(
      agent["credentials"].put("anthropic", { type: "api_key", key: LATER_SECRET }),
    ),
  );

  const after = snippetsOf(
    (await search({ action: "search_sessions", query: "needle" }, caller)).reply,
  );

  expect(after(1)).not.toBe(SNIPPET_WITHHELD);
  expect(after(2)).toBe(SNIPPET_WITHHELD);
                                                         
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

  // SAFETY: a page whose `hits` is not an array is exactly the malformed answer this test is about,
  // and the wire schema is what refuses it.
  const malformedAnswer = { hits: "not a page", total: 0 } as never;

  queries.mockResolvedValueOnce(malformedAnswer);

  const malformed = await search({ action: "search_sessions", query: "needle" }, caller);

  expect(malformed.reply.ok).toBe(true);
                                                                              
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

  queries
                                                                                        
    .mockResolvedValueOnce({
      hits: [hit(proved, 3, "a public needle"), hit(privateRow, 5, "a private needle")],
      total: 2,
      applied: { publicOnly: true },
      sessions: {
        [proved]: { repositories: ["example-org/public"] },
        [privateRow]: { repositories: ["example-org/public"] },
      },
    })
                                                                                               
    .mockResolvedValueOnce({
      hits: [hit(unproven, 7, "an unproven needle")],
      total: 1,
    });
  reads.mockResolvedValue({ parts: [] });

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
                                                    
  expect(counts.query).toBe(2);
  expect(JSON.stringify(queries.mock.calls)).toContain('"publicOnly":true');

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

  expect(
    await feedMetadata(["example-org/public", "example-org/secret"], {
      "example-org/public": "public",
      "example-org/secret": "private",
    }),
  ).toEqual({ repositories: ["example-org/public", "example-org/secret"], public: false });
});

it("never calls a batch public when the primary is private, unknown or unreadable", async () => {
  const cases = [
                                  
    { visibility: { "example-org/app": "private" } },
                                                          
    { visibility: { "example-org/app": "unknown" } },
                                                                               
    { visibility: undefined },
  ];

  for (const { visibility } of cases)
    expect(await feedMetadata(["example-org/app"], visibility)).toEqual({
      repositories: ["example-org/app"],
      public: false,
    });

  expect(await feedMetadata([], {})).toEqual({ repositories: [], public: false });
  expect(await feedMetadata(undefined, {})).toEqual({ repositories: [], public: false });
});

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

  queries.mockResolvedValueOnce({
    hits: [hit(inside, 1, "inside"), hit(outside, 2, "outside")],
    total: 2,
    applied: { repository: "example-org/wanted" },
  });
  reads.mockResolvedValue({ parts: [] });

  const [source] = await sources({ query: "needle", repository: "example-org/wanted" });

  expect(JSON.stringify(queries.mock.calls)).not.toContain('"repository"');
                                                                                                   
  expect(source?.hits.map((hit) => hit.session)).toEqual([inside]);
  expect(source?.applied).toBeUndefined();
});

it("checks every hit of a session-scoped query on one object, however deep the page", async () => {
  const id = mintObjectSessionId();

  await objects(1);
  await home(id);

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

  const [source] = await sources({ query: "needle" });
  const withheld = (source?.hits ?? []).filter((hit) => hit.snippet === SNIPPET_WITHHELD);
  const shown = (source?.hits ?? []).filter((hit) => hit.snippet !== SNIPPET_WITHHELD);

  expect(source?.hits).toHaveLength(10);
  expect(reads.mock.calls.length).toBe(8);
  expect(shown).toHaveLength(8);
  expect(withheld).toHaveLength(2);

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

  expect(shown.every(wasRead)).toBe(true);
  expect(withheld.every((hit) => !wasRead(hit))).toBe(true);
}, 20_000);

it("asks for visibility once inside the window, and again when the names or the window move", async () => {
  const visibility = { "example-org/one": "public", "example-org/two": "public" };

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

  expect(lookups.length).toBeLessThanOrEqual(LIVE_VISIBILITY_LOOKUPS);
  expect(source?.hits.length).toBeLessThan(many.length);
  expect(source?.partial).toBe(true);
}, 20_000);

it("finds a session indexed before metadata existed through a repository filter", async () => {
  const caller = await webCaller();
  const old = mintObjectSessionId();

  await objects(1);
  await home(old, factsFor(old, "Old notes", "example-org/wanted"));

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

  expect(JSON.stringify(queries.mock.calls)).not.toContain('"repository"');
  expect(hitsOf(reply).map((hit) => hit.session)).toEqual([old]);
                                                                                           
  expect(reply.partial).toBe(true);
});
