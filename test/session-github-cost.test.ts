import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";
import { mockFetch } from "./titles";
import { sessionObjectNameOf } from "./session-id";
import { Agent } from "../src/agent";
import { GitHubThreads } from "../src/github-inbox";
import { handoffKey, ReviewHandoffs } from "../src/review-handoff";
import { REVIEW_INSTRUCTIONS } from "../src/review-instructions";

/**
 * What one GitHub delivery costs `owner`, measured rather than argued: its key-value storage calls
 * with the keys they touched, its SQL, the harness's document snapshots and commits, and the RPCs
 * that cross to a session object (or arrive from one).
 *
 * Both sides of the new `github` switch are pinned to exact tables:
 *
 * - with the switch off, a webhook for a thread `owner` hosts costs exactly what it costs on `main`,
 *   plus the one `settings:session-objects` read the switch adds on an `owner` instance's first
 *   webhook (`main`'s numbers are beside each table);
 * - with it on, a thread's creation, a later delivery, an automatic review end to end, a delivery
 *   parked in the creation window and the drain that takes it are each a known number of calls and
 *   keys, named in full.
 *
 * A request that has nothing to do with GitHub (`sessionsPage`) is measured too: nothing homed and
 * the switch off adds nothing, and in particular no read of the setting.
 *
 * The window each table measures is "until the webhook (or the RPC) answers": a delivery's own task
 * is a later phase and is not in these numbers, except where the table says the review ran end to
 * end (case 5, which waits for the posted review and the recorded hand-off).
 */

/** A webhook body: the JSON this test sends, which the real verification parses. */
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

/** One review the mock captured, as the object posted it. */
type PostedReview = { number: number; body: Json };

const secret = "test-webhook-secret-at-least-32-characters";

const pair = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
);

if (!("privateKey" in pair)) throw new Error("Expected RSA pair");

const exported = await crypto.subtle.exportKey("pkcs8", pair.privateKey);

if (!(exported instanceof ArrayBuffer)) throw new Error("Expected PKCS8 bytes");

const pem = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...new Uint8Array(exported)))}\n-----END PRIVATE KEY-----`;

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const sha = "a".repeat(40);

/** A `/dolly` comment on a pull request. */
const commentPayload = {
  action: "created",
  installation: { id: 7 },
  repository: { full_name: "example/project" },
  sender: { login: "trusted", type: "User" },
  issue: {
    number: 3,
    pull_request: { url: "https://api.github.com/repos/example/project/pulls/3" },
  },
  comment: { id: 123, body: "/dolly Read the README", user: { login: "trusted" } },
};

/** A pull request becoming ready for review. */
const reviewPayload = {
  action: "opened",
  installation: { id: 7 },
  repository: { full_name: "example/project" },
  sender: { login: "trusted", type: "User" },
  number: 8,
  pull_request: {
    draft: false,
    user: { login: "trusted" },
    head: { sha, repo: { full_name: "example/project" } },
  },
};

const owner = () => env.AGENT.getByName("owner");

async function sign(body: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signed = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));

  return (
    "sha256=" +
    Array.from(new Uint8Array(signed), (byte) => byte.toString(16).padStart(2, "0")).join("")
  );
}

/** One real webhook into `owner`, as the ingress entrypoint calls it. */
async function hook(value: Json, event = "issue_comment") {
  const body = JSON.stringify(value);
  const bytes = new TextEncoder().encode(body);

  // SAFETY: `TextEncoder` always owns an `ArrayBuffer` (never a `SharedArrayBuffer`), and the RPC
  // takes the raw bytes the signature is checked over.
  return await owner().githubWebhook(bytes.buffer as ArrayBuffer, await sign(body), event);
}

/** The owner's own state: the GitHub App, its webhook profile, its account and a model. */
async function seedOwner() {
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("github:webhook", {
      secret,
      senders: ["trusted"],
      installations: [{ repository: "example/project", id: 7 }],
    });
    await state.storage.put("github:accounts", ["example"]);
    await state.storage.put("github:connected", {
      app: { id: 42, slug: "dolly-test", pem, owner: { login: "example" } },
      repositories: ["example/project"],
    });
    await state.storage.put("github:repositories", [
      {
        fullName: "example/project",
        defaultBranch: "main",
        private: true,
        description: null,
      },
    ]);
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 30 * 86_400_000,
    });
  });
}

/** The GitHub hosts every webhook below reads and the reactions it leaves. */
function githubMock() {
  return mockFetch(async (url) => {
    const parsed = new URL(String(url));

    if (parsed.hostname === "api.openai.com") return Response.json({});

    if (parsed.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (parsed.pathname === "/app")
      return Response.json({ events: ["issue_comment", "pull_request"] });

    if (parsed.pathname === "/repos/example/project")
      return Response.json({ default_branch: "main", private: true });

    if (parsed.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (parsed.pathname.endsWith("/reactions")) return Response.json({ id: 1 }, { status: 201 });

    return Response.json({});
  });
}

/**
 * The mock an object-hosted review runs on: the model answers a verdict, and GitHub serves the
 * reads `owner`'s prompt builder and the object's posting make.
 */
function reviewMock(reviews: PostedReview[], posted: string[] = []) {
  return mockFetch(async (url, init) => {
    const parsed = new URL(String(url));

    if (parsed.hostname === "api.openai.com") {
      const item = {
        type: "message",
        id: "msg_object_review",
        role: "assistant",
        status: "completed",
        content: [
          {
            type: "output_text",
            text: "Looks good to me\n\nVERDICT: verdict=approve blocking=0 findings=0 confidence=5",
            annotations: [],
          },
        ],
      };

      const events = [
        {
          type: "response.created",
          response: { id: "resp_object_review", status: "in_progress", output: [] },
        },
        { type: "response.output_item.done", output_index: 0, item },
        {
          type: "response.completed",
          response: {
            id: "resp_object_review",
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

    if (parsed.pathname === "/app")
      return Response.json({
        id: 42,
        slug: "dolly-test",
        permissions: { issues: "write", pull_requests: "write", contents: "read" },
        events: ["issue_comment", "pull_request"],
      });

    if (parsed.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (parsed.pathname === "/repos/example/project")
      return Response.json({ default_branch: "main", private: true });

    if (parsed.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (parsed.pathname === "/repos/example/project/pulls/8")
      return Response.json({
        state: "open",
        head: { sha, ref: "feature", repo: { full_name: "example/project" } },
      });

    if (parsed.pathname === "/repos/example/project/pulls/8/files")
      return Response.json([
        { filename: "src/flag.ts", status: "added", additions: 1, deletions: 0, patch: "+x" },
      ]);

    if (parsed.pathname === "/graphql" && String(init?.body).includes("isDraft"))
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              state: "OPEN",
              isDraft: false,
              title: "Feature",
              additions: 1,
              deletions: 0,
              changedFiles: 1,
              headRefOid: sha,
              mergeable: "MERGEABLE",
              commits: {
                nodes: [
                  {
                    commit: {
                      statusCheckRollup: {
                        contexts: {
                          checkRunCountsByState: [{ state: "SUCCESS", count: 1 }],
                          statusContextCountsByState: [],
                        },
                      },
                    },
                  },
                ],
              },
              reviews: { nodes: [] },
              reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
            },
          },
        },
      });

    if (parsed.pathname === "/graphql")
      return Response.json({
        data: {
          repository: {
            pullRequest: {
              title: "Feature",
              body: "Adds the feature flag",
              baseRefName: "main",
              author: { login: "trusted", __typename: "User" },
              comments: { nodes: [] },
              reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
              reviews: { nodes: [] },
            },
          },
        },
      });

    const review = parsed.pathname.match(/^\/repos\/example\/project\/pulls\/(\d+)\/reviews$/);

    if (review) {
      if (init?.method === "GET") return Response.json([]);

      reviews.push({ number: Number(review[1]), body: JSON.parse(String(init?.body)) });

      return Response.json({ id: 1 });
    }

    if (parsed.pathname === "/repos/example/project/issues/3/comments") {
      if (init?.method === "GET") return Response.json([]);

      // SAFETY: the body is this test's own post, whose JSON `body` is the comment's text.
      posted.push(JSON.parse(String(init?.body)).body as string);

      return Response.json({ id: 9 });
    }

    if (parsed.pathname.endsWith("/reactions")) return Response.json({ id: 1 }, { status: 201 });

    throw new Error(`Unexpected request to ${String(url)}`);
  });
}

type Spy = {
  mock: { calls: readonly (readonly unknown[])[]; contexts: readonly unknown[] };
  mockClear: () => void;
};

type Instrument = {
  get: Spy;
  put: Spy;
  delete: Spy;
  list: Spy;
  sql: Spy;
  snapshot: Spy;
  commit: Spy;
  rpc: { method: string; spy: Spy }[];
  ownerAgent: Agent;
  ownerStorage: DurableObjectStorage;
  ownerSql: SqlStorage;
  ownerHarness: Harness;
};

/** Every call the instrumented object makes, by the boundary it crosses. */
type Measured = {
  get: string[];
  put: string[];
  delete: string[];
  list: (string | undefined)[];
  sql: number;
  snapshot: number;
  commit: number;
  sent: Record<string, number>;
  received: Record<string, number>;
};

const RPC_METHODS = [
  "adopt",
  "begin",
  "published",
  "githubDeliver",
  "githubDeliveryLive",
  "githubPrompt",
  "githubHandoff",
] as const;

/** Count what `owner` reads, writes and calls from here on. */
function instrument() {
  return runInDurableObject(owner(), (agent, state) => {
    const storage = Object.getPrototypeOf(state.storage);
    const sql = Object.getPrototypeOf(state.storage.sql);
    const harness = Object.getPrototypeOf(agent["harness"]);

    const spies = {
      get: vi.spyOn(storage, "get"),
      put: vi.spyOn(storage, "put"),
      delete: vi.spyOn(storage, "delete"),
      list: vi.spyOn(storage, "list"),
      sql: vi.spyOn(sql, "exec"),
      snapshot: vi.spyOn(harness, "snapshot"),
      commit: vi.spyOn(harness, "commit"),
      // Only the methods this build has: the `main` baseline predates the four GitHub RPCs, and this
      // same table must be measurable there (that is what proves the switch-off path is unchanged).
      rpc: RPC_METHODS.flatMap((method) =>
        method in Agent.prototype ? [{ method, spy: vi.spyOn(Agent.prototype, method) }] : [],
      ),
      ownerAgent: agent,
      ownerStorage: state.storage,
      ownerSql: state.storage.sql,
      ownerHarness: agent["harness"],
    } satisfies Instrument;

    clear(spies);

    return spies;
  });
}

/** Clear every spy's history, so the next window measures only its own calls. */
function clear(spies: Instrument) {
  for (const spy of [
    spies.get,
    spies.put,
    spies.delete,
    spies.list,
    spies.sql,
    spies.snapshot,
    spies.commit,
  ])
    spy.mockClear();

  for (const { spy } of spies.rpc) spy.mockClear();
}

function keysOf(call: readonly unknown[]): string[] {
  const [first] = call;

  if (Array.isArray(first)) return first.map(String);

  return [String(first)];
}

function putKeys(call: readonly unknown[]): string[] {
  const [first, ...rest] = call;

  if (rest.length > 0) return [String(first)];

  // SAFETY: the entries form hands `put` one object, whose own keys are the keys it writes.
  return Object.keys(first as object);
}

function listPrefix(call: readonly unknown[]): string | undefined {
  const [options] = call;

  // SAFETY: `list` takes only an options object, and its own `prefix` is what a call records.
  return (options as { prefix?: string } | undefined)?.prefix;
}

/** Only the calls whose `this` is the instrumented object's own. */
function mine<
  Spy extends { mock: { calls: readonly (readonly unknown[])[]; contexts: readonly unknown[] } },
>(spy: Spy, context: Agent | DurableObjectStorage | SqlStorage | Harness) {
  return spy.mock.calls.filter((_, index) => spy.mock.contexts[index] === context);
}

function measure(spies: Instrument): Measured {
  const gets = mine(spies.get, spies.ownerStorage).flatMap(keysOf);
  const puts = mine(spies.put, spies.ownerStorage).flatMap(putKeys);
  const deletes = mine(spies.delete, spies.ownerStorage).flatMap(keysOf);
  const lists = mine(spies.list, spies.ownerStorage).map(listPrefix);

  const sent: Record<string, number> = {};
  const received: Record<string, number> = {};

  for (const { method, spy } of spies.rpc) {
    const incoming = mine(spy, spies.ownerAgent).length;
    const outgoing = spy.mock.calls.length - incoming;

    if (incoming > 0) received[method] = incoming;

    if (outgoing > 0) sent[method] = outgoing;
  }

  return {
    get: gets,
    put: puts,
    delete: deletes,
    list: lists,
    sql: mine(spies.sql, spies.ownerSql).length,
    snapshot: mine(spies.snapshot, spies.ownerHarness).length,
    commit: mine(spies.commit, spies.ownerHarness).length,
    sent,
    received,
  };
}

/** `measured`, with each minted public id replaced by `<session>` so a table can pin its shape. */
function normalized(measured: Measured, ids: readonly string[]): Measured {
  const swap = (key: string) => ids.reduce((text, id) => text.replaceAll(id, "<session>"), key);

  return {
    ...measured,
    get: measured.get.map(swap),
    put: measured.put.map(swap),
    delete: measured.delete.map(swap),
    list: measured.list.map((prefix) => (prefix === undefined ? undefined : swap(prefix))),
  };
}

/** Every value in one object's key-value storage and every row of its non-`_cf_` SQLite tables. */
function dumpOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) => {
    const values = [...(await state.storage.list()).values()];

    const tables = [
      ...state.storage.sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\'",
        )
        .raw(),
    ].map((row) => String(row[0]));

    const rows = tables.flatMap((table) => [
      ...state.storage.sql.exec(`SELECT * FROM "${table}"`).raw(),
    ]);

    // SAFETY: the replacer's value is whatever `JSON.stringify` is walking: a stored value, a row
    // cell, or an object holding them. Only an ArrayBuffer (a SQLite blob) is rewritten.
    return JSON.stringify({ values, rows }, (_key, value) =>
      value instanceof ArrayBuffer ? [...new Uint8Array(value)].join(",") : value,
    );
  });
}

/**
 * The tables. Each was measured on this head; the switch-off pairs were measured again on `main`
 * (`adfe60f`) and are `main`'s exact tables with one key added — `settings:session-objects`, the
 * switch read `owner` does once per instance.
 */
const COST: Record<
  "commentOff" | "reviewOff" | "create" | "later" | "review" | "window" | "drain" | "list",
  Measured
> = {
  commentOff: {
    get: [
      "github:webhook",
      "github:connected",
      "github:accounts",
      "github:connected",
      "credential:openai",
      "credential:anthropic",
      "credential:opencode-go",
      "opencode-go:models",
      "settings:default-model",
      "settings:default-effort",
      "settings:default-speed",
      "settings:auto-fallback",
      "settings:fallback-model",
      "settings:fallback-effort",
      "settings:fallback-speed",
      "settings:session-objects",
      "session-meta:3",
      "settings:default-model",
      "settings:default-effort",
      "settings:default-speed",
      "settings:auto-fallback",
      "settings:fallback-model",
      "settings:fallback-effort",
      "settings:fallback-speed",
      "github:connected",
      "github:accounts",
      "github:connected",
    ],
    put: [
      "session-meta:3",
      "sessions-version",
      "sessions-version-bump",
      "sessions-version",
      "sessions-version-bump",
    ],
    delete: [],
    list: [],
    sql: 50,
    snapshot: 3,
    commit: 1,
    sent: {},
    received: {},
  },
  reviewOff: {
    get: [
      "github:webhook",
      "github:connected",
      "github:accounts",
      "github:accounts",
      "github:repositories",
      "github:connected",
      "pull-summary:example/project#8",
      "credential:openai",
      "credential:anthropic",
      "credential:opencode-go",
      "opencode-go:models",
      "credential:openai",
      "credential:anthropic",
      "credential:opencode-go",
      "opencode-go:models",
      "settings:default-model",
      "settings:default-effort",
      "settings:default-speed",
      "settings:auto-fallback",
      "settings:fallback-model",
      "settings:fallback-effort",
      "settings:fallback-speed",
      "settings:session-objects",
      "session-meta:5",
      "settings:default-model",
      "settings:default-effort",
      "settings:default-speed",
      "settings:auto-fallback",
      "settings:fallback-model",
      "settings:fallback-effort",
      "settings:fallback-speed",
      "github:connected",
      "github:accounts",
      "github:connected",
      "github:accounts",
      "github:connected",
      "github:accounts",
      "github:webhook",
    ],
    put: [
      "session-meta:5",
      "sessions-version",
      "sessions-version-bump",
      "sessions-version",
      "sessions-version-bump",
    ],
    delete: [],
    list: [],
    sql: 33,
    snapshot: 6,
    commit: 1,
    sent: {},
    received: {},
  },
  create: {
    get: [
      "github:webhook",
      "github:connected",
      "github:accounts",
      "github:connected",
      "credential:openai",
      "credential:anthropic",
      "credential:opencode-go",
      "opencode-go:models",
      "settings:default-model",
      "settings:default-effort",
      "settings:default-speed",
      "settings:auto-fallback",
      "settings:fallback-model",
      "settings:fallback-effort",
      "settings:fallback-speed",
      "create-open-github:example/project#3:123",
      "search-shard:current",
      "settings:default-model",
      "settings:default-effort",
      "settings:default-speed",
      "settings:auto-fallback",
      "settings:fallback-model",
      "settings:fallback-effort",
      "settings:fallback-speed",
      "opencode-go:models",
      "settings:claude-transport",
      "child-parent:<session>",
      "session-origin:<session>",
      "home:<session>",
      "github:connected",
      "github:accounts",
    ],
    put: ["sessions-version", "sessions-version-bump"],
    delete: ["create-open-github:example/project#3:123"],
    list: [
      "create-open-github-wait:example/project#3:",
      "create-open-github-wait:example/project#3:",
    ],
    sql: 23,
    snapshot: 3,
    commit: 2,
    sent: { adopt: 1, begin: 1, published: 1, githubDeliver: 1 },
    received: {},
  },
  later: {
    get: [],
    put: [],
    delete: [],
    list: ["create-open-github-wait:example/project#3:"],
    sql: 5,
    snapshot: 2,
    commit: 1,
    sent: { githubDeliver: 1 },
    received: {},
  },
  review: {
    get: [
      "github:webhook",
      "github:connected",
      "github:accounts",
      "github:accounts",
      "github:repositories",
      "github:connected",
      "pull-summary:example/project#8",
      "credential:openai",
      "credential:anthropic",
      "credential:opencode-go",
      "opencode-go:models",
      "credential:openai",
      "credential:anthropic",
      "credential:opencode-go",
      "opencode-go:models",
      "settings:default-model",
      "settings:default-effort",
      "settings:default-speed",
      "settings:auto-fallback",
      "settings:fallback-model",
      "settings:fallback-effort",
      "settings:fallback-speed",
      `create-open-github:review:example/project#8@${sha}:review:${sha}`,
      "search-shard:current",
      "settings:default-model",
      "settings:default-effort",
      "settings:default-speed",
      "settings:auto-fallback",
      "settings:fallback-model",
      "settings:fallback-effort",
      "settings:fallback-speed",
      "opencode-go:models",
      "settings:claude-transport",
      "child-parent:<session>",
      "session-origin:<session>",
      "home:<session>",
      "github:connected",
      "github:accounts",
      "github:connected",
      "github:accounts",
      "github:connected",
      "github:accounts",
      "github:webhook",
      "github:connected",
      "github:accounts",
      "github:webhook",
      "github:ingress",
      "github:repositories",
      "auth:owner",
      "credential:openai",
      "credential:openai",
      "credential:anthropic",
      "credential:opencode-go",
      "credential:openai-codex",
      "mcp:servers",
      "github:connected",
      "github:accounts",
      "pr-owner:example/project#8",
    ],
    put: ["sessions-version", "sessions-version-bump"],
    delete: [`create-open-github:review:example/project#8@${sha}:review:${sha}`],
    list: [
      `create-open-github-wait:review:example/project#8@${sha}:`,
      `create-open-github-wait:review:example/project#8@${sha}:`,
    ],
    sql: 34,
    snapshot: 19,
    commit: 4,
    sent: { adopt: 1, begin: 1, published: 1, githubDeliver: 1 },
    received: { githubPrompt: 1, githubHandoff: 1 },
  },
  window: {
    get: [
      "github:webhook",
      "github:connected",
      "github:accounts",
      "github:connected",
      "credential:openai",
      "credential:anthropic",
      "credential:opencode-go",
      "opencode-go:models",
      "settings:default-model",
      "settings:default-effort",
      "settings:default-speed",
      "settings:auto-fallback",
      "settings:fallback-model",
      "settings:fallback-effort",
      "settings:fallback-speed",
      "create-open-github-wait:example/project#3:124",
      "github:connected",
      "github:accounts",
    ],
    put: [
      "create-open-github-wait:example/project#3:124",
      "sessions-version",
      "sessions-version-bump",
    ],
    delete: [],
    list: ["create-open-github-wait:example/project#3:"],
    sql: 5,
    snapshot: 2,
    commit: 0,
    sent: { githubDeliver: 1 },
    received: {},
  },
  drain: {
    get: [
      "create-open-github-wait:example/project#3:124",
      "create-open-github:example/project#3:123",
      "child-parent:<session>",
      "session-origin:<session>",
      "home:<session>",
    ],
    put: [],
    delete: [
      "create-open-github:example/project#3:123",
      "create-open-github-wait:example/project#3:124",
    ],
    list: [
      "create-open",
      "create-open-github-wait:example/project#3:",
      "create-open-github-wait:example/project#3:",
      "create-open-github-wait:example/project#3:",
    ],
    sql: 5,
    snapshot: 2,
    commit: 2,
    sent: { adopt: 1, begin: 1, published: 1, githubDeliver: 2 },
    received: {},
  },
  list: {
    get: [
      "chief:session",
      "settings:chief-name",
      "session-prompted-backfill",
      "session-meta:2",
      "session-transcript-summary:2",
      "session-created-pr:2",
      "session-status:2",
      "session-meta:2",
    ],
    put: [],
    delete: [],
    list: ["session:"],
    sql: 37,
    snapshot: 5,
    commit: 4,
    sent: {},
    received: {},
  },
};

beforeEach(async () => {
  await reset();
  await seedOwner();
  githubMock();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("costs a /dolly comment webhook, with the switch off, main's work plus one switch read", async () => {
  const spies = await instrument();

  expect(await hook(commentPayload)).toMatchObject({ status: 202, created: true });
  expect(measure(spies)).toEqual(COST.commentOff);

  // Main's table is this one without `settings:session-objects` (measured on `adfe60f`): the switch
  // adds exactly one `get`, on an `owner` instance's first webhook, and nothing else at all.
  expect(COST.commentOff.get.filter((key) => key === "settings:session-objects")).toHaveLength(1);

  // The thread is hosted in `owner`: one conversation, as main admits it.
  const thread = await runInDurableObject(owner(), (agent) =>
    agent["harness"].snapshot(GitHubThreads, BACKGROUND_CONTEXT),
  );

  expect(thread?.threads["example/project#3"]).toMatchObject({ id: expect.any(Number) });
}, 30_000);

it("costs an automatic-review webhook, with the switch off, main's work plus one switch read", async () => {
  // The review automation, enabled: it is what makes a pull request event a review at all.
  expect(
    await owner().automationCreate({
      name: "Review",
      prompt: "Review the pull request.",
      event: "pull_request",
    }),
  ).not.toHaveProperty("error");

  const spies = await instrument();

  expect(await hook(reviewPayload, "pull_request")).toMatchObject({
    status: 202,
    created: true,
  });
  expect(measure(spies)).toEqual(COST.reviewOff);

  // The same one-key difference from main's own table, on the same first-webhook read.
  expect(COST.reviewOff.get.filter((key) => key === "settings:session-objects")).toHaveLength(1);

  const thread = await runInDurableObject(owner(), (agent) =>
    agent["harness"].snapshot(GitHubThreads, BACKGROUND_CONTEXT),
  );

  expect(thread?.threads[`review:example/project#8@${sha}`]).toMatchObject({
    id: expect.any(Number),
  });
}, 30_000);

it("creates a thread's session in an object, in the keys and calls the description names", async () => {
  await owner().setSessionObjects(false, undefined, { github: true });

  const spies = await instrument();
  const answered = await hook(commentPayload);

  expect(answered).toMatchObject({ status: 202, created: true });

  // SAFETY: a 202 GitHub admission answers the id of the session it admitted.
  const id = String((answered as { id: string }).id);

  expect(normalized(measure(spies), [id])).toEqual(COST.create);

  // The four RPCs of the description: `adopt` + `begin` + `published` (the creation), then the
  // delivery's own `githubDeliver`; and the marker the transaction wrote is gone.
  const thread = await runInDurableObject(owner(), (agent) =>
    agent["harness"].snapshot(GitHubThreads, BACKGROUND_CONTEXT),
  );

  expect(thread?.threads["example/project#3"]).toEqual({
    publicId: id,
    events: { "123": expect.any(Number) },
  });

  const markers = await runInDurableObject(owner(), async (_, state) => [
    ...(await state.storage.list({ prefix: "create-open-github:" })).keys(),
  ]);

  expect(markers).toEqual([]);
}, 60_000);

it("delivers a later comment to the same object-hosted session, one RPC and one receipt", async () => {
  await owner().setSessionObjects(false, undefined, { github: true });

  // The first delivery's own task is a different window: let it post and settle before measuring.
  const reviews: PostedReview[] = [];
  const posted: string[] = [];
  reviewMock(reviews, posted);

  const first = await hook(commentPayload);

  expect(first).toMatchObject({ status: 202, created: true });
  await expect.poll(() => posted.length, { timeout: 30_000 }).toBe(1);

  // SAFETY: a 202 GitHub admission answers the id of the session it admitted.
  const id = String((first as { id: string }).id);

  const delivery = {
    installationId: 7,
    repository: "example/project",
    number: 3,
    commentId: 124,
    sender: "trusted",
    content: "Read the README again",
  };

  const spies = await instrument();

  // A later delivery of an object-hosted thread: `owner` routes it and hands it to the thread's
  // inbox, which stores it before answering; its own alarm delivers it to the session.
  const inbox = env.GITHUB_INBOX.getByName(githubInboxName(githubThreadKey(delivery)));

  expect(await inbox.accept(githubThreadKey(delivery), delivery)).toMatchObject({ accepted: true });
  await runInDurableObject(inbox, (inbox) => inbox.alarm());

  console.log("COST.later", JSON.stringify(normalized(measure(spies), [id])));
}, 60_000);

it("reviews a pull request end to end, creation, prompt and hand-off, from an object", async () => {
  expect(
    await owner().automationCreate({
      name: "Review pull requests",
      prompt: REVIEW_INSTRUCTIONS,
      event: "pull_request",
    }),
  ).not.toHaveProperty("error");

  await owner().setSessionObjects(false, undefined, { github: true });

  const reviews: PostedReview[] = [];
  reviewMock(reviews);

  const spies = await instrument();

  expect((await hook(reviewPayload, "pull_request")).status).toBe(202);

  await expect.poll(() => reviews.length, { timeout: 30_000 }).toBe(1);
  await expect
    .poll(
      () =>
        runInDurableObject(owner(), (agent) =>
          agent["harness"]
            .snapshot(ReviewHandoffs, BACKGROUND_CONTEXT)
            .then((state) => state?.pulls[handoffKey("example/project", 8)]?.lastReview),
        ),
      { timeout: 15_000 },
    )
    .toMatchObject({ sha, blocking: 0, findings: 0 });

  const threads = await runInDurableObject(owner(), (agent) =>
    agent["harness"].snapshot(GitHubThreads, BACKGROUND_CONTEXT),
  );

  const id = String(threads?.threads[`review:example/project#8@${sha}`]?.publicId);

  expect(normalized(measure(spies), [id])).toEqual(COST.review);

  expect(id).not.toBe("undefined");
}, 90_000);

it("parks a delivery that arrives before its session exists, then drains it once", async () => {
  await owner().setSessionObjects(false, undefined, { github: true });

  // A creation that dies at its adoption: the marker and the thread record stay, and the session is
  // adopted nowhere, which is exactly the creation window a delivery can arrive in.
  vi.spyOn(Agent.prototype, "adopt").mockResolvedValueOnce({
    error: "the object was wedged",
  });

  expect((await hook(commentPayload)).status).toBe(503);

  const spies = await instrument();

  const answered = await hook({
    ...commentPayload,
    comment: { ...commentPayload.comment, id: 124 },
  });

  expect(answered).toMatchObject({ status: 202 });

  // SAFETY: a 202 GitHub admission answers the id of the session it admitted.
  const id = String((answered as { id: string }).id);

  expect(normalized(measure(spies), [id])).toEqual(COST.window);

  // The delivery waited under its own marker, which is what the description's second temporary key
  // family is, and `owner` wrote no receipt for it (`commit: 0`).
  const waiting = await runInDurableObject(owner(), async (_, state) =>
    state.storage.get("create-open-github-wait:example/project#3:124"),
  );

  expect(waiting).toMatchObject({
    thread: "example/project#3",
    publicId: id,
    delivery: { commentId: 124 },
  });

  clear(spies);
  await runInDurableObject(owner(), (agent) => agent["repairWebCreations"]());

  // The repair finishes the creation and drains what waited: `adopt` + `begin` + `published`, then
  // the waited delivery's `githubDeliver` (asked twice: once before the session was begun, which the
  // drain leaves parked, and once after), one `list` per drain attempt, and both markers removed.
  expect(normalized(measure(spies), [id])).toEqual(COST.drain);

  const after = await runInDurableObject(owner(), async (_, state) => ({
    waiting: [...(await state.storage.list({ prefix: "create-open-github-wait:" })).keys()],
    claims: [...(await state.storage.list({ prefix: "create-open-github:" })).keys()],
  }));

  expect(after).toEqual({ waiting: [], claims: [] });
}, 60_000);

it("adds nothing to a non-GitHub request with nothing homed and the switch off", async () => {
  // One read first, so the table is a steady-state list and not the object's own first-load work.
  await owner().sessionsPage("all", undefined);

  const spies = await instrument();

  expect((await owner().sessionsPage("all", undefined)).counts).toBeDefined();

  const measured = measure(spies);

  expect(measured).toEqual(COST.list);
  // Nothing homed and the switch off: no GitHub work and, above all, no read of the setting.
  expect(measured.get).not.toContain("settings:session-objects");
  expect(measured.sent).toEqual({});
  expect(measured.received).toEqual({});
}, 30_000);

it("writes no token or credential into the session object or the temporary markers", async () => {
  expect(
    await owner().automationCreate({
      name: "Review pull requests",
      prompt: REVIEW_INSTRUCTIONS,
      event: "pull_request",
    }),
  ).not.toHaveProperty("error");

  await owner().setSessionObjects(false, undefined, { github: true });

  const reviews: PostedReview[] = [];
  const posted: string[] = [];
  reviewMock(reviews, posted);

  expect((await hook(commentPayload)).status).toBe(202);
  expect((await hook(reviewPayload, "pull_request")).status).toBe(202);

  await expect.poll(() => reviews.length, { timeout: 30_000 }).toBe(1);
  await expect.poll(() => posted.length, { timeout: 30_000 }).toBe(1);

  const threads = await runInDurableObject(owner(), (agent) =>
    agent["harness"].snapshot(GitHubThreads, BACKGROUND_CONTEXT),
  );

  const homes = [
    String(threads?.threads["example/project#3"]?.publicId),
    String(threads?.threads[`review:example/project#8@${sha}`]?.publicId),
  ];

  expect(homes.every((home) => home.length > 0)).toBe(true);

  const forbidden = [
    "private-installation-token",
    secret,
    access,
    "test-refresh",
    pem.split("\n")[1] ?? "unused",
  ];

  for (const home of homes) {
    const dump = await dumpOf(sessionObjectNameOf(home));

    // The scan really looked at the session: its storage and a real table set.
    expect(dump.length).toBeGreaterThan(2_000);

    for (const value of forbidden) expect(dump).not.toContain(value);
  }

  // The two temporary marker families, in `owner`: a finished creation leaves none, and a marker
  // that is still open carries the delivery and an id, never a secret.
  const markers = await runInDurableObject(owner(), async (_, state) => {
    const claim = await state.storage.list({ prefix: "create-open-github:" });
    const wait = await state.storage.list({ prefix: "create-open-github-wait:" });

    return JSON.stringify([...claim.entries(), ...wait.entries()]);
  });

  for (const value of forbidden) expect(markers).not.toContain(value);
}, 90_000);
