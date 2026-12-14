import { env } from "cloudflare:workers";
import {
  SELF,
  reset,
  runInDurableObject,
  runDurableObjectAlarm,
  abortAllDurableObjects,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { headers, signIn } from "./session";
import type { SavedSession } from "../src/session-contracts";
import { SlackThreads } from "../src/slack-inbox";
import * as instructions from "../src/instructions";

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

type ToolArguments = { prompt?: string; in_minutes?: number; at?: string; id?: string };

const call = (name: string, input: ToolArguments) =>
  sse({
    type: "function_call",
    id: `fc_${name}`,
    call_id: `call_${name}`,
    name,
    arguments: JSON.stringify(input),
  });

const ToolOutput = Schema.Struct({
  type: Schema.Literals(["function_call_output"]),
  output: Schema.String,
});

async function modelRequest(init: RequestInit | undefined) {
  const request = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ input: Schema.Array(Schema.Unknown) })),
  )(await new Response(init?.body).text());

  const outputs = request.input.flatMap((item) =>
    Option.toArray(Schema.decodeUnknownOption(ToolOutput)(item)),
  );

  return { serialized: JSON.stringify(request.input), toolOutput: outputs.at(-1)?.output };
}

let roots: string[] = [];

async function root() {
  const response = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
  const { id } = await response.json<{ id: string }>();
  roots.push(id);

  return id;
}

async function prompt(id: string, content: string) {
  const response = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
  });

  expect(response.status).toBe(202);
}

const transcript = async (id: string) =>
  (await SELF.fetch(`https://worker/api/sessions/${id}`, { headers })).text();

const userEntries = async (id: string) =>
  (
    await (
      await SELF.fetch(`https://worker/api/sessions/${id}`, { headers })
    ).json<{
      entries: { kind: string }[];
    }>()
  ).entries.filter((entry) => entry.kind === "pi.user").length;

const realNow = Date.now.bind(Date);

async function advance(ms: number) {
  const now = realNow();
  vi.spyOn(Date, "now").mockImplementation(() => now + ms);
  await runDurableObjectAlarm(env.AGENT.getByName("owner"));
}

beforeEach(async () => {
  await reset();
  await signIn();
  roots = [];
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",

      expires: Date.now() + 30 * 86_400_000,
    });
  });
});

afterEach(async () => {
  vi.restoreAllMocks();

  for (const id of roots)
    await SELF.fetch(`https://worker/api/sessions/${id}/abort`, {
      method: "POST",
      headers,
      body: "{}",
    });
  await abortAllDurableObjects();
});

it("delivers a scheduled prompt into the same session after the delay, across eviction", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    const { serialized, toolOutput } = await modelRequest(init);

    if (serialized.includes("[Scheduled prompt ")) return answer("Ran the scheduled work");

    if (toolOutput) return answer(`Scheduled: ${toolOutput}`);

    return call("schedule_prompt", { in_minutes: 120, prompt: "Start the migration now" });
  });

  const id = await root();
  await prompt(id, "In two hours, start the migration");
  await expect.poll(() => transcript(id)).toContain("Scheduled: ");
  const before = await transcript(id);
  expect(before).toMatch(/\\"id\\":\\"[^"\\]+\\",\\"at\\":/);
  expect(before).not.toContain("Ran the scheduled work");

  await abortAllDurableObjects();
  await advance(60 * 60_000);
  expect(await listScheduled(id)).toMatchObject([{ prompt: "Start the migration now" }]);
  expect(await userEntries(id)).toBe(1);

  await abortAllDurableObjects();
  await advance(121 * 60_000);
  await expect.poll(() => transcript(id), { timeout: 4000 }).toContain("Ran the scheduled work");
  expect(await transcript(id)).toContain("Start the migration now");
  expect(await userEntries(id)).toBe(2);
});

it("cancels a scheduled prompt by id so it never arrives", async () => {
  let delivered = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    const { serialized, toolOutput } = await modelRequest(init);

    if (serialized.includes("[Scheduled prompt ")) {
      delivered = true;

      return answer("Should not run");
    }

    if (!toolOutput) return call("schedule_prompt", { in_minutes: 5, prompt: "Later" });

    if (toolOutput.includes('"state":"cancelled"')) return answer(`Cancelled: ${toolOutput}`);

    const scheduled = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Struct({ id: Schema.String })),
    )(toolOutput);

    return call("cancel_scheduled_prompt", { id: scheduled.id });
  });

  const id = await root();
  await prompt(id, "Remind me in five minutes, then cancel it");
  await expect.poll(() => transcript(id)).toContain("Cancelled: ");

  await advance(10 * 60_000);
  expect(await listScheduled(id)).toEqual([]);
  expect(delivered).toBe(false);
  expect(await userEntries(id)).toBe(1);
});

it("rejects ambiguous or out-of-range times without scheduling", async () => {
  const outputs: string[] = [];

  const attempts = [
    {},
    { in_minutes: 5, at: "2030-01-01T00:00:00Z" },
    { at: "2030-01-01T09:00:00" },
    { at: new Date(Date.now() - 60_000).toISOString() },
  ];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    const { toolOutput } = await modelRequest(init);

    if (toolOutput) outputs.push(toolOutput);
    const next = attempts[outputs.length];

    if (next) return call("schedule_prompt", { prompt: "Later", ...next });

    return outputs.length === attempts.length ? call("list_scheduled_prompts", {}) : answer("Done");
  });

  const id = await root();
  await prompt(id, "Schedule badly");
  await expect.poll(() => outputs.length, { timeout: 4000 }).toBeGreaterThan(attempts.length);

  expect(outputs.slice(0, attempts.length)).toEqual([
    expect.stringContaining("Give exactly one of in_minutes or at"),
    expect.stringContaining("Give exactly one of in_minutes or at"),
    expect.stringContaining("ISO 8601 time with an offset"),
    expect.stringContaining("at least 1 minute ahead"),
  ]);
  expect(outputs[attempts.length]).toContain('"scheduled":[]');
});

it("stopping the session cancels its pending scheduled prompts", async () => {
  let delivered = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    const { serialized, toolOutput } = await modelRequest(init);

    if (serialized.includes("[Scheduled prompt ")) {
      delivered = true;

      return answer("Should not run");
    }

    if (toolOutput) return answer(`Scheduled: ${toolOutput}`);

    return call("schedule_prompt", { in_minutes: 5, prompt: "Later" });
  });

  const id = await root();
  await prompt(id, "Do it in five minutes");
  await expect.poll(() => transcript(id)).toContain("Scheduled: ");

  const stopped = await SELF.fetch(`https://worker/api/sessions/${id}/abort`, {
    method: "POST",
    headers,
    body: "{}",
  });

  expect(stopped.status).toBe(200);
  await advance(10 * 60_000);
  expect(await listScheduled(id)).toEqual([]);
  expect(delivered).toBe(false);
  expect(await userEntries(id)).toBe(1);
});

it("refuses to schedule from a Slack intake thread, whose text is not only the owner's", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    const { toolOutput } = await modelRequest(init);

    if (toolOutput) return answer(`Result: ${toolOutput}`);

    return call("schedule_prompt", { in_minutes: 5, prompt: "Later" });
  });

  const id = await root();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const conversationId = await state.storage.get<ConversationId>(`session:${id}`);

    if (conversationId === undefined) throw new Error("Session alias missing");

    await agent["harness"].commit(async (tx) => {
      const threads = await tx.doc(SlackThreads);
      threads.threads["C1:1.0"] = { id: conversationId, events: {} };
    }, BACKGROUND_CONTEXT);
  });

  await prompt(id, "Do it in five minutes");
  await expect.poll(() => transcript(id)).toContain("Result: ");
  expect(await transcript(id)).toContain("only available in sessions started from the web app");
});

const ScheduledList = Schema.Struct({
  scheduled: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      at: Schema.String,
      prompt: Schema.String,
      source: Schema.String,
    }),
  ),
});

async function listScheduled(id: string) {
  const response = await SELF.fetch(`https://worker/api/sessions/${id}/scheduled`, { headers });

  expect(response.status).toBe(200);

  return Schema.decodeUnknownSync(ScheduledList)(await response.json()).scheduled;
}

const sendLater = (id: string, body: Record<string, string>) =>
  SELF.fetch(`https://worker/api/sessions/${id}/scheduled`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

it("lets the owner send a message later from the web app, retry safely and cancel it", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    const { serialized } = await modelRequest(init);

    return answer(serialized.includes("Review the PR") ? "Reviewed" : "Unexpected");
  });

  const id = await root();
  const at = new Date(realNow() + 3 * 60 * 60_000).toISOString();
  const body = { content: "Review the PR", at, requestId: crypto.randomUUID() };

  const created = await sendLater(id, body);
  expect(created.status).toBe(201);

  const first = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(
    await created.json(),
  );

  expect(await (await sendLater(id, body)).json()).toMatchObject({ id: first.id });
  expect((await sendLater(id, { ...body, content: "Something else" })).status).toBe(409);

  const other = await sendLater(id, {
    content: "Never mind",
    at,
    requestId: crypto.randomUUID(),
  });

  const cancelled = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(
    await other.json(),
  );

  expect(await listScheduled(id)).toEqual([
    { id: first.id, at, prompt: "Review the PR", source: "owner" },
    { id: cancelled.id, at, prompt: "Never mind", source: "owner" },
  ]);

  const removed = await SELF.fetch(`https://worker/api/sessions/${id}/scheduled/${cancelled.id}`, {
    method: "DELETE",
    headers,
  });

  expect(removed.status).toBe(200);
  await expect
    .poll(async () => (await listScheduled(id)).map((item) => item.id))
    .toEqual([first.id]);
  expect(
    (
      await SELF.fetch(`https://worker/api/sessions/${id}/scheduled/${cancelled.id}`, {
        method: "DELETE",
        headers,
      })
    ).status,
  ).toBe(404);

  expect(
    (await sendLater(id, { content: "x", at: "tomorrow", requestId: crypto.randomUUID() })).status,
  ).toBe(409);
  expect((await sendLater(id, { content: "x", at })).status).toBe(400);
  expect((await sendLater("missing", { ...body, requestId: crypto.randomUUID() })).status).toBe(
    404,
  );

  await abortAllDurableObjects();
  await advance(3 * 60 * 60_000 + 60_000);
  await expect.poll(() => transcript(id), { timeout: 4000 }).toContain("Reviewed");

  const delivered = await transcript(id);
  expect(delivered).toContain(`[Scheduled prompt ${first.id}, set at `);
  expect(delivered).not.toContain("Never mind");
  expect(await listScheduled(id)).toEqual([]);
});

it("delivers the owner's same-task schedule in a restricted session but never replays its late schedule", async () => {
  const payloads: string[] = [];

  vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    const serialized = await new Response(init?.body).text();

    const label = serialized.includes("Continue the restricted task")
      ? "continued"
      : serialized.includes("New restricted task")
        ? "new task started"
        : serialized.includes("Follow up")
          ? "scheduled work ran"
          : undefined;

    payloads.push(serialized);

    return answer(label ?? "Title");
  });

  const id = await root();
  const ownerFile = "SENTINEL_PRIVATE_OWNER_FILE";

  const written = await instructions.writeFile(env, "global", "AGENTS", {
    base: null,
    reason: "payload fixture",
    text: ownerFile,
    actor: { kind: "owner" },
  });

  expect(written.kind).toBe("ok");

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    const conversationId = await state.storage.get<ConversationId>(`session:${id}`);

    if (conversationId === undefined) throw new Error("Session alias missing");

    await agent["harness"].commit(async (tx) => {
      const threads = await tx.doc(SlackThreads);
      threads.threads["C1:1.0"] = { id: conversationId, events: {} };
    }, BACKGROUND_CONTEXT);
    expect(await agent["mayReadSessions"](conversationId)).toBe(false);
  });

  const response = await sendLater(id, {
    content: "Follow up",
    at: new Date(realNow() + 60 * 60_000).toISOString(),
    requestId: crypto.randomUUID(),
  });

  expect(response.status).toBe(201);

  const late = await sendLater(id, {
    content: "SENTINEL_RESTRICTED_LATE",
    at: new Date(realNow() + 120 * 60_000).toISOString(),
    requestId: crypto.randomUUID(),
  });

  expect(late.status).toBe(201);

  const { id: sourceId } = await late.json<{ id: string }>();

  await abortAllDurableObjects();
  await advance(61 * 60_000);
  await expect.poll(() => transcript(id)).toContain("scheduled work ran");
  expect(payloads[0]).toContain("Follow up");
  expect(payloads[0]).not.toContain("[Scheduled prompt pointer]");

  const started = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      content: "New restricted task",
      requestId: crypto.randomUUID(),
      taskMode: "new",
    }),
  });

  expect(started.status).toBe(202);
  await expect.poll(() => transcript(id)).toContain("new task started");
  await abortAllDurableObjects();
  await advance(121 * 60_000);
  await expect.poll(() => listScheduled(id)).toEqual([]);
  expect(await userEntries(id)).toBe(2);
  expect(payloads.some((payload) => payload.includes("SENTINEL_RESTRICTED_LATE"))).toBe(false);
  await prompt(id, "Continue the restricted task");
  await expect.poll(() => transcript(id)).toContain("continued");
  const continued = payloads.find((payload) => payload.includes("Continue the restricted task"));
  expect(continued).toBeDefined();
  expect(continued).not.toContain("Follow up");
  expect(continued).not.toContain("SENTINEL_RESTRICTED_LATE");
  expect(continued).not.toContain("[Scheduled prompt pointer]");
  expect(continued).toContain("<task-state>");
  expect(continued).toContain(`\\"sourceId\\":\\"${sourceId}\\"`);
  expect(continued).toContain('\\"status\\":\\"late\\"');
  expect(payloads.every((payload) => !payload.includes(ownerFile))).toBe(true);
});

it("lists a session as waiting on the owner once its scheduled follow-up fails", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
    const { serialized, toolOutput } = await modelRequest(init);

    if (serialized.includes("[Scheduled prompt "))
      return Response.json(
        {
          error: {
            message: "The selected model is unavailable for this account",
            type: "invalid_request_error",
            code: "model_not_found",
          },
        },
        { status: 400 },
      );

    if (toolOutput) return answer("Scheduled the migration for later. It starts in two hours.");

    return call("schedule_prompt", { in_minutes: 120, prompt: "Start the migration now" });
  });

  const id = await root();
  await prompt(id, "In two hours, start the migration");

  const status = async () => {
    const listed = await SELF.fetch("https://worker/api/sessions", { headers });

    return (await listed.json<SavedSession[]>()).find((session) => session.id === id)?.status;
  };

  await expect
    .poll(status, { timeout: 4000 })
    .toMatchObject({ text: "Scheduled the migration for later.", waitingOn: "schedule" });

  await abortAllDurableObjects();
  await advance(121 * 60_000);
  await expect.poll(() => userEntries(id), { timeout: 4000 }).toBe(2);
  await expect.poll(() => transcript(id), { timeout: 4000 }).toContain("model_not_found");

  await expect
    .poll(status, { timeout: 4000 })
    .toMatchObject({ text: "Scheduled the migration for later.", waitingOn: "owner" });
});
