import { Harness } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { env } from "cloudflare:workers";
import {
  SELF,
  abortAllDurableObjects,
  createExecutionContext,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { GitHubThreads, githubThreadKey } from "../src/github-inbox";
import { REVIEW_INSTRUCTIONS } from "../src/review-instructions";
import { GitHubIngress } from "../src/github-ingress";
import { ingress } from "../src/ingress";
import { Snapshot } from "../src/transcript";
import { SavedSession } from "../src/session-contracts";
import { deliveryKey, type GitHubDelivery } from "../src/github-webhook";
import { headers, signIn } from "./session";
import { sessionObjectNameOf } from "./session-id";
import { ACCESS, connectApp, messageText, scripted, type Step, type ToolArguments } from "./parity";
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
