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
import { GitHubDeliveries, GitHubThreads, githubThreadKey } from "../src/github-inbox";
import { ReviewHandoffs, handoffKey } from "../src/review-handoff";
import { REVIEW_INSTRUCTIONS } from "../src/review-instructions";
import { GitHubIngress } from "../src/github-ingress";
import { ingress } from "../src/ingress";
import { deliveryKey, type GitHubDelivery } from "../src/github-webhook";
import { headers, signIn } from "./session";
import { sessionObjectNameOf } from "./session-id";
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
  repository: { full_name: "example/project" },
  sender: { login: "trusted", type: "User" },
  issue: {
    number: 3,
    pull_request: { url: "https://api.github.com/repos/example/project/pulls/3" },
  },
  comment: { id: 123, body: "/dolly Read the README", user: { login: "trusted" } },
};

const sha1 = "a".repeat(40);
const sha2 = "b".repeat(40);

const pullPayload = (action: string, sha: string) => ({
  action,
  installation: { id: 7 },
  repository: { full_name: "example/project" },
  sender: { login: "trusted", type: "User" },
  number: 8,
  pull_request: {
    draft: false,
    user: { login: "trusted" },
    head: { sha, repo: { full_name: "example/project" } },
  },
});

const owner = () => env.AGENT.getByName("owner");

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const automationApi = (path: string, method: string, body?: Json) =>
  SELF.fetch(`https://worker/api/automations${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

function stream(text: string) {
  const item = {
    type: "message",
    id: "msg_turn_end",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_turn_end", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_turn_end",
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

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

type Model = "stall" | "fail" | "answer";

function fixture(config: { model: () => Model }) {
  const posted: string[] = [];
  const reviews: { number: number; body: { commit_id: string; body: string } }[] = [];
  const reactions: string[] = [];
  const prompts: string[] = [];
  const state = { head: sha1, answers: 0 };

  mockFetch(async (url, init) => {
    const parsed = new URL(String(url));

    if (parsed.hostname === "api.openai.com") {
      prompts.push(String(init?.body));

      const mode = config.model();

      if (mode === "stall")
        return new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          ),
        );

      if (mode === "fail")
        return Response.json(
          { error: { type: "server_error", message: "The inference service is overloaded." } },
          { status: 500 },
        );

      state.answers += 1;

      return stream(state.head === sha1 ? "First head" : "Second head");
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

    if (/^\/repos\/example\/project\/pulls\/\d+$/.test(parsed.pathname))
      return Response.json({
        state: "open",
        head: { sha: state.head, ref: "feature", repo: { full_name: "example/project" } },
      });

    if (parsed.pathname === "/repos/example/project/pulls/8/files")
      return Response.json([
        {
          filename: "src/flag.ts",
          status: "added",
          additions: 1,
          deletions: 0,
          patch: "+x",
        },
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
              headRefOid: state.head,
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

    const pull = parsed.pathname.match(/^\/repos\/example\/project\/pulls\/(\d+)\/reviews$/);

    if (pull) {
      if (init?.method === "GET") return Response.json([]);

      reviews.push({ number: Number(pull[1]), body: JSON.parse(String(init?.body)) });

      return Response.json({ id: 1 });
    }

    if (parsed.pathname === "/repos/example/project/issues/3/comments") {
      if (init?.method === "GET")
        return Response.json(posted.map((body) => ({ body, user: { login: "dolly-test[bot]" } })));

      posted.push(JSON.parse(String(init?.body)).body);

      return Response.json({ id: 1 });
    }

    if (parsed.pathname.endsWith("/reactions")) {
      reactions.push(`${JSON.parse(String(init?.body)).content}:${parsed.pathname}`);

      return Response.json({ id: 1 }, { status: 201 });
    }

    throw new Error(`Unexpected request to ${String(url)}`);
  });

  return { posted, reviews, reactions, prompts, state };
}

function threadOf(key: string) {
  return runInDurableObject(owner(), (agent) =>
    agent["harness"]
      .snapshot(GitHubThreads, BACKGROUND_CONTEXT)
      .then((state) => state?.threads[key]),
  );
}

async function stateOf(delivery: GitHubDelivery) {
  const record = await threadOf(githubThreadKey(delivery));

  if (record?.publicId)
    return await runInDurableObject(
      env.AGENT.getByName(sessionObjectNameOf(record.publicId)),
      async (agent) => {
        const state = await agent["harness"].snapshot(GitHubDeliveries, BACKGROUND_CONTEXT);
        const taskId = state?.deliveries[deliveryKey(delivery)]?.task;

        if (taskId === undefined) return "no-task";

        const task = await agent["harness"].getTask(taskId, BACKGROUND_CONTEXT);

        return task === undefined ? "no-task" : JSON.parse(JSON.stringify(task.state));
      },
    );

  const taskId = record?.events[deliveryKey(delivery)];

  if (taskId === undefined) return "no-task";

  return await runInDurableObject(owner(), (agent) =>
    agent["harness"]
      .getTask(taskId, BACKGROUND_CONTEXT)
      .then((task) => (task === undefined ? "no-task" : JSON.parse(JSON.stringify(task.state)))),
  );
}

function handoffsOf() {
  return runInDurableObject(owner(), (agent) =>
    agent["harness"]
      .snapshot(ReviewHandoffs, BACKGROUND_CONTEXT)
      .then((state) => state?.pulls[handoffKey("example/project", 8)]),
  );
}

async function setSwitch(hosted: boolean) {
  await runInDurableObject(owner(), (agent) =>
    agent.setSessionObjects(false, undefined, hosted ? { github: true } : {}),
  );
}

async function sessionIdOf(delivery: GitHubDelivery) {
  const found = await expect
    .poll(
      async () => {
        const record = await threadOf(githubThreadKey(delivery));

        return record?.publicId ?? (record?.id === undefined ? undefined : String(record.id));
      },
      { timeout: 30_000 },
    )
    .not.toBeUndefined()
    .then(() => threadOf(githubThreadKey(delivery)));

  if (found?.publicId) return found.publicId;

  if (found?.id !== undefined) return String(found.id);

  throw new Error("No session recorded for the thread");
}

type Pinned = {
  state: unknown;
  reactions: string[];
  modelRequests: number;
};

let open = Harness.open;
let harnesses: Harness[] = [];

beforeEach(async () => {
  harnesses = [];
  vi.spyOn(Harness, "open").mockImplementation(async (...args) => {
    const harness = await open(...args);
    harnesses.push(harness);

    return harness;
  });
  await signIn();
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("github:webhook", profile);
    await state.storage.put("github:accounts", ["example"]);
    await state.storage.put("github:connected", {
      app: { id: 42, slug: "dolly-test", pem, owner: { login: "example" } },
      repositories: ["example/project"],
    });
    await state.storage.put("github:repositories", [
      { fullName: "example/project", defaultBranch: "main", private: true, description: null },
    ]);
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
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

function comment(commentId = 123): GitHubDelivery {
  return {
    installationId: 7,
    repository: "example/project",
    number: 3,
    commentId,
    sender: "trusted",
    content: "/dolly Read the README",
  };
}

function review(sha: string): GitHubDelivery {
  return {
    kind: "review",
    installationId: 7,
    repository: "example/project",
    number: 8,
    sha,
    sender: "trusted",
  };
}

async function stoppedTurn(
  hosted: boolean,
  kind: "comment" | "review",
  how: "abort" | "fail",
): Promise<Pinned> {
  const delivery = kind === "comment" ? comment() : review(sha1);
  let model: Model = how === "abort" ? "stall" : "fail";

  const { posted, reviews, reactions, prompts, state } = fixture({ model: () => model });

  await setSwitch(hosted);

  if (kind === "review") {
    expect(
      (
        await automationApi("", "POST", {
          name: "Review pull requests",
          prompt: REVIEW_INSTRUCTIONS,
          event: "pull_request",
        })
      ).status,
    ).toBe(201);
  }

  const sent = await hook(
    kind === "comment" ? commentPayload : pullPayload("opened", sha1),
    kind === "comment" ? "issue_comment" : "pull_request",
  );

  expect(sent.status).toBe(202);

  await expect.poll(() => prompts.length, { timeout: 40_000 }).toBe(1);

  const id = await sessionIdOf(delivery);

  if (how === "abort") {
    expect(
      (await SELF.fetch(`https://worker/api/sessions/${id}/abort`, { method: "POST", headers }))
        .status,
    ).toBe(200);

    model = "answer";
  }

  await expect.poll(async () => stateOf(delivery), { timeout: 60_000 }).not.toBe("no-task");

  await expect
    .poll(async () => JSON.stringify(await stateOf(delivery)), { timeout: 60_000 })
    .not.toContain('"running"');

  model = "answer";

  const pinned = {
    state: await stateOf(delivery),
    reactions: [...reactions],
    modelRequests: prompts.length,
  };

  expect(posted).toEqual([]);
  expect(reviews).toEqual([]);

  const handoffs = await handoffsOf();

  expect(handoffs?.lastReview).toBeUndefined();
  expect(handoffs?.rounds ?? 0).toBe(0);

  if (kind === "review") {
    state.head = sha2;
    expect((await hook(pullPayload("synchronize", sha2), "pull_request")).status).toBe(202);

    await expect
      .poll(() => reviews.map((reviewed) => reviewed.body.commit_id), { timeout: 60_000 })
      .toContain(sha2);

    expect(reviews.map((reviewed) => reviewed.body.commit_id)).toEqual([sha2]);
  } else {
    expect(
      (
        await hook(
          { ...commentPayload, comment: { ...commentPayload.comment, id: 124 } },
          "issue_comment",
        )
      ).status,
    ).toBe(202);

    await expect.poll(() => posted.length, { timeout: 60_000 }).toBe(1);
  }

  return pinned;
}

const ABORTED = { status: "terminal", outcome: { status: "aborted" } };

const FAILED = {
  status: "terminal",
  outcome: {
    status: "failed",
    error: { message: "GitHub request ended without an answer" },
  },
};

const commentEyes = ["eyes:/repos/example/project/issues/comments/123/reactions"];

const reviewEyes = ["eyes:/repos/example/project/issues/8/reactions"];

type Case = "comment:abort" | "review:abort" | "comment:fail" | "review:fail";

const PINNED = {
  "comment:abort": { state: ABORTED, reactions: commentEyes, modelRequests: 1 },
  "review:abort": { state: ABORTED, reactions: reviewEyes, modelRequests: 1 },
  "comment:fail": { state: FAILED, reactions: commentEyes, modelRequests: 4 },
  "review:fail": { state: FAILED, reactions: reviewEyes, modelRequests: 4 },
} satisfies Record<Case, Pinned>;

for (const kind of ["comment", "review"] as const)
  for (const how of ["abort", "fail"] as const)
    for (const hosted of [false, true]) {
      const key: Case = `${kind}:${how}`;

      it(`${key} ends the same way with the session ${hosted ? "in its own object" : "in owner"}`, async () => {
        expect(await stoppedTurn(hosted, kind, how)).toEqual(PINNED[key]);
      }, 180_000);
    }
