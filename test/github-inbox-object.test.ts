import { env } from "cloudflare:workers";
import {
  abortAllDurableObjects,
  reset,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { mockFetch } from "./titles";
import { sessionObjectNameOf } from "./session-id";
import { mintObjectSessionId, parsePublicId, type PublicSessionId } from "../src/session-id";
import { Agent } from "../src/agent";
import { GitHubDeliveries, GitHubThreads, githubThreadKey } from "../src/github-inbox";
import { GitHubInbox, githubInboxName } from "../src/github-inbox-object";
import { deliveryKey, type GitHubDelivery } from "../src/github-webhook";

const secret = "test-webhook-secret-at-least-32-characters";

const installationToken = "private-installation-token-in-the-inbox-scan";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const MODEL = "gpt-6-luna";

const REPOSITORY = "octo/dolly";

const DELIVERY_TASK = "app.github-delivery-object";

const DRAIN_PAGE = 10;
const DRAIN_PAGES = 5;

function comment(commentId = 11, number = 7): GitHubDelivery {
  return {
    installationId: 1,
    repository: REPOSITORY,
    number,
    commentId,
    sender: "octo-owner",
    content: "/dolly make the tests pass",
  };
}

const threadKey = (number = 7) => githubThreadKey(comment(11, number));

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

function payload(commentId: number, number = 7): Json {
  return {
    action: "created",
    installation: { id: 1 },
    repository: { full_name: REPOSITORY },
    sender: { login: "trusted", type: "User" },
    issue: {
      number,
      pull_request: { url: `https://api.github.com/repos/${REPOSITORY}/pulls/${number}` },
    },
    comment: { id: commentId, body: "/dolly make the tests pass", user: { login: "trusted" } },
  };
}

const owner = () => env.AGENT.getByName("owner");

const session = (publicId: PublicSessionId) => env.AGENT.getByName(sessionObjectNameOf(publicId));

const inboxOf = (key: string) => env.GITHUB_INBOX.getByName(githubInboxName(key));

function inboxKeys(stub: DurableObjectStub<GitHubInbox>) {
  return runInDurableObject(stub, async (_, state) => [...(await state.storage.list()).keys()]);
}

async function inboxKeysOf(stub: DurableObjectStub<GitHubInbox>, prefix: string) {
  return (await inboxKeys(stub)).filter((key) => key.startsWith(prefix));
}

function inboxEntries(stub: DurableObjectStub<GitHubInbox>) {
  return runInDurableObject(stub, async (_, state) => [...(await state.storage.list()).entries()]);
}

function inboxValue<T>(stub: DurableObjectStub<GitHubInbox>, key: string) {
  return runInDurableObject(stub, (_, state) => state.storage.get<T>(key));
}

function holdAlarm() {
  const real = GitHubInbox.prototype.alarm;

  vi.spyOn(GitHubInbox.prototype, "alarm").mockResolvedValue(undefined);

  return {
    drain: (stub: DurableObjectStub<GitHubInbox>) =>
      runInDurableObject(stub, (inbox) => real.call(inbox)),
  };
}

function recordDeliveries() {
  const original = Agent.prototype.githubDeliver;
  const order: string[] = [];
  const attempts: string[] = [];

  vi.spyOn(Agent.prototype, "githubDeliver").mockImplementation(async function (
    this: Agent,
    event: GitHubDelivery,
  ) {
    attempts.push(deliveryKey(event));

    const answer = await original.call(this, event);

    if ("task" in answer) order.push(deliveryKey(event));

    return answer;
  });

  return { order, attempts };
}

function threadsOf() {
  return runInDurableObject(owner(), (agent) =>
    agent["harness"].snapshot(GitHubThreads, BACKGROUND_CONTEXT),
  );
}

async function threadOf(key: string) {
  return (await threadsOf())?.threads[key];
}

async function hostedSession(key: string): Promise<PublicSessionId> {
  const publicId = parsePublicId((await threadOf(key))?.publicId ?? "");

  if (publicId === undefined) throw new Error(`the thread \`${key}\` names no session`);

  return publicId;
}

function deliveriesOf(publicId: PublicSessionId) {
  return runInDurableObject(session(publicId), (agent) =>
    agent["harness"]
      .snapshot(GitHubDeliveries, BACKGROUND_CONTEXT)
      .then((state) => state?.deliveries),
  );
}

function tasksOf(publicId: PublicSessionId) {
  return runInDurableObject(session(publicId), async (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) return [];

    const page = await agent["harness"].commit(
      (tx) => tx.scanTasks({ conversationId: adopted.conversation, kind: DELIVERY_TASK }, 100),
      BACKGROUND_CONTEXT,
    );

    return page.items;
  });
}

async function expectDeliveredOnce(publicId: PublicSessionId, event: GitHubDelivery) {
  const key = deliveryKey(event);
  const [task] = await tasksOf(publicId);

  if (task === undefined) throw new Error(`no task for ${key}`);

  await runDurableObjectAlarm(session(publicId));
  await expect
    .poll(() => tasksOf(publicId))
    .toEqual([
      expect.objectContaining({
        id: task.id,
        state: expect.objectContaining({
          status: "terminal",
          outcome: expect.objectContaining({ status: "completed" }),
        }),
      }),
    ]);
  expect(await deliveriesOf(publicId)).toEqual({
    [key]: expect.objectContaining({ task: task.id }),
  });
  expect(await hostedSession(githubThreadKey(event))).toBe(publicId);

  const replies = vi.mocked(globalThis.fetch).mock.calls.filter(([input, init]) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    return (
      url.hostname === "api.github.com" &&
      url.pathname === `/repos/${event.repository}/issues/${event.number}/comments` &&
      (init?.method ?? (input instanceof Request ? input.method : "GET")) === "POST"
    );
  });

  expect(replies.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    { body: `Done.\n\n<!-- dolly:comment:${key} -->` },
  ]);

  return task.id;
}

function conversationsOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const page = await agent["harness"].commit(
      (tx) => tx.scanConversations({}, 10),
      BACKGROUND_CONTEXT,
    );

    return page.items.map((record) => String(record.id));
  });
}

function ownerKeysUnder(prefix: string) {
  return runInDurableObject(owner(), async (_, state) => [
    ...(await state.storage.list({ prefix })).keys(),
  ]);
}

async function switchGitHubOn() {
  await owner().setSessionObjects(false, undefined, { github: true });
}

async function switchGitHubOff() {
  await owner().setSessionObjects(false, undefined, {});
}

async function connectOpenAI() {
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh-secret",
      expires: Date.now() + 30 * 86_400_000,
    });
  });
}

async function seedOwner() {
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

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("github:webhook", {
      secret,
      senders: ["trusted"],
      installations: [{ repository: REPOSITORY, id: 1 }],
    });
    await state.storage.put("github:accounts", ["octo"]);
    await state.storage.put("github:connected", {
      app: { id: 42, slug: "dolly-test", pem, owner: { login: "octo" } },
      repositories: [REPOSITORY],
    });
    await state.storage.put("github:repositories", [
      { fullName: REPOSITORY, defaultBranch: "main", private: true, description: null },
    ]);
  });
}

function githubMock() {
  return mockFetch(async (url, init) => {
    const parsed = new URL(String(url));

    if (parsed.hostname === "api.openai.com") {
      const item = {
        type: "message",
        id: "msg_inbox",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "Done.", annotations: [] }],
      };

      const events = [
        {
          type: "response.created",
          response: { id: "resp_inbox", status: "in_progress", output: [] },
        },
        { type: "response.output_item.done", output_index: 0, item },
        {
          type: "response.completed",
          response: {
            id: "resp_inbox",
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
        events: ["issue_comment", "pull_request"],
      });

    if (parsed.pathname.endsWith("/installation")) return Response.json({ id: 1 });

    if (parsed.pathname === `/repos/${REPOSITORY}`)
      return Response.json({ default_branch: "main", private: true });

    if (parsed.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: installationToken,
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (parsed.pathname.endsWith("/reactions")) return Response.json({ id: 1 }, { status: 201 });

    if (/^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/.test(parsed.pathname))
      return (init?.method ?? "GET") === "GET" ? Response.json([]) : Response.json({ id: 1 });

    return Response.json({});
  });
}

async function signature(body: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signed = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));

  return `sha256=${Array.from(new Uint8Array(signed), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

async function hook(value: Json, event = "issue_comment") {
  const body = JSON.stringify(value);
  const bytes = new TextEncoder().encode(body);

  // SAFETY: `TextEncoder` always owns an `ArrayBuffer` (never a `SharedArrayBuffer`), and the RPC
  // takes the raw bytes the signature is checked over.
  return await owner().githubWebhook(bytes.buffer as ArrayBuffer, await signature(body), event);
}

async function created(delivery: GitHubDelivery): Promise<PublicSessionId> {
  await switchGitHubOn();

  const answered = await runInDurableObject(owner(), (agent) =>
    agent["createGitHubSession"](delivery, {
      model: { provider: "openai" as const, modelId: MODEL },
      thinkingLevel: "medium" as const,
    }),
  );

  if ("error" in answered) throw new Error(`owner refused the GitHub creation: ${answered.error}`);

  return answered.publicId;
}

beforeEach(async () => {
  await reset();
  await connectOpenAI();
  await seedOwner();
  githubMock();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("answers 202 only once the inbox holds the pending delivery and its for-ever seen key", async () => {
  await switchGitHubOn();

  holdAlarm();

  const inbox = inboxOf(threadKey());

  expect(await inboxKeys(inbox)).toEqual([]);

  expect((await hook(payload(11))).status).toBe(202);

  expect(await inboxKeys(inbox)).toEqual([
    "inbox:thread",
    expect.stringMatching(/^pending:\d{15}:11$/),
    "seen:11",
  ]);

  const accept = vi
    .spyOn(GitHubInbox.prototype, "accept")
    .mockRejectedValueOnce(new Error("the inbox could not commit"));

  expect((await hook(payload(12))).status).toBe(503);

  const keys = await inboxKeys(inbox);

  expect(keys).not.toContain("seen:12");
  expect(keys.filter((key) => key.endsWith(":12"))).toEqual([]);

  accept.mockRestore();
}, 60_000);

it("rolls back the delivery claim and its alarm together", async () => {
  const key = threadKey();
  const inbox = inboxOf(key);

  await runInDurableObject(inbox, async (object, state) => {
    const storage = state.storage;
    const transaction = storage.transaction;
    const runTransaction = transaction.bind(storage);

    storage.transaction = async function <T>(
      closure: (tx: DurableObjectTransaction) => Promise<T>,
    ): Promise<T> {
      return runTransaction(async (tx) => {
        await closure(tx);
        expect(await tx.getAlarm()).not.toBeNull();

        throw new Error("simulated crash after scheduling the inbox alarm");
      });
    };

    try {
      await expect(object.accept(key, comment(11))).rejects.toThrow(
        "simulated crash after scheduling the inbox alarm",
      );
    } finally {
      storage.transaction = transaction;
    }

    expect(await storage.list()).toEqual(new Map());
    expect(await storage.getAlarm()).toBeNull();
  });
  expect(await runDurableObjectAlarm(inbox)).toBe(false);
}, 60_000);

it("answers a redelivery whose 202 was lost as a duplicate and runs it exactly once", async () => {
  await switchGitHubOn();

  const held = holdAlarm();
  const inbox = inboxOf(threadKey());
  const { order } = recordDeliveries();
  const duplicates: boolean[] = [];
  const original = GitHubInbox.prototype.accept;

  vi.spyOn(GitHubInbox.prototype, "accept").mockImplementation(async function (
    this: GitHubInbox,
    key: string,
    event: GitHubDelivery,
  ) {
    const answer = await original.call(this, key, event);

    if ("accepted" in answer) duplicates.push(answer.duplicate);

    return answer;
  });

  expect((await hook(payload(11))).status).toBe(202);

  const first = await inboxKeys(inbox);

  expect(first.filter((key) => key.startsWith("pending:"))).toHaveLength(1);

  expect((await hook(payload(11))).status).toBe(202);
  expect(await inboxKeys(inbox)).toEqual(first);
  expect(duplicates).toEqual([false, true]);

  await held.drain(inbox);

  expect(order).toEqual(["11"]);

  const publicId = await hostedSession(threadKey());

  expect(await tasksOf(publicId)).toHaveLength(1);
  expect(Object.keys((await deliveriesOf(publicId)) ?? {})).toEqual(["11"]);
  expect(await inboxKeysOf(inbox, "pending:")).toEqual([]);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:11"]);
  await expectDeliveredOnce(publicId, comment(11));
}, 60_000);

it("answers a redelivery long after as a duplicate even when the session forgot the key", async () => {
  await switchGitHubOn();

  const held = holdAlarm();
  const inbox = inboxOf(threadKey());
  const { order } = recordDeliveries();

  expect((await hook(payload(11))).status).toBe(202);

  await held.drain(inbox);

  const publicId = await hostedSession(threadKey());

  expect(await tasksOf(publicId)).toHaveLength(1);

  await runInDurableObject(session(publicId), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubDeliveries);

      state.deliveries = {};
    }, BACKGROUND_CONTEXT),
  );

  const settled = await inboxKeys(inbox);

  expect((await hook(payload(11))).status).toBe(202);
  expect(await inboxKeys(inbox)).toEqual(settled);

  await held.drain(inbox);

  expect(order).toEqual(["11"]);
  expect(await tasksOf(publicId)).toHaveLength(1);
  expect(await deliveriesOf(publicId)).toEqual({});
}, 60_000);

it("delivers several deliveries of one thread in arrival order, one task each", async () => {
  await switchGitHubOn();

  const held = holdAlarm();
  const inbox = inboxOf(threadKey());
  const { order } = recordDeliveries();

  for (const id of [101, 102, 103])
    expect(await inbox.accept(threadKey(), comment(id))).toEqual({
      accepted: true,
      duplicate: false,
    });

  await held.drain(inbox);

  expect(order).toEqual(["101", "102", "103"]);

  const publicId = await hostedSession(threadKey());

  expect(await tasksOf(publicId)).toHaveLength(3);
  expect(Object.keys((await deliveriesOf(publicId)) ?? {})).toEqual(["101", "102", "103"]);
  expect(await inboxKeysOf(inbox, "pending:")).toEqual([]);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:101", "taken:102", "taken:103"]);
  expect(await conversationsOf(sessionObjectNameOf(publicId))).toHaveLength(1);
}, 60_000);

it("keeps deliveries accepted while the session is not begun, then delivers each once, in order", async () => {
  await switchGitHubOn();

  const held = holdAlarm();
  const inbox = inboxOf(threadKey());
  const { order, attempts } = recordDeliveries();
  const publicId = mintObjectSessionId();
  vi.spyOn(Agent.prototype, "githubRepairThread").mockResolvedValueOnce({ retry: false });
  const spawnKey = `create-open-github:${threadKey()}:comment:101`;

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);

      state.threads[threadKey()] = { publicId, events: {} };
    }, BACKGROUND_CONTEXT),
  );

  for (const id of [101, 102])
    expect(await inbox.accept(threadKey(), comment(id))).toEqual({
      accepted: true,
      duplicate: false,
    });

  await held.drain(inbox);

  expect(attempts).toEqual(["101"]);
  expect(order).toEqual([]);
  expect(await tasksOf(publicId)).toEqual([]);
  expect(await inboxKeysOf(inbox, "pending:")).toHaveLength(2);

  const stub = session(publicId);

  await stub.adopt({ publicId, spawnKey, model: MODEL, kind: "github" });
  await stub.begin({ kind: "github", spawnKey, config: {} });
  await stub.published();

  await held.drain(inbox);

  expect(order).toEqual(["101", "102"]);
  expect(await tasksOf(publicId)).toHaveLength(2);
  expect(await inboxKeysOf(inbox, "pending:")).toEqual([]);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:101", "taken:102"]);
}, 60_000);

it("keeps the delivery and backs off while the session cannot take it, then delivers it once", async () => {
  await switchGitHubOn();

  const held = holdAlarm();
  const inbox = inboxOf(threadKey());
  const publicId = await created(comment(11));

  expect(await inbox.accept(threadKey(), comment(13))).toEqual({
    accepted: true,
    duplicate: false,
  });

  const delver = vi.spyOn(Agent.prototype, "githubDeliver");
  const runs: number[] = [];

  const stuck = async (answer: () => void) => {
    answer();

    await held.drain(inbox);

    const drain = await inboxValue<{ attempts: number; nextAt: number }>(inbox, "inbox:drain");

    if (drain === undefined) throw new Error("the drain recorded no backoff");

    const alarm = await runInDurableObject(inbox, (_, state) => state.storage.getAlarm());
    const now = Date.now();
    const waiting = 5_000 * 2 ** runs.length;

    expect(await inboxKeysOf(inbox, "pending:")).toHaveLength(1);
    expect(await tasksOf(publicId)).toEqual([]);
    expect(drain.attempts).toBe(runs.length + 1);
    expect(drain.nextAt - now).toBeGreaterThan(0.8 * waiting - 5);
    expect(drain.nextAt - now).toBeLessThan(1.2 * waiting + 5);
    expect(alarm).toBeGreaterThan(now);
    expect(Math.abs((alarm ?? 0) - drain.nextAt)).toBeLessThan(100);

    runs.push(drain.attempts);
  };

  await stuck(() =>
    delver.mockRejectedValueOnce(
      new TypeError('The RPC receiver does not implement "githubDeliver".'),
    ),
  );
  await stuck(() => delver.mockRejectedValueOnce(new Error("the session object is unreachable")));
  await stuck(() => delver.mockResolvedValueOnce({ error: "The session is shutting down" }));
  // SAFETY: the RPC boundary carries whatever the object on the other side answered; this is that
  // value's shape, and the test asserts the inbox refuses it.
  await stuck(() => delver.mockResolvedValueOnce({ task: 7 } as never));

  delver.mockRestore();

  await held.drain(inbox);

  expect(Object.keys((await deliveriesOf(publicId)) ?? {})).toEqual(["13"]);
  expect(await tasksOf(publicId)).toHaveLength(1);
  expect(await inboxKeysOf(inbox, "pending:")).toEqual([]);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:13"]);
  expect(await inboxValue(inbox, "inbox:drain")).toBeUndefined();
}, 90_000);

it("loses nothing and creates one session when a creation step dies, and delivers once", async () => {
  await switchGitHubOn();

  const held = holdAlarm();
  const { order } = recordDeliveries();

  const host = inboxOf(threadKey(7));

  const unavailable = new TypeError('The RPC receiver does not implement "githubGetOrCreate".');
  vi.spyOn(Agent.prototype, "githubGetOrCreate")
    .mockRejectedValueOnce(unavailable)
    .mockRejectedValueOnce(unavailable);

  const hostSpy = vi
    .spyOn(Agent.prototype, "githubThreadHost")
    .mockRejectedValueOnce(new TypeError("the owner is unreachable"));

  expect(await host.accept(threadKey(7), comment(11, 7))).toEqual({
    accepted: true,
    duplicate: false,
  });

  await held.drain(host);

  expect(await threadOf(threadKey(7))).toBeUndefined();
  expect(order).toEqual([]);

  hostSpy.mockRestore();

  await held.drain(host);

  const first = await hostedSession(threadKey(7));

  expect(order).toEqual(["11"]);
  expect(await tasksOf(first)).toHaveLength(1);

  const create = inboxOf(threadKey(8));

  const createSpy = vi
    .spyOn(Agent.prototype, "githubGetOrCreate")
    .mockRejectedValueOnce(new Error("the owner cannot create right now"));

  expect(await create.accept(threadKey(8), comment(21, 8))).toEqual({
    accepted: true,
    duplicate: false,
  });

  await held.drain(create);

  expect(await threadOf(threadKey(8))).toBeUndefined();
  expect(order).toEqual(["11"]);

  createSpy.mockRestore();

  await held.drain(create);

  const second = await hostedSession(threadKey(8));

  expect(order).toEqual(["11", "21"]);
  expect(await tasksOf(second)).toHaveLength(1);
  expect(await conversationsOf(sessionObjectNameOf(second))).toHaveLength(1);

  const lost = inboxOf(threadKey(9));
  const originalCreate = Agent.prototype.githubGetOrCreate;
  const made: string[] = [];

  const lostSpy = vi
    .spyOn(Agent.prototype, "githubGetOrCreate")
    .mockImplementationOnce(async function (this: Agent, key: string, event: GitHubDelivery) {
      const answer = await originalCreate.call(this, key, event);

      if ("publicId" in answer) made.push(answer.publicId);

      throw new TypeError("the answer was lost on the way back");
    });

  expect(await lost.accept(threadKey(9), comment(31, 9))).toEqual({
    accepted: true,
    duplicate: false,
  });

  await held.drain(lost);

  const third = await hostedSession(threadKey(9));

  expect(made).toEqual([third]);
  expect(await ownerKeysUnder("create-open-github:")).toEqual([]);
  expect(await tasksOf(third)).toEqual([]);
  expect(await inboxKeysOf(lost, "pending:")).toHaveLength(1);

  lostSpy.mockRestore();

  await held.drain(lost);

  expect(order).toEqual(["11", "21", "31"]);
  expect(await tasksOf(third)).toHaveLength(1);
  expect(await conversationsOf(sessionObjectNameOf(third))).toHaveLength(1);
  expect(await hostedSession(threadKey(9))).toBe(third);
  expect(await inboxKeysOf(lost, "pending:")).toEqual([]);
  expect(await inboxKeysOf(lost, "taken:")).toEqual(["taken:31"]);
  await expectDeliveredOnce(third, comment(31, 9));
}, 120_000);

it("delivers forty deliveries of one thread, none dropped and in order", async () => {
  await switchGitHubOn();

  const held = holdAlarm();
  const inbox = inboxOf(threadKey(12));
  const { order } = recordDeliveries();
  const ids = Array.from({ length: 40 }, (_, index) => 1_000 + index);

  for (const id of ids)
    expect(await inbox.accept(threadKey(12), comment(id, 12))).toEqual({
      accepted: true,
      duplicate: false,
    });

  expect(await inboxKeysOf(inbox, "pending:")).toHaveLength(40);

  for (let run = 0; run < 5; run += 1) await held.drain(inbox);

  const publicId = await hostedSession(threadKey(12));

  expect(order).toEqual(ids.map(String));
  expect(await tasksOf(publicId)).toHaveLength(40);
  expect(Object.keys((await deliveriesOf(publicId)) ?? {})).toHaveLength(40);
  expect(await inboxKeysOf(inbox, "pending:")).toEqual([]);
  expect(await inboxKeysOf(inbox, "taken:")).toHaveLength(40);
  expect(await conversationsOf(sessionObjectNameOf(publicId))).toHaveLength(1);
}, 120_000);

it("delivers a delivery accepted while the alarm was disarmed once the next accept arms it", async () => {
  await switchGitHubOn();

  const inbox = inboxOf(threadKey());
  const { order } = recordDeliveries();

  await runInDurableObject(inbox, async (object, state) => {
    expect(await object.accept(threadKey(), comment(101))).toEqual({
      accepted: true,
      duplicate: false,
    });

    await state.storage.deleteAlarm();
  });

  expect(await runInDurableObject(inbox, (_, state) => state.storage.getAlarm())).toBeNull();
  expect(await runDurableObjectAlarm(inbox)).toBe(false);
  expect(await threadOf(threadKey())).toBeUndefined();

  expect(await inbox.accept(threadKey(), comment(102))).toEqual({
    accepted: true,
    duplicate: false,
  });

  await expect
    .poll(async () => (await inboxKeysOf(inbox, "pending:")).length, { timeout: 25_000 })
    .toBe(0);

  expect(order).toEqual(["101", "102"]);

  const publicId = await hostedSession(threadKey());

  expect(await tasksOf(publicId)).toHaveLength(2);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:101", "taken:102"]);
}, 90_000);

it("re-arms a lost inbox alarm on redelivery without running the delivery twice", async () => {
  await switchGitHubOn();

  const key = threadKey();
  const inbox = inboxOf(key);
  const { order } = recordDeliveries();

  await runInDurableObject(inbox, async (object, state) => {
    expect(await object.accept(key, comment(101))).toEqual({ accepted: true, duplicate: false });
    await state.storage.deleteAlarm();
  });
  expect(await runDurableObjectAlarm(inbox)).toBe(false);
  expect(await inboxKeysOf(inbox, "pending:")).toHaveLength(1);

  await runInDurableObject(inbox, async (object, state) => {
    expect(await object.accept(key, comment(101))).toEqual({ accepted: true, duplicate: true });
    expect(await state.storage.getAlarm()).not.toBeNull();
  });
  await expect
    .poll(async () => (await inboxKeysOf(inbox, "pending:")).length, { timeout: 25_000 })
    .toBe(0);
  expect(order).toEqual(["101"]);
  expect(await tasksOf(await hostedSession(key))).toHaveLength(1);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:101"]);

  await runInDurableObject(inbox, async (object, state) => {
    expect(await object.accept(key, comment(101))).toEqual({ accepted: true, duplicate: true });
    expect(await state.storage.getAlarm()).toBeNull();
  });
}, 90_000);

it("logs an unreadable pending record once, leaves it as it is, and still delivers the rest", async () => {
  await switchGitHubOn();

  const held = holdAlarm();
  const inbox = inboxOf(threadKey());
  const { order } = recordDeliveries();
  const junkKey = "pending:000000000000001:junk";
  const newerKey = "pending:000000000000002:newer";
  const junk = { not: "a delivery" };

  const newer = {
    v: 2,
    thread: threadKey(),
    deliveries: [{ delivery: comment(101), at: 1 }],
    at: 1,
  };

  await runInDurableObject(inbox, (_, state) =>
    state.storage.put({ [junkKey]: junk, [newerKey]: newer }),
  );

  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});

  expect(await inbox.accept(threadKey(), comment(103))).toEqual({
    accepted: true,
    duplicate: false,
  });

  await held.drain(inbox);
  await held.drain(inbox);

  expect(await inboxValue(inbox, junkKey)).toEqual(junk);
  expect(await inboxValue(inbox, newerKey)).toEqual(newer);

  const logged = warnings.mock.calls.filter((call) => call[0] === "github_inbox_unreadable");

  expect(logged).toHaveLength(2);

  expect(order).toEqual(["103"]);

  const publicId = await hostedSession(threadKey());

  expect(await tasksOf(publicId)).toHaveLength(1);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:103"]);
  expect(await inboxKeysOf(inbox, "pending:")).toEqual([junkKey, newerKey]);
}, 90_000);

it("delivers the delivery behind a full page of unreadable pending records", async () => {
  await switchGitHubOn();

  const held = holdAlarm();
  const inbox = inboxOf(threadKey());
  const { order } = recordDeliveries();

  const unreadable = Array.from(
    { length: DRAIN_PAGE + 1 },
    (_, index) => `pending:${String(index + 1).padStart(15, "0")}:junk${index}`,
  );

  const junk = { not: "a delivery" };

  await runInDurableObject(inbox, (_, state) =>
    state.storage.put(Object.fromEntries(unreadable.map((key) => [key, junk]))),
  );

  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});

  expect(await inbox.accept(threadKey(), comment(103))).toEqual({
    accepted: true,
    duplicate: false,
  });

  await held.drain(inbox);
  await held.drain(inbox);
  await held.drain(inbox);

  for (const key of unreadable) expect(await inboxValue(inbox, key)).toEqual(junk);

  expect(order).toEqual(["103"]);

  const publicId = await hostedSession(threadKey());

  expect(await tasksOf(publicId)).toHaveLength(1);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:103"]);

  const logged = warnings.mock.calls.filter((call) => call[0] === "github_inbox_unreadable");

  expect(logged).toHaveLength(unreadable.length);
}, 90_000);

it("delivers the delivery behind more unreadable records than one run can page past", async () => {
  await switchGitHubOn();

  const held = holdAlarm();
  const inbox = inboxOf(threadKey());
  const { order } = recordDeliveries();

  const unreadable = Array.from(
    { length: DRAIN_PAGES * DRAIN_PAGE + 1 },
    (_, index) => `pending:${String(index + 1).padStart(15, "0")}:junk${index}`,
  );

  const junk = { not: "a delivery" };

  await runInDurableObject(inbox, (_, state) =>
    state.storage.put(Object.fromEntries(unreadable.map((key) => [key, junk]))),
  );

  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});

  expect(await inbox.accept(threadKey(), comment(103))).toEqual({
    accepted: true,
    duplicate: false,
  });

  await held.drain(inbox);
  await held.drain(inbox);
  await held.drain(inbox);

  for (const key of unreadable) expect(await inboxValue(inbox, key)).toEqual(junk);

  expect(order).toEqual(["103"]);

  const publicId = await hostedSession(threadKey());

  expect(await tasksOf(publicId)).toHaveLength(1);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:103"]);

  const logged = warnings.mock.calls.filter((call) => call[0] === "github_inbox_unreadable");

  expect(logged).toHaveLength(unreadable.length);
}, 120_000);

it("delivers a delivery whose key sorts before the cursor once a run pages past the end", async () => {
  await switchGitHubOn();

  const held = holdAlarm();
  const inbox = inboxOf(threadKey());
  const { order } = recordDeliveries();

  const unreadable = Array.from(
    { length: DRAIN_PAGES * DRAIN_PAGE + 1 },
    (_, index) => `pending:${String(index + 1).padStart(15, "0")}:junk${index}`,
  );

  const junk = { not: "a delivery" };

  await runInDurableObject(inbox, (_, state) =>
    state.storage.put(Object.fromEntries(unreadable.map((key) => [key, junk]))),
  );

  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  const cursorOf = async () => (await inboxValue<{ after?: string }>(inbox, "inbox:drain"))?.after;

  expect(await inbox.accept(threadKey(), comment(103))).toEqual({
    accepted: true,
    duplicate: false,
  });

  await held.drain(inbox);
  await held.drain(inbox);

  expect(order).toEqual(["103"]);
  expect(await cursorOf()).toMatch(/^pending:\d{15}:103$/);

  vi.useFakeTimers({ now: Date.now() - 60_000, toFake: ["Date"] });

  expect(await inbox.accept(threadKey(), comment(104))).toEqual({
    accepted: true,
    duplicate: false,
  });

  vi.useRealTimers();

  await held.drain(inbox);

  expect(await cursorOf()).toBeUndefined();
  expect(order).toEqual(["103"]);

  await held.drain(inbox);
  await held.drain(inbox);

  expect(order).toEqual(["103", "104"]);

  const publicId = await hostedSession(threadKey());

  expect(await tasksOf(publicId)).toHaveLength(2);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:103", "taken:104"]);

  for (const key of unreadable) expect(await inboxValue(inbox, key)).toEqual(junk);

  const logged = warnings.mock.calls.filter((call) => call[0] === "github_inbox_unreadable");

  expect(logged).toHaveLength(unreadable.length);
}, 120_000);

it("goes through the inbox with the switch off, for a thread already hosted in its own object", async () => {
  await switchGitHubOn();

  const inbox = inboxOf(threadKey());
  const github = githubMock();

  const reactions = () =>
    github.mock.calls.filter(
      ([url, init]) =>
        String(url).endsWith("/issues/comments/12/reactions") &&
        JSON.parse(String(init?.body)).content === "eyes",
    );

  expect((await hook(payload(11))).status).toBe(202);

  await expect
    .poll(async () => (await inboxKeysOf(inbox, "pending:")).length, { timeout: 25_000 })
    .toBe(0);

  const publicId = await hostedSession(threadKey());

  expect(await tasksOf(publicId)).toHaveLength(1);

  await switchGitHubOff();

  expect((await hook(payload(12))).status).toBe(202);
  expect(reactions()).toHaveLength(1);
  expect((await hook(payload(12))).status).toBe(202);

  await expect
    .poll(async () => (await inboxKeysOf(inbox, "pending:")).length, { timeout: 25_000 })
    .toBe(0);

  expect(Object.keys((await deliveriesOf(publicId)) ?? {})).toEqual(["11", "12"]);
  expect(await tasksOf(publicId)).toHaveLength(2);
  expect(await hostedSession(threadKey())).toBe(publicId);
  expect(reactions()).toHaveLength(1);
}, 90_000);

it("writes zero keys in owner per delivery on this path", async () => {
  await switchGitHubOn();

  const held = holdAlarm();
  const inbox = inboxOf(threadKey());
  const publicId = await created(comment(11));
  const record = await threadOf(threadKey());

  const writes = await runInDurableObject(owner(), (_, state) => {
    const puts = vi.spyOn(state.storage, "put");
    const deletes = vi.spyOn(state.storage, "delete");

    puts.mockClear();
    deletes.mockClear();

    return { puts: () => puts.mock.calls.length, deletes: () => deletes.mock.calls.length };
  });

  await runInDurableObject(owner(), (_, state) => state.storage.put("test:control", true));
  await runInDurableObject(owner(), (_, state) => state.storage.delete("test:control"));

  expect(writes.puts()).toBe(1);
  expect(writes.deletes()).toBe(1);

  expect((await hook(payload(12))).status).toBe(202);
  expect(writes.puts()).toBe(1);
  expect(writes.deletes()).toBe(1);

  await held.drain(inbox);
  expect(writes.puts()).toBe(1);
  expect(writes.deletes()).toBe(1);

  expect(await threadOf(threadKey())).toEqual(record);
  expect(await tasksOf(publicId)).toHaveLength(1);
  expect(Object.keys((await deliveriesOf(publicId)) ?? {})).toEqual(["12"]);
}, 90_000);

it("holds no webhook secret, installation token or credential in the inbox's storage", async () => {
  await switchGitHubOn();

  const held = holdAlarm();
  const inbox = inboxOf(threadKey());
  const github = githubMock();

  expect((await hook(payload(11))).status).toBe(202);
  expect((await hook(payload(12))).status).toBe(202);

  await held.drain(inbox);

  const urls = github.mock.calls.map(([input]) => String(input));

  expect(urls.some((url) => url.endsWith("/access_tokens"))).toBe(true);
  expect(urls.some((url) => url.endsWith("/reactions"))).toBe(true);

  const entries = await inboxEntries(inbox);
  const text = JSON.stringify(entries);

  expect(entries.length).toBeGreaterThan(0);

  for (const credential of [secret, installationToken, access, "test-refresh-secret"])
    expect(text).not.toContain(credential);
}, 60_000);

it("refuses a delivery that names another thread and stores nothing", async () => {
  holdAlarm();

  const inbox = inboxOf(threadKey());

  expect(await inbox.accept(threadKey(), comment(11))).toEqual({
    accepted: true,
    duplicate: false,
  });
  expect(await inboxValue(inbox, "inbox:thread")).toBe(threadKey());

  const stored = await inboxKeys(inbox);

  expect(await inbox.accept(threadKey(8), comment(21, 8))).toEqual({
    error: "This inbox belongs to another thread.",
  });
  expect(await inboxKeys(inbox)).toEqual(stored);

  expect(await inbox.accept(threadKey(), comment(31, 9))).toEqual({
    error: "This delivery belongs to another thread.",
  });
  expect(await inboxKeys(inbox)).toEqual(stored);
  expect(await inboxValue(inbox, "inbox:thread")).toBe(threadKey());
}, 30_000);

it("writes taken in the same transaction as the pending delete, so a crash starts no second task", async () => {
  await switchGitHubOn();

  const held = holdAlarm();
  const inbox = inboxOf(threadKey());
  const { order } = recordDeliveries();
  const publicId = await created(comment(11));
  const pending = () => inboxKeysOf(inbox, "pending:");

  expect(await inbox.accept(threadKey(), comment(12))).toEqual({
    accepted: true,
    duplicate: false,
  });

  const crashed = await runInDurableObject(inbox, (_, state) => {
    const happened = { commitFailed: false };
    const storage = state.storage;
    const transaction = storage.transaction.bind(storage);

    const crashing = async function <T>(
      closure: (tx: DurableObjectTransaction) => Promise<T>,
    ): Promise<T> {
      if (happened.commitFailed) return transaction(closure);

      return transaction(async (tx) => {
        await closure(tx);

        happened.commitFailed = true;

        throw new Error("simulated crash before the delivery's commit landed");
      });
    };

    storage.transaction = crashing;

    return happened;
  });

  await expect(held.drain(inbox)).rejects.toThrow(/simulated crash/);

  expect(crashed.commitFailed).toBe(true);

  expect(await pending()).toHaveLength(1);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual([]);
  expect(order).toEqual(["12"]);
  expect(await tasksOf(publicId)).toHaveLength(1);

  await held.drain(inbox);

  expect(await pending()).toEqual([]);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:12"]);
  expect(order).toEqual(["12", "12"]);
  expect(await tasksOf(publicId)).toHaveLength(1);

  expect(await inbox.accept(threadKey(), comment(12))).toEqual({
    accepted: true,
    duplicate: true,
  });

  await held.drain(inbox);

  expect(order).toEqual(["12", "12"]);
  expect(await tasksOf(publicId)).toHaveLength(1);
}, 90_000);

it("leaves a safety wake when a quiet drain crashes after claiming a session", async () => {
  await switchGitHubOn();
  const inbox = inboxOf(threadKey());
  const held = holdAlarm();
  const original = Agent.prototype.githubDeliver;

  const failure = vi.spyOn(Agent.prototype, "githubDeliver").mockImplementationOnce(async function (
    this: Agent,
    delivery: GitHubDelivery,
  ) {
    await original.call(this, delivery);
    throw new Error("lost reply");
  });

  expect(await inbox.accept(threadKey(), comment(12))).toMatchObject({ accepted: true });

  await runInDurableObject(inbox, async (_, state) => {
    await state.storage.deleteAlarm();
    vi.spyOn(state.storage, "put").mockImplementationOnce(() => {
      throw new Error("crash saving backoff");
    });
  });

  await expect(held.drain(inbox)).rejects.toThrow("crash saving backoff");
  const alarm = await runInDurableObject(inbox, (_, state) => state.storage.getAlarm());
  expect(alarm ?? 0).toBeGreaterThan(Date.now());

  const publicId = await hostedSession(threadKey());
  const enqueued = await tasksOf(publicId);
  expect(enqueued).toHaveLength(1);
  failure.mockRestore();
  await held.drain(inbox);
  expect(await tasksOf(publicId)).toHaveLength(1);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:12"]);
  expect(await inboxKeysOf(inbox, "pending:")).toEqual([]);
  expect(await expectDeliveredOnce(publicId, comment(12))).toBe(enqueued[0]?.id);
});

it("blocks a missing session with no creation marker without replacing its public id", async () => {
  await switchGitHubOn();
  const held = holdAlarm();
  const key = threadKey();
  const inbox = inboxOf(key);
  const publicId = mintObjectSessionId();

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      (await tx.doc(GitHubThreads)).threads[key] = { publicId, events: {} };
    }, BACKGROUND_CONTEXT),
  );

  expect(await inbox.accept(key, comment(11))).toMatchObject({ accepted: true });
  await held.drain(inbox);

  expect(await inbox.pending(key, "11")).toEqual({ pending: false, blocked: true });
  expect(await inboxKeysOf(inbox, "pending:")).toHaveLength(1);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual([]);
  expect(await runInDurableObject(inbox, (_, state) => state.storage.getAlarm())).toBeNull();
  expect(await hostedSession(key)).toBe(publicId);
  expect(await tasksOf(publicId)).toEqual([]);
});

it("retains a decodable foreign row and delivers the good row behind it", async () => {
  await switchGitHubOn();
  const held = holdAlarm();
  const key = threadKey();
  const inbox = inboxOf(key);
  const foreign = { thread: key, delivery: comment(11, 8), at: 1 };
  const foreignKey = "pending:000000000000001:11";
  const { order } = recordDeliveries();

  await runInDurableObject(inbox, (_, state) => state.storage.put(foreignKey, foreign));
  expect(await inbox.accept(key, comment(12))).toMatchObject({ accepted: true });
  await held.drain(inbox);

  expect(order).toEqual(["12"]);
  expect(await threadOf(threadKey(8))).toBeUndefined();
  expect(await inboxValue(inbox, foreignKey)).toEqual(foreign);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:12"]);
});

it.each([false, true])(
  "drains an accepted webhook after the switch is off (legacy winner: %s)",
  async (legacy) => {
    await switchGitHubOn();
    const held = holdAlarm();
    const key = threadKey();
    const inbox = inboxOf(key);

    expect(await hook(payload(11))).toEqual({ status: 202 });
    await switchGitHubOff();

    if (legacy) expect(await hook(payload(12))).toMatchObject({ status: 202, created: true });
    const winner = (await threadOf(key))?.id;

    await held.drain(inbox);

    expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:11"]);
    expect(await inboxKeysOf(inbox, "pending:")).toEqual([]);

    const thread = await threadOf(key);
    expect(thread).toMatchObject({
      id: legacy ? winner : expect.any(Number),
      events: { "11": expect.any(Number) },
    });
    expect(thread?.publicId).toBeUndefined();
    expect(await ownerKeysUnder("home:")).toEqual([]);
    expect(await ownerKeysUnder(`create-open-github:${key}:`)).toEqual([]);
  },
);

it("keeps the creation refusal warning for a failed inbox creation", async () => {
  await switchGitHubOn();
  const held = holdAlarm();
  const key = threadKey();
  const inbox = inboxOf(key);
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(Agent.prototype, "begin").mockResolvedValueOnce({ error: "The session was not ready." });

  expect(await inbox.accept(key, comment(11))).toMatchObject({ accepted: true });
  await held.drain(inbox);

  expect(warnings).toHaveBeenCalledWith("github_inbox_create_refused", {
    event: "github_inbox_create_refused",
    error: "The session was not ready.",
  });
  expect(warnings).not.toHaveBeenCalledWith("github_inbox_host_refused", expect.anything());
  expect(await inbox.pending(key, "11")).toEqual({ pending: true });
});

it("keeps the creation failure warning for an exception during inbox creation", async () => {
  await switchGitHubOn();
  const held = holdAlarm();
  const key = threadKey();
  const inbox = inboxOf(key);
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(Agent.prototype, "begin").mockRejectedValueOnce(new Error("The setup did not finish."));

  expect(await inbox.accept(key, comment(11))).toMatchObject({ accepted: true });
  await held.drain(inbox);

  expect(warnings).toHaveBeenCalledWith("github_inbox_create_failed", {
    event: "github_inbox_create_failed",
    name: "Error",
    message: "The setup did not finish.",
  });
  expect(warnings).not.toHaveBeenCalledWith("github_inbox_host_failed", expect.anything());
  expect(await inbox.pending(key, "11")).toEqual({ pending: true });
});

it("warns about an inbox thread mismatch outside the storage transaction", async () => {
  holdAlarm();
  const named = threadKey(8);
  const expected = threadKey(7);
  const inbox = inboxOf(expected);
  expect(await inbox.accept(expected, comment(11, 7))).toMatchObject({ accepted: true });

  const active: boolean[] = [];
  await runInDurableObject(inbox, async (_, state) => {
    const storage = state.storage;
    const transaction = storage.transaction.bind(storage);
    let inTransaction = false;
    vi.spyOn(console, "warn").mockImplementation((event) => {
      if (event === "github_inbox_thread_mismatch") active.push(inTransaction);
    });
    storage.transaction = async (closure) => {
      inTransaction = true;

      try {
        return await transaction(closure);
      } finally {
        inTransaction = false;
      }
    };
  });

  expect(await inbox.accept(named, comment(12, 8))).toEqual({
    error: "This inbox belongs to another thread.",
  });
  expect(active).toEqual([false]);
  expect(await inboxKeysOf(inbox, "seen:")).toEqual(["seen:11"]);
});

it("resumes the same creation if a claimed session has not begun", async () => {
  await switchGitHubOn();
  const held = holdAlarm();
  const key = threadKey();
  const inbox = inboxOf(key);
  vi.spyOn(Agent.prototype, "begin").mockResolvedValueOnce({ error: "The session was not ready." });

  expect(await inbox.accept(key, comment(11))).toMatchObject({ accepted: true });
  await held.drain(inbox);

  const publicId = await hostedSession(key);
  expect(await tasksOf(publicId)).toEqual([]);
  expect(await ownerKeysUnder(`create-open-github:${key}:`)).toHaveLength(1);

  await switchGitHubOff();
  await held.drain(inbox);

  expect(await hostedSession(key)).toBe(publicId);
  expect(await tasksOf(publicId)).toHaveLength(1);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:11"]);
  expect(await inboxKeysOf(inbox, "pending:")).toEqual([]);
  await expectDeliveredOnce(publicId, comment(11));
});
