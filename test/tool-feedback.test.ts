import { env } from "cloudflare:workers";
import { SELF, abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { Papercuts } from "../src/papercuts";
import { Sandbox } from "../src/sandbox";
import type { GitHubRequest } from "../src/github-contracts";
import { shellJobFiles } from "../src/shell-job";

const owner = () => env.AGENT.getByName("owner");

beforeEach(async () => {
  await signIn();
  const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

async function session() {
  const response = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });

  return (await response.json<{ id: string }>()).id;
}

async function callTools(id: string, calls: { name: string; args: object }[]) {
  let turn = 0;
  mockFetch(async () => {
    const index = turn++;
    const call = calls[index];

    const item = call
      ? {
          type: "function_call",
          id: `fc_${index}`,
          call_id: `call_${index}`,
          name: call.name,
          arguments: JSON.stringify(call.args),
        }
      : {
          type: "message",
          id: "msg_done",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "Feedback test done", annotations: [] }],
        };

    const events = [
      {
        type: "response.created",
        response: { id: `resp_${index}`, status: "in_progress", output: [] },
      },
      { type: "response.output_item.done", output_index: 0, item },
      {
        type: "response.completed",
        response: {
          id: `resp_${index}`,
          status: "completed",
          output: [item],
          usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
        },
      },
    ];

    return new Response(
      events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const url = `https://worker/api/sessions/${id}`;
  expect(
    (
      await SELF.fetch(`${url}/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({ content: "Exercise tool feedback", requestId: crypto.randomUUID() }),
      })
    ).status,
  ).toBe(202);

  const transcript = async () =>
    (await SELF.fetch(url, { headers })).json<{
      entries: {
        model?: {
          role: string;
          toolName?: string;
          isError?: boolean;
          content: { text?: string }[];
        }[];
      }[];
    }>();

  await expect
    .poll(async () => JSON.stringify(await transcript()), { timeout: 4000 })
    .toContain("Feedback test done");

  const results = (await transcript()).entries
    .flatMap(({ model }) => model ?? [])
    .filter(({ role }) => role === "toolResult");

  expect(results.map(({ toolName }) => toolName)).toEqual(calls.map(({ name }) => name));

  return results;
}

function offeredTool(id: string, name: string) {
  return runInDurableObject(owner(), async (agent, state) => {
    const conversationId = (await state.storage.get<ConversationId>(`session:${id}`))!;
    const conversation = (await agent["harness"].conversation(conversationId, BACKGROUND_CONTEXT))!;
    const { tools } = await conversation.agent(BACKGROUND_CONTEXT);
    const tool = tools.find((tool) => tool.name === name);

    if (!tool) throw new Error(`Missing ${name} declaration`);

    return { description: tool.description, parameters: tool.parameters };
  });
}

it("rejects flat and mixed GitHub calls with the wrapper example and dispatches only nested calls with valid offsets", async () => {
  const dispatched = vi.fn();
  await runInDurableObject(owner(), (agent) => {
    Object.assign(agent, {
      githubForSession: async (_id: string, input: typeof GitHubRequest.Type) => {
        dispatched(input);

        return { ok: true, result: { kind: "repositories", repositories: [] } };
      },
    });
  });
  const id = await session();
  const operation = { action: "list_pull_request_files", repository: "owner/repo", number: 123 };
  const jobLog = { action: "read_job_log", repository: "owner/repo", job_id: 123 };
  const wrapped = { operation };

  const args = [
    operation,
    { ...operation, ...wrapped },
    wrapped,
    { operation: jobLog },
    ...[1, 9, 0, -1].map((offset) => ({ operation: { ...jobLog, offset } })),
  ];

  const results = await callTools(
    id,
    args.map((args) => ({ name: "github", args })),
  );

  expect(dispatched.mock.calls.map(([input]) => input)).toEqual(args.slice(2, 6));

  const wrapper =
    'Wrap all GitHub arguments in operation: {"operation":{"action":"list_pull_request_files","repository":"owner/repo","number":123}}';

  const offset = "offset is 1-based: use 1 for the first line, omit it for the tail";
  expect(results.map(({ isError }) => isError)).toEqual([
    true,
    true,
    false,
    false,
    false,
    false,
    true,
    true,
  ]);

  for (const result of results.slice(0, 2)) expect(result.content[0]?.text).toContain(wrapper);

  for (const result of results.slice(-2)) expect(result.content[0]?.text).toContain(offset);
  const github = await offeredTool(id, "github");
  expect(github.description.startsWith(wrapper)).toBe(true);
  expect(github.description).toContain(offset);
  expect(github.description).toContain("The only top-level key is operation");

  for (const result of results.slice(0, 2))
    expect(result.content[0]?.text).toContain("The only top-level key is operation");
});

it("dispatches a message at the Unicode character cap and rejects cap plus one without echoing it", async () => {
  const dispatched = vi.fn();
  await runInDurableObject(owner(), (agent) => {
    Object.assign(agent["coordination"], {
      send: (_id: string, input: { message: string }) => {
        dispatched(input.message);

        return Effect.succeed({
          ok: true,
          deliveryId: "test-delivery",
          status: "sent",
          message: "Delivered",
        });
      },
    });
  });
  const id = await session();
  const cap = "🙂".repeat(32_768);
  const marker = "[not for the tool result]";
  const oversized = `${marker}${cap.slice(2 * (marker.length - 1))}`;

  const results = await callTools(
    id,
    [cap, oversized].map((message) => ({
      name: "send_to_session",
      args: { id: "receiver", message },
    })),
  );

  expect(dispatched.mock.calls).toEqual([[cap]]);
  expect(results[0]).toMatchObject({
    isError: false,
    content: [{ text: expect.stringContaining("status=sent") }],
  });

  const hint =
    "Send a summary with a path or link the recipient can read, or split it into numbered parts (1/N, 2/N, …), each at most 32,768 characters.";

  expect(results[1]?.isError).toBe(true);
  const text = results[1]?.content[0]?.text;
  expect(text?.includes(`Message exceeds 32,768 characters. ${hint}`)).toBe(true);
  expect(text?.includes(marker)).toBe(false);
  expect(text?.length).toBeLessThan(400);

  const recorded = (await failureSummary()).groups.find(
    ({ source }) => source === "tool:send_to_session",
  );

  expect(recorded).toMatchObject({ count: 1, sample_message: expect.stringContaining(hint) });
  expect(recorded?.sample_message).not.toContain(marker);
  expect(recorded?.sample_message).not.toContain("🙂");
  expect((await offeredTool(id, "send_to_session")).parameters).toMatchObject({
    properties: { message: { description: expect.stringContaining(hint), maxLength: 32_768 } },
  });
});

const job = { id: "job-example", command: "example-command", startedAt: 1 };
const outcome = { state: "exited", finishedAt: 2 };
const streams = { stdout: "out", stderr: "err" };

it.each([
  {
    label: "acknowledged TERM with a matching supervisor report",
    report: { exitCode: 143, stopped: true, stopSignalMatched: true },
    failures: 0,
  },
  {
    label: "acknowledged KILL with a matching supervisor report",
    report: { exitCode: 137, stopped: true, stopSignalMatched: true },
    failures: 0,
  },
  {
    label: "cached exited status after an acknowledged TERM",
    report: { exitCode: 143, stopped: true, stopSignalMatched: true },
    cachedStatus: true,
    failures: 0,
  },
  {
    label: "not running after a successful natural exit",
    report: { exitCode: 0 },
    acknowledgement: "not running",
    failures: 0,
  },
  {
    label: "natural signal exit racing a stop request that was not delivered",
    report: { exitCode: 143 },
    acknowledgement: "not running",
    failures: 2,
  },
  {
    label: "matching supervisor report when stop was not delivered",
    report: { exitCode: 143, stopped: true, stopSignalMatched: true },
    acknowledgement: "not running",
    failures: 2,
  },
  {
    label: "matching supervisor report without a Worker stop",
    report: { exitCode: 143, stopped: true, stopSignalMatched: true },
    alreadyExited: true,
    failures: 2,
  },
  {
    label: "lost job with a matching signal report",
    report: { state: "lost", exitCode: 143, stopped: true, stopSignalMatched: true },
    failures: 2,
  },
  { label: "ordinary non-zero exit", report: { exitCode: 4 }, failures: 2 },
  { label: "timeout", report: { exitCode: 143, timedOut: true }, failures: 2 },
  {
    label: "natural exit before the stop call",
    report: { exitCode: 143 },
    alreadyExited: true,
    failures: 2,
  },
  {
    label: "a second stop after an acknowledged stop",
    stopDelivered: true,
    report: { exitCode: 137, stopped: true, stopSignalMatched: true },
    alreadyExited: true,
    failures: 1,
  },
])(
  "counts $failures failures for $label without changing stop or status output",
  async ({
    report,
    failures,
    alreadyExited,
    acknowledgement = "stopping",
    stopDelivered,
    cachedStatus,
  }) => {
    const id = await session();

    const sandbox = await runInDurableObject(owner(), async (agent, state) => {
      const conversation = (await state.storage.get<ConversationId>(`session:${id}`))!;

      return agent["workspaceNameOf"](conversation);
    });

    let reads = 0;

    const jobCommand = vi.fn((_container: Container, [action]: readonly string[]) => {
      if (action === "stop")
        return Effect.succeed({ exitCode: 0, stderr: "", stdout: `${acknowledgement}\n` });

      if (++reads === 2 && cachedStatus)
        return Effect.succeed({ exitCode: 1, stderr: "status unavailable", stdout: "" });

      return Effect.succeed({
        exitCode: 0,
        stderr: "",
        stdout: JSON.stringify({ ...outcome, ...report, ...streams }),
      });
    });

    await runInDurableObject(env.SANDBOX.getByName(sandbox), async (instance, state) => {
      Object.assign(instance, { liveContainer: () => ({}), jobCommand });
      await state.storage.put(`shell-job:${job.id}`, {
        ...job,
        ...(alreadyExited && { outcome: { ...outcome, ...report } }),
        ...(stopDelivered && { stopDelivered }),
      });
    });

    const results = await callTools(
      id,
      ["stop", "status"].map((action) => ({ name: "shell_jobs", args: { action, id: job.id } })),
    );

    expect(jobCommand.mock.calls.map(([, [action]]) => action)).toEqual(
      alreadyExited ? ["status", "status"] : ["stop", "status", "status"],
    );
    const { stopSignalMatched: _, ...visible } = report;

    for (const [index, result] of results.entries()) {
      expect(result).toMatchObject({ isError: false });
      expect(JSON.parse(result.content[0]!.text!)).toEqual({
        ...job,
        ...(index === 1 && cachedStatus ? { stdout: "", stderr: "" } : streams),
        outputFiles: shellJobFiles(job.id),
        ...outcome,
        ...visible,
        ...(!alreadyExited && { stopped: true }),
      });
    }

    expect(await failureCount()).toBe(failures);
  },
);

async function failureSummary() {
  return runInDurableObject(owner(), (_, state) => new Papercuts(state.storage.sql).toolFailures());
}

async function failureCount() {
  return (await failureSummary()).failures;
}

it("counts a nonzero stop subprocess even when the probed job is lost and has no exit code", async () => {
  const id = await session();

  const sandbox = await runInDurableObject(owner(), async (agent, state) => {
    const conversation = (await state.storage.get<ConversationId>(`session:${id}`))!;

    return agent["workspaceNameOf"](conversation);
  });

  const jobCommand = vi.fn((_container: Container, [action]: readonly string[]) =>
    Effect.succeed(
      action === "stop"
        ? { exitCode: 7, stdout: "", stderr: "stop helper failed" }
        : { exitCode: 0, stdout: JSON.stringify({ state: "lost", ...streams }), stderr: "" },
    ),
  );

  await runInDurableObject(env.SANDBOX.getByName(sandbox), async (instance, state) => {
    Object.assign(instance, { liveContainer: () => ({}), jobCommand });
    await state.storage.put(`shell-job:${job.id}`, job);
  });

  const [result] = await callTools(id, [
    { name: "shell_jobs", args: { action: "stop", id: job.id } },
  ]);

  expect(result?.isError).toBe(false);
  expect(JSON.parse(result!.content[0]!.text!)).toEqual({
    ...job,
    ...streams,
    outputFiles: shellJobFiles(job.id),
    state: "lost",
    stopped: true,
  });
  expect((await failureSummary()).groups).toMatchObject([
    {
      source: "tool:shell_jobs",
      count: 1,
      sample_message: "Shell job stop command exited with code 7",
    },
  ]);
});

it("counts an ordinary shell exit of 143", async () => {
  vi.spyOn(Sandbox.prototype, "shell").mockResolvedValue({ exitCode: 143, stdout: "", stderr: "" });

  const [result] = await callTools(await session(), [
    { name: "shell", args: { command: "exit 143" } },
  ]);

  expect(result?.content[0]?.text).toContain('"exitCode":143');
  expect(await failureCount()).toBe(1);
});

it("counts a stop that errors", async () => {
  vi.spyOn(Sandbox.prototype, "shellJobStop").mockRejectedValue(new Error("Stop RPC failed"));

  const [result] = await callTools(await session(), [
    { name: "shell_jobs", args: { action: "stop", id: job.id } },
  ]);

  expect(result).toMatchObject({ isError: true });
  expect(result?.content[0]?.text).toContain("Stop RPC failed");
  expect(await failureCount()).toBe(1);
});
