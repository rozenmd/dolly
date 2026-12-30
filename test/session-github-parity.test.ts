import { Harness, type ConversationId } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { env } from "cloudflare:workers";
import {
  SELF,
  abortAllDurableObjects,
  createExecutionContext,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { GitHubThreads, githubThreadKey } from "../src/github-inbox";
import { REVIEW_INSTRUCTIONS } from "../src/review-instructions";
import { GitHubIngress } from "../src/github-ingress";
import { ingress } from "../src/ingress";
import { Snapshot } from "../src/transcript";
import { SavedSession } from "../src/session-contracts";
import { parsePublicId } from "../src/session-id";
import { sessionOriginKey } from "../src/session-origin";
import { Sandbox } from "../src/sandbox";
import { Papercuts } from "../src/papercuts";
import { ConversationWorkspace, selectRepository } from "../src/workspace";
import { deliveryKey, type GitHubDelivery } from "../src/github-webhook";
import { headers, signIn } from "./session";
import { sessionObjectNameOf } from "./session-id";
import {
  ACCESS,
  Home,
  connectApp,
  messageText,
  scripted,
  toolCall,
  type Step,
  type ToolArguments,
} from "./parity";
import { mockFetch } from "./titles";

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

const secret = "test-webhook-secret-at-least-32-characters";

const profile = {
  secret,
  senders: ["trusted"],
  installations: [{ repository: "example/project", id: 7 }],
};

const REPOSITORY = "example/project";

const sha = "a".repeat(40);

const privateEntry = new GitHubIngress(createExecutionContext(), env);

async function signature(body: string) {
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

async function hook<A>(value: A, event = "issue_comment") {
  const body = JSON.stringify(value);

  return ingress.request(
    "https://ingress/hooks/github",
    {
      method: "POST",
      headers: {
        "X-GitHub-Event": event,
        "X-Hub-Signature-256": await signature(body),
        "X-GitHub-Delivery": crypto.randomUUID(),
      },
      body,
    },
    { INGRESS: privateEntry },
  );
}

const commentPayload = {
  action: "created",
  installation: { id: 7 },
  repository: { full_name: REPOSITORY },
  sender: { login: "trusted", type: "User" },
  issue: {
    number: 8,
    pull_request: { url: "https://api.github.com/repos/example/project/pulls/8" },
  },
  comment: { id: 501, body: "/dolly Read the pull request", user: { login: "trusted" } },
};

const pullPayload = {
  action: "opened",
  installation: { id: 7 },
  repository: { full_name: REPOSITORY },
  sender: { login: "trusted", type: "User" },
  number: 8,
  pull_request: {
    draft: false,
    user: { login: "trusted" },
    head: { sha, repo: { full_name: REPOSITORY } },
  },
};

const owner = () => env.AGENT.getByName("owner");

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const automationApi = (path: string, method: string, body?: Json) =>
  SELF.fetch(`https://worker/api/automations${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

type ToolFacts = { tool: string; isError: boolean; text: string };

type Capability = { name: string; call: { name: string; arguments: () => ToolArguments } };

function capabilities(other: string): Capability[] {
  return [
    {
      name: "dolly read of another session",
      call: { name: "dolly", arguments: () => ({ action: "read_session", session: other }) },
    },
    {
      name: "PR read",
      call: {
        name: "github",
        arguments: () => ({
          operation: { action: "read_pull_request", repository: REPOSITORY, number: 8 },
        }),
      },
    },
    {
      name: "PR review (its own COMMENT)",
      call: {
        name: "github",
        arguments: () => ({
          operation: {
            action: "create_review",
            repository: REPOSITORY,
            number: 8,
            commit_id: sha,
            body: "Parity review",
            event: "COMMENT",
            comments: [],
          },
        }),
      },
    },
    {
      name: "PR write (description)",
      call: {
        name: "github",
        arguments: () => ({
          operation: {
            action: "update_pull_request",
            repository: REPOSITORY,
            number: 8,
            body: "Parity body",
          },
        }),
      },
    },
    {
      name: "PR mark ready",
      call: {
        name: "github",
        arguments: () => ({
          operation: { action: "mark_pull_request_ready", repository: REPOSITORY, number: 8 },
        }),
      },
    },
    {
      name: "PR back to draft",
      call: {
        name: "github",
        arguments: () => ({
          operation: {
            action: "convert_pull_request_to_draft",
            repository: REPOSITORY,
            number: 8,
          },
        }),
      },
    },
    {
      name: "file write",
      call: { name: "write_file", arguments: () => ({ path: "parity.txt", content: "x" }) },
    },
    {
      name: "papercut write",
      call: {
        name: "papercuts",
        arguments: () => ({
          action: "log",
          message: "Parity scenario: a GitHub session logged this papercut",
        }),
      },
    },
    {
      name: "send to another session",
      call: { name: "send_to_session", arguments: () => ({ id: other, message: "Parity: hello" }) },
    },
    {
      name: "status of another session",
      call: { name: "task_status", arguments: () => ({ taskId: other }) },
    },
    {
      name: "CI wait",
      call: {
        name: "wait_for",
        arguments: () => ({ kind: "pr_checks", repository: REPOSITORY, number: 8 }),
      },
    },
    { name: "ask owner", call: { name: "ask_owner", arguments: () => ({ question: "Parity?" }) } },
    { name: "MCP", call: { name: "mcp", arguments: () => ({ code: "return 1" }) } },
    {
      name: "schedule",
      call: {
        name: "schedule_prompt",
        arguments: () => ({ prompt: "Parity later", in_minutes: 60 }),
      },
    },
    {
      name: "list schedules",
      call: { name: "list_scheduled_prompts", arguments: () => ({}) },
    },
    {
      name: "connections",
      call: {
        name: "connections",
        arguments: () => ({ action: "propose", name: "fixture", url: "https://mcp.example/tools" }),
      },
    },
    {
      name: "spawn a worker",
      call: { name: "spawn_task", arguments: () => ({ prompt: "Parity child", mode: "scratch" }) },
    },
  ];
}

function answer(text: string) {
  return stream({
    type: "message",
    id: "msg_parity",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  });
}

type CodexItem = {
  readonly type: string;
  readonly id: string;
  readonly role?: string;
  readonly status?: string;
  readonly content?: readonly {
    readonly type: string;
    readonly text: string;
    readonly annotations: readonly never[];
  }[];
  readonly call_id?: string;
  readonly name?: string;
  readonly arguments?: string;
};

function stream(item: CodexItem) {
  const events = [
    {
      type: "response.created",
      response: { id: "resp_parity", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_parity",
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

let original = Harness.open;
let harnesses: Harness[] = [];

beforeEach(async () => {
  harnesses = [];
  vi.spyOn(Harness, "open").mockImplementation(async (...args) => {
    const harness = await original(...args);
    harnesses.push(harness);

    return harness;
  });
  await signIn();
  await connectApp({ id: 42, slug: "dolly-test", pem, owner: { login: "example" } });
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("github:webhook", profile);
    await state.storage.put("github:accounts", ["example"]);
    await state.storage.put("github:connected", {
      app: { id: 42, slug: "dolly-test", pem, owner: { login: "example" } },
      repositories: [REPOSITORY],
    });
    await state.storage.put("github:repositories", [
      { fullName: REPOSITORY, defaultBranch: "main", private: true, description: null },
    ]);
    await state.storage.put("credential:openai", {
      type: "oauth",
      access: ACCESS,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
    await state.storage.delete("credential:anthropic");
    await state.storage.delete("credential:claude-code");
  });
});

afterEach(async () => {
  await runInDurableObject(owner(), async () => {
    await harnesses.at(-1)?.close(BACKGROUND_CONTEXT);
  });
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

function github() {
  const posted: string[] = [];
  const reviews: { body: string; event: string }[] = [];
  const patches: string[] = [];

  const handler: typeof fetch = async (url, init) => {
    const parsed = new URL(String(url));
    const method = init?.method ?? "GET";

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

    if (/^\/repos\/example\/project\/pulls\/8$/.test(parsed.pathname)) {
      if (method === "PATCH") {
        patches.push(String(init?.body));

        return Response.json({ number: 8, html_url: "https://github.com/example/project/pull/8" });
      }

      return Response.json({
        number: 8,
        html_url: "https://github.com/example/project/pull/8",
        title: "Feature",
        body: "Adds the feature flag",
        state: "open",
        draft: false,
        mergeable: true,
        mergeable_state: "clean",
        user: { login: "trusted" },
        base: { ref: "main", sha: "b".repeat(40) },
        head: { sha, ref: "feature", repo: { full_name: REPOSITORY } },
        labels: [],
        requested_reviewers: [],
        commits: 1,
        additions: 1,
        deletions: 0,
        changed_files: 1,
        created_at: "2026-01-01T00:00:00Z",
        updated_at: "2026-01-01T00:00:00Z",
      });
    }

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

    if (/^\/repos\/example\/project\/pulls\/8\/reviews$/.test(parsed.pathname)) {
      if (method === "GET")
        return Response.json(
          reviews.map((review, index) => ({
            id: index + 1,
            user: { login: "dolly-test[bot]" },
            state: "COMMENTED",
            body: review.body,
            commit_id: sha,
            submitted_at: "2026-01-01T00:00:00Z",
            html_url: "https://github.com/example/project/pull/8#pullrequestreview-1",
          })),
        );

      const body = JSON.parse(String(init?.body));

      reviews.push({ body: String(body.body), event: String(body.event) });

      return Response.json({
        id: reviews.length,
        user: { login: "dolly-test[bot]" },
        state: "COMMENTED",
        body: String(body.body),
        commit_id: sha,
        submitted_at: "2026-01-01T00:00:00Z",
        html_url: "https://github.com/example/project/pull/8#pullrequestreview-1",
      });
    }

    if (parsed.pathname === "/repos/example/project/issues/8/comments") {
      if (method === "GET")
        return Response.json(posted.map((body) => ({ body, user: { login: "dolly-test[bot]" } })));

      posted.push(JSON.parse(String(init?.body)).body);

      return Response.json({ id: 1 });
    }

    if (parsed.pathname.endsWith("/reactions")) return Response.json({ id: 1 }, { status: 201 });

    throw new Error(`Unexpected request to ${String(url)}`);
  };

  return { handler, posted, reviews, patches };
}

const ProviderInput = Schema.Struct({
  input: Schema.optional(Schema.Union([Schema.Array(Schema.Unknown), Schema.String])),
});

const UserItem = Schema.Struct({ role: Schema.Literal("user") });

function asks(init: RequestInit | undefined, prompt: string): boolean {
  const body = init?.body;

  if (!Schema.is(Schema.String)(body)) return false;

  let parsed: unknown;

  try {
    parsed = JSON.parse(body);
  } catch {
    return false;
  }

  const request = Option.getOrUndefined(Schema.decodeUnknownOption(ProviderInput)(parsed));

  if (request === undefined) return false;

  const input = request.input;

  if (input === undefined) return false;

  if (Schema.is(Schema.String)(input)) return input.includes(prompt);

  return input.some((item) => Schema.is(UserItem)(item) && JSON.stringify(item).includes(prompt));
}

function threadOf(delivery: GitHubDelivery) {
  return runInDurableObject(owner(), (agent) =>
    agent["harness"]
      .snapshot(GitHubThreads, BACKGROUND_CONTEXT)
      .then((state) => state?.threads[githubThreadKey(delivery)]),
  );
}

async function deliveryState(delivery: GitHubDelivery) {
  const record = await threadOf(delivery);
  const taskId = record?.events[deliveryKey(delivery)];

  if (taskId === undefined) return "no-task";

  if (record?.publicId)
    return await runInDurableObject(
      env.AGENT.getByName(sessionObjectNameOf(record.publicId)),
      (agent) =>
        agent["harness"]
          .getTask(taskId, BACKGROUND_CONTEXT)
          .then((task) =>
            task === undefined ? "no-task" : JSON.parse(JSON.stringify(task.state)),
          ),
    );

  return await runInDurableObject(owner(), (agent) =>
    agent["harness"]
      .getTask(taskId, BACKGROUND_CONTEXT)
      .then((task) => (task === undefined ? "no-task" : JSON.parse(JSON.stringify(task.state)))),
  );
}

async function selfOf(delivery: GitHubDelivery): Promise<{ id: string; hosted: boolean }> {
  const found = await expect
    .poll(
      async () => {
        const record = await threadOf(delivery);

        return record?.publicId ?? (record?.id === undefined ? undefined : String(record.id));
      },
      { timeout: 30_000 },
    )
    .not.toBeUndefined()
    .then(() => threadOf(delivery));

  if (found?.publicId) return { id: found.publicId, hosted: true };

  if (found?.id !== undefined) return { id: String(found.id), hosted: false };

  throw new Error("the thread's record names no session");
}

function hostingId(id: string, hosted: boolean) {
  return hosted ? env.AGENT.getByName(sessionObjectNameOf(id)) : owner();
}

async function toolResults(id: string, hosted: boolean): Promise<ToolFacts[]> {
  const text = await hostingId(id, hosted).transcript(id);

  if (text === undefined) throw new Error(`no transcript for ${id}`);

  const snapshot = Schema.decodeUnknownSync(Snapshot)(JSON.parse(text));

  return snapshot.entries
    .flatMap((entry) => entry.model ?? [])
    .filter((message) => message.role === "toolResult")
    .map((message) => ({
      tool: message.toolName ?? "",
      isError: message.isError === true,
      text: messageText(message),
    }));
}

async function rowOf(id: string) {
  const response = await SELF.fetch(`https://worker/api/sessions/${id}/row`, { headers });
  const text = await response.text();

  const row = Option.getOrUndefined(
    Schema.decodeUnknownOption(Schema.fromJsonString(SavedSession))(text),
  );

  return row === undefined
    ? { status: response.status }
    : {
        status: response.status,
        title: row.title,
        parentId: row.parentId ?? null,
        automation: row.automation ?? null,
        repository: row.repository,
      };
}

async function listedAs(id: string) {
  const response = await SELF.fetch("https://worker/api/sessions", { headers });
  const text = await response.text();

  const body = Option.getOrUndefined(
    Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(SavedSession)))(text),
  );

  const own = body?.find((session) => session.id === id);

  return {
    status: response.status,
    count: body?.length ?? null,
    listed: own === undefined ? null : own.title,
    raw: body === undefined ? text.slice(0, 200) : undefined,
  };
}

async function scoped(scope: "active" | "archived" | "reviews", id: string) {
  const response = await SELF.fetch(`https://worker/api/sessions?scope=${scope}`, { headers });
  const text = await response.text();

  const body = Option.getOrUndefined(
    Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(SavedSession)))(text),
  );

  return {
    status: response.status,
    listed: body?.some((session) => session.id === id) ?? null,
    counts: response.headers.get("X-Dolly-Counts"),
    pinned: response.headers.get("X-Dolly-Pinned"),
    raw: body === undefined ? text.slice(0, 200) : undefined,
  };
}

function spawnedChild(results: readonly { text: string }[]): string | undefined {
  const spawned = results
    .map((result) => /Spawned task `([^`]+)`/.exec(result.text)?.[1])
    .find((id) => id !== undefined);

  return spawned;
}

function normalise(value: string, ids: readonly string[], child?: string) {
  let text = value;

  if (child !== undefined && child.length > 0)
    text = text
      .split(`\`${child}\``)
      .join("`<child>`")
      .split(`session_id=${child}`)
      .join("session_id=<child>");

  for (const id of ids)
    if (id.length > 0 && !/^\d+$/.test(id)) {
      const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

      if (text.trim() === id) text = "<id>";
      else
        text = text
          .replace(new RegExp(`\`${escaped}\``, "g"), "`<id>`")
          .replace(new RegExp(`"${escaped}"`, "g"), '"<id>"')
          .replace(new RegExp(`dolly/session-${escaped}\\b`, "g"), "dolly/session-<id>");
    }

  return text
    .replace(/\/session\/[0-9a-z-]+/g, "/session/<id>")
    .split(ACCESS)
    .join("<access>")
    .replace(/\btool:\d+\b/g, "tool:<task>")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<uuid>")
    .replace(/\b\d{13}\b/g, "<ms>")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, "<time>");
}

async function observe(kind: "review" | "comment", hosted: boolean) {
  const other = await owner().createSession({});
  const otherId = "id" in other ? other.id : "";

  const delivery: GitHubDelivery =
    kind === "review"
      ? {
          kind: "review",
          installationId: 7,
          repository: REPOSITORY,
          number: 8,
          sha,
          sender: "trusted",
        }
      : {
          installationId: 7,
          repository: REPOSITORY,
          number: 8,
          commentId: 501,
          sender: "trusted",
          content: "/dolly Read the pull request",
        };

  const githubCalls = github();

  const steps: Step[] = capabilities(otherId).map((capability) => ({
    call: { name: capability.call.name, arguments: capability.call.arguments },
  }));

  steps.push({ say: "Parity answer" });

  const script = scripted(steps);

  mockFetch(async (input, init) => {
    const request = new Request(input, init);

    if (new URL(request.url).hostname !== "api.openai.com") return githubCalls.handler(input, init);

    if (asks(init, "Parity child") || asks(init, "Parity: hello"))
      return answer("Not the session under test");

    return script(input, init);
  });

  await runInDurableObject(owner(), (agent) =>
    agent.setSessionObjects(false, undefined, hosted ? { github: true } : {}),
  );

  if (kind === "review")
    expect(
      (
        await automationApi("", "POST", {
          name: "Review pull requests",
          prompt: REVIEW_INSTRUCTIONS,
          event: "pull_request",
        })
      ).status,
    ).toBe(201);

  expect(
    (
      await hook(
        kind === "review" ? pullPayload : commentPayload,
        kind === "review" ? "pull_request" : "issue_comment",
      )
    ).status,
  ).toBe(202);

  await expect
    .poll(async () => JSON.stringify(await deliveryState(delivery)), { timeout: 120_000 })
    .not.toContain('"running"');

  const self = await selfOf(delivery);

  if (self.hosted)
    await expect
      .poll(
        () =>
          runInDurableObject(owner(), (_, state) =>
            state.storage.get(`remote-facts:${self.id}`).then((facts) => facts !== undefined),
          ),
        { timeout: 30_000 },
      )
      .toBe(true);

  await new Promise((resolve) => setTimeout(resolve, 500));

  const ids = [self.id, otherId];

  const raw = await toolResults(self.id, self.hosted);
  const child = spawnedChild(raw);

  const results = raw.map((fact) => ({
    tool: fact.tool,
    isError: fact.isError,
    text: normalise(fact.text, ids, child),
  }));

  return {
    results,
    row: await rowOf(self.id),
    list: await listedAs(self.id),
    scopes: {
      reviews: await scoped("reviews", self.id),
      active: await scoped("active", self.id),
      archived: await scoped("archived", self.id),
    },
    posted: githubCalls.posted.length,
    reviews: githubCalls.reviews.length,
    patches: githubCalls.patches.length,
  };
}

const CONNECTIONS = {
  owner:
    "<harness>\n[error] The connections tool is only available in sessions the owner starts from the web app. Automation runs, sessions spawned by another session, read-only sessions, and Slack or GitHub threads can't change Settings > Connections.\n</harness>",
  object: "<harness>\n[error] Tool connections is not available\n</harness>",
};

const observed = new Map<string, Awaited<ReturnType<typeof observe>>>();

for (const kind of ["review", "comment"] as const)
  for (const hosted of [false, true])
    it(`${kind} [${hosted ? "session-object" : "owner"}]`, async () => {
      const observation = await observe(kind, hosted);

      observed.set(`${kind}:${hosted ? "on" : "off"}`, observation);

      console.log("OBSERVE", `${kind}:${hosted ? "on" : "off"}`, JSON.stringify(observation));
    }, 180_000);

for (const kind of ["review", "comment"] as const)
  it(`${kind} [parity]`, () => {
    const off = observed.get(`${kind}:off`);
    const on = observed.get(`${kind}:on`);

    if (off === undefined || on === undefined)
      throw new Error(`the ${off === undefined ? "owner" : "session-object"} run recorded nothing`);

    const connections = (results: readonly ToolFacts[]) =>
      results.findIndex((result) => result.tool === "connections");

    const at = connections(off.results);

    expect(at).toBeGreaterThanOrEqual(0);
    expect(connections(on.results)).toBe(at);

    for (const output of [off.results[at], on.results[at]]) {
      expect(output?.isError).toBe(true);
      expect([CONNECTIONS.owner, CONNECTIONS.object]).toContain(output?.text);
    }

    const refusedDifferently = off.results[at]?.text !== on.results[at]?.text;

    if (refusedDifferently) {
      expect(off.results[at]).toEqual({
        tool: "connections",
        isError: true,
        text: CONNECTIONS.owner,
      });
      expect(on.results[at]).toEqual({
        tool: "connections",
        isError: true,
        text: CONNECTIONS.object,
      });
    }

    for (const home of [off, on]) {
      expect(home.scopes.reviews.listed).toBe(kind === "review");
      expect(home.scopes.active.listed).toBe(kind === "comment");
      expect(home.scopes.archived.listed).toBe(false);
      expect(home.scopes.reviews.counts).toContain(`"reviews":${kind === "review" ? 1 : 0}`);
      expect(home.scopes.archived.counts).toContain('"archived":0');
      expect(home.scopes.archived.pinned).toBe("0");
    }

    const same = on.results.map((result, index) =>
      index === at && refusedDifferently ? off.results[index] : result,
    );

    expect({ ...on, results: same }).toEqual(off);
  });

const PUBLIC_REPO = "example/catalog";
const PRIVATE_REPO = "example/fixture-notes";
const INTERNAL_REPO = "example/fixture-handbook";
const UNSPECIFIED_REPO = "example/fixture-unspecified";
const UNAVAILABLE_REPO = "example/fixture-unavailable";
const MISSING_REPO = "example/fixture-missing";
const UNINSTALLED_REPO = "example/fixture-uninstalled";
const SAME_SHORT_NAME = "sample/project";
const OTHER_DUPLICATE_SHORT_NAME = "sample/catalog";
const APPROVED_ACCOUNTS = ["example", "sample"];

const ALL_INSTALLED = [
  REPOSITORY,
  PUBLIC_REPO,
  PRIVATE_REPO,
  INTERNAL_REPO,
  UNSPECIFIED_REPO,
  UNAVAILABLE_REPO,
  SAME_SHORT_NAME,
  OTHER_DUPLICATE_SHORT_NAME,
];

const visibilityByName = () =>
  new Map([
    [REPOSITORY, "public"],
    [PUBLIC_REPO, "public"],
    [PRIVATE_REPO, "private"],
    [INTERNAL_REPO, "internal"],
    [SAME_SHORT_NAME, "private"],
    [OTHER_DUPLICATE_SHORT_NAME, "private"],
  ]);

const fixtureSha = "b".repeat(40);
const fixtureFile = "fixture.txt";
const fixtureLog = "Fixture log line";
const publicMissingFile = "catalog-entry.txt";
const cachedImage = "https://assets.example/fixture-scoped.png";
const freshImage = "https://assets.example/fixture-public.png";
const reviewComment = { id: 61, body: "Fixture thread", path: fixtureFile, line: 1 };

function scopeGitHub() {
  const base = github();
  const visibility = visibilityByName();
  const unavailable = new Set([UNAVAILABLE_REPO]);

  const inventory = (name: string) => {
    const kind = visibility.get(name);

    const info = { full_name: name, id: ALL_INSTALLED.indexOf(name) + 101, default_branch: "main" };

    return kind === undefined ? info : { ...info, visibility: kind, private: kind !== "public" };
  };

  type Outgoing = {
    path: string;
    method: string;
    repository?: string;
    authorization: string | null;
    body: {
      repositories?: string[];
      repository_ids?: number[];
      query?: string;
      variables?: { owner?: string; repo?: string; name?: string };
    };
  };

  const requests: Outgoing[] = [];
  let resolved = false;
  const ownerFor = (installation: number) => (installation === 73 ? "sample" : "example");
  const missing = () => Response.json({ message: "Not Found" }, { status: 404 });

  const handler: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname, hostname } = new URL(request.url);
    const path = pathname.toLowerCase();
    const method = request.method;
    const authorization = request.headers.get("authorization");
    const body: Outgoing["body"] = request.body ? await request.json() : {};
    const route = /^\/repos\/([^/]+\/[^/]+)(.*)$/.exec(path);
    const variables = body.variables;
    const graphqlRepo = variables?.repo ?? variables?.name;

    const repository =
      route?.[1] ??
      (variables?.owner && graphqlRepo
        ? `${variables.owner}/${graphqlRepo}`.toLowerCase()
        : undefined);

    requests.push({ path, method, repository, authorization, body });

    if (hostname === "results.example") return new Response(fixtureLog);

    if (path === "/app/installations")
      return Response.json([7, 73].map((id) => ({ id, account: { login: ownerFor(id) } })));

    if (path === "/installation/repositories") {
      const account = authorization?.includes("installation-73") ? "sample" : "example";

      return Response.json({
        repositories: ALL_INSTALLED.flatMap((name) =>
          name.startsWith(`${account}/`) ? [inventory(name)] : [],
        ),
      });
    }

    const installation = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);

    if (installation) {
      const names =
        body.repositories?.map(
          (name) => `${ownerFor(Number(installation[1]))}/${name.toLowerCase()}`,
        ) ??
        body.repository_ids?.flatMap((id) => ALL_INSTALLED[id - 101] ?? []) ??
        [];

      return Response.json({
        token: names.length ? `repo:${names.join(",")}` : `installation-${installation[1]}`,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }

    if (path === "/graphql") {
      if (body.query?.includes("resolveReviewThread")) {
        resolved = true;

        return Response.json({ data: { resolveReviewThread: { thread: { isResolved: true } } } });
      }

      if (body.query?.includes("fullDatabaseId") && !body.query.includes("title")) {
        if (authorization !== `Bearer repo:${repository}`)
          return Response.json({ data: { repository: null } });

        return Response.json({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      id: "fixture-thread",
                      isResolved: resolved,
                      isOutdated: false,
                      comments: {
                        nodes: [
                          {
                            fullDatabaseId: String(reviewComment.id),
                            author: { login: "dolly-test", __typename: "Bot" },
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        });
      }
    }

    if (repository === undefined || route === null) return base.handler(input, init);

    if (repository === UNINSTALLED_REPO && route[2] === "")
      return Response.json({ message: "Repository metadata unavailable" }, { status: 403 });

    if (!ALL_INSTALLED.includes(repository)) return missing();

    const suffix = route[2];

    if (suffix === "/installation")
      return Response.json({ id: repository.startsWith("sample/") ? 73 : 7 });

    if (suffix === "")
      return unavailable.has(repository)
        ? Response.json({ message: "Fixture unavailable" }, { status: 503 })
        : Response.json(inventory(repository));

    if (visibility.get(repository) !== "public" && authorization !== `Bearer repo:${repository}`)
      return missing();

    const content = `Fixture file in ${repository}`;

    if (
      suffix === `/contents/${publicMissingFile}` &&
      authorization !== `Bearer repo:${repository}`
    )
      return missing();

    if (suffix === `/contents/${fixtureFile}` || suffix === `/contents/${publicMissingFile}`)
      return Response.json({
        type: "file",
        path: fixtureFile,
        sha,
        encoding: "base64",
        content: btoa(content),
        size: content.length,
      });

    if (suffix === "/contents")
      return Response.json([{ path: fixtureFile, name: fixtureFile, type: "file" }]);

    if (suffix === "/pulls/8/comments")
      return Response.json([
        {
          ...reviewComment,
          ...(repository === PUBLIC_REPO && {
            body: `![Fixture](${authorization === `Bearer repo:${repository}` ? cachedImage : freshImage})`,
          }),
          commit_id: sha,
          user: { login: "dolly-test[bot]" },
          created_at: "2026-01-01T00:00:00Z",
          html_url: `https://github.com/${repository}/pull/8#discussion_r${reviewComment.id}`,
        },
      ]);

    if (suffix === "/actions/runs") return Response.json({ total_count: 0, workflow_runs: [] });

    const job = {
      id: 123,
      run_id: 9,
      name: "fixture job",
      status: "completed",
      conclusion: "success",
      steps: [],
    };

    if (suffix === "/actions/runs/9/jobs") return Response.json({ total_count: 1, jobs: [job] });

    if (suffix === "/actions/jobs/123") return Response.json(job);

    if (suffix === "/actions/jobs/123/logs")
      return authorization === `Bearer repo:${repository}` ||
        (repository === PUBLIC_REPO && authorization === "Bearer installation-7")
        ? new Response(null, {
            status: 302,
            headers: { Location: "https://results.example/fixture-log" },
          })
        : missing();

    if (suffix === "/actions/jobs/992" || suffix === "/check-runs/992") return missing();

    if (suffix.endsWith("/check-runs")) return Response.json({ total_count: 0, check_runs: [] });

    if (suffix.endsWith("/status")) return Response.json({ state: "success", statuses: [] });

    if (suffix === "/pulls/8") {
      const head = repository === REPOSITORY ? currentHead : sha;

      const response = await base.handler(
        `https://api.github.com/repos/${REPOSITORY}${suffix}`,
        init,
      );

      const pull = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(
        await response.json(),
      );

      return Response.json({
        ...pull,
        head: { sha: head, ref: "feature", repo: { full_name: repository } },
      });
    }

    if (
      repository !== REPOSITORY &&
      (suffix === "/pulls/8/reviews" || suffix === "/issues/8/comments")
    )
      return Response.json([]);

    return base.handler(input, init);
  };

  let currentHead = sha;

  return {
    handler,
    requests,
    visibility,
    unavailable,
    inventory,
    reviews: base.reviews,
    head: (value: string) => {
      currentHead = value;
    },
    otherCredentials: (outgoing: readonly Outgoing[], reviewed: string) =>
      outgoing.filter(({ path, authorization, body }) => {
        if (
          authorization?.startsWith("Bearer repo:") &&
          authorization !== `Bearer repo:${reviewed}`
        )
          return true;

        const grant = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path);

        if (grant === null) return false;

        return (
          (body.repositories ?? []).some(
            (name) => `${ownerFor(Number(grant[1]))}/${name.toLowerCase()}` !== reviewed,
          ) || (body.repository_ids ?? []).some((id) => ALL_INSTALLED[id - 101] !== reviewed)
        );
      }),
  };
}

type ScopeGitHub = ReturnType<typeof scopeGitHub>;

type ScopeCall = { name: string; args: ToolArguments };

const gitHubCall = (action: string, repository?: string, extra: ToolArguments = {}): ScopeCall => ({
  name: "github",
  args: {
    operation: repository === undefined ? { action, ...extra } : { action, ...extra, repository },
  },
});

const fileCall = (repository: string) =>
  gitHubCall("read_file", repository, { path: fixtureFile, ref: "main" });

const pullCall = (action: string, repository = REPOSITORY, extra: ToolArguments = {}) =>
  gitHubCall(action, repository, { number: 8, ...extra });

const workspaceCall = (action: string, repository?: string): ScopeCall => ({
  name: "workspace",
  args: repository === undefined ? { action } : { action, repository },
});

function mockFixtureCheckout() {
  return vi
    .spyOn(Sandbox.prototype, "prepareSettled")
    .mockImplementation(async ({ repository, ref, branch }) => ({
      prepared: {
        repository,
        ref,
        branch,
        setup: { state: "ready", updatedAt: 0 },
        restored: undefined,
      },
    }));
}

const fixturePapercut = "Fixture setup did not create a local directory";
const done = "Fixture calls finished";

function scopeScript(
  fixture: ScopeGitHub,
  calls: readonly (ScopeCall | { next: (init?: RequestInit) => ScopeCall })[],
  observe?: (request: string) => void,
) {
  const requestWindows: ScopeGitHub["requests"][] = [];
  let at = 0;
  let start = 0;

  mockFetch(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    if (url.hostname !== "api.openai.com") return fixture.handler(input, init);

    if (observe) observe(await new Request(input, init).text());

    if (at > 0 && at <= calls.length) requestWindows.push(fixture.requests.slice(start));

    start = fixture.requests.length;
    const step = calls[at++];

    if (step === undefined) return answer(done);

    const { name, args } = "next" in step ? step.next(init) : step;

    return toolCall(name, args, `fixture_${at}`);
  });

  return requestWindows;
}

async function setupScope(fixture: ScopeGitHub, hosted: boolean) {
  await owner().setSessionObjects(false, undefined, hosted ? { github: true } : {});
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      "github:accounts": APPROVED_ACCOUNTS,
      "github:webhook": {
        ...profile,
        installations: ALL_INSTALLED.map((repository) => ({ repository, id: 7 })),
      },
      "github:connected": {
        app: { id: 42, slug: "dolly-test", pem, owner: { login: "example" } },
        repositories: ALL_INSTALLED,
      },
      "github:repositories": ALL_INSTALLED.map((fullName) => ({
        fullName,
        defaultBranch: "main",
        private: fixture.visibility.get(fullName) !== "public",
        description: null,
      })),
    }),
  );

  mockFetch(fixture.handler);

  const automation = await automationApi("", "POST", {
    name: "Review pull requests",
    prompt: REVIEW_INSTRUCTIONS,
    event: "pull_request",
  });

  expect(automation.status, await automation.text()).toBe(201);
}

async function deliverScopeReview(repository = REPOSITORY, head = sha) {
  const delivery: GitHubDelivery = {
    kind: "review",
    installationId: 7,
    repository,
    number: 8,
    sha: head,
    sender: "trusted",
  };

  expect(
    (
      await hook(
        {
          ...pullPayload,
          action: head === sha ? "opened" : "synchronize",
          repository: { full_name: repository },
          pull_request: {
            ...pullPayload.pull_request,
            head: { sha: head, repo: { full_name: repository } },
          },
        },
        "pull_request",
      )
    ).status,
  ).toBe(202);

  return selfOf(delivery);
}

async function scopeResults(self: { id: string; hosted: boolean }, count: number) {
  await expect
    .poll(async () => (await toolResults(self.id, self.hosted)).length, { timeout: 25_000 })
    .toBe(count);
  await expect
    .poll(async () => (await hostingId(self.id, self.hosted).transcript(self.id))?.includes(done), {
      timeout: 25_000,
    })
    .toBe(true);

  return toolResults(self.id, self.hosted);
}

function reply(result: ToolFacts | undefined) {
  if (result === undefined) throw new Error("Expected a tool result");

  return JSON.parse(result.text);
}

function refused(result: ToolFacts | undefined) {
  if (result === undefined) throw new Error("Expected a tool result");

  if (result.isError) return result.text;

  const value = reply(result);

  expect.soft(value).toMatchObject({ ok: false, message: expect.any(String) });

  return String(value.message ?? "");
}

function verifyNoOtherContent(
  window: ScopeGitHub["requests"],
  fixture: ScopeGitHub,
  repository: string,
) {
  expect.soft(fixture.otherCredentials(window, REPOSITORY)).toEqual([]);
  expect
    .soft(
      window.filter(
        ({ path, repository: target }) =>
          (target === repository &&
            path !== `/repos/${repository}` &&
            path !== `/repos/${repository}/installation`) ||
          path === "/graphql" ||
          path === "/fixture-log",
      ),
    )
    .toEqual([]);
}

async function inReviewWorkspace<T>(
  self: { id: string; hosted: boolean },
  use: (harness: Harness, id: ConversationId) => Promise<T>,
) {
  return runInDurableObject(hostingId(self.id, self.hosted), async (agent) => {
    const harness = agent["harness"];

    const thread = await threadOf({
      kind: "review",
      installationId: 7,
      repository: REPOSITORY,
      number: 8,
      sender: "trusted",
      sha,
    });

    const id = self.hosted ? agent["adopted"]?.conversation : thread?.id;

    if (id === undefined) throw new Error("The review has no conversation");

    return use(harness, id);
  });
}

const neverPublic = [
  PRIVATE_REPO,
  INTERNAL_REPO,
  UNSPECIFIED_REPO,
  UNAVAILABLE_REPO,
  MISSING_REPO,
  UNINSTALLED_REPO,
];

const restrictedReadCalls = [
  ...neverPublic.map(fileCall),
  fileCall(PRIVATE_REPO.toUpperCase()),
  gitHubCall("list_files", PRIVATE_REPO, { ref: "main" }),
  ...[
    "read_pull_request",
    "list_pull_request_files",
    "list_pull_request_comments",
    "list_pull_request_images",
    "read_pull_request_checks",
  ].map((action) => pullCall(action, PRIVATE_REPO)),
  gitHubCall("list_workflow_runs", PRIVATE_REPO),
  gitHubCall("list_workflow_jobs", PRIVATE_REPO, { run_id: 9 }),
  gitHubCall("read_job_log", PRIVATE_REPO, { job_id: 123 }),
  gitHubCall("read_job_log", PRIVATE_REPO, { job_id: 992 }),
];

for (const hosted of [false, true]) {
  const label = hosted ? "session object" : "owner object";

  it(`limits automatic review reads to the reviewed and public repositories [${label}]`, async () => {
    const fixture = scopeGitHub();

    await setupScope(fixture, hosted);

    const windows = scopeScript(fixture, restrictedReadCalls);
    const self = await deliverScopeReview();

    expect(self.hosted).toBe(hosted);

    const results = await scopeResults(self, restrictedReadCalls.length);
    const messages = results.map(refused);

    expect.soft(windows).toHaveLength(restrictedReadCalls.length);

    restrictedReadCalls.forEach(({ args }, index) => {
      const raw: unknown = args.operation;
      const operation = Schema.decodeUnknownSync(Schema.Struct({ repository: Schema.String }))(raw);
      const window = windows[index];

      if (window === undefined) throw new Error("Expected a request window");

      verifyNoOtherContent(window, fixture, operation.repository.toLowerCase());
    });

    const refusalMessage = (name: string, index: number) =>
      messages[index]?.replaceAll(name, "<repository>");

    for (const name of [MISSING_REPO, UNINSTALLED_REPO])
      expect
        .soft(refusalMessage(name, neverPublic.indexOf(name)))
        .toBe(refusalMessage(PRIVATE_REPO, 0));
  }, 60_000);

  it(`keeps the reviewed pull request's reads and review available [${label}]`, async () => {
    const fixture = scopeGitHub();

    await setupScope(fixture, hosted);

    const post = (body: string) =>
      pullCall("create_review", REPOSITORY, {
        body,
        event: "COMMENT",
        comments: [],
        commit_id: sha,
      });

    const calls = [
      fileCall(REPOSITORY.toUpperCase()),
      fileCall(PUBLIC_REPO.toUpperCase()),
      pullCall("read_pull_request"),
      pullCall("list_pull_request_files"),
      pullCall("list_pull_request_comments"),
      pullCall("list_pull_request_images"),
      pullCall("read_pull_request_checks"),
      gitHubCall("list_workflow_runs", REPOSITORY),
      gitHubCall("list_workflow_jobs", REPOSITORY, { run_id: 9 }),
      gitHubCall("read_job_log", REPOSITORY, { job_id: 123 }),
      pullCall("resolve_review_thread", REPOSITORY, { comment_id: reviewComment.id }),
      post(`Compare ${PRIVATE_REPO}.`),
      pullCall("reply_to_review_comment", REPOSITORY, {
        comment_id: reviewComment.id,
        body: "Fixture reply",
      }),
      post("Fixture review body"),
      post("A second fixture review"),
    ];

    const windows = scopeScript(fixture, calls);
    const self = await deliverScopeReview();
    const results = await scopeResults(self, calls.length);
    const returned = results.map(reply);

    for (const index of [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 13])
      expect
        .soft(returned[index], calls[index]?.name + " " + JSON.stringify(calls[index]?.args))
        .toMatchObject({ ok: true });

    expect.soft(results[1]?.text).toContain(`Fixture file in ${PUBLIC_REPO}`);
    expect.soft(results[2]?.text).toContain("Adds the feature flag");
    expect.soft(results[3]?.text).toContain("src/flag.ts");
    expect.soft(returned[4]).toMatchObject({
      result: {
        data: { items: [expect.objectContaining({ id: reviewComment.id, resolved: false })] },
      },
    });
    expect.soft(results[9]?.text).toContain(fixtureLog);
    expect
      .soft(returned[10])
      .toMatchObject({ result: { data: { resolved: true, already_resolved: false } } });
    expect
      .soft(windows[10]?.some(({ body }) => body.query?.includes("resolveReviewThread")))
      .toBe(true);
    expect.soft(fixture.otherCredentials(windows[1] ?? [], REPOSITORY)).toEqual([]);
    expect
      .soft(
        windows[4]?.some(
          ({ path, authorization }) =>
            path === "/graphql" && authorization === `Bearer repo:${REPOSITORY}`,
        ),
      )
      .toBe(true);
    expect.soft(results[11]?.text.toLowerCase()).not.toContain(PRIVATE_REPO.split("/")[1]);
    expect.soft(returned[11]).toMatchObject({ ok: false, code: "names_private_repository" });
    expect.soft(results[11]?.text.toLowerCase()).not.toContain(PRIVATE_REPO);
    expect.soft(returned[12]).toMatchObject({ ok: false, code: "read_only" });
    expect.soft(returned[14]).toMatchObject({ ok: false, code: "already_published" });
    expect
      .soft(fixture.reviews)
      .toEqual([{ body: expect.stringContaining("Fixture review body"), event: "COMMENT" }]);
  }, 60_000);

  it(`keeps workspace and papercuts scoped after a review session resumes [${label}]`, async () => {
    const fixture = scopeGitHub();

    mockFixtureCheckout();
    await setupScope(fixture, hosted);
    scopeScript(fixture, []);

    const self = await deliverScopeReview();

    await scopeResults(self, 0);

    const before = await inReviewWorkspace(self, async (harness, id) => {
      await harness.commit(async (tx) => {
        const workspace = await tx.doc(ConversationWorkspace, id);

        selectRepository(
          workspace,
          { action: "attach", repository: PRIVATE_REPO, ref: "main" },
          String(id),
        );
      }, BACKGROUND_CONTEXT);

      return harness.snapshot(ConversationWorkspace, id, BACKGROUND_CONTEXT);
    });

    expect(before).toMatchObject({
      activeRepository: PRIVATE_REPO,
      attached: [{ repository: PRIVATE_REPO }],
    });

    const existing = await runInDurableObject(owner(), (_, state) =>
      new Papercuts(state.storage.sql).log({
        source: "agent",
        kind: "improvement",
        repository: PRIVATE_REPO,
        message: "Fixture papercut for another repository",
      }),
    );

    await abortAllDurableObjects();

    const calls = [
      { name: "papercuts", args: { action: "log", message: fixturePapercut } },
      workspaceCall("checkout", PRIVATE_REPO.toUpperCase()),
      workspaceCall("attach", PRIVATE_REPO),
      workspaceCall("checkout", PUBLIC_REPO),
      workspaceCall("attach", PUBLIC_REPO),
      workspaceCall("attach", "catalog"),
      workspaceCall("repositories"),
      gitHubCall("repositories"),
      fileCall(PRIVATE_REPO),
      { name: "papercuts", args: { action: "list", group: true } },
      { name: "papercuts", args: { action: "read", id: existing.id } },
      { name: "papercuts", args: { action: "tool_failures" } },
    ];

    const windows = scopeScript(fixture, calls);
    const stub = hostingId(self.id, self.hosted);

    expect(
      await stub.prompt(self.id, "Continue the fixture review", crypto.randomUUID()),
    ).toBeDefined();

    const results = await scopeResults(self, calls.length);

    expect.soft(windows).toHaveLength(calls.length);

    for (const index of [1, 2, 3, 4, 5, 8, 9, 10, 11]) {
      const result = results[index];

      refused(result);
      expect.soft(result?.text).not.toContain("Fixture papercut for another repository");
      expect.soft(result?.text).not.toMatch(/"(?:entries|total|repositories|counts|groups)"\s*:/);
    }

    expect.soft(results[5]?.text.toLowerCase()).not.toContain(PUBLIC_REPO);
    expect.soft(results[5]?.text.toLowerCase()).not.toContain(OTHER_DUPLICATE_SHORT_NAME);

    for (const index of [6, 7]) {
      const result = results[index];

      expect.soft(result?.text).toContain(REPOSITORY);

      for (const repository of ALL_INSTALLED.filter((name) => name !== REPOSITORY))
        expect.soft(result?.text.toLowerCase()).not.toContain(repository);
    }

    for (const [index, repo] of [
      PRIVATE_REPO,
      PRIVATE_REPO,
      PUBLIC_REPO,
      PUBLIC_REPO,
      "catalog",
    ].entries())
      verifyNoOtherContent(windows[index + 1] ?? [], fixture, repo);

    expect
      .soft(
        await inReviewWorkspace(self, (harness, id) =>
          harness.snapshot(ConversationWorkspace, id, BACKGROUND_CONTEXT),
        ),
      )
      .toEqual(before);
    expect
      .soft(
        await runInDurableObject(owner(), (_, state) =>
          new Papercuts(state.storage.sql)
            .list()
            .entries.find((row) => row.message === fixturePapercut),
        ),
      )
      .toMatchObject({ repository: REPOSITORY });

    vi.spyOn(Sandbox.prototype, "run").mockResolvedValue({
      stdout: "## fixture status",
      stderr: "",
      exitCode: 0,
    });

    const allowed = [
      workspaceCall("checkout", "PrOjEcT"),
      workspaceCall("attach", REPOSITORY.toUpperCase()),
      workspaceCall("status"),
    ];

    scopeScript(fixture, allowed);
    expect(
      await stub.prompt(self.id, "Select the fixture review checkout", crypto.randomUUID()),
    ).toBeDefined();

    const selected = await scopeResults(self, calls.length + allowed.length);

    for (const result of selected.slice(-allowed.length, -1)) {
      expect.soft(result.isError, result.text).toBe(false);

      if (!result.isError) expect.soft(reply(result)).toMatchObject({ repository: REPOSITORY });
    }

    expect.soft(reply(selected.at(-1))).toMatchObject({ exitCode: 0, stdout: "## fixture status" });
  }, 60_000);
}

const ToolOutput = Schema.Struct({
  type: Schema.Literal("function_call_output"),
  output: Schema.String,
});

const CommentCursorReply = Schema.fromJsonString(
  Schema.Struct({ result: Schema.Struct({ data: Schema.Struct({ cursor: Schema.String }) }) }),
);

function commentCursor(init?: RequestInit) {
  const input = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ input: Schema.Array(Schema.Unknown) })),
  )(init?.body).input;

  const outputs = input.filter(Schema.is(ToolOutput));

  const cursor = outputs
    .flatMap(({ output }) => Option.toArray(Schema.decodeUnknownOption(CommentCursorReply)(output)))
    .at(-1);

  if (cursor === undefined)
    throw new Error("Expected the previous comments call to return a cursor");

  return cursor.result.data.cursor;
}

it("rechecks public visibility during a review and on a later review round", async () => {
  const fixture = scopeGitHub();

  await setupScope(fixture, true);

  const calls = [
    fileCall(PUBLIC_REPO),
    pullCall("list_pull_request_comments", PUBLIC_REPO),
    {
      next: (init?: RequestInit) => {
        const cursor = commentCursor(init);

        fixture.visibility.set(PUBLIC_REPO, "private");

        return pullCall("list_pull_request_comments", PUBLIC_REPO, { cursor, next_page: cursor });
      },
    },
    fileCall(PUBLIC_REPO),
    pullCall("list_pull_request_images", PUBLIC_REPO),
  ];

  const windows = scopeScript(fixture, calls);
  const first = await deliverScopeReview();
  const results = await scopeResults(first, calls.length);

  expect.soft(reply(results[0])).toMatchObject({ ok: true });
  expect.soft(reply(results[1])).toMatchObject({ ok: true });
  expect.soft(windows).toHaveLength(calls.length);
  expect.soft(fixture.otherCredentials(windows[1] ?? [], REPOSITORY)).toEqual([]);

  for (const index of [2, 3, 4]) {
    refused(results[index]);
    verifyNoOtherContent(windows[index] ?? [], fixture, PUBLIC_REPO);
  }

  fixture.head(fixtureSha);

  const laterWindows = scopeScript(fixture, [pullCall("list_pull_request_comments", PUBLIC_REPO)]);
  const later = await deliverScopeReview(REPOSITORY, fixtureSha);

  expect(later.id).not.toBe(first.id);
  refused((await scopeResults(later, 1))[0]);
  verifyNoOtherContent(laterWindows[0] ?? [], fixture, PUBLIC_REPO);
}, 60_000);

for (const visibility of ["private", "internal", "unspecified", "unavailable"])
  it(`uses the reviewed repository's ${visibility} visibility for automatic reviews`, async () => {
    const fixture = scopeGitHub();

    if (visibility === "unspecified") fixture.visibility.delete(REPOSITORY);
    else if (visibility === "unavailable") fixture.unavailable.add(REPOSITORY);
    else fixture.visibility.set(REPOSITORY, visibility);

    await setupScope(fixture, true);

    const calls = [fileCall(PRIVATE_REPO)];
    const windows = scopeScript(fixture, calls);
    const self = await deliverScopeReview();
    const [result] = await scopeResults(self, 1);

    if (visibility === "private" || visibility === "internal") {
      expect(reply(result)).toMatchObject({ ok: true });
      expect(result?.text).toContain(`Fixture file in ${PRIVATE_REPO}`);
    } else {
      refused(result);
      verifyNoOtherContent(windows[0] ?? [], fixture, PRIVATE_REPO);
    }
  }, 60_000);

for (const kind of ["web", "automation", "read-only automation", "ask worker"])
  it(`keeps approved repositories available to ordinary ${kind} sessions`, async () => {
    const fixture = scopeGitHub();

    await setupScope(fixture, false);

    const calls = [
      fileCall(PRIVATE_REPO),
      fileCall(INTERNAL_REPO),
      gitHubCall("repositories"),
      workspaceCall("repositories"),
      { name: "papercuts", args: { action: "list" } },
    ];

    scopeScript(fixture, calls);

    const start = async () => {
      if (kind === "web") {
        const home = new Home("owner");

        await home.startWeb("Run the fixture checks", { answer: done });

        return { id: home.publicId, hosted: false };
      }

      if (kind === "ask worker") {
        const parent = await owner().createSession({
          workspace: { repository: REPOSITORY, ref: "main" },
        });

        if (!("id" in parent)) throw new Error("Expected an owner session");

        const worker = await owner().spawnChild(parent.id, {
          content: "Run the fixture checks",
          mode: "ask",
          requestId: crypto.randomUUID(),
        });

        if (worker === undefined || !("id" in worker)) throw new Error("Expected an ask worker");

        return { id: worker.id, hosted: false };
      }

      const created = await automationApi("", "POST", {
        name: "Ordinary fixture",
        prompt: "Run the fixture checks",
        ...(kind === "read-only automation" && {
          readOnly: true,
          workspace: { repository: REPOSITORY },
        }),
      });

      expect(created.status).toBe(201);

      const { id } = await created.json<{ id: string }>();
      const started = await automationApi(`/${id}/run`, "POST", { requestId: crypto.randomUUID() });

      expect(started.status).toBe(202);

      const { sessionId } = await started.json<{ sessionId: string }>();

      return { id: sessionId, hosted: false };
    };

    const self = await start();
    const results = await scopeResults(self, calls.length);

    const workspace = await runInDurableObject(owner(), async (agent) => {
      const conversation = await Effect.runPromise(agent["conversation"](self.id));

      if (Option.isNone(conversation)) throw new Error("Expected a fixture conversation");

      return agent["harness"].snapshot(
        ConversationWorkspace,
        conversation.value.id,
        BACKGROUND_CONTEXT,
      );
    });

    expect(workspace?.reviewTarget).toBeUndefined();

    if (kind === "read-only automation" || kind === "ask worker")
      expect(workspace?.config?.readOnly).toBe(true);

    expect(reply(results[0])).toMatchObject({ ok: true });
    expect(results[0]?.text).toContain(`Fixture file in ${PRIVATE_REPO}`);
    expect(reply(results[1])).toMatchObject({ ok: true });
    expect(results[1]?.text).toContain(`Fixture file in ${INTERNAL_REPO}`);
    expect(results[2]?.text).toContain(PRIVATE_REPO);
    expect(results[3]?.text).toContain(INTERNAL_REPO);
    expect(reply(results[4])).toMatchObject({
      entries: expect.any(Array),
      total: expect.any(Number),
    });
  }, 60_000);

for (const hosted of [false, true]) {
  const label = hosted ? "session object" : "owner object";

  it(`scopes an automatic review by its saved review target [${label}]`, async () => {
    const fixture = scopeGitHub();

    mockFixtureCheckout();
    await setupScope(fixture, hosted);
    scopeScript(fixture, []);

    const self = await deliverScopeReview();

    expect(self.hosted).toBe(hosted);
    await scopeResults(self, 0);

    const saved = await inReviewWorkspace(self, async (harness, id) => {
      if (hosted)
        await harness.commit(async (tx) => {
          const doc = await tx.doc(ConversationWorkspace, id);

          if (doc.config === null) throw new Error("Expected a saved workspace");

          delete doc.config.readOnly;
          delete doc.readOnly;
        }, BACKGROUND_CONTEXT);

      return {
        id,
        workspace: await harness.snapshot(ConversationWorkspace, id, BACKGROUND_CONTEXT),
      };
    });

    expect(saved.workspace?.reviewTarget).toEqual({ repository: REPOSITORY, number: 8, sha });

    const key = githubThreadKey({
      kind: "review",
      installationId: 7,
      repository: REPOSITORY,
      number: 8,
      sender: "trusted",
      sha,
    });

    if (hosted) {
      expect(saved.workspace?.readOnly).toBeUndefined();
      expect(saved.workspace?.config?.readOnly).toBeUndefined();

      const publicId = parsePublicId(self.id);

      if (publicId === undefined) throw new Error("Expected a public session ID");

      await runInDurableObject(hostingId(self.id, true), async (agent, state) => {
        const adopted = agent["adopted"];

        if (adopted?.thread === undefined) throw new Error("Expected a recorded review thread");

        const { thread, ...record } = adopted;

        expect(thread).toBe(key);
        await state.storage.put("session-home:adopted", record);
      });
      await runInDurableObject(owner(), (_, state) =>
        state.storage.delete(sessionOriginKey(publicId)),
      );
    }

    await runInDurableObject(owner(), (agent) =>
      agent["harness"].commit(async (tx) => {
        const state = await tx.doc(GitHubThreads);

        expect(state.threads[key]).toBeDefined();
        delete state.threads[key];
      }, BACKGROUND_CONTEXT),
    );
    await abortAllDurableObjects();

    const calls = [
      fileCall(PRIVATE_REPO),
      workspaceCall("checkout", PUBLIC_REPO),
      gitHubCall("repositories"),
      workspaceCall("repositories"),
      { name: "papercuts", args: { action: "list" } },
      pullCall("read_pull_request"),
    ];

    const windows = scopeScript(fixture, calls);
    const stub = hostingId(self.id, hosted);

    expect(
      await stub.prompt(self.id, "Continue from the saved review target", crypto.randomUUID()),
    ).toBeDefined();

    const results = await scopeResults(self, calls.length);

    expect.soft(windows).toHaveLength(calls.length);
    refused(results[0]);
    refused(results[1]);
    refused(results[4]);
    verifyNoOtherContent(windows[0] ?? [], fixture, PRIVATE_REPO);
    verifyNoOtherContent(windows[1] ?? [], fixture, PUBLIC_REPO);

    for (const index of [2, 3]) {
      expect.soft(results[index]?.isError).toBe(false);
      expect.soft(results[index]?.text).toContain(REPOSITORY);

      for (const other of ALL_INSTALLED.filter((name) => name !== REPOSITORY))
        expect.soft(results[index]?.text.toLowerCase()).not.toContain(other);
    }

    expect.soft(reply(results[5])).toMatchObject({ ok: true });
    expect.soft(results[5]?.text).toContain("Adds the feature flag");
    expect
      .soft(
        await runInDurableObject(stub, (agent) =>
          agent["harness"].snapshot(ConversationWorkspace, saved.id, BACKGROUND_CONTEXT),
        ),
      )
      .toEqual(saved.workspace);
  }, 60_000);
}

it("keeps a missing public file and its diagnosis on the public read route", async () => {
  const fixture = scopeGitHub();

  await setupScope(fixture, true);

  const calls = [gitHubCall("read_file", PUBLIC_REPO, { path: publicMissingFile, ref: "main" })];
  const windows = scopeScript(fixture, calls);
  const self = await deliverScopeReview();
  const [result] = await scopeResults(self, calls.length);
  const requests = windows[0] ?? [];
  const metadata = `/repos/${PUBLIC_REPO}`;

  expect.soft(reply(result)).toMatchObject({ ok: false, code: "not_found" });
  expect.soft(fixture.otherCredentials(requests, REPOSITORY)).toEqual([]);
  expect
    .soft(
      requests
        .filter((item) => item.repository === PUBLIC_REPO)
        .map(({ path, authorization }) => [path, authorization]),
    )
    .toEqual([
      [metadata, "Bearer installation-7"],
      [`${metadata}/contents/${publicMissingFile}`, "Bearer installation-7"],
      [metadata, "Bearer installation-7"],
    ]);
}, 60_000);

it("reads a public job and downloads its log without a repository grant", async () => {
  const fixture = scopeGitHub();

  await setupScope(fixture, true);

  const calls = [gitHubCall("read_job_log", PUBLIC_REPO, { job_id: 123 })];
  const windows = scopeScript(fixture, calls);
  const self = await deliverScopeReview();
  const [result] = await scopeResults(self, calls.length);
  const requests = windows[0] ?? [];
  const root = `/repos/${PUBLIC_REPO}`;

  expect.soft(reply(result)).toMatchObject({ ok: true, result: { kind: "job_log" } });
  expect.soft(result?.text).toContain(fixtureLog);
  expect.soft(fixture.otherCredentials(requests, REPOSITORY)).toEqual([]);
  expect
    .soft(
      requests
        .filter((item) => item.repository === PUBLIC_REPO || item.path === "/fixture-log")
        .map(({ path, authorization }) => [path, authorization]),
    )
    .toEqual([
      [root, "Bearer installation-7"],
      [`${root}/actions/jobs/123`, "Bearer installation-7"],
      [`${root}/actions/jobs/123/logs`, "Bearer installation-7"],
      ["/fixture-log", null],
    ]);
}, 60_000);

it("reads public comments and images without reusing a scoped conversation", async () => {
  const fixture = scopeGitHub();

  fixture.visibility.set(PUBLIC_REPO, "private");
  await setupScope(fixture, false);

  const home = new Home("owner");
  const seed = scopeScript(fixture, [pullCall("list_pull_request_comments", PUBLIC_REPO)]);

  await home.startWeb("Read the fixture comments", { answer: done });

  const [original] = await home.toolResults();
  const snapshot = Schema.decodeUnknownSync(CommentCursorReply)(original?.text);
  const cursor = snapshot.result.data.cursor;
  const commentsPath = `/repos/${PUBLIC_REPO}/pulls/8/comments`;

  expect(original?.text).toContain(cachedImage);
  expect(seed[0]).toContainEqual(
    expect.objectContaining({ path: commentsPath, authorization: `Bearer repo:${PUBLIC_REPO}` }),
  );
  fixture.visibility.set(PUBLIC_REPO, "public");

  const calls = [
    pullCall("list_pull_request_comments", PUBLIC_REPO, { cursor, next_page: cursor }),
    pullCall("list_pull_request_images", PUBLIC_REPO),
    pullCall("list_pull_request_comments", PUBLIC_REPO),
  ];

  const windows = scopeScript(fixture, calls);
  const review = await deliverScopeReview();
  const results = await scopeResults(review, calls.length);

  refused(results[0]);
  expect.soft(reply(results[1])).toMatchObject({ ok: true });
  expect.soft(reply(results[2])).toMatchObject({ ok: true });

  for (const [index, result] of results.entries()) {
    expect.soft(result.text).not.toContain(cachedImage);
    expect.soft(fixture.otherCredentials(windows[index] ?? [], REPOSITORY)).toEqual([]);
  }

  expect.soft(results[1]?.text).toContain(freshImage);
  expect.soft(results[2]?.text).toContain(freshImage);
  expect
    .soft(windows[1])
    .toContainEqual(
      expect.objectContaining({ path: commentsPath, authorization: "Bearer installation-7" }),
    );
}, 60_000);

it("runs the first sandbox action in the reviewed checkout despite an active attachment", async () => {
  const fixture = scopeGitHub();
  const prepare = mockFixtureCheckout();

  const run = vi
    .spyOn(Sandbox.prototype, "run")
    .mockResolvedValue({ stdout: "## fixture status", stderr: "", exitCode: 0 });

  await setupScope(fixture, true);
  scopeScript(fixture, []);

  const review = await deliverScopeReview();

  await scopeResults(review, 0);
  await inReviewWorkspace(review, (harness, id) =>
    harness.commit(async (tx) => {
      const workspace = await tx.doc(ConversationWorkspace, id);

      selectRepository(
        workspace,
        { action: "attach", repository: PRIVATE_REPO, ref: "main" },
        String(id),
      );
    }, BACKGROUND_CONTEXT),
  );
  prepare.mockClear();
  run.mockClear();
  scopeScript(fixture, [workspaceCall("status")]);

  const stub = hostingId(review.id, review.hosted);

  expect(
    await stub.prompt(review.id, "Show the fixture checkout status", crypto.randomUUID()),
  ).toBeDefined();

  const [result] = await scopeResults(review, 1);

  expect.soft(reply(result)).toMatchObject({ exitCode: 0, stdout: "## fixture status" });
  expect.soft(prepare.mock.calls.map(([config]) => config.repository)).toEqual([REPOSITORY]);
  expect.soft(run.mock.calls).toEqual([["git status --short --branch"]]);
}, 60_000);

for (const kind of ["owner review", "session-object review", "owner web"] as const) {
  it(`keeps repository context appropriate for a resumed ${kind} prompt`, async () => {
    const fixture = scopeGitHub();
    const hosted = kind === "session-object review";
    const inventory = "Fixture inventory from the active checkout";

    vi.spyOn(Sandbox.prototype, "skills").mockResolvedValue({ status: "ready", inventory });
    await setupScope(fixture, hosted);
    scopeScript(fixture, []);

    const start = async () => {
      if (kind !== "owner web") return deliverScopeReview();

      const home = new Home("owner");

      await home.startWeb("Start the fixture session", {
        body: { workspace: { repository: REPOSITORY, ref: "main" } },
        answer: done,
      });

      return { id: home.publicId, hosted: false };
    };

    const self = await start();

    expect(self.hosted).toBe(hosted);
    await scopeResults(self, 0);

    const stub = hostingId(self.id, self.hosted);

    await runInDurableObject(stub, async (agent) => {
      const conversation = await Effect.runPromise(agent["conversation"](self.id));

      if (Option.isNone(conversation)) throw new Error("Expected a saved conversation");

      const id = conversation.value.id;
      const harness = agent["harness"];

      await harness.commit(async (tx) => {
        const workspace = await tx.doc(ConversationWorkspace, id);

        if (workspace.config === null) throw new Error("Expected a saved checkout");

        if (kind !== "owner web") expect(workspace.reviewTarget?.repository).toBe(REPOSITORY);

        delete workspace.reviewTarget;
        delete workspace.config.readOnly;
        delete workspace.readOnly;
        selectRepository(
          workspace,
          { action: "attach", repository: PRIVATE_REPO, ref: "main" },
          String(id),
        );
      }, BACKGROUND_CONTEXT);

      const workspace = await harness.snapshot(ConversationWorkspace, id, BACKGROUND_CONTEXT);

      expect(workspace?.reviewTarget).toBeUndefined();
      expect(workspace?.readOnly).toBeUndefined();
      expect(workspace?.config?.readOnly).toBeUndefined();
      expect(workspace).toMatchObject({
        activeRepository: PRIVATE_REPO,
        attached: [{ repository: PRIVATE_REPO }],
      });
    });
    await abortAllDurableObjects();

    const requests: string[] = [];

    mockFetch(async (input, init) => {
      const request = new Request(input, init);

      if (new URL(request.url).hostname !== "api.openai.com") return fixture.handler(input, init);

      requests.push(await request.text());

      return answer("Fixture resumed");
    });

    expect(
      await hostingId(self.id, self.hosted).prompt(
        self.id,
        "Resume the fixture session",
        crypto.randomUUID(),
      ),
    ).toBeDefined();
    await expect
      .poll(
        async () =>
          (await hostingId(self.id, self.hosted).transcript(self.id))?.includes("Fixture resumed"),
        { timeout: 20_000 },
      )
      .toBe(true);
    expect(requests).toHaveLength(1);

    const request = requests[0] ?? "";

    const workspaceSections = Array.from(
      request.matchAll(/<workspace-context>([\s\S]*?)<\/workspace-context>/g),
      ([, value]) => value,
    );

    const skillsSections = Array.from(
      request.matchAll(/<repository-skills>([\s\S]*?)<\/repository-skills>/g),
      ([, value]) => value,
    );

    const workspaceContext = workspaceSections.join("\n");
    const repositorySkills = skillsSections.join("\n");

    expect(workspaceSections.length).toBeGreaterThan(0);
    expect(skillsSections.length).toBeGreaterThan(0);

    if (kind === "owner web") {
      expect(workspaceContext).toContain(PRIVATE_REPO);
      expect(repositorySkills).toContain(PRIVATE_REPO);
      expect(repositorySkills).toContain(inventory);
    } else {
      const otherRepositories = ALL_INSTALLED.filter((repository) => repository !== REPOSITORY);

      for (const repository of otherRepositories) {
        expect.soft(request.toLowerCase()).not.toContain(repository);
        expect.soft(workspaceContext.toLowerCase()).not.toContain(repository);
        expect.soft(repositorySkills.toLowerCase()).not.toContain(repository);
      }
    }
  }, 60_000);
}

for (const hosted of [false, true]) {
  const label = hosted ? "session object" : "owner object";

  it(`keeps an ask task's repository access separate from its parent review [${label}]`, async () => {
    const fixture = scopeGitHub();

    mockFixtureCheckout();
    vi.spyOn(Sandbox.prototype, "skills").mockResolvedValue({
      status: "ready",
      inventory: "Fixture ask inventory",
    });
    await setupScope(fixture, hosted);
    await owner().setSessionObjects(hosted, undefined, { github: hosted });

    const parentCalls = [gitHubCall("repositories"), fileCall(PRIVATE_REPO)];

    const verifyParent = (results: readonly ToolFacts[], windows: ScopeGitHub["requests"][]) => {
      expect
        .soft(reply(results[0]))
        .toMatchObject({ ok: true, result: { repositories: [REPOSITORY] } });
      refused(results[1]);
      verifyNoOtherContent(windows[1] ?? [], fixture, PRIVATE_REPO);
    };

    const parentWindows = scopeScript(fixture, parentCalls);
    const parent = await deliverScopeReview();

    expect(parent.hosted).toBe(hosted);
    verifyParent(await scopeResults(parent, parentCalls.length), parentWindows);

    const workerCalls = [
      gitHubCall("repositories"),
      fileCall(PRIVATE_REPO),
      workspaceCall("attach", INTERNAL_REPO),
      fileCall(INTERNAL_REPO),
    ];

    const prompts: string[] = [];

    scopeScript(fixture, workerCalls, (prompt) => prompts.push(prompt));

    const started = await SELF.fetch(`https://worker/api/sessions/${parent.id}/children`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        requestId: crypto.randomUUID(),
        mode: "ask",
        repo: PRIVATE_REPO,
        content: "Read the fixture checkout",
      }),
    });

    expect(started.status, await started.clone().text()).toBe(202);

    const { id } = await started.json<{ id: string }>();
    const worker = { id, hosted };
    const results = await scopeResults(worker, workerCalls.length);

    const workspace = await runInDurableObject(hostingId(id, hosted), async (agent) => {
      const conversation = await Effect.runPromise(agent["conversation"](id));

      if (Option.isNone(conversation)) throw new Error("Expected the ask task conversation");

      return agent["harness"].snapshot(
        ConversationWorkspace,
        conversation.value.id,
        BACKGROUND_CONTEXT,
      );
    });

    expect.soft(workspace?.reviewTarget).toBeUndefined();
    expect.soft(workspace?.config).toMatchObject({ repository: PRIVATE_REPO, readOnly: true });
    expect
      .soft(workspace?.attached)
      .toContainEqual(expect.objectContaining({ repository: INTERNAL_REPO, readOnly: true }));
    expect.soft(results[0]?.text).toContain(PRIVATE_REPO);
    expect.soft(results[0]?.text).toContain(INTERNAL_REPO);
    expect.soft(reply(results[1])).toMatchObject({ ok: true });
    expect.soft(results[1]?.text).toContain(`Fixture file in ${PRIVATE_REPO}`);
    expect.soft(results[2]?.isError).toBe(false);
    expect.soft(reply(results[3])).toMatchObject({ ok: true });
    expect.soft(results[3]?.text).toContain(`Fixture file in ${INTERNAL_REPO}`);

    const prompt = prompts[0] ?? "";
    const workspaceContext = /<workspace-context>([\s\S]*?)<\/workspace-context>/.exec(prompt)?.[1];
    const repositorySkills = /<repository-skills>([\s\S]*?)<\/repository-skills>/.exec(prompt)?.[1];

    expect.soft(workspaceContext).toContain(PRIVATE_REPO);
    expect.soft(repositorySkills).toContain(PRIVATE_REPO);
    expect.soft(repositorySkills).toContain("Fixture ask inventory");

    const key = githubThreadKey({
      kind: "review",
      installationId: 7,
      repository: REPOSITORY,
      number: 8,
      sender: "trusted",
      sha,
    });

    if (hosted)
      await runInDurableObject(hostingId(parent.id, true), async (agent, state) => {
        const adopted = agent["adopted"];

        if (adopted?.thread === undefined)
          throw new Error("Expected a recorded parent review thread");

        const { thread, ...record } = adopted;

        expect(thread).toBe(key);
        await state.storage.put("session-home:adopted", record);
      });

    await runInDurableObject(owner(), (agent) =>
      agent["harness"].commit(async (tx) => {
        const threads = await tx.doc(GitHubThreads);

        expect(threads.threads[key]).toBeDefined();
        delete threads.threads[key];
      }, BACKGROUND_CONTEXT),
    );
    await abortAllDurableObjects();

    const resumed = scopeScript(fixture, parentCalls);

    expect(
      await hostingId(parent.id, hosted).prompt(
        parent.id,
        "Continue the fixture review",
        crypto.randomUUID(),
      ),
    ).toBeDefined();
    verifyParent(
      (await scopeResults(parent, parentCalls.length * 2)).slice(-parentCalls.length),
      resumed,
    );
  }, 60_000);
}
