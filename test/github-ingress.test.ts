import { Harness } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { env } from "cloudflare:workers";
import {
  SELF,
  createExecutionContext,
  runInDurableObject,
  runDurableObjectAlarm,
  abortAllDurableObjects,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { GitHubThreads } from "../src/github-inbox";
import {
  type CiAuthRecord,
  CI_AUTH_KEY,
  CI_AUTH_NAME,
  CI_AUTH_TTL_MS,
  CI_AUTH_REFRESH_AHEAD_MS,
  CI_SUBSCRIPTIONS_KEY,
  MAX_CI_SUBSCRIPTIONS,
  ciRepositoryName,
} from "../src/github-ci";
import { Agent } from "../src/agent";
import { watchTransactionCost } from "./durable-transaction-cost";
import { GitHubInbox, githubInboxName } from "../src/github-inbox-object";
import { REVIEW_INSTRUCTIONS } from "../src/review-instructions";
import { ReviewHandoffs } from "../src/review-handoff";
import { GitHubIngress } from "../src/github-ingress";
import { OperationError } from "../src/operations";
import { ingress } from "../src/ingress";
import type { SavedSession } from "../src/session-contracts";
import { headers, signIn } from "./session";
import { sessionObjectNameOf } from "./session-id";
import { mockFetch } from "./titles";
import { PUBLIC_WRITE_RULE } from "../src/repository-privacy";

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

const payload = {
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

const profile = {
  secret,
  senders: ["trusted"],
  installations: [{ repository: "example/project", id: 7 }],
};

const privateEntry = new GitHubIngress(createExecutionContext(), env);

async function signature(body: string, keySecret = secret) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(keySecret),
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

async function hook<A>(
  value: A,
  event = "issue_comment",
  suppliedSignature?: string,
  entry = privateEntry,
  delivery = crypto.randomUUID(),
) {
  const body = JSON.stringify(value);

  return ingress.request(
    "https://ingress/hooks/github",
    {
      method: "POST",
      headers: {
        "X-GitHub-Event": event,
        "X-Hub-Signature-256": suppliedSignature ?? (await signature(body)),
        "X-GitHub-Delivery": delivery,
      },
      body,
    },
    { INGRESS: entry },
  );
}

type OwnerWebhook = ReturnType<typeof env.AGENT.getByName>["githubWebhook"];

function ownerWebhookAttempts() {
  const invoke = vi.fn(async (call: () => ReturnType<OwnerWebhook>) => await call());

  const getByName = vi.fn((name: string) => {
    const stub = env.AGENT.getByName(name);

    return new Proxy(stub, {
      get: (target, key) =>
        key === "githubWebhook"
          ? (...args: Parameters<OwnerWebhook>) => invoke(() => target.githubWebhook(...args))
          : undefined,
    });
  });

  const entry = new GitHubIngress(createExecutionContext(), {
    ...env,
    AGENT: new Proxy(env.AGENT, {
      get: (_, key) => (key === "getByName" ? getByName : undefined),
    }),
  });

  return { invoke, getByName, entry };
}

const resetMessage = "Durable Object reset because its code was updated.";

const brokenStubError = () =>
  Object.assign(new Error("The call was canceled and the Durable Object was reset."), {
    durableObjectReset: true,
  });

const open = Harness.open;
let harnesses: Harness[] = [];

beforeEach(async () => {
  harnesses = [];
  vi.spyOn(Harness, "open").mockImplementation(async (...args) => {
    const harness = await open(...args);
    harnesses.push(harness);

    return harness;
  });
  await signIn();
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("github:webhook", profile);
    await state.storage.put("github:accounts", ["example", "other"]);
    await state.storage.put("github:connected", {
      app: { id: 42, slug: "dolly-test", pem, owner: { login: "example" } },
    });
    await state.storage.delete("credential:openai");
  });
  mockFetch(async (url) =>
    String(url).includes("/repos/other/")
      ? Response.json({}, { status: 404 })
      : Response.json({ id: 7 }),
  );
});

afterEach(async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async () => {
    await harnesses.at(-1)?.close(BACKGROUND_CONTEXT);
  });
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("exposes only the webhook POST and keeps the ordinary API protected", async () => {
  for (const [path, method] of [
    ["/api/sessions", "POST"],
    ["/api/setup/github/callback", "GET"],
    ["/hooks/github", "GET"],
    ["/other", "POST"],
  ]) {
    expect(
      (await ingress.request(`https://ingress${path}`, { method }, { INGRESS: privateEntry }))
        .status,
    ).toBe(404);
    expect(
      (await privateEntry.fetch(new Request(`https://ingress${path}`, { method }))).status,
    ).toBe(404);
  }

  expect((await SELF.fetch("https://worker/hooks/github", { method: "POST" })).status).toBe(404);
  expect((await SELF.fetch("https://worker/api/sessions", { method: "POST" })).status).toBe(401);
  expect((await hook(payload, "issue_comment", "sha256=" + "0".repeat(64))).status).toBe(401);
  expect((await SELF.fetch("https://worker/api/integrations/github/threads")).status).toBe(401);
  expect(
    (
      await ingress.request(
        "https://ingress/hooks/github",
        { method: "POST", headers: { "Content-Length": "1" }, body: "x".repeat(262_145) },
        { INGRESS: privateEntry },
      )
    ).status,
  ).toBe(413);

  expect(
    (
      await ingress.request(
        "https://ingress/hooks/github",
        { method: "POST", body: "x".repeat(262_145) },
        { INGRESS: privateEntry },
      )
    ).status,
  ).toBe(413);
});

it("validates signatures over raw bytes and rejects unauthorized installations and senders", async () => {
  const valid = await signature(JSON.stringify(payload));
  expect(
    (
      await hook(
        { ...payload, comment: { ...payload.comment, body: "/dolly changed" } },
        "issue_comment",
        valid,
      )
    ).status,
  ).toBe(401);
  expect((await hook({ ...payload, installation: { id: 8 } })).status).toBe(403);
  expect((await hook({ ...payload, repository: { full_name: "other/project" } })).status).toBe(403);
  expect((await hook({ ...payload, sender: { login: "outsider", type: "User" } })).status).toBe(
    403,
  );
  expect(
    (await hook({ ...payload, comment: { ...payload.comment, user: { login: "outsider" } } }))
      .status,
  ).toBe(403);
  expect((await hook(payload, "ping")).status).toBe(204);
  expect((await hook({ ...payload, action: "edited" })).status).toBe(204);
  expect((await hook({ ...payload, issue: { number: 3 } })).status).toBe(204);
  expect((await hook({ ...payload, sender: { login: "trusted", type: "Bot" } })).status).toBe(204);

  for (const text of [
    "please /dolly do this",
    "/dollyhello",
    "/pi Read the README",
    "/dolly",
    "/dolly " + "x".repeat(16_385),
  ])
    expect((await hook({ ...payload, comment: { ...payload.comment, body: text } })).status).toBe(
      204,
    );
  expect((await hook(payload)).status).toBe(503);
});

const failedJob = {
  action: "completed",
  installation: { id: 7 },
  repository: { full_name: "example/project" },
  workflow_job: { run_id: 42, head_sha: "a".repeat(40), conclusion: "failure" },
};

const ciAuth = () => env.GITHUB_INBOX.getByName(CI_AUTH_NAME);
const owner = () => env.AGENT.getByName("owner");

async function seedCiAuth() {
  expect((await hook({ ...failedJob, action: "queued" }, "workflow_job")).status).toBe(204);
}

it("authenticates through the unchanged public ingress with an empty CI index and bootstraps from owner once", async () => {
  const sync = vi.spyOn(Agent.prototype, "readGithubCiAuth");
  const receive = vi.spyOn(GitHubInbox.prototype, "receiveCiWebhook");
  const publish = vi.spyOn(GitHubInbox.prototype, "publishCiAuth");

  const ownerIo = await runInDurableObject(owner(), (_, state) => ({
    get: vi.spyOn(state.storage, "get"),
    put: vi.spyOn(state.storage, "put"),
  }));

  const authIo = await runInDurableObject(ciAuth(), (_, state) => ({
    get: vi.spyOn(state.storage, "get"),
    put: vi.spyOn(state.storage, "put"),
    ...watchTransactionCost(state.storage),
  }));

  expect((await hook(failedJob, "workflow_job")).status).toBe(202);
  expect(sync).toHaveBeenCalledTimes(1);
  expect(ownerIo.get.mock.calls.map(([key]) => key).sort()).toEqual([
    "github:accounts",
    "github:connected",
    "github:webhook",
  ]);
  expect(ownerIo.put).not.toHaveBeenCalled();
  expect(receive).toHaveBeenCalledTimes(2);
  expect(publish).toHaveBeenCalledTimes(1);
  expect(authIo.get.mock.calls).toEqual([[CI_AUTH_KEY], [CI_AUTH_KEY]]);
  expect(authIo.put).not.toHaveBeenCalled();
  expect(authIo.reads.mock.calls).toEqual([[CI_AUTH_KEY]]);
  expect(authIo.writes.mock.calls).toEqual([[CI_AUTH_KEY]]);
  expect((await hook(failedJob, "workflow_job")).status).toBe(202);
  expect(sync).toHaveBeenCalledTimes(1);
  expect((await hook({ ...failedJob, action: "queued" }, "workflow_job")).status).toBe(204);
  expect((await hook({ ...failedJob, installation: { id: 9 } }, "workflow_job")).status).toBe(403);
  expect((await hook(failedJob, "workflow_job", "sha256=" + "0".repeat(64))).status).toBe(401);
  expect((await hook({ malformed: true }, "check_suite")).status).toBe(204);
});

it("fails closed when missing or stale CI authentication cannot sync with owner", async () => {
  const sync = vi.spyOn(Agent.prototype, "readGithubCiAuth").mockRejectedValue(brokenStubError());
  expect((await hook(failedJob, "workflow_job")).status).toBe(503);
  await runInDurableObject(ciAuth(), (_, state) =>
    state.storage.put(CI_AUTH_KEY, { version: 0, secret }),
  );
  expect((await hook(failedJob, "workflow_job")).status).toBe(503);
  expect(sync).toHaveBeenCalledTimes(1);
  sync.mockRestore();
  const retry = Date.now() + 5_001;
  vi.spyOn(Date, "now").mockReturnValue(retry);
  expect((await hook(failedJob, "workflow_job")).status).toBe(202);
});

it("revokes the old CI secret and allowlist when owner settings change", async () => {
  await seedCiAuth();
  expect((await hook(failedJob, "workflow_job")).status).toBe(202);
  const replacement = "a-different-test-webhook-secret-for-rotation";
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("github:ingress", "https://ingress.example.com/hooks/github"),
  );
  mockFetch(async (url) =>
    new URL(String(url)).pathname === "/app"
      ? Response.json({ permissions: { issues: "read" }, events: ["issue_comment"] })
      : Response.json({ id: 7 }),
  );

  expect(await owner().githubConfigureWebhook({ secret: replacement, senders: [] })).toMatchObject({
    configured: true,
  });
  const signed = await signature(JSON.stringify(failedJob), replacement);
  expect((await hook(failedJob, "workflow_job", signed)).status).toBe(202);
  expect((await hook(failedJob, "workflow_job")).status).toBe(401);

  expect(await owner().githubConfigureAccounts({ accounts: ["other"] })).toEqual({
    accounts: ["other"],
  });
  expect((await hook(failedJob, "workflow_job", signed)).status).toBe(403);
});

it("does not use a revoked snapshot if rotation commits but publishing the new snapshot fails", async () => {
  await seedCiAuth();
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("github:ingress", "https://ingress.example.com/hooks/github"),
  );
  mockFetch(async (url) =>
    new URL(String(url)).pathname === "/app"
      ? Response.json({ permissions: { issues: "read" }, events: ["issue_comment"] })
      : Response.json({ id: 7 }),
  );

  const publish = await runInDurableObject(ciAuth(), (_, state) =>
    vi.spyOn(state.storage, "transaction").mockRejectedValue(new Error("CI auth unavailable")),
  );

  const replacement = "the-new-secret-after-interrupted-publish";

  try {
    expect(
      await owner().githubConfigureWebhook({ secret: replacement, senders: [] }),
    ).toHaveProperty("error");
    expect(
      await runInDurableObject(
        ciAuth(),
        async (_, state) =>
          (await state.storage.get<{ snapshot?: unknown }>(CI_AUTH_KEY))?.snapshot === undefined,
      ),
    ).toBe(true);
    expect((await hook(failedJob, "workflow_job")).status).toBe(503);
  } finally {
    publish.mockRestore();
  }

  const retry = Date.now() + 5_001;
  vi.spyOn(Date, "now").mockReturnValue(retry);
  expect((await hook(failedJob, "workflow_job")).status).toBe(401);
  expect(
    (await hook(failedJob, "workflow_job", await signature(JSON.stringify(failedJob), replacement)))
      .status,
  ).toBe(202);
});

it("rejects delayed publication from before credential invalidation", async () => {
  await seedCiAuth();
  const auth = ciAuth();
  const previous = await auth.invalidateCiAuth();
  const fence = await auth.invalidateCiAuth();

  expect(await auth.publishCiAuth(previous, { version: 1, secret, accounts: [] })).toBe(false);
  expect(await runInDurableObject(auth, (_, state) => state.storage.get(CI_AUTH_KEY))).toEqual({
    fence,
  });
  expect((await hook(failedJob, "workflow_job")).status).toBe(202);
});

it.each(["undated", "expired"])(
  "refreshes a %s auth snapshot after rollback and secret rotation",
  async (snapshot) => {
    await seedCiAuth();
    const now = Date.now();
    const replacement = "the-new-secret-from-the-pre-fence-build";
    await runInDurableObject(owner(), (_, state) =>
      state.storage.put("github:webhook", { ...profile, secret: replacement }),
    );

    if (snapshot === "undated") {
      await runInDurableObject(ciAuth(), async (_, state) => {
        const record = await state.storage.get<CiAuthRecord>(CI_AUTH_KEY);

        if (!record) throw new Error("Missing CI auth record");
        await state.storage.put(CI_AUTH_KEY, { fence: record.fence, snapshot: record.snapshot });
      });
    } else vi.spyOn(Date, "now").mockReturnValue(now + CI_AUTH_TTL_MS);

    await abortAllDurableObjects();
    const sync = vi.spyOn(Agent.prototype, "readGithubCiAuth");
    const signed = await signature(JSON.stringify(failedJob), replacement);

    const results = await Promise.all([
      hook(failedJob, "workflow_job", signed),
      hook(failedJob, "workflow_job", signed),
      hook(failedJob, "workflow_job", signed),
    ]);

    expect(results.map((response) => response.status)).toEqual([202, 202, 202]);
    expect(sync).toHaveBeenCalledTimes(1);
    expect((await hook(failedJob, "workflow_job")).status).toBe(401);
    expect((await hook(failedJob, "workflow_job", signed)).status).toBe(202);
  },
);

it("hands out one refresh lease without auth calling the owner", async () => {
  const read = vi.spyOn(Agent.prototype, "readGithubCiAuth");
  const body = JSON.stringify(failedJob);
  const signed = await signature(body);
  const bytes = new Uint8Array(new TextEncoder().encode(body)).buffer;
  const request = () => ciAuth().receiveCiWebhook(bytes, signed, "workflow_job");
  const first = await request();
  expect(first).toMatchObject({ status: 503, refresh: { fence: null } });

  if (!first.refresh) throw new Error("Missing refresh lease");
  const follower = request();
  await ciAuth().failCiAuthRefresh(first.refresh.id);
  expect(await follower).toEqual({ status: 503 });
  expect(read).not.toHaveBeenCalled();
});

it("fails closed when the lease holder returns without publishing", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const body = JSON.stringify(failedJob);
  const signed = await signature(body);
  const bytes = new Uint8Array(new TextEncoder().encode(body)).buffer;
  const first = await ciAuth().receiveCiWebhook(bytes, signed, "workflow_job");
  expect(first).toMatchObject({ status: 503, refresh: { fence: null } });

  const ownerRead = vi.spyOn(Agent.prototype, "readGithubCiAuth");
  const route = vi.spyOn(GitHubInbox.prototype, "ciSubscribers");
  clock.mockReturnValue(now + 4_990);

  const followers = await Promise.all(
    Array.from({ length: 4 }, () => hook(failedJob, "workflow_job")),
  );

  expect(followers.map(({ status }) => status)).toEqual([503, 503, 503, 503]);
  expect(ownerRead).not.toHaveBeenCalled();
  expect(route).not.toHaveBeenCalled();

  clock.mockReturnValue(now + 5_000);
  expect((await hook(failedJob, "workflow_job")).status).toBe(202);
  expect(ownerRead).toHaveBeenCalledTimes(1);
});

it.each(["ahead", "expired", "failed", "lost"] as const)(
  "handles concurrent signed deliveries with a %s refresh lease",
  async (kind) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    await seedCiAuth();
    clock.mockReturnValue(now + CI_AUTH_TTL_MS - (kind === "ahead" ? CI_AUTH_REFRESH_AHEAD_MS : 0));
    const original = Agent.prototype.readGithubCiAuth;
    let released = false;

    const sync = vi.spyOn(Agent.prototype, "readGithubCiAuth").mockImplementation(async function (
      this: Agent,
    ) {
      for (let i = 0; !released && i < 150; i++) await scheduler.wait(10);

      if (!released) throw new Error("Refresh test did not release owner");

      if (kind === "failed") throw brokenStubError();

      return original.call(this);
    });

    const publish = vi.spyOn(GitHubInbox.prototype, "publishCiAuth");
    const route = vi.spyOn(GitHubInbox.prototype, "ciSubscribers");
    const auth = vi.spyOn(GitHubInbox.prototype, "receiveCiWebhook");
    const context = createExecutionContext();
    const entry = new GitHubIngress(context, env);
    const send = () => hook(failedJob, "workflow_job", undefined, entry);
    const lead = send();
    await expect.poll(() => sync.mock.calls.length).toBe(1);
    const followers = Promise.all(Array.from({ length: 7 }, send));

    try {
      if (kind === "ahead") {
        expect([await lead, ...(await followers)].map(({ status }) => status)).toEqual(
          Array(8).fill(202),
        );
        expect(route).toHaveBeenCalledTimes(8);
        expect(publish).not.toHaveBeenCalled();
      } else {
        await expect.poll(() => auth.mock.calls.length).toBe(8);
        expect(route).not.toHaveBeenCalled();

        if (kind === "lost") clock.mockReturnValue(now + CI_AUTH_TTL_MS + 5_001);
      }
    } finally {
      released = true;
    }

    const statuses = [await lead, ...(await followers)].map(({ status }) => status);
    await expect.poll(() => publish.mock.calls.length).toBe(kind === "failed" ? 0 : 1);
    expect(statuses).toEqual(Array(8).fill(kind === "failed" || kind === "lost" ? 503 : 202));
    expect(sync).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledTimes(kind === "failed" ? 0 : 1);
    expect(route).toHaveBeenCalledTimes(kind === "failed" || kind === "lost" ? 0 : 8);

    if (kind === "ahead")
      await expect
        .poll(() =>
          runInDurableObject(
            ciAuth(),
            async (_, state) => (await state.storage.get<CiAuthRecord>(CI_AUTH_KEY))?.publishedAt,
          ),
        )
        .toBe(now + CI_AUTH_TTL_MS - CI_AUTH_REFRESH_AHEAD_MS);
  },
);

it("does not admit a delivery whose authentication snapshot expires during verification", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  await seedCiAuth();
  const route = vi.spyOn(GitHubInbox.prototype, "ciSubscribers");
  const sync = vi.spyOn(Agent.prototype, "readGithubCiAuth");
  clock.mockReturnValue(now + CI_AUTH_TTL_MS - 1);

  const installation = mockFetch(async (url) => {
    expect(new URL(String(url)).pathname).toBe("/repos/example/project/installation");
    clock.mockReturnValue(now + CI_AUTH_TTL_MS);

    return Response.json({ id: 7 });
  });

  expect((await hook(failedJob, "workflow_job")).status).toBe(503);
  expect(installation).toHaveBeenCalledTimes(1);
  expect(route).not.toHaveBeenCalled();
  expect(sync).not.toHaveBeenCalled();
});

it("expires CI authentication even while the owner is unavailable", async () => {
  await seedCiAuth();
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + CI_AUTH_TTL_MS);
  const sync = vi.spyOn(Agent.prototype, "readGithubCiAuth").mockRejectedValue(brokenStubError());
  expect((await hook(failedJob, "workflow_job")).status).toBe(503);
  expect((await hook(failedJob, "workflow_job")).status).toBe(503);
  expect(sync).toHaveBeenCalledTimes(1);
});

it.each(["receiveCiWebhook", "ciSubscribers"] as const)(
  "retries a reset once at %s without retrying overload",
  async (method) => {
    await seedCiAuth();
    const repo = ciRepositoryName(failedJob.repository.full_name);

    const getByName = vi.fn((name: string) => {
      const stub = env.GITHUB_INBOX.getByName(name);

      return {
        receiveCiWebhook: (...args: Parameters<typeof stub.receiveCiWebhook>) =>
          method === "receiveCiWebhook" ? auth(...args) : stub.receiveCiWebhook(...args),
        ciSubscribers: (...args: Parameters<typeof stub.ciSubscribers>) =>
          method === "ciSubscribers" ? route(...args) : stub.ciSubscribers(...args),
      };
    });

    const auth = vi.fn((...args: Parameters<ReturnType<typeof ciAuth>["receiveCiWebhook"]>) =>
      ciAuth().receiveCiWebhook(...args),
    );

    const routing = env.GITHUB_INBOX.getByName(repo);
    const route = vi.fn((repository: string) => routing.ciSubscribers(repository));
    const call = method === "receiveCiWebhook" ? auth : route;

    const entry = new GitHubIngress(createExecutionContext(), {
      ...env,
      GITHUB_INBOX: new Proxy(env.GITHUB_INBOX, {
        get: (_, key) => (key === "getByName" ? getByName : undefined),
      }),
    });

    call.mockRejectedValueOnce(brokenStubError());
    expect((await hook(failedJob, "workflow_job", undefined, entry)).status).toBe(202);
    expect(call).toHaveBeenCalledTimes(2);
    call.mockClear().mockRejectedValueOnce(Object.assign(brokenStubError(), { overloaded: true }));
    expect((await hook(failedJob, "workflow_job", undefined, entry)).status).toBe(500);
    expect(call).toHaveBeenCalledTimes(1);
  },
);

it("caps fanout and reclaims expired subscription slots on mutation", async () => {
  const repository = failedJob.repository.full_name;
  const routing = env.GITHUB_INBOX.getByName(ciRepositoryName(repository));
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);

  const add = (id: number, deadlineAt: number) =>
    routing.setCiSubscription(
      { repository, id: String(id), deadlineAt },
      sessionObjectNameOf(`a${String(id).padStart(15, "0")}`),
      true,
    );

  for (let i = 0; i < MAX_CI_SUBSCRIPTIONS; i++)
    expect(await add(i, now + (i === 0 ? 1 : 60_000))).toBe(true);
  expect(await add(MAX_CI_SUBSCRIPTIONS, now + 60_000)).toBe(false);
  expect(await routing.ciSubscribers(repository)).toHaveLength(MAX_CI_SUBSCRIPTIONS);
  clock.mockReturnValue(now + 1);
  expect(await routing.ciSubscribers(repository)).toHaveLength(MAX_CI_SUBSCRIPTIONS - 1);
  expect(await add(MAX_CI_SUBSCRIPTIONS, now + 60_000)).toBe(true);

  const index = await runInDurableObject(routing, (_, state) =>
    state.storage.get<Record<string, { session: string; expires: number }>>(CI_SUBSCRIPTIONS_KEY),
  );

  expect(Object.keys(index ?? {})).toHaveLength(MAX_CI_SUBSCRIPTIONS);
  expect(index).not.toHaveProperty(`${sessionObjectNameOf("a000000000000000")}:0`);
});

const meterCiStorage = (storage: DurableObjectStorage) => ({
  ...watchTransactionCost(storage),
  read: vi.spyOn(storage, "get"),
  put: vi.spyOn(storage, "put"),
  remove: vi.spyOn(storage, "delete"),
  alarm: vi.spyOn(storage, "setAlarm"),
});

const countCiIo = ({
  read,
  put,
  remove,
  alarm,
  reads,
  writes,
}: ReturnType<typeof meterCiStorage>) => ({
  reads: read.mock.calls.length + reads.mock.calls.length,
  writes:
    put.mock.calls.length +
    remove.mock.calls.length +
    alarm.mock.calls.length +
    writes.mock.calls.length,
});

it.each(["warm", "refreshing"] as const)(
  "accepts 45 concurrent signed CI deliveries with a %s snapshot",
  async (mode) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    await seedCiAuth();
    const ahead = mode === "refreshing";

    if (ahead) clock.mockReturnValue(now + CI_AUTH_TTL_MS - CI_AUTH_REFRESH_AHEAD_MS);

    const ownerIo = await runInDurableObject(owner(), (_, state) => meterCiStorage(state.storage));
    const authIo = await runInDurableObject(ciAuth(), (_, state) => meterCiStorage(state.storage));

    const repoIo = await runInDurableObject(
      env.GITHUB_INBOX.getByName(ciRepositoryName(failedJob.repository.full_name)),
      (_, state) => meterCiStorage(state.storage),
    );

    const original = Agent.prototype.readGithubCiAuth;
    let released = false;

    const ownerRead = vi
      .spyOn(Agent.prototype, "readGithubCiAuth")
      .mockImplementation(async function (this: Agent) {
        for (let i = 0; !released && i < 400; i++) await scheduler.wait(10);

        if (!released) throw new Error("Burst did not release the owner read");

        return original.call(this);
      });

    const ownerWebhook = vi.spyOn(Agent.prototype, "githubWebhook");
    const receive = vi.spyOn(GitHubInbox.prototype, "receiveCiWebhook");
    const publish = vi.spyOn(GitHubInbox.prototype, "publishCiAuth");
    const route = vi.spyOn(GitHubInbox.prototype, "ciSubscribers");
    const signed = await signature(JSON.stringify(failedJob));
    const entry = new GitHubIngress(createExecutionContext(), env);
    const send = () => hook(failedJob, "workflow_job", signed, entry);

    try {
      const first = send();

      if (ahead) await expect.poll(() => ownerRead.mock.calls.length).toBe(1);
      const burst = await Promise.all([first, ...Array.from({ length: 44 }, send)]);
      expect(burst.map(({ status }) => status)).toEqual(Array(45).fill(202));
      expect(publish).not.toHaveBeenCalled();
    } finally {
      released = true;
    }

    if (ahead) await expect.poll(() => authIo.writes.mock.calls.length).toBe(1);
    expect(ownerWebhook).not.toHaveBeenCalled();
    expect(ownerRead).toHaveBeenCalledTimes(ahead ? 1 : 0);
    expect(receive).toHaveBeenCalledTimes(45);
    expect(publish).toHaveBeenCalledTimes(ahead ? 1 : 0);
    expect(route).toHaveBeenCalledTimes(45);
    expect(countCiIo(ownerIo)).toEqual({ reads: ahead ? 3 : 0, writes: 0 });
    expect(countCiIo(authIo)).toEqual({ reads: ahead ? 46 : 45, writes: ahead ? 1 : 0 });
    expect(countCiIo(repoIo)).toEqual({ reads: 45, writes: 0 });
  },
);

it("pins warm CI owner, auth and routing I/O across a concurrent burst against the old owner path", async () => {
  await seedCiAuth();

  const stores = await Promise.all([
    runInDurableObject(owner(), (_, state) => state.storage),
    runInDurableObject(ciAuth(), (_, state) => state.storage),
    runInDurableObject(
      env.GITHUB_INBOX.getByName(ciRepositoryName(failedJob.repository.full_name)),
      (_, state) => state.storage,
    ),
  ]);

  const [ownerIo, authIo, routingIo] = stores.map(meterCiStorage);

  const body = JSON.stringify(failedJob);
  const signed = await signature(body);

  const legacyRpc = vi.fn(() =>
    owner().githubWebhook(
      new Uint8Array(new TextEncoder().encode(body)).buffer,
      signed,
      "workflow_job",
    ),
  );

  expect(await legacyRpc()).toMatchObject({ status: 202 });
  expect(legacyRpc).toHaveBeenCalledTimes(1);
  expect(countCiIo(ownerIo!)).toEqual({ reads: 3, writes: 1 });

  for (const spy of Object.values(ownerIo!)) spy.mockClear();

  const ownerRpc = vi.fn(() => {
    throw new Error("CI must not call owner");
  });

  const entry = new GitHubIngress(createExecutionContext(), {
    ...env,
    AGENT: new Proxy(env.AGENT, { get: (_, key) => (key === "getByName" ? ownerRpc : undefined) }),
  });

  const size = 40;
  const sharedDelivery = crypto.randomUUID();

  const burst = await Promise.all(
    Array.from({ length: size }, (_, index) =>
      hook(
        failedJob,
        "workflow_job",
        index % 4 === 0 ? "sha256=" + "0".repeat(64) : signed,
        entry,
        sharedDelivery,
      ),
    ),
  );

  expect(burst.map(({ status }) => status)).toEqual(
    Array.from({ length: size }, (_, index) => (index % 4 === 0 ? 401 : 202)),
  );
  expect(ownerRpc).not.toHaveBeenCalled();
  expect(countCiIo(ownerIo!)).toEqual({ reads: 0, writes: 0 });
  expect(countCiIo(authIo!)).toEqual({ reads: 40, writes: 0 });
  expect(countCiIo(routingIo!)).toEqual({ reads: 30, writes: 0 });
});

it("retries a code-update reset before the owner processes the delivery", async () => {
  const { entry, getByName, invoke } = ownerWebhookAttempts();
  invoke.mockRejectedValueOnce(new Error(resetMessage));

  expect((await hook(payload, "ping", undefined, entry)).status).toBe(204);
  expect(getByName.mock.calls).toEqual([["owner"], ["owner"]]);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it("uses the admission receipt when the owner reply is lost after commit", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", {
      type: "api_key",
      key: `sk-ant-oat01-${"a".repeat(64)}`,
    });
  });
  const { entry, getByName, invoke } = ownerWebhookAttempts();
  let taskId: string | undefined;
  invoke.mockImplementationOnce(async (call) => {
    using admitted = await call();
    expect(admitted).toMatchObject({ status: 202, duplicate: false });
    taskId = "taskId" in admitted ? admitted.taskId : undefined;

    throw brokenStubError();
  });
  invoke.mockImplementationOnce(async (call) => {
    const admitted = await call();
    expect(admitted).toMatchObject({ status: 202, duplicate: true, taskId });

    return admitted;
  });

  expect((await hook(payload, "issue_comment", undefined, entry)).status).toBe(202);
  expect(getByName.mock.calls).toEqual([["owner"], ["owner"]]);
  expect(invoke).toHaveBeenCalledTimes(2);

  const tasks = await runInDurableObject(env.AGENT.getByName("owner"), (_, state) =>
    state.storage.sql
      .exec("SELECT id FROM tasks WHERE json_extract(record, '$.kind') = ?", "app.github-delivery")
      .toArray(),
  );

  expect(tasks.map(({ id }) => String(id))).toEqual([taskId]);
});

it("returns the existing 500 after one retry if the owner keeps resetting", async () => {
  const { entry, getByName, invoke } = ownerWebhookAttempts();
  invoke.mockRejectedValue(brokenStubError());

  expect((await hook(payload, "ping", undefined, entry)).status).toBe(500);
  expect(getByName.mock.calls).toEqual([["owner"], ["owner"]]);
  expect(invoke).toHaveBeenCalledTimes(2);
});

it.each([
  ["unrelated", new Error("Unexpected failure")],
  ["generic retryable", Object.assign(new Error("Disconnected"), { retryable: true })],
  [
    "overloaded",
    Object.assign(new Error(resetMessage), { durableObjectReset: true, overloaded: true }),
  ],
  ["typed", new OperationError({ operation: "test", message: resetMessage, details: null })],
])("does not retry a %s failure", async (_, error) => {
  const { entry, getByName, invoke } = ownerWebhookAttempts();
  invoke.mockRejectedValueOnce(error);

  expect((await hook(payload, "ping", undefined, entry)).status).toBe(500);
  expect(getByName.mock.calls).toEqual([["owner"]]);
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("does not retry an error status returned by the owner", async () => {
  const { entry, getByName, invoke } = ownerWebhookAttempts();

  expect((await hook(payload, "issue_comment", undefined, entry)).status).toBe(503);
  expect(getByName.mock.calls).toEqual([["owner"]]);
  expect(invoke).toHaveBeenCalledTimes(1);
});

it("durably admits and deduplicates commands, resumes after eviction, and replies once per comment", async () => {
  const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("github:connected", {
      app: { id: 42, slug: "dolly-test", pem, owner: { login: "example" } },
      repositories: ["example/project"],
    });
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });
  const posted: string[] = [];
  const reactions: string[] = [];
  let stall = true;
  let codexRequests = 0;
  mockFetch(async (url, init) => {
    const parsed = new URL(String(url));

    if (parsed.hostname === "api.openai.com") {
      codexRequests++;

      if (stall)
        return new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          ),
        );

      const item = {
        type: "message",
        id: "msg_github",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "Completed GitHub request", annotations: [] }],
      };

      const events = [
        {
          type: "response.created",
          response: { id: "resp_webhook", status: "in_progress", output: [] },
        },
        { type: "response.output_item.done", output_index: 0, item },
        {
          type: "response.completed",
          response: {
            id: "resp_webhook",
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

    if (parsed.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (parsed.pathname === "/repos/example/project")
      return Response.json({ default_branch: "main", private: true });

    if (parsed.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    const reaction = parsed.pathname.match(
      /^\/repos\/example\/project\/issues\/comments\/(\d+)\/reactions$/,
    );

    if (reaction) {
      expect(init?.method).toBe("POST");
      reactions.push(`${reaction[1]}:${JSON.parse(String(init?.body)).content}`);

      if (reactions.at(-1) === "124:rocket") return Response.json({}, { status: 500 });

      return Response.json({ id: reactions.length }, { status: 201 });
    }

    expect([
      "/repos/example/project/issues/3/comments",
      "/repos/example/project/issues/4/comments",
    ]).toContain(parsed.pathname);

    if (init?.method === "GET")
      return Response.json(posted.map((body) => ({ body, user: { login: "dolly-test[bot]" } })));
    const body = JSON.parse(String(init?.body)).body;
    posted.push(body);

    if (posted.length === 1)
      throw new Error("Simulated lost response after GitHub saved the comment");

    return Response.json({ id: 999 });
  });

  async function threads() {
    return (await SELF.fetch("https://worker/api/integrations/github/threads", { headers })).json<
      { id: string; deliveries: { status: string; outcome: string | null }[] }[]
    >();
  }

  expect((await hook(payload)).status).toBe(202);

  expect(reactions).toEqual(["123:eyes"]);
  expect((await hook(payload)).status).toBe(202);
  expect(reactions).toEqual(["123:eyes"]);
  const admitted = await threads();
  expect(admitted).toHaveLength(1);
  expect(admitted[0].deliveries).toHaveLength(1);
  expect(posted).toHaveLength(0);
  await expect.poll(() => codexRequests).toBe(1);
  stall = false;

  expect(harnesses).toHaveLength(1);
  await runInDurableObject(env.AGENT.getByName("owner"), async () => {
    await harnesses[0].close(BACKGROUND_CONTEXT);
  });
  await abortAllDurableObjects();
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await agent.alarm();
  });
  await expect.poll(() => posted.length).toBe(1);
  await expect.poll(async () => (await threads())[0].deliveries[0].status).toBe("sleeping");
  await runInDurableObject(env.AGENT.getByName("owner"), async () => {
    await harnesses.at(-1)?.close(BACKGROUND_CONTEXT);
  });
  await abortAllDurableObjects();
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await agent.alarm();
  });
  await expect
    .poll(async () => (await threads())[0].deliveries[0].outcome, { timeout: 15_000 })
    .toBe("completed");
  expect(posted).toEqual([expect.stringContaining("<!-- dolly:comment:123 -->")]);
  expect(posted[0]).toContain("Completed GitHub request");
  expect(posted[0]).toContain("<!-- dolly:comment:123 -->");
  expect(reactions).toEqual(["123:eyes", "123:rocket"]);
  await runInDurableObject(env.AGENT.getByName("owner"), async () => {
    await harnesses.at(-1)?.close(BACKGROUND_CONTEXT);
  });
  await abortAllDurableObjects();
  expect((await hook(payload)).status).toBe(202);
  expect((await threads())[0].deliveries).toHaveLength(1);
  expect((await hook({ ...payload, comment: { ...payload.comment, id: 124 } })).status).toBe(202);
  await expect.poll(async () => (await threads())[0].deliveries[1].outcome).toBe("completed");
  expect((await threads())[0].id).toBe(admitted[0].id);
  expect(posted).toHaveLength(2);
  expect(reactions).toEqual(["123:eyes", "123:rocket", "124:eyes", "124:rocket"]);
  await runInDurableObject(env.AGENT.getByName("owner"), async () => {
    const harness = harnesses.at(-1);

    if (!harness) throw new Error("Expected live harness");
    await harness.commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);
      const thread = state.threads["example/project#3"];
      const taskId = Object.values(thread.events)[0];

      for (let i = 0; i < 128; i++) thread.events[String(1000 + i)] = taskId;

      for (let i = 0; i < 64; i++)
        state.threads[`example/project#${1000 + i}`] = { id: thread.id, events: {} };
    }, BACKGROUND_CONTEXT);
  });
  expect((await hook({ ...payload, comment: { ...payload.comment, id: 125 } })).status).toBe(202);
  expect(
    (
      await hook({
        ...payload,
        issue: { ...payload.issue, number: 4 },
        comment: { ...payload.comment, id: 126 },
      })
    ).status,
  ).toBe(202);
  await expect.poll(() => posted.length).toBe(4);
  expect((await threads()).filter((thread) => thread.id !== admitted[0].id)).toHaveLength(1);
  expect((await hook(payload)).status).toBe(202);
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await agent.abort(admitted[0].id);
  });
}, 25_000);

it("rejects an otherwise valid webhook from an account that is not allowed before GitHub lookup", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("github:accounts", []);
  });
  const fetch = vi.mocked(globalThis.fetch);
  fetch.mockClear();
  expect((await hook(payload)).status).toBe(403);
  expect(fetch).not.toHaveBeenCalled();
});

it("runs a /dolly command on the owner's default model, including a Claude one", async () => {
  const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("github:connected", {
      app: { id: 42, slug: "dolly-test", pem, owner: { login: "example" } },
      repositories: ["example/project"],
    });

    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
    await state.storage.put("credential:anthropic", {
      type: "api_key",
      key: `sk-ant-oat01-${"a".repeat(64)}`,
    });
  });
  const models: string[] = [];
  const posted: string[] = [];
  mockFetch(async (url, init) => {
    const parsed = new URL(String(url));

    if (parsed.hostname === "api.openai.com") {
      models.push(JSON.parse(String(init?.body)).model);

      return Response.json({ error: "ChatGPT should not run" }, { status: 500 });
    }

    if (parsed.hostname === "api.anthropic.com") {
      const model = JSON.parse(String(init?.body)).model;
      models.push(model);

      const events = [
        {
          type: "message_start",
          message: {
            id: "msg_claude",
            type: "message",
            role: "assistant",
            model,
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 0 },
          },
        },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        {
          type: "content_block_delta",
          index: 0,
          delta: { type: "text_delta", text: "Answered by Opus" },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 1 },
        },
        { type: "message_stop" },
      ];

      return new Response(
        events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    }

    if (parsed.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (parsed.pathname === "/repos/example/project")
      return Response.json({ default_branch: "main", private: true });

    if (parsed.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    if (parsed.pathname.endsWith("/reactions")) return Response.json({ id: 1 }, { status: 201 });

    if (parsed.pathname === "/repos/example/project/issues/5/comments") {
      if (init?.method === "GET") return Response.json([]);
      posted.push(JSON.parse(String(init?.body)).body);

      return Response.json({ id: 999 });
    }

    throw new Error(`Unexpected request to ${String(url)}`);
  });

  const saved = await SELF.fetch("https://worker/api/settings/model", {
    method: "PUT",
    headers,
    body: JSON.stringify({ model: "claude-opus-5-5" }),
  });

  expect(saved.status).toBe(200);

  const command = {
    ...payload,
    issue: { ...payload.issue, number: 5 },
    comment: { ...payload.comment, id: 500 },
  };

  expect((await hook(command)).status).toBe(202);
  await expect.poll(() => posted, { timeout: 15_000 }).toHaveLength(1);
  expect(posted[0]).toContain("Answered by Opus");
  expect(models).toEqual(["claude-opus-5-5"]);
}, 25_000);

it("runs a /dolly command with only Claude connected", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", {
      type: "api_key",
      key: `sk-ant-oat01-${"a".repeat(64)}`,
    });
  });

  expect(
    (
      await hook({
        ...payload,
        issue: { ...payload.issue, number: 6 },
        comment: { ...payload.comment, id: 600 },
      })
    ).status,
  ).toBe(202);
});

it("refuses a /dolly command at intake when its model can't run and auto-fallback is off", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", {
      type: "api_key",
      key: `sk-ant-oat01-${"a".repeat(64)}`,
    });
  });

  const hosts: string[] = [];

  mockFetch(async (url) => {
    hosts.push(new URL(String(url)).hostname);

    return Response.json({ error: { message: "Should not run" } }, { status: 500 });
  });

  expect(
    (
      await SELF.fetch("https://worker/api/settings/model", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          model: "gpt-6-sol",
          fallbackModel: "claude-opus-5-5",
          autoFallback: false,
        }),
      })
    ).status,
  ).toBe(200);

  expect(
    (
      await hook({
        ...payload,
        issue: { ...payload.issue, number: 7 },
        comment: { ...payload.comment, id: 700 },
      })
    ).status,
  ).toBe(503);

  expect(
    await (await SELF.fetch("https://worker/api/sessions", { headers })).json<{ id: string }[]>(),
  ).toEqual([]);
  expect(hosts.filter((host) => host !== "api.github.com")).toEqual([]);
});

it("records a command's session starting on the owner's fallback, and returns it to the saved default", async () => {
  const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", {
      type: "api_key",
      key: `sk-ant-oat01-${"a".repeat(64)}`,
    });
  });

  const hosts: string[] = [];
  const github = vi.mocked(globalThis.fetch).getMockImplementation();

  if (!github) throw new Error("The fetch fake is not installed");

  mockFetch(async (url, init) => {
    const parsed = new URL(String(url));

    if (parsed.hostname === "api.github.com") return github(url, init);

    hosts.push(parsed.hostname);

    const events = [
      {
        type: "message_start",
        message: {
          id: "msg_claude",
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Answered by Opus" },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: "message_stop" },
    ];

    return new Response(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  });

  expect(
    (
      await SELF.fetch("https://worker/api/settings/model", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          model: "gpt-6-sol",
          fallbackModel: "claude-opus-5-5",
          fallbackThinkingLevel: "low",
        }),
      })
    ).status,
  ).toBe(200);

  expect(
    (
      await hook({
        ...payload,
        issue: { ...payload.issue, number: 9 },
        comment: { ...payload.comment, id: 900 },
      })
    ).status,
  ).toBe(202);

  await runDurableObjectAlarm(env.AGENT.getByName("owner"));

  const row = async () =>
    (
      await (
        await SELF.fetch("https://worker/api/sessions", { headers })
      ).json<{ id: string; model: string; thinkingLevel?: string; chief?: boolean }[]>()
    ).find((session) => !session.chief);

  await expect.poll(async () => (await row())?.model, { timeout: 15_000 }).toBe("claude-opus-5-5");

  const session = (await row())!;

  expect(session).toMatchObject({ model: "claude-opus-5-5", thinkingLevel: "low" });
  expect(hosts.every((host) => host === "api.anthropic.com")).toBe(true);

  const text = async () =>
    (await SELF.fetch(`https://worker/api/sessions/${session.id}`, { headers })).text();

  await expect
    .poll(text, { timeout: 15_000 })
    .toContain("Switched from gpt-6-sol to claude-opus-5-5");
  expect(await text()).toContain("at low effort");

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });

  const later = Date.now() + 16 * 60_000;
  const now = vi.spyOn(Date, "now").mockImplementation(() => later);

  await runDurableObjectAlarm(env.AGENT.getByName("owner"));
  now.mockRestore();

  await expect.poll(async () => (await row())?.model, { timeout: 15_000 }).toBe("gpt-6-sol");
  expect(await text()).toContain("Returned from claude-opus-5-5 to gpt-6-sol");
}, 25_000);

it("records and returns a fallback for a session in its own object, as for one owner hosts", async () => {
  const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    await state.storage.put("credential:anthropic", {
      type: "api_key",
      key: `sk-ant-oat01-${"a".repeat(64)}`,
    });

    await agent.setSessionObjects(false, undefined, { github: true });
  });

  const hosts: string[] = [];
  const github = vi.mocked(globalThis.fetch).getMockImplementation();

  if (!github) throw new Error("The fetch fake is not installed");

  mockFetch(async (url, init) => {
    const parsed = new URL(String(url));

    if (parsed.hostname === "api.github.com") return github(url, init);

    hosts.push(parsed.hostname);

    const events = [
      {
        type: "message_start",
        message: {
          id: "msg_claude",
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Answered by Opus" },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: "message_stop" },
    ];

    return new Response(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  });

  expect(
    (
      await SELF.fetch("https://worker/api/settings/model", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          model: "gpt-6-sol",
          fallbackModel: "claude-opus-5-5",
          fallbackThinkingLevel: "low",
        }),
      })
    ).status,
  ).toBe(200);

  expect(
    (
      await hook({
        ...payload,
        issue: { ...payload.issue, number: 11 },
        comment: { ...payload.comment, id: 1100 },
      })
    ).status,
  ).toBe(202);

  await runDurableObjectAlarm(env.AGENT.getByName("owner"));

  const row = async () =>
    (
      await (
        await SELF.fetch("https://worker/api/sessions", { headers })
      ).json<{ id: string; model: string; thinkingLevel?: string; chief?: boolean }[]>()
    ).find((session) => !session.chief);

  await expect.poll(async () => (await row())?.model, { timeout: 15_000 }).toBe("claude-opus-5-5");

  const session = (await row())!;

  expect(session).toMatchObject({ model: "claude-opus-5-5", thinkingLevel: "low" });
  expect(hosts.every((host) => host === "api.anthropic.com")).toBe(true);

  const text = async () =>
    (await SELF.fetch(`https://worker/api/sessions/${session.id}`, { headers })).text();

  await expect
    .poll(text, { timeout: 15_000 })
    .toContain("Switched from gpt-6-sol to claude-opus-5-5");
  expect(await text()).toContain("at low effort");

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });

  const later = Date.now() + 16 * 60_000;
  const now = vi.spyOn(Date, "now").mockImplementation(() => later);

  await runDurableObjectAlarm(env.AGENT.getByName(sessionObjectNameOf(session.id)));
  now.mockRestore();

  await expect.poll(async () => (await row())?.model, { timeout: 15_000 }).toBe("gpt-6-sol");
  expect(await text()).toContain("Returned from claude-opus-5-5 to gpt-6-sol");
}, 25_000);

it("writes no fallback record when a later command reaches a pull request that already has a session", async () => {
  const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", {
      type: "api_key",
      key: `sk-ant-oat01-${"a".repeat(64)}`,
    });
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });

  const github = vi.mocked(globalThis.fetch).getMockImplementation();

  if (!github) throw new Error("The fetch fake is not installed");

  mockFetch(async (url, init) => {
    const parsed = new URL(String(url));

    if (parsed.hostname === "api.github.com") return github(url, init);

    const events = [
      {
        type: "message_start",
        message: {
          id: "msg_claude",
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 0 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Answered by Opus" },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: "message_stop" },
    ];

    return new Response(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  });

  expect(
    (
      await SELF.fetch("https://worker/api/settings/model", {
        method: "PUT",
        headers,
        body: JSON.stringify({ model: "gpt-6-sol", fallbackModel: "claude-opus-5-5" }),
      })
    ).status,
  ).toBe(200);

  expect(
    (
      await hook({
        ...payload,
        issue: { ...payload.issue, number: 11 },
        comment: { ...payload.comment, id: 1100 },
      })
    ).status,
  ).toBe(202);

  const row = async () =>
    (
      await (
        await SELF.fetch("https://worker/api/sessions", { headers })
      ).json<{ id: string; model: string; chief?: boolean }[]>()
    ).find((session) => !session.chief);

  const session = (await row())!;

  expect(session.model).toBe("gpt-6-sol");

  expect(
    (
      await SELF.fetch(`https://worker/api/sessions/${session.id}/settings`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ model: "claude-opus-5-5" }),
      })
    ).status,
  ).toBe(200);

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:openai");
  });

  expect(
    (
      await hook({
        ...payload,
        issue: { ...payload.issue, number: 11 },
        comment: { ...payload.comment, id: 1101 },
      })
    ).status,
  ).toBe(202);

  await runDurableObjectAlarm(env.AGENT.getByName("owner"));

  const text = async () =>
    (await SELF.fetch(`https://worker/api/sessions/${session.id}`, { headers })).text();

  await expect.poll(text, { timeout: 15_000 }).toContain("Answered by Opus");

  expect(await text()).not.toContain("Switched from");

  const metadata = await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const conversation = (await state.storage.get<string>(`session:${session.id}`)) ?? session.id;

    return state.storage.get<{ fallback?: { from: string; to: string } }>(
      `session-meta:${conversation}`,
    );
  });

  expect(metadata?.fallback).toBeUndefined();
  expect((await row())?.model).toBe("claude-opus-5-5");
}, 30_000);

const sha = "a".repeat(40);

const pullRequest = {
  action: "opened",
  installation: { id: 7 },
  repository: { full_name: "example/project" },
  sender: { login: "trusted", type: "User" },
  number: 8,
  pull_request: {
    draft: false,
    user: { login: "trusted" },
    head: { sha, repo: { full_name: "example/project" } },
  },
};

async function clearAutomations() {
  const listed = await SELF.fetch("https://worker/api/automations", { headers });

  for (const { id } of (await listed.json<{ automations: { id: string }[] }>()).automations)
    await SELF.fetch(`https://worker/api/automations/${id}`, { method: "DELETE", headers });
}

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

const automationApi = (path: string, method: string, body?: Json) =>
  SELF.fetch(`https://worker/api/automations${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

type ListedAutomation = {
  id: string;
  name: string;
  prompt: string;
  event?: string;
  enabled: boolean;
  readOnly: boolean;
  model?: string;
  runs: { trigger: string; status: string; sessionId?: string; summary?: string }[];
};

const listAutomations = async () =>
  (await (await automationApi("", "GET")).json<{ automations: ListedAutomation[] }>()).automations;

it("reviews a new pull request in an enrolled repository once, posting the answer only if the agent did not", async () => {
  const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:anthropic");
    await state.storage.put("github:connected", {
      app: { id: 42, slug: "dolly-test", pem, owner: { login: "example" } },
      repositories: ["example/project"],
    });
    await state.storage.put("github:repositories", [
      {
        fullName: "example/project",
        defaultBranch: "main",
        private: true,
        description: null,
      },
    ]);
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });
  const prompts: string[] = [];
  const reactions: string[] = [];
  const reviews: { number: number; body: unknown }[] = [];
  const heads: Record<string, string> = {};

  const ownReview = [
    {
      commit_id: sha,
      user: { login: "dolly-test[bot]" },
      body: "Looks fine\n\n<!-- dolly:automatic-review -->",
    },
  ];

  mockFetch(async (url, init) => {
    const parsed = new URL(String(url));

    if (parsed.hostname === "api.openai.com") {
      prompts.push(String(init?.body));

      const item = {
        type: "message",
        id: "msg_review",
        role: "assistant",
        status: "completed",
        content: [
          {
            type: "output_text",
            text: "Looks good to me\n\nVERDICT: verdict=approve blocking=0 findings=0 confidence=5",
            annotations: [],
          },
        ],
      };

      const events = [
        {
          type: "response.created",
          response: { id: "resp_review", status: "in_progress", output: [] },
        },
        { type: "response.output_item.done", output_index: 0, item },
        {
          type: "response.completed",
          response: {
            id: "resp_review",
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

    if (parsed.pathname.endsWith("/installation")) return Response.json({ id: 7 });

    if (parsed.pathname === "/repos/example/project")
      return Response.json({ default_branch: "main", private: true });

    if (parsed.pathname.endsWith("/access_tokens"))
      return Response.json({
        token: "private-installation-token",
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });

    const reaction = parsed.pathname.match(/^\/repos\/example\/project\/issues\/(\d+)\/reactions$/);

    if (reaction) {
      reactions.push(`${reaction[1]}:${JSON.parse(String(init?.body)).content}`);

      return Response.json({ id: 1 }, { status: 201 });
    }

    if (parsed.pathname === "/app")
      return Response.json({ events: ["issue_comment", "pull_request"] });

    const head = parsed.pathname.match(/^\/repos\/example\/project\/pulls\/(\d+)$/);

    if (head)
      return Response.json({
        state: "open",
        head: {
          sha: heads[head[1]!] ?? sha,
          ref: "feature",
          repo: { full_name: "example/project" },
        },
      });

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

    const pull = parsed.pathname.match(/^\/repos\/example\/project\/pulls\/(\d+)\/reviews$/);

    if (pull) {
      if (init?.method === "GET") return Response.json(pull[1] === "9" ? ownReview : []);
      reviews.push({ number: Number(pull[1]), body: JSON.parse(String(init?.body)) });

      return Response.json({ id: 1 });
    }

    throw new Error(`Unexpected request to ${String(url)}`);
  });

  expect((await hook(pullRequest, "pull_request")).status).toBe(204);

  const created = await automationApi("", "POST", {
    name: "Review pull requests",
    prompt: `Also flag every TODO left in the diff.\n\n${REVIEW_INSTRUCTIONS}`,
    event: "pull_request",
    model: "gpt-6-sol",
  });

  expect(created.status).toBe(201);
  const automation = await created.json<ListedAutomation>();
  expect(automation).toMatchObject({ event: "pull_request", enabled: true, readOnly: true });

  for (const ignored of [
    { ...pullRequest, pull_request: { ...pullRequest.pull_request, draft: true } },
    {
      ...pullRequest,
      pull_request: { draft: false, head: { sha, repo: { full_name: "someone/project" } } },
    },
    { ...pullRequest, pull_request: { draft: false, head: { sha, repo: null } } },
    { ...pullRequest, sender: { login: "outsider", type: "User" } },
    { ...pullRequest, sender: { login: "trusted", type: "Bot" } },

    { ...pullRequest, sender: { login: "other-app[bot]", type: "Bot" } },
    { ...pullRequest, sender: { login: "dolly-test[bot]", type: "User" } },
    { ...pullRequest, action: "edited" },
  ])
    expect((await hook(ignored, "pull_request")).status).toBe(204);

  expect(
    (
      await hook(
        {
          ...pullRequest,
          repository: { full_name: "example/elsewhere" },
          pull_request: {
            draft: false,
            head: { sha, repo: { full_name: "example/elsewhere" } },
          },
        },
        "pull_request",
      )
    ).status,
  ).toBe(204);
  expect(reactions).toEqual([]);

  expect((await hook(pullRequest, "pull_request")).status).toBe(202);

  expect((await hook({ ...pullRequest, action: "reopened" }, "pull_request")).status).toBe(202);
  expect(reactions.filter((reaction) => reaction === "8:eyes")).toHaveLength(1);
  await expect.poll(() => reviews, { timeout: 15_000 }).toHaveLength(1);
  expect(reviews[0]).toEqual({
    number: 8,
    body: {
      commit_id: sha,
      body: expect.not.stringContaining("VERDICT"),
      event: "COMMENT",
      comments: [],
    },
  });
  expect(reviews[0]?.body).toMatchObject({ body: expect.stringContaining("Looks good to me") });
  expect(prompts).toHaveLength(1);

  expect(prompts[0]).toContain("Also flag every TODO left in the diff.");
  expect(prompts[0]).toContain("Review PR example/project#8");
  expect(prompts[0]).toContain(`(opened by @trusted, head ${sha})`);
  expect(prompts[0]).toContain("Blast radius: the worst bugs live OUTSIDE the diff");
  expect(prompts[0]).toContain("Adds the feature flag");
  expect(prompts[0]).toContain("VERDICT: verdict=");
  expect(prompts[0]).toContain(`commit_id ${sha}`);
  expect(prompts[0]).toContain("This session is read-only");

  expect(prompts[0]).toContain(PUBLIC_WRITE_RULE.split(": no names")[0]);
  expect(prompts[0]).toContain("MCP servers are not available in this session");

  // SAFETY: the mock above only records Responses API request bodies, whose input is an item array.
  const offered = (JSON.parse(prompts[0]).input as { type: string; tools?: { name: string }[] }[])
    .flatMap((item) => (item.type === "additional_tools" ? (item.tools ?? []) : []))
    .map((tool) => tool.name);

  expect(offered).toEqual(expect.arrayContaining(["shell", "read_file", "github", "workspace"]));

  for (const name of [
    "write_file",
    "edit_file",
    "preview",
    "spawn_task",
    "schedule_prompt",
    "mcp",
    "automations",
    "connections",
  ])
    expect(offered).not.toContain(name);

  expect(JSON.parse(prompts[0]!).model).toBe("gpt-6-sol");
  await expect.poll(() => reactions).toEqual(["8:eyes", "8:rocket"]);

  const threads = await (
    await SELF.fetch("https://worker/api/integrations/github/threads", { headers })
  ).json<{ thread: string; deliveries: { commentId: string; outcome: string | null }[] }[]>();

  expect(
    threads.find((thread) => thread.thread === `review:example/project#8@${sha}`)?.deliveries,
  ).toEqual([expect.objectContaining({ commentId: `review:${sha}`, outcome: "completed" })]);

  const sessions = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const state = await agent["harness"].snapshot(GitHubThreads, BACKGROUND_CONTEXT);
    const reviewed = state?.threads[`review:example/project#8@${sha}`];

    if (!reviewed?.id) throw new Error("Expected a review session");

    return {
      review: await agent["isReadOnly"](reviewed.id),
      commands: state?.threads["example/project#8"],
    };
  });

  expect(sessions).toEqual({ review: true, commands: undefined });

  const reviewSession = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const state = await agent["harness"].snapshot(GitHubThreads, BACKGROUND_CONTEXT);

    return String(state?.threads[`review:example/project#8@${sha}`]?.id);
  });

  await expect
    .poll(async () => (await listAutomations()).find((item) => item.id === automation.id)?.runs)
    .toEqual([
      {
        trigger: "pull_request",
        at: expect.any(Number),
        status: "succeeded",
        sessionId: reviewSession,
        summary: `example/project#8 at ${sha.slice(0, 7)}`,
      },
    ]);

  const listed = await (
    await SELF.fetch("https://worker/api/sessions", { headers })
  ).json<SavedSession[]>();

  const reviewId = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const state = await agent["harness"].snapshot(GitHubThreads, BACKGROUND_CONTEXT);

    return String(state?.threads[`review:example/project#8@${sha}`]?.id);
  });

  expect(listed.filter((session) => session.automation).map((session) => session.id)).toEqual([
    reviewId,
  ]);

  expect(
    (await hook({ ...pullRequest, action: "ready_for_review", number: 9 }, "pull_request")).status,
  ).toBe(202);
  await expect.poll(() => reactions, { timeout: 15_000 }).toContain("9:rocket");
  expect(reviews).toHaveLength(1);

  expect(
    (
      await hook(
        { ...pullRequest, number: 11, sender: { login: "dolly-test[bot]", type: "Bot" } },
        "pull_request",
      )
    ).status,
  ).toBe(202);
  await expect.poll(() => reactions, { timeout: 15_000 }).toContain("11:rocket");
  expect(reviews.map((review) => review.number)).toEqual([8, 11]);
  expect(prompts.at(-1)).toContain("Review PR example/project#11");
  expect(prompts.at(-1)).toContain("(opened by @dolly-test[bot]");

  const pushed = "b".repeat(40);
  heads["8"] = pushed;

  const synchronize = {
    ...pullRequest,
    action: "synchronize",
    pull_request: {
      ...pullRequest.pull_request,
      head: { ...pullRequest.pull_request.head, sha: pushed },
    },
  };

  expect((await hook(synchronize, "pull_request")).status).toBe(202);
  await expect.poll(() => reviews, { timeout: 15_000 }).toHaveLength(3);
  expect(reviews[2]).toMatchObject({ number: 8, body: { commit_id: pushed } });
  expect(prompts.at(-1)).toContain("You previously reviewed PR example/project#8");
  expect(prompts.at(-1)).toContain("New commits have been pushed (by @trusted");
  expect(prompts.at(-1)).toContain(`You reviewed \`${sha.slice(0, 7)}\``);
  expect(prompts.at(-1)).toContain(`You last reviewed \`${sha.slice(0, 12)}\``);

  expect(prompts.at(-1)).not.toContain("Looks good to me");

  const sessionsByHead = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const state = await agent["harness"].snapshot(GitHubThreads, BACKGROUND_CONTEXT);

    return [sha, pushed].map((head) => state?.threads[`review:example/project#8@${head}`]?.id);
  });

  expect(sessionsByHead[0]).toBeDefined();
  expect(sessionsByHead[1]).toBeDefined();
  expect(sessionsByHead[0]).not.toBe(sessionsByHead[1]);

  const promptCount = prompts.length;
  heads["8"] = "c".repeat(40);
  expect(
    (
      await hook(
        {
          ...synchronize,
          pull_request: {
            ...synchronize.pull_request,
            head: { ...synchronize.pull_request.head, sha: "d".repeat(40) },
          },
        },
        "pull_request",
      )
    ).status,
  ).toBe(202);
  await expect
    .poll(
      async () =>
        (
          await (
            await SELF.fetch("https://worker/api/integrations/github/threads", { headers })
          ).json<
            { thread: string; deliveries: { commentId: string; outcome: string | null }[] }[]
          >()
        ).find((thread) => thread.thread === `review:example/project#8@${"d".repeat(40)}`)
          ?.deliveries,
      { timeout: 15_000 },
    )
    .toContainEqual(
      expect.objectContaining({ commentId: `review:${"d".repeat(40)}`, outcome: "completed" }),
    );
  expect(prompts).toHaveLength(promptCount);
  expect(reviews).toHaveLength(3);

  expect(
    (await listAutomations())
      .find((item) => item.id === automation.id)
      ?.runs.map((run) => run.summary),
  ).toEqual([
    `example/project#8 at ${"d".repeat(7)}`,
    `example/project#8 at ${pushed.slice(0, 7)}`,
    `example/project#11 at ${sha.slice(0, 7)}`,
    `example/project#9 at ${sha.slice(0, 7)}`,
    `example/project#8 at ${sha.slice(0, 7)}`,
  ]);

  expect((await automationApi(`/${automation.id}`, "PUT", { enabled: false })).status).toBe(200);
  expect((await hook({ ...pullRequest, number: 10 }, "pull_request")).status).toBe(204);

  expect(
    (await automationApi(`/${automation.id}`, "PUT", { event: null, readOnly: false })).status,
  ).toBe(200);
  expect(
    (await listAutomations())
      .find((item) => item.id === automation.id)
      ?.runs.map((run) => run.status),
  ).toEqual(["succeeded", "succeeded", "succeeded", "succeeded", "succeeded"]);
  expect(
    (await automationApi(`/${automation.id}/run`, "POST", { requestId: crypto.randomUUID() }))
      .status,
  ).toBe(202);
}, 30_000);

it("starts a /dolly command's session in an object of its own, and delivers it once", async () => {
  const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:anthropic");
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
  });

  await runInDurableObject(env.AGENT.getByName("owner"), (agent) =>
    agent.setSessionObjects(false, undefined, { github: true }),
  );

  const posted: string[] = [];
  const reactions: string[] = [];

  mockFetch(async (url, init) => {
    const parsed = new URL(String(url));

    if (parsed.hostname === "api.openai.com") {
      const item = {
        type: "message",
        id: "msg_object",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "Read it.", annotations: [] }],
      };

      const events = [
        {
          type: "response.created",
          response: { id: "resp_object", status: "in_progress", output: [] },
        },
        { type: "response.output_item.done", output_index: 0, item },
        {
          type: "response.completed",
          response: {
            id: "resp_object",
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

    if (parsed.pathname === "/repos/example/project/pulls/3")
      return Response.json({ head: { sha, ref: "feature" }, state: "open", base: { ref: "main" } });

    if (parsed.pathname.endsWith("/reactions")) {
      reactions.push(`${JSON.parse(String(init?.body)).content}:${parsed.pathname}`);

      return Response.json({ id: 1 }, { status: 201 });
    }

    if (parsed.pathname === "/repos/example/project/issues/3/comments") {
      if (init?.method === "GET") return Response.json([]);

      posted.push(JSON.parse(String(init?.body)).body);

      return Response.json({ id: 1 });
    }

    throw new Error(`Unexpected request to ${String(url)}`);
  });

  expect((await hook(payload)).status).toBe(202);

  await expect.poll(() => posted, { timeout: 20_000 }).toHaveLength(1);
  expect(posted[0]).toContain("Read it.");

  const thread = await runInDurableObject(env.AGENT.getByName("owner"), (agent) =>
    agent["harness"]
      .snapshot(GitHubThreads, BACKGROUND_CONTEXT)
      .then((state) => state?.threads["example/project#3"]),
  );

  expect(thread?.publicId).toHaveLength(16);
  expect(thread?.id).toBeUndefined();

  const inbox = (deliveryKey: string) =>
    runInDurableObject(
      env.GITHUB_INBOX.getByName(githubInboxName("example/project#3")),
      (_, state) => state.storage.get(`seen:${deliveryKey}`),
    );

  expect(await inbox("123")).toBeGreaterThan(0);
  expect(Object.keys(thread?.events ?? {})).toEqual([]);

  expect((await hook(payload)).status).toBe(202);
  await new Promise((resolve) => setTimeout(resolve, 500));
  expect(posted).toHaveLength(1);

  expect(reactions.filter((reaction) => reaction.startsWith("eyes:"))).toHaveLength(1);
  expect(reactions.filter((reaction) => reaction.startsWith("rocket:"))).toHaveLength(1);

  await runInDurableObject(env.AGENT.getByName("owner"), (agent) =>
    agent.setSessionObjects(false, undefined, {}),
  );

  expect(
    (
      await hook({
        ...payload,
        comment: { ...payload.comment, id: 124, body: "/dolly And the tests" },
      })
    ).status,
  ).toBe(202);

  await expect.poll(() => posted, { timeout: 20_000 }).toHaveLength(2);
  expect(posted[1]).toContain("Read it.");

  const hosted = await runInDurableObject(env.AGENT.getByName("owner"), (agent) =>
    agent["harness"]
      .snapshot(GitHubThreads, BACKGROUND_CONTEXT)
      .then((state) => state?.threads["example/project#3"]),
  );

  expect(hosted?.publicId).toBe(thread?.publicId);
  expect(await inbox("124")).toBeGreaterThan(0);
  expect(Object.keys(hosted?.events ?? {})).toEqual([]);

  await runInDurableObject(env.AGENT.getByName("owner"), (agent) =>
    agent["harness"].commit(async (tx) => {
      const state = await tx.doc(GitHubThreads);

      state.threads["example/project#3"] = { publicId: "not-a-session", events: {} };
    }, BACKGROUND_CONTEXT),
  );

  expect(
    (
      await hook({
        ...payload,
        comment: { ...payload.comment, id: 125, body: "/dolly Recover the thread" },
      })
    ).status,
  ).toBe(202);

  await expect.poll(() => posted, { timeout: 20_000 }).toHaveLength(2);
  expect(posted[1]).toContain("Read it.");

  const recovered = await runInDurableObject(env.AGENT.getByName("owner"), (agent) =>
    agent["harness"]
      .snapshot(GitHubThreads, BACKGROUND_CONTEXT)
      .then((state) => state?.threads["example/project#3"]),
  );

  expect(recovered?.id).toBeDefined();
  expect(recovered?.publicId).toBeUndefined();
  expect(Object.keys(recovered?.events ?? {})).toEqual(["125"]);
}, 60_000);

it("reviews a pull request from a session in its own object, prompt and hand-off in owner", async () => {
  const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:anthropic");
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
  });

  await runInDurableObject(env.AGENT.getByName("owner"), (agent) =>
    agent.setSessionObjects(false, undefined, { github: true }),
  );

  const prompts: string[] = [];
  const reviews: { number: number; body: { commit_id: string; body: string } }[] = [];

  mockFetch(async (url, init) => {
    const parsed = new URL(String(url));

    if (parsed.hostname === "api.openai.com") {
      prompts.push(String(init?.body));

      const item = {
        type: "message",
        id: "msg_object_review",
        role: "assistant",
        status: "completed",
        content: [
          {
            type: "output_text",
            text: "Looks good to me\n\nVERDICT: verdict=approve blocking=0 findings=0 confidence=5",
            annotations: [],
          },
        ],
      };

      const events = [
        {
          type: "response.created",
          response: { id: "resp_object_review", status: "in_progress", output: [] },
        },
        { type: "response.output_item.done", output_index: 0, item },
        {
          type: "response.completed",
          response: {
            id: "resp_object_review",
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

    if (parsed.pathname === "/repos/example/project/pulls/8")
      return Response.json({
        state: "open",
        head: { sha, ref: "feature", repo: { full_name: "example/project" } },
      });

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

    const pull = parsed.pathname.match(/^\/repos\/example\/project\/pulls\/(\d+)\/reviews$/);

    if (pull) {
      if (init?.method === "GET") return Response.json([]);

      reviews.push({ number: Number(pull[1]), body: JSON.parse(String(init?.body)) });

      return Response.json({ id: 1 });
    }

    if (parsed.pathname.endsWith("/reactions")) return Response.json({ id: 1 }, { status: 201 });

    throw new Error(`Unexpected request to ${String(url)}`);
  });

  const created = await automationApi("", "POST", {
    name: "Review pull requests",
    prompt: REVIEW_INSTRUCTIONS,
    event: "pull_request",
  });

  expect(created.status).toBe(201);
  expect((await hook(pullRequest, "pull_request")).status).toBe(202);

  await expect.poll(() => reviews, { timeout: 30_000 }).toHaveLength(1);

  expect(reviews[0]).toEqual({
    number: 8,
    body: {
      commit_id: sha,
      body: expect.stringContaining("Looks good to me"),
      event: "COMMENT",
      comments: [],
    },
  });
  expect(reviews[0].body.body).not.toContain("VERDICT");

  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain("rigorous, codebase-aware review");

  await expect
    .poll(
      () =>
        runInDurableObject(env.AGENT.getByName("owner"), (agent) =>
          agent["harness"]
            .snapshot(ReviewHandoffs, BACKGROUND_CONTEXT)
            .then((state) => state?.pulls["example/project#8"]?.lastReview),
        ),
      { timeout: 15_000 },
    )
    .toMatchObject({ blocking: 0, findings: 0, confidence: 5, sha });
}, 60_000);

it("keeps one pull request automation, and makes the old Settings > GitHub switch into it", async () => {
  let events = ["issue_comment"];

  mockFetch(async (url) =>
    new URL(String(url)).pathname === "/app" ? Response.json({ events }) : Response.json({ id: 7 }),
  );

  const review = {
    name: "Review pull requests",
    prompt: REVIEW_INSTRUCTIONS,
    event: "pull_request",
  };

  const error = async (response: Response) => (await response.json<{ error: string }>()).error;

  events = ["issue_comment", "pull_request"];
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("github:webhook");
  });

  const unconfigured = await automationApi("", "POST", review);
  expect(unconfigured.status).toBe(400);
  expect(await error(unconfigured)).toContain("Set the ingress URL");
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("github:webhook", profile);
  });
  events = ["issue_comment"];

  const refused = await automationApi("", "POST", review);
  expect(refused.status).toBe(400);
  expect(await error(refused)).toContain("Enable Pull request events");

  const paused = await automationApi("", "POST", { ...review, enabled: false });
  expect(paused.status).toBe(201);
  const { id } = await paused.json<ListedAutomation>();
  expect((await automationApi(`/${id}`, "PUT", { enabled: true })).status).toBe(400);

  expect((await automationApi(`/${id}`, "PUT", { prompt: "Only look for bugs." })).status).toBe(
    200,
  );

  events = ["issue_comment", "pull_request"];
  expect((await automationApi(`/${id}`, "PUT", { enabled: true })).status).toBe(200);

  const second = await automationApi("", "POST", { ...review, name: "Second", enabled: false });
  expect(second.status).toBe(400);
  expect(await error(second)).toContain(`"Review pull requests" already runs when`);

  const invalid: { [key: string]: Json }[] = [
    { schedule: "0 9 * * *" },
    { webhook: true },
    { workspace: { repository: "example/project" } },
    { mcpServers: ["sentry"] },
  ];

  for (const body of invalid) expect((await automationApi(`/${id}`, "PUT", body)).status).toBe(400);

  const run = await automationApi(`/${id}/run`, "POST", { requestId: crypto.randomUUID() });
  expect(run.status).toBe(409);
  expect(await error(run)).toContain("can't be run by hand");

  await clearAutomations();

  for (let index = 0; index < 50; index++)
    expect(
      (await automationApi("", "POST", { name: `Manual ${index}`, prompt: "Report" })).status,
    ).toBe(201);

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("github:webhook", { ...profile, reviews: true });
    await state.storage.put("settings:review-model", "gpt-6-sol");
    await state.storage.delete("migration:review-automation");
  });

  for (let restart = 0; restart < 2; restart++) {
    await abortAllDurableObjects();
    const listed = await listAutomations();
    expect(listed).toHaveLength(51);
    expect(listed.filter((item) => item.event)).toEqual([
      expect.objectContaining({
        name: "Review pull requests",
        prompt: REVIEW_INSTRUCTIONS,
        event: "pull_request",
        enabled: true,
        readOnly: true,
        model: "gpt-6-sol",
      }),
    ]);
  }

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    expect(await state.storage.get("settings:review-model")).toBeUndefined();
  });
}, 30_000);
