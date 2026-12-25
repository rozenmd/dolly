import { env } from "cloudflare:workers";
import {
  SELF,
  reset,
  runInDurableObject,
  runDurableObjectAlarm,
  abortAllDurableObjects,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { INITIAL_TASK, RecentTaskDeliveries, ResumedTask } from "../src/task-state";
import { SessionIndex } from "../src/coordination";
import { InstructionContext } from "../src/instruction-context";
import { parseSessionMessage } from "../src/child-report-message";
import { headers, signIn } from "./session";
import { sessionObjectNameOf } from "./session-id";
import { mockFetch } from "./titles";

let roots: string[] = [];
const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;
const Created = Schema.Struct({ id: Schema.String, model: Schema.String, url: Schema.String });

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

function answer(text = "Child answer") {
  return sse({
    type: "message",
    id: "msg_test",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  });
}

function toolCall(name: string, args: Record<string, string | number>, id = name) {
  return sse({
    type: "function_call",
    id: `fc_${id}`,
    call_id: `call_${id}`,
    name,
    arguments: JSON.stringify(args),
  });
}

const ModelRequest = Schema.fromJsonString(
  Schema.Struct({
    model: Schema.String,
    input: Schema.Array(Schema.Unknown),
    reasoning: Schema.optional(Schema.Unknown),
    service_tier: Schema.optional(Schema.Unknown),
  }),
);

const ToolOutput = Schema.Struct({
  type: Schema.Literals(["function_call_output"]),
  output: Schema.String,
});

async function modelRequest(init: RequestInit | undefined) {
  const request = Schema.decodeUnknownSync(ModelRequest)(
    new TextDecoder().decode(new Uint8Array(await new Response(init?.body).arrayBuffer())),
  );

  const serialized = JSON.stringify(request.input);

  const first = JSON.stringify(
    request.input.find((item) => JSON.stringify(item).includes('"role":"user"')) ?? "",
  );

  const outputs = request.input.flatMap((item) =>
    Option.toArray(Schema.decodeUnknownOption(ToolOutput)(item)).map((output) => output.output),
  );

  const at = request.input.findLastIndex((item) => JSON.stringify(item).includes('"role":"user"'));
  const last = JSON.stringify(request.input[at] ?? "");

  const recent = request.input
    .slice(at + 1)
    .flatMap((item) =>
      Option.toArray(Schema.decodeUnknownOption(ToolOutput)(item)).map((output) => output.output),
    );

  const effort = Option.getOrUndefined(
    Schema.decodeUnknownOption(Schema.Struct({ effort: Schema.String }))(request.reasoning),
  )?.effort;

  const tier = Schema.is(Schema.String)(request.service_tier) ? request.service_tier : undefined;

  return { model: request.model, serialized, first, outputs, last, recent, effort, tier };
}

async function post(path: string, body: Record<string, string | undefined>) {
  return SELF.fetch(`https://worker/api/sessions/${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function root(workspace?: { repository: string; ref: string }) {
  const response = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    ...(workspace && { body: JSON.stringify({ workspace }) }),
  });

  const { id } = await response.json<{ id: string }>();
  roots.push(id);

  return id;
}

async function spawn(
  parent: string,
  content = "Child prompt",
  model?: string,
  options: { mode?: string; isolatedWorktree?: boolean; branch?: string } = {},
) {
  const response = await SELF.fetch(`https://worker/api/sessions/${parent}/children`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content, model, requestId: crypto.randomUUID(), ...options }),
  });

  expect(response.status).toBe(202);

  return Schema.decodeUnknownSync(Created)(await response.json());
}

async function idle(parent: string, child: string) {
  await expect
    .poll(
      async () => {
        const response = await SELF.fetch(`https://worker/api/sessions/${parent}/children`, {
          headers,
        });

        const { children } = await response.json<{ children: { id: string; state: string }[] }>();

        return children.find((candidate) => candidate.id === child)?.state;
      },
      { timeout: 10_000 },
    )
    .toBe("idle");
}

async function transcript(id: string) {
  return (await SELF.fetch(`https://worker/api/sessions/${id}`, { headers })).text();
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
      expires: Date.now() + 3_600_000,
    });
  });
});

afterEach(async () => {
  vi.restoreAllMocks();

  for (const id of roots) await post(`${id}/abort`, {});

  await abortAllDurableObjects();
});

it.each([false, true])(
  "uses the spawn task when a later scheduled worker run fails (homed=%s)",
  async (homed) => {
    await env.AGENT.getByName("owner").setSessionObjects(homed);
    let worker = "";
    let parentResumed = false;
    let scheduledFailures = 0;

    mockFetch(async (_, init) => {
      const request = await modelRequest(init);

      if (request.first.includes("SCHEDULED_WORKER")) {
        if (request.last.includes("[Scheduled prompt ")) {
          scheduledFailures++;

          return new Response(JSON.stringify({ error: { message: "Fixture payment required" } }), {
            status: 402,
            headers: { "Content-Type": "application/json" },
          });
        }

        if (request.last.includes("SCHEDULE_ON_RESUME") && !request.recent.length)
          return toolCall("schedule_prompt", { in_minutes: 1, prompt: "SCHEDULED_FAILURE" });

        return answer("Worker turn finished");
      }

      if (request.last.includes("RESUME_FOR_SCHEDULE") && !request.recent.length)
        return toolCall("send_to_session", { id: worker, message: "SCHEDULE_ON_RESUME" });

      if (request.last.includes("RESUME_FOR_SCHEDULE")) parentResumed = true;

      return answer("Parent acknowledged");
    });

    const parent = await root();

    worker = (await spawn(parent, "SCHEDULED_WORKER")).id;
    await idle(parent, worker);
    expect(
      (
        await post(`${parent}/messages`, {
          content: "RESUME_FOR_SCHEDULE",
          taskMode: "new",
          requestId: crypto.randomUUID(),
        })
      ).status,
    ).toBe(202);
    await expect.poll(() => parentResumed, { timeout: 10_000 }).toBe(true);
    await expect.poll(() => transcript(worker), { timeout: 10_000 }).toContain("SCHEDULED_FAILURE");
    await idle(parent, worker);

    const parentTask = await runInDurableObject(
      env.AGENT.getByName("owner"),
      async (instance, state) => {
        const conversation = await state.storage.get<ConversationId>(`session:${parent}`);

        if (!conversation) throw new Error("Missing parent");

        return (
          await instance["harness"].snapshot(InstructionContext, conversation, BACKGROUND_CONTEXT)
        )?.taskId;
      },
    );

    const resumedTask = await runInDurableObject(
      env.AGENT.getByName(homed ? sessionObjectNameOf(worker) : "owner"),
      async (instance, state) => {
        const conversation = homed
          ? instance["adopted"]?.conversation
          : ((await state.storage.get<ConversationId>(`session:${worker}`)) ??
            (await instance["harness"].snapshot(SessionIndex, BACKGROUND_CONTEXT))?.ids[worker]);

        if (!conversation) throw new Error("Missing worker");

        return (await instance["harness"].snapshot(ResumedTask, conversation, BACKGROUND_CONTEXT))
          ?.task;
      },
    );

    expect(parentTask).toBeDefined();
    expect(parentTask).not.toBe(INITIAL_TASK);
    expect(resumedTask).toBe(parentTask);

    const scheduled = await (
      await SELF.fetch(`https://worker/api/sessions/${worker}/scheduled`, { headers })
    ).json<{ scheduled: { prompt: string }[] }>();

    expect(scheduled.scheduled).toMatchObject([{ prompt: "SCHEDULED_FAILURE" }]);

    await abortAllDurableObjects();

    const now = Date.now();

    vi.spyOn(Date, "now").mockImplementation(() => now + 120_000);
    expect(
      await runDurableObjectAlarm(
        env.AGENT.getByName(homed ? sessionObjectNameOf(worker) : "owner"),
      ),
    ).toBe(true);
    await expect.poll(() => scheduledFailures, { timeout: 3_000 }).toBe(1);

    const late = () =>
      runInDurableObject(env.AGENT.getByName("owner"), async (instance, state) => {
        const conversation = await state.storage.get<ConversationId>(`session:${parent}`);

        if (!conversation) throw new Error("Missing parent");

        return (
          (
            await instance["harness"].snapshot(
              RecentTaskDeliveries,
              conversation,
              BACKGROUND_CONTEXT,
            )
          )?.late ?? []
        );
      });

    await expect
      .poll(
        async () =>
          (await late()).filter((item) => item.sourceId === worker && item.outcome === "failed")
            .length,
        { timeout: 10_000 },
      )
      .toBe(1);

    const failures = (await late()).filter(
      (item) => item.sourceId === worker && item.outcome === "failed",
    );

    expect(failures[0]).toMatchObject({
      task: INITIAL_TASK,
      kind: "child",
      outcome: "failed",
      status: "late",
    });

    const parentTranscript = await (
      await SELF.fetch(`https://worker/api/sessions/${parent}`, { headers })
    ).json<{ entries: { model?: { role: string; content: unknown }[] }[] }>();

    const reports = parentTranscript.entries
      .flatMap((entry) =>
        (entry.model ?? []).flatMap((message) =>
          Schema.is(Schema.String)(message.content) ? [parseSessionMessage(message.content)] : [],
        ),
      )
      .filter((message) => message?.kind === "report" && message.failed);

    expect(reports).toEqual([]);
  },
  45_000,
);
