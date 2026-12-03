import { env } from "cloudflare:workers";
import {
  SELF,
  reset,
  runInDurableObject,
  runDurableObjectAlarm,
  abortAllDurableObjects,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { queueInput } from "./queue-input";
import { ciWaitMessage } from "../src/ci-wait-message";
import type { SavedSession } from "../src/session-contracts";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

type CodexOutput =
  | {
      type: "message";
      id: string;
      role: "assistant";
      status: "completed";
      content: { type: "output_text"; text: string; annotations: never[] }[];
    }
  | { type: "function_call"; id: string; call_id: string; name: string; arguments: string };

function sse(item: CodexOutput) {
  const events = [
    { type: "response.created", response: { id: "resp_test", status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_test",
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

const answer = (text: string) =>
  sse({
    type: "message",
    id: "msg_test",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  });

const toolCall = (name: string, args: Record<string, string | number>) =>
  sse({
    type: "function_call",
    id: `fc_${name}`,
    call_id: `call_${name}`,
    name,
    arguments: JSON.stringify(args),
  });

const ToolOutput = Schema.Struct({
  type: Schema.Literals(["function_call_output"]),
  output: Schema.String,
});

/** The model's request: its first and newest user messages and the newest turn's tool outputs. */
async function modelRequest(init: RequestInit | undefined) {
  const { input } = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ input: Schema.Array(Schema.Unknown) })),
  )(await new Response(init?.body).text());

  const items = input.map((item) => JSON.stringify(item));
  const user = (item: string) => item.includes('"role":"user"');
  const at = items.findLastIndex(user);

  return {
    first: items.find(user) ?? "",
    last: items[at] ?? "",
    outputs: input
      .slice(at + 1)
      .flatMap((item) => Option.toArray(Schema.decodeUnknownOption(ToolOutput)(item))),
  };
}

let roots: string[] = [];

async function post(path: string, body: Record<string, string>) {
  return SELF.fetch(`https://worker/api/sessions/${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function root() {
  const response = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
  const { id } = await response.json<{ id: string }>();
  roots.push(id);

  return id;
}

async function prompt(id: string, content: string, requestId: string = crypto.randomUUID()) {
  const response = await post(`${id}/messages`, { content, requestId });
  expect(response.status).toBe(202);

  return response.json<{ promptedAt?: number }>();
}

async function listed(id: string) {
  const response = await SELF.fetch("https://worker/api/sessions", { headers });
  const session = (await response.json<SavedSession[]>()).find((item) => item.id === id);

  if (!session) throw new Error(`Session ${id} is not listed`);

  return session;
}

/** Wait until `id`'s newest inbound message is newer than `after` and its run has ended. */
async function settledAfter(id: string, after: number) {
  await expect
    .poll(
      async () => {
        const session = await listed(id);

        return session.updatedAt > after && !session.running;
      },
      { timeout: 8000 },
    )
    .toBe(true);

  return listed(id);
}

const realNow = Date.now.bind(Date);

/** Move the isolate's clock `minutes` past real time. */
const shiftClock = (minutes: number) => {
  const now = realNow();
  vi.spyOn(Date, "now").mockImplementation(() => now + minutes * 60_000);
};

beforeEach(async () => {
  await reset();
  await signIn();
  roots = [];
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      // Outlives the shifted test clock, so no OAuth refresh is attempted.
      expires: Date.now() + 30 * 86_400_000,
    });
  });
});

afterEach(async () => {
  for (const id of roots) await post(`${id}/abort`, {});
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("moves a session's owner prompt time only for the owner's own messages", async () => {
  mockFetch(async (_, init) => {
    const { first, last, outputs } = await modelRequest(init);

    // A spawned worker reports to its parent with send_to_session, as workers do.
    if (first.includes("Child job")) {
      const parent = /report back to the parent\/orchestrator session `([^`]+)`/.exec(first)?.[1];

      return outputs.length || !parent
        ? answer("Child finished")
        : toolCall("send_to_session", { id: parent, message: "Done: fixed it." });
    }

    if (last.includes("Plan the work") && !outputs.length)
      return toolCall("schedule_prompt", { in_minutes: 30, prompt: "Check the deploy" });

    return answer("Noted");
  });

  const parent = await root();
  const before = Date.now();
  await prompt(parent, "Plan the work");
  const planned = await settledAfter(parent, 0);
  const prompted = planned.promptedAt ?? 0;
  expect(prompted).toBeGreaterThanOrEqual(before);
  expect(prompted).toBeLessThanOrEqual(Date.now());

  // A worker's send_to_session report reaches the parent, but doesn't count as a prompt.
  shiftClock(5);

  const spawned = await post(`${parent}/children`, {
    content: "Child job",
    requestId: crypto.randomUUID(),
  });

  expect(spawned.status).toBe(202);
  const { id: child } = await spawned.json<{ id: string }>();
  const reported = await settledAfter(parent, planned.updatedAt);
  expect(
    JSON.stringify(
      await (await SELF.fetch(`https://worker/api/sessions/${parent}`, { headers })).json(),
    ),
  ).toContain("[Worker report");
  expect(reported.promptedAt).toBe(prompted);
  // The parent's messages to its worker aren't the owner's either.
  expect((await listed(child)).promptedAt).toBeUndefined();

  // Nor does a CI wake, submitted as the CI waiter submits it.
  shiftClock(10);

  await queueInput(
    parent,
    ciWaitMessage("ci-1", {
      outcome: "passed",
      headline: "All checks passed",
      detail: "octocat/project#1",
      prompt: "Report back",
    }),
    "followUp",
  );

  const woken = await settledAfter(parent, reported.updatedAt);
  expect(woken.promptedAt).toBe(prompted);

  // Nor the scheduled prompt the first turn set, delivered by the Agent's alarm.
  shiftClock(31);
  // Evicted first, as in production: the alarm wakes the harness at its earliest sleep.
  await abortAllDurableObjects();
  await runDurableObjectAlarm(env.AGENT.getByName("owner"));
  const scheduled = await settledAfter(parent, woken.updatedAt);
  expect(scheduled.promptedAt).toBe(prompted);
  expect(scheduled.updatedAt).toBeGreaterThan(prompted);

  // The owner's next message does, and so does the owner's message to a worker.
  shiftClock(40);
  const again = Date.now();
  const shipIt = crypto.randomUUID();
  expect((await prompt(parent, "Ship it", shipIt)).promptedAt).toBe(again);
  expect((await settledAfter(parent, scheduled.updatedAt)).promptedAt).toBe(again);

  // A retry of the same request (a lost response) is not a new prompt: it reports the same time.
  shiftClock(42);
  expect((await prompt(parent, "Ship it", shipIt)).promptedAt).toBe(again);
  expect((await listed(parent)).promptedAt).toBe(again);

  shiftClock(45);
  const followUp = Date.now();

  const oneMore = { content: "One more thing", requestId: crypto.randomUUID() };
  expect((await post(`${parent}/children/${child}/messages`, oneMore)).status).toBe(202);

  await expect.poll(async () => (await listed(child)).promptedAt).toBe(followUp);
  expect((await listed(parent)).promptedAt).toBe(again);

  // Retrying that message is delivered once, and doesn't move the worker either.
  shiftClock(50);
  expect((await post(`${parent}/children/${child}/messages`, oneMore)).status).toBe(202);
  expect((await listed(child)).promptedAt).toBe(followUp);
}, 30_000);
