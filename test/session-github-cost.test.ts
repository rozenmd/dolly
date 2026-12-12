import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import * as Schema from "effect/Schema";
import { AutomationDoc } from "../src/automations";
import { SavedSession } from "../src/session-contracts";
import { remoteFactsKey, type SessionFacts } from "../src/session-facts";
import type { Harness } from "@earendil-works/pi-durable";
import { mockFetch } from "./titles";
import { sessionObjectNameOf } from "./session-id";
import type { PublicSessionId } from "../src/session-id";
import { Agent } from "../src/agent";
import { GitHubDeliveries, GitHubThreads, githubThreadKey } from "../src/github-inbox";
import { GitHubInbox, githubInboxName } from "../src/github-inbox-object";
import { handoffKey, ReviewHandoffs } from "../src/review-handoff";
import { REVIEW_INSTRUCTIONS } from "../src/review-instructions";
import { ConversationWorkspace } from "../src/workspace";

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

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

const session = (publicId: PublicSessionId) => env.AGENT.getByName(sessionObjectNameOf(publicId));

async function switchGitHubOn() {
  await owner().setSessionObjects(false, undefined, { github: true });
}

const inboxOf = (key: string) => env.GITHUB_INBOX.getByName(githubInboxName(key));

function runInboxAlarm(key: string) {
  return runInDurableObject(inboxOf(key), (inbox) => inbox.alarm());
}

function inboxKeysOf(key: string) {
  return runInDurableObject(inboxOf(key), async (_, state) =>
    [...(await state.storage.list()).keys()]
      .map((stored) => stored.replace(/pending:\d{15}:/, "pending:<at>:"))
      .sort(),
  );
}

async function drainInbox(key: string) {
  for (let run = 0; run < 4; run += 1) {
    await runInboxAlarm(key);

    const pending = await runInDurableObject(
      inboxOf(key),
      async (_, state) => (await state.storage.list({ prefix: "pending:" })).size,
    );

    if (pending === 0) return;
  }

  throw new Error(`the inbox for ${key} did not drain`);
}

function threadsOf() {
  return runInDurableObject(owner(), (agent) =>
    agent["harness"].snapshot(GitHubThreads, BACKGROUND_CONTEXT),
  );
}

function deliveriesOf(publicId: PublicSessionId) {
  return runInDurableObject(session(publicId), (agent) =>
    agent["harness"]
      .snapshot(GitHubDeliveries, BACKGROUND_CONTEXT)
      .then((state) => state?.deliveries),
  );
}

function conversationsOf(publicId: PublicSessionId) {
  return runInDurableObject(session(publicId), async (agent) => {
    const page = await agent["harness"].commit(
      (tx) => tx.scanConversations({}, 10),
      BACKGROUND_CONTEXT,
    );

    return page.items.map((record) => String(record.id));
  });
}

function ownerKeysWithPrefix(prefix: string) {
  return runInDurableObject(owner(), async (_, state) =>
    [...(await state.storage.list({ prefix })).keys()].sort(),
  );
}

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

async function hook(value: Json, event = "issue_comment") {
  const body = JSON.stringify(value);
  const bytes = new TextEncoder().encode(body);

  // SAFETY: `TextEncoder` always owns an `ArrayBuffer` (never a `SharedArrayBuffer`), and the RPC
  // takes the raw bytes the signature is checked over.
  return await owner().githubWebhook(bytes.buffer as ArrayBuffer, await sign(body), event);
}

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

function reviewMock(
  reviews: PostedReview[],
  posted: string[] = [],
  post?: () => Response | Promise<Response>,
) {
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

      if (post !== undefined) return post();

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

type ObjectLike = Agent | DurableObjectStorage | SqlStorage | Harness | GitHubInbox;

type Spy = {
  mock: { calls: readonly (readonly unknown[])[]; contexts: readonly unknown[] };
  mockClear: () => void;
};

function contextOf(spy: Spy, index: number): ObjectLike {
  // SAFETY: a spy on X.prototype records the X instance as `this`, which is the object identity
  // every measurement here is bucketed by.
  return spy.mock.contexts[index] as ObjectLike;
}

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

type ObjectCost = {
  get: string[];
  put: string[];
  delete: string[];
  list: (string | undefined)[];
  sql: number;
  snapshot: number;
  commit: number;
  rpc: Record<string, number>;
};

type ThreeWay = { owner: ObjectCost; inbox: ObjectCost; session: ObjectCost };

const AGENT_RPC = [
  "adopt",
  "begin",
  "published",
  "githubDeliver",
  "githubThreadHost",
  "githubCreateFor",
  "githubPrompt",
  "githubHandoff",
] as const;

const INBOX_RPC = ["accept", "pending"] as const;

type AllSpies = {
  get: Spy;
  put: Spy;
  delete: Spy;
  list: Spy;
  sql: Spy;
  snapshot: Spy;
  commit: Spy;
  agent: { method: string; spy: Spy }[];
  inbox: { method: string; spy: Spy }[];
  ownerStorage: DurableObjectStorage;
  ownerSql: SqlStorage;
  ownerAgent: Agent;
  ownerHarness: Harness;
  inboxStorage: DurableObjectStorage;
  inboxSql: SqlStorage;
  inboxObject: GitHubInbox;
  transaction: Spy;
  txCalls: { storage: unknown; op: "get" | "put" | "delete"; call: readonly unknown[] }[];
};

async function instrumentAll(threadKey: string) {
  const inbox = await runInDurableObject(
    env.GITHUB_INBOX.getByName(githubInboxName(threadKey)),
    (inboxObject, inboxState) => ({
      inboxObject,
      inboxStorage: inboxState.storage,
      inboxSql: inboxState.storage.sql,
    }),
  );

  const counted = await runInDurableObject(owner(), (ownerAgent, ownerState) => {
    const storage = Object.getPrototypeOf(ownerState.storage);
    const sql = Object.getPrototypeOf(ownerState.storage.sql);
    const harness = Object.getPrototypeOf(ownerAgent["harness"]);
    const txCalls: AllSpies["txCalls"] = [];
    const txStorage = new WeakMap<object, unknown>();
    const watched = new Set<object>();

    const original = storage.transaction;

    // SAFETY: `transaction` is the storage API's one overload (a callback that gets the tx), and
    // this wrapper calls it unchanged after tagging the transaction.
    const wrapping = async function (
      this: DurableObjectStorage,
      work: (tx: DurableObjectTransaction) => Promise<void>,
    ) {
      return await original.call(this, async (tx: DurableObjectTransaction) => {
        txStorage.set(tx, this);

        const prototype = Object.getPrototypeOf(tx);

        if (!watched.has(prototype)) {
          watched.add(prototype);

          for (const op of ["get", "put", "delete"] as const) {
            const call = prototype[op];

            const recording = function (this: DurableObjectTransaction, ...args: never[]) {
              txCalls.push({ storage: txStorage.get(this), op, call: args });

              return call.apply(this, args);
            };

            // SAFETY: the tx's own method signature is the one `call` was read from.
            vi.spyOn(prototype, op).mockImplementation(recording as never);
          }
        }

        return await work(tx);
      });
    };

    // SAFETY: the storage API's one `transaction` signature is the one `wrapping` implements.
    const transaction = vi.spyOn(storage, "transaction").mockImplementation(wrapping as never);

    const spies = {
      get: vi.spyOn(storage, "get"),
      put: vi.spyOn(storage, "put"),
      delete: vi.spyOn(storage, "delete"),
      list: vi.spyOn(storage, "list"),
      sql: vi.spyOn(sql, "exec"),
      snapshot: vi.spyOn(harness, "snapshot"),
      commit: vi.spyOn(harness, "commit"),
      agent: AGENT_RPC.flatMap((method) =>
        method in Agent.prototype ? [{ method, spy: vi.spyOn(Agent.prototype, method) }] : [],
      ),
      inbox: INBOX_RPC.map((method) => ({
        method,
        spy: vi.spyOn(GitHubInbox.prototype, method),
      })),
      ownerStorage: ownerState.storage,
      ownerSql: ownerState.storage.sql,
      ownerAgent,
      ownerHarness: ownerAgent["harness"],
      txCalls,
      transaction,
    };

    return spies;
  });

  const spies: AllSpies = { ...counted, ...inbox };

  clearAll(spies);

  return spies;
}

async function settledCost(spies: AllSpies, ids: string[]) {
  let last = "";

  await expect
    .poll(
      () => {
        const now = JSON.stringify(pinnedAll(measureAll(spies), ids));
        const same = now === last;
        last = now;

        return same;
      },
      { interval: 1_000, timeout: 30_000 },
    )
    .toBe(true);

  return pinnedAll(measureAll(spies), ids);
}

function clearAll(spies: AllSpies) {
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

  for (const { spy } of [...spies.agent, ...spies.inbox]) spy.mockClear();

  spies.transaction.mockClear();
  spies.txCalls.length = 0;
}

function bucketOf(spies: AllSpies, context: ObjectLike) {
  if (context === spies.ownerStorage || context === spies.ownerSql) return "owner" as const;

  if (context === spies.ownerAgent || context === spies.ownerHarness) return "owner" as const;

  if (context === spies.inboxStorage || context === spies.inboxSql) return "inbox" as const;

  if (context === spies.inboxObject) return "inbox" as const;

  return "session" as const;
}

function measureAll(spies: AllSpies): ThreeWay {
  const empty = (): ObjectCost => ({
    get: [],
    put: [],
    delete: [],
    list: [],
    sql: 0,
    snapshot: 0,
    commit: 0,
    rpc: {},
  });

  const out: ThreeWay = { owner: empty(), inbox: empty(), session: empty() };

  const storage = (spy: Spy, add: (cost: ObjectCost, call: readonly unknown[]) => void) => {
    spy.mock.calls.forEach((call, index) => add(out[bucketOf(spies, contextOf(spy, index))], call));
  };

  for (const { storage: from, op, call } of spies.txCalls) {
    // SAFETY: a transaction is opened by one of the measured storages, recorded when it opened.
    const bucket = bucketOf(spies, from as ObjectLike);

    if (op === "get") out[bucket].get.push(...keysOf(call));
    else if (op === "put") out[bucket].put.push(...putKeys(call));
    else out[bucket].delete.push(...keysOf(call));
  }

  storage(spies.get, (cost, call) => cost.get.push(...keysOf(call)));
  storage(spies.put, (cost, call) => cost.put.push(...putKeys(call)));
  storage(spies.delete, (cost, call) => cost.delete.push(...keysOf(call)));
  storage(spies.list, (cost, call) => cost.list.push(listPrefix(call)));

  for (const [spy, key] of [
    [spies.sql, "sql"],
    [spies.snapshot, "snapshot"],
    [spies.commit, "commit"],
  ] as const) {
    spy.mock.calls.forEach((_, index) => {
      out[bucketOf(spies, contextOf(spy, index))][key] += 1;
    });
  }

  for (const { method, spy } of spies.agent) {
    spy.mock.calls.forEach((_, index) => {
      const bucket = spy.mock.contexts[index] === spies.ownerAgent ? "owner" : "session";

      out[bucket].rpc[method] = (out[bucket].rpc[method] ?? 0) + 1;
    });
  }

  for (const { method, spy } of spies.inbox) {
    spy.mock.calls.forEach((_, index) => {
      const bucket = spy.mock.contexts[index] === spies.inboxObject ? "inbox" : "session";

      out[bucket].rpc[method] = (out[bucket].rpc[method] ?? 0) + 1;
    });
  }

  return out;
}

function pinned(cost: ObjectCost, ids: readonly string[]): ObjectCost {
  const swap = (key: string) =>
    ids
      .reduce((text, id) => text.replaceAll(id, "<session>"), key)
      .replace(/pending:\d{15}:/, "pending:<at>:");

  return {
    ...cost,
    get: cost.get.map(swap),
    put: cost.put.map(swap),
    delete: cost.delete.map(swap),
    list: cost.list.map((prefix) => (prefix === undefined ? undefined : swap(prefix))),
  };
}

function pinnedAll(cost: ThreeWay, ids: readonly string[]): ThreeWay {
  return {
    owner: pinned(cost.owner, ids),
    inbox: pinned(cost.inbox, ids),
    session: pinned(cost.session, ids),
  };
}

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

const COST: Record<"commentOff" | "reviewOff" | "list", Measured> = {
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

const COST3: Record<
  | "createWebhook"
  | "createAlarm"
  | "laterWebhook"
  | "laterAlarm"
  | "review"
  | "heldFail"
  | "heldRetry",
  ThreeWay
> = {
  createWebhook: {
    owner: {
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
        "github:connected",
        "github:accounts",
      ],
      put: [],
      delete: [],
      list: [],
      sql: 2,
      snapshot: 1,
      commit: 0,
      rpc: {},
    },
    inbox: {
      get: ["seen:123", "inbox:thread"],
      put: ["seen:123", "pending:<at>:123", "inbox:thread"],
      delete: [],
      list: [],
      sql: 0,
      snapshot: 0,
      commit: 0,
      rpc: {
        accept: 1,
      },
    },
    session: {
      get: [],
      put: [],
      delete: [],
      list: [],
      sql: 0,
      snapshot: 0,
      commit: 0,
      rpc: {},
    },
  },
  createAlarm: {
    owner: {
      get: [
        "create-open-github:example/project#3:123",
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
        "github:webhook",
        "github:ingress",
        "github:repositories",
      ],
      put: [
        "create-open-github:example/project#3:123",
        "home:<session>",
        "session-origin:<session>",
        "homes:any",
      ],
      delete: ["create-open-github:example/project#3:123"],
      list: [],
      sql: 14,
      snapshot: 3,
      commit: 1,
      rpc: {
        githubThreadHost: 1,
        githubCreateFor: 1,
      },
    },
    inbox: {
      get: ["inbox:drain"],
      put: ["taken:123"],
      delete: ["pending:<at>:123", "inbox:drain"],
      list: ["pending:", "pending:"],
      sql: 0,
      snapshot: 0,
      commit: 0,
      rpc: {},
    },
    session: {
      get: [
        "session-home:adopted",
        "waiters",
        "session-home:adopted",
        "session-home:adopting",
        "session-meta:2",
        "settings:default-model",
        "settings:default-effort",
        "settings:default-speed",
        "settings:auto-fallback",
        "settings:fallback-model",
        "settings:fallback-effort",
        "settings:fallback-speed",
        "github-notified:123",
      ],
      put: [
        "session-home:adopted",
        "session-home:adopting",
        "session-meta:2",
        "session-home:adopted",
      ],
      delete: ["session-home:adopting"],
      list: ["fallback-return:", "interrupt:", "session-pull-owned:", "session-failed:"],
      sql: 150,
      snapshot: 4,
      commit: 5,
      rpc: {
        adopt: 1,
        begin: 1,
        published: 1,
        githubDeliver: 1,
      },
    },
  },
  laterWebhook: {
    owner: {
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
        "github:connected",
        "github:accounts",
      ],
      put: [],
      delete: [],
      list: [],
      sql: 1,
      snapshot: 1,
      commit: 0,
      rpc: {},
    },
    inbox: {
      get: ["seen:124", "inbox:thread"],
      put: ["seen:124", "pending:<at>:124"],
      delete: [],
      list: [],
      sql: 0,
      snapshot: 0,
      commit: 0,
      rpc: {
        accept: 1,
      },
    },
    session: {
      get: [],
      put: [],
      delete: [],
      list: [],
      sql: 0,
      snapshot: 0,
      commit: 0,
      rpc: {},
    },
  },
  laterAlarm: {
    owner: {
      get: [],
      put: [],
      delete: [],
      list: [],
      sql: 0,
      snapshot: 1,
      commit: 0,
      rpc: {
        githubThreadHost: 1,
      },
    },
    inbox: {
      get: ["inbox:drain"],
      put: ["taken:124"],
      delete: ["pending:<at>:124", "inbox:drain"],
      list: ["pending:", "pending:"],
      sql: 0,
      snapshot: 0,
      commit: 0,
      rpc: {},
    },
    session: {
      get: ["github-notified:123", "github-notified:124"],
      put: [],
      delete: [],
      list: [],
      sql: 29,
      snapshot: 4,
      commit: 2,
      rpc: {
        githubDeliver: 1,
      },
    },
  },
  review: {
    owner: {
      get: [
        "create-open-github:review:example/project#8@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:review:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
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
        "github:connected",
        "github:accounts",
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
        "create-open-github:review:example/project#8@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:review:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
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
        "child-parent:<session>",
        "home:<session>",
        "session-origin:<session>",
        "chief:session",
        "remote-facts:<session>",
      ],
      put: [
        "create-open-github:review:example/project#8@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:review:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "home:<session>",
        "session-origin:<session>",
        "homes:any",
        "remote-facts:<session>",
        "session-dir:<session>",
        "sessions-version",
        "sessions-version-bump",
      ],
      delete: [
        "create-open-github:review:example/project#8@aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:review:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      ],
      list: ["remote-facts:"],
      sql: 29,
      snapshot: 24,
      commit: 3,
      rpc: {
        githubThreadHost: 1,
        githubCreateFor: 1,
        githubPrompt: 1,
        githubHandoff: 1,
      },
    },
    inbox: {
      get: [
        "seen:review:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "inbox:thread",
        "inbox:drain",
        "inbox:drain",
      ],
      put: [
        "seen:review:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "pending:<at>:review:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "inbox:thread",
        "taken:review:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      ],
      delete: [
        "pending:<at>:review:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "inbox:drain",
        "inbox:drain",
      ],
      list: ["pending:", "pending:", "pending:", "pending:"],
      sql: 0,
      snapshot: 0,
      commit: 0,
      rpc: {
        accept: 1,
      },
    },
    session: {
      get: [
        "session-home:adopted",
        "waiters",
        "session-home:adopted",
        "session-home:adopting",
        "session-meta:2",
        "settings:default-model",
        "settings:default-effort",
        "settings:default-speed",
        "settings:auto-fallback",
        "settings:fallback-model",
        "settings:fallback-effort",
        "settings:fallback-speed",
        "github-notified:review:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "session-meta:2",
        "session-meta:2",
        "session-meta:2",
        "session-meta:2",
        "session-meta:2",
        "github-notified:review:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "search-feed:cursor",
        "search-feed:stuck",
        "snapshot:checkpoint",
        "session-facts:seq",
        "session-meta:2",
        "session-created-pr:2",
        "session-status:2",
        "session-transcript-summary:2",
        "session-pr:2",
      ],
      put: [
        "session-home:adopted",
        "session-home:adopting",
        "session-meta:2",
        "session-home:adopted",
        "github-notified:review:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "session-status:2",
        "search-feed:cursor",
        "session-transcript-summary:2",
        "session-facts:seq",
        "session-facts:review-replay",
        "session-facts:review-replay",
      ],
      delete: ["session-home:adopting", "fallback-return:2"],
      list: ["fallback-return:", "interrupt:", "session-pull-owned:", "session-failed:"],
      sql: 261,
      snapshot: 21,
      commit: 7,
      rpc: {
        adopt: 1,
        begin: 1,
        published: 1,
        githubDeliver: 1,
      },
    },
  },
  heldFail: {
    owner: {
      get: [],
      put: [],
      delete: [],
      list: [],
      sql: 1,
      snapshot: 1,
      commit: 0,
      rpc: {
        githubThreadHost: 1,
        githubCreateFor: 1,
      },
    },
    inbox: {
      get: ["inbox:drain", "inbox:drain"],
      put: ["inbox:drain"],
      delete: [],
      list: ["pending:", "pending:"],
      sql: 0,
      snapshot: 0,
      commit: 0,
      rpc: {},
    },
    session: {
      get: [],
      put: [],
      delete: [],
      list: [],
      sql: 0,
      snapshot: 0,
      commit: 0,
      rpc: {},
    },
  },
  heldRetry: {
    owner: {
      get: [
        "create-open-github:example/project#3:123",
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
        "github:webhook",
        "github:ingress",
        "github:repositories",
      ],
      put: [
        "create-open-github:example/project#3:123",
        "home:<session>",
        "session-origin:<session>",
        "homes:any",
      ],
      delete: ["create-open-github:example/project#3:123"],
      list: [],
      sql: 14,
      snapshot: 3,
      commit: 1,
      rpc: {
        githubThreadHost: 1,
        githubCreateFor: 1,
      },
    },
    inbox: {
      get: ["inbox:drain"],
      put: ["taken:123"],
      delete: ["pending:<at>:123", "inbox:drain"],
      list: ["pending:", "pending:"],
      sql: 0,
      snapshot: 0,
      commit: 0,
      rpc: {},
    },
    session: {
      get: [
        "session-home:adopted",
        "waiters",
        "session-home:adopted",
        "session-home:adopting",
        "session-meta:2",
        "settings:default-model",
        "settings:default-effort",
        "settings:default-speed",
        "settings:auto-fallback",
        "settings:fallback-model",
        "settings:fallback-effort",
        "settings:fallback-speed",
        "github-notified:123",
      ],
      put: [
        "session-home:adopted",
        "session-home:adopting",
        "session-meta:2",
        "session-home:adopted",
      ],
      delete: ["session-home:adopting"],
      list: ["fallback-return:", "interrupt:", "session-pull-owned:", "session-failed:"],
      sql: 150,
      snapshot: 4,
      commit: 5,
      rpc: {
        adopt: 1,
        begin: 1,
        published: 1,
        githubDeliver: 1,
      },
    },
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

  expect(COST.commentOff.get.filter((key) => key === "settings:session-objects")).toHaveLength(1);

  const thread = await runInDurableObject(owner(), (agent) =>
    agent["harness"].snapshot(GitHubThreads, BACKGROUND_CONTEXT),
  );

  expect(thread?.threads["example/project#3"]).toMatchObject({ id: expect.any(Number) });
}, 30_000);

it("costs an automatic-review webhook, with the switch off, main's work plus one switch read", async () => {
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

  expect(COST.reviewOff.get.filter((key) => key === "settings:session-objects")).toHaveLength(1);

  const thread = await runInDurableObject(owner(), (agent) =>
    agent["harness"].snapshot(GitHubThreads, BACKGROUND_CONTEXT),
  );

  expect(thread?.threads[`review:example/project#8@${sha}`]).toMatchObject({
    id: expect.any(Number),
  });
}, 30_000);

it("creates a thread's session through its inbox, and `owner` writes no key for the delivery", async () => {
  await switchGitHubOn();

  const delivery = {
    installationId: 7,
    repository: "example/project",
    number: 3,
    commentId: 123,
    sender: "trusted",
    content: "Read the README",
  };

  const key = githubThreadKey(delivery);

  const spies = await instrumentAll(key);

  expect(await hook(commentPayload)).toEqual({ status: 202 });
  expect(pinnedAll(measureAll(spies), [])).toEqual(COST3.createWebhook);

  expect(COST3.createWebhook.owner.put).toEqual([]);
  expect(COST3.createWebhook.owner.delete).toEqual([]);

  expect(await inboxKeysOf(key)).toEqual(["inbox:thread", "pending:<at>:123", "seen:123"]);

  clearAll(spies);
  await runInboxAlarm(key);

  const threads = await threadsOf();
  const id = String(threads?.threads[key]?.publicId);

  expect(id).not.toBe("undefined");
  expect(pinnedAll(measureAll(spies), [id])).toEqual(COST3.createAlarm);

  expect(threads?.threads[key]).toEqual({ publicId: id, events: {} });
  expect(await inboxKeysOf(key)).toEqual(["inbox:thread", "seen:123", "taken:123"]);
  expect(await ownerKeysWithPrefix("create-open-github:")).toEqual([]);

  // SAFETY: a 202 GitHub admission names a public id it minted, which names its home.
  const publicId = id as PublicSessionId;

  expect(await conversationsOf(publicId)).toHaveLength(1);
  expect(await deliveriesOf(publicId)).toMatchObject({
    "123": { task: expect.any(Number) },
  });
}, 90_000);

it("delivers a later comment through the inbox, and `owner` still writes no key", async () => {
  await switchGitHubOn();

  const reviews: PostedReview[] = [];
  const posted: string[] = [];
  reviewMock(reviews, posted);

  expect((await hook(commentPayload)).status).toBe(202);

  const key = "example/project#3";

  await drainInbox(key);
  await expect.poll(() => posted.length, { timeout: 30_000 }).toBe(1);

  const first = await threadsOf();
  const id = String(first?.threads[key]?.publicId);

  const spies = await instrumentAll(key);
  const later = { ...commentPayload, comment: { ...commentPayload.comment, id: 124 } };

  expect((await hook(later)).status).toBe(202);
  expect(pinnedAll(measureAll(spies), [id])).toEqual(COST3.laterWebhook);
  expect(COST3.laterWebhook.owner.put).toEqual([]);
  expect(COST3.laterWebhook.owner.delete).toEqual([]);

  clearAll(spies);
  await runInboxAlarm(key);

  expect(pinnedAll(measureAll(spies), [id])).toEqual(COST3.laterAlarm);

  expect(await inboxKeysOf(key)).toEqual([
    "inbox:thread",
    "seen:123",
    "seen:124",
    "taken:123",
    "taken:124",
  ]);
  expect((await threadsOf())?.threads[key]).toEqual({ publicId: id, events: {} });
}, 90_000);

it("reviews a pull request end to end through the inbox, creation, prompt and hand-off", async () => {
  expect(
    await owner().automationCreate({
      name: "Review pull requests",
      prompt: REVIEW_INSTRUCTIONS,
      event: "pull_request",
    }),
  ).not.toHaveProperty("error");

  await switchGitHubOn();

  const reviews: PostedReview[] = [];
  reviewMock(reviews);

  const key = `review:example/project#8@${sha}`;
  const spies = await instrumentAll(key);

  expect((await hook(reviewPayload, "pull_request")).status).toBe(202);
  await runInboxAlarm(key);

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

  const threads = await threadsOf();
  const id = String(threads?.threads[key]?.publicId);

  expect(id).not.toBe("undefined");
  expect(await settledCost(spies, [id])).toEqual(COST3.review);

  expect(reviews).toHaveLength(1);
  expect(threads?.threads[key]).toEqual({ publicId: id, events: {}, at: expect.any(Number) });
  expect(await inboxKeysOf(key)).toEqual([
    "inbox:thread",
    `seen:review:${sha}`,
    `taken:review:${sha}`,
  ]);
}, 120_000);

const reviewKey = `review:example/project#8@${sha}`;

async function createReviewAutomation(inObjects = true) {
  const automation = await owner().automationCreate({
    name: "Review pull requests",
    prompt: REVIEW_INSTRUCTIONS,
    event: "pull_request",
  });

  if ("error" in automation) throw new Error(automation.error);

  if (inObjects) await switchGitHubOn();

  return automation.id;
}

async function deliverReview() {
  expect(await hook(reviewPayload, "pull_request")).toEqual({ status: 202 });
  await runInboxAlarm(reviewKey);

  const id = (await threadsOf())?.threads[reviewKey]?.publicId;

  if (id === undefined) throw new Error("No review object");

  return id;
}

function ownerFacts(id: string) {
  return runInDurableObject(owner(), (_, state) =>
    state.storage.get<SessionFacts>(remoteFactsKey(id)),
  );
}

async function reviewTask(id: string) {
  return runInDurableObject(env.AGENT.getByName(sessionObjectNameOf(id)), async (agent) => {
    const harness = agent["harness"];
    const receipts = await harness.snapshot(GitHubDeliveries, BACKGROUND_CONTEXT);
    const task = receipts?.deliveries[`review:${sha}`]?.task;

    return task === undefined ? undefined : await harness.getTask(task, BACKGROUND_CONTEXT);
  });
}

function storedRuns(id: string) {
  return runInDurableObject(
    owner(),
    async (agent) =>
      (await agent["harness"].snapshot(AutomationDoc, id, BACKGROUND_CONTEXT))?.state?.runs,
  );
}

it("records one run and projects success with exactly one additional owner facts write", async () => {
  const automation = await createReviewAutomation();
  const prompt = vi.spyOn(Agent.prototype, "githubPrompt").mockResolvedValue({ notYet: true });

  reviewMock([]);

  const id = await deliverReview();

  await expect.poll(async () => (await reviewTask(id))?.state.status).toBe("sleeping");
  await expect.poll(() => ownerFacts(id)).toMatchObject({ running: false });

  const row = {
    trigger: "pull_request",
    summary: `example/project#8 at ${sha.slice(0, 7)}`,
    at: (await threadsOf())?.threads[reviewKey]?.at,
    status: "running",
  };

  const stored = { ...row, key: `pull_request:example/project#8@${sha}`, publicId: id };

  expect(await storedRuns(automation)).toEqual([stored]);
  expect((await owner().automationRead(automation))?.runs).toEqual([{ ...row, sessionId: id }]);
  expect((await ownerFacts(id))?.reviewOutcome).toBeUndefined();

  const spies = await instrumentAll(reviewKey);
  const sends = vi.spyOn(Agent.prototype, "sessionFacts");

  prompt.mockResolvedValue({ skip: "stale" });
  await env.AGENT.getByName(sessionObjectNameOf(id)).nudgeReview();
  await expect.poll(() => ownerFacts(id)).toMatchObject({ reviewOutcome: { status: "succeeded" } });
  expect(measureAll(spies).owner.put).toEqual([remoteFactsKey(id)]);
  expect(sends.mock.calls.map(([fact]) => fact.reviewOutcome)).toEqual([{ status: "succeeded" }]);
  expect((await owner().automationRead(automation))?.runs).toEqual([
    { ...row, sessionId: id, status: "succeeded" },
  ]);

  expect((await hook(reviewPayload, "pull_request")).status).toBe(202);
  await runInboxAlarm(reviewKey);
  expect(await storedRuns(automation)).toEqual([stored]);

  const facts = await ownerFacts(id);

  if (facts === undefined) throw new Error("No review facts");

  const { reviewOutcome: _outcome, ...legacy } = facts;

  expect(await owner().sessionFacts({ ...legacy, seq: facts.seq + 10 })).toEqual({
    stored: true,
    woke: true,
  });
  expect(
    await owner().sessionFacts({
      ...legacy,
      seq: facts.seq + 11,
      reviewOutcome: { status: "failed", error: "Stopped" },
    }),
  ).toMatchObject({ stored: true });
  expect((await ownerFacts(id))?.reviewOutcome).toEqual({ status: "succeeded" });
}, 30_000);

it.each([false, true])(
  "retries a lost outcome acknowledgement without writing twice (evicted: %s)",
  async (evicted) => {
    const automation = await createReviewAutomation();
    const prompt = vi.spyOn(Agent.prototype, "githubPrompt").mockResolvedValue({ notYet: true });

    reviewMock([]);

    const id = await deliverReview();
    const stub = env.AGENT.getByName(sessionObjectNameOf(id));

    await expect.poll(async () => (await reviewTask(id))?.state.status).toBe("sleeping");
    await expect.poll(() => ownerFacts(id)).toMatchObject({ running: false });

    const spies = await instrumentAll(reviewKey);
    const send = Agent.prototype.sessionFacts;
    const sequences: number[] = [];

    vi.spyOn(Agent.prototype, "sessionFacts").mockImplementation(async function (
      this: Agent,
      facts,
    ) {
      const result = await send.call(this, facts);

      if (facts.reviewOutcome !== undefined) {
        sequences.push(facts.seq);

        if (sequences.length === 1) throw new Error("Lost facts acknowledgement");
      }

      return result;
    });

    prompt.mockResolvedValue({ skip: "stale" });
    await stub.nudgeReview();
    await expect
      .poll(() => runInDurableObject(stub, (agent) => agent["reviewFactsRetryAt"]))
      .toBeDefined();

    if (evicted) {
      await expect(
        runInDurableObject(stub, (_, state) => state.abort("Evict the review producer")),
      ).rejects.toThrow();
    }

    const restarted = env.AGENT.getByName(sessionObjectNameOf(id));

    await runInDurableObject(restarted, async (agent) => {
      agent["reviewFactsRetryAt"] = Date.now() - 1;
      await agent.alarm();
      await agent["flushRemoteFacts"]();
    });
    expect(sequences).toEqual([expect.any(Number), sequences[0]]);
    expect(
      await runInDurableObject(restarted, (_, state) =>
        state.storage.get("session-facts:review-replay"),
      ),
    ).toBe("acknowledged");
    expect(measureAll(spies).owner.put).toEqual([remoteFactsKey(id)]);
    expect((await owner().automationRead(automation))?.runs).toMatchObject([
      { status: "succeeded", sessionId: id },
    ]);

    await expect(
      runInDurableObject(restarted, (_, state) => state.abort("Evict after acknowledgement")),
    ).rejects.toThrow();
    await runInDurableObject(env.AGENT.getByName(sessionObjectNameOf(id)), (agent) =>
      agent["flushRemoteFacts"](),
    );
    expect(sequences).toEqual([expect.any(Number), sequences[0]]);
  },
  30_000,
);

it.each([false, true])(
  "keeps one write for a coalesced stopped row and outcome when the ack is lost (evicted: %s)",
  async (evicted) => {
    const automation = await createReviewAutomation();
    const prompt = vi.spyOn(Agent.prototype, "githubPrompt").mockResolvedValue({ notYet: true });

    reviewMock([]);

    const id = await deliverReview();
    const stub = env.AGENT.getByName(sessionObjectNameOf(id));

    await expect.poll(async () => (await reviewTask(id))?.state.status).toBe("sleeping");
    await expect
      .poll(() => ownerFacts(id))
      .toMatchObject({ running: false, row: { archived: false } });

    const spies = await instrumentAll(reviewKey);
    const send = Agent.prototype.sessionFacts;
    const pushes: SessionFacts[] = [];

    vi.spyOn(Agent.prototype, "sessionFacts").mockImplementation(async function (
      this: Agent,
      facts,
    ) {
      const answer = await send.call(this, facts);

      if (facts.publicId === id) {
        pushes.push(facts);

        if (pushes.length === 1) throw new Error("Lost coalesced facts acknowledgement");
      }

      return answer;
    });

    await runInDurableObject(stub, (agent) => {
      agent["factsSending"] = true;
    });
    expect(await stub.archiveSession(id, true)).toEqual({ archived: true });
    prompt.mockResolvedValue({ skip: "stale" });
    await stub.nudgeReview();
    await expect
      .poll(() => runInDurableObject(stub, (agent) => agent["reviewOutcome"]))
      .toEqual({ status: "succeeded" });
    await runInDurableObject(stub, async (agent) => {
      agent["factsSending"] = false;
      await agent["flushRemoteFacts"]();
    });
    expect(pushes).toMatchObject([
      { running: false, row: { archived: true }, reviewOutcome: { status: "succeeded" } },
    ]);
    expect(await ownerFacts(id)).toMatchObject({
      running: false,
      row: { archived: true },
      reviewOutcome: { status: "succeeded" },
    });

    if (evicted) {
      await expect(
        runInDurableObject(stub, (_, state) => state.abort("Evict the coalesced producer")),
      ).rejects.toThrow();
    }

    const restarted = env.AGENT.getByName(sessionObjectNameOf(id));

    await runInDurableObject(restarted, async (agent) => {
      if (!evicted) agent["factsRetryAt"] = Date.now() - 1;

      agent["reviewFactsRetryAt"] = Date.now() - 1;
      await agent.alarm();
      await agent["flushRemoteFacts"]();
      await agent["flushRemoteFacts"]();
    });
    expect(pushes.filter((push) => push.reviewOutcome !== undefined)).toHaveLength(2);
    expect(new Set(pushes.map((push) => push.seq))).toEqual(new Set([pushes[0]?.seq]));
    expect(measureAll(spies).owner.put.filter((key) => key === remoteFactsKey(id))).toEqual([
      remoteFactsKey(id),
    ]);
    expect(await ownerFacts(id)).toMatchObject({
      running: false,
      row: { archived: true },
      reviewOutcome: { status: "succeeded" },
    });
    expect((await owner().automationRead(automation))?.runs).toMatchObject([
      { status: "succeeded", sessionId: id },
    ]);
  },
  30_000,
);

it("accepts the webhook before creation and writes the run only after setup", async () => {
  const automation = await createReviewAutomation();
  const begin = vi.spyOn(Agent.prototype, "begin").mockResolvedValueOnce({ error: "not ready" });

  reviewMock([]);
  expect(await hook(reviewPayload, "pull_request")).toEqual({ status: 202 });
  expect(begin).not.toHaveBeenCalled();
  expect(await storedRuns(automation)).toEqual([]);

  await runInboxAlarm(reviewKey);
  expect(begin).toHaveBeenCalledTimes(1);
  expect(await storedRuns(automation)).toEqual([]);
  expect(await inboxKeysOf(reviewKey)).toContain(`pending:<at>:review:${sha}`);

  begin.mockRestore();
  await drainInbox(reviewKey);

  const id = (await threadsOf())?.threads[reviewKey]?.publicId;

  expect(id).toBeDefined();
  expect(await storedRuns(automation)).toMatchObject([{ publicId: id, status: "running" }]);
  expect(await inboxKeysOf(reviewKey)).toContain(`taken:review:${sha}`);
  await expect
    .poll(() => owner().automationRead(automation))
    .toMatchObject({
      runs: [{ status: "succeeded", sessionId: id }],
    });
}, 30_000);

it("projects a real failed delivery after its posting retries", async () => {
  const automation = await createReviewAutomation();

  reviewMock([], [], () => Response.json({ message: "Post refused" }, { status: 422 }));

  vi.useFakeTimers({ now: Date.now(), toFake: ["Date"] });

  try {
    const id = await deliverReview();
    const stub = env.AGENT.getByName(sessionObjectNameOf(id));

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await expect
        .poll(async () => (await reviewTask(id))?.state)
        .toMatchObject({
          status: "sleeping",
          checkpoint: { phase: "reply", attempts: attempt },
        });

      const task = await reviewTask(id);

      if (task?.state.status !== "sleeping") throw new Error("No sleeping review");

      vi.setSystemTime(task.state.until + 1);
      await runInDurableObject(stub, (agent) => agent.alarm());
    }

    await expect
      .poll(() => owner().automationRead(automation))
      .toMatchObject({
        runs: [
          {
            status: "failed",
            error: "The run failed; open its session for details",
            sessionId: id,
          },
        ],
      });
    expect((await reviewTask(id))?.state).toMatchObject({
      status: "terminal",
      outcome: { status: "failed" },
    });
  } finally {
    vi.useRealTimers();
  }
}, 30_000);

it("projects a stopped delivery from its durable aborted task", async () => {
  const automation = await createReviewAutomation();

  reviewMock([]);
  vi.spyOn(Agent.prototype, "githubPrompt").mockResolvedValue({ notYet: true });

  const id = await deliverReview();

  await expect.poll(async () => (await reviewTask(id))?.state.status).toBe("sleeping");

  const task = await reviewTask(id);

  if (task === undefined) throw new Error("No delivery task");

  await runInDurableObject(env.AGENT.getByName(sessionObjectNameOf(id)), (agent) =>
    agent["harness"].abortTask(task.id, BACKGROUND_CONTEXT),
  );
  await expect
    .poll(() => owner().automationRead(automation))
    .toMatchObject({
      runs: [{ status: "failed", error: "Stopped", sessionId: id }],
    });
  expect((await reviewTask(id))?.state).toMatchObject({
    status: "terminal",
    outcome: { status: "aborted" },
  });
}, 30_000);

it("projects older facts as running and tolerates an older receiver stripping the new field", async () => {
  const automation = await createReviewAutomation();
  const send = Agent.prototype.sessionFacts;
  const sequences: number[] = [];
  const rawRef = "Bearer test-fixture-token-not-a-credential";

  const oldDecoder = Schema.Struct({
    publicId: Schema.String,
    seq: Schema.Number,
    row: SavedSession,
  });

  const receiver = vi.spyOn(Agent.prototype, "sessionFacts").mockImplementation(async function (
    this: Agent,
    facts,
  ) {
    const { reviewOutcome, ...legacy } = facts;
    const decoded = Schema.decodeUnknownSync(oldDecoder)(facts);

    expect(decoded).not.toHaveProperty("reviewOutcome");

    const answer = await send.call(this, { ...legacy, ...decoded });

    if (reviewOutcome !== undefined) {
      expect(facts.row.ref).toBe(rawRef);
      expect(answer).toEqual({ stored: sequences.length === 0, woke: true });
      sequences.push(facts.seq);
    }

    return answer;
  });

  reviewMock([]);
  const prompt = vi.spyOn(Agent.prototype, "githubPrompt").mockResolvedValue({ notYet: true });

  const id = await deliverReview();
  const stub = env.AGENT.getByName(sessionObjectNameOf(id));

  await expect.poll(async () => (await reviewTask(id))?.state.status).toBe("sleeping");
  await expect.poll(() => ownerFacts(id)).toMatchObject({ running: false });
  await runInDurableObject(stub, async (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error("Review not adopted");

    await agent["harness"].commit(async (tx) => {
      const workspace = await tx.doc(ConversationWorkspace, adopted.conversation);

      if (workspace.config === null) throw new Error("No review workspace");

      workspace.config.ref = rawRef;
    }, BACKGROUND_CONTEXT);
  });
  prompt.mockResolvedValue({ skip: "stale" });
  await stub.nudgeReview();
  await expect
    .poll(() => runInDurableObject(stub, (agent) => agent["reviewFactsRetryAt"]))
    .toBeDefined();
  await runInDurableObject(stub, async (agent, state) => {
    for (let attempt = 1; attempt < 5; attempt += 1) {
      agent["reviewFactsRetryAt"] = Date.now() - 1;
      await agent.alarm();
    }

    expect(agent["reviewFactsRetryAt"]).toBeUndefined();
    const pending = await state.storage.get("session-facts:review-replay");

    expect(pending).toEqual({
      attempts: 5,
      seq: sequences[0],
      outcome: { status: "succeeded" },
      retryAt: expect.any(Number),
    });
    expect(JSON.stringify(pending)).not.toContain(rawRef);
    await agent.alarm();
  });
  expect(sequences).toEqual(Array.from({ length: 5 }, () => sequences[0]));
  expect(await ownerFacts(id)).not.toHaveProperty("reviewOutcome");
  expect((await owner().automationRead(automation))?.runs).toMatchObject([{ status: "running" }]);

  expect(await stub.archiveSession(id, true)).toEqual({ archived: true });
  await expect.poll(() => ownerFacts(id)).toMatchObject({ row: { archived: true } });
  expect(sequences).toEqual(Array.from({ length: 5 }, () => sequences[0]));

  const seq = (await ownerFacts(id))?.seq;

  expect(seq).toBeGreaterThan(sequences[0] ?? Infinity);

  const spies = await instrumentAll(reviewKey);

  receiver.mockRestore();
  await expect(
    runInDurableObject(stub, (_, state) => state.abort("Evict after legacy reply")),
  ).rejects.toThrow();
  await runInDurableObject(env.AGENT.getByName(sessionObjectNameOf(id)), async (agent) => {
    agent["reviewFactsRetryAt"] = Date.now() - 1;
    await agent.alarm();
    await agent["flushRemoteFacts"]();
  });
  expect(await ownerFacts(id)).toMatchObject({ seq, reviewOutcome: { status: "succeeded" } });
  expect(measureAll(spies).owner.put).toEqual([remoteFactsKey(id)]);
  await expect
    .poll(() => owner().automationRead(automation))
    .toMatchObject({
      runs: [{ status: "succeeded", sessionId: id }],
    });
}, 30_000);

it("reads the existing owner-hosted review run without a publicId", async () => {
  const automation = await createReviewAutomation(false);

  reviewMock([]);
  expect(await hook(reviewPayload, "pull_request")).toMatchObject({ status: 202, created: true });
  await expect
    .poll(() => owner().automationRead(automation))
    .toMatchObject({
      runs: [{ status: "succeeded", trigger: "pull_request" }],
    });

  const rows = await storedRuns(automation);

  expect(rows?.[0]).toMatchObject({ status: "running", taskId: expect.anything() });
  expect(rows?.[0]).not.toHaveProperty("publicId");
}, 30_000);

it("redacts a review error before clipping and ignores forged outcomes from a comment", async () => {
  await createReviewAutomation();
  reviewMock([]);
  vi.spyOn(Agent.prototype, "githubPrompt").mockResolvedValue({ notYet: true });

  const review = await deliverReview();

  await expect.poll(() => ownerFacts(review)).toBeDefined();

  const facts = await ownerFacts(review);

  if (facts === undefined) throw new Error("No review facts");

  const prefix = "x".repeat(188) + " ";
  const credential = "sk-" + "a".repeat(40);

  expect(
    await owner().sessionFacts({
      ...facts,
      seq: facts.seq + 10,
      reviewOutcome: { status: "failed", error: prefix + credential },
    }),
  ).toMatchObject({ stored: true });
  expect((await ownerFacts(review))?.reviewOutcome).toEqual({
    status: "failed",
    error: (prefix + "[redacted API key]").slice(0, 200),
  });

  expect((await hook(commentPayload)).status).toBe(202);
  await runInboxAlarm("example/project#3");

  const comment = (await threadsOf())?.threads["example/project#3"]?.publicId;

  if (comment === undefined) throw new Error("No comment object");

  await expect.poll(() => ownerFacts(comment)).toBeDefined();

  const commentFacts = await ownerFacts(comment);

  if (commentFacts === undefined) throw new Error("No comment facts");

  expect(
    await owner().sessionFacts({
      ...commentFacts,
      seq: commentFacts.seq + 10,
      review: true,
      reviewOutcome: { status: "succeeded" },
    }),
  ).toMatchObject({ stored: true });
  expect(await ownerFacts(comment)).not.toHaveProperty("reviewOutcome");
}, 30_000);

it("holds a delivery whose session does not exist yet, and takes it on the next alarm", async () => {
  await switchGitHubOn();

  const delivery = {
    installationId: 7,
    repository: "example/project",
    number: 3,
    commentId: 124,
    sender: "trusted",
    content: "Read the README again",
  };

  const key = githubThreadKey(delivery);

  expect((await hook(commentPayload)).status).toBe(202);

  const spies = await instrumentAll(key);

  vi.spyOn(Agent.prototype, "githubCreateFor").mockResolvedValueOnce({ error: "not now" });

  await runInboxAlarm(key);

  expect(pinnedAll(measureAll(spies), [])).toEqual(COST3.heldFail);

  expect(await inboxKeysOf(key)).toEqual([
    "inbox:drain",
    "inbox:thread",
    "pending:<at>:123",
    "seen:123",
  ]);

  clearAll(spies);
  await runInboxAlarm(key);

  const threads = await threadsOf();
  const id = String(threads?.threads[key]?.publicId);

  expect(pinnedAll(measureAll(spies), [id])).toEqual(COST3.heldRetry);
  expect(await inboxKeysOf(key)).toEqual(["inbox:thread", "seen:123", "taken:123"]);

  // SAFETY: the creation named a public id, which names its home.
  const publicId = id as PublicSessionId;

  expect(await conversationsOf(publicId)).toHaveLength(1);
  expect(await deliveriesOf(publicId)).toMatchObject({ "123": { task: expect.any(Number) } });
}, 120_000);

it("adds nothing to a non-GitHub request with nothing homed and the switch off", async () => {
  await owner().sessionsPage("all", undefined);

  const spies = await instrument();

  expect((await owner().sessionsPage("all", undefined)).counts).toBeDefined();

  const measured = measure(spies);

  expect(measured).toEqual(COST.list);
  expect(measured.get).not.toContain("settings:session-objects");
  expect(measured.sent).toEqual({});
  expect(measured.received).toEqual({});
}, 30_000);

it("writes no token or credential into a session object or an inbox", async () => {
  expect(
    await owner().automationCreate({
      name: "Review pull requests",
      prompt: REVIEW_INSTRUCTIONS,
      event: "pull_request",
    }),
  ).not.toHaveProperty("error");

  await switchGitHubOn();

  const reviews: PostedReview[] = [];
  const posted: string[] = [];

  reviewMock(reviews, posted);

  const commentKey = "example/project#3";
  const reviewKey = `review:example/project#8@${sha}`;

  const commentDelivery = {
    installationId: 7,
    repository: "example/project",
    number: 3,
    commentId: 900,
    sender: "trusted",
    content: "Read the README",
  };

  const reviewDelivery = {
    kind: "review" as const,
    installationId: 7,
    repository: "example/project",
    number: 8,
    sha,
    sender: "trusted",
  };

  expect(await inboxOf(commentKey).accept(commentKey, commentDelivery)).toEqual({
    accepted: true,
    duplicate: false,
  });
  expect(await inboxOf(reviewKey).accept(reviewKey, reviewDelivery)).toEqual({
    accepted: true,
    duplicate: false,
  });

  await drainInbox(commentKey);
  await drainInbox(reviewKey);

  await expect.poll(() => reviews.length, { timeout: 30_000 }).toBe(1);
  await expect.poll(() => posted.length, { timeout: 30_000 }).toBe(1);

  const threads = await threadsOf();

  const homes = [
    String(threads?.threads[commentKey]?.publicId),
    String(threads?.threads[reviewKey]?.publicId),
  ];

  expect(homes.every((home) => home.length > 0)).toBe(true);

  const forbidden = [
    "private-installation-token",
    secret,
    access,
    "test-refresh",
    pem.split("\n")[1] ?? "unused",
  ];

  const inboxes = new Set([githubInboxName(commentKey), githubInboxName(reviewKey)]);

  const objects = [...homes.map((home) => sessionObjectNameOf(home)), ...inboxes];

  for (const name of objects) {
    const dump = await dumpOf(name);

    expect(dump.length).toBeGreaterThan(inboxes.has(name) ? 100 : 2_000);

    for (const value of forbidden) expect(dump).not.toContain(value);
  }

  expect(await ownerKeysWithPrefix("create-open-github:")).toEqual([]);
}, 120_000);
