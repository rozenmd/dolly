import { createPrivateKey } from "node:crypto";
import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { ConversationId } from "@earendil-works/pi-durable";
import { mockFetch } from "./titles";
import { sessionObjectNameOf } from "./session-id";
import { headers, signIn } from "./session";
import { branchFor } from "../src/workspace";
import { AUTOMATIC_REVIEW_MARKER } from "../src/github-review";
import type { GitHubRequest } from "../src/github-contracts";
import { pullSummaryKey, READY_FRESH_MS } from "../src/pull-summary";
import { remoteProjection, remoteRow, type SessionFacts } from "../src/session-facts";
import { advanceScopes, type ListBaselines } from "../src/session-list-updates";
import { mintObjectSessionId } from "../src/session-id";
import type { PullRequestSummary, SavedSession } from "../src/session-contracts";
import type { SessionListCounts } from "../src/session-list";

/**
 * A session that runs in its own Durable Object, its pull request's cached GitHub read, and the
 * sidebar row `owner` serves for it.
 *
 * The row's `pullRequest` and its `pr_ready` badge come from `owner`'s `pull-summary:` cache and
 * its `pr-owner:` claim, neither of which the object that hosts the session can read. The tests
 * below drive the real objects and real storage: a worker opens a pull request with the `github`
 * tool, its facts are pushed to `owner`, and the list and the row route are read through the same
 * functions the web app's routes call. GitHub's API is answered by a fake (there is no real App
 * here), and the model is the fake provider.
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const repository = "example/project";
const WEBHOOK_SECRET = "test-webhook-secret-at-least-32-characters";

const appKeys = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
);

if (!("privateKey" in appKeys)) throw new Error("Expected an RSA key pair");

const exportedKey = await crypto.subtle.exportKey("pkcs8", appKeys.privateKey);

if (!(exportedKey instanceof ArrayBuffer)) throw new Error("Expected PKCS8 bytes");

const pkcs8 = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...new Uint8Array(exportedKey)))}\n-----END PRIVATE KEY-----`;

/** The App `owner` holds, which a session object borrows (github-borrowed.ts). */
const app = {
  id: 42,
  slug: "dolly-test",
  pem: createPrivateKey(pkcs8).export({ type: "pkcs1", format: "pem" }).toString(),
  owner: { login: "example" },
};

const owner = () => env.AGENT.getByName("owner");

/** The head every pull request in these tests sits on. */
const HEAD = "a".repeat(40);

/** The pull request these tests open, and what GitHub currently says about its draft state. */
const pull = { number: 8, draft: true };

/** What one GitHub read of the pull request says: the summary's title and diff size. */
const summary = { title: "Change", additions: 2, deletions: 1, changedFiles: 2 };

/** The head branch each pull request was opened from, as GitHub reports it back. */
const refs = new Map<number, string>();

/** A summary read that fails: the cached entry keeps the `checked` a test rewound. */
let summaryFails = false;

/** Whether the next model turn opens a pull request, or just answers. */
let opensPull = true;

/** A pull request this test says someone else opened, by number: the author check's fixture. */
const foreign = new Set<number>();

/** Pull requests opened in this test, so a second open gets a number of its own. */
let opened = 0;

function fakeGitHub(url: URL, init: RequestInit | undefined) {
  const path = url.pathname;
  const method = init?.method ?? "GET";
  const body = String(init?.body ?? "");

  if (path === "/app/installations")
    return Response.json([{ id: 7, account: { login: "example" } }]);

  if (path.endsWith("/access_tokens"))
    return Response.json({
      token: "installation-token",
      expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    });

  if (path === "/installation/repositories")
    return Response.json({
      repositories: [
        {
          full_name: repository,
          default_branch: "main",
          private: false,
          visibility: "public",
          description: "Example",
        },
      ],
    });

  if (path === `/repos/${repository}/installation`) return Response.json({ id: 7 });

  if (path === `/repos/${repository}`)
    return Response.json({ default_branch: "main", private: false });

  if (path === `/repos/${repository}/pulls` && method === "POST") {
    const number = pull.number + opened;

    opened += 1;
    // SAFETY: this fake only ever answers the request body the GitHub layer sends: `{ head }`.
    refs.set(number, (JSON.parse(body) as { head: string }).head);

    return Response.json(
      { number, html_url: `https://github.com/${repository}/pull/${number}` },
      { status: 201 },
    );
  }

  const pullPath = path.match(new RegExp(`^/repos/${repository}/pulls/(\\d+)$`));

  if (pullPath) {
    const number = Number(pullPath[1]);

    if (!refs.has(number) && number !== pull.number)
      return new Response("Not Found", { status: 404 });

    return Response.json({
      number,
      node_id: "PR_node",
      html_url: `https://github.com/${repository}/pull/${number}`,
      title: summary.title,
      body: "Details",
      state: "open",
      draft: pull.draft,
      merged: false,
      mergeable: true,
      mergeable_state: "clean",
      user: { login: foreign.has(number) ? "someone-else" : "dolly-test[bot]" },
      base: { ref: "main", sha: "f".repeat(40) },
      head: {
        ref: refs.get(number) ?? branchFor(String(number)),
        sha: HEAD,
        repo: { full_name: repository },
      },
    });
  }

  if (path === `/repos/${repository}/commits/${HEAD}/check-runs`)
    return Response.json({
      total_count: 1,
      check_runs: [
        {
          id: 71,
          name: "verify",
          status: "completed",
          conclusion: "success",
          app: { slug: "github-actions" },
        },
      ],
    });

  if (path === `/repos/${repository}/commits/${HEAD}/status`)
    return Response.json({ state: "success", statuses: [] });

  if (path === "/graphql") {
    if (body.includes("markPullRequestReadyForReview")) {
      pull.draft = false;

      return Response.json({
        data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } },
      });
    }

    // The pull request summary the sidebar's cached read stores (`PULL_SUMMARY_QUERY`).
    if (body.includes("statusCheckRollup")) {
      if (summaryFails) return new Response("GitHub is down", { status: 500 });

      return Response.json({
        data: {
          repository: {
            pullRequest: {
              state: "OPEN",
              isDraft: false,
              title: summary.title,
              additions: summary.additions,
              deletions: summary.deletions,
              changedFiles: summary.changedFiles,
              headRefOid: HEAD,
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
              // The automatic review of this head, so readiness holds whether or not the
              // repository requires one (`pullReady` only checks it when it is required).
              reviews: {
                nodes: [
                  {
                    author: { login: "dolly-test[bot]", __typename: "Bot" },
                    body: AUTOMATIC_REVIEW_MARKER,
                    commit: { oid: HEAD },
                  },
                ],
              },
              reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] },
            },
          },
        },
      });
    }

    // Every other thread read (the gate's and the draft sweep's): no review threads at all.
    return Response.json({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] },
          },
        },
      },
    });
  }

  return Response.json({ message: `Unexpected ${method} ${path}` }, { status: 404 });
}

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
    { type: "response.created", response: { id: "resp_owner", status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_owner",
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

/** A Codex Responses stream: an answer, or a call to one tool. */
const answer = (text: string) =>
  sse({
    type: "message",
    id: "msg_owner",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  });

const toolCall = (name: string, args: ToolInput) =>
  sse({
    type: "function_call",
    id: `fc_${name}`,
    call_id: `call_${name}`,
    name,
    arguments: JSON.stringify(args),
  });

type ModelRequest = typeof ModelRequestSchema.Type;

const ModelRequestSchema = Schema.Struct({ input: Schema.Array(Schema.Unknown) });
const UserMessage = Schema.Struct({ role: Schema.Literal("user"), content: Schema.Unknown });
const ToolOutput = Schema.Struct({ type: Schema.Literal("function_call_output") });

/** The model's request: its latest user message, and whether a tool result came last. */
async function modelRequest(init: RequestInit | undefined) {
  const request: ModelRequest = Schema.decodeUnknownSync(Schema.fromJsonString(ModelRequestSchema))(
    await new Response(init?.body).text(),
  );

  const users = request.input.flatMap((item) =>
    Option.toArray(Schema.decodeUnknownOption(UserMessage)(item)),
  );

  return {
    lastUser: JSON.stringify(users.at(-1)?.content ?? ""),
    lastIsTool: Option.isSome(Schema.decodeUnknownOption(ToolOutput)(request.input.at(-1))),
  };
}

type GitHubOperation = typeof GitHubRequest.Type.operation;

type ToolInput = { operation: GitHubOperation } | { command: string };

/** The branch a remote worker was spawned on, as its briefing names it: the public id it carries. */
const spawnedBranch = (prompt: string) =>
  prompt.match(/dolly\/session-[0-9a-zA-Z][0-9a-zA-Z-]*/)?.[0];

/** The branch the next pull request is opened from: the one the worker's briefing names. */
let openBranch = "dolly/session-local";

const openPull = (branch: string) => ({
  operation: {
    action: "open_pull_request" as const,
    repository,
    branch,
    base: "main",
    title: "Change",
    body: "Details",
  },
});

/**
 * The fake provider: a worker opens a pull request on its first turn with the `github` tool, from
 * the branch its briefing named, and says something short to everything else. A worker told not to
 * open one (`opensPull` false) just answers, so a test can inject the pull request it wants.
 */
function model({ lastUser, lastIsTool }: Awaited<ReturnType<typeof modelRequest>>) {
  if (
    lastUser.includes("[Draft pull request watch]") ||
    lastUser.includes("[Review handoff]") ||
    lastUser.includes("[CI wait")
  )
    return answer("Noted");

  if (!opensPull) return lastIsTool ? answer("Done") : answer("Nothing to do");

  openBranch = spawnedBranch(lastUser) ?? openBranch;

  return lastIsTool ? answer("Opened") : toolCall("github", openPull(openBranch));
}

const ownerStored = (key: string) =>
  runInDurableObject(owner(), (_, state) => state.storage.get(key));

const stored = (name: string, key: string) =>
  runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get(key));

/** A session that lives in `owner`, as the composer creates one. */
async function createSession() {
  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error("owner could not create a session");

  return created.id;
}

/** A worker spawned into its own object through the real setting (session-home.ts). */
async function remoteChild(content = "Open a PR") {
  await owner().setSessionObjects(true);

  const parent = await createSession();

  const spawned = await owner().spawnChild(parent, {
    content,
    requestId: crypto.randomUUID(),
    repo: repository,
    isolatedWorktree: true,
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  const home = sessionObjectNameOf(spawned.id);

  return { parent, publicId: spawned.id, home, stub: env.AGENT.getByName(home) };
}

/** The key `owner` records a pull request's owner under. */
const prOwnerKey = (number = pull.number) => `pr-owner:${repository}#${number}`;

/** The `pull-summary:` key of the pull request these tests open. */
const summaryKey = pullSummaryKey({ repository, number: pull.number });

/**
 * Write the cached GitHub read for one ref, as a refresh would, and — when given — `owner`'s claim
 * record naming the session the ref belongs to. A fresh `checked` keeps the refresh queue off it.
 */
async function seedPull(
  ref: { repository: string; number: number },
  title: string,
  claimed?: string,
) {
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put(pullSummaryKey(ref), {
      summary: { state: "open", title, additions: 1, deletions: 0, changedFiles: 1 },
      checked: Date.now(),
      ready: { head: HEAD, since: Date.now() - 1000 },
    });

    if (claimed !== undefined)
      await state.storage.put(`pr-owner:${ref.repository}#${ref.number}`, claimed);
  });
}

/** The conversation a session object adopted, from its own storage. */
async function adoptedConversation(home: string) {
  // SAFETY: a session object's adoption record is that object's own `AdoptedSession` (agent.ts).
  const adopted = (await stored(home, "session-home:adopted")) as
    | { conversation: ConversationId }
    | undefined;

  if (adopted === undefined) throw new Error("the session object adopted no conversation");

  return adopted.conversation;
}

/** A minimal saved row, for the storage-cost test's `refreshPullsFrom` call. */
const rowOf = (id: string): SavedSession => ({
  id,
  model: "example",
  title: "A session",
  repository: "",
  updatedAt: 1,
});

/** One list row as `owner` serves it, from a real list build. */
async function listRow(publicId: string) {
  return (await owner().sessions()).find((row) => row.id === publicId);
}

/** The stored facts of a session object, as `owner` merged them. */
const factsOf = (publicId: string) => owner().remoteFact(publicId);

/**
 * The listed row once the pull request's cached read has landed: requesting the list is what
 * refreshes the cache (`refreshPullsFrom`), and the merge reads it on the next request.
 */
async function listedWithPull(
  publicId: string,
  settled: (row: SavedSession) => boolean = () => true,
) {
  await expect
    .poll(
      async () => {
        const row = await listRow(publicId);

        if (row === undefined) return "no row";

        if (settled(row)) return "settled";

        // Ask for the list again: the request that missed queues the refresh, the next reads it.
        await owner().sessions();

        return "waiting";
      },
      { timeout: 30_000, interval: 200 },
    )
    .toBe("settled");

  const row = await listRow(publicId);

  if (row === undefined) throw new Error(`no listed row for ${publicId}`);

  return row;
}

/**
 * End the check-suite wait the opened pull request registered, and have the session object push
 * the row again.
 *
 * A real wait settles when its checks, mergeability and reviews do; this fake's GitHub does not
 * carry the review/mergeability state the wait polls for, so the test ends it the way a settled
 * one would (`cancelCiWait`) and asks for the rebuilt row (`refreshSidebarFacts`). The row's
 * status then says the next move is the owner's (`waitingOn: "owner"`), which is when `pr_ready`
 * may stand.
 */
async function checksSettled(publicId: string, home: string) {
  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 30_000 }).toBe(publicId);

  // SAFETY: a session object's adoption record is that object's own `AdoptedSession` (agent.ts),
  // and the conversation it names is a Pi conversation id.
  const adopted = (await stored(home, "session-home:adopted")) as
    | { conversation: ConversationId }
    | undefined;

  if (adopted === undefined) throw new Error("the session object adopted no conversation");

  const child = env.AGENT.getByName(home);

  await expect
    .poll(
      () => runInDurableObject(child, (agent) => agent["ciWaiter"].current(adopted.conversation)),
      { timeout: 20_000, interval: 100 },
    )
    .toMatchObject({ kind: "ci" });

  expect(await child.cancelCiWait(publicId)).toBeDefined();
  await child.refreshSidebarFacts();

  await expect
    .poll(async () => (await factsOf(publicId))?.row.status?.waitingOn, {
      timeout: 30_000,
      interval: 200,
    })
    .toBe("owner");
}

/** Wait until no pull-summary refresh is running in `owner`. */
async function refreshed() {
  await expect
    .poll(() => runInDurableObject(owner(), (agent) => agent["pullSummaryRefresh"] === undefined), {
      timeout: 30_000,
      interval: 100,
    })
    .toBe(true);
}

beforeEach(async () => {
  await reset();
  await signIn();

  opened = 0;
  summaryFails = false;
  opensPull = true;
  openBranch = "dolly/session-local";
  refs.clear();
  foreign.clear();
  pull.number = 8;
  pull.draft = true;

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      // Outlives the test, so no OAuth refresh (which would need a write) is attempted.
      expires: Date.now() + 30 * 86_400_000,
    });
    await state.storage.put("github:connected", { app, repositories: [repository] });
    await state.storage.put("github:accounts", ["example"]);
    await state.storage.put("github:webhook", { secret: WEBHOOK_SECRET, senders: ["trusted"] });
    await state.storage.put("github:repositories", [
      { fullName: repository, defaultBranch: "main", private: false, description: null },
    ]);
  });

  mockFetch(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.hostname === "api.github.com") return fakeGitHub(url, init);

    return model(await modelRequest(init));
  });
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("lists a session object's pull request with its state, title and ready badge", async () => {
  // The test-only drift check compares the stored list with a live build; the merged remote row
  // must not read as a difference (its badge is merged on both sides).
  const warnings = vi.spyOn(console, "warn");
  const { publicId, home } = await remoteChild();

  await checksSettled(publicId, home);

  // Its own push carries the pull request and the status that says it no longer waits on CI:
  // both are what `owner` merges the cached read and the badge over.
  await expect
    .poll(
      async () => {
        const facts = await factsOf(publicId);

        return {
          pull: facts?.row.pullRequest !== undefined,
          waits: facts?.row.status?.waitingOn,
        };
      },
      { timeout: 30_000, interval: 100 },
    )
    .toEqual({ pull: true, waits: "owner" });

  const row = await listedWithPull(publicId, (settled) => settled.pullRequest?.state !== undefined);

  // The reference the object pushed, with the cached GitHub read merged over it — the same fields
  // a session hosted in `owner` shows.
  expect(row.pullRequest).toEqual({
    repository,
    number: pull.number,
    url: `https://github.com/${repository}/pull/${pull.number}`,
    state: "open",
    title: summary.title,
    additions: summary.additions,
    deletions: summary.deletions,
    changedFiles: summary.changedFiles,
  });

  // And the badge `owner` alone can decide: the pull request is open, not a draft, every check on
  // its head passed, it merges cleanly and nothing is unresolved.
  expect(row.attention).toMatchObject({ reason: "pr_ready", at: expect.any(Number) });

  // The cached read's freshness is the badge's expiry, and it reaches the list's own clock: the
  // stored list is rebuilt when the read stops being trusted, not served past the badge's window.
  await refreshed();

  const cached = await ownerStored(summaryKey);

  if (cached === undefined) throw new Error("the pull summary was never cached");

  // SAFETY: the entry was just read from the key `refreshPullsFrom` writes (`CachedPullSummary`).
  const checked = (cached as { checked: number }).checked;

  expect(await runInDurableObject(owner(), (agent) => agent["nextListExpiry"])).toBe(
    checked + READY_FRESH_MS,
  );

  // No live-vs-stored difference for a remote row that names a pull request.
  expect(warnings.mock.calls.filter(([event]) => event === "session_list_drift")).toEqual([]);
}, 60_000);

it("answers the row route with the row the list serves, pull fields included", async () => {
  const { publicId, home } = await remoteChild();

  await checksSettled(publicId, home);

  const row = await listedWithPull(publicId, (settled) => settled.attention?.reason === "pr_ready");

  const response = await SELF.fetch(`https://worker/api/sessions/${publicId}/row`, { headers });

  expect(response.status).toBe(200);

  const route = await response.text();

  expect(JSON.parse(route)).toEqual(JSON.parse(JSON.stringify(row)));
  // The route needed `owner`'s answer for it: the cached read is not in the session object.
  expect(await stored(sessionObjectNameOf(publicId), summaryKey)).toBeUndefined();
}, 60_000);

it("clears the ready badge when the owner sees it, and keeps it cleared", async () => {
  const { home, publicId } = await remoteChild();

  await checksSettled(publicId, home);

  await listedWithPull(publicId, (settled) => settled.attention?.reason === "pr_ready");

  // Opening the session: the web app's "seen" write, routed to the object that hosts it.
  const seen = Date.now();

  const marked = await SELF.fetch(`https://worker/api/sessions/${publicId}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ seen }),
  });

  expect(marked.status).toBe(200);

  // It reaches `owner` in the facts (`seenAt`), and the badge is gone on the next build.
  await expect
    .poll(async () => (await factsOf(publicId))?.seenAt, { timeout: 30_000, interval: 100 })
    .toBeGreaterThanOrEqual(seen);

  const cleared = await listedWithPull(publicId, (settled) => settled.attention === undefined);

  expect(cleared.attention).toBeUndefined();
  // The pull request itself is still shown: only the badge the owner has seen goes.
  expect(cleared.pullRequest?.state).toBe("open");

  // A later change pushes again with the same seenAt: the badge must not come back.
  const renamed = await SELF.fetch(`https://worker/api/sessions/${publicId}/title`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ title: "Seen already" }),
  });

  expect(renamed.status).toBe(200);

  await expect
    .poll(async () => (await factsOf(publicId))?.row.title, { timeout: 30_000, interval: 100 })
    .toBe("Seen already");

  const later = await listedWithPull(publicId, (settled) => settled.title === "Seen already");

  expect(later.attention).toBeUndefined();
  expect(await stored(home, summaryKey)).toBeUndefined();
}, 60_000);

it("drops the ready badge once its cached read is older than the freshness window", async () => {
  const { publicId, home } = await remoteChild();

  await checksSettled(publicId, home);

  await listedWithPull(publicId, (settled) => settled.attention?.reason === "pr_ready");
  await refreshed();

  // A read from before the freshness window, and a GitHub that cannot refresh it: the badge must
  // go when its read stops being trusted, while the state it last read is still shown.
  const cached = await ownerStored(summaryKey);

  if (cached === undefined) throw new Error("the pull summary was never cached");

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(summaryKey, {
      // SAFETY: the entry was just read from this key; it is a `CachedPullSummary`.
      ...(cached as { summary: unknown; checked: number; ready?: unknown }),
      checked: Date.now() - READY_FRESH_MS - 60_000,
    }),
  );

  summaryFails = true;

  const stale = await listedWithPull(publicId, (settled) => settled.attention === undefined);

  expect(stale.attention).toBeUndefined();
  expect(stale.pullRequest).toMatchObject({ state: "open", title: summary.title });
}, 60_000);

it("serves no pull request a push cannot claim, and keeps the one it can", async () => {
  opensPull = false;

  const { publicId } = await remoteChild("Investigate");

  // Wait for the object's own first push, then build the push this test wants: one that names a
  // pull request.
  await expect.poll(async () => (await factsOf(publicId))?.seq, { timeout: 30_000 }).toBeDefined();

  const facts = await factsOf(publicId);

  if (facts === undefined) throw new Error("no facts pushed yet");

  const pushed = {
    ...facts,
    seq: facts.seq + 100,
    row: {
      ...facts.row,
      pullRequest: {
        repository,
        number: pull.number,
        url: `https://github.com/${repository}/pull/${pull.number}`,
      },
    },
  };

  // `owner` recorded this pull request for another session: the push may not claim it. The record
  // is a decimal conversation id here — what `pullOwned` writes for a session `owner` hosts — and
  // it can never vouch for an object-hosted session's public id.
  await runInDurableObject(owner(), (_, state) => state.storage.put(prOwnerKey(), 42_424));

  expect(await owner().sessionFacts(pushed)).toMatchObject({ stored: true });
  expect((await factsOf(publicId))?.row.pullRequest).toBeUndefined();
  expect((await listRow(publicId))?.pullRequest).toBeUndefined();

  const hidden = await SELF.fetch(`https://worker/api/sessions/${publicId}/row`, { headers });

  expect(hidden.status).toBe(200);
  expect(JSON.parse(await hidden.text())).not.toHaveProperty("pullRequest");

  // The record is what decides: written for this session, the same row is kept.
  await runInDurableObject(owner(), (_, state) => state.storage.put(prOwnerKey(), publicId));

  expect(await owner().sessionFacts({ ...pushed, seq: pushed.seq + 100 })).toMatchObject({
    stored: true,
  });
  expect((await factsOf(publicId))?.row.pullRequest).toMatchObject({
    repository,
    number: pull.number,
  });
  expect((await listRow(publicId))?.pullRequest).toMatchObject({
    repository,
    number: pull.number,
  });
}, 60_000);

it("shows a stored pull request only once owner's record claims it", async () => {
  const id = mintObjectSessionId();
  const ref = { repository, number: 77, url: `https://github.com/${repository}/pull/77` };

  const seeded: SessionFacts = {
    publicId: id,
    seq: 1,
    running: false,
    at: 1,
    row: { ...rowOf(id), title: "Pre-gate", pullRequest: ref },
  };

  // A row stored by an older build, before the push intake checked the claim: it carries a
  // `pullRequest` with no `pr-owner:` record behind it. `owner` serves what main served for it.
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put({
      "homes:any": true,
      [`remote-facts:${id}`]: seeded,
      [`home:${id}`]: sessionObjectNameOf(id),
      [`child-parent:${id}`]: "parent",
      [pullSummaryKey(ref)]: {
        summary: { state: "open", title: summary.title },
        checked: Date.now(),
        ready: { head: HEAD, since: Date.now() - 1000 },
      },
    });
  });

  // The list merges remote facts once a home is recorded; `hasHomes` is what a restarted owner
  // reads at startup, and here the seed wrote the flag after this instance was constructed.
  expect(await owner().hasHomes()).toBe(true);

  const before = await listRow(id);

  // The reference exactly as it was stored: no summary, no badge, nothing merged after the fact.
  expect(before?.pullRequest).toEqual(ref);
  expect(before?.attention).toBeUndefined();

  // The same row pushed now is checked and stamped, and the next build merges over it.
  await runInDurableObject(owner(), (_, state) => state.storage.put(prOwnerKey(77), id));

  expect(
    await owner().sessionFacts({
      ...seeded,
      seq: 2,
      row: { ...seeded.row, status: { text: "Ready", waitingOn: "owner", at: 1 } },
    }),
  ).toMatchObject({ stored: true });

  const after = await listRow(id);

  expect(after?.pullRequest).toMatchObject({
    repository,
    number: 77,
    state: "open",
    title: summary.title,
  });
  expect(after?.attention).toMatchObject({ reason: "pr_ready" });
}, 60_000);

it("strips a pushed pr_ready badge and keeps every other attention reason", async () => {
  opensPull = false;

  const { publicId } = await remoteChild("Investigate");

  await expect.poll(async () => (await factsOf(publicId))?.seq, { timeout: 30_000 }).toBeDefined();

  const facts = await factsOf(publicId);

  if (facts === undefined) throw new Error("no facts pushed yet");

  // Only `owner` computes `pr_ready`, from its own cached read: a push cannot set one.
  expect(
    await owner().sessionFacts({
      ...facts,
      seq: facts.seq + 100,
      row: { ...facts.row, attention: { reason: "pr_ready", at: Date.now() } },
    }),
  ).toMatchObject({ stored: true });
  expect((await factsOf(publicId))?.row.attention).toBeUndefined();

  // Every other reason is the session's own state, and is kept as it was.
  expect(
    await owner().sessionFacts({
      ...facts,
      seq: facts.seq + 200,
      row: { ...facts.row, attention: { reason: "failed", at: Date.now(), detail: "boom" } },
    }),
  ).toMatchObject({ stored: true });
  expect((await factsOf(publicId))?.row.attention).toMatchObject({
    reason: "failed",
    detail: "boom",
  });
}, 60_000);

it("answers the row route only for the ref its live row names, once owner claims it", async () => {
  opensPull = false;

  const { publicId, home } = await remoteChild("Investigate");

  await expect.poll(async () => (await factsOf(publicId))?.seq, { timeout: 30_000 }).toBeDefined();

  const facts = await factsOf(publicId);

  if (facts === undefined) throw new Error("no facts pushed yet");

  const earlier = { repository, number: 41, url: `https://github.com/${repository}/pull/41` };
  const live = { repository, number: 42, url: `https://github.com/${repository}/pull/42` };

  // The push that landed names #41, and `owner`'s record claims it: the list serves #41.
  await seedPull(earlier, "Earlier", publicId);
  expect(
    await owner().sessionFacts({
      ...facts,
      seq: facts.seq + 10,
      row: { ...facts.row, pullRequest: earlier },
    }),
  ).toMatchObject({ stored: true });
  await expect
    .poll(async () => (await listRow(publicId))?.pullRequest?.number, { timeout: 10_000 })
    .toBe(41);

  // The object's own live row names #42 — the pull request it just opened — before any push
  // naming #42 landed. The route must answer #42: not swap in #41's cached read, not drop the ref.
  const conversation = await adoptedConversation(home);

  await runInDurableObject(env.AGENT.getByName(home), (_, state) =>
    state.storage.put(`session-created-pr:${conversation}`, live),
  );

  const before = await SELF.fetch(`https://worker/api/sessions/${publicId}/row`, { headers });

  expect(before.status).toBe(200);

  const row = JSON.parse(await before.text());

  // #42 is not claimed yet: the route shows no pull request at all, exactly as the list does with
  // an unclaimed ref. It never falls back to #41, and it does not keep a ref owner does not vouch
  // for (a refused claim looks the same to `owner`: its record names no session).
  expect(row).not.toHaveProperty("pullRequest");
  expect(row.attention).toBeUndefined();

  // Once the claim and a push naming #42 land, route and list agree. The push is the one the
  // object would send (its row, with the ref it now shows), at a sequence past the first push's:
  // this test's own pushes must stay the newest ones `owner` holds.
  await seedPull(live, "Later", publicId);

  expect(
    await owner().sessionFacts({
      ...facts,
      seq: facts.seq + 20,
      row: { ...facts.row, pullRequest: live },
    }),
  ).toMatchObject({ stored: true });

  const listed = await listedWithPull(
    publicId,
    (settled) => settled.pullRequest?.title === "Later",
  );

  const after = await SELF.fetch(`https://worker/api/sessions/${publicId}/row`, { headers });

  expect(after.status).toBe(200);
  expect(JSON.parse(await after.text())).toEqual(JSON.parse(JSON.stringify(listed)));
  expect(listed.pullRequest).toMatchObject({ repository, number: 42, state: "open" });
}, 60_000);

it("hides a live row's ref that owner's record gives to another session", async () => {
  opensPull = false;

  const { publicId, home } = await remoteChild("Investigate");

  await expect.poll(async () => (await factsOf(publicId))?.seq, { timeout: 30_000 }).toBeDefined();

  const facts = await factsOf(publicId);

  if (facts === undefined) throw new Error("no facts pushed yet");

  const ref = { repository, number: 66, url: `https://github.com/${repository}/pull/66` };
  const conversation = await adoptedConversation(home);

  // The object opened #66 and records it locally; `owner`'s record for that ref names another
  // session, which is what a refused claim looks like from the list's side (`sessionFacts`).
  await runInDurableObject(env.AGENT.getByName(home), (_, state) =>
    state.storage.put(`session-created-pr:${conversation}`, ref),
  );
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(prOwnerKey(66), "another-session"),
  );

  const response = await SELF.fetch(`https://worker/api/sessions/${publicId}/row`, { headers });

  expect(response.status).toBe(200);

  const body = JSON.parse(await response.text());

  expect(body).not.toHaveProperty("pullRequest");
  expect(body.attention).toBeUndefined();

  // The push naming the same ref is stored without it, so the list shows it no more than the route.
  await env.AGENT.getByName(home).refreshSidebarFacts();

  await expect
    .poll(async () => (await factsOf(publicId))?.seq, { timeout: 30_000, interval: 100 })
    .toBeGreaterThan(facts.seq);

  expect((await factsOf(publicId))?.row.pullRequest).toBeUndefined();
  expect((await listRow(publicId))?.pullRequest).toBeUndefined();
}, 60_000);

it("masks a cached title with the secrets the push was masked with", async () => {
  const { publicId, home } = await remoteChild();

  await checksSettled(publicId, home);
  await listedWithPull(publicId, (settled) => settled.attention?.reason === "pr_ready");
  await refreshed();

  const secret = "zzz-title-secret-value";
  const cached = await ownerStored(summaryKey);

  if (cached === undefined) throw new Error("the pull summary was never cached");

  // SAFETY: the entry was just read from the key `refreshPullsFrom` writes (`CachedPullSummary`).
  const held = cached as { summary: PullRequestSummary; checked: number; ready?: unknown };

  await runInDurableObject(owner(), async (agent, state) => {
    await state.storage.put(summaryKey, {
      ...held,
      summary: { ...held.summary, title: `Investigate ${secret}` },
    });
    // A value saved as an api-key credential is one `owner`'s list masks; writing storage directly
    // has to invalidate the list itself (redaction-secrets.ts).
    await state.storage.put("credential:anthropic", { type: "api_key", key: secret });
    agent["redaction"]?.invalidate();
  });

  // The list masks the merged GitHub title exactly as it masked the row the push carried.
  const row = await listedWithPull(
    publicId,
    (settled) => settled.pullRequest?.title === "Investigate [redacted]",
  );

  expect(row.pullRequest?.title).toBe("Investigate [redacted]");

  // And so does the route, which proves the answer `owner` gives it is masked on this side.
  const response = await SELF.fetch(`https://worker/api/sessions/${publicId}/row`, { headers });

  expect(response.status).toBe(200);

  const body = await response.text();

  expect(body).not.toContain(secret);
  expect(JSON.parse(body).pullRequest.title).toBe("Investigate [redacted]");
}, 60_000);

it("publishes the merged pull read and its badge expiry in the feed projection", () => {
  const id = mintObjectSessionId();

  const ref = {
    repository,
    number: pull.number,
    url: `https://github.com/${repository}/pull/${pull.number}`,
  };

  const checked = Date.now();
  const counts: SessionListCounts = { active: 1, archived: 0, reviews: 0, all: 1, pinned: 0 };

  const facts: SessionFacts = {
    publicId: id,
    seq: 1,
    running: false,
    at: 1,
    pullClaimed: true,
    row: {
      ...rowOf(id),
      title: "Remote",
      status: { text: "Ready", waitingOn: "owner", at: 1 },
      pullRequest: ref,
    },
  };

  const baselines: ListBaselines = new Map([
    [
      "active",
      { version: 7, rows: [remoteRow(facts, undefined)], counts, builtAt: 1, expiresAt: Infinity },
    ],
  ]);

  const projected = remoteProjection(facts, undefined, counts, {
    cached: {
      summary: { state: "open", title: summary.title, additions: 1, deletions: 0, changedFiles: 1 },
      checked,
      ready: { head: HEAD, since: checked - 1000 },
    },
    now: checked,
    secrets: [],
  });

  // The delta carries the merged fields a rebuild would serve...
  expect(projected.row.pullRequest).toEqual({
    ...ref,
    state: "open",
    title: summary.title,
    additions: 1,
    deletions: 0,
    changedFiles: 1,
  });
  expect(projected.row.attention).toMatchObject({ reason: "pr_ready" });
  // ...and the badge's finite expiry, so a warm sidebar rebuilds when the read lapses.
  expect(projected.expiresAt).toBe(checked + READY_FRESH_MS);

  expect(advanceScopes(baselines, 7, 8, [], [projected])).toBe("advanced");

  const cachedRow = baselines.get("active")?.rows[0];

  expect(cachedRow?.pullRequest).toMatchObject({
    repository,
    number: pull.number,
    title: "Change",
  });
  expect(cachedRow?.attention).toMatchObject({ reason: "pr_ready" });
  expect(baselines.get("active")?.expiresAt).toBe(checked + READY_FRESH_MS);
});

it("converges when the claim lands after the push that named its pull request", async () => {
  opensPull = false;

  const { publicId, home } = await remoteChild("Investigate");

  await expect.poll(async () => (await factsOf(publicId))?.seq, { timeout: 30_000 }).toBeDefined();

  const ref = {
    repository,
    number: pull.number,
    url: `https://github.com/${repository}/pull/${pull.number}`,
  };

  // The object built this row before `owner`'s claim existed: the push is stored without the ref,
  // exactly as a push racing the claim is.
  const conversation = await adoptedConversation(home);

  await runInDurableObject(env.AGENT.getByName(home), (_, state) =>
    state.storage.put(`session-created-pr:${conversation}`, ref),
  );
  await env.AGENT.getByName(home).refreshSidebarFacts();

  await expect
    .poll(async () => (await factsOf(publicId))?.row.pullRequest, {
      timeout: 30_000,
      interval: 100,
    })
    .toBeUndefined();

  // GitHub confirms the pull request on the branch this session was given, so the claim is
  // accepted; its ask makes the object push again, and the stored row converges now.
  refs.set(pull.number, branchFor(publicId));

  expect(
    await owner().pullOwned({
      sessionPublicId: publicId,
      repository,
      number: pull.number,
      branch: branchFor(publicId),
      attempts: 0,
    }),
  ).toMatchObject({ ok: true });

  await expect
    .poll(async () => (await factsOf(publicId))?.row.pullRequest?.number, {
      timeout: 30_000,
      interval: 100,
    })
    .toBe(pull.number);

  expect((await factsOf(publicId))?.pullClaimed).toBe(true);
  expect((await listRow(publicId))?.pullRequest).toMatchObject({ repository, number: pull.number });
}, 60_000);

it("reads no batched pull cache inside a refresh window when nothing is in its own object", async () => {
  // A session in `owner` that shows a pull request, so the refresh queue has a key it would read.
  // The session object setting is never turned on: `hasHomes` is false, exactly as on main.
  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error("owner could not create a session");

  await runInDurableObject(owner(), async (agent) => {
    const conversation = await agent["ctx"].storage.get<number>(`session:${created.id}`);

    if (conversation === undefined) throw new Error("the session has no conversation");

    // SAFETY: the id is read from `owner`'s own `session:` alias, which maps to a conversation.
    const id = conversation as ConversationId;

    await agent["ctx"].storage.put(`session-created-pr:${id}`, {
      repository,
      number: pull.number,
      url: `https://github.com/${repository}/pull/${pull.number}`,
    });
    // The cached read the row builder merges, written as a refresh would.
    await agent["ctx"].storage.put(summaryKey, {
      summary: { state: "open", title: summary.title },
      checked: Date.now(),
    });
  });

  await runInDurableObject(owner(), async (agent, state) => {
    // SAFETY: the runtime storage object's prototype is where Miniflare's get lives.
    const prototype = Object.getPrototypeOf(state.storage);
    const get = vi.spyOn(prototype, "get");
    const pending = Promise.withResolvers<void>();

    const batchedPullReads = () =>
      get.mock.calls.filter(
        (call) =>
          Array.isArray(call[0]) && call[0].some((key) => String(key).startsWith("pull-summary:")),
      );

    const scalarPullReads = () =>
      get.mock.calls.filter(
        (call) => !Array.isArray(call[0]) && String(call[0]).startsWith("pull-summary:"),
      );

    // A refresh is in flight: main short-circuits before its *batched* read, and so must a build
    // with nothing homed. The row builder's own scalar read of the one pull request it shows is
    // main's too — it is how a local row merges its cached state — so it stays.
    agent["pullSummaryRefresh"] = pending.promise;

    try {
      await agent.sessionsPage("all");

      expect(batchedPullReads()).toEqual([]);
      expect(scalarPullReads()).toHaveLength(1);

      // Outside the window the same call reads the one batched get it always did, so the empty
      // batch above is the short-circuit and not a fixture with no pull request.
      agent["pullSummaryRefresh"] = undefined;
      get.mockClear();

      await agent["refreshPullsFrom"]([
        {
          ...rowOf(created.id),
          pullRequest: {
            repository,
            number: pull.number,
            url: `https://github.com/${repository}/pull/${pull.number}`,
          },
        },
      ]);

      expect(batchedPullReads()).toHaveLength(1);
    } finally {
      pending.resolve();
    }
  });
}, 60_000);
