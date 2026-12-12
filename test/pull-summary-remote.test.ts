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

const app = {
  id: 42,
  slug: "dolly-test",
  pem: createPrivateKey(pkcs8).export({ type: "pkcs1", format: "pem" }).toString(),
  owner: { login: "example" },
};

const owner = () => env.AGENT.getByName("owner");

const HEAD = "a".repeat(40);

const pull = { number: 8, draft: true };

const summary = { title: "Change", additions: 2, deletions: 1, changedFiles: 2 };

const refs = new Map<number, string>();

let summaryFails = false;

let opensPull = true;

const foreign = new Set<number>();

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

const spawnedBranch = (prompt: string) =>
  prompt.match(/dolly\/session-[0-9a-zA-Z][0-9a-zA-Z-]*/)?.[0];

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

async function createSession() {
  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error("owner could not create a session");

  return created.id;
}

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

const prOwnerKey = (number = pull.number) => `pr-owner:${repository}#${number}`;

const summaryKey = pullSummaryKey({ repository, number: pull.number });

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

async function adoptedConversation(home: string) {
  // SAFETY: a session object's adoption record is that object's own `AdoptedSession` (agent.ts).
  const adopted = (await stored(home, "session-home:adopted")) as
    | { conversation: ConversationId }
    | undefined;

  if (adopted === undefined) throw new Error("the session object adopted no conversation");

  return adopted.conversation;
}

const rowOf = (id: string): SavedSession => ({
  id,
  model: "example",
  title: "A session",
  repository: "",
  updatedAt: 1,
});

async function listRow(publicId: string) {
  return (await owner().sessions()).find((row) => row.id === publicId);
}

const factsOf = (publicId: string) => owner().remoteFact(publicId);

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

  const warnings = vi.spyOn(console, "warn");
  const { publicId, home } = await remoteChild();

  await checksSettled(publicId, home);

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

  expect(row.attention).toMatchObject({ reason: "pr_ready", at: expect.any(Number) });

  await refreshed();

  const cached = await ownerStored(summaryKey);

  if (cached === undefined) throw new Error("the pull summary was never cached");

  // SAFETY: the entry was just read from the key `refreshPullsFrom` writes (`CachedPullSummary`).
  const checked = (cached as { checked: number }).checked;

  expect(await runInDurableObject(owner(), (agent) => agent["nextListExpiry"])).toBe(
    checked + READY_FRESH_MS,
  );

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
                                                                                            
  expect(await stored(sessionObjectNameOf(publicId), summaryKey)).toBeUndefined();
}, 60_000);

it("clears the ready badge when the owner sees it, and keeps it cleared", async () => {
  const { home, publicId } = await remoteChild();

  await checksSettled(publicId, home);

  await listedWithPull(publicId, (settled) => settled.attention?.reason === "pr_ready");

  const seen = Date.now();

  const marked = await SELF.fetch(`https://worker/api/sessions/${publicId}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ seen }),
  });

  expect(marked.status).toBe(200);

  await expect
    .poll(async () => (await factsOf(publicId))?.seenAt, { timeout: 30_000, interval: 100 })
    .toBeGreaterThanOrEqual(seen);

  const cleared = await listedWithPull(publicId, (settled) => settled.attention === undefined);

  expect(cleared.attention).toBeUndefined();
                                                                                    
  expect(cleared.pullRequest?.state).toBe("open");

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

  await runInDurableObject(owner(), (_, state) => state.storage.put(prOwnerKey(), 42_424));

  expect(await owner().sessionFacts(pushed)).toMatchObject({ stored: true });
  expect((await factsOf(publicId))?.row.pullRequest).toBeUndefined();
  expect((await listRow(publicId))?.pullRequest).toBeUndefined();

  const hidden = await SELF.fetch(`https://worker/api/sessions/${publicId}/row`, { headers });

  expect(hidden.status).toBe(200);
  expect(JSON.parse(await hidden.text())).not.toHaveProperty("pullRequest");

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

  expect(await owner().hasHomes()).toBe(true);

  const before = await listRow(id);

  expect(before?.pullRequest).toEqual(ref);
  expect(before?.attention).toBeUndefined();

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

  expect(
    await owner().sessionFacts({
      ...facts,
      seq: facts.seq + 100,
      row: { ...facts.row, attention: { reason: "pr_ready", at: Date.now() } },
    }),
  ).toMatchObject({ stored: true });
  expect((await factsOf(publicId))?.row.attention).toBeUndefined();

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

  const conversation = await adoptedConversation(home);

  await runInDurableObject(env.AGENT.getByName(home), (_, state) =>
    state.storage.put(`session-created-pr:${conversation}`, live),
  );

  const before = await SELF.fetch(`https://worker/api/sessions/${publicId}/row`, { headers });

  expect(before.status).toBe(200);

  const row = JSON.parse(await before.text());

  expect(row).not.toHaveProperty("pullRequest");
  expect(row.attention).toBeUndefined();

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

    await state.storage.put("credential:anthropic", { type: "api_key", key: secret });
    agent["redaction"]?.invalidate();
  });

  const row = await listedWithPull(
    publicId,
    (settled) => settled.pullRequest?.title === "Investigate [redacted]",
  );

  expect(row.pullRequest?.title).toBe("Investigate [redacted]");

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

  expect(projected.row.pullRequest).toEqual({
    ...ref,
    state: "open",
    title: summary.title,
    additions: 1,
    deletions: 0,
    changedFiles: 1,
  });
  expect(projected.row.attention).toMatchObject({ reason: "pr_ready" });
                                                                                       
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

    agent["pullSummaryRefresh"] = pending.promise;

    try {
      await agent.sessionsPage("all");

      expect(batchedPullReads()).toEqual([]);
      expect(scalarPullReads()).toHaveLength(1);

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
