import { createPrivateKey } from "node:crypto";
import { env } from "cloudflare:workers";
import {
  SELF,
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
import { headers, signIn } from "./session";
import { ingress } from "../src/ingress";
import { GitHubIngress } from "../src/github-ingress";
import type { GitHubRequest } from "../src/github-contracts";
import { sessionObjectNameOf } from "./session-id";
import { mintObjectSessionId } from "../src/session-id";
import { branchFor, ConversationWorkspace, workspaceConfig } from "../src/workspace";
import { sessionStatusKey } from "../src/session-status";
import { PullWatches } from "../src/pull-watch";
import { PR_SETTLE_MS } from "../src/ci-wait";
import { Agent } from "../src/agent";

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

const checkRun = {
  id: 71,
  name: "verify",
  status: "completed",
  conclusion: "success",
  app: { slug: "github-actions" },
};

type Sent = { method: string; path: string; body: string };

let sent: Sent[] = [];

const pull = { number: 8, draft: true, merged: false };

let conclusion = "success";
let checksPending = false;

let opened = 0;

const refs = new Map<number, string>();
const replacement = new Set<number>();
const missingNodeIds = new Set<number>();
const pullNode = (number: number) => `PR_node_${number}`;

const foreign = new Set<number>();
const closed = new Set<number>();

const pullMutations = () =>
  sent.filter(
    ({ method, path, body }) =>
      (method === "PATCH" && path.includes("/pulls/")) ||
      (method === "POST" && path.includes("/comments")) ||
      (path === "/graphql" && /\bmutation\b/.test(body)),
  );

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
      {
        number,
        node_id: pullNode(number),
        html_url: `https://github.com/${repository}/pull/${number}`,
      },
      { status: 201 },
    );
  }

  const pullPath = path.match(new RegExp(`^/repos/${repository}/pulls/(\\d+)$`));

  if (pullPath) {
    const number = Number(pullPath[1]);

    if (!refs.has(number) && number !== pull.number)
      return new Response("Not Found", { status: 404 });

    if (method === "PATCH") {
      expect(JSON.parse(body)).toEqual({ state: "closed" });
      closed.add(number);
    }

    return Response.json({
      number,
      ...(!missingNodeIds.has(number) && {
        node_id: replacement.has(number) ? `replacement_${number}` : pullNode(number),
      }),
      html_url: `https://github.com/${repository}/pull/${number}`,
      title: "Change",
      body: "Details",
      state: closed.has(number) ? "closed" : "open",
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
      check_runs: [
        {
          ...checkRun,
          ...(checksPending ? { status: "in_progress", conclusion: null } : { conclusion }),
        },
      ],
    });

  if (path === `/repos/${repository}/commits/${HEAD}/status`)
    return Response.json({ state: "success", statuses: [] });

  if (path === `/repos/${repository}/actions/runs/99`)
    return Response.json({
      id: 99,
      name: "Release",
      status: checksPending ? "in_progress" : "completed",
      conclusion: checksPending ? null : "success",
      head_sha: HEAD,
      run_attempt: 1,
      html_url: `https://github.com/${repository}/actions/runs/99`,
    });

  if (path === `/repos/${repository}/actions/runs/99/jobs`) return Response.json({ jobs: [] });

  if (path === `/repos/${repository}/issues/${pull.number}/comments` && method === "POST")
    return Response.json({ id: 99 }, { status: 201 });

  if (path === "/graphql") {
    if (body.includes("convertPullRequestToDraft")) {
      pull.draft = true;

      return Response.json({
        data: { convertPullRequestToDraft: { pullRequest: { isDraft: true } } },
      });
    }

    if (body.includes("markPullRequestReadyForReview")) {
      pull.draft = false;

      return Response.json({
        data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } },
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

const ToolOutput = Schema.Struct({
  type: Schema.Literal("function_call_output"),
  output: Schema.String,
});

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
    toolOutputs: request.input.flatMap((item) =>
      Option.toArray(Schema.decodeUnknownOption(ToolOutput)(item)).map(({ output }) => output),
    ),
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

async function occurrences(stub: DurableObjectStub<Agent>, id: string, needle: string) {
  const text = JSON.stringify(await stub.transcript(id));

  return text.split(needle).length - 1;
}

async function createSession() {
  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error("owner could not create a session");

  return created.id;
}

async function remoteChild(
  content = "Open a PR",
  options: { shared?: boolean; mode?: "code" | "ask"; ownerHosted?: boolean } = {},
) {
  await owner().setSessionObjects(options.ownerHosted !== true);

  const parent = await createSession();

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

  const spawned = await owner().spawnChild(parent, {
    content,
    requestId: crypto.randomUUID(),
    repo: repository,
    ...(options.mode !== undefined && { mode: options.mode }),

    isolatedWorktree: options.shared !== true,
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  const home = options.ownerHosted ? "owner" : sessionObjectNameOf(spawned.id);

  return { parent, publicId: spawned.id, home, stub: env.AGENT.getByName(home) };
}

const prOwnerKey = () => `pr-owner:${repository}#${pull.number}`;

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

const watchOf = (number: number) =>
  runInDurableObject(owner(), async (agent) => {
    const state = await agent["harness"].snapshot(PullWatches, BACKGROUND_CONTEXT);

    return state?.watches[`${repository}#${number}`];
  });

async function clearDraftWait(stub: DurableObjectStub<Agent>, publicId: string) {
  await expect
    .poll(() => stub.status(0, true).then((view) => view.state), { timeout: 20_000 })
    .toBe("idle");
  await stub.cancelCiWait(publicId);
}

type CheckSuiteHook = {
  action: string;
  installation: { id: number };
  repository: { full_name: string };
  check_suite: { head_sha: string; pull_requests: { number: number }[] };
};

const entry = new GitHubIngress(createExecutionContext(), env);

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
  replacement.clear();
  missingNodeIds.clear();
  foreign.clear();
  closed.clear();
  conclusion = "success";
  checksPending = false;
  pull.number = 8;
  pull.draft = true;
  pull.merged = false;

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

it("records a remote worker's pull request in owner, by its public ID, once", async () => {
  const { publicId, home, stub } = await remoteChild();

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBe(publicId);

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

  expect(await stored(home, `session-pull-owned:${repository}#${pull.number}`)).toMatchObject({
    answeredAt: expect.any(Number),
  });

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

it.each(["owner", "session"] as const)(
  "keeps both pull requests owned for a %s-hosted opener",
  async (hosting) => {
    const { parent, publicId, home, stub } = await remoteChild("Open a PR", {
      ownerHosted: hosting === "owner",
    });

    const conversation = await runInDurableObject(stub, (agent) =>
      agent["conversationOf"](publicId),
    );

    if (conversation === undefined) throw new Error("No opener conversation");

    const opener = hosting === "session" ? publicId : conversation;

    await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBe(opener);
    await expect.poll(() => occurrences(stub, publicId, "Opened")).toBeGreaterThan(0);
    await stub.cancelCiWait(publicId);

    const first = pull.number;
    const second = first + 1;
    const base = refs.get(first);

    if (base === undefined) throw new Error("The first pull request has no branch");

    const open = openPull(`${base}-stack`);

    expect(
      await runInDurableObject(stub, (agent) =>
        agent["githubForSession"](conversation, { operation: { ...open.operation, base } }),
      ),
    ).toMatchObject({ ok: true, result: { number: second }, ciWait: expect.any(Object) });

    expect(await stored(home, `session-created-pr:${conversation}`)).toMatchObject({
      number: second,
    });
    expect(await ownerStored(prOwnerKey())).toBe(opener);

    const { parentConversation, chief } = await runInDurableObject(
      owner(),
      async (agent, state) => {
        const parentConversation = await state.storage.get<ConversationId>(`session:${parent}`);

        const chief = await agent["harness"].createConversation(
          { ownership: { kind: "ownerless" } },
          BACKGROUND_CONTEXT,
        );

        await state.storage.put("chief:session", { session: "chief", conversation: chief.id });

        return { parentConversation, chief: chief.id };
      },
    );

    if (parentConversation === undefined) throw new Error("No parent conversation");

    const mark = (target: DurableObjectStub<Agent>, id: ConversationId, number: number) => {
      pull.draft = true;

      return runInDurableObject(target, (agent) =>
        agent["githubForSession"](id, {
          operation: { action: "mark_pull_request_ready", repository, number },
        }),
      );
    };

    for (const number of [first, second]) {
      expect(await mark(stub, conversation, number)).toMatchObject({
        ok: true,
        result: { number, draft: false },
      });
      expect(await mark(owner(), parentConversation, number)).toMatchObject({
        ok: true,
        result: { number, draft: false },
      });
      expect(await mark(owner(), chief, number)).toMatchObject({
        ok: true,
        result: { number, draft: false },
      });
    }

    expect(await ownerStored(`pr-owner:${repository}#${second}`)).toBe(opener);
  },
);

it("does not register a pending stacked PR after another PR takes its number", async () => {
  const { publicId, stub, home } = await remoteChild();

  await expect.poll(() => ownerStored(prOwnerKey())).toBe(publicId);
  await clearDraftWait(stub, publicId);

  const conversation = await runInDurableObject(stub, (agent) => agent["adopted"]?.conversation);

  if (conversation === undefined) throw new Error("No opener conversation");

  const base = branchFor(publicId);
  const open = openPull(`${base}-stack`);
  const number = pull.number + 1;
  const key = `pr-owner:${repository}#${number}`;
  const pending = `session-pull-owned:${repository}#${number}`;

  const register = vi.spyOn(Agent.prototype, "pullOwned").mockResolvedValue({
    ok: false,
    retry: true,
    error: "Owner unavailable",
  });

  expect(
    await runInDurableObject(stub, (agent) =>
      agent["githubForSession"](conversation, { operation: { ...open.operation, base } }),
    ),
  ).toMatchObject({ ok: true, result: { number } });
  expect(await ownerStored(key)).toBeUndefined();
  expect(await stored(home, pending)).not.toHaveProperty("answeredAt");

  replacement.add(number);
  register.mockRestore();
  await abortAllDurableObjects();
  await env.AGENT.getByName(home)
    .status(0, true)
    .catch(() => undefined);

  await expect.poll(() => stored(home, pending)).toMatchObject({ answeredAt: expect.any(Number) });
  expect(await ownerStored(key)).toBeUndefined();
});

it("refuses a node-backed claim clearly if GitHub omits the node ID", async () => {
  const { publicId } = await remoteChild();

  await expect.poll(() => ownerStored(prOwnerKey())).toBe(publicId);
  const number = pull.number + 1;
  const branch = `${branchFor(publicId)}-stack`;

  refs.set(number, branch);
  missingNodeIds.add(number);

  expect(
    await owner().pullOwned({
      sessionPublicId: publicId,
      repository,
      number,
      branch,
      nodeId: pullNode(number),
    }),
  ).toEqual({
    ok: false,
    retry: false,
    error: `GitHub did not return a PR node ID for ${repository}#${number}; ownership was not recorded.`,
  });
  expect(await ownerStored(`pr-owner:${repository}#${number}`)).toBeUndefined();
});

it("does not recover ownership from an answered legacy branch receipt", async () => {
  const { publicId, stub, home } = await remoteChild();

  await expect.poll(() => ownerStored(prOwnerKey())).toBe(publicId);
  const conversation = await runInDurableObject(stub, (agent) => agent["adopted"]?.conversation);

  if (conversation === undefined) throw new Error("No opener conversation");

  const number = pull.number + 1;
  const branch = `${branchFor(publicId)}-stack`;
  const claim = `session-pull-owned:${repository}#${number}`;
  const key = `pr-owner:${repository}#${number}`;
  const at = Date.now();

  refs.set(number, branch);
  await runInDurableObject(stub, (_, state) =>
    state.storage.put({
      [claim]: { repository, number, branch, at, answeredAt: at },
      [key]: conversation,
    }),
  );

  await abortAllDurableObjects();
  await env.AGENT.getByName(home)
    .status(0, true)
    .catch(() => undefined);

  await expect
    .poll(() =>
      runInDurableObject(env.AGENT.getByName(home), (agent) => agent["pullOwnedRecovered"]),
    )
    .toBe(true);
  expect(await ownerStored(key)).toBeUndefined();
  expect(await stored(home, claim)).not.toHaveProperty("nodeId");
  expect(opened).toBe(1);
});

it("keeps the session object's alarm out of the draft sweep, so it cannot fire in a loop", async () => {
  const { home, stub, publicId } = await remoteChild();
  const child = env.AGENT.getByName(home);

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBeDefined();

  const watcher = await runInDurableObject(child, async (agent, state) => ({
    at: agent["draftWatchAt"],
    alarm: await state.storage.getAlarm(),
  }));

  expect(watcher.at).toBe(Infinity);
  expect(watcher.alarm === null || watcher.alarm > Date.now()).toBe(true);
  expect(await keys(home)).not.toContain("draft-watch:next");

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

  expect(
    await runInDurableObject(child, (agent) => ({
      pending: [...agent["pullOwnedClaims"].keys()],
      retryAt: agent["pullOwnedRetryAt"],
    })),
  ).toMatchObject({ pending: [registration], retryAt: expect.any(Number) });
  expect(await ownerStored(prOwnerKey())).toBeUndefined();

  failing = false;
  expect(await runDurableObjectAlarm(child)).toBe(true);
  await expect
    .poll(() => ownerStored(prOwnerKey()), { timeout: 20_000, interval: 500 })
    .toBe(publicId);
  expect(await stored(home, registration)).toMatchObject({ answeredAt: expect.any(Number) });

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

  await runInDurableObject(child, (agent) => {
    agent["pendPullOwned"] = async () => {
      throw new Error("evicted before the claim was sent");
    };
  });

  await child.prompt(publicId, "Open another PR", crypto.randomUUID());

  const second = `pr-owner:${repository}#${pull.number + 1}`;

  await expect
    .poll(() => stored(home, `session-pull-owned:${repository}#${pull.number + 1}`), {
      timeout: 20_000,
    })
    .toMatchObject({ number: pull.number + 1 });
  expect(
    await stored(home, `session-pull-owned:${repository}#${pull.number + 1}`),
  ).not.toHaveProperty("answeredAt");
  expect(await ownerStored(second)).toBeUndefined();

  await abortAllDurableObjects();

  await env.AGENT.getByName(home)
    .status(1)
    .catch(() => undefined);

  await expect.poll(() => ownerStored(second), { timeout: 30_000 }).toBe(publicId);
}, 60_000);

it("asks again when a draft's problems change on the same head", async () => {
  const { publicId, stub } = await remoteChild();

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBe(publicId);

  await clearDraftWait(stub, publicId);

  const child = env.AGENT.getByName(sessionObjectNameOf(publicId));

  const sweep = (at: number) =>
    runInDurableObject(owner(), (agent) => agent["draftWatch"]().sweep(at));

  await sweep(Date.now() + 200_000);

  await expect
    .poll(() => occurrences(stub, publicId, "[Draft pull request watch]"), { timeout: 20_000 })
    .toBe(1);

  await expect
    .poll(() => child.status(0, true).then((view) => view.state), { timeout: 20_000 })
    .toBe("idle");

  conclusion = "failure";

  await sweep(Date.now() + 400_000);

  await expect
    .poll(() => occurrences(stub, publicId, "[Draft pull request watch]"), { timeout: 20_000 })
    .toBe(2);
}, 60_000);

it("refuses a claim for a pull request another session owns, or one that is not its own", async () => {
  const first = await remoteChild();

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBe(first.publicId);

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

  expect(record?.branch).toBe(refs.get(pull.number));
  expect(record?.branch).not.toBe(branchFor(publicId));
}, 60_000);

it("refuses a pull request this App did not open, even on a branch it handed out", async () => {
  const { publicId } = await remoteChild("Investigate", { shared: true });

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

it.each(["owner", "session"] as const)(
  "blocks all three PR mutations in a read-only worker hosted in %s before any GitHub write",
  async (hosting) => {
    const number = pull.number;

    const operations = [
      { action: "mark_pull_request_ready", repository, number },
      { action: "convert_pull_request_to_draft", repository, number },
      { action: "close_pull_request", repository, number, comment: "Superseded" },
    ] as const;

    let results: string[] = [];
    mockFetch(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (url.hostname === "api.github.com") return fakeGitHub(url, init);

      const { toolOutputs } = await modelRequest(init);
      const operation = operations[toolOutputs.length];

      if (operation) {
        pull.draft = operation.action !== "convert_pull_request_to_draft";

        return toolCall("github", { operation });
      }

      results = toolOutputs;

      return answer("Done");
    });

    const child = await remoteChild("Try each change to the pull request", {
      mode: "ask",
      ownerHosted: hosting === "owner",
    });

    await expect.poll(() => results, { timeout: 20_000 }).toHaveLength(3);
    expect(results.map((result) => JSON.parse(result))).toEqual(
      operations.map(() => expect.objectContaining({ ok: false, code: "read_only" })),
    );
    expect(pullMutations()).toEqual([]);
    expect(sent.filter(({ path }) => path === `/repos/${repository}/pulls/${number}`)).toEqual([]);

    expect(await ownerStored(`home:${child.publicId}`)).toBe(
      hosting === "owner" ? undefined : child.home,
    );

    if (hosting === "owner")
      await expect.poll(() => occurrences(owner(), child.publicId, "read_only")).toBe(3);
  },
  60_000,
);

it("leaves a read-only worker's messages from its parent alone, and refuses automation", async () => {
  const { publicId } = await remoteChild("Investigate", { mode: "ask" });
  const child = env.AGENT.getByName(sessionObjectNameOf(publicId));

  await expect
    .poll(() => child.status(0, true).then((view) => view.state), { timeout: 20_000 })
    .toBe("idle");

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

  const conversation = await runInDurableObject(child, (agent) => agent["adopted"]?.conversation);

  if (conversation === undefined) throw new Error("the session object adopted no conversation");

  await runInDurableObject(child, async (_, state) => {
    const key = `session-meta:${conversation}`;
    const meta = (await state.storage.get<{ archived?: boolean }>(key)) ?? {};

    await state.storage.put(key, { ...meta, archived: true });
  });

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

  for (let attempt = 0; attempt < 5; attempt++)
    await runInDurableObject(child, (agent) => agent["flushPullOwned"]());

  expect(await runInDurableObject(child, (agent) => agent["pullOwnedClaims"].size)).toBe(0);
  expect(await stored(home, registration)).toMatchObject({ attempts: 5 });
  expect(await stored(home, registration)).not.toHaveProperty("answeredAt");
  expect(await ownerStored(prOwnerKey())).toBeUndefined();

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

it("pauses a remote draft opener on an unanswered question", async () => {
  const { publicId, stub } = await remoteChild();
  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBe(publicId);

  const conversation = await runInDurableObject(stub, (agent) => agent["adopted"]?.conversation);

  if (conversation === undefined) throw new Error("No adopted conversation");
  await expect
    .poll(() => stored(sessionObjectNameOf(publicId), sessionStatusKey(conversation)), {
      timeout: 20_000,
    })
    .toBeDefined();

  await runInDurableObject(stub, async (_, state) => {
    await state.storage.put(sessionStatusKey(conversation), {
      text: "Need a decision",
      ask: "Which option?",
      at: Date.now(),
    });
  });

  const sweep = (at: number) =>
    runInDurableObject(owner(), (agent) => agent["draftWatch"]().sweep(at));

  await sweep(Date.now() + 200_000);
  await sweep(Date.now() + 400_000);

  expect(await watchOf(pull.number)).toMatchObject({ stage: "session", pausedForQuestion: true });
  expect(await occurrences(stub, publicId, "[Draft pull request watch]")).toBe(0);
}, 60_000);

it("escalates a stuck draft from the remote worker to its parent, in owner", async () => {
  const { parent, publicId, stub } = await remoteChild();

  await expect.poll(() => ownerStored(prOwnerKey()), { timeout: 20_000 }).toBe(publicId);

  const sweep = (at: number) =>
    runInDurableObject(owner(), (agent) => agent["draftWatch"]().sweep(at));

  await expect
    .poll(() => stub.status(0, true).then((view) => view.state), { timeout: 20_000 })
    .toBe("idle");
  expect(await stub.ciWait(publicId)).toMatchObject({ wait: { kind: "ci" } });
  await sweep(Date.now() + 200_000);
  expect((await watchOf(pull.number))?.nudged).toBeUndefined();
  expect(await occurrences(stub, publicId, "[Draft pull request watch]")).toBe(0);

  await stub.cancelCiWait(publicId);
  await sweep(Date.now() + 400_000);

  await expect
    .poll(() => occurrences(stub, publicId, "[Draft pull request watch]"), { timeout: 20_000 })
    .toBe(1);

  await expect
    .poll(() => stub.status(0, true).then((view) => view.state), { timeout: 20_000 })
    .toBe("idle");
  await sweep(Date.now() + 600_000);
  await sweep(Date.now() + 800_000);

  await expect
    .poll(() => occurrences(owner(), parent, "[Draft pull request watch]"), { timeout: 20_000 })
    .toBe(1);

  const watch = await runInDurableObject(owner(), (agent) =>
    agent["harness"].snapshot(PullWatches, BACKGROUND_CONTEXT),
  );

  expect(watch?.watches[`${repository}#${pull.number}`]).toMatchObject({ stage: "parent" });
}, 60_000);

it("lets a stranger and the parent in owner mark a remote opener’s draft ready", async () => {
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

  for (const caller of [strangerConversation, parentConversation]) {
    sent = [];
    pull.draft = true;
    expect(await markReady(caller)).toMatchObject({
      ok: true,
      result: { draft: false, number: pull.number },
    });
    expect(pull.draft).toBe(false);
    expect(pullMutations()).toEqual([
      expect.objectContaining({ body: expect.stringContaining("markPullRequestReadyForReview") }),
    ]);
    expect(await ownerStored(prOwnerKey())).toBe(publicId);
  }
}, 60_000);

it("leaves every path a session in owner unchanged", async () => {
  const parent = await createSession();

  const conversation = await runInDurableObject(owner(), (_, state) =>
    state.storage.get<number>(`session:${parent}`),
  );

  if (conversation === undefined) throw new Error("the session has no conversation");

  await owner().prompt(parent, "Open a PR", crypto.randomUUID());

  await expect
    .poll(() => stored("owner", `session-created-pr:${conversation}`), { timeout: 20_000 })
    .toBeDefined();

  expect(await ownerStored(prOwnerKey())).toBe(conversation);
  expect(await ownerStored("draft-watch:next")).toBeTypeOf("number");

  expect((await keys("owner")).filter((key) => key.startsWith("session-pull-owned:"))).toEqual([]);
  expect(
    await runInDurableObject(owner(), (agent) =>
      agent["harness"].snapshot(PullWatches, BACKGROUND_CONTEXT),
    ),
  ).toMatchObject({
    watches: { [`${repository}#${pull.number}`]: { opener: String(conversation) } },
  });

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

  await clearDraftWait(grand.stub, grand.publicId);

  const sweep = (at: number) =>
    runInDurableObject(owner(), (agent) => agent["draftWatch"]().sweep(at));

  const nudge = `[Draft pull request watch] ${repository}#${number}`;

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

  await clearDraftWait(grand.stub, grand.publicId);

  const sweep = (at: number) =>
    runInDurableObject(owner(), (agent) => agent["draftWatch"]().sweep(at));

  const nudge = `[Draft pull request watch] ${repository}#${number}`;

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

  await expect
    .poll(
      async () => {
        await sweep(next());

        return occurrences(worker.stub, worker.publicId, nudge);
      },
      { timeout: 40_000, interval: 1_000 },
    )
    .toBe(1);

  expect(await watchOf(number)).toMatchObject({ stage: "parent" });
  expect((await watchOf(number))?.nudged).toBeUndefined();
  expect(sent).toHaveLength(1);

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

  await clearDraftWait(first.stub, first.publicId);
  await clearDraftWait(second.stub, second.publicId);
  await clearDraftWait(third.stub, third.publicId);

  const forged = mintObjectSessionId();

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.delete(`child-parent:${first.publicId}`);
    await state.storage.put({
      [`child-parent:${second.publicId}`]: forged,
      [`home:${forged}`]: sessionObjectNameOf(worker.publicId),
      [`child-parent:${third.publicId}`]: "not-a-session-id",

      [`home:not-a-session-id`]: sessionObjectNameOf(worker.publicId),
    });
  });

  const sweep = (at: number) =>
    runInDurableObject(owner(), (agent) => agent["draftWatch"]().sweep(at));

  let tick = 0;
  const next = () => Date.now() + 300_000 + ++tick * 10_000;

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

    expect(
      await occurrences(
        worker.stub,
        worker.publicId,
        `[Draft pull request watch] ${repository}#${number}`,
      ),
    ).toBe(0);
  }
}, 90_000);

it("moves the parent rung to the owner without delivering to an archived or read-only parent", async () => {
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

  await clearDraftWait(first.stub, first.publicId);
  await clearDraftWait(second.stub, second.publicId);

  const conversationOf = (stub: DurableObjectStub<Agent>) =>
    runInDurableObject(stub, (agent) => agent["adopted"]?.conversation);

  const archivedConversation = await conversationOf(archived.stub);

  if (archivedConversation === undefined) throw new Error("the worker adopted no conversation");

  await runInDurableObject(archived.stub, async (_, state) => {
    const key = `session-meta:${archivedConversation}`;
    const meta = (await state.storage.get<{ archived?: boolean }>(key)) ?? {};

    await state.storage.put(key, { ...meta, archived: true });
  });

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
  ).toHaveLength(0);
  expect(
    attempts.filter(
      (attempt) =>
        attempt.publicId === readOnly.publicId && attempt.content.includes(`#${thirdNumber}`),
    ),
  ).toHaveLength(0);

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

it("lets remote sessions mutate pull requests with or without a recorded opener", async () => {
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

  const act = async (
    stub: DurableObjectStub<Agent>,
    action: "mark_pull_request_ready" | "convert_pull_request_to_draft" | "close_pull_request",
    target: number,
  ) => {
    const conversation = await runInDurableObject(stub, (agent) => agent["adopted"]?.conversation);

    if (conversation === undefined) throw new Error("the session object adopted no conversation");

    return runInDurableObject(stub, (agent) =>
      agent["githubForSession"](conversation, {
        operation: { action, repository, number: target },
      }),
    );
  };

  const mark = async (caller: DurableObjectStub<Agent>, target: number) => {
    pull.draft = true;
    sent = [];
    expect(await act(caller, "mark_pull_request_ready", target)).toMatchObject({
      ok: true,
      result: { number: target, draft: false },
    });
    expect(pull.draft).toBe(false);
    expect(pullMutations()).toEqual([
      expect.objectContaining({ body: expect.stringContaining(pullNode(target)) }),
    ]);
  };

  await mark(grand.stub, number);
  await mark(worker.stub, number);

  const ancestor = await runInDurableObject(owner(), (_, state) =>
    state.storage.get<ConversationId>(`session:${worker.parent}`),
  );

  if (ancestor === undefined) throw new Error("the local ancestor has no conversation");

  pull.draft = true;
  sent = [];
  expect(
    await runInDurableObject(owner(), (agent) =>
      agent["githubForSession"](ancestor, {
        operation: { action: "mark_pull_request_ready", repository, number },
      }),
    ),
  ).toMatchObject({ ok: true, result: { number, draft: false } });
  expect(pull.draft).toBe(false);
  expect(pullMutations()).toHaveLength(1);

  await mark(sibling.stub, number);
  await mark(stranger.stub, number);

  const unrecorded = 999;
  refs.set(unrecorded, "feature/external");
  foreign.add(unrecorded);
  await mark(worker.stub, unrecorded);

  const key = (target: number) => `pr-owner:${repository}#${target}`;

  for (const [caller, target, opener] of [
    [stranger.stub, number, grand.publicId],
    [worker.stub, unrecorded, undefined],
  ] as const) {
    pull.draft = false;
    sent = [];
    expect(await ownerStored(key(target))).toBe(opener);
    expect(await act(caller, "convert_pull_request_to_draft", target)).toMatchObject({
      ok: true,
      result: { number: target, draft: true },
    });
    expect(pull.draft).toBe(true);
    expect(await ownerStored(key(target))).toBe(opener);

    expect(await act(caller, "close_pull_request", target)).toMatchObject({
      ok: true,
      result: { number: target },
    });
    expect(closed.has(target)).toBe(true);
    expect(await ownerStored(key(target))).toBe(opener);
    expect(pullMutations()).toEqual([
      expect.objectContaining({ body: expect.stringContaining("convertPullRequestToDraft") }),
      { method: "PATCH", path: `/repos/${repository}/pulls/${target}`, body: '{"state":"closed"}' },
    ]);
  }
}, 120_000);

it("reconciles acknowledged facts when a retried PR claim succeeds despite a failed reverse refresh", async () => {
  const refresh = vi
    .spyOn(Agent.prototype, "refreshSidebarFacts")
    .mockRejectedValue(new Error("refresh interrupted"));

  let blocked = true;
  const register = Agent.prototype.pullOwned;

  vi.spyOn(Agent.prototype, "pullOwned").mockImplementation(async function (this: Agent, claim) {
    return blocked
      ? { ok: false, retry: true, error: "Owner storage temporarily unavailable" }
      : register.call(this, claim);
  });

  const { publicId, stub } = await remoteChild();

  await expect.poll(() => occurrences(stub, publicId, "Opened"), { timeout: 10_000 }).toBe(1);
  await expect
    .poll(() => runInDurableObject(stub, (agent) => agent["factsAck"]), { timeout: 10_000 })
    .toContain(`"number":${pull.number}`);
  expect((await owner().remoteFact(publicId))?.row.pullRequest).toBeUndefined();
  expect(await ownerStored(prOwnerKey())).toBeUndefined();

  blocked = false;
  await runInDurableObject(stub, (agent) => agent["flushPullOwned"]());
  expect(await ownerStored(prOwnerKey())).toBe(publicId);
  await expect.poll(() => refresh.mock.calls.length).toBe(1);
  await expect
    .poll(() => owner().remoteFact(publicId), { timeout: 5_000 })
    .toMatchObject({ pullClaimed: true, row: { pullRequest: { number: pull.number } } });
}, 30_000);

it.each([
  { kind: "pr_checks", timeout: false },
  { kind: "pr_checks", timeout: true },
  { kind: "workflow_run", timeout: false },
  { kind: "workflow_run", timeout: true },
] as const)(
  "resumes a homed $kind wait once after eviction (timeout: $timeout)",
  async ({ kind, timeout }) => {
    await signIn();
    await owner().setSessionObjects(false, undefined, { web: true });
    checksPending = true;
    const publicId = await createSession();
    expect(publicId).toHaveLength(16);

    const stub = () => env.AGENT.getByName(sessionObjectNameOf(publicId));

    const wait = () =>
      runInDurableObject(stub(), (agent) => {
        const conversation = agent["adopted"]?.conversation;

        if (conversation === undefined) throw new Error("No adopted web session");

        return agent["ciWaiter"].current(conversation);
      });

    const wakes: string[] = [];
    const marker = "Restarted session handled CI";
    mockFetch(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      if (url.hostname === "api.github.com") return fakeGitHub(url, init);

      const { lastUser, lastIsTool } = await modelRequest(init);

      if (lastIsTool) return answer("Registered the CI wait");

      if (lastUser.includes("[CI wait ")) {
        wakes.push(lastUser);

        return answer(marker);
      }

      return sse({
        type: "function_call",
        id: "fc_wait",
        call_id: "call_wait",
        name: "wait_for",
        arguments: JSON.stringify({
          kind,
          repository,
          timeout_minutes: 2,
          ...(kind === "pr_checks" ? { number: pull.number } : { run_id: 99 }),
        }),
      });
    });

    const response = await SELF.fetch(`https://worker/api/sessions/${publicId}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content: "Wait for CI then report", requestId: crypto.randomUUID() }),
    });

    expect(response.status).toBe(202);
    await expect
      .poll(() => occurrences(stub(), publicId, "Registered the CI wait"), { timeout: 2_500 })
      .toBe(1);

    const pending = await wait();

    if (pending === undefined) throw new Error("The web session did not persist its CI wait");

    await abortAllDurableObjects();
    expect((await wait())?.id).toBe(pending.id);
    expect(await ownerStored(prOwnerKey())).toBeUndefined();
    checksPending = timeout;

    if (kind === "pr_checks" && !timeout) {
      expect(
        await githubHook("check_suite", {
          action: "requested",
          installation: { id: 7 },
          repository: { full_name: repository },
          check_suite: { head_sha: HEAD, pull_requests: [] },
        }),
      ).toBe(204);

      const ownerIntake = vi.spyOn(Agent.prototype, "githubWebhook");
      const nudges = vi.spyOn(Agent.prototype, "nudgeCi");

      expect(
        await githubHook("check_suite", {
          action: "completed",
          installation: { id: 7 },
          repository: { full_name: repository },
          check_suite: { head_sha: HEAD, pull_requests: [] },
        }),
      ).toBe(202);
      expect(ownerIntake).not.toHaveBeenCalled();
      expect(nudges.mock.calls).toEqual([
        [
          {
            installationId: 7,
            repository,
            shas: [HEAD],
            pulls: [],
          },
        ],
      ]);
      expect((await wait())?.id).toBe(pending.id);
    }

    await abortAllDurableObjects();
    const firstAlarm = Date.parse(timeout ? pending.timeout : pending.next_poll) + 1_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(firstAlarm);
    expect(await runDurableObjectAlarm(stub())).toBe(true);

    if (kind === "pr_checks" && !timeout) {
      await expect.poll(async () => (await wait())?.last_seen).toContain("1 passed");
      expect(wakes).toEqual([]);
      await abortAllDurableObjects();
      clock.mockReturnValue(firstAlarm + PR_SETTLE_MS + 1_000);
      expect(await runDurableObjectAlarm(stub())).toBe(true);
    }

    await expect.poll(() => occurrences(stub(), publicId, marker), { timeout: 2_500 }).toBe(1);
    expect(wakes).toHaveLength(1);
    expect(wakes[0]).toContain(
      timeout ? "Timed out" : kind === "pr_checks" ? "checks passed" : "success",
    );
    expect(await wait()).toBeUndefined();

    await abortAllDurableObjects();
    await runDurableObjectAlarm(stub());
    expect(await occurrences(stub(), publicId, marker)).toBe(1);
  },
);
