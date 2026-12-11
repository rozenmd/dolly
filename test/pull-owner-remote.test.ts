import { createPrivateKey } from "node:crypto";
import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  reset,
  runDurableObjectAlarm,
  runInDurableObject,
  abortAllDurableObjects,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { mockFetch } from "./titles";
import { ingress } from "../src/ingress";
import { GitHubIngress } from "../src/github-ingress";
import type { GitHubRequest } from "../src/github-contracts";
import { sessionObjectNameOf } from "./session-id";
import { mintObjectSessionId } from "../src/session-id";
import { branchFor, ConversationWorkspace, workspaceConfig } from "../src/workspace";
import { PullWatches } from "../src/pull-watch";
import { Agent } from "../src/agent";

/**
 * A pull request a session object opened, and everything that acts on it in `owner`.
 *
 * `owner` is the directory: the object hosting the session records the pull request there by the
 * session's public ID (`pullOwned`), so the review hand-off, the draft sweep and its escalation,
 * the draft-state gate and the CI nudge resolve the owner across objects and deliver through
 * `RemoteSessions.deliver`. Real Durable Objects and real storage throughout; a real GitHub App
 * and the container are not available here, so GitHub's API answers without a request and the
 * model is the fake provider.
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

/** One check run that passed, so the ready gate has proof the head was verified. */
const checkRun = {
  id: 71,
  name: "verify",
  status: "completed",
  conclusion: "success",
  app: { slug: "github-actions" },
};

type Sent = { method: string; path: string; body: string };

/** Every GitHub request GitHub's side of the fake answered, so a test can prove nothing was sent. */
let sent: Sent[] = [];

/** The pull request these tests open, and whether it is still a draft. */
const pull = { number: 8, draft: true, merged: false };

/** What the head's check run concluded: a change to it changes the draft gate on the same head. */
let conclusion = "success";

/** Pull requests opened in this test, so a second open gets a number of its own. */
let opened = 0;

/** The head branch each pull request was opened from, as GitHub reports it back. */
const refs = new Map<number, string>();

/** A pull request this test says someone else opened, by number: the author check's fixture. */
const foreign = new Set<number>();

function fakeGitHub(url: URL, init: RequestInit | undefined) {
  const path = url.pathname;
  const method = init?.method ?? "GET";
  const body = String(init?.body ?? "");

  sent.push({ method, path, body });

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

    // A pull request GitHub does not have: the 404 the claim treats as "not yet, ask again".
    if (!refs.has(number) && number !== pull.number)
      return new Response("Not Found", { status: 404 });

    return Response.json({
      number,
      node_id: "PR_node",
      html_url: `https://github.com/${repository}/pull/${number}`,
      title: "Change",
      body: "Details",
      state: "open",
      draft: pull.draft,
      merged: pull.merged,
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
      check_runs: [{ ...checkRun, conclusion }],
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

    // Every thread read (the gate's and the draft sweep's): no review threads at all.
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

/**
 * The branch a remote worker was spawned on, as its briefing names it: its own public id (a UUID),
 * or the id of the session whose checkout it shares — a conversation id in `owner`.
 */
const spawnedBranch = (prompt: string) =>
  prompt.match(/dolly\/session-[0-9a-zA-Z][0-9a-zA-Z-]*/)?.[0];

/**
 * The branch the next pull request is opened from: the one a spawned worker's briefing names, and
 * for a session of `owner`'s (whose briefing is not rewritten) a stand-in the fake accepts.
 */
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
 * The fake provider: a session opens a pull request on its first turn with the `github` tool, from
 * the branch its briefing named (the claim on it is only accepted for the session's own branch),
 * and says something short to everything else — a draft-watch nudge included, which must not open a
 * second pull request.
 */
function model({ lastUser, lastIsTool }: Awaited<ReturnType<typeof modelRequest>>) {
  if (lastUser.includes("[Draft pull request watch]") || lastUser.includes("[Review handoff]"))
    return answer("Noted");

  openBranch = spawnedBranch(lastUser) ?? openBranch;

  return lastIsTool ? answer("Opened") : toolCall("github", openPull(openBranch));
}

const ownerStored = (key: string) =>
  runInDurableObject(owner(), (_, state) => state.storage.get(key));

const stored = (name: string, key: string) =>
  runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get(key));

const keys = (name: string) =>
  runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);

/** How many times a session's transcript carries `needle`. */
async function occurrences(stub: DurableObjectStub<Agent>, id: string, needle: string) {
  const text = JSON.stringify(await stub.transcript(id));

  return text.split(needle).length - 1;
}

/** A session that lives in `owner`, as the composer creates one. */
async function createSession() {
  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error("owner could not create a session");

  return created.id;
}

/** A worker spawned into its own object through the real setting (session-home.ts). */
async function remoteChild(
  content = "Open a PR",
  options: { shared?: boolean; mode?: "code" | "ask" } = {},
) {
  await owner().setSessionObjects(true);

  const parent = await createSession();

  // A shared worker takes the parent's checkout, so the parent needs one first: a top-level
  // session's branch is named after its public id.
  if (options.shared)
    await runInDurableObject(owner(), async (agent) => {
      const conversation = await agent["ctx"].storage.get<number>(`session:${parent}`);

      if (conversation === undefined) throw new Error("the parent session has no conversation");

      // SAFETY: the id is read from `owner`'s own `session:` alias, which maps to a conversation.
      const id = conversation as ConversationId;

      await agent["harness"].commit(async (tx) => {
        (await tx.doc(ConversationWorkspace, id)).config = workspaceConfig(
          { repository, ref: "main" },
          agent["workspaceNameOf"](id),
        );
      }, BACKGROUND_CONTEXT);
    });

  // A checkout whose branch its briefing names: its own for an isolated worker, the parent's when
  // it shares that checkout — and the claim is accepted for either, because `owner` recorded the
  // branch it handed the child at spawn.
  const spawned = await owner().spawnChild(parent, {
    content,
    requestId: crypto.randomUUID(),
    repo: repository,
    ...(options.mode !== undefined && { mode: options.mode }),
    // The default spawn shares the parent's checkout (coordination.ts `childWorkspace`): isolation
    // is opted into, never assumed, so a test that forgets it exercises the shared path.
    isolatedWorktree: options.shared !== true,
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  const home = sessionObjectNameOf(spawned.id);

  return { parent, publicId: spawned.id, home, stub: env.AGENT.getByName(home) };
}

/** The key `owner` records a pull request's owner under. */
const prOwnerKey = () => `pr-owner:${repository}#${pull.number}`;

/**
 * A worker of that worker: its parent is itself hosted in an object of its own, which is the parent
 * rung `owner` has to resolve from `child-parent:` and `home:`.
 */
async function remoteGrandchild(
  worker: Awaited<ReturnType<typeof remoteChild>>,
  content = "Open a PR",
) {
  const spawned = await worker.stub.spawnChild(worker.publicId, {
    content,
    requestId: crypto.randomUUID(),
    isolatedWorktree: true,
    repo: repository,
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return {
    publicId: spawned.id,
    stub: env.AGENT.getByName(sessionObjectNameOf(spawned.id)),
  };
}

/** The draft watch `owner` keeps for one pull request, read in `owner`'s own document. */
const watchOf = (number: number) =>
  runInDurableObject(owner(), async (agent) => {
    const state = await agent["harness"].snapshot(PullWatches, BACKGROUND_CONTEXT);

    return state?.watches[`${repository}#${number}`];
  });

/** A completed check suite on the pull request, as GitHub sends it to this App. */
type CheckSuiteHook = {
  action: string;
  installation: { id: number };
  repository: { full_name: string };
  check_suite: { head_sha: string; pull_requests: { number: number }[] };
};

const entry = new GitHubIngress(createExecutionContext(), env);

/** A signed GitHub webhook, delivered through the real ingress as GitHub would send it. */
async function githubHook(event: string, body: CheckSuiteHook) {
  const text = JSON.stringify(body);

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(WEBHOOK_SECRET),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signature = new Uint8Array(
    await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text)),
  ).reduce((hex, byte) => hex + byte.toString(16).padStart(2, "0"), "");

  return (
    await ingress.request(
      "https://ingress/hooks/github",
      {
        method: "POST",
        headers: {
          "X-GitHub-Event": event,
          "X-Hub-Signature-256": `sha256=${signature}`,
          "X-GitHub-Delivery": crypto.randomUUID(),
        },
        body: text,
      },
      { INGRESS: entry },
    )
  ).status;
}

beforeEach(async () => {
  await reset();

  sent = [];
  opened = 0;
  openBranch = "dolly/session-local";
  refs.clear();
  foreign.clear();
  conclusion = "success";
  pull.number = 8;
  pull.draft = true;
  pull.merged = false;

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

it("records a remote worker's pull request in owner, by its public ID, once", async () => {
  const { publicId, home, stub } = await remoteChild();

  // The worker opened it in its own object: `owner` knows the pull request is this session's.
  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBe(publicId);

  // Its own copy names its own conversation, which is what lets it change the draft state itself.
  const conversation = await runInDurableObject(
    env.AGENT.getByName(home),
    (agent) => agent["adopted"]?.conversation,
  );

  expect(await stored(home, prOwnerKey())).toBe(conversation);
  expect(await stored(home, `session-created-pr:${conversation}`)).toEqual({
    repository,
    number: pull.number,
    url: `https://github.com/${repository}/pull/${pull.number}`,
  });

  // The registration is answered and kept, so a restart does not resend it.
  expect(await stored(home, `session-pull-owned:${repository}#${pull.number}`)).toMatchObject({
    answeredAt: expect.any(Number),
  });

  // `owner` sweeps it: the watch is registered there, and its alarm is armed for it.
  const watch = await runInDurableObject(owner(), (agent) =>
    agent["harness"].snapshot(PullWatches, BACKGROUND_CONTEXT),
  );

  expect(watch?.watches[`${repository}#${pull.number}`]).toMatchObject({
    opener: publicId,
    stage: "session",
  });
  expect(await ownerStored("draft-watch:next")).toBeTypeOf("number");
  expect(await runInDurableObject(owner(), (_, state) => state.storage.getAlarm())).toBeTypeOf(
    "number",
  );

  // A resent registration is idempotent: the same answer, the same owner.
  expect(
    await owner().pullOwned({
      sessionPublicId: publicId,
      repository,
      number: pull.number,
      branch: branchFor(publicId),
      attempts: 0,
    }),
  ).toEqual({ ok: true });
  expect(await ownerStored(prOwnerKey())).toBe(publicId);

  // An ID this object never spawned cannot claim one.
  expect(
    await owner().pullOwned({
      sessionPublicId: crypto.randomUUID(),
      repository: "example/other",
      number: 9,
      branch: "dolly/session-someone-else",
      attempts: 0,
    }),
  ).toMatchObject({ ok: false, retry: false });
  expect(await ownerStored("pr-owner:example/other#9")).toBeUndefined();
  expect(await occurrences(stub, publicId, "[Draft pull request watch]")).toBe(0);
}, 40_000);

it("keeps the session object's alarm out of the draft sweep, so it cannot fire in a loop", async () => {
  const { home, stub, publicId } = await remoteChild();
  const child = env.AGENT.getByName(home);

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBeDefined();

  // The sweep is `owner`'s: nothing in the session object arms its slot for it, and the key the
  // sweep resumes from is never written there.
  const watcher = await runInDurableObject(child, async (agent, state) => ({
    at: agent["draftWatchAt"],
    alarm: await state.storage.getAlarm(),
  }));

  expect(watcher.at).toBe(Infinity);
  expect(watcher.alarm === null || watcher.alarm > Date.now()).toBe(true);
  expect(await keys(home)).not.toContain("draft-watch:next");

  // Its turn ends, and firing its alarm leaves nothing it armed for a moment that has already
  // passed: with the sweep in this object's own slot, every fire re-armed it in the past again.
  await expect.poll(() => occurrences(stub, publicId, "Opened"), { timeout: 20_000 }).toBe(1);
  await runDurableObjectAlarm(child);

  const armed = await runInDurableObject(child, (_, state) => state.storage.getAlarm());

  expect(armed === null || armed > Date.now()).toBe(true);
}, 40_000);

it("survives a rejected first attempt and an eviction before owner has it", async () => {
  const { home, publicId } = await remoteChild();

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBeDefined();

  const child = env.AGENT.getByName(home);
  const registration = `session-pull-owned:${repository}#${pull.number}`;

  // Forget the claim in `owner`, and make the next registration fail the way an unreachable
  // control plane does.
  await runInDurableObject(owner(), (_, state) => state.storage.delete(prOwnerKey()));

  let failing = true;

  await runInDurableObject(child, (agent) => {
    const original = agent["sendPullOwned"].bind(agent);

    agent["sendPullOwned"] = async (sessionPublicId, record) =>
      failing
        ? { ok: false, retry: true, error: "control plane unreachable" }
        : original(sessionPublicId, record);
  });

  await runInDurableObject(child, (_, state) =>
    state.storage.put(`session-pull-owned:${repository}#${pull.number}`, {
      repository,
      number: pull.number,
      branch: branchFor(publicId),
      at: Date.now(),
    }),
  );
  await runInDurableObject(child, (agent) =>
    agent["pendPullOwned"]({
      repository,
      number: pull.number,
      branch: branchFor(publicId),
      at: Date.now(),
    }),
  );

  // Kept, not lost: the record is still pending and the alarm is armed to retry it.
  expect(
    await runInDurableObject(child, (agent) => ({
      pending: [...agent["pullOwnedClaims"].keys()],
      retryAt: agent["pullOwnedRetryAt"],
    })),
  ).toMatchObject({ pending: [registration], retryAt: expect.any(Number) });
  expect(await ownerStored(prOwnerKey())).toBeUndefined();

  // Its alarm retries: `owner` has the claim, and the record says it answered.
  failing = false;
  expect(await runDurableObjectAlarm(child)).toBe(true);
  await expect
    .poll(() => ownerStored(prOwnerKey()), { timeout: 20_000, interval: 500 })
    .toBe(publicId);
  expect(await stored(home, registration)).toMatchObject({ answeredAt: expect.any(Number) });

  // An eviction between the claim being written and `owner` answering converges the same way: an
  // unanswered record is read back at the next start and resent, once.
  await runInDurableObject(owner(), (_, state) => state.storage.delete(prOwnerKey()));
  await runInDurableObject(child, (_, state) =>
    state.storage.put(registration, {
      repository,
      number: pull.number,
      branch: branchFor(publicId),
      at: Date.now(),
    }),
  );

  await abortAllDurableObjects();

  // Any call restarts the object, which reads its records back and sends what it still owes.
  await env.AGENT.getByName(home)
    .status(1)
    .catch(() => undefined);

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 30_000 }).toBe(publicId);
  expect(await stored(home, registration)).toMatchObject({ answeredAt: expect.any(Number) });
}, 60_000);

it("persists the claim with the local records, so a crash before the send still replays", async () => {
  const { home, publicId } = await remoteChild();

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBe(publicId);

  const child = env.AGENT.getByName(home);

  // The object dies between writing the claim and sending it: the write happened, the RPC did not.
  await runInDurableObject(child, (agent) => {
    agent["pendPullOwned"] = async () => {
      throw new Error("evicted before the claim was sent");
    };
  });

  await child.prompt(publicId, "Open another PR", crypto.randomUUID());

  const second = `pr-owner:${repository}#${pull.number + 1}`;

  // The claim is in this object's storage, unanswered, and `owner` never heard of it.
  await expect
    .poll(() => stored(home, `session-pull-owned:${repository}#${pull.number + 1}`), {
      timeout: 20_000,
    })
    .toMatchObject({ number: pull.number + 1 });
  expect(
    await stored(home, `session-pull-owned:${repository}#${pull.number + 1}`),
  ).not.toHaveProperty("answeredAt");
  expect(await ownerStored(second)).toBeUndefined();

  // A restart reads the claim back and sends it: `owner` owns the second pull request too.
  await abortAllDurableObjects();

  await env.AGENT.getByName(home)
    .status(1)
    .catch(() => undefined);

  await expect.poll(() => ownerStored(second), { timeout: 30_000 }).toBe(publicId);
}, 60_000);

it("asks again when a draft's problems change on the same head", async () => {
  const { publicId, stub } = await remoteChild();

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBe(publicId);

  const child = env.AGENT.getByName(sessionObjectNameOf(publicId));

  const sweep = (at: number) =>
    runInDurableObject(owner(), (agent) => agent["draftWatch"]().sweep(at));

  // The first rung is asked once.
  await sweep(Date.now() + 200_000);

  await expect
    .poll(() => occurrences(stub, publicId, "[Draft pull request watch]"), { timeout: 20_000 })
    .toBe(1);

  await expect
    .poll(() => child.status(0, true).then((view) => view.state), { timeout: 20_000 })
    .toBe("idle");

  // A check failed without a new commit: the watch resets to the session rung on the same head, and
  // its message is a new one — not the request id the first rung already used, which would dedupe.
  conclusion = "failure";

  await sweep(Date.now() + 400_000);

  await expect
    .poll(() => occurrences(stub, publicId, "[Draft pull request watch]"), { timeout: 20_000 })
    .toBe(2);
}, 60_000);

it("refuses a claim for a pull request another session owns, or one that is not its own", async () => {
  const first = await remoteChild();

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBe(first.publicId);

  // A second worker, spawned the same way: it opens its own pull request (#9) and may not take #8.
  const second = await remoteChild();

  await expect
    .poll(() => ownerStored(`pr-owner:${repository}#${pull.number + 1}`), { timeout: 20_000 })
    .toBe(second.publicId);

  expect(
    await owner().pullOwned({
      sessionPublicId: second.publicId,
      repository,
      number: pull.number,
      branch: branchFor(second.publicId),
      attempts: 0,
    }),
  ).toMatchObject({ ok: false, retry: false, error: expect.stringContaining("another session") });
  expect(await ownerStored(prOwnerKey())).toBe(first.publicId);

  // A pull request nobody owns yet cannot be claimed either, unless the claim names the session's
  // own branch: the head branch is what ties a claim to the session that opened it.
  expect(
    await owner().pullOwned({
      sessionPublicId: second.publicId,
      repository,
      number: 99,
      branch: first.publicId,
      attempts: 0,
    }),
  ).toMatchObject({ ok: false, retry: false });
  expect(await ownerStored(`pr-owner:${repository}#99`)).toBeUndefined();

  // And a claim naming its own branch is only recorded when GitHub reports that pull request on it;
  // one GitHub does not have yet is retried (the open call may be a moment ahead of the read).
  expect(
    await owner().pullOwned({
      sessionPublicId: second.publicId,
      repository,
      number: 98,
      branch: branchFor(second.publicId),
      attempts: 0,
    }),
  ).toMatchObject({ ok: false, retry: true });
  expect(await ownerStored(`pr-owner:${repository}#98`)).toBeUndefined();
}, 60_000);

it("registers a worker that shares its parent's checkout, on the parent's branch", async () => {
  const { home, publicId } = await remoteChild("Open a PR", { shared: true });

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBe(publicId);

  const record = await runInDurableObject(env.AGENT.getByName(home), (_, state) =>
    state.storage.get<{ branch?: string }>(`session-pull-owned:${repository}#${pull.number}`),
  );

  // Its head is the root session's branch, which `owner` assigned at spawn — not its own.
  expect(record?.branch).toBe(refs.get(pull.number));
  expect(record?.branch).not.toBe(branchFor(publicId));
}, 60_000);

it("refuses a pull request this App did not open, even on a branch it handed out", async () => {
  const { publicId } = await remoteChild("Investigate", { shared: true });

  // A person's pull request that happens to sit on a branch this session was given.
  refs.set(73, branchFor(publicId));
  foreign.add(73);

  expect(
    await owner().pullOwned({
      sessionPublicId: publicId,
      repository,
      number: 73,
      branch: branchFor(publicId),
      attempts: 0,
    }),
  ).toMatchObject({
    ok: false,
    retry: false,
    error: expect.stringContaining("not opened by this App"),
  });
  expect(await ownerStored(`pr-owner:${repository}#73`)).toBeUndefined();
}, 60_000);

it("retries a claim GitHub does not report yet, and refuses it once the budget is spent", async () => {
  const { publicId } = await remoteChild("Investigate", { shared: true });

  // GitHub has no such pull request (a 404): the first attempts are retried, not refused.
  expect(
    await owner().pullOwned({
      sessionPublicId: publicId,
      repository,
      number: 74,
      branch: branchFor(publicId),
      attempts: 0,
    }),
  ).toMatchObject({ ok: false, retry: true });
  expect(
    await owner().pullOwned({
      sessionPublicId: publicId,
      repository,
      number: 74,
      branch: branchFor(publicId),
      attempts: 4,
    }),
  ).toMatchObject({ ok: false, retry: true });

  // The fifth send is the last: `flushPullOwned` gives up at the same point.
  expect(
    await owner().pullOwned({
      sessionPublicId: publicId,
      repository,
      number: 74,
      branch: branchFor(publicId),
      attempts: 5,
    }),
  ).toMatchObject({ ok: false, retry: false });
  expect(await ownerStored(`pr-owner:${repository}#74`)).toBeUndefined();
}, 60_000);

it("accepts a branch of a repository the checkout inherits attached", async () => {
  const { publicId } = await remoteChild("Investigate", { shared: true });

  // What `childWorkspace` copies from a parent with an attachment: a second repository whose own
  // branch is the parent's (`selectRepository` names an attachment after the session that made it).
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(`child-branch:${publicId}`, [branchFor(publicId), "dolly/session-42"]),
  );

  refs.set(72, "dolly/session-42");

  expect(
    await owner().pullOwned({
      sessionPublicId: publicId,
      repository,
      number: 72,
      branch: "dolly/session-42",
      attempts: 0,
    }),
  ).toEqual({ ok: true });
  expect(await ownerStored(`pr-owner:${repository}#72`)).toBe(publicId);
}, 60_000);

it("accepts the branch a spawn named, and refuses one it did not hand out", async () => {
  const { publicId } = await remoteChild("Investigate", { shared: true });

  // A pull request GitHub reports on the branch the spawn named (`feature/x`).
  const named = 70;

  refs.set(named, "feature/x");
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(`child-branch:${publicId}`, [branchFor(publicId), "feature/x"]),
  );

  expect(
    await owner().pullOwned({
      sessionPublicId: publicId,
      repository,
      number: named,
      branch: "feature/x",
      attempts: 0,
    }),
  ).toEqual({ ok: true });
  expect(await ownerStored(`pr-owner:${repository}#${named}`)).toBe(publicId);

  // A branch nobody handed this session is refused before GitHub is asked.
  refs.set(71, "someone/elses-branch");

  expect(
    await owner().pullOwned({
      sessionPublicId: publicId,
      repository,
      number: 71,
      branch: "someone/elses-branch",
      attempts: 0,
    }),
  ).toMatchObject({ ok: false, retry: false });
  expect(await ownerStored(`pr-owner:${repository}#71`)).toBeUndefined();
}, 60_000);

it("leaves a read-only worker's messages from its parent alone, and refuses automation", async () => {
  // A remote `ask` worker with a checkout is read-only by design; it opens no pull request.
  const { publicId } = await remoteChild("Investigate", { mode: "ask" });
  const child = env.AGENT.getByName(sessionObjectNameOf(publicId));

  await expect
    .poll(() => child.status(0, true).then((view) => view.state), { timeout: 20_000 })
    .toBe("idle");

  // What the parent's `send_to_session` does, and what a review hand-off or a draft nudge does.
  expect(
    await child.deliver({ requestId: crypto.randomUUID(), content: "Check one more file" }),
  ).toMatchObject({ ok: true });
  expect(
    await child.deliver({
      requestId: crypto.randomUUID(),
      content: "Finish the draft",
      automated: true,
    }),
  ).toMatchObject({ ok: false, error: expect.stringContaining("read-only") });
}, 60_000);

it("refuses automation for an archived worker, and still lets its parent through", async () => {
  const { home, publicId } = await remoteChild("Investigate", { mode: "ask" });
  const child = env.AGENT.getByName(sessionObjectNameOf(publicId));

  await expect
    .poll(() => child.status(0, true).then((view) => view.state), { timeout: 20_000 })
    .toBe("idle");

  // What archiving a remote session writes: its own object's metadata (#310).
  const conversation = await runInDurableObject(child, (agent) => agent["adopted"]?.conversation);

  if (conversation === undefined) throw new Error("the session object adopted no conversation");

  await runInDurableObject(child, async (_, state) => {
    const key = `session-meta:${conversation}`;
    const meta = (await state.storage.get<{ archived?: boolean }>(key)) ?? {};

    await state.storage.put(key, { ...meta, archived: true });
  });

  // A fresh object reads the flag back from storage, as a restart would.
  await abortAllDurableObjects();

  const restarted = env.AGENT.getByName(home);

  expect(
    await restarted.deliver({
      requestId: crypto.randomUUID(),
      content: "Finish the draft",
      automated: true,
    }),
  ).toMatchObject({ ok: false, permanent: true, error: expect.stringContaining("archived") });

  expect(
    await restarted.deliver({ requestId: crypto.randomUUID(), content: "One more question" }),
  ).toMatchObject({ ok: true });
}, 60_000);

it("keeps a claim it gave up on unanswered, so a restart resends it", async () => {
  const { home, publicId } = await remoteChild();

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBe(publicId);

  const child = env.AGENT.getByName(home);
  const registration = `session-pull-owned:${repository}#${pull.number}`;

  // `owner` cannot record it at all, for longer than the retry budget allows.
  await runInDurableObject(child, (agent) => {
    agent["sendPullOwned"] = async () => ({
      ok: false,
      retry: true,
      error: "the control plane is unavailable",
    });
  });

  await runInDurableObject(owner(), (_, state) => state.storage.delete(prOwnerKey()));
  await runInDurableObject(child, (agent) =>
    agent["pendPullOwned"]({
      repository,
      number: pull.number,
      branch: branchFor(publicId),
      at: Date.now(),
    }),
  );

  // Attempts until the budget runs out: the record stays, unanswered, so the owner is not lost.
  for (let attempt = 0; attempt < 5; attempt++)
    await runInDurableObject(child, (agent) => agent["flushPullOwned"]());

  expect(await runInDurableObject(child, (agent) => agent["pullOwnedClaims"].size)).toBe(0);
  expect(await stored(home, registration)).toMatchObject({ attempts: 5 });
  expect(await stored(home, registration)).not.toHaveProperty("answeredAt");
  expect(await ownerStored(prOwnerKey())).toBeUndefined();

  // A restart sends it again, and `owner` records it: ownership survives the bad spell.
  await abortAllDurableObjects();

  await env.AGENT.getByName(home)
    .status(1)
    .catch(() => undefined);

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 30_000 }).toBe(publicId);
  expect(await stored(home, registration)).toMatchObject({ answeredAt: expect.any(Number) });
}, 60_000);

it("forwards a CI webhook to the session object whose wait is on the pull request", async () => {
  const { home, publicId } = await remoteChild();
  const child = env.AGENT.getByName(home);

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBeDefined();

  // The worker registered its own wait on the pull request it opened, in its own object.
  const conversation = await runInDurableObject(child, (agent) => agent["adopted"]?.conversation);

  if (conversation === undefined) throw new Error("the session object adopted no conversation");

  await expect
    .poll(() => runInDurableObject(child, (agent) => agent["ciWaiter"].current(conversation)), {
      timeout: 20_000,
    })
    .toMatchObject({ kind: "ci" });

  const before = await runInDurableObject(child, (agent) =>
    agent["ciWaiter"].current(conversation),
  );

  // `owner` holds no wait of its own for this session: only the forwarded event can move this one.
  expect(
    await runInDurableObject(owner(), (agent) => agent["ciWaiter"].current(conversation)),
  ).toBeUndefined();

  expect(
    await githubHook("check_suite", {
      action: "completed",
      installation: { id: 7 },
      repository: { full_name: repository },
      check_suite: { head_sha: HEAD, pull_requests: [{ number: pull.number }] },
    }),
  ).toBe(202);

  // A nudge swaps the wait for one that resumes at once: same wait, new task, next poll now. Its
  // own poll is 15 s away, so a change inside this window is the forwarded event.
  await expect
    .poll(
      () =>
        runInDurableObject(child, (agent) => agent["ciWaiter"].current(conversation)).then(
          (wait) => wait?.id,
        ),
      { timeout: 8_000 },
    )
    .not.toBe(before?.id);

  expect(await occurrences(child, publicId, "Opened")).toBe(1);
}, 40_000);

it("escalates a stuck draft from the remote worker to its parent, in owner", async () => {
  const { parent, publicId, stub } = await remoteChild();

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBe(publicId);

  // The sweep, as `owner`'s alarm runs it: the first pass asks the session in its own object.
  const sweep = (at: number) =>
    runInDurableObject(owner(), (agent) => agent["draftWatch"]().sweep(at));

  await sweep(Date.now() + 200_000);

  await expect
    .poll(() => occurrences(stub, publicId, "[Draft pull request watch]"), { timeout: 20_000 })
    .toBe(1);

  // Its run ended with nothing changed: the rung moves to the parent session, which is a session
  // of `owner`'s and is asked the way it always was.
  // A pass that finds the worker busy holds the rung for the next one, and only then moves it.
  await sweep(Date.now() + 400_000);
  await sweep(Date.now() + 600_000);

  await expect
    .poll(() => occurrences(owner(), parent, "[Draft pull request watch]"), { timeout: 20_000 })
    .toBe(1);

  const watch = await runInDurableObject(owner(), (agent) =>
    agent["harness"].snapshot(PullWatches, BACKGROUND_CONTEXT),
  );

  expect(watch?.watches[`${repository}#${pull.number}`]).toMatchObject({ stage: "parent" });
}, 60_000);

it("lets the parent session in owner mark the draft ready, and nobody else", async () => {
  const { parent, publicId } = await remoteChild();

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBe(publicId);

  const conversationOf = (id: string) =>
    runInDurableObject(owner(), (_, state) => state.storage.get<number>(`session:${id}`));

  const parentConversation = await conversationOf(parent);
  const stranger = await createSession();
  const strangerConversation = await conversationOf(stranger);

  if (parentConversation === undefined || strangerConversation === undefined)
    throw new Error("a session of owner's has no conversation");

  const markReady = (id: number) =>
    runInDurableObject(owner(), (agent) =>
      // SAFETY: the id is read from `owner`'s own `session:` alias, which maps to a conversation.
      agent["githubForSession"](id as ConversationId, {
        operation: { action: "mark_pull_request_ready", repository, number: pull.number },
      }),
    );

  // A session that neither opened it nor spawned its opener is refused before GitHub is asked.
  expect(await markReady(strangerConversation)).toMatchObject({
    ok: false,
    code: "not_pull_owner",
  });
  expect(sent.filter((request) => request.path === "/graphql")).toEqual([]);

  // Its parent may: the authority edge crosses to the session object, and the gate then runs.
  expect(await markReady(parentConversation)).toMatchObject({
    ok: true,
    result: { draft: false, number: pull.number },
  });
  expect(sent.some((request) => request.body.includes("markPullRequestReadyForReview"))).toBe(true);
}, 60_000);

it("leaves every path a session in owner unchanged", async () => {
  const parent = await createSession();

  const conversation = await runInDurableObject(owner(), (_, state) =>
    state.storage.get<number>(`session:${parent}`),
  );

  if (conversation === undefined) throw new Error("the session has no conversation");

  // A session of `owner`'s opens its pull request itself, in its own object's storage.
  await owner().prompt(parent, "Open a PR", crypto.randomUUID());

  await expect
    .poll(() => stored("owner", `session-created-pr:${conversation}`), { timeout: 20_000 })
    .toBeDefined();

  expect(await ownerStored(prOwnerKey())).toBe(conversation);
  expect(await ownerStored("draft-watch:next")).toBeTypeOf("number");

  // Nothing of the remote path ran: no registration, and no marker of one.
  expect((await keys("owner")).filter((key) => key.startsWith("session-pull-owned:"))).toEqual([]);
  expect(
    await runInDurableObject(owner(), (agent) =>
      agent["harness"].snapshot(PullWatches, BACKGROUND_CONTEXT),
    ),
  ).toMatchObject({
    watches: { [`${repository}#${pull.number}`]: { opener: String(conversation) } },
  });

  // Its findings are handed back to its own conversation, as they always were.
  expect(
    await runInDurableObject(owner(), (agent) => agent["pullOwner"](repository, pull.number)),
  ).toEqual({ kind: "conversation", id: Number(conversation) });
}, 40_000);

it("nudges a parent in its own object through owner's records, once", async () => {
  const worker = await remoteChild();

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBe(worker.publicId);

  const grand = await remoteGrandchild(worker);
  const number = pull.number + 1;

  await expect
    .poll(() => ownerStored(`pr-owner:${repository}#${number}`), { timeout: 20_000 })
    .toBe(grand.publicId);

  const sweep = (at: number) =>
    runInDurableObject(owner(), (agent) => agent["draftWatch"]().sweep(at));

  const nudge = `[Draft pull request watch] ${repository}#${number}`;

  // Ask up the ladder a pass at a time: the session rung nudges the grandchild in its own object,
  // and once its run has ended the parent rung asks the worker in its own object.
  let tick = 0;
  const next = () => Date.now() + 300_000 + ++tick * 10_000;

  await expect
    .poll(
      async () => {
        await sweep(next());

        return occurrences(worker.stub, worker.publicId, nudge);
      },
      { timeout: 40_000, interval: 1_000 },
    )
    .toBe(1);

  // It was resolved by `owner`'s own records — `child-parent:` names the worker, `home:` names its
  // object — and delivered through the same remote path as the opener's rung, under its own id.
  expect(await watchOf(number)).toMatchObject({
    opener: grand.publicId,
    stage: "parent",
    nudged: { stage: "parent" },
  });
  expect(await occurrences(grand.stub, grand.publicId, nudge)).toBe(1);
}, 60_000);

it("retries the parent rung on one request id, so the parent is nudged once", async () => {
  const worker = await remoteChild();

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBe(worker.publicId);

  const grand = await remoteGrandchild(worker);
  const number = pull.number + 1;

  await expect
    .poll(() => ownerStored(`pr-owner:${repository}#${number}`), { timeout: 20_000 })
    .toBe(grand.publicId);

  const sweep = (at: number) =>
    runInDurableObject(owner(), (agent) => agent["draftWatch"]().sweep(at));

  const nudge = `[Draft pull request watch] ${repository}#${number}`;

  // The parent's object admits the message, then its answer is lost on the way back, as an object
  // reset after the commit does. Every attempt is recorded, so the ids can be compared.
  const sent: string[] = [];
  let lose = true;

  await runInDurableObject(owner(), (agent) => {
    const original = agent["deliverToRemote"].bind(agent);

    agent["deliverToRemote"] = async (publicId, message) => {
      if (publicId !== worker.publicId || !message.content.includes(`#${number}`))
        return original(publicId, message);

      sent.push(message.requestId);

      const answer = await original(publicId, message);

      if (lose) throw new Error("the answer never came back");

      return answer;
    };
  });

  let tick = 0;
  const next = () => Date.now() + 300_000 + ++tick * 10_000;

  // The ladder climbs to the parent rung and the first attempt is admitted.
  await expect
    .poll(
      async () => {
        await sweep(next());

        return occurrences(worker.stub, worker.publicId, nudge);
      },
      { timeout: 40_000, interval: 1_000 },
    )
    .toBe(1);

  // Nothing recorded the delivery: the watch is still on the parent rung, unasked.
  expect(await watchOf(number)).toMatchObject({ stage: "parent" });
  expect((await watchOf(number))?.nudged).toBeUndefined();
  expect(sent).toHaveLength(1);

  // The next pass resends the same message under the same request id: the object admits one input
  // per id, so the worker runs once, and only then is the rung recorded as asked.
  lose = false;

  await expect
    .poll(() => worker.stub.status(0, true).then((view) => view.state), { timeout: 20_000 })
    .toBe("idle");

  await expect
    .poll(
      async () => {
        await sweep(next());

        return (await watchOf(number))?.nudged?.stage;
      },
      { timeout: 40_000, interval: 1_000 },
    )
    .toBe("parent");

  expect(await occurrences(worker.stub, worker.publicId, nudge)).toBe(1);
  expect(new Set(sent).size).toBe(1);
  expect(sent.length).toBeGreaterThanOrEqual(2);
}, 60_000);

it("skips the parent rung when owner's records name no reachable parent", async () => {
  const worker = await remoteChild();

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBe(worker.publicId);

  const first = await remoteGrandchild(worker);
  const firstNumber = pull.number + 1;

  await expect
    .poll(() => ownerStored(`pr-owner:${repository}#${firstNumber}`), { timeout: 20_000 })
    .toBe(first.publicId);

  const second = await remoteGrandchild(worker);
  const secondNumber = pull.number + 2;

  await expect
    .poll(() => ownerStored(`pr-owner:${repository}#${secondNumber}`), { timeout: 20_000 })
    .toBe(second.publicId);

  const third = await remoteGrandchild(worker);
  const thirdNumber = pull.number + 3;

  await expect
    .poll(() => ownerStored(`pr-owner:${repository}#${thirdNumber}`), { timeout: 20_000 })
    .toBe(third.publicId);

  // One opener's `child-parent:` says nothing; the next names a public id whose `home:` record
  // points at the worker's own object, which really hosts a session — so a missing `home:` check
  // would deliver this nudge to the worker; the last names text that is not a public id at all.
  // None is a parent `owner` can reach, so none of the rungs is asked.
  const forged = mintObjectSessionId();

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.delete(`child-parent:${first.publicId}`);
    await state.storage.put({
      [`child-parent:${second.publicId}`]: forged,
      [`home:${forged}`]: sessionObjectNameOf(worker.publicId),
      [`child-parent:${third.publicId}`]: "not-a-session-id",
      // A `home:` for that text too: without the public-id parse, that value would look like a
      // session whose home is the worker's object, and the nudge would land there.
      [`home:not-a-session-id`]: sessionObjectNameOf(worker.publicId),
    });
  });

  const sweep = (at: number) =>
    runInDurableObject(owner(), (agent) => agent["draftWatch"]().sweep(at));

  let tick = 0;
  const next = () => Date.now() + 300_000 + ++tick * 10_000;

  // All three go up their ladder: session rung, then the parent rung is skipped and the watch
  // stops at the owner, exactly as a missing local parent's does.
  await expect
    .poll(
      async () => {
        await sweep(next());

        const watched = await Promise.all(
          [firstNumber, secondNumber, thirdNumber].map((number) => watchOf(number)),
        );

        return watched.map((watch) => watch?.stage);
      },
      { timeout: 90_000, interval: 1_000 },
    )
    .toEqual(["owner", "owner", "owner"]);

  for (const number of [firstNumber, secondNumber, thirdNumber]) {
    expect(await watchOf(number)).toMatchObject({ stuckSince: expect.any(Number) });

    // The worker was never asked for a grandchild's draft.
    expect(
      await occurrences(
        worker.stub,
        worker.publicId,
        `[Draft pull request watch] ${repository}#${number}`,
      ),
    ).toBe(0);
  }
}, 90_000);

it("moves the parent rung to the owner when the parent refuses automation", async () => {
  // Two parents in their own objects, one archived and one read-only: the two states for which a
  // session object refuses automation, and what the draft nudge is sent as.
  const archived = await remoteChild();

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBe(archived.publicId);

  const first = await remoteGrandchild(archived);
  const firstNumber = pull.number + 1;

  await expect
    .poll(() => ownerStored(`pr-owner:${repository}#${firstNumber}`), { timeout: 20_000 })
    .toBe(first.publicId);

  const readOnly = await remoteChild();
  const secondNumber = pull.number + 2;

  await expect
    .poll(() => ownerStored(`pr-owner:${repository}#${secondNumber}`), { timeout: 20_000 })
    .toBe(readOnly.publicId);

  const second = await remoteGrandchild(readOnly);
  const thirdNumber = pull.number + 3;

  await expect
    .poll(() => ownerStored(`pr-owner:${repository}#${thirdNumber}`), { timeout: 20_000 })
    .toBe(second.publicId);

  const conversationOf = (stub: DurableObjectStub<Agent>) =>
    runInDurableObject(stub, (agent) => agent["adopted"]?.conversation);

  // What archiving a remote session writes: its own object's metadata, read before each delivery.
  const archivedConversation = await conversationOf(archived.stub);

  if (archivedConversation === undefined) throw new Error("the worker adopted no conversation");

  await runInDurableObject(archived.stub, async (_, state) => {
    const key = `session-meta:${archivedConversation}`;
    const meta = (await state.storage.get<{ archived?: boolean }>(key)) ?? {};

    await state.storage.put(key, { ...meta, archived: true });
  });

  // What a read-only (`ask`) worker's workspace document holds: the state `deliver` reads.
  const readOnlyConversation = await conversationOf(readOnly.stub);

  if (readOnlyConversation === undefined) throw new Error("the worker adopted no conversation");

  await runInDurableObject(readOnly.stub, async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const workspace = await tx.doc(ConversationWorkspace, readOnlyConversation);
      const current = workspace.config;

      if (!current) throw new Error("the session has no workspace");

      workspace.config = { ...current, readOnly: true };
    }, BACKGROUND_CONTEXT);
  });

  // One refused delivery per parent rung, then the watch moves on: an object that will never take
  // the nudge must not keep the rung (or throw).
  const attempts: { publicId: string; content: string }[] = [];

  await runInDurableObject(owner(), (agent) => {
    const original = agent["deliverToRemote"].bind(agent);

    agent["deliverToRemote"] = async (publicId, message) => {
      if (message.content.includes("[Draft pull request watch]"))
        attempts.push({ publicId, content: message.content });

      return original(publicId, message);
    };
  });

  const sweep = (at: number) =>
    runInDurableObject(owner(), (agent) => agent["draftWatch"]().sweep(at));

  let tick = 0;
  const next = () => Date.now() + 300_000 + ++tick * 10_000;

  await expect
    .poll(
      async () => {
        await sweep(next());

        const watched = await Promise.all([watchOf(firstNumber), watchOf(thirdNumber)]);

        return watched.map((watch) => watch?.stage);
      },
      { timeout: 90_000, interval: 1_000 },
    )
    .toEqual(["owner", "owner"]);

  expect(await watchOf(firstNumber)).toMatchObject({ stuckSince: expect.any(Number) });
  expect(await watchOf(thirdNumber)).toMatchObject({ stuckSince: expect.any(Number) });

  expect(
    attempts.filter(
      (attempt) =>
        attempt.publicId === archived.publicId && attempt.content.includes(`#${firstNumber}`),
    ),
  ).toHaveLength(1);
  expect(
    attempts.filter(
      (attempt) =>
        attempt.publicId === readOnly.publicId && attempt.content.includes(`#${thirdNumber}`),
    ),
  ).toHaveLength(1);

  // Neither parent ran a turn for the nudge it refused.
  expect(
    await occurrences(
      archived.stub,
      archived.publicId,
      `[Draft pull request watch] ${repository}#${firstNumber}`,
    ),
  ).toBe(0);
  expect(
    await occurrences(
      readOnly.stub,
      readOnly.publicId,
      `[Draft pull request watch] ${repository}#${thirdNumber}`,
    ),
  ).toBe(0);
}, 120_000);

it("grants draft authority to an opener and its one-hop parent, and to nobody else", async () => {
  // The tree: a local session P spawns the worker, which spawns the grandchild that opens the pull
  // request; a sibling and a stranger are the sessions that must not get authority over it.
  const worker = await remoteChild();

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBe(worker.publicId);

  const grand = await remoteGrandchild(worker);
  const number = pull.number + 1;

  await expect
    .poll(() => ownerStored(`pr-owner:${repository}#${number}`), { timeout: 20_000 })
    .toBe(grand.publicId);

  const sibling = await remoteGrandchild(worker);
  const siblingNumber = pull.number + 2;

  await expect
    .poll(() => ownerStored(`pr-owner:${repository}#${siblingNumber}`), { timeout: 20_000 })
    .toBe(sibling.publicId);

  const stranger = await remoteChild();
  const strangerNumber = pull.number + 3;

  await expect
    .poll(() => ownerStored(`pr-owner:${repository}#${strangerNumber}`), { timeout: 20_000 })
    .toBe(stranger.publicId);

  const conversationOf = (stub: DurableObjectStub<Agent>) =>
    runInDurableObject(stub, (agent) => agent["adopted"]?.conversation);

  const mark = async (stub: DurableObjectStub<Agent>, target: number) => {
    const conversation = await conversationOf(stub);

    if (conversation === undefined) throw new Error("the session object adopted no conversation");

    return runInDurableObject(stub, (agent) =>
      agent["githubForSession"](conversation, {
        operation: { action: "mark_pull_request_ready", repository, number: target },
      }),
    );
  };

  // The spy counts every cross-object authority question: the cost of this path, and the evidence
  // that the opener's own object and every session `owner` hosts pay nothing for it.
  // On the class, not the instance: Miniflare's RPC wrapper refuses a method shadowed by an own
  // property on the receiver, and a spy installed there would break the very call it counts.
  const authority = vi.spyOn(Agent.prototype, "ownerPullAuthority");

  // Its own object holds the claim: the opener passes locally, no question to `owner`.
  expect(await mark(grand.stub, number)).toMatchObject({
    ok: true,
    result: { number, draft: false },
  });
  expect(authority).not.toHaveBeenCalled();

  pull.draft = true;

  // The one-hop parent, in an object of its own: `owner`'s `pr-owner:` and `child-parent:` grant it.
  expect(await mark(worker.stub, number)).toMatchObject({
    ok: true,
    result: { number, draft: false },
  });
  expect(authority).toHaveBeenCalledTimes(1);

  pull.draft = true;

  // The local grandparent is not the parent: `owner`'s own gate refuses, and it is never asked
  // about a session it hosts.
  const localParent = await runInDurableObject(owner(), (_, state) =>
    state.storage.get<number>(`session:${worker.parent}`),
  );

  if (localParent === undefined) throw new Error("the local parent has no conversation");

  expect(
    await runInDurableObject(owner(), (agent) =>
      // SAFETY: the id is read from `owner`'s own `session:` alias, which maps to a conversation.
      agent["githubForSession"](localParent as ConversationId, {
        operation: { action: "mark_pull_request_ready", repository, number },
      }),
    ),
  ).toMatchObject({ ok: false, code: "not_pull_owner" });
  expect(authority).toHaveBeenCalledTimes(1);

  // A sibling of the opener, and a session with no relation to it at all: refused.
  expect(await mark(sibling.stub, number)).toMatchObject({ ok: false, code: "not_pull_owner" });
  expect(authority).toHaveBeenCalledTimes(2);
  expect(await mark(stranger.stub, number)).toMatchObject({ ok: false, code: "not_pull_owner" });
  expect(authority).toHaveBeenCalledTimes(3);

  // A pull request no session opened, and one whose claim was lost: refused.
  expect(await mark(worker.stub, 999)).toMatchObject({ ok: false, code: "not_pull_owner" });
  expect(authority).toHaveBeenCalledTimes(4);

  await runInDurableObject(owner(), (_, state) =>
    state.storage.delete(`pr-owner:${repository}#${number}`),
  );

  expect(await mark(worker.stub, number)).toMatchObject({ ok: false, code: "not_pull_owner" });
  expect(authority).toHaveBeenCalledTimes(5);

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(`pr-owner:${repository}#${number}`, grand.publicId),
  );

  // The caller must be a session of an object of its own that `owner` minted: a rewritten `home:`
  // grants nothing, even to the real parent.
  const home = `home:${worker.publicId}`;
  const recordedHome = await ownerStored(home);

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(home, sessionObjectNameOf(sibling.publicId)),
  );

  expect(await mark(worker.stub, number)).toMatchObject({ ok: false, code: "not_pull_owner" });
  expect(authority).toHaveBeenCalledTimes(6);

  await runInDurableObject(owner(), (_, state) => state.storage.put(home, recordedHome));

  // An older `owner` without the method, or any RPC failure: today's refusal, never an error. The
  // call rejects the way an object that does not implement the method does, and is answered false.
  const realAuthority = Agent.prototype.ownerPullAuthority;

  Agent.prototype.ownerPullAuthority = async () => {
    throw new Error("The RPC method does not exist");
  };

  expect(await mark(worker.stub, number)).toMatchObject({ ok: false, code: "not_pull_owner" });
  expect(pull.draft).toBe(true);

  Agent.prototype.ownerPullAuthority = realAuthority;
}, 120_000);
