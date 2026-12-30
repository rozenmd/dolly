import { env } from "cloudflare:workers";
import {
  SELF,
  reset,
  runInDurableObject,
  abortAllDurableObjects,
  runDurableObjectAlarm,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import { headers, signIn } from "./session";
import { sessionObjectNameOf } from "./session-id";
import { expectInstructionLayers } from "./instruction-layers";
import { mockFetch, TEST_TITLE } from "./titles";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { UserEntry, type ConversationId } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { parseSessionMessage } from "../src/child-report-message";
import { parseCiWaitMessage } from "../src/ci-wait-message";
import { INITIAL_TASK, RecentTaskDeliveries } from "../src/task-state";
import { InstructionContext } from "../src/instruction-context";
import { Agent } from "../src/agent";
import { STORAGE_RESET, withDeliveryClock } from "./delivery-clock";
import { waitForTurnToSettle } from "./wait-for-turn";
import { awaitChildTurnEnd } from "../src/ci-wait";
import {
  CHILDREN_BYTES,
  CHILDREN_KEPT,
  Children,
  Coordination,
  SessionIndex,
  isWorkerChoiceField,
  refuseWorkerChoices,
} from "../src/coordination";
import { ConversationWorkspace } from "../src/workspace";
import { selfQuery } from "../src/self-query";
import { openaiIds } from "../src/models";
import type { SavedSession } from "../src/session-contracts";

let roots: string[] = [];

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;
const Created = Schema.Struct({ id: Schema.String, model: Schema.String, url: Schema.String });

const Status = Schema.Struct({
  id: Schema.String,
  state: Schema.Literals(["running", "done", "error"]),
  title: Schema.String,
  text: Schema.String,
});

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

function toolCall(
  name: string,
  args: Record<string, string | boolean | null | undefined>,
  id = name,
) {
  return sse({
    type: "function_call",
    id: `fc_${id}`,
    call_id: `call_${id}`,
    name,
    arguments: JSON.stringify(args),
  });
}

function blocked(init: RequestInit | undefined, onAbort?: () => void) {
  return new Promise<Response>((_, reject) => {
    init?.signal?.addEventListener(
      "abort",
      () => {
        onAbort?.();
        reject(new DOMException("Aborted", "AbortError"));
      },
      { once: true },
    );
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

const TextBlock = Schema.Struct({ type: Schema.Literal("text"), text: Schema.String });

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

async function status(parent: string, child: string) {
  const response = await SELF.fetch(`https://worker/api/sessions/${parent}/children/${child}`, {
    headers,
  });

  expect(response.status).toBe(200);

  return Schema.decodeUnknownSync(Status)(await response.json());
}

async function childState(parent: string, child: string) {
  const response = await SELF.fetch(`https://worker/api/sessions/${parent}/children`, { headers });
  const { children } = await response.json<{ children: { id: string; state: string }[] }>();

  return children.find((candidate) => candidate.id === child)?.state;
}

const idle = (parent: string, child: string) =>
  expect.poll(() => childState(parent, child), { timeout: 4000 }).toBe("idle");

async function sessionMessages(id: string) {
  return (await userMessages(id)).flatMap((text) => {
    const message = parseSessionMessage(text);

    return message ? [message] : [];
  });
}

async function sessionWakes(id: string) {
  return (await userMessages(id)).flatMap((text) => {
    const wake = parseCiWaitMessage(text);

    return wake?.kind === "session_turn" ? [wake] : [];
  });
}

function conversationOf(id: string) {
  return runInDurableObject(env.AGENT.getByName("owner"), async (_, state) =>
    String((await state.storage.get<ConversationId>(`session:${id}`)) ?? id),
  );
}

function workspaceOf(id: string) {
  return runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const harness = agent["harness"];
    const index = await harness.snapshot(SessionIndex, BACKGROUND_CONTEXT);
    const conversation = index?.ids[id];

    if (!conversation) throw new Error("Session missing");

    return harness.snapshot(ConversationWorkspace, conversation, BACKGROUND_CONTEXT);
  });
}

async function userMessages(id: string) {
  const transcript = await (
    await SELF.fetch(`https://worker/api/sessions/${id}`, { headers })
  ).json<{ entries: { kind: string; model?: { role: string; content: unknown }[] }[] }>();

  return transcript.entries.flatMap((entry) =>
    (entry.model ?? []).flatMap((message) =>
      message.role === "user"
        ? [
            Schema.is(Schema.String)(message.content)
              ? message.content
              : Schema.decodeUnknownSync(Schema.Array(Schema.Unknown))(message.content)
                  .flatMap((block) =>
                    Option.toArray(Schema.decodeUnknownOption(TextBlock)(block)).map(
                      (text) => text.text,
                    ),
                  )
                  .join("\n"),
          ]
        : [],
    ),
  );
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
  for (const id of roots) await post(`${id}/abort`, {});
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

type ToolOutputs = { parent?: readonly string[]; child?: readonly string[] };

const spawned = (outputs: readonly string[]) =>
  outputs.flatMap((output) => /Spawned task `([^`]+)`/.exec(output)?.[1] ?? [])[0];

const parentIn = (first: string) =>
  /report back to the parent\/orchestrator session `([^`]+)`/.exec(first)?.[1];

it("creates children atomically, deduplicates requests, briefs them as workers and scopes HTTP access", async () => {
  mockFetch(async () => answer());
  const parent = await root();
  const parentConversation = await conversationOf(parent);
  const body = { content: "Child prompt", model: "gpt-6-sol", requestId: crypto.randomUUID() };

  const responses = await Promise.all([
    post(`${parent}/children`, body),
    post(`${parent}/children`, body),
  ]);

  expect(responses.map((response) => response.status)).toEqual([202, 202]);
  const child = Schema.decodeUnknownSync(Created)(await responses[0].json());
  expect(await responses[1].json()).toEqual(child);
  expect(child.url).toBe(`/session/${child.id}`);
  await idle(parent, child.id);

  const [first] = await userMessages(child.id);
  expect(
    first?.startsWith(
      "Child prompt\n\nYou are a worker session delegated by another Dolly session.",
    ),
  ).toBe(true);
  expect(parentIn(first ?? "")).toBe(parentConversation);
  expect(first).toContain("Use send_to_session to report back");
  expect(first).toContain("You have no repository checkout.");

  expect(await sessionMessages(parent)).toEqual([]);

  const shown = await status(parent, child.id);
  expect(shown).toMatchObject({ id: child.id, state: "done", title: "Child prompt" });
  expect(shown.text).toContain(`Task \`${child.id}\` — *done* (idle)`);
  expect(shown.text).toContain("*Evidence* (server-computed):");
  expect(shown.text).toContain("state: done · no repository checkout · 1 turn(s)");
  expect(shown.text).toContain("• assistant: Child answer");

  expect((await post(`${parent}/children`, { ...body, content: "Changed" })).status).toBe(409);
  await abortAllDurableObjects();
  expect(await (await post(`${parent}/children`, body)).json()).toEqual(child);
  expect(
    await (await SELF.fetch(`https://worker/api/sessions/${parent}/children`, { headers })).json(),
  ).toEqual({
    children: [
      { id: child.id, model: child.model, title: "Child prompt", mode: "code", state: "idle" },
    ],
    total: 1,
    running: 0,
  });

  const other = await root();
  expect(
    (await SELF.fetch(`https://worker/api/sessions/${other}/children/${child.id}`, { headers }))
      .status,
  ).toBe(404);
  expect(
    (
      await post(`${other}/children/${child.id}/messages`, {
        content: "No",
        requestId: crypto.randomUUID(),
      })
    ).status,
  ).toBe(409);

  const followUp = { content: "More", requestId: crypto.randomUUID() };
  const sent = await post(`${parent}/children/${child.id}/messages`, followUp);
  expect(sent.status).toBe(202);
  expect(await sent.json()).toEqual({ id: child.id, status: "started" });
  await post(`${parent}/children/${child.id}/messages`, followUp);
  await expect.poll(async () => (await sessionMessages(child.id)).length).toBe(1);
  expect((await sessionMessages(child.id))[0]).toEqual({
    kind: "message",
    session: parentConversation,
    text: "More",
  });
  await idle(parent, child.id);
  expect(await sessionMessages(child.id)).toHaveLength(1);
});

const opaqueSecret = () => `Zq${crypto.randomUUID().replace(/-/g, "")}`;

const straddling = (secret: string) => `${"a".repeat(70)}${secret} and the rest of the task`;

it("redacts a child's title before it cuts it, so no fragment of a secret is stored or served", async () => {
  mockFetch(async () => answer());

  const secret = opaqueSecret();

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: secret });
  });

  const prompt = straddling(secret);
  const fragment = secret.slice(0, 10);
  const parent = await root();
  const child = await spawn(parent, prompt);

  const stored = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const { harness, conversation } = await conversationIn(agent, parent);
    const state = await harness.snapshot(Children, conversation, BACKGROUND_CONTEXT);

    return Object.values(state?.children ?? {}).find((record) => String(record.id) === child.id)
      ?.title;
  });

  expect(stored).toContain("[redacted]");
  expect(stored).not.toContain(fragment);

  const listed = await (
    await SELF.fetch(`https://worker/api/sessions/${parent}/children`, { headers })
  ).json<{ children: { id: string; title: string }[] }>();

  expect(listed.children.find((entry) => entry.id === child.id)?.title).toContain("[redacted]");
  expect(listed.children.find((entry) => entry.id === child.id)?.title).not.toContain(fragment);
  expect((await status(parent, child.id)).title).not.toContain(fragment);

  const served = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const { conversation } = await conversationIn(agent, parent);
    const deps = agent["selfQueryDeps"](conversation);

    return {
      sidebar: (await agent.sessions()).find((session) => session.id === child.id)?.title,
      list: await selfQuery({ action: "list_sessions", kind: "all", limit: 50 }, deps),
      read: await selfQuery({ action: "read_session", session: child.id }, deps),
    };
  });

  expect(served.sidebar).toBeDefined();
  expect(JSON.stringify(served)).not.toContain(fragment);
}, 30_000);

it("stores no task line when the secrets to redact it against cannot be read", async () => {
  mockFetch(async () => answer());

  const secret = opaqueSecret();

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: secret });
  });

  const fragment = secret.slice(0, 10);
  const parent = await root();

  const spawned = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const { harness, conversation } = await conversationIn(agent, parent);

    const coordination = new Coordination(() => harness, {
      titleSecrets: () => Promise.reject(new Error("MCP secrets unreadable")),
    });

    const result = await Effect.runPromise(
      coordination.spawn(conversation, {
        prompt: straddling(secret),
        requestId: crypto.randomUUID(),
      }),
    );

    if (!result.ok) throw new Error(result.error);

    const state = await harness.snapshot(Children, conversation, BACKGROUND_CONTEXT);

    return {
      id: result.taskId,
      title: Object.values(state?.children ?? {}).find(
        (record) => String(record.id) === result.taskId,
      )?.title,
    };
  });

  expect(spawned.id).toBeTruthy();
  expect(spawned.title).toBe("Spawned task");
  expect(spawned.title).not.toContain(fragment);
}, 30_000);

it("keeps waiting advice only in defaults after a successful spawn", async () => {
  const payloads: string[] = [];

  mockFetch(async (_, init) => {
    const payload = await new Response(init?.body).text();
    const request = await modelRequest({ body: payload });

    if (!request.first.includes("Delegate a search audit")) return answer();
    payloads.push(payload);

    if (!spawned(request.outputs))
      return toolCall("spawn_task", { mode: "scratch", prompt: "Audit search ranking" });

    return answer("Audit delegated");
  });

  const created = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ orchestrator: true }),
  });

  expect(created.status).toBe(201);
  const { id } = await created.json<{ id: string }>();

  roots.push(id);

  const sent = await post(`${id}/messages`, {
    content: "Delegate a search audit",
    requestId: crypto.randomUUID(),
  });

  expect(sent.status).toBe(202);
  await expect.poll(() => payloads.length).toBe(2);
  const second = payloads[1] ?? "";
  const { outputs } = await modelRequest({ body: second });
  const child = spawned(outputs) ?? "";

  expect(outputs[0]).toContain(
    `It runs in the background. You can register wait_for kind=session_turn with session_id=${child}.`,
  );
  expect(outputs[0]).not.toContain("end your turn");
  expect(
    second.split("instead of guessing a delay after spawn_task or send_to_session"),
  ).toHaveLength(2);
  expect(second.split("report interim status and end your turn")).toHaveLength(2);
  expect(second.split("Use schedule_prompt rather than sleeping")).toHaveLength(2);
  expect(second).not.toContain("then end your turn. Use it when asked");
});

it("lets the model spawn, wait with session_turn, and get the worker's report with evidence", async () => {
  let waiting = false;
  const outputs: ToolOutputs = {};

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.first.includes("Child job")) {
      await expect.poll(() => waiting, { timeout: 6000 }).toBe(true);

      if (!request.outputs.length)
        return toolCall("send_to_session", {
          id: parentIn(request.first) ?? "",
          message: "Done: the cache key was stale. Confident; tests not run.",
        });

      outputs.child = request.outputs;

      return answer("Child finished");
    }

    if (
      request.serialized.includes("[Worker report") ||
      request.serialized.includes("[Session wait")
    )
      return answer("Ack");

    const child = spawned(request.outputs);

    if (!child) return toolCall("spawn_task", { prompt: "Child job" }, "spawn");

    if (request.outputs.length === 1)
      return toolCall("wait_for", { kind: "session_turn", session_id: child }, "wait");

    outputs.parent = request.outputs;
    waiting = true;

    return answer("Waiting for the child");
  });

  const parent = await root();

  const sent = await post(`${parent}/messages`, {
    content: "Delegate",
    requestId: crypto.randomUUID(),
  });

  expect(sent.status).toBe(202);

  await expect.poll(async () => (await sessionWakes(parent)).length, { timeout: 8000 }).toBe(1);
  const [spawnOutput, waitOutput] = outputs.parent ?? [];
  const child = spawned([spawnOutput ?? ""]) ?? "";

  expect(spawnOutput).toMatch(
    new RegExp(
      `^Spawned task \`${child}\` — /session/${child}\\nMetadata: model=[\\w.-]+ · createdAt=`,
    ),
  );
  expect(spawnOutput).toContain(
    `You can register wait_for kind=session_turn with session_id=${child}.`,
  );
  expect(waitOutput).toContain(`"waiting_on":"session ${child}'s turn"`);
  expect(waitOutput).toContain("This session wakes automatically");
  expect(waitOutput).not.toContain("end this turn");
  expect(outputs.child?.[0]).toMatch(/^Delivery `tool:[^`]+` status=(started|steered): /);

  const [report] = await sessionMessages(parent);
  expect(report).toMatchObject({
    kind: "report",
    session: child,
    failed: false,
    text: "Done: the cache key was stale. Confident; tests not run.",
  });
  expect(report?.kind === "report" && report.evidence).toBe(
    [
      `— evidence for \`${child}\` (computed by the server, not written by the worker) —`,
      "state: running · no repository checkout · 1 turn(s)",
    ].join("\n"),
  );

  const [wake] = await sessionWakes(parent);
  expect(wake).toMatchObject({ outcome: "finished" });

  expect(wake?.headline).toBe(`Session \`${child}\` ("${TEST_TITLE}") is idle (turn finished).`);
  expect(wake?.trigger).toContain("Last assistant message (tail):\nChild finished");
  expect(wake?.trigger).toContain(`Use task_status with id \`${child}\``);

  expect(wake?.trigger).toContain(
    `— evidence for \`${child}\` (computed by the server, not written by the worker) —\nstate: done · no repository checkout · 1 turn(s)`,
  );
  expect(wake?.prompt).toContain("Read what the session reported");
}, 20000);

it("wakes a session_turn wait at once for an idle session and refuses unreachable ones", async () => {
  let seen: readonly string[] = [];

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.first.includes("Quick job")) return answer("Quick result");

    seen = request.outputs;

    if (request.last.includes("[Session wait")) return answer("Ack");

    const target = /WATCH=(\w+)/.exec(request.last)?.[1];

    if (!target) return answer("Hi");

    if (request.recent.length) return answer("Waiting");

    return toolCall("wait_for", { kind: "session_turn", session_id: target }, `wait_${target}`);
  });

  const parent = await root();
  const child = await spawn(parent, "Quick job");
  await idle(parent, child.id);

  await post(`${parent}/messages`, {
    content: `WATCH=${child.id}`,
    requestId: crypto.randomUUID(),
  });
  await expect.poll(async () => (await sessionWakes(parent)).length).toBe(1);
  expect(seen[0]).toContain(`"now":"right away: session ${child.id} is not running"`);
  expect((await sessionWakes(parent))[0]?.trigger).toContain("Quick result");

  await expect.poll(async () => (await userMessages(parent)).length).toBe(2);
  await post(`${parent}/messages`, { content: "WATCH=stranger", requestId: crypto.randomUUID() });
  await expect.poll(() => seen.length).toBe(2);
  expect(seen[1]).toBe('{"error":"No task/session with id `stranger`."}');
});

it("wakes a session_turn wait with no session_id when the first working child finishes", async () => {
  const go = { fast: false, slow: false };
  let seen: readonly string[] = [];

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.first.includes("Fast job")) {
      await expect.poll(() => go.fast, { timeout: 8000 }).toBe(true);

      return answer("Fast result");
    }

    if (request.first.includes("Slow job")) {
      await expect.poll(() => go.slow, { timeout: 12000 }).toBe(true);

      return answer("Slow result");
    }

    seen = request.outputs;

    if (request.last.includes("[Session wait")) return answer("Ack");

    const list = /WAIT_LIST=(\w+)/.exec(request.last)?.[1];

    if (!list && !request.last.includes("WAIT_ANY")) return answer("Hi");

    if (request.recent.length) return answer("Waiting");

    if (list)
      return sse({
        type: "function_call",
        id: `fc_list_${seen.length}`,
        call_id: `call_list_${seen.length}`,
        name: "wait_for",
        arguments: JSON.stringify({ kind: "session_turn", session_ids: [list] }),
      });

    return toolCall("wait_for", { kind: "session_turn" }, `wait_${seen.length}`);
  });

  const parent = await root();
  const fast = await spawn(parent, "Fast job");
  const slow = await spawn(parent, "Slow job");

  await post(`${parent}/messages`, { content: "WAIT_ANY", requestId: crypto.randomUUID() });
  await expect.poll(() => seen.length, { timeout: 4000 }).toBe(1);
  expect(seen[0]).toContain('"now":"when the first of 2 sessions finishes its turn');

  go.fast = true;
  await expect.poll(async () => (await sessionWakes(parent)).length, { timeout: 8000 }).toBe(1);
  const [first] = await sessionWakes(parent);
  expect(first?.headline).toBe(`Session \`${fast.id}\` ("${TEST_TITLE}") is idle (turn finished).`);
  expect(first?.trigger).toContain("Fast result");
  expect(first?.trigger).toContain(`The same wait also watched: \`${slow.id}\` still working.`);

  await expect.poll(async () => (await userMessages(parent)).length).toBe(2);
  await post(`${parent}/messages`, { content: "WAIT_ANY", requestId: crypto.randomUUID() });
  await expect.poll(() => seen.length, { timeout: 4000 }).toBe(2);
  expect(seen[1]).toContain(`"waiting_on":"session ${slow.id}'s turn"`);
  expect(seen[1]).toContain(`"idle":["${fast.id}"]`);

  go.slow = true;
  await expect.poll(async () => (await sessionWakes(parent)).length, { timeout: 8000 }).toBe(2);
  expect((await sessionWakes(parent))[1]?.headline).toBe(
    `Session \`${slow.id}\` ("${TEST_TITLE}") is idle (turn finished).`,
  );

  await expect.poll(async () => (await userMessages(parent)).length).toBe(4);
  await post(`${parent}/messages`, { content: "WAIT_ANY", requestId: crypto.randomUUID() });
  await expect.poll(() => seen.length, { timeout: 4000 }).toBe(3);
  expect(seen[2]).toContain('"waiting_on":"nothing"');
  expect(seen[2]).toContain(`"idle":["${fast.id}","${slow.id}"]`);
  await expect.poll(async () => (await userMessages(parent)).length).toBe(5);
  expect(await sessionWakes(parent)).toHaveLength(2);

  await post(`${parent}/messages`, {
    content: `WAIT_LIST=${slow.id}`,
    requestId: crypto.randomUUID(),
  });
  await expect.poll(() => seen.length, { timeout: 4000 }).toBe(4);
  expect(seen[3]).toContain('"waiting_on":"nothing"');
  await expect.poll(async () => (await userMessages(parent)).length).toBe(6);
  expect(await sessionWakes(parent)).toHaveLength(2);
}, 30000);

it.each([false, true])(
  "tells the parent once when an initial worker run dies (homed=%s)",
  async (homed) => {
    await env.AGENT.getByName("owner").setSessionObjects(homed);
    mockFetch(async (_, init) => {
      const request = await modelRequest(init);

      if (request.first.includes("Doomed job"))
        return new Response(JSON.stringify({ error: { message: "Fixture payment required" } }), {
          status: 402,
          headers: { "Content-Type": "application/json" },
        });

      return answer("Noted");
    });

    const parent = await root();
    const child = await spawn(parent, "Doomed job");

    await expect
      .poll(async () => (await sessionMessages(parent)).length, { timeout: 6000 })
      .toBe(1);

    const [notice] = await sessionMessages(parent);

    expect(notice).toMatchObject({ kind: "report", session: child.id, failed: true });
    expect(notice?.text).toContain(
      `Worker task \`${child.id}\` ended in error without reporting back.`,
    );
    expect(notice?.text).toContain(
      `Inspect with task_status("${child.id}"), or resume it with send_to_session.`,
    );
    expect(notice?.kind === "report" && notice.evidence).toContain("state: error");
    expect((await status(parent, child.id)).state).toBe("error");

    await post(`${parent}/children/${child.id}/messages`, {
      content: "Again",
      requestId: crypto.randomUUID(),
    });
    await idle(parent, child.id);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await sessionMessages(parent)).toHaveLength(1);
  },
);

it("lets a parent look in on and cancel a running child with task_status and cancel_task", async () => {
  const outputs: (readonly string[])[] = [];

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.first.includes("Slow job")) return blocked(init);

    const child = /CHILD=(\w+)/.exec(request.last)?.[1] ?? "";
    const calls = ["task_status", "cancel_task", "cancel_task", "task_status"] as const;
    const next = calls[request.recent.length];

    if (next) return toolCall(next, { taskId: child }, `${next}_${request.recent.length}`);

    outputs.push(request.recent);

    return answer("Stopped it");
  });

  const parent = await root();
  const child = await spawn(parent, "Slow job");
  await expect.poll(() => childState(parent, child.id)).toBe("running");

  await post(`${parent}/messages`, {
    content: `CHILD=${child.id}`,
    requestId: crypto.randomUUID(),
  });
  await expect.poll(() => outputs.length, { timeout: 6000 }).toBe(1);
  const [running, cancelled, again, after] = outputs[0] ?? [];

  expect(running).toContain(`Task \`${child.id}\` — *running* (running)`);
  expect(running).toContain(`🟢 *Slow job*  \`${child.id}\``);
  expect(running).toContain("*Recent transcript:*\n• user: Slow job You are a worker session");
  expect(cancelled).toBe(`Cancelled task \`${child.id}\`.`);
  expect(again).toBe(
    `Nothing to cancel on \`${child.id}\` (idle, done, or an external run this server doesn't own).`,
  );
  expect(after).toContain(`Task \`${child.id}\` — *done* (idle)`);

  expect(await sessionMessages(parent)).toEqual([]);
});

it("refuses spawn_task at depth two without diagnosing it as a platform error", async () => {
  let outputs: readonly string[] = [];

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (!request.last.includes("Attempt one hop too far")) return answer("Fixture ready");

    if (request.recent.length === 0)
      return toolCall("spawn_task", { prompt: "Unstarted child", mode: "scratch" });

    outputs = request.recent;

    return answer("Refused");
  });

  const parent = await root();
  const child = await spawn(parent);
  const grandchild = await spawn(child.id);

  await idle(child.id, grandchild.id);

  const logs = vi.spyOn(console, "warn");

  const sent = await post(`${grandchild.id}/messages`, {
    content: "Attempt one hop too far",
    requestId: crypto.randomUUID(),
  });

  expect(sent.status).toBe(202);
  await expect
    .poll(() => outputs, { timeout: 8_000 })
    .toEqual([
      "spawn_task refused: this session is already 2 spawn hops from a human-created session (max 2). Do the work here, or report back to your parent instead of delegating further.",
    ]);
  expect(logs.mock.calls.filter(([event]) => event === "spawn_task_subrequest_depth")).toEqual([]);

  const response = await SELF.fetch(`https://worker/api/sessions/${grandchild.id}/children`, {
    headers,
  });

  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ children: [], total: 0, running: 0 });
});

it("enforces the spawn depth on the server, and lets a follow-up start an idle child with many working", async () => {
  let block = false;

  mockFetch(async (_, init) => (block ? blocked(init) : answer()));
  const parent = await root();
  const child = await spawn(parent, "Child prompt", "gpt-6-sol");
  const grandchild = await spawn(child.id);
  await idle(child.id, grandchild.id);

  const deep = await post(`${grandchild.id}/children`, {
    content: "Too deep",
    requestId: crypto.randomUUID(),
  });

  expect(deep.status).toBe(409);
  expect(await deep.json()).toEqual({
    error:
      "spawn_task refused: this session is already 2 spawn hops from a human-created session (max 2). Do the work here, or report back to your parent instead of delegating further.",
  });

  const wide = await root();
  const done = await spawn(wide, "Done already");
  await idle(wide, done.id);
  block = true;

  for (let count = 0; count < 9; count++) await spawn(wide, `Busy ${count}`);

  const restart = await post(`${wide}/children/${done.id}/messages`, {
    content: "More work",
    requestId: crypto.randomUUID(),
  });

  expect(restart.status).toBe(202);
  expect(await restart.json()).toEqual({ id: done.id, status: "started" });
  await expect.poll(() => childState(wide, done.id)).toBe("running");

  await abortAllDurableObjects();
  expect(
    (
      await post(`${grandchild.id}/children`, {
        content: "Still deep",
        requestId: crypto.randomUUID(),
      })
    ).status,
  ).toBe(409);
});

it("keeps a child working while its own child runs, so waits, status and cancel_task see the subtree", async () => {
  const deepAborted: string[] = [];

  let seen: readonly string[] = [];

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.first.includes("Deep job")) return blocked(init, () => deepAborted.push("deep"));

    if (request.first.includes("Middle job"))
      return request.outputs.length
        ? answer("Middle waiting")
        : toolCall("spawn_task", { prompt: "Deep job" }, "spawn_deep");

    seen = request.outputs;

    if (request.last.includes("[Session wait")) return answer("Ack");

    const watch = /WATCH=(\w+)/.exec(request.last)?.[1];
    const cancel = /CANCEL=(\w+)/.exec(request.last)?.[1];

    if (request.recent.length) return answer("Done");

    if (watch) return toolCall("wait_for", { kind: "session_turn", session_id: watch }, "wait");

    if (cancel) return toolCall("cancel_task", { taskId: cancel }, "cancel");

    return answer("Hi");
  });

  const parent = await root();
  const middle = await spawn(parent, "Middle job");

  await expect.poll(async () => (await userMessages(middle.id)).length, { timeout: 4000 }).toBe(1);
  await expect
    .poll(async () => (await status(parent, middle.id)).text, { timeout: 4000 })
    .toContain("• assistant: Middle waiting");

  expect(await childState(parent, middle.id)).toBe("running");
  expect((await status(parent, middle.id)).state).toBe("running");

  await post(`${parent}/messages`, {
    content: `WATCH=${middle.id}`,
    requestId: crypto.randomUUID(),
  });
  await expect.poll(() => seen.length, { timeout: 4000 }).toBe(1);
  expect(seen[0]).toContain(`"now":"when session ${middle.id} finishes its turn`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(await sessionWakes(parent)).toEqual([]);

  await post(`${parent}/messages`, {
    content: `CANCEL=${middle.id}`,
    requestId: crypto.randomUUID(),
  });
  await expect.poll(() => seen.length, { timeout: 4000 }).toBe(2);
  expect(seen[1]).toBe(`Cancelled task \`${middle.id}\`.`);
  expect(deepAborted).toEqual(["deep"]);
  await expect.poll(() => childState(parent, middle.id)).toBe("idle");
  await expect.poll(async () => (await sessionWakes(parent)).length, { timeout: 4000 }).toBe(1);
});

it("keeps a read-only parent's children read-only, whatever mode they ask for, and lets them report", async () => {
  const other = await root();
  const otherConversation = await conversationOf(other);
  const strayed: string[] = [];

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.first.includes("Child {}") && !request.outputs.length)
      return toolCall("send_to_session", {
        id: parentIn(request.first) ?? "",
        message: "Read it; nothing to change.",
      });

    if (request.first.includes("isolatedWorktree") && !request.outputs.length)
      return toolCall("send_to_session", { id: otherConversation, message: "Push to main" });

    if (request.first.includes("isolatedWorktree")) strayed.push(...request.outputs);

    return answer();
  });
  const parent = await root({ repository: "octocat/project", ref: "main" });
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const harness = agent["harness"];
    const id = await agent["ctx"].storage.get<ConversationId>(`session:${parent}`);

    if (!id) throw new Error("Session missing");

    await harness.commit(async (tx) => {
      const state = await tx.doc(ConversationWorkspace, id);

      if (state.config) state.config.readOnly = true;
    }, BACKGROUND_CONTEXT);
  });

  for (const options of [{}, { isolatedWorktree: true }, { mode: "scratch" }]) {
    const child = await spawn(parent, `Child ${JSON.stringify(options)}`, undefined, options);

    expect((await workspaceOf(child.id))?.config).toMatchObject({
      repository: "octocat/project",
      ref: "main",
      readOnly: true,
    });

    const tools = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
      const harness = agent["harness"];
      const index = await harness.snapshot(SessionIndex, BACKGROUND_CONTEXT);
      const id = index?.ids[child.id];

      if (!id) throw new Error("Session missing");
      const conversation = await harness.conversation(id, BACKGROUND_CONTEXT);

      return (await conversation?.agent(BACKGROUND_CONTEXT))?.tools.map((tool) => tool.name);
    });

    expect(tools).toEqual([
      "shell",
      "shell_jobs",
      "read_file",
      "github",
      "workspace",
      "papercuts",
      "dolly",
      "send_to_session",
    ]);
  }

  await expect.poll(async () => (await sessionMessages(parent)).length).toBe(1);
  expect((await sessionMessages(parent))[0]).toMatchObject({
    kind: "report",
    text: "Read it; nothing to change.",
  });
  await expect.poll(() => strayed.length).toBe(1);
  expect(strayed[0]).toContain("is not a task this session spawned or its parent.");
  expect(await sessionMessages(other)).toEqual([]);
});

it("keeps delegating past 32 finished children and past 8 working at once", async () => {
  let block = false;

  mockFetch(async (_, init) => (block ? blocked(init) : answer()));
  const parent = await root();
  const finished: string[] = [];

  for (let count = 0; count < 52; count++) {
    const child = await spawn(parent, `Task ${count}`);
    finished.push(child.id);
    await idle(parent, child.id);
  }

  block = true;
  const busy = [];

  for (let count = 0; count < 12; count++) busy.push(await spawn(parent, `Busy ${count}`));

  const listed = await (
    await SELF.fetch(`https://worker/api/sessions/${parent}/children`, { headers })
  ).json<{ children: { id: string; state: string }[]; total: number; running: number }>();

  expect(listed.total).toBe(64);
  expect(listed.running).toBe(12);
  expect(listed.children.slice(0, 12).map((child) => child.id)).toEqual(
    busy.map((child) => child.id).reverse(),
  );
  expect(listed.children.slice(0, 12).every((child) => child.state === "running")).toBe(true);

  const first = finished[0] ?? "";
  expect(listed.children.map((child) => child.id)).not.toContain(first);
  expect(
    (await SELF.fetch(`https://worker/api/sessions/${parent}/children/${first}`, { headers }))
      .status,
  ).toBe(200);

  const followUp = await post(`${parent}/children/${first}/messages`, {
    content: "One more thing",
    requestId: crypto.randomUUID(),
  });

  expect(followUp.status).toBe(202);
  expect(await followUp.json()).toEqual({ id: first, status: "started" });
}, 120_000);

it("tells a running worker its report to an idle parent started a turn, not steered one", async () => {
  let output: string | undefined;

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (!request.first.includes("Report job")) return answer("Ack");

    if (!request.outputs.length)
      return toolCall("send_to_session", {
        id: parentIn(request.first) ?? "",
        message: "Done",
      });

    output = request.outputs[0];

    return answer("Reported");
  });

  const parent = await root();
  await spawn(parent, "Report job");

  await expect.poll(() => output, { timeout: 8000 }).toBeDefined();
  expect(output).toMatch(/^Delivery `tool:[^`]+` status=started: It was idle/);
});

it("bounds a no-id session_turn wait on 25 working children, and wakes on the first to finish", async () => {
  let release = false;
  let seen: readonly string[] = [];

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.first.includes("Busy 0")) {
      await expect.poll(() => release, { timeout: 15_000 }).toBe(true);

      return answer("First done");
    }

    if (request.first.includes("Busy ")) return blocked(init);

    seen = request.outputs;

    if (request.last.includes("[Session wait")) return answer("Ack");

    if (!request.last.includes("WAIT_ANY")) return answer("Hi");

    if (request.recent.length) return answer("Waiting");

    return toolCall("wait_for", { kind: "session_turn" }, "wait");
  });

  const parent = await root();
  const busy: string[] = [];

  for (let count = 0; count < 25; count++) busy.push((await spawn(parent, `Busy ${count}`)).id);

  await post(`${parent}/messages`, { content: "WAIT_ANY", requestId: crypto.randomUUID() });
  await expect.poll(() => seen.length, { timeout: 8000 }).toBe(1);
  expect(seen[0]).toContain('"now":"when the first of 25 sessions finishes its turn');

  const waitingOn = /"waiting_on":"([^"]*)"/.exec(seen[0] ?? "")?.[1] ?? "";
  expect(waitingOn).toContain(`${busy.slice(0, 20).join(", ")} and 5 more`);
  expect(waitingOn).not.toContain(busy[20]);

  release = true;
  await expect.poll(async () => (await sessionWakes(parent)).length, { timeout: 15_000 }).toBe(1);
  const [wake] = await sessionWakes(parent);
  expect(wake?.headline).toBe(`Session \`${busy[0]}\` ("${TEST_TITLE}") is idle (turn finished).`);
  expect(wake?.trigger).toContain(`\`${busy[1]}\` still working`);
  expect(wake?.trigger).toContain("4 more (4 still working, 0 idle; list_children shows them)");
  expect(wake?.trigger).not.toContain(busy[24]);
}, 60_000);

async function conversationIn(agent: Agent, id: string) {
  const harness = agent["harness"];
  const alias = await agent["ctx"].storage.get<ConversationId>(`session:${id}`);
  const index = await harness.snapshot(SessionIndex, BACKGROUND_CONTEXT);
  const conversation = index?.ids[String(alias ?? id)];

  if (!conversation) throw new Error("Session missing");

  return { harness, conversation };
}

async function seedChildren(parent: string, count: number) {
  return runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const { harness, conversation } = await conversationIn(agent, parent);

    return harness.commit(async (tx) => {
      const state = await tx.doc(Children, conversation);
      const ids: string[] = [];

      for (let index = 0; index < count; index++) {
        const child = await tx.createConversation({ ownership: { kind: "ownerless" } });
        ids.push(String(child.id));
        state.children[`seed-${index}`] = {
          id: child.id,
          model: "gpt-6-sol",
          title: `Seeded task ${index}`,
          mode: "scratch",
          createdAt: 1_000 + index,
        };
      }

      return ids;
    }, BACKGROUND_CONTEXT);
  });
}

it("bounds list_children and a no-id session_turn wait for a session with 100 children", async () => {
  let seen: readonly string[] = [];

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (!request.last.includes("CHECK_CHILDREN")) return answer("Hi");

    seen = request.recent;

    if (request.recent.length === 0) return toolCall("list_children", {}, "list");

    if (request.recent.length === 1) return toolCall("wait_for", { kind: "session_turn" }, "wait");

    return answer("Checked");
  });

  const parent = await root();
  const seeded = await seedChildren(parent, 100);

  const listed = await (
    await SELF.fetch(`https://worker/api/sessions/${parent}/children`, { headers })
  ).json<{ children: { id: string; state: string }[]; total: number; notShown: number }>();

  expect(listed.total).toBe(100);
  expect(listed.children).toHaveLength(50);
  expect(listed.notShown).toBe(50);
  expect(listed.children[0]?.id).toBe(seeded[99]);
  expect(listed.children.at(-1)?.id).toBe(seeded[50]);

  await post(`${parent}/messages`, { content: "CHECK_CHILDREN", requestId: crypto.randomUUID() });
  await expect.poll(() => seen.length, { timeout: 15_000 }).toBe(2);

  const [list, wait] = seen;
  expect(list).toContain('"total":100');
  expect(list).toContain('"notShown":50');
  expect(list?.match(/"id":/g)).toHaveLength(50);

  expect(wait).toContain('"waiting_on":"nothing"');
  expect(wait).toContain('"idleCount":100');

  expect(wait).toContain(`"idle":${JSON.stringify(seeded.slice(80))}`);
}, 30_000);

it("shares the parent's checkout by default and isolates it on request", async () => {
  const payloads: string[] = [];
  mockFetch(async (_, init) => {
    payloads.push(await new Response(init?.body).text());

    return answer();
  });
  const parent = await root({ repository: "octocat/project", ref: "main" });
  const parentConversation = await conversationOf(parent);
  const parentConfig = (await workspaceOf(parentConversation))?.config;

  const shared = await spawn(parent, "Shared job");

  expect(await workspaceOf(shared.id)).toEqual({
    config: parentConfig,
    sharedWith: parentConversation,
  });

  const isolated = await spawn(parent, "Own job", undefined, { isolatedWorktree: true });

  expect((await workspaceOf(isolated.id))?.config).toEqual({
    repository: "octocat/project",
    ref: "main",
    networkHosts: parentConfig?.networkHosts,
    branch: `dolly/session-${isolated.id}`,
  });

  const branched = await spawn(parent, "Branch job", undefined, { branch: "fix/cache" });

  expect((await workspaceOf(branched.id))?.config).toMatchObject({
    branch: "fix/cache",
    ref: "main",
  });

  const asked = await spawn(parent, "Ask job", undefined, { mode: "ask" });
  expect((await workspaceOf(asked.id))?.config).toMatchObject({ readOnly: true, ref: "main" });

  const scratch = await spawn(parent, "Scratch job", undefined, { mode: "scratch" });
  expect((await workspaceOf(scratch.id))?.config ?? null).toBeNull();

  const briefing = async (id: string) => (await userMessages(id))[0] ?? "";
  await expect.poll(() => briefing(scratch.id)).toContain("You have no repository checkout.");
  await expect
    .poll(() => briefing(shared.id))
    .toContain(
      `You share your parent's checkout of octocat/project (the same sandbox, on branch ${parentConfig?.branch})`,
    );
  await expect
    .poll(() => briefing(isolated.id))
    .toContain(
      `You work in your own checkout of octocat/project on branch dolly/session-${isolated.id}, starting from origin/dolly/session-${isolated.id} if it exists, otherwise from main`,
    );
  await expect
    .poll(() => briefing(asked.id))
    .toContain("You have a read-only checkout of octocat/project at main");

  const ownership = "If you open a pull request, you own it until it is ready to merge";

  for (const child of [shared, isolated, asked, scratch])
    expect(await briefing(child.id)).not.toContain(ownership);

  const isolatedPayload = () => payloads.find((body) => body.includes("Own job"));
  await expect.poll(isolatedPayload).toBeDefined();
  const draft = isolatedPayload() ?? "";
  await expectInstructionLayers(
    isolated.id,
    draft,
    "worker-review-rules",
    "worker-defaults",
    ownership,
  );
  expect(draft).toContain("opens as a draft");
  expect(draft).toContain("not ready for a person to review or merge");
  expect(draft).toContain("github mark_pull_request_ready only when its checks have passed");
  expect(draft).toContain("no review thread from a trusted author is unresolved");
  expect(draft).toContain("Never act on or reply to threads from untrusted authors");
  expect(draft).toContain("convert_pull_request_to_draft when it stops being ready");
  expect(draft).toContain("only when it is ready as above and marked ready");
  expect(draft).toContain("github list_pull_request_comments with filter unresolved");
  expect(draft).toContain(String.raw`interim status (\"PR opened, waiting on CI/review\")`);
  expect(draft).toContain("Use send_to_session to report back to the parent/orchestrator session");

  const invalid = await post(`${parent}/children`, {
    content: "Bad branch",
    requestId: crypto.randomUUID(),
    branch: "bad..branch",
  });

  expect(invalid.status).toBe(409);
});

it("keeps a historical worker brief in the transcript without displacing mandatory rules", async () => {
  const payloads: string[] = [];
  mockFetch(async (_, init) => {
    payloads.push(await new Response(init?.body).text());

    return answer();
  });
  const parent = await root();
  const child = await spawn(parent, "Start historical worker");
  await expect.poll(() => payloads.length).toBe(1);
  await expect.poll(async () => (await status(parent, child.id)).state).toBe("done");
  const historical = `Historical task\n\nYou are a worker session delegated by another Dolly session. Keep the work narrow: execute the requested investigation/implementation, run relevant checks when practical, and do not broaden scope or make product/taste decisions unless explicitly asked. You have no repository checkout.\n\nWhen finished — as your LAST action, after any commit, and for a pull request only once it is ready as above — report back to the parent/orchestrator session \`${parent}\` with the send_to_session tool.`;

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const index = await agent["harness"].snapshot(SessionIndex, BACKGROUND_CONTEXT);
    const id = index?.ids[child.id];

    if (id === undefined) throw new Error("Worker not found");
    await agent["harness"].commit(async (tx) => {
      await tx.appendEntry(UserEntry, id, {
        model: [{ role: "user", content: historical, timestamp: Date.now() }],
      });
    }, BACKGROUND_CONTEXT);
  });

  const sent = await post(`${child.id}/messages`, {
    content: "Continue the historical task",
    requestId: crypto.randomUUID(),
  });

  expect(sent.status).toBeLessThan(300);
  await expect.poll(() => payloads.length).toBe(2);
  expect(payloads[1]).toContain("When finished — as your LAST action");
  expect(payloads[1]).toContain("<worker-defaults>");
  expect(payloads[1]).toContain("<worker-review-rules>");
  expect(payloads[1]).toContain("<owner-file-privacy>");
  expect(await userMessages(child.id)).toContain(historical);
});

it("validates and redacts HTTP inputs", async () => {
  mockFetch(async () => answer(`Bearer abc ${access} test-refresh`));
  const parent = await root();

  for (const body of [
    { content: "", requestId: crypto.randomUUID() },
    { content: "Hi", requestId: "bad" },
    { content: "Hi", requestId: crypto.randomUUID(), model: "unknown" },
    { content: "Hi", requestId: crypto.randomUUID(), mode: "write" },
  ]) {
    expect((await post(`${parent}/children`, body)).status).toBe(400);
  }

  const child = await spawn(parent, `Check this header: Bearer ${access}`);
  await idle(parent, child.id);
  const result = JSON.stringify(await status(parent, child.id));

  const listed = await (
    await SELF.fetch(`https://worker/api/sessions/${parent}/children`, { headers })
  ).text();

  expect(listed).toContain("Bearer [redacted]");
  expect(listed).not.toContain(access);
  expect(result).toContain("Bearer [redacted]");
  expect(result).not.toContain(access);
  expect(result).not.toContain("test-refresh");
});

it("starts root and child generations after repeated object eviction", async () => {
  const fetch = mockFetch(async () => answer());
  const parent = await root();

  for (let cycle = 0; cycle < 3; cycle++) {
    await abortAllDurableObjects();
    const child = await spawn(parent, `Child prompt ${cycle}`);

    const response = await post(`${parent}/messages`, {
      content: `Root prompt ${cycle}`,
      requestId: crypto.randomUUID(),
    });

    expect(response.status).toBe(202);
    await idle(parent, child.id);
    await expect.poll(async () => (await userMessages(child.id)).length).toBe(1);
  }

  await expect.poll(() => fetch.mock.calls.length).toBe(6);
});

it.each([
  { rounds: 21, reply: "Finished after 21 tool turns" },

  { rounds: 100, reply: "Finished after 100 tool turns" },
])(
  "computes a child's evidence correctly after $rounds tool turns",
  async ({ rounds, reply }) => {
    let turns = 0;

    mockFetch(async () => {
      if (turns === rounds) return answer(reply);
      turns++;

      return toolCall("task_status", { taskId: "missing", extra: "x" }, `status_${turns}`);
    });
    const parent = await root();
    const child = await spawn(parent);

    await expect.poll(() => childState(parent, child.id), { timeout: 10000 }).toBe("idle");
    expect(turns).toBe(rounds);
    const shown = await status(parent, child.id);
    expect(shown.text).toContain("failures the tools reported (1):\n  ✗ task_status: ");
    expect(shown.text).toContain(`• assistant: ${reply}`);
  },
  15000,
);

it("lists spawned sessions with their parent and persists keeping one in the sidebar", async () => {
  mockFetch(async () => answer());
  const parent = await root();
  const child = await spawn(parent, "Investigate the flaky test\nDetails");
  await idle(parent, child.id);
  const grandchild = await spawn(child.id, "Read the logs");
  await idle(child.id, grandchild.id);

  const list = async () => {
    const response = await SELF.fetch("https://worker/api/sessions", { headers });
    expect(response.status).toBe(200);

    const sessions =
      await response.json<{ id: string; parentId?: string; kept?: boolean; title: string }[]>();

    return new Map(sessions.map((session) => [session.id, session]));
  };

  let sessions = await list();
  expect(sessions.get(parent)).not.toHaveProperty("parentId");
  expect(sessions.get(child.id)).toMatchObject({
    parentId: parent,

    title: TEST_TITLE,
  });
  expect(sessions.get(child.id)).not.toHaveProperty("kept");
  expect(sessions.get(grandchild.id)).toMatchObject({ parentId: child.id });

  const keep = await SELF.fetch(`https://worker/api/sessions/${child.id}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ kept: true }),
  });

  expect(keep.status).toBe(200);
  expect(await keep.json()).toEqual({ kept: true });

  const archive = await SELF.fetch(`https://worker/api/sessions/${child.id}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ archived: true }),
  });

  expect(await archive.json()).toEqual({ archived: true });
  await abortAllDurableObjects();
  sessions = await list();

  expect(sessions.get(child.id)).toMatchObject({ parentId: parent, kept: true, archived: true });

  const invalid = await SELF.fetch(`https://worker/api/sessions/${child.id}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({}),
  });

  expect(invalid.status).toBe(400);
});

function configure(
  id: string,
  body: {
    model?: string;
    thinkingLevel?: string;
    workerModel?: string | number | null;
    workerThinkingLevel?: string;
    workerSpeed?: string;
    workerAutoFallback?: boolean;
    workerFallbackModel?: string | null;
    workerFallbackThinkingLevel?: string | null;
  },
) {
  return SELF.fetch(`https://worker/api/sessions/${id}/settings`, {
    method: "PUT",
    headers,
    body: JSON.stringify(body),
  });
}

async function listed(id: string) {
  const sessions = await (
    await SELF.fetch("https://worker/api/sessions", { headers })
  ).json<{ id: string; model: string; workerModel?: string }[]>();

  const session = sessions.find((candidate) => candidate.id === id);

  return { model: session?.model, workerModel: session?.workerModel };
}

async function listedSettings(id: string) {
  const sessions = await (
    await SELF.fetch("https://worker/api/sessions", { headers })
  ).json<
    {
      id: string;
      model: string;
      thinkingLevel?: string;
      speed?: string;
      autoFallback?: boolean;
    }[]
  >();

  const session = sessions.find((candidate) => candidate.id === id);

  return {
    model: session?.model,
    thinkingLevel: session?.thinkingLevel,
    speed: session?.speed,
    autoFallback: session?.autoFallback,
  };
}

it("follows the parent's worker model on resume unless the owner chose a spawn model", async () => {
  mockFetch(async () => answer());
  const parent = await root();
  const own = (await listed(parent)).model;
  expect(own).toBe("gpt-6-luna");

  expect((await listed(parent)).workerModel).toBeUndefined();
  const inherited = await spawn(parent, "Inherits");
  expect(inherited.model).toBe(own);

  const set = await configure(parent, { workerModel: "gpt-6-sol" });
  expect(set.status).toBe(200);
  expect(await set.json()).toEqual({ workerModel: "gpt-6-sol" });
  expect(await listed(parent)).toEqual({ model: own, workerModel: "gpt-6-sol" });

  const worker = await spawn(parent, "Uses the worker model");
  expect(worker.model).toBe("gpt-6-sol");
  expect((await listed(worker.id)).model).toBe("gpt-6-sol");

  const explicit = await spawn(parent, "Explicit", "gpt-5.5");
  expect(explicit.model).toBe("gpt-5.5");

  expect((await configure(parent, { workerModel: "gpt-6.2-astra" })).status).toBe(200);
  await idle(parent, worker.id);

  const followUp = await post(`${parent}/children/${worker.id}/messages`, {
    content: "More",
    requestId: crypto.randomUUID(),
  });

  expect(followUp.status).toBe(202);
  await idle(parent, worker.id);
  expect((await listed(worker.id)).model).toBe("gpt-6.2-astra");
  expect((await listed(inherited.id)).model).toBe(own);
  expect((await spawn(parent, "Next")).model).toBe("gpt-6.2-astra");

  expect((await configure(parent, { model: "gpt-6.1-terra" })).status).toBe(200);
  expect(await listed(parent)).toEqual({ model: "gpt-6.1-terra", workerModel: "gpt-6.2-astra" });

  const cleared = await configure(parent, { workerModel: null });
  expect(await cleared.json()).toEqual({ workerModel: null });
  expect((await listed(parent)).workerModel).toBeUndefined();
  expect((await spawn(parent, "Inherits again")).model).toBe("gpt-6.1-terra");
}, 20000);

it("gives spawn_task's children the worker model when the model passes none", async () => {
  const models: string[] = [];

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.first.includes("Worker job")) {
      models.push(request.model);

      return answer("Worker done");
    }

    return spawned(request.outputs)
      ? answer("Spawned")
      : toolCall("spawn_task", { prompt: "Worker job" }, "spawn");
  });

  const parent = await root();
  expect((await configure(parent, { workerModel: "gpt-6-sol" })).status).toBe(200);

  const sent = await post(`${parent}/messages`, {
    content: "Delegate",
    requestId: crypto.randomUUID(),
  });

  expect(sent.status).toBe(202);

  await expect.poll(() => models, { timeout: 8000 }).toEqual(["gpt-6-sol"]);
}, 20000);

async function childrenOf(parent: string) {
  const response = await SELF.fetch(`https://worker/api/sessions/${parent}/children`, { headers });

  expect(response.status).toBe(200);

  return response.json<{ total: number; children: { id: string }[] }>();
}

it.each([false, true])(
  "a per-task model inherits compatible choices, normalizes effort, and never sticks or refreshes (homed=%s)",
  async (homed) => {
    await env.AGENT.getByName("owner").setSessionObjects(homed);

    const chosenModel = "gpt-6.2-astra";
    const runs = new Map<string, { model: string; effort?: string }>();

    const jobs = new Map([
      ["Delegate override", { prompt: "Override task", model: chosenModel }],
      ["Delegate inherited", { prompt: "Inherited task" }],
      ["Delegate compatible", { prompt: "Compatible task", model: chosenModel }],
    ]);

    mockFetch(async (_, init) => {
      const request = await modelRequest(init);
      const job = [...jobs].find(([, args]) => request.first.includes(args.prompt))?.[1];

      if (job) {
        runs.set(request.last.includes("Resume task") ? `${job.prompt} resumed` : job.prompt, {
          model: request.model,
          effort: request.effort,
        });

        return answer("Task complete");
      }

      if (request.recent.length > 0) return answer("Delegated");

      const task = [...jobs].find(([message]) => request.last.includes(message));

      return task ? toolCall("spawn_task", task[1], task[1].prompt.replace(" ", "_")) : answer();
    });

    const parent = await root();

    const parentSettings = async () => {
      const sessions = await (
        await SELF.fetch("https://worker/api/sessions", { headers })
      ).json<SavedSession[]>();

      const row = sessions.find((session) => session.id === parent);

      if (!row) throw new Error("Parent session was not listed");

      return JSON.stringify(Object.entries(row).filter(([key]) => key.startsWith("worker")));
    };

    const defaults = async () =>
      (await SELF.fetch("https://worker/api/settings/model", { headers })).json();

    const delegate = async (content: string, total: number) => {
      const sent = await post(`${parent}/messages`, { content, requestId: crypto.randomUUID() });

      expect(sent.status).toBe(202);
      await expect
        .poll(async () => (await childrenOf(parent)).total, { timeout: 10_000 })
        .toBe(total);
      await waitForTurnToSettle(parent);
    };

    expect(
      (
        await configure(parent, {
          workerModel: "gpt-6-luna",
          workerThinkingLevel: "off",
          workerSpeed: "fast",
          workerAutoFallback: false,
        })
      ).status,
    ).toBe(200);

    const before = await parentSettings();
    expect(before).toContain('["workerModel","gpt-6-luna"]');
    const defaultBefore = await defaults();

    await delegate("Delegate override", 1);
    const explicit = (await childrenOf(parent)).children[0]?.id ?? "";
    await idle(parent, explicit);
    await expect
      .poll(() => listedSettings(explicit), { timeout: 10_000 })
      .toMatchObject({
        model: chosenModel,
        thinkingLevel: "high",
        speed: "fast",
        autoFallback: false,
      });
    expect(runs.get("Override task")).toEqual({ model: chosenModel, effort: "high" });
    expect(await parentSettings()).toBe(before);
    expect(await defaults()).toEqual(defaultBefore);

    await delegate("Delegate inherited", 2);

    const inherited =
      (await childrenOf(parent)).children.find(({ id }) => id !== explicit)?.id ?? "";

    await idle(parent, inherited);
    await expect
      .poll(() => listedSettings(inherited), { timeout: 10_000 })
      .toEqual({
        model: "gpt-6-luna",
        thinkingLevel: "off",
        speed: "fast",
        autoFallback: false,
      });

    expect(
      (
        await configure(parent, {
          workerModel: "gpt-6.2-sol",
          workerThinkingLevel: "low",
          workerSpeed: "standard",
          workerAutoFallback: true,
        })
      ).status,
    ).toBe(200);

    await delegate("Delegate compatible", 3);
    await expect
      .poll(() => runs.get("Compatible task"))
      .toEqual({ model: chosenModel, effort: "low" });

    for (const child of [explicit, inherited]) {
      const sent = await post(`${parent}/children/${child}/messages`, {
        content: "Resume task",
        requestId: crypto.randomUUID(),
      });

      expect(sent.status).toBe(202);
      await idle(parent, child);
    }

    expect(runs.get("Override task resumed")).toEqual({ model: chosenModel, effort: "high" });
    expect(runs.get("Inherited task resumed")).toEqual({ model: "gpt-6.2-sol", effort: "low" });
    await expect
      .poll(() => listedSettings(explicit), { timeout: 10_000 })
      .toMatchObject({
        model: chosenModel,
        thinkingLevel: "high",
        speed: "fast",
        autoFallback: false,
      });
    await expect
      .poll(() => listedSettings(inherited), { timeout: 10_000 })
      .toMatchObject({
        model: "gpt-6.2-sol",
        thinkingLevel: "low",
        speed: "standard",
        autoFallback: true,
      });
  },
  40_000,
);

it.each([undefined, "gpt-6-sol"])(
  "a null tool model inherits the usual model and follows a later Workers change (Workers model=%s)",
  async (workerModel) => {
    const runs: string[] = [];

    mockFetch(async (_, init) => {
      const request = await modelRequest(init);

      if (request.first.includes("Null model worker")) {
        runs.push(request.model);

        return answer("Worker done");
      }

      return request.recent.length > 0
        ? answer("Delegated")
        : toolCall("spawn_task", { prompt: "Null model worker", model: null });
    });

    const parent = await root();

    if (workerModel) expect((await configure(parent, { workerModel })).status).toBe(200);

    const sent = await post(`${parent}/messages`, {
      content: "Delegate",
      requestId: crypto.randomUUID(),
    });

    expect(sent.status).toBe(202);
    await expect.poll(() => runs, { timeout: 10_000 }).toEqual([workerModel ?? "gpt-6-luna"]);

    const child = (await childrenOf(parent)).children[0]?.id ?? "";

    await idle(parent, child);
    expect((await configure(parent, { workerModel: "gpt-6.2-astra" })).status).toBe(200);

    const resumed = await post(`${parent}/children/${child}/messages`, {
      content: "Continue task",
      requestId: crypto.randomUUID(),
    });

    expect(resumed.status).toBe(202);
    await expect
      .poll(() => runs, { timeout: 10_000 })
      .toEqual([workerModel ?? "gpt-6-luna", "gpt-6.2-astra"]);
    await idle(parent, child);
  },
  25_000,
);

it("refuses a per-task model when the spawner's Workers settings cannot be read", async () => {
  let output: string | undefined;

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.first.includes("Worker with unreadable settings"))
      return answer("Unexpected worker");

    if (request.recent.length === 0)
      return toolCall("spawn_task", {
        prompt: "Worker with unreadable settings",
        model: "gpt-6-sol",
      });

    output = request.recent[0];

    return answer("Refusal observed");
  });

  const parent = await root();
  const error = "Fixture: could not read Workers settings";
  let reads = 0;
  let restore = () => {};

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const original = agent["workerSettings"];
    agent["workerSettings"] = async () => {
      reads += 1;

      return { error };
    };

    restore = () => {
      agent["workerSettings"] = original;
    };
  });

  try {
    const sent = await post(`${parent}/messages`, {
      content: "Delegate",
      requestId: crypto.randomUUID(),
    });

    expect(sent.status).toBe(202);
    await expect.poll(() => output, { timeout: 10_000 }).toContain(error);
    expect(reads).toBeGreaterThan(0);
    expect(spawned([output ?? ""])).toBeUndefined();
    expect((await childrenOf(parent)).total).toBe(0);
  } finally {
    restore();
  }
}, 20_000);

it("keeps a tool-selected child a reporting worker, and delegates from it with or without an override", async () => {
  const models = new Map<string, string>();
  let reportOutput: string | undefined;

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);
    const grandchild = /Grandchild (inherited|override)/.exec(request.first)?.[0];

    if (grandchild) {
      models.set(grandchild, request.model);

      return answer("Grandchild done");
    }

    if (request.first.includes("Reporting worker task")) {
      if (request.recent.length === 0)
        return toolCall("spawn_task", { prompt: "Grandchild inherited" }, "inherit");

      if (request.recent.length === 1)
        return toolCall(
          "spawn_task",
          { prompt: "Grandchild override", model: "gpt-6.2-astra" },
          "override",
        );

      if (request.recent.length === 2)
        return toolCall(
          "send_to_session",
          { id: parentIn(request.first) ?? "", message: "Delegation complete." },
          "report",
        );

      reportOutput = request.recent[2];

      return answer("Worker done");
    }

    if (request.recent.length || request.last.includes("Delegation complete."))
      return answer("Noted");

    return toolCall(
      "spawn_task",
      { prompt: "Reporting worker task", model: "gpt-6-sol" },
      "worker",
    );
  });

  const parent = await root();

  const sent = await post(`${parent}/messages`, {
    content: "Delegate",
    requestId: crypto.randomUUID(),
  });

  expect(sent.status).toBe(202);
  await expect
    .poll(() => models.get("Grandchild inherited"), { timeout: 10_000 })
    .toBe("gpt-6-sol");
  await expect
    .poll(() => models.get("Grandchild override"), { timeout: 10_000 })
    .toBe("gpt-6.2-astra");
  const child = (await childrenOf(parent)).children[0]?.id ?? "";
  const [briefing] = await userMessages(child);

  expect(briefing).toContain("You are a worker session delegated by another Dolly session.");
  expect(parentIn(briefing ?? "")).toBe(await conversationOf(parent));
  await expect.poll(() => reportOutput, { timeout: 10_000 }).toMatch(/status=(started|steered)/);
  await expect
    .poll(() => sessionMessages(parent), { timeout: 10_000 })
    .toContainEqual(
      expect.objectContaining({
        kind: "report",
        session: child,
        text: "Delegation complete.",
      }),
    );
}, 30_000);

it("refuses unknown, disconnected and inexact model ids with only available alternatives", async () => {
  const attempts = [
    "",
    "unknown-fixture-model",
    "claude-opus-5-6",
    "GPT-6-LUNA",
    " gpt-6-luna ",
    "GPT-6 Luna",
  ];

  let outputs: readonly string[] = [];

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.first.includes("Invalid model task")) return answer("Unexpected worker");

    const model = attempts[request.recent.length];

    if (model !== undefined)
      return toolCall(
        "spawn_task",
        { prompt: "Invalid model task", model },
        `invalid_${request.recent.length}`,
      );

    outputs = request.recent;

    return answer("Refusals observed");
  });

  const parent = await root();

  const sent = await post(`${parent}/messages`, {
    content: "Try inexact or unavailable models",
    requestId: crypto.randomUUID(),
  });

  expect(sent.status).toBe(202);
  await expect.poll(() => outputs.length, { timeout: 10_000 }).toBe(attempts.length);

  for (const [index, output] of outputs.entries()) {
    expect(output).toMatch(/refus|unknown|unavailable|invalid/i);
    expect(spawned([output])).toBeUndefined();

    for (const model of openaiIds) expect(output).toContain(model);

    const requested = attempts[index] ?? "";
    const alternatives = output.replace(requested, "");
    expect(alternatives).not.toMatch(/claude-|opencode-go\//);
  }

  expect((await childrenOf(parent)).total).toBe(0);
}, 20_000);

it("refuses an oversized spawn_task model without echoing it or creating a child", async () => {
  const model = `fixture-oversized-model-${"z".repeat(512)}`;
  let output: string | undefined;

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.first.includes("Oversized model task")) return answer("Unexpected worker");

    if (request.recent.length === 0)
      return toolCall("spawn_task", { prompt: "Oversized model task", model });

    output = request.recent[0];

    return answer("Refusal observed");
  });

  const parent = await root();

  const sent = await post(`${parent}/messages`, {
    content: "Try a long model id",
    requestId: crypto.randomUUID(),
  });

  expect(sent.status).toBe(202);
  await expect
    .poll(() => output, { timeout: 10_000 })
    .toMatch(/refus|invalid|at most|too long|max/i);
  expect(output).not.toContain(model);
  expect(spawned([output ?? ""])).toBeUndefined();
  expect((await childrenOf(parent)).total).toBe(0);
}, 20_000);

const refusedSpawnChoices = {
  workerModel: "gpt-6.2-sol",
  thinkingLevel: "max",
  effort: "max",
  speed: "fast",
  autoFallback: true,
  workerThinkingLevel: "max",
  workerSpeed: "fast",
  workerAutoFallback: true,
};

it("refuses other worker settings in spawn_task, with or without a model, and creates no child", async () => {
  const attempts = Object.entries(refusedSpawnChoices).flatMap(([field, value]) =>
    [false, true].map((withModel) => ({
      field,
      arguments: {
        prompt: `Worker job ${field}`,
        [field]: value,
        ...(withModel && { model: "gpt-6.2-sol" }),
      },
    })),
  );

  let outputs: readonly string[] = [];

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.first.includes("Worker job")) return answer("Worker done");

    const done = request.recent.length;

    if (done < attempts.length) {
      const attempt = attempts[done] ?? { field: "unknown", arguments: {} };

      return toolCall("spawn_task", attempt.arguments, `refuse_${done}`);
    }

    outputs = request.recent;

    return answer("Refused");
  });

  const parent = await root();

  const sent = await post(`${parent}/messages`, {
    content: "Delegate",
    requestId: crypto.randomUUID(),
  });

  expect(sent.status).toBe(202);
  await expect.poll(() => outputs.length, { timeout: 8000 }).toBe(attempts.length);

  for (const [index, attempt] of attempts.entries()) {
    const output = outputs[index] ?? "";

    expect(output).toContain("spawn_task refused");
    expect(output).toContain(`it doesn't take ${attempt.field}.`);
    expect(output).toContain(`spawn again without ${attempt.field}.`);
    expect(output).toContain("Workers");
    expect(spawned([output])).toBeUndefined();
  }

  const listed = await (
    await SELF.fetch(`https://worker/api/sessions/${parent}/children`, { headers })
  ).json<{ total: number }>();

  expect(listed.total).toBe(0);
}, 20000);

it("refuses to build spawn_task from a schema that offers a worker setting, by rule rather than list", () => {
  const offered = [
    ...Object.keys(refusedSpawnChoices),
    "modelId",
    "sessionModel",
    "llmModel",
    "workerFoo",
    "workerPreference",
    "reasoningEffort",
    "fallbackMode",
    "thinkingBudget",
  ];

  for (const field of offered)
    expect(() => refuseWorkerChoices(obj({ prompt: str(), [field]: opt(str()) }))).toThrow(
      /it offers .*\b\w/,
    );

  for (const field of ["prompt", "repo", "branch", "isolatedWorktree", "mode", "model"])
    expect(isWorkerChoiceField(field)).toBe(false);
});

it("builds spawn_task from the real schema", () => {
  const tools = new Coordination(() => {
    throw new Error("building tools needs no harness");
  }).tools();

  const spawn = tools.find((tool) => tool.name === "spawn_task");

  expect(spawn?.description).toContain(
    "starts from the pushed branch if it exists on origin, otherwise from your base ref",
  );
  expect(spawn?.description).toContain(
    "A spawn can fail with the platform subrequest depth limit; check list_children first, then re-issue the spawn alone in a later step only if it failed in preflight and the child is absent.",
  );
});

const replaySpawn = (
  parent: string,
  taskId: string,
  saved: Record<string, typeof Schema.Json.Type>,
) =>
  runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const { conversation } = await conversationIn(agent, parent);

    const tool = agent["coordination"].tools().find((candidate) => candidate.name === "spawn_task");

    if (!tool) throw new Error("spawn_task is not registered");

    // SAFETY: recovery supplies the real api, and this tool reads only these two fields of it.
    const api = { conversationId: conversation, taskId } as never;

    const result = await tool.execute(saved, api, BACKGROUND_CONTEXT);

    return (result.output ?? []).flatMap((block) => (block.type === "text" ? [block.text] : []));
  });

it("treats a saved null model like an omitted model at execution and recovery", async () => {
  mockFetch(async () => answer());
  const parent = await root();
  expect((await configure(parent, { workerModel: "gpt-6-sol" })).status).toBe(200);

  const prompt = "Recover a worker with inherited settings";
  const first = await replaySpawn(parent, "replayed-null", { prompt, model: null });
  const child = spawned(first) ?? "";

  expect(child).not.toBe("");
  await idle(parent, child);
  expect(await listed(child)).toMatchObject({ model: "gpt-6-sol" });

  const replayed = await replaySpawn(parent, "replayed-null", { prompt });
  expect(spawned(replayed)).toBe(child);
  expect((await childrenOf(parent)).total).toBe(1);
}, 20_000);

it("refuses malformed saved models at execution without starting a child", async () => {
  mockFetch(async () => answer());
  const parent = await root();
  const malformed = ["", true, 9, ["gpt-6-sol"], { id: "gpt-6-sol" }];

  for (const [index, model] of malformed.entries()) {
    const result = await replaySpawn(parent, `malformed-model-${index}`, {
      prompt: "Invalid recovery",
      model,
    });

    expect(result.join(" ")).toMatch(/refus|invalid|exact model/i);
    expect(spawned(result)).toBeUndefined();
  }

  expect((await childrenOf(parent)).total).toBe(0);
}, 20_000);

it("replays a valid per-task model once and refuses an invalid model at execution", async () => {
  mockFetch(async () => answer());
  const parent = await root();
  const saved = { prompt: "Replay task", model: "gpt-6.2-sol" };

  const first = await replaySpawn(parent, "replayed-model", saved);
  const child = spawned(first) ?? "";

  expect(child).not.toBe("");
  expect(await listed(child)).toMatchObject({ model: saved.model });
  await idle(parent, child);

  const replayed = await replaySpawn(parent, "replayed-model", saved);
  expect(spawned(replayed)).toBe(child);
  expect((await childrenOf(parent)).total).toBe(1);

  const rejected = await replaySpawn(parent, "invalid-replay", {
    ...saved,
    model: "invalid-fixture-model",
  });

  expect(rejected.join(" ")).toMatch(/refus|unknown|unavailable|invalid/i);
  expect(rejected.join(" ")).toContain(saved.model);
  expect(spawned(rejected)).toBeUndefined();
  expect((await childrenOf(parent)).total).toBe(1);
}, 20_000);

it.each([false, true])(
  "reuses an existing tool-spawned child after its model disconnects, but refuses a new call (homed=%s)",
  async (homed) => {
    mockFetch(async () => answer());
    const parent = await root();
    const owner = () => env.AGENT.getByName("owner");
    await owner().setSessionObjects(homed);
    await runInDurableObject(owner(), async (_, state) => {
      await state.storage.put("credential:anthropic", {
        type: "api_key",
        key: "fixture-claude-key",
      });
    });

    const saved = { prompt: "Replay with a disconnected provider", model: "gpt-6.2-sol" };
    const first = await replaySpawn(parent, "disconnected-model-replay", saved);
    const child = spawned(first) ?? "";

    expect(child).not.toBe("");
    await idle(parent, child);
    await expect
      .poll(() => listed(child), { timeout: 10_000 })
      .toMatchObject({ model: saved.model });
    expect(await owner().homeOf(child)).toBe(homed ? sessionObjectNameOf(child) : undefined);

    await runInDurableObject(owner(), async (_, state) => {
      await state.storage.delete("credential:openai");
    });

    const replayed = await replaySpawn(parent, "disconnected-model-replay", saved);
    expect(spawned(replayed)).toBe(child);
    expect((await childrenOf(parent)).total).toBe(1);

    const rejected = await replaySpawn(parent, "new-call-after-disconnect", saved);
    expect(spawned(rejected)).toBeUndefined();
    expect(rejected.join(" ")).toMatch(/refus|unknown|unavailable|invalid/i);
    expect(rejected.join(" ")).toContain("claude-haiku-5-5");
    expect(rejected.join(" ")).not.toContain("gpt-6-luna");
    expect((await childrenOf(parent)).total).toBe(1);
  },
  30_000,
);

it("spawns on the owner's model, effort and speed, not what a replayed spawn_task call still carries", async () => {
  mockFetch(async () => answer());

  expect(
    (
      await SELF.fetch("https://worker/api/settings/model", {
        method: "PUT",
        headers,
        body: JSON.stringify({ thinkingLevel: "low" }),
      })
    ).status,
  ).toBe(200);

  const parent = await root();
  const own = (await listed(parent)).model;

  expect(
    (
      await configure(parent, {
        workerModel: "gpt-6-sol",
        workerThinkingLevel: "high",
        workerSpeed: "fast",
      })
    ).status,
  ).toBe(200);

  const saved = {
    prompt: "Worker job",
    thinkingLevel: "max",
    speed: "ultrafast",
    autoFallback: "true",
  };

  const first = await replaySpawn(parent, "replayed-spawn", saved);
  const worker = spawned(first);
  expect(worker).toBeDefined();
  expect(await listedSettings(worker ?? "")).toEqual({
    model: "gpt-6-sol",
    thinkingLevel: "high",
    speed: "fast",
    autoFallback: undefined,
  });

  expect(first.join("\n")).toContain("model=gpt-6-sol");

  expect((await configure(parent, { workerModel: null })).status).toBe(200);

  const second = await replaySpawn(parent, "replayed-spawn-too", saved);
  const inherited = spawned(second);
  expect(inherited).toBeDefined();
  expect(await listedSettings(inherited ?? "")).toEqual({
    model: own,
    thinkingLevel: "high",
    speed: "fast",
    autoFallback: undefined,
  });
  expect(second.join("\n")).toContain(`model=${own}`);
}, 20000);

it("runs spawn_task workers on the owner's worker model, effort and speed, and on the parent's model at the owner's default effort when none is set", async () => {
  const runs: { task: string; model: string; effort?: string; tier?: string }[] = [];

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);
    const task = /Worker job [AB]/.exec(request.first)?.[0];

    if (task) {
      if (!runs.some((run) => run.task === task))
        runs.push({ task, model: request.model, effort: request.effort, tier: request.tier });

      return answer("Worker done");
    }

    if (request.recent.length) return answer("Delegated");

    const delegate = /Delegate ([AB])/.exec(request.last)?.[1];

    return delegate
      ? toolCall("spawn_task", { prompt: `Worker job ${delegate}` }, `spawn_${delegate}`)
      : answer("Hi");
  });

  const defaults = await SELF.fetch("https://worker/api/settings/model", {
    method: "PUT",
    headers,
    body: JSON.stringify({ thinkingLevel: "low" }),
  });

  expect(defaults.status).toBe(200);

  const created = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ model: "gpt-6-luna", thinkingLevel: "high" }),
  });

  expect(created.status).toBe(201);
  const parent = (await created.json<{ id: string }>()).id;
  roots.push(parent);

  const send = (content: string) =>
    SELF.fetch(`https://worker/api/sessions/${parent}/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
    });

  expect((await send("Delegate A")).status).toBe(202);
  await expect.poll(() => runs.length, { timeout: 8000 }).toBe(1);
  expect(runs[0]).toEqual({ task: "Worker job A", model: "gpt-6-luna", effort: "low" });

  await expect
    .poll(
      async () =>
        JSON.stringify(
          await (await SELF.fetch(`https://worker/api/sessions/${parent}`, { headers })).json(),
        ),
      { timeout: 8000 },
    )
    .toContain("Delegated");

  const set = await SELF.fetch(`https://worker/api/sessions/${parent}/settings`, {
    method: "PUT",
    headers,
    body: JSON.stringify({
      workerModel: "gpt-6.2-sol",
      workerThinkingLevel: "high",
      workerSpeed: "fast",
    }),
  });

  expect(set.status).toBe(200);

  expect((await send("Delegate B")).status).toBe(202);
  await expect.poll(() => runs.length, { timeout: 8000 }).toBe(2);

  expect(runs[1]).toEqual({
    task: "Worker job B",
    model: "gpt-6.2-sol",
    effort: "high",
    tier: "priority",
  });
}, 30000);

it("starts a spawned worker's own children on its current model, effort and speed, and follows a change to them", async () => {
  const runs: { task: string; model: string; effort?: string; tier?: string }[] = [];

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);
    const grandchild = /Grandchild job (\d)/.exec(request.first)?.[1];

    if (grandchild) {
      const task = `Grandchild job ${grandchild}`;

      if (!runs.some((run) => run.task === task))
        runs.push({ task, model: request.model, effort: request.effort, tier: request.tier });

      return answer("Grandchild done");
    }

    if (request.first.includes("Worker job")) {
      if (request.recent.length > 0) return answer("Worker done");

      const job = request.last.includes("More") ? 2 : 1;

      return toolCall("spawn_task", { prompt: `Grandchild job ${job}` }, `spawn_grandchild_${job}`);
    }

    if (request.recent.length > 0) return answer("Delegated");

    return toolCall("spawn_task", { prompt: "Worker job" }, "spawn_worker");
  });

  expect(
    (
      await SELF.fetch("https://worker/api/settings/model", {
        method: "PUT",
        headers,
        body: JSON.stringify({ thinkingLevel: "medium" }),
      })
    ).status,
  ).toBe(200);

  const parent = await root();
  expect((await configure(parent, { workerModel: "gpt-6.2-sol" })).status).toBe(200);

  const settings = await SELF.fetch(`https://worker/api/sessions/${parent}/settings`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ workerThinkingLevel: "high", workerSpeed: "fast" }),
  });

  expect(settings.status).toBe(200);

  const sent = await post(`${parent}/messages`, {
    content: "Delegate",
    requestId: crypto.randomUUID(),
  });

  expect(sent.status).toBe(202);

  await expect.poll(() => runs.length, { timeout: 8000 }).toBe(1);
  expect(runs[0]).toEqual({
    task: "Grandchild job 1",
    model: "gpt-6.2-sol",
    effort: "high",
    tier: "priority",
  });

  const children = await (
    await SELF.fetch(`https://worker/api/sessions/${parent}/children`, { headers })
  ).json<{ children: { id: string }[] }>();

  const worker = children.children[0]?.id ?? "";

  expect(worker).not.toBe("");

  expect((await configure(worker, { model: "gpt-6.1-terra", thinkingLevel: "low" })).status).toBe(
    200,
  );
  await idle(parent, worker);

  const followUp = await post(`${parent}/children/${worker}/messages`, {
    content: "More",
    requestId: crypto.randomUUID(),
  });

  expect(followUp.status).toBe(202);
  await expect.poll(() => runs.length, { timeout: 8000 }).toBe(2);

  expect(runs[1]).toEqual({
    task: "Grandchild job 2",
    model: "gpt-6.1-terra",
    effort: "low",
    tier: "priority",
  });
}, 30000);

it("validates the worker model and refuses children when its subscription is gone", async () => {
  mockFetch(async () => answer());
  const parent = await root();

  expect((await configure(parent, { workerModel: "unknown" })).status).toBe(400);
  expect((await configure(parent, { workerModel: 5 })).status).toBe(400);

  const disconnected = await configure(parent, { workerModel: "claude-opus-5-6" });
  expect(disconnected.status).toBe(409);
  expect(await disconnected.json()).toEqual({ error: "Connect your Claude subscription first" });
  expect((await listed(parent)).workerModel).toBeUndefined();

  const refused = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ orchestrator: true, workerModel: "claude-opus-5-6" }),
  });

  expect(refused.status).toBe(409);

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: "test-claude-key" });
  });

  const created = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ orchestrator: true, workerModel: "claude-sonnet-5-5" }),
  });

  expect(created.status).toBe(201);
  const orchestrator = (await created.json<{ id: string; workerModel?: string }>()).id;
  roots.push(orchestrator);
  expect((await listed(orchestrator)).workerModel).toBe("claude-sonnet-5-5");

  expect((await configure(parent, { workerModel: "claude-opus-5-6" })).status).toBe(200);

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:anthropic");
  });

  for (const [session, model] of [
    [parent, "claude-opus-5-6"],
    [orchestrator, "claude-sonnet-5-5"],
  ] as const) {
    const blocked = await post(`${session}/children`, {
      content: "Refused",
      requestId: crypto.randomUUID(),
    });

    expect(blocked.status).not.toBe(202);
    expect(await blocked.text()).toContain(`${model} can't run`);
  }

  for (const id of [parent, orchestrator])
    expect((await configure(id, { workerFallbackModel: "gpt-6-sol" })).status).toBe(200);

  expect((await spawn(parent, "Falls back")).model).toBe("gpt-6-sol");
  expect((await spawn(orchestrator, "Falls back too")).model).toBe("gpt-6-sol");
}, 20000);

it("checks the subscription of the model a child will actually get, and keeps retries idempotent", async () => {
  mockFetch(async () => answer());
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: "test-claude-key" });
  });

  const created = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ model: "claude-sonnet-5-5", workerModel: "gpt-6-sol" }),
  });

  expect(created.status).toBe(201);
  const parent = (await created.json<{ id: string }>()).id;
  roots.push(parent);

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:anthropic");
  });

  const body = { content: "Retried", requestId: crypto.randomUUID() };
  const first = await post(`${parent}/children`, body);
  expect(first.status).toBe(202);
  const child = Schema.decodeUnknownSync(Created)(await first.json());
  expect(child.model).toBe("gpt-6-sol");

  expect((await configure(parent, { workerModel: "gpt-6.2-astra" })).status).toBe(200);
  const retried = await post(`${parent}/children`, body);
  expect(retried.status).toBe(202);
  expect(await retried.json()).toEqual(child);

  expect((await post(`${parent}/children`, { ...body, model: "gpt-5.5" })).status).toBe(409);
}, 20000);

async function childrenDoc(parent: string) {
  return runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const { harness, conversation } = await conversationIn(agent, parent);
    const state = await harness.snapshot(Children, conversation, BACKGROUND_CONTEXT);

    return {
      ids: Object.values(state?.children ?? {}).map((child) => String(child.id)),
      bytes: JSON.stringify(state ?? {}).length,
    };
  });
}

async function seedRecords(parent: string, count: number, legacy: boolean) {
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const { harness, conversation } = await conversationIn(agent, parent);

    await harness.commit(async (tx) => {
      const settled = await tx.createConversation({ ownership: { kind: "ownerless" } });
      const state = await tx.doc(Children, conversation);

      for (let index = 0; index < count; index++)
        state.children[`old-${index}`] = {
          id: settled.id,
          model: "gpt-6-sol",

          ...(legacy
            ? { content: `Old task ${index}\n${"x".repeat(30_000)}` }
            : { title: `Old task ${index} `.padEnd(80, "x"), digest: "f".repeat(64) }),
          mode: "code",
          createdAt: 2_000 + index,
        };
    }, BACKGROUND_CONTEXT);
  });
}

it("keeps the Children document bounded near a stored value's 2 MB, never forgetting working children", async () => {
  let block = true;

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    return block && request.first.includes("Held") ? blocked(init) : answer();
  });

  const parent = await root();
  const held = await spawn(parent, "Held");
  await seedRecords(parent, 7_700, false);
  expect((await childrenDoc(parent)).bytes).toBeGreaterThan(1_800_000);

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const { harness, conversation } = await conversationIn(agent, parent);

    await harness.commit(async (tx) => {
      const state = await tx.doc(Children, conversation);
      const record = Object.values(state.children).find((child) => String(child.id) === held.id);

      if (record) record.createdAt = 1;
    }, BACKGROUND_CONTEXT);
  });

  const next = await spawn(parent, "Next");
  const after = await childrenDoc(parent);

  expect(after.ids).toHaveLength(CHILDREN_KEPT);
  expect(after.ids).toContain(held.id);
  expect(after.ids).toContain(next.id);
  expect(after.bytes).toBeLessThanOrEqual(CHILDREN_BYTES);
  expect(
    (await SELF.fetch(`https://worker/api/sessions/${parent}/children/${held.id}`, { headers }))
      .status,
  ).toBe(200);

  const legacy = await root();
  await seedRecords(legacy, 60, true);
  expect((await childrenDoc(legacy)).bytes).toBeGreaterThan(1_800_000);
  await spawn(legacy, "After old ones");
  expect((await childrenDoc(legacy)).bytes).toBeLessThanOrEqual(CHILDREN_BYTES);
  block = false;
}, 120_000);

it("keeps a no-id wait on a child whose own run ended while its grandchild works", async () => {
  const go = { child: false, grand: false };
  let childDone = false;
  let seen: readonly string[] = [];

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.first.includes("Grand job")) {
      await expect.poll(() => go.grand, { timeout: 15_000 }).toBe(true);

      return answer("Grand result");
    }

    if (request.first.includes("Child job")) {
      if (!request.outputs.length) return toolCall("spawn_task", { prompt: "Grand job" }, "spawn");

      if (request.serialized.includes("[Worker report") || request.serialized.includes("[Session"))
        return answer("Ack");

      await expect.poll(() => go.child, { timeout: 15_000 }).toBe(true);
      childDone = true;

      return answer("Child run over");
    }

    seen = request.outputs;

    if (request.last.includes("[Session wait")) return answer("Ack");

    if (!request.last.includes("WAIT_ANY")) return answer("Hi");

    if (request.recent.length) return answer("Waiting");

    return toolCall("wait_for", { kind: "session_turn" }, "wait");
  });

  const parent = await root();
  const child = await spawn(parent, "Child job");

  await post(`${parent}/messages`, { content: "WAIT_ANY", requestId: crypto.randomUUID() });
  await expect.poll(() => seen.length, { timeout: 8000 }).toBe(1);
  expect(seen[0]).toContain(`"waiting_on":"session ${child.id}'s turn"`);

  go.child = true;
  await expect.poll(() => childDone, { timeout: 8000 }).toBe(true);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  expect(await sessionWakes(parent)).toHaveLength(0);
  expect(await childState(parent, child.id)).toBe("running");

  go.grand = true;
  await expect.poll(async () => (await sessionWakes(parent)).length, { timeout: 15_000 }).toBe(1);
  expect((await sessionWakes(parent))[0]?.headline).toBe(
    `Session \`${child.id}\` ("${TEST_TITLE}") is idle (turn finished).`,
  );
}, 60_000);

it("times a wait on working children out on the first of them", async () => {
  mockFetch(async (_, init) => blocked(init));
  const parent = await root();
  const first = await spawn(parent, "Held one");
  const second = await spawn(parent, "Held two");

  const result = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const { harness, conversation } = await conversationIn(agent, parent);
    const index = await harness.snapshot(SessionIndex, BACKGROUND_CONTEXT);
    const ids = [first.id, second.id].flatMap((id) => index?.ids[id] ?? []);
    const now = Date.now();

    return awaitChildTurnEnd(harness, ids, conversation, now + 300, now, BACKGROUND_CONTEXT);
  });

  expect({ ...result, id: String(result.id) }).toEqual({ id: first.id, watched: "timed_out" });
});

it("names every session of an explicit session_ids wait, past the 20 a no-id wait names", async () => {
  let release = false;
  let named: string[] = [];
  let seen: readonly string[] = [];

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.first.includes("Listed 0")) {
      await expect.poll(() => release, { timeout: 15_000 }).toBe(true);

      return answer("First done");
    }

    if (request.first.includes("Listed ")) return blocked(init);

    seen = request.outputs;

    if (request.last.includes("[Session wait")) return answer("Ack");

    if (!request.last.includes("WAIT_LIST")) return answer("Hi");

    if (request.recent.length) return answer("Waiting");

    return sse({
      type: "function_call",
      id: "fc_named",
      call_id: "call_named",
      name: "wait_for",
      arguments: JSON.stringify({ kind: "session_turn", session_ids: named }),
    });
  });

  const parent = await root();

  for (let count = 0; count < 24; count++) named.push((await spawn(parent, `Listed ${count}`)).id);

  named = [...named];
  await post(`${parent}/messages`, { content: "WAIT_LIST", requestId: crypto.randomUUID() });
  await expect.poll(() => seen.length, { timeout: 8000 }).toBe(1);
  expect(seen[0]).toContain(`among sessions ${named.join(", ")}"`);

  release = true;
  await expect.poll(async () => (await sessionWakes(parent)).length, { timeout: 15_000 }).toBe(1);
  const [wake] = await sessionWakes(parent);

  for (const id of named.slice(1)) expect(wake?.trigger).toContain(`\`${id}\` still working`);
  expect(wake?.trigger).not.toContain("list_children shows them");
}, 60_000);

it.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])(
  "wakes on a resumed worker failure (homed=%s, moved=%s)",
  async (homed, moved) => {
    await env.AGENT.getByName("owner").setSessionObjects(homed);
    let child = "";
    let parentCommands = 0;
    let otherWorker = "";
    let failures = 0;

    mockFetch(async (_, init) => {
      const request = await modelRequest(init);

      if (request.first.includes("REPORTING_WORKER")) {
        if (request.last.includes("RESUME_FAILURE")) {
          failures++;

          return new Response(JSON.stringify({ error: { message: "Fixture payment required" } }), {
            status: 402,
            headers: { "Content-Type": "application/json" },
          });
        }

        if (!request.outputs.length)
          return toolCall("send_to_session", {
            id: parentIn(request.first) ?? "",
            message: "First task completed",
          });

        return answer("Worker reported");
      }

      if (request.first.includes("OTHER_WORKER")) return answer("Other task finished");

      if (request.last.includes("SPAWN_OTHER") && !request.recent.length)
        return toolCall("spawn_task", { prompt: "OTHER_WORKER" });

      if (request.last.includes("RESUME_WORKER") && !request.recent.length)
        return toolCall("send_to_session", { id: child, message: "RESUME_FAILURE" });

      if (request.last.includes("SPAWN_OTHER") && request.recent.length)
        otherWorker = spawned(request.recent) ?? "";

      if (request.last.includes("SPAWN_OTHER") || request.last.includes("RESUME_WORKER"))
        parentCommands++;

      return answer("Parent acknowledged");
    });

    const parent = await root();
    child = (await spawn(parent, "REPORTING_WORKER")).id;
    await expect
      .poll(async () => (await sessionMessages(parent)).length, { timeout: 10_000 })
      .toBe(1);
    await idle(parent, child);

    const command = async (content: string, count: number) => {
      expect(
        (
          await post(`${parent}/messages`, {
            content,
            requestId: crypto.randomUUID(),
            ...(content === "SPAWN_OTHER" && { taskMode: "new" }),
          })
        ).status,
      ).toBe(202);
      await expect.poll(() => parentCommands, { timeout: 10_000 }).toBe(count);
    };

    const ageReport = async () => {
      await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
        const parentConversation = await state.storage.get<ConversationId>(`session:${parent}`);

        if (parentConversation === undefined) throw new Error("Missing parent");

        await agent["harness"].commit(async (tx) => {
          const children = await tx.doc(Children, parentConversation);

          const record = Object.values(children.children).find(
            (entry) => String(entry.id) === child,
          );

          if (!record) throw new Error("Missing worker");
          record.lastReportAt = Date.now() - 11 * 60_000;
        }, BACKGROUND_CONTEXT);
      });
    };

    if (moved) {
      await command("SPAWN_OTHER", 1);
      expect(otherWorker).not.toBe("");
    }

    await ageReport();
    await command("RESUME_WORKER", moved ? 2 : 1);
    await expect.poll(() => failures, { timeout: 10_000 }).toBe(1);
    await expect
      .poll(async () => (await sessionMessages(parent)).length, { timeout: 10_000 })
      .toBe(2);
    const [report, notice] = await sessionMessages(parent);
    expect(report).toMatchObject({ kind: "report", session: child, failed: false });
    expect(notice).toMatchObject({ kind: "report", session: child, failed: true });
    expect(notice?.text).toContain(
      `Worker task \`${child}\` ended in error without reporting back.`,
    );
    await idle(parent, child);

    await command("RESUME_WORKER", moved ? 3 : 2);
    await expect.poll(() => failures, { timeout: 10_000 }).toBe(2);
    await idle(parent, child);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await sessionMessages(parent)).toHaveLength(2);
  },
  45_000,
);

it.each([false, true])(
  "suppresses a resumed failure within two minutes of the worker report (homed=%s)",
  async (homed) => {
    await env.AGENT.getByName("owner").setSessionObjects(homed);
    let failures = 0;
    mockFetch(async (_, init) => {
      const request = await modelRequest(init);

      if (request.first.includes("GRACE_WORKER")) {
        if (request.last.includes("FAIL_AGAIN")) {
          failures++;

          return new Response(JSON.stringify({ error: { message: "Fixture payment required" } }), {
            status: 402,
            headers: { "Content-Type": "application/json" },
          });
        }

        if (!request.outputs.length)
          return toolCall("send_to_session", {
            id: parentIn(request.first) ?? "",
            message: "Finished just now",
          });
      }

      return answer("Acknowledged");
    });
    const parent = await root();
    const child = await spawn(parent, "GRACE_WORKER");
    await expect
      .poll(async () => (await sessionMessages(parent)).length, { timeout: 10_000 })
      .toBe(1);
    await idle(parent, child.id);
    expect(
      (
        await post(`${parent}/children/${child.id}/messages`, {
          content: "FAIL_AGAIN",
          requestId: crypto.randomUUID(),
        })
      ).status,
    ).toBe(202);
    await expect.poll(() => failures, { timeout: 10_000 }).toBe(1);
    await idle(parent, child.id);
    expect((await status(parent, child.id)).state).toBe("error");
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(await sessionMessages(parent)).toHaveLength(1);
  },
  30_000,
);

it.each([false, true])(
  "uses the latest of two resumed tasks for a worker failure (homed=%s)",
  async (homed) => {
    await env.AGENT.getByName("owner").setSessionObjects(homed);
    let child = "";
    let commands = 0;

    mockFetch(async (_, init) => {
      const request = await modelRequest(init);

      if (request.first.includes("TWO_RESUMES_WORKER")) {
        if (request.last.includes("FAIL_SECOND"))
          return new Response(JSON.stringify({ error: { message: "Fixture payment required" } }), {
            status: 402,
            headers: { "Content-Type": "application/json" },
          });

        return answer("Worker turn complete");
      }

      if (request.last.includes("RESUME_TWO") && !request.recent.length)
        return toolCall("send_to_session", {
          id: child,
          message: request.last.includes("SECOND") ? "FAIL_SECOND" : "FINISH_FIRST",
        });

      if (request.last.includes("RESUME_TWO")) commands++;

      return answer("Parent acknowledged");
    });

    const parent = await root();

    child = (await spawn(parent, "TWO_RESUMES_WORKER")).id;
    await idle(parent, child);

    const resume = async (content: string, count: number) => {
      const sent = await post(`${parent}/messages`, {
        content,
        taskMode: "new",
        requestId: crypto.randomUUID(),
      });

      expect(sent.status).toBe(202);
      await expect.poll(() => commands, { timeout: 10_000 }).toBe(count);
    };

    await resume("RESUME_TWO FIRST", 1);
    await expect
      .poll(async () => (await userMessages(child)).join("\n"), { timeout: 10_000 })
      .toContain("FINISH_FIRST");
    await idle(parent, child);
    await resume("RESUME_TWO SECOND", 2);
    await expect
      .poll(async () => (await sessionMessages(parent)).length, { timeout: 10_000 })
      .toBe(1);
    expect((await sessionMessages(parent))[0]).toMatchObject({
      kind: "report",
      session: child,
      failed: true,
    });
  },
  45_000,
);

it.each([
  [false, "steer"],
  [false, "duplicate"],
  [false, "changed"],
  [true, "steer"],
  [true, "duplicate"],
  [true, "changed"],
] as const)(
  "does not reassign an in-flight worker failure (homed=%s, delivery=%s)",
  async (homed, kind) => {
    await env.AGENT.getByName("owner").setSessionObjects(homed);
    let child = "";
    let commands = 0;
    let blockedRun = false;
    let release!: () => void;

    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });

    mockFetch(async (_, init) => {
      const request = await modelRequest(init);

      if (request.first.includes("INFLIGHT_WORKER")) {
        if (kind === "steer" || request.last.includes("RESUMED_WORK")) {
          blockedRun = true;
          await holding;

          return new Response(JSON.stringify({ error: { message: "Fixture payment required" } }), {
            status: 402,
            headers: { "Content-Type": "application/json" },
          });
        }

        return answer("Initial work complete");
      }

      if (request.last.includes("DELIVER_WORK") && !request.recent.length)
        return toolCall("send_to_session", {
          id: child,
          message: "RESUMED_WORK",
          delivery_id: "fixed-delivery-id",
        });

      if (request.last.includes("DELIVER_WORK")) commands++;

      return answer("Parent acknowledged");
    });

    try {
      const parent = await root();
      child = (await spawn(parent, "INFLIGHT_WORKER")).id;

      if (kind === "steer") await expect.poll(() => blockedRun, { timeout: 10_000 }).toBe(true);
      else await idle(parent, child);

      const deliver = async (count: number) => {
        const requestId = crypto.randomUUID();

        expect(
          (
            await post(`${parent}/messages`, {
              content: `DELIVER_WORK ${count}`,
              requestId,
              taskMode: "new",
            })
          ).status,
        ).toBe(202);
        await expect.poll(() => commands, { timeout: 10_000 }).toBe(count);

        return requestId;
      };

      const resumedTask = await deliver(1);
      await expect.poll(() => blockedRun, { timeout: 10_000 }).toBe(true);

      if (kind === "duplicate") await deliver(2);

      if (kind === "changed") {
        const nextTask = crypto.randomUUID();

        expect(
          (
            await post(`${parent}/messages`, {
              content: "NEW_UNRELATED_TASK",
              taskMode: "new",
              requestId: nextTask,
            })
          ).status,
        ).toBe(202);
        await expect
          .poll(
            () =>
              runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
                const conversation = await state.storage.get<ConversationId>(`session:${parent}`);

                if (conversation === undefined) throw new Error("Missing parent");

                return (
                  await agent["harness"].snapshot(
                    InstructionContext,
                    conversation,
                    BACKGROUND_CONTEXT,
                  )
                )?.taskId;
              }),
            { timeout: 10_000 },
          )
          .toBe(nextTask);
      }

      release();

      const late = () =>
        runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
          const conversation = await state.storage.get<ConversationId>(`session:${parent}`);

          if (conversation === undefined) throw new Error("Missing parent");

          return (
            (
              await agent["harness"].snapshot(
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
            (await late()).filter((item) => item.sourceId === child && item.outcome === "failed")
              .length,
          { timeout: 10_000 },
        )
        .toBe(1);
      expect(
        (await late()).find((item) => item.sourceId === child && item.outcome === "failed")?.task,
      ).toBe(kind === "steer" ? INITIAL_TASK : resumedTask);
      expect(
        (await sessionMessages(parent)).filter(
          (message) => message.kind === "report" && message.failed,
        ),
      ).toHaveLength(0);
    } finally {
      release();
    }
  },
  45_000,
);

it.each([false, true])(
  "notifies the new task when a resumed worker fails with an active grandchild (homed=%s)",
  async (homed) => {
    await env.AGENT.getByName("owner").setSessionObjects(homed);
    let child = "";
    let grandchild = "";
    let commandDone = false;
    let release!: () => void;

    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });

    mockFetch(async (_, init) => {
      const request = await modelRequest(init);

      if (request.first.includes("HOLD_GRANDCHILD")) {
        await holding;

        return answer("Grandchild released");
      }

      if (request.first.includes("GRANDPARENT_WORKER")) {
        if (request.last.includes("FAIL_WITH_GRANDCHILD"))
          return new Response(JSON.stringify({ error: { message: "Fixture payment required" } }), {
            status: 402,
            headers: { "Content-Type": "application/json" },
          });

        if (!request.outputs.length) return toolCall("spawn_task", { prompt: "HOLD_GRANDCHILD" });
        grandchild = spawned(request.outputs) ?? "";

        return answer("Worker initial turn complete");
      }

      if (request.last.includes("RESUME_WITH_GRANDCHILD") && !request.recent.length)
        return toolCall("send_to_session", { id: child, message: "FAIL_WITH_GRANDCHILD" });

      if (request.last.includes("RESUME_WITH_GRANDCHILD")) commandDone = true;

      return answer("Parent acknowledged");
    });

    try {
      const parent = await root();
      child = (await spawn(parent, "GRANDPARENT_WORKER")).id;
      await expect.poll(() => grandchild, { timeout: 10_000 }).not.toBe("");
      await expect.poll(() => childState(child, grandchild), { timeout: 10_000 }).toBe("running");
      await expect
        .poll(
          async () =>
            JSON.stringify(
              await (await SELF.fetch(`https://worker/api/sessions/${child}`, { headers })).json(),
            ),
          { timeout: 10_000 },
        )
        .toContain("Worker initial turn complete");
      expect(
        (
          await post(`${parent}/messages`, {
            content: "RESUME_WITH_GRANDCHILD",
            taskMode: "new",
            requestId: crypto.randomUUID(),
          })
        ).status,
      ).toBe(202);
      await expect.poll(() => commandDone, { timeout: 10_000 }).toBe(true);
      await expect
        .poll(async () => (await sessionMessages(parent)).length, { timeout: 10_000 })
        .toBe(1);
      expect((await sessionMessages(parent))[0]).toMatchObject({
        kind: "report",
        session: child,
        failed: true,
      });
      expect(await childState(child, grandchild)).toBe("running");
    } finally {
      release();
    }
  },
  45_000,
);

it("persists the resumed task with a homed worker failure notice before retry", async () => {
  await env.AGENT.getByName("owner").setSessionObjects(true);
  let child = "";
  let sent = false;
  let rejected = 0;
  let rejectNotice = true;

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.first.includes("RETRY_WORKER")) {
      if (request.last.includes("FAIL_FOR_RETRY"))
        return new Response(JSON.stringify({ error: { message: "Fixture payment required" } }), {
          status: 402,
          headers: { "Content-Type": "application/json" },
        });

      return answer("Initial turn finished");
    }

    if (request.last.includes("RESUME_FOR_RETRY") && !request.recent.length)
      return toolCall("send_to_session", { id: child, message: "FAIL_FOR_RETRY" });

    if (request.last.includes("RESUME_FOR_RETRY")) sent = true;

    return answer("Parent acknowledged");
  });

  const parent = await root();

  child = (await spawn(parent, "RETRY_WORKER")).id;
  await idle(parent, child);
  const stub = env.AGENT.getByName(sessionObjectNameOf(child));

  const restore = await runInDurableObject(stub, (agent) => {
    const original = agent["sendRunFailed"].bind(agent);

    agent["sendRunFailed"] = async (input: Parameters<typeof original>[0]) => {
      if (rejectNotice) {
        rejected++;

        return { ok: false, retry: true };
      }

      return original(input);
    };

    return () => {
      agent["sendRunFailed"] = original;
    };
  });

  try {
    const resumedTask = crypto.randomUUID();

    expect(
      (
        await post(`${parent}/messages`, {
          content: "RESUME_FOR_RETRY",
          taskMode: "new",
          requestId: resumedTask,
        })
      ).status,
    ).toBe(202);
    await expect.poll(() => sent, { timeout: 10_000 }).toBe(true);
    await expect.poll(() => rejected, { timeout: 10_000 }).toBe(1);
    expect(await sessionMessages(parent)).toHaveLength(0);

    const pending = await runInDurableObject(stub, async (_, state) => [
      ...(await state.storage.list({ prefix: "session-failed:" })).values(),
    ]);

    expect(pending).toEqual([expect.objectContaining({ resumeTask: resumedTask })]);
    rejectNotice = false;
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await expect
      .poll(async () => (await sessionMessages(parent)).length, { timeout: 10_000 })
      .toBe(1);
    expect((await sessionMessages(parent))[0]).toMatchObject({
      kind: "report",
      session: child,
      failed: true,
    });
  } finally {
    restore();
  }
}, 45_000);

it("relays a resumed worker failure to its homed parent on the parent's new task", async () => {
  await env.AGENT.getByName("owner").setSessionObjects(true);
  let worker = "";
  let resumed = false;

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.first.includes("RELAY_CHILD")) {
      if (request.last.includes("RELAY_FAILURE"))
        return new Response(JSON.stringify({ error: { message: "Fixture payment required" } }), {
          status: 402,
          headers: { "Content-Type": "application/json" },
        });

      return answer("Child idle");
    }

    if (request.last.includes("RELAY_RESUME") && !request.recent.length)
      return toolCall("send_to_session", { id: worker, message: "RELAY_FAILURE" });

    if (request.last.includes("RELAY_RESUME")) resumed = true;

    return answer("Acknowledged");
  });

  const rootId = await root();
  const parent = (await spawn(rootId, "RELAY_PARENT")).id;

  await idle(rootId, parent);
  worker = (await spawn(parent, "RELAY_CHILD")).id;
  await idle(parent, worker);
  expect(
    (
      await post(`${parent}/messages`, {
        content: "RELAY_RESUME",
        taskMode: "new",
        requestId: crypto.randomUUID(),
      })
    ).status,
  ).toBe(202);
  await expect.poll(() => resumed, { timeout: 10_000 }).toBe(true);
  await expect
    .poll(async () => (await sessionMessages(parent)).length, { timeout: 10_000 })
    .toBe(1);
  expect((await sessionMessages(parent))[0]).toMatchObject({
    kind: "report",
    session: worker,
    failed: true,
  });
}, 45_000);

it.each([false, true])(
  "a later owner-started worker run falls back to the spawn task (homed=%s)",
  async (homed) => {
    await env.AGENT.getByName("owner").setSessionObjects(homed);
    let worker = "";
    let resumed = false;

    mockFetch(async (_, init) => {
      const request = await modelRequest(init);

      if (request.first.includes("LATER_WORKER")) {
        if (request.last.includes("OWNER_LATER_FAIL"))
          return new Response(JSON.stringify({ error: { message: "Fixture payment required" } }), {
            status: 402,
            headers: { "Content-Type": "application/json" },
          });

        return answer("Worker turn finished");
      }

      if (request.last.includes("RESUME_FOR_LATER") && !request.recent.length)
        return toolCall("send_to_session", { id: worker, message: "COMPLETE_RESUME" });

      if (request.last.includes("RESUME_FOR_LATER")) resumed = true;

      return answer("Parent acknowledged");
    });

    const parent = await root();

    worker = (await spawn(parent, "LATER_WORKER")).id;
    await idle(parent, worker);
    expect(
      (
        await post(`${parent}/messages`, {
          content: "RESUME_FOR_LATER",
          taskMode: "new",
          requestId: crypto.randomUUID(),
        })
      ).status,
    ).toBe(202);
    await expect.poll(() => resumed, { timeout: 10_000 }).toBe(true);
    await expect
      .poll(async () => (await userMessages(worker)).join("\n"), { timeout: 10_000 })
      .toContain("COMPLETE_RESUME");
    await idle(parent, worker);
    expect(
      (
        await post(`${worker}/messages`, {
          content: "OWNER_LATER_FAIL",
          requestId: crypto.randomUUID(),
        })
      ).status,
    ).toBe(202);

    const late = () =>
      runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
        const conversation = await state.storage.get<ConversationId>(`session:${parent}`);

        if (conversation === undefined) throw new Error("Missing parent");

        return (
          (await agent["harness"].snapshot(RecentTaskDeliveries, conversation, BACKGROUND_CONTEXT))
            ?.late ?? []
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
    expect(
      (await late()).find((item) => item.sourceId === worker && item.outcome === "failed")?.task,
    ).toBe(INITIAL_TASK);
    expect(
      (await sessionMessages(parent)).filter(
        (message) => message.kind === "report" && message.failed,
      ),
    ).toHaveLength(0);
  },
  45_000,
);

it.each([false, true])(
  "uses the spawn task for an automated follow-up queued during a resumed run (homed=%s)",
  async (homed) => {
    await env.AGENT.getByName("owner").setSessionObjects(homed);
    let worker = "";
    let running = false;
    let release!: () => void;

    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });

    mockFetch(async (_, init) => {
      const request = await modelRequest(init);

      if (request.first.includes("QUEUED_AUTOMATION_WORKER")) {
        if (request.last.includes("AUTOMATED_FAILURE"))
          return new Response(JSON.stringify({ error: { message: "Fixture payment required" } }), {
            status: 402,
            headers: { "Content-Type": "application/json" },
          });

        if (request.last.includes("BLOCK_RESUME")) {
          running = true;
          await holding;
        }

        return answer("Worker turn complete");
      }

      if (request.last.includes("RESUME_BEFORE_QUEUE") && !request.recent.length)
        return toolCall("send_to_session", { id: worker, message: "BLOCK_RESUME" });

      return answer("Parent acknowledged");
    });

    try {
      const parent = await root();
      worker = (await spawn(parent, "QUEUED_AUTOMATION_WORKER")).id;
      await idle(parent, worker);
      expect(
        (
          await post(`${parent}/messages`, {
            content: "RESUME_BEFORE_QUEUE",
            taskMode: "new",
            requestId: crypto.randomUUID(),
          })
        ).status,
      ).toBe(202);
      await expect.poll(() => running, { timeout: 10_000 }).toBe(true);
      const host = env.AGENT.getByName(homed ? sessionObjectNameOf(worker) : "owner");

      await runInDurableObject(host, async (agent) => {
        const index = await agent["harness"].snapshot(SessionIndex, BACKGROUND_CONTEXT);
        const id = homed ? agent["adopted"]?.conversation : index?.ids[worker];

        if (id === undefined) throw new Error("Missing worker");
        const conversation = await agent["harness"].conversation(id, BACKGROUND_CONTEXT);

        if (!conversation) throw new Error("Missing worker conversation");
        await conversation.commit(
          (tx) =>
            conversation.submit(tx, {
              type: "input",
              content: "AUTOMATED_FAILURE",
              requestId: crypto.randomUUID(),
              whenBusy: "followUp",
            }),
          BACKGROUND_CONTEXT,
        );
      });
      release();

      const late = () =>
        runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
          const id = await state.storage.get<ConversationId>(`session:${parent}`);

          if (id === undefined) throw new Error("Missing parent");

          return (
            (await agent["harness"].snapshot(RecentTaskDeliveries, id, BACKGROUND_CONTEXT))?.late ??
            []
          );
        });

      await expect
        .poll(
          async () =>
            (await late()).filter(
              (entry) => entry.sourceId === worker && entry.outcome === "failed",
            ).length,
          { timeout: 10_000 },
        )
        .toBe(1);
      expect(
        (await late()).find((entry) => entry.sourceId === worker && entry.outcome === "failed")
          ?.task,
      ).toBe(INITIAL_TASK);
      expect(
        (await sessionMessages(parent)).filter((entry) => entry.kind === "report" && entry.failed),
      ).toHaveLength(0);
    } finally {
      release();
    }
  },
  45_000,
);

it.each([
  { fault: "three storage resets", attempts: 3, refusal: false },
  { fault: "a storage reset followed by a business refusal", attempts: 2, refusal: true },
])(
  "reports delivery as unknown after $fault and safely resends the same tool delivery id",
  async ({ attempts, refusal }) => {
    await env.AGENT.getByName("owner").setSessionObjects(true);
    const message = "The committed delivery survives ambiguity";
    const deliveryId = "manual-resend";
    const sendCommand = "Send the retry fixture";
    const handled = vi.fn();
    const outputs: string[] = [];
    const parent = await root();

    mockFetch(async () => answer("Ready"));
    const child = (await spawn(parent)).id;

    await idle(parent, child);
    mockFetch(async (_, init) => {
      const request = await modelRequest(init);

      if (request.last.includes(sendCommand)) {
        if (request.recent.length === 0)
          return toolCall("send_to_session", { id: child, message, delivery_id: deliveryId });

        outputs.push(...request.recent);
      }

      if (request.last.includes(message)) handled();

      return answer("Delivery fixture processed");
    });

    let failing = true;
    const realDeliver = Agent.prototype.deliver;

    const delivery = vi.spyOn(Agent.prototype, "deliver").mockImplementation(async function (
      this: Agent,
      input,
    ) {
      if (!failing) return realDeliver.call(this, input);

      if (delivery.mock.calls.length === 1)
        expect(await realDeliver.call(this, input)).toMatchObject({ ok: true });
      else if (refusal) return { ok: false, error: "The receiver now refuses delivery" };

      throw new Error(STORAGE_RESET);
    });

    const send = async (count: number) => {
      expect(
        (await post(`${parent}/messages`, { content: sendCommand, requestId: crypto.randomUUID() }))
          .status,
      ).toBe(202);
      await withDeliveryClock(() =>
        expect.poll(() => outputs.length, { timeout: 6_000 }).toBe(count),
      );
    };

    const toolErrors = async () => {
      const transcript = await (
        await SELF.fetch(`https://worker/api/sessions/${parent}`, { headers })
      ).json<{ entries: { model?: { role: string; toolName?: string; isError?: boolean }[] }[] }>();

      return transcript.entries.flatMap((entry) =>
        (entry.model ?? []).flatMap((item) =>
          item.role === "toolResult" && item.toolName === "send_to_session" ? [item.isError] : [],
        ),
      );
    };

    await send(1);
    expect(await toolErrors()).toEqual([true]);
    expect(outputs[0]).toMatch(/delivery[^.\n]*unknown|unknown[^.\n]*delivery/i);
    expect(outputs[0]).not.toMatch(/not delivered|did not take|receiver now refuses/i);
    expect(outputs[0]).toContain(deliveryId);
    expect(outputs[0]).toMatch(/(?:resend|retry)[\s\S]*same[\s\S]*delivery_id[\s\S]*safe/i);
    expect(delivery).toHaveBeenCalledTimes(attempts);
    const original = delivery.mock.calls[0]?.[0].requestId;

    expect(original).toContain(deliveryId);
    expect(delivery.mock.calls.map(([input]) => input.requestId)).toEqual(
      Array(attempts).fill(original),
    );
    await expect.poll(() => handled.mock.calls.length).toBe(1);
    await idle(parent, child);

    await waitForTurnToSettle(parent);
    failing = false;
    await send(2);
    expect(outputs[1]).toContain(`Delivery \`${deliveryId}\` status=sent:`);
    expect(await toolErrors()).toEqual([true, false]);
    expect(delivery).toHaveBeenCalledTimes(attempts + 1);
    expect(delivery.mock.calls[attempts]?.[0].requestId).toBe(original);
    expect((await sessionMessages(child)).filter((entry) => entry.text === message)).toHaveLength(
      1,
    );
    expect(handled).toHaveBeenCalledTimes(1);
  },
);

it("rejects an over-length send_to_session message without making a delivery RPC", async () => {
  await env.AGENT.getByName("owner").setSessionObjects(true);
  const parent = await root();

  mockFetch(async () => answer("Ready"));
  const child = (await spawn(parent)).id;

  await idle(parent, child);
  const command = "Send an over-length message";
  const outputs: string[] = [];

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.last.includes(command) && !request.recent.length)
      return toolCall("send_to_session", { id: child, message: "x".repeat(32_769) });

    outputs.push(...request.recent);

    return answer("Acknowledged validation");
  });

  const delivery = vi.spyOn(Agent.prototype, "deliver");

  expect(
    (await post(`${parent}/messages`, { content: command, requestId: crypto.randomUUID() })).status,
  ).toBe(202);
  await expect.poll(() => outputs.length).toBe(1);
  expect(outputs[0]).not.toMatch(/status=sent|delivery[^.\n]*unknown/i);
  expect(outputs[0]).toMatch(/32.?768|length|too (?:long|large)|invalid/i);
  expect(delivery).not.toHaveBeenCalled();
});
