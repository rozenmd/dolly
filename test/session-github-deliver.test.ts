import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { mockFetch } from "./titles";
import { sessionObjectNameOf } from "./session-id";
import { mintObjectSessionId } from "../src/session-id";
import type { PublicSessionId } from "../src/session-id";
import {
  GitHubDeliveries,
  GitHubThreads,
  GITHUB_DELIVERY_KEYS_MAX,
  githubThreadKey,
} from "../src/github-inbox";
import { GitHubInbox, githubInboxName } from "../src/github-inbox-object";
import { deliveryKey, type GitHubDelivery } from "../src/github-webhook";

/**
 * The session object's half of a GitHub delivery (`Agent.githubDeliver` and
 * `Agent.githubDeliveryLive`): the task that runs a delivery in the object hosting the session, the
 * record that answers a redelivery with that same task, and the liveness read `owner` makes before
 * it lets the next review of a pull request run.
 *
 * What these tests prove, through the real objects and the real storage: an object that has not
 * adopted its session answers "not yet" and writes nothing (the creation window); a delivery starts
 * one task, created in the same commit as its record, and a duplicate answers that task instead of
 * starting a second; the record keeps the newest `GITHUB_DELIVERY_KEYS_MAX` keys; and liveness is
 * read from the task's own state (a delivery this object has no record of is not live).
 *
 * Real Durable Objects and real storage throughout. The fake provider is installed and unused: these
 * tests read the record and the task right after the call, before any turn could run, and no GitHub
 * call is made by the assertions.
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const MODEL = "gpt-6-luna";

/** A `/dolly` comment's delivery: one thread per pull request, shared by its comments. */
function comment(commentId = 11): GitHubDelivery {
  return {
    installationId: 1,
    repository: "octo/app",
    number: 7,
    commentId,
    sender: "octo-owner",
    content: "/dolly make the tests pass",
  };
}

/** An automatic review of another pull request: a delivery of its own thread, not `comment`'s. */
function review(sha: string, number = 8): GitHubDelivery {
  return {
    kind: "review",
    installationId: 1,
    repository: "octo/app",
    number,
    sha,
    sender: "octo-owner",
  };
}

const owner = () => env.AGENT.getByName("owner");

/** The switch this change is gated by, on and alone. */
async function switchGitHubOn() {
  await owner().setSessionObjects(false, undefined, { github: true });
}

/** The credential the fake provider's model needs, in `owner` (its only holder). */
async function connectOpenAI() {
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 30 * 86_400_000,
    });
  });
}

/** One session through the real creation path: the object hosting it, and its public id. */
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

/** The delivery record this object keeps. */
function deliveriesOf(publicId: PublicSessionId) {
  return runInDurableObject(env.AGENT.getByName(sessionObjectNameOf(publicId)), (agent) =>
    agent["harness"]
      .snapshot(GitHubDeliveries, BACKGROUND_CONTEXT)
      .then((state) => state?.deliveries),
  );
}

beforeEach(async () => {
  await reset();
  await connectOpenAI();
  mockFetch(async () => new Response("{}", { headers: { "Content-Type": "application/json" } }));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("answers not yet, and writes nothing, before its session is adopted", async () => {
  const publicId = mintObjectSessionId();
  const stub = env.AGENT.getByName(sessionObjectNameOf(publicId));

  // The creation window: `owner` has written the thread's record before this object has adopted its
  // session, so the delivery arrives here first. Nothing is started and nothing is recorded; `owner`
  // asks again.
  const before = await runInDurableObject(stub, async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);

  expect(await stub.githubDeliver(comment(11))).toEqual({ notYet: true });
  expect(await deliveriesOf(publicId)).toBeUndefined();
  // No task, no record: the object's own storage is exactly what it was.
  expect(
    await runInDurableObject(stub, async (_, state) => [...(await state.storage.list()).keys()]),
  ).toEqual(before);
  expect(await stub.githubDeliveryLive(deliveryKey(comment(11)))).toEqual({ live: false });
});

it("answers not yet until its session is begun, not merely adopted", async () => {
  const delivery = comment(11);
  const publicId = mintObjectSessionId();
  const stub = env.AGENT.getByName(sessionObjectNameOf(publicId));
  const spawnKey = "create-open-github:github:octo/app#7:comment:11";

  expect(await stub.adopt({ publicId, spawnKey, model: MODEL, kind: "github" })).toMatchObject({
    publicId,
  });

  // Adopted but not begun - the state a creation leaves when its `begin` failed - has the
  // conversation and nothing else: the checkout and a review's allowlist come from `begin`, so the
  // delivery waits for the repair instead of starting a turn without them.
  expect(await stub.githubDeliver(delivery)).toEqual({ notYet: true });
  expect(await deliveriesOf(publicId)).toBeUndefined();

  expect(await stub.begin({ kind: "github", spawnKey, config: {} })).not.toHaveProperty("error");

  // Begun setups its checkout and tools, and `published` is what says the session is ready: the
  // creation publishes before it drains anything.
  expect(await stub.published()).not.toHaveProperty("error");

  expect(await stub.githubDeliver(delivery)).toEqual({ task: expect.any(String) });
});

it("accepts the delivery of the thread its creation recorded", async () => {
  const delivery = comment(11);
  const publicId = await created(delivery);
  const stub = env.AGENT.getByName(sessionObjectNameOf(publicId));

  // The thread `owner` created the session for is in the adoption record, written in the same commit
  // as the conversation and read back at every start.
  expect(
    await runInDurableObject(
      stub,
      async (_, state) =>
        (await state.storage.get<{ thread?: string }>("session-home:adopted"))?.thread,
    ),
  ).toBe(githubThreadKey(delivery));

  expect(await stub.githubDeliver(delivery)).toEqual({ task: expect.any(String) });
});

it("refuses another thread's delivery, starting nothing, and its inbox keeps it pending", async () => {
  const publicId = await created(comment(11));
  const stub = env.AGENT.getByName(sessionObjectNameOf(publicId));

  // A review of another pull request whose thread record names this session: the rewrite the check
  // exists for. `owner` hands the delivery to this object, and this object does not host the thread.
  const other = review("a".repeat(40));
  const thread = githubThreadKey(other);

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);

      state.threads[thread] = { publicId, events: {}, at: Date.now() };
    }, BACKGROUND_CONTEXT),
  );

  // Through the real inbox, which is where a delivery reaches an object: refused, so nothing is
  // started and nothing recorded, and the delivery stays pending - taken only by an object that
  // delivers it - so the record can be repaired without losing it.
  const inbox = env.GITHUB_INBOX.getByName(githubInboxName(thread));
  const real = GitHubInbox.prototype.alarm;

  // The alarm is held so the drain runs on purpose, once, on this delivery.
  vi.spyOn(GitHubInbox.prototype, "alarm").mockResolvedValue(undefined);

  await inbox.accept(thread, other);
  await runInDurableObject(inbox, (object) => real.call(object));

  expect(await deliveriesOf(publicId)).toBeUndefined();
  expect(await inbox.pending(thread, deliveryKey(other))).toEqual({ pending: true });

  // The object's own answer, asked directly.
  expect(await stub.githubDeliver(other)).toEqual({ error: expect.any(String) });
});

it("accepts any thread's delivery for a session adopted before the thread was recorded", async () => {
  const publicId = mintObjectSessionId();
  const stub = env.AGENT.getByName(sessionObjectNameOf(publicId));
  const spawnKey = "create-open-github:github:octo/app#7:comment:11";

  // An `owner` built before the thread travelled: the same adoption call with no thread in it. The
  // rolling deploy leaves such sessions without the record until they are replaced, and they take
  // every delivery as they did before.
  expect(await stub.adopt({ publicId, spawnKey, model: MODEL, kind: "github" })).toMatchObject({
    publicId,
  });
  expect(await stub.begin({ kind: "github", spawnKey, config: {} })).not.toHaveProperty("error");
  expect(await stub.published()).not.toHaveProperty("error");

  expect(await stub.githubDeliver(review("b".repeat(40)))).toEqual({
    task: expect.any(String),
  });
});

it("starts one task per delivery, and answers a duplicate with the task it already started", async () => {
  const delivery = comment(11);
  const publicId = await created(delivery);
  const stub = env.AGENT.getByName(sessionObjectNameOf(publicId));

  const first = await stub.githubDeliver(delivery);

  expect(first).toEqual({ task: expect.any(String) });

  // The same delivery again — a GitHub redelivery, or a call whose answer was lost: the task that
  // already runs it, not a second turn.
  expect(await stub.githubDeliver(delivery)).toEqual(first);

  // Another comment of the same thread is its own delivery, and its own task.
  const next = await stub.githubDeliver(comment(12));

  expect(next).toEqual({ task: expect.any(String) });
  expect("task" in next && "task" in first ? next.task : "").not.toBe(
    "task" in first ? first.task : "",
  );

  const record = await deliveriesOf(publicId);

  expect(Object.keys(record ?? {})).toEqual([deliveryKey(delivery), deliveryKey(comment(12))]);
  expect(record?.[deliveryKey(delivery)]?.task).toBe(Number("task" in first ? first.task : "0"));
});

it("keeps the newest deliveries, and reads liveness from the delivery's own task", async () => {
  const delivery = comment(11);
  const publicId = await created(delivery);
  const stub = env.AGENT.getByName(sessionObjectNameOf(publicId));

  // A record full of older deliveries: the one this call takes is kept, the oldest dropped.
  await stub.githubDeliver(delivery);

  await runInDurableObject(stub, (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubDeliveries);

      // Entries OLDER than the reply window: only the bounded count applies to them.
      for (let i = 0; i < GITHUB_DELIVERY_KEYS_MAX + 8; i += 1)
        state.deliveries[`old:${i}`] = {
          task: state.deliveries[deliveryKey(delivery)]!.task,
          at: i,
        };
    }, BACKGROUND_CONTEXT),
  );

  expect(await stub.githubDeliver(comment(12))).toEqual({ task: expect.any(String) });

  const record = await deliveriesOf(publicId);

  // Everything younger than the reply window, plus at most `GITHUB_DELIVERY_KEYS_MAX` older keys.
  expect(Object.keys(record ?? {})).toHaveLength(GITHUB_DELIVERY_KEYS_MAX + 2);
  expect(record?.[deliveryKey(comment(12))]).toBeDefined();
  expect(record?.["old:0"]).toBeUndefined();
  expect(record?.[`old:${GITHUB_DELIVERY_KEYS_MAX + 7}`]).toBeDefined();

  // Live is the task's own state: the delivery just taken is pending, so it is live; a key this
  // object has no record of is not live at all.
  expect(await stub.githubDeliveryLive(deliveryKey(comment(12)))).toEqual({ live: true });
  expect(await stub.githubDeliveryLive("review:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toEqual({
    live: false,
  });
});
