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

/**
 * The GitHub inbox object (`src/github-inbox-object.ts`): one Durable Object per thread, the durable
 * acceptance point for that thread's webhook deliveries.
 *
 * What these tests prove, through the real `owner`, the real inbox object, the real session object
 * and real storage:
 *
 * - `owner` answers GitHub 202 only once the inbox holds the delivery (`pending` + the for-ever
 *   `seen`), and answers a failure when it could not store it;
 * - a redelivery - of any age, including one whose answer was lost and one whose session has
 *   forgotten the key - is a duplicate that starts no second task;
 * - the alarm drains oldest first, never drops a delivery, keeps it through every kind of failure
 *   (an unbegun session, an unreachable or erroring object, an unreadable answer, a creation that
 *   dies) with a backoff, and finishes it exactly once when the far side answers;
 * - an accepted delivery survives a disarmed alarm and the `github` switch being turned off under a
 *   thread already hosted in its own object;
 * - `owner` writes nothing per delivery on this path, and the inbox's storage never holds the
 *   webhook secret or an installation token.
 *
 * GitHub and the model provider are mocked; every Durable Object, every commit and every alarm is
 * real. The alarm is held deliberately in most tests (`holdAlarm`) so the state between acceptance
 * and the drain can be read at all: the real handler is then run on purpose. Two tests leave it
 * alone, because the platform arming it is what they prove.
 */

const secret = "test-webhook-secret-at-least-32-characters";

/** The installation token the mock hands out: the inbox's storage must never hold it. */
const installationToken = "private-installation-token-in-the-inbox-scan";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** An OpenAI catalogue model, so a session created here is one this build knows. */
const MODEL = "gpt-6-luna";

const REPOSITORY = "octo/dolly";

/**
 * The name of the task a delivery runs in an object (`Agent.sessionGithubTask`): the one kind the
 * inbox's hand-over starts, so counting these counts deliveries and nothing else a session does.
 */
const DELIVERY_TASK = "app.github-delivery-object";

/**
 * `src/github-inbox-object.ts`'s drain shape: `PENDING_PER_DRAIN` keys per page, and `PENDING_PER_DRAIN`
 * pages one run takes (`PAGES_PER_DRAIN`). A run pages past what it cannot read, so these two are what
 * bound how far one run can look.
 */
const DRAIN_PAGE = 10;
const DRAIN_PAGES = 5;

/** A `/dolly` comment's delivery: one thread per pull request, shared by its comments. */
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

/** The thread key a comment's deliveries belong to: one per pull request. */
const threadKey = (number = 7) => githubThreadKey(comment(11, number));

/** The one webhook body these tests send, whose signature the real verification checks. */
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

/** One inbox object's own storage keys. */
function inboxKeys(stub: DurableObjectStub<GitHubInbox>) {
  return runInDurableObject(stub, async (_, state) => [...(await state.storage.list()).keys()]);
}

/** The keys of one kind the inbox holds: `pending:` before the drain, `taken:` after it. */
async function inboxKeysOf(stub: DurableObjectStub<GitHubInbox>, prefix: string) {
  return (await inboxKeys(stub)).filter((key) => key.startsWith(prefix));
}

/** Every key and value the inbox holds, as the secret scan reads them. */
function inboxEntries(stub: DurableObjectStub<GitHubInbox>) {
  return runInDurableObject(stub, async (_, state) => [...(await state.storage.list()).entries()]);
}

/** One value in the inbox's own storage. */
function inboxValue<T>(stub: DurableObjectStub<GitHubInbox>, key: string) {
  return runInDurableObject(stub, (_, state) => state.storage.get<T>(key));
}

/** The alarm, held: automatic dispatch becomes a no-op, and the real handler runs on purpose. */
function holdAlarm() {
  const real = GitHubInbox.prototype.alarm;

  vi.spyOn(GitHubInbox.prototype, "alarm").mockResolvedValue(undefined);

  return {
    /** The real drain, run once: what the held alarm would have run. */
    drain: (stub: DurableObjectStub<GitHubInbox>) =>
      runInDurableObject(stub, (inbox) => real.call(inbox)),
  };
}

/** The deliveries one session object was handed, in the order the inbox handed them over. */
function recordDeliveries() {
  const original = Agent.prototype.githubDeliver;
  /** The deliveries the object started a task for, in the order it started them. */
  const order: string[] = [];
  /** Every call it made, including the ones a session refused: the creation window's `notYet`. */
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

/** `owner`'s thread records. */
function threadsOf() {
  return runInDurableObject(owner(), (agent) =>
    agent["harness"].snapshot(GitHubThreads, BACKGROUND_CONTEXT),
  );
}

/** One thread's record in `owner`. */
async function threadOf(key: string) {
  return (await threadsOf())?.threads[key];
}

/** The session `owner`'s record names for a thread, or a failure naming what it holds instead. */
async function hostedSession(key: string): Promise<PublicSessionId> {
  const publicId = parsePublicId((await threadOf(key))?.publicId ?? "");

  if (publicId === undefined) throw new Error(`the thread \`${key}\` names no session`);

  return publicId;
}

/** The deliveries one session object has taken (`GitHubDeliveries`). */
function deliveriesOf(publicId: PublicSessionId) {
  return runInDurableObject(session(publicId), (agent) =>
    agent["harness"]
      .snapshot(GitHubDeliveries, BACKGROUND_CONTEXT)
      .then((state) => state?.deliveries),
  );
}

/** Every delivery task one session object has started, in id order. */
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

/** The conversations one object hosts: a creation started exactly one. */
function conversationsOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const page = await agent["harness"].commit(
      (tx) => tx.scanConversations({}, 10),
      BACKGROUND_CONTEXT,
    );

    return page.items.map((record) => String(record.id));
  });
}

/** Every key `owner` holds under a prefix: what a per-delivery write would leave behind. */
function ownerKeysUnder(prefix: string) {
  return runInDurableObject(owner(), async (_, state) => [
    ...(await state.storage.list({ prefix })).keys(),
  ]);
}

/** The switch this change is gated by, on and alone: every other switch stays off. */
async function switchGitHubOn() {
  await owner().setSessionObjects(false, undefined, { github: true });
}

/** The switch off again, with every kind of object-hosted session off. */
async function switchGitHubOff() {
  await owner().setSessionObjects(false, undefined, {});
}

/** The credential the fake provider's model needs, in `owner` (its only holder). */
async function connectOpenAI() {
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh-secret",
      // Outlives the test, so no OAuth refresh (which would need a write) is attempted.
      expires: Date.now() + 30 * 86_400_000,
    });
  });
}

/** The GitHub App, its webhook profile, its account and a connected model, for a real webhook. */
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

/** The GitHub hosts a webhook, a delivery's turn and its reaction read. */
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

    // A delivery's reply lists the thread's comments before it posts its own: the list is a JSON
    // array (the reply decodes it), the post only needs a 2xx.
    if (/^\/repos\/[^/]+\/[^/]+\/issues\/\d+\/comments$/.test(parsed.pathname))
      return (init?.method ?? "GET") === "GET" ? Response.json([]) : Response.json({ id: 1 });

    return Response.json({});
  });
}

/** The signature GitHub sends: HMAC-SHA256 over the raw body, with the webhook's own secret. */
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

/** One real webhook into `owner`, exactly as the ingress entrypoint sends it. */
async function hook(value: Json, event = "issue_comment") {
  const body = JSON.stringify(value);
  const bytes = new TextEncoder().encode(body);

  // SAFETY: `TextEncoder` always owns an `ArrayBuffer` (never a `SharedArrayBuffer`), and the RPC
  // takes the raw bytes the signature is checked over.
  return await owner().githubWebhook(bytes.buffer as ArrayBuffer, await signature(body), event);
}

/** One session through the real creation path, which also records it as the thread's. */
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

  // Nothing stored yet: no webhook has been sent.
  expect(await inboxKeys(inbox)).toEqual([]);

  expect((await hook(payload(11))).status).toBe(202);

  // The 202 comes back with the delivery already on disk: the pending entry the alarm drains, the
  // for-ever `seen` key that answers a redelivery, and the thread the inbox belongs to. Nothing to
  // lose at that point, and a 202 GitHub got is a delivery that runs.
  expect(await inboxKeys(inbox)).toEqual([
    "inbox:thread",
    expect.stringMatching(/^pending:\d{15}:11$/),
    "seen:11",
  ]);

  // A delivery the inbox cannot store is never acknowledged: `accept` throws, the webhook answer is
  // not a 2xx, and nothing was recorded as seen, so GitHub's own redelivery can still store it.
  const accept = vi
    .spyOn(GitHubInbox.prototype, "accept")
    .mockRejectedValueOnce(new Error("the inbox could not commit"));

  expect((await hook(payload(12))).status).toBe(503);

  const keys = await inboxKeys(inbox);

  expect(keys).not.toContain("seen:12");
  expect(keys.filter((key) => key.endsWith(":12"))).toEqual([]);

  accept.mockRestore();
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

  // The 202 this first delivery gets never reaches GitHub: the sender sends the same delivery again.
  expect((await hook(payload(11))).status).toBe(202);

  const first = await inboxKeys(inbox);

  expect(first.filter((key) => key.startsWith("pending:"))).toHaveLength(1);

  expect((await hook(payload(11))).status).toBe(202);
  expect(await inboxKeys(inbox)).toEqual(first);
  expect(duplicates).toEqual([false, true]);

  // One drain, one hand-over, one task: the delivery the sender could not confirm ran once.
  await held.drain(inbox);

  expect(order).toEqual(["11"]);

  const publicId = await hostedSession(threadKey());

  expect(await tasksOf(publicId)).toHaveLength(1);
  expect(Object.keys((await deliveriesOf(publicId)) ?? {})).toEqual(["11"]);
  expect(await inboxKeysOf(inbox, "pending:")).toEqual([]);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:11"]);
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

  // The session's own reply cache no longer holds the key (a later build's pruning, a reset of its
  // own record). The inbox's for-ever `seen` is what still knows the delivery was taken.
  await runInDurableObject(session(publicId), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubDeliveries);

      state.deliveries = {};
    }, BACKGROUND_CONTEXT),
  );

  const settled = await inboxKeys(inbox);

  expect((await hook(payload(11))).status).toBe(202);
  // Nothing new stored: no second pending entry, no second hand-over, no second task.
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

  // One task per delivery, and each recorded: none was dropped and none ran twice.
  expect(await tasksOf(publicId)).toHaveLength(3);
  expect(Object.keys((await deliveriesOf(publicId)) ?? {})).toEqual(["101", "102", "103"]);
  expect(await inboxKeysOf(inbox, "pending:")).toEqual([]);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:101", "taken:102", "taken:103"]);
  // One session for the thread, created by the first delivery's drain.
  expect(await conversationsOf(sessionObjectNameOf(publicId))).toHaveLength(1);
}, 60_000);

it("keeps deliveries accepted while the session is not begun, then delivers each once, in order", async () => {
  await switchGitHubOn();

  const held = holdAlarm();
  const inbox = inboxOf(threadKey());
  const { order, attempts } = recordDeliveries();
  const publicId = mintObjectSessionId();
  const spawnKey = `create-open-github:${threadKey()}:comment:101`;

  // The creation window: `owner`'s record names the session, but its object has adopted and begun
  // nothing, so `githubDeliver` answers `notYet` and starts nothing.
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

  // The delivery was handed to the object, which answered `notYet` and started nothing.
  expect(attempts).toEqual(["101"]);
  expect(order).toEqual([]);
  expect(await tasksOf(publicId)).toEqual([]);
  expect(await inboxKeysOf(inbox, "pending:")).toHaveLength(2);

  // The creation finishes (adopt, begin, publish), and the retry delivers both, once each, in the
  // order they arrived.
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

  /** One failing drain: the delivery stays, nothing starts, and the alarm is armed further out. */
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
    // Backoff, and an alarm to run it: 5 s doubling, jittered by up to a fifth either way.
    expect(drain.attempts).toBe(runs.length + 1);
    // The jitter is ±20%, and `nextAt` is stamped a moment before this read: compare with a margin.
    expect(drain.nextAt - now).toBeGreaterThan(0.8 * waiting - 5);
    expect(drain.nextAt - now).toBeLessThan(1.2 * waiting + 5);
    // Armed for that moment: `alarm` stamps `nextAt` and then arms with its own `Date.now()`, so the
    // two can differ by a millisecond or two.
    expect(alarm).toBeGreaterThan(now);
    expect(Math.abs((alarm ?? 0) - drain.nextAt)).toBeLessThan(100);

    runs.push(drain.attempts);
  };

  // An older object without the method at all: the measured runtime's own words.
  await stuck(() =>
    delver.mockRejectedValueOnce(
      new TypeError('The RPC receiver does not implement "githubDeliver".'),
    ),
  );
  // An object that cannot be reached at all.
  await stuck(() => delver.mockRejectedValueOnce(new Error("the session object is unreachable")));
  // An object that answers a refusal this build reads.
  await stuck(() => delver.mockResolvedValueOnce({ error: "The session is shutting down" }));
  // An answer in a shape this build cannot read (`task` is not a string): what an object of another
  // build could answer, and the inbox must retry rather than trust.
  // SAFETY: the RPC boundary carries whatever the object on the other side answered; this is that
  // value's shape, and the test asserts the inbox refuses it.
  await stuck(() => delver.mockResolvedValueOnce({ task: 7 } as never));

  // With the object answering, the retry delivers the same delivery, once, and clears the pending
  // entry; the backoff is no longer armed past it.
  delver.mockRestore();

  await held.drain(inbox);

  // One hand-over, recorded once, and one task: every failure above kept the delivery instead of
  // dropping or duplicating it.
  expect(Object.keys((await deliveriesOf(publicId)) ?? {})).toEqual(["13"]);
  expect(await tasksOf(publicId)).toHaveLength(1);
  expect(await inboxKeysOf(inbox, "pending:")).toEqual([]);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:13"]);
  // A run that took everything answers "drained" at once: the bookkeeping and the backoff are gone
  // without another alarm.
  expect(await inboxValue(inbox, "inbox:drain")).toBeUndefined();
}, 90_000);

it("loses nothing and creates one session when a creation step dies, and delivers once", async () => {
  await switchGitHubOn();

  const held = holdAlarm();
  const { order } = recordDeliveries();

  // (1) `owner` cannot answer where the thread lives: nothing is created and the delivery stays.
  const host = inboxOf(threadKey(7));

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

  // (2) `owner` cannot create the thread's session: the pending delivery stays, and the retry
  // creates exactly one session and delivers once.
  const create = inboxOf(threadKey(8));

  const createSpy = vi
    .spyOn(Agent.prototype, "githubCreateFor")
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

  // (3) The creation succeeds and its answer is lost: the drain keeps the delivery, and the retry
  // finds the session the lost creation made instead of making a second one.
  const lost = inboxOf(threadKey(9));
  const originalCreate = Agent.prototype.githubCreateFor;
  const made: string[] = [];

  const lostSpy = vi
    .spyOn(Agent.prototype, "githubCreateFor")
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

  // The creation landed: the record names it, and no claim marker is left open behind it.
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

  // One alarm run takes 10 and re-arms itself; the deliveries after the tenth are not dropped.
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

  // Accepted and disarmed in one go: what a crash between the commit and the arm leaves behind.
  await runInDurableObject(inbox, async (object, state) => {
    expect(await object.accept(threadKey(), comment(101))).toEqual({
      accepted: true,
      duplicate: false,
    });

    await state.storage.deleteAlarm();
  });

  expect(await runInDurableObject(inbox, (_, state) => state.storage.getAlarm())).toBeNull();
  // No alarm, no drain: the delivery waits in the inbox and nothing was created.
  expect(await runDurableObjectAlarm(inbox)).toBe(false);
  expect(await threadOf(threadKey())).toBeUndefined();

  // The next accept arms the alarm, and the delivery that waited goes first.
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

// The drain takes one page (`PENDING_PER_DRAIN`) and skips the records it cannot read for the whole
// run (`src/github-inbox-object.ts`, `drain()`), so an unreadable record is left alone instead of
// being re-read in place of the delivery behind it.
it("logs an unreadable pending record once, leaves it as it is, and still delivers the rest", async () => {
  await switchGitHubOn();

  const held = holdAlarm();
  const inbox = inboxOf(threadKey());
  const { order } = recordDeliveries();
  const junkKey = "pending:000000000000001:junk";
  const newerKey = "pending:000000000000002:newer";
  // One value this build cannot read at all, and one in a shape a newer build could have written.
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

  // Both unreadable records are still there, byte for byte, and each was logged once.
  expect(await inboxValue(inbox, junkKey)).toEqual(junk);
  expect(await inboxValue(inbox, newerKey)).toEqual(newer);

  const logged = warnings.mock.calls.filter((call) => call[0] === "github_inbox_unreadable");

  expect(logged).toHaveLength(2);

  // The delivery that arrived after them was still taken, and only it.
  expect(order).toEqual(["103"]);

  const publicId = await hostedSession(threadKey());

  expect(await tasksOf(publicId)).toHaveLength(1);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:103"]);
  expect(await inboxKeysOf(inbox, "pending:")).toEqual([junkKey, newerKey]);
}, 90_000);

// FAULT in this branch's `src/` (reported to the owner of `src/`, not fixed here): the drain takes
// ONE page of `PENDING_PER_DRAIN` records (`src/github-inbox-object.ts:311-314`, `limit:
// PENDING_PER_DRAIN`) and skips the unreadable ones for the run (`:327-336`), but it never lists
// PAST them. A page that is entirely unreadable records is therefore the same page on every run:
// they are never deleted, so the deliveries sorted behind a full page of them are never listed at
// all, and the thread is wedged exactly as before for anything behind that page. The test asserts
// the documented behaviour - every unreadable record left alone and logged once, and the readable
// delivery behind a full page still taken, in this run or a later one - so it passes once the drain
// pages past what it cannot read (a cursor/`startAfter` over the skipped keys).
it("delivers the delivery behind a full page of unreadable pending records", async () => {
  await switchGitHubOn();

  const held = holdAlarm();
  const inbox = inboxOf(threadKey());
  const { order } = recordDeliveries();

  // A full page of records this build cannot read, plus one, all older than the delivery behind them.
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

  // Several runs: "in this run or a later one" is the claim, and a later run is where a page-sized
  // skip would pay off.
  await held.drain(inbox);
  await held.drain(inbox);
  await held.drain(inbox);

  // Every unreadable record is still there, byte for byte.
  for (const key of unreadable) expect(await inboxValue(inbox, key)).toEqual(junk);

  // The delivery behind them is taken, once, by the run that finally reaches it.
  expect(order).toEqual(["103"]);

  const publicId = await hostedSession(threadKey());

  expect(await tasksOf(publicId)).toHaveLength(1);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:103"]);

  // Each unreadable record is logged once, not once per run.
  const logged = warnings.mock.calls.filter((call) => call[0] === "github_inbox_unreadable");

  expect(logged).toHaveLength(unreadable.length);
}, 90_000);

// A run looks at most `PAGES_PER_DRAIN` pages (`src/github-inbox-object.ts`, `drain()`), so a run that
// finds nothing readable keeps its resume point in `inbox:drain` and the next run starts past it: more
// unreadable records than one run can look at still do not hide the delivery behind them.
it("delivers the delivery behind more unreadable records than one run can page past", async () => {
  await switchGitHubOn();

  const held = holdAlarm();
  const inbox = inboxOf(threadKey());
  const { order } = recordDeliveries();

  // More unreadable records than one run can look at: five full pages, plus one.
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

  // One run looks at five pages; the delivery sits behind all of them, so a later run has to resume
  // past what the previous one already looked at.
  await held.drain(inbox);
  await held.drain(inbox);
  await held.drain(inbox);

  // Every unreadable record is still there, byte for byte.
  for (const key of unreadable) expect(await inboxValue(inbox, key)).toEqual(junk);

  // The delivery behind them is taken, once, by whichever run finally reaches it.
  expect(order).toEqual(["103"]);

  const publicId = await hostedSession(threadKey());

  expect(await tasksOf(publicId)).toHaveLength(1);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:103"]);

  // Each unreadable record is logged once, not once per run.
  const logged = warnings.mock.calls.filter((call) => call[0] === "github_inbox_unreadable");

  expect(logged).toHaveLength(unreadable.length);
}, 120_000);

it("delivers a delivery whose key sorts before the cursor once a run pages past the end", async () => {
  await switchGitHubOn();

  const held = holdAlarm();
  const inbox = inboxOf(threadKey());
  const { order } = recordDeliveries();

  // The same full bound of unreadable records, plus one, in front of a delivery that is taken once
  // the cursor has been moved past all of them.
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

  // Two runs: one walks the first five pages, the next starts past them and takes the delivery.
  await held.drain(inbox);
  await held.drain(inbox);

  expect(order).toEqual(["103"]);
  // The resume point is the key the run resolved last: the delivery it took.
  expect(await cursorOf()).toMatch(/^pending:\d{15}:103$/);

  // A delivery whose key sorts BEFORE that cursor: accepted with the clock a minute back, which is
  // the same shape a delivery written before the cursor existed has.
  vi.useFakeTimers({ now: Date.now() - 60_000, toFake: ["Date"] });

  expect(await inbox.accept(threadKey(), comment(104))).toEqual({
    accepted: true,
    duplicate: false,
  });

  vi.useRealTimers();

  // One run starts past the cursor, reaches the end of the list, and lets the cursor go with it: a
  // delivery that sorts before it can never be skipped for ever.
  await held.drain(inbox);

  expect(await cursorOf()).toBeUndefined();
  expect(order).toEqual(["103"]);

  // From the first page again, the walk reaches the delivery that waited in front of the cursor and
  // takes it, exactly once.
  await held.drain(inbox);
  await held.drain(inbox);

  expect(order).toEqual(["103", "104"]);

  const publicId = await hostedSession(threadKey());

  expect(await tasksOf(publicId)).toHaveLength(2);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:103", "taken:104"]);

  // Every unreadable record is still there, byte for byte...
  for (const key of unreadable) expect(await inboxValue(inbox, key)).toEqual(junk);

  // ...and each was logged once across all five runs.
  const logged = warnings.mock.calls.filter((call) => call[0] === "github_inbox_unreadable");

  expect(logged).toHaveLength(unreadable.length);
}, 120_000);

it("goes through the inbox with the switch off, for a thread already hosted in its own object", async () => {
  await switchGitHubOn();

  const inbox = inboxOf(threadKey());

  expect((await hook(payload(11))).status).toBe(202);

  await expect
    .poll(async () => (await inboxKeysOf(inbox, "pending:")).length, { timeout: 25_000 })
    .toBe(0);

  const publicId = await hostedSession(threadKey());

  expect(await tasksOf(publicId)).toHaveLength(1);

  // The switch off again: it decides where a NEW thread's session starts, never where an existing
  // one answers.
  await switchGitHubOff();

  expect((await hook(payload(12))).status).toBe(202);

  await expect
    .poll(async () => (await inboxKeysOf(inbox, "pending:")).length, { timeout: 25_000 })
    .toBe(0);

  expect(Object.keys((await deliveriesOf(publicId)) ?? {})).toEqual(["11", "12"]);
  expect(await tasksOf(publicId)).toHaveLength(2);
  expect(await hostedSession(threadKey())).toBe(publicId);
}, 90_000);

it("writes zero keys in owner per delivery on this path", async () => {
  await switchGitHubOn();

  const held = holdAlarm();
  const inbox = inboxOf(threadKey());
  const publicId = await created(comment(11));
  const record = await threadOf(threadKey());

  const writes = await runInDurableObject(owner(), (_, state) => {
    // The instance, not the prototype: Durable Object storage prototypes are shared by every object
    // in the isolate, so a prototype spy would count the inbox's own writes too.
    const puts = vi.spyOn(state.storage, "put");
    const deletes = vi.spyOn(state.storage, "delete");

    puts.mockClear();
    deletes.mockClear();

    return { puts: () => puts.mock.calls.length, deletes: () => deletes.mock.calls.length };
  });

  // The count is real: a key written here by hand is seen, so a delivery's own write could not hide.
  await runInDurableObject(owner(), (_, state) => state.storage.put("test:control", true));
  await runInDurableObject(owner(), (_, state) => state.storage.delete("test:control"));

  expect(writes.puts()).toBe(1);
  expect(writes.deletes()).toBe(1);

  // The accept: one webhook, stored in the inbox and nowhere else.
  expect((await hook(payload(12))).status).toBe(202);
  expect(writes.puts()).toBe(1);
  expect(writes.deletes()).toBe(1);

  // The drain: `owner` is asked where the thread lives and answers from its own record; the
  // delivery's own bookkeeping is the session object's.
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

  // The credentials were in play: an installation token was minted and spent on a reaction.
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

  // Another thread's delivery in this inbox: refused, and nothing at all is written.
  expect(await inbox.accept(threadKey(8), comment(21, 8))).toEqual({
    error: "This inbox belongs to another thread.",
  });
  expect(await inboxKeys(inbox)).toEqual(stored);

  // And a delivery that belongs to another thread than the one it names: refused before any write.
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

  // The drain commits `taken` and the pending delete as one transaction, so a crash before that
  // commit lands leaves BOTH undone: nothing is half-written, and the retry re-hands the delivery
  // (the session answers the task it already started) instead of starting a second one.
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

  // Neither write landed: the delivery is still pending and is not recorded as taken. The delivery
  // itself was handed over once, so the retry must not start a second task.
  expect(await pending()).toHaveLength(1);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual([]);
  expect(order).toEqual(["12"]);
  expect(await tasksOf(publicId)).toHaveLength(1);

  // The retry hands the same delivery over again -- the commit that would have recorded it as taken
  // never landed -- and the session answers the task it already started, which is why the task
  // count below stays one. A crash between the two writes cannot start a second task.
  await held.drain(inbox);

  expect(await pending()).toEqual([]);
  expect(await inboxKeysOf(inbox, "taken:")).toEqual(["taken:12"]);
  expect(order).toEqual(["12", "12"]);
  expect(await tasksOf(publicId)).toHaveLength(1);

  // A redelivery after the crash is the duplicate the `seen` key makes it: never a second task.
  expect(await inbox.accept(threadKey(), comment(12))).toEqual({
    accepted: true,
    duplicate: true,
  });

  await held.drain(inbox);

  expect(order).toEqual(["12", "12"]);
  expect(await tasksOf(publicId)).toHaveLength(1);
}, 90_000);
