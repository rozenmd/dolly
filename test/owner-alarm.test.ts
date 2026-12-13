import { createPrivateKey } from "node:crypto";
import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createRegistry,
  defineExtension,
  defineTask,
  Harness,
  type ConversationId,
} from "@earendil-works/pi-durable";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { Agent } from "../src/agent";

const owner = () => env.AGENT.getByName("owner");
const repository = "example/project";
const secret = "test-webhook-secret-at-least-32-characters";
const sha = "a".repeat(40);
const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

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

if (!("privateKey" in pair)) throw new Error("Expected RSA key pair");

const privateKey = await crypto.subtle.exportKey("pkcs8", pair.privateKey);

if (!(privateKey instanceof ArrayBuffer)) throw new Error("Expected PKCS8 bytes");

const pem = createPrivateKey(
  `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...new Uint8Array(privateKey)))}\n-----END PRIVATE KEY-----`,
)
  .export({ type: "pkcs1", format: "pem" })
  .toString();

const key = await crypto.subtle.importKey(
  "raw",
  new TextEncoder().encode(secret),
  { name: "HMAC", hash: "SHA-256" },
  false,
  ["sign"],
);

const deadlineTask = defineTask<
  { at: number },
  { phase: "sleep" } | { phase: "done" },
  { fired: true }
>({
  name: "test.owner-alarm-deadline",
  version: 1,
  initial: () => ({ phase: "sleep" }),
  abort: (_, runtime, context) =>
    runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context),
  phases: {
    sleep: (task, runtime, context) =>
      runtime.sleepUntil(task.input.at, { phase: "done" }, context),
    done: (_, runtime, context) =>
      runtime.commit(
        () => ({ status: "terminal", outcome: { status: "completed", result: { fired: true } } }),
        context,
      ),
  },
});

const extension = defineExtension({ name: "owner-alarm-fixture", tasks: [deadlineTask] });

let start = 0;
let workflowReads = 0;
let complete = false;

function time(at: number) {
  vi.setSystemTime(at);
}

beforeEach(async () => {
  start = Math.ceil((Date.now() + 3_600_000) / 60_000) * 60_000;
  workflowReads = 0;
  complete = false;
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  const open = Harness.open;
  vi.spyOn(Harness, "open").mockImplementation((storage, options, ...args) => {
    const registry = createRegistry();

    for (const installed of options.registry.snapshot().installed()) registry.install(installed);

    registry.install(extension);

    return open(storage, { ...options, registry }, ...args);
  });
  await abortAllDurableObjects();
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("github:connected", {
      app: { id: 42, slug: "dolly-test", pem, owner: { login: "example" } },
    });
    await state.storage.put("github:accounts", ["example"]);
    await state.storage.put("github:webhook", { secret, senders: [] });
  });
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const { pathname } = new URL(input instanceof Request ? input.url : String(input));

    if (pathname === `/repos/${repository}/installation`) return Response.json({ id: 7 });

    if (pathname === "/app/installations/7/access_tokens")
      return Response.json(
        { token: "fixture", expires_at: new Date(start + 3_600_000).toISOString() },
        { status: 201 },
      );

    if (pathname === `/repos/${repository}/actions/runs/42`) {
      workflowReads++;

      return Response.json({
        id: 42,
        name: "Build",
        status: complete ? "completed" : "in_progress",
        conclusion: complete ? "success" : null,
        html_url: `https://github.com/${repository}/actions/runs/42`,
        head_sha: sha,
      });
    }

    if (pathname === `/repos/${repository}/actions/runs/42/jobs`)
      return Response.json({ jobs: [] });

    if (pathname.endsWith("/responses")) {
      const item = {
        type: "message",
        id: "msg_alarm",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "Received wake", annotations: [] }],
      };

      return new Response(
        [
          {
            type: "response.created",
            response: { id: "resp_alarm", status: "in_progress", output: [] },
          },
          { type: "response.output_item.done", item },
          {
            type: "response.completed",
            response: {
              id: "resp_alarm",
              status: "completed",
              output: [item],
              usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
            },
          },
        ]
          .map((event) => `data: ${JSON.stringify(event)}\n\n`)
          .join(""),
        { headers: { "Content-Type": "text/event-stream" } },
      );
    }

    throw new Error(`Unexpected fetch: ${pathname}`);
  });
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function hook(number: number) {
  const body = new TextEncoder().encode(
    JSON.stringify({
      action: "completed",
      repository: { full_name: repository },
      installation: { id: 7 },
      check_run: { head_sha: "b".repeat(40), conclusion: "failure", pull_requests: [{ number }] },
    }),
  );

  if (!(body.buffer instanceof ArrayBuffer)) throw new Error("Expected ArrayBuffer");
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, body));
  expect(
    await owner().githubWebhook(
      body.buffer,
      `sha256=${Array.from(signature, (byte) => byte.toString(16).padStart(2, "0")).join("")}`,
      "check_run",
    ),
  ).toEqual({ status: 202 });
}

async function measure() {
  const invocations = vi.spyOn(Agent.prototype, "alarm");

  const { sets, deletes } = await runInDurableObject(owner(), (_, state) => {
    const prototype: DurableObjectStorage = Object.getPrototypeOf(state.storage);

    return { sets: vi.spyOn(prototype, "setAlarm"), deletes: vi.spyOn(prototype, "deleteAlarm") };
  });

  return { invocations, sets, deletes };
}

const alarm = () => runInDurableObject(owner(), (_, state) => state.storage.getAlarm());

async function session() {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: start + 86_400_000,
    }),
  );
  const result = await owner().createSession({});

  if (!("id" in result)) throw new Error(JSON.stringify(result));

  const conversation = await runInDurableObject(owner(), (_, state) =>
    state.storage.get<ConversationId>(`session:${result.id}`),
  );

  if (conversation === undefined) throw new Error("Session alias missing");

  return { id: result.id, conversation };
}

function deadline(conversation: ConversationId, at: number) {
  return runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(
      (tx) =>
        tx.createTask(
          deadlineTask,
          { at },
          { ownership: { kind: "conversation" }, conversationId: conversation, background: true },
        ),
      BACKGROUND_CONTEXT,
    ),
  );
}

async function fire(at: number, cold = false) {
  await expect.poll(alarm).toBe(at);

  if (cold) await abortAllDurableObjects();
  time(at + 1);
  expect(await runDurableObjectAlarm(owner())).toBe(true);
}

it("does not slide a watchdog during twenty unmatched signed CI events", async () => {
  const { invocations, sets, deletes } = await measure();

  for (let i = 0; i < 20; i++) {
    time(start + i);
    await hook(i + 1);
  }

  expect.soft(invocations).not.toHaveBeenCalled();
  expect.soft(deletes).not.toHaveBeenCalled();
  expect.soft(sets.mock.calls).toEqual([[start + 60_000]]);
  expect.soft(await alarm()).toBe(start + 60_000);
});

it("does not persist the due automation alarm again and keeps the next real run", async () => {
  const due = start + 60_000;
  const next = due + 120_000;

  const first = await owner().automationCreate({
    name: "First",
    prompt: "Check the build",
    runAt: new Date(due).toISOString(),
  });

  expect(first).toHaveProperty("id");
  expect(
    await owner().automationCreate({
      name: "Next",
      prompt: "Check again",
      runAt: new Date(next).toISOString(),
    }),
  ).toHaveProperty("id");
  const { invocations, sets, deletes } = await measure();
  await fire(due);
  expect.soft(invocations).toHaveBeenCalledTimes(1);
  expect.soft(deletes).toHaveBeenCalledTimes(1);
  expect.soft(sets.mock.calls).toEqual([[due + 60_001], [next]]);
  expect.soft(await alarm()).toBe(next);
});

it("preserves an earlier deadline during unmatched CI traffic and dispatches each pending wake after eviction", async () => {
  const { id, conversation } = await session();
  const scheduled = start + 75_000;
  const harnessAt = start + 40_000;
  const ciAt = start + 15_000;
  const task = await deadline(conversation, harnessAt);
  expect(
    await owner().schedulePrompt(id, {
      content: "Check the scheduled task",
      at: new Date(scheduled).toISOString(),
      requestId: crypto.randomUUID(),
    }),
  ).toHaveProperty("id");

  const waiting = await runInDurableObject(owner(), (agent) =>
    agent["ciWaiter"].waitFor(conversation, { kind: "workflow_run", repository, run_id: 42 }),
  );

  expect(waiting).toHaveProperty("id");
  await expect.poll(alarm).toBe(ciAt);
  expect(workflowReads).toBe(1);
  const { invocations, sets, deletes } = await measure();

  for (let i = 0; i < 20; i++) {
    time(start + i + 1);
    await hook(i + 1);
  }

  expect.soft(sets).not.toHaveBeenCalled();
  expect.soft(deletes).not.toHaveBeenCalled();
  expect.soft(invocations).not.toHaveBeenCalled();
  expect.soft(await alarm()).toBe(ciAt);

  complete = true;
  await fire(ciAt, true);
  await expect.poll(() => workflowReads).toBe(2);
  await expect.poll(() => owner().ciWait(id)).toEqual({ wait: null });

  await fire(harnessAt, true);
  await expect
    .poll(() =>
      runInDurableObject(owner(), (agent) => agent["harness"].getTask(task, BACKGROUND_CONTEXT)),
    )
    .toMatchObject({
      state: { status: "terminal", outcome: { status: "completed", result: { fired: true } } },
    });

  await fire(scheduled, true);
  await expect.poll(() => owner().scheduledPrompts(id)).toMatchObject({ scheduled: [] });
  await expect
    .poll(async () => JSON.stringify(await owner().transcript(id)))
    .toContain("Check the scheduled task");
  expect(invocations).toHaveBeenCalledTimes(3);
});

it.each([50, 200])(
  "keeps a due watchdog when a webhook arrives %d ms after it was due",
  async (delay) => {
    const { conversation } = await session();
    const watchdogAt = start + 60_000;
    const deadlineAt = watchdogAt + 100;
    const task = await deadline(conversation, deadlineAt);

    await expect.poll(alarm).toBe(deadlineAt);
    await hook(1);
    expect(await alarm()).toBe(watchdogAt);

    const { invocations, sets, deletes } = await measure();

    const deliveryAt = watchdogAt + delay;

    time(deliveryAt);
    await hook(2);
    expect.soft(sets).not.toHaveBeenCalled();
    expect.soft(deletes).not.toHaveBeenCalled();
    expect.soft(invocations).not.toHaveBeenCalled();
    expect.soft(await alarm()).toBe(watchdogAt);

    time(Math.max(deliveryAt, deadlineAt));
    expect(await runDurableObjectAlarm(owner())).toBe(true);
    await expect
      .poll(() =>
        runInDurableObject(owner(), (agent) => agent["harness"].getTask(task, BACKGROUND_CONTEXT)),
      )
      .toMatchObject({ state: { status: "terminal", outcome: { result: { fired: true } } } });
    expect(invocations).toHaveBeenCalledTimes(1);
  },
);

it("resumes overdue harness work on an unmatched webhook when no alarm remains", async () => {
  const { conversation } = await session();
  const deadlineAt = start + 15_000;
  const task = await deadline(conversation, deadlineAt);

  await expect.poll(alarm).toBe(deadlineAt);
  await runInDurableObject(owner(), async (agent, state) => {
    await state.storage.deleteAlarm();
    agent["armedAt"] = undefined;
  });
  expect(await alarm()).toBeNull();

  const { invocations } = await measure();

  time(deadlineAt + 1);
  await hook(1);
  await expect
    .poll(() =>
      runInDurableObject(owner(), (agent) => agent["harness"].getTask(task, BACKGROUND_CONTEXT)),
    )
    .toMatchObject({ state: { status: "terminal", outcome: { result: { fired: true } } } });
  expect(invocations).not.toHaveBeenCalled();
});

it("keeps a follow-up harness wake while an overdue automation save is still committing", async () => {
  const { conversation } = await session();
  const due = start + 120_000;
  const harnessAt = due + 15_000;
  const task = await deadline(conversation, harnessAt);

  await expect.poll(alarm).toBe(harnessAt);

  await runInDurableObject(owner(), async (agent, state) => {
    const harness = agent["harness"];
    const commit = harness.commit.bind(harness);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();

    const stall = vi.spyOn(harness, "commit").mockImplementationOnce(async (...args) => {
      entered.resolve();
      await release.promise;

      return await commit(...args);
    });

    const save = agent.automationCreate({
      name: "Overdue save",
      prompt: "Run once",
      runAt: new Date(due).toISOString(),
    });

    await entered.promise;
    expect(await state.storage.getAlarm()).toBe(due);
    time(due + 1);
    await state.storage.deleteAlarm();
    let returned = false;

    const dispatch = Promise.resolve(
      agent.alarm({ scheduledTime: due, isRetry: false, retryCount: 0 }),
    ).then(() => {
      returned = true;
    });

    try {
      await vi.waitFor(() => {
        expect(returned).toBe(true);
      });
      const followUp = await state.storage.getAlarm();

      if (followUp === null) throw new Error("Pending save stranded the harness wake");
      expect(followUp).toBeLessThanOrEqual(harnessAt);
      time(harnessAt);
      await state.storage.deleteAlarm();
      await agent.alarm({ scheduledTime: followUp, isRetry: false, retryCount: 0 });
      await expect
        .poll(() => harness.getTask(task, BACKGROUND_CONTEXT))
        .toMatchObject({
          state: { status: "terminal", outcome: { status: "completed", result: { fired: true } } },
        });
    } finally {
      release.resolve();
      await Promise.all([dispatch, save]);
      stall.mockRestore();
    }
  });
});
