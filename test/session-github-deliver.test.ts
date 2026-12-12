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

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const MODEL = "gpt-6-luna";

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

async function switchGitHubOn() {
  await owner().setSessionObjects(false, undefined, { github: true });
}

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

  const before = await runInDurableObject(stub, async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);

  expect(await stub.githubDeliver(comment(11))).toEqual({ notYet: true });
  expect(await deliveriesOf(publicId)).toBeUndefined();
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

  expect(await stub.githubDeliver(delivery)).toEqual({ notYet: true });
  expect(await deliveriesOf(publicId)).toBeUndefined();

  expect(await stub.begin({ kind: "github", spawnKey, config: {} })).not.toHaveProperty("error");

  expect(await stub.published()).not.toHaveProperty("error");

  expect(await stub.githubDeliver(delivery)).toEqual({ task: expect.any(String) });
});

it("accepts the delivery of the thread its creation recorded", async () => {
  const delivery = comment(11);
  const publicId = await created(delivery);
  const stub = env.AGENT.getByName(sessionObjectNameOf(publicId));

  expect(
    await runInDurableObject(
      stub,
      async (_, state) =>
        (await state.storage.get<{ thread?: string }>("session-home:adopted"))?.thread,
    ),
  ).toBe(githubThreadKey(delivery));

  expect(await stub.githubDeliver(delivery)).toEqual({ task: expect.any(String) });
});

it("refuses another thread's delivery, starting nothing, and blocks it without marking it taken", async () => {
  const publicId = await created(comment(11));
  const stub = env.AGENT.getByName(sessionObjectNameOf(publicId));

  const other = review("a".repeat(40));
  const thread = githubThreadKey(other);

  await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);

      state.threads[thread] = { publicId, events: {}, at: Date.now() };
    }, BACKGROUND_CONTEXT),
  );

  const inbox = env.GITHUB_INBOX.getByName(githubInboxName(thread));
  const real = GitHubInbox.prototype.alarm;

  vi.spyOn(GitHubInbox.prototype, "alarm").mockResolvedValue(undefined);

  await inbox.accept(thread, other);
  await runInDurableObject(inbox, (object) => real.call(object));

  expect(await deliveriesOf(publicId)).toBeUndefined();
  expect(await inbox.pending(thread, deliveryKey(other))).toEqual({
    pending: false,
    blocked: true,
  });

  expect(await stub.githubDeliver(other)).toEqual({ error: expect.any(String), invalid: true });
});

it("accepts any thread's delivery for a session adopted before the thread was recorded", async () => {
  const publicId = mintObjectSessionId();
  const stub = env.AGENT.getByName(sessionObjectNameOf(publicId));
  const spawnKey = "create-open-github:github:octo/app#7:comment:11";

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

  expect(await stub.githubDeliver(delivery)).toEqual(first);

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

  await stub.githubDeliver(delivery);

  await runInDurableObject(stub, (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubDeliveries);

      for (let i = 0; i < GITHUB_DELIVERY_KEYS_MAX + 8; i += 1)
        state.deliveries[`old:${i}`] = {
          task: state.deliveries[deliveryKey(delivery)]!.task,
          at: i,
        };
    }, BACKGROUND_CONTEXT),
  );

  expect(await stub.githubDeliver(comment(12))).toEqual({ task: expect.any(String) });

  const record = await deliveriesOf(publicId);

  expect(Object.keys(record ?? {})).toHaveLength(GITHUB_DELIVERY_KEYS_MAX + 2);
  expect(record?.[deliveryKey(comment(12))]).toBeDefined();
  expect(record?.["old:0"]).toBeUndefined();
  expect(record?.[`old:${GITHUB_DELIVERY_KEYS_MAX + 7}`]).toBeDefined();

  expect(await stub.githubDeliveryLive(deliveryKey(comment(12)))).toEqual({ live: true });
  expect(await stub.githubDeliveryLive("review:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).toEqual({
    live: false,
  });
});
