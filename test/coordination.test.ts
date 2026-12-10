import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import * as Option from "effect/Option";
import * as Effect from "effect/Effect";
import { headers, signIn } from "./session";
import { mockFetch, TEST_TITLE } from "./titles";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import { parseSessionMessage } from "../src/child-report-message";
import { parseCiWaitMessage } from "../src/ci-wait-message";
import type { Agent } from "../src/agent";
import { awaitChildTurnEnd } from "../src/ci-wait";
import {
  CHILDREN_BYTES,
  CHILDREN_KEPT,
  Children,
  Coordination,
  SessionIndex,
  WORKER_CHOICE_FIELDS,
  isWorkerChoiceField,
  refuseWorkerChoices,
} from "../src/coordination";
import { ConversationWorkspace } from "../src/workspace";
import { selfQuery } from "../src/self-query";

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

function toolCall(name: string, args: Record<string, string>, id = name) {
  return sse({
    type: "function_call",
    id: `fc_${id}`,
    call_id: `call_${id}`,
    name,
    arguments: JSON.stringify(args),
  });
}

/** A model request that never answers until its request is aborted. */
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

/** The model request a mocked fetch received: its model, its first user message and tool outputs. */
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

  // The newest user message and the tool outputs of the turn it started.
  const at = request.input.findLastIndex((item) => JSON.stringify(item).includes('"role":"user"'));
  const last = JSON.stringify(request.input[at] ?? "");

  const recent = request.input
    .slice(at + 1)
    .flatMap((item) =>
      Option.toArray(Schema.decodeUnknownOption(ToolOutput)(item)).map((output) => output.output),
    );

  // The thinking effort and service tier the request asks for, when it asks for any.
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

/** Whether a parent's child is running, from the children list. */
async function childState(parent: string, child: string) {
  const response = await SELF.fetch(`https://worker/api/sessions/${parent}/children`, { headers });
  const { children } = await response.json<{ children: { id: string; state: string }[] }>();

  return children.find((candidate) => candidate.id === child)?.state;
}

const idle = (parent: string, child: string) =>
  expect.poll(() => childState(parent, child), { timeout: 4000 }).toBe("idle");

/** The session messages (worker reports, notices) that arrived in a session, oldest first. */
async function sessionMessages(id: string) {
  return (await userMessages(id)).flatMap((text) => {
    const message = parseSessionMessage(text);

    return message ? [message] : [];
  });
}

/** The session_turn wake-ups that arrived in a session, oldest first. */
async function sessionWakes(id: string) {
  return (await userMessages(id)).flatMap((text) => {
    const wake = parseCiWaitMessage(text);

    return wake?.kind === "session_turn" ? [wake] : [];
  });
}

/** The conversation id a public session id names. */
function conversationOf(id: string) {
  return runInDurableObject(env.AGENT.getByName("owner"), async (_, state) =>
    String((await state.storage.get<ConversationId>(`session:${id}`)) ?? id),
  );
}

/** A session's workspace document; child ids are conversation ids in the session index. */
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

/** The tool outputs each side's model saw, captured as the conversation goes. */
type ToolOutputs = { parent?: readonly string[]; child?: readonly string[] };

/** The id spawn_task's result names. */
const spawned = (outputs: readonly string[]) =>
  outputs.flatMap((output) => /Spawned task `([^`]+)`/.exec(output)?.[1] ?? [])[0];

/** The parent id a child's briefing names. */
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

  // The task comes first, then the worker briefing naming the parent to report back to.
  const [first] = await userMessages(child.id);
  expect(
    first?.startsWith(
      "Child prompt\n\nYou are a worker session delegated by another Dolly session.",
    ),
  ).toBe(true);
  expect(parentIn(first ?? "")).toBe(parentConversation);
  expect(first).toContain("with the send_to_session tool");
  expect(first).toContain("You have no repository checkout.");

  // Without a report, nothing arrives in the parent: the child is told to report itself.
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

  // The owner's follow-up arrives in the child as a message from its parent session, once.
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

/** A secret with no recognisable shape: only the owner's credentials know it is one. */
const opaqueSecret = () => `Zq${crypto.randomUUID().replace(/-/g, "")}`;

/** A task whose first line carries `secret` across the 80 characters a title is cut to. */
const straddling = (secret: string) => `${"a".repeat(70)}${secret} and the rest of the task`;

it("redacts a child's title before it cuts it, so no fragment of a secret is stored or served", async () => {
  mockFetch(async () => answer());

  // A secret only the credentials list knows: the generic patterns cannot recognise a piece of
  // it, so a title cut through it would be stored — and served — as a secret no one redacts.
  const secret = opaqueSecret();

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: secret });
  });

  const prompt = straddling(secret);
  const fragment = secret.slice(0, 10);
  const parent = await root();
  const child = await spawn(parent, prompt);

  // The stored record, which the child list and the child's status are built from: redacted
  // before it is cut, so it holds the marker, not the first ten characters of the secret.
  const stored = await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const { harness, conversation } = await conversationIn(agent, parent);
    const state = await harness.snapshot(Children, conversation, BACKGROUND_CONTEXT);

    return Object.values(state?.children ?? {}).find((record) => String(record.id) === child.id)
      ?.title;
  });

  expect(stored).toContain("[redacted]");
  expect(stored).not.toContain(fragment);

  // What the parent is served: its child list, and the one child's status.
  const listed = await (
    await SELF.fetch(`https://worker/api/sessions/${parent}/children`, { headers })
  ).json<{ children: { id: string; title: string }[] }>();

  expect(listed.children.find((entry) => entry.id === child.id)?.title).toContain("[redacted]");
  expect(listed.children.find((entry) => entry.id === child.id)?.title).not.toContain(fragment);
  expect((await status(parent, child.id)).title).not.toContain(fragment);

  // The sidebar row, and the two `dolly` reads that serve it: list_sessions and read_session.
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

  // The one read a title is redacted against fails, as a rejected MCP auth-record read does: the
  // credentials loaded before it fail with the whole list, so a first-line title here would keep
  // a fragment of one. The spawn itself still runs, under a title naming nothing of the task.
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

it("lets the model spawn, wait with session_turn, and get the worker's report with evidence", async () => {
  let waiting = false;
  const outputs: ToolOutputs = {};

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.first.includes("Child job")) {
      // The child works only once its parent has ended its turn waiting for it.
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
    `To wait for it, register wait_for kind=session_turn with session_id=${child} and end your turn`,
  );
  expect(waitOutput).toContain(`"waiting_on":"session ${child}'s turn"`);
  expect(outputs.child?.[0]).toMatch(/^Delivery `tool:[^`]+` status=(started|steered): /);

  // The report: the worker's words, then the server's facts.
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

  // The wait woke once the child's turn ended, carrying its last message.
  const [wake] = await sessionWakes(parent);
  expect(wake).toMatchObject({ outcome: "finished" });
  // Named from its task as it was spawned (agent.ts titleSpawned), so the wake says so.
  expect(wake?.headline).toBe(`Session \`${child}\` ("${TEST_TITLE}") is idle (turn finished).`);
  expect(wake?.trigger).toContain("Last assistant message (tail):\nChild finished");
  expect(wake?.trigger).toContain(`Use task_status with id \`${child}\``);
  // The wake carries the server's facts too, so waiting alone is enough.
  expect(wake?.trigger).toContain(
    `— evidence for \`${child}\` (computed by the server, not written by the worker) —\nstate: done · no repository checkout · 1 turn(s)`,
  );
  expect(wake?.prompt).toContain("Read what the session reported");
}, 20000);

it("wakes a session_turn wait at once for an idle session and refuses unreachable ones", async () => {
  // Every tool output the parent's model has seen, as of its newest request.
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

  // The fast child finishing wakes the parent, which hears the slow one is still at work.
  go.fast = true;
  await expect.poll(async () => (await sessionWakes(parent)).length, { timeout: 8000 }).toBe(1);
  const [first] = await sessionWakes(parent);
  expect(first?.headline).toBe(`Session \`${fast.id}\` ("${TEST_TITLE}") is idle (turn finished).`);
  expect(first?.trigger).toContain("Fast result");
  expect(first?.trigger).toContain(`The same wait also watched: \`${slow.id}\` still working.`);

  // Registered again, it skips the idle child and wakes for the slow one.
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

  // With every child idle, registering again sets up nothing rather than replaying a result.
  await expect.poll(async () => (await userMessages(parent)).length).toBe(4);
  await post(`${parent}/messages`, { content: "WAIT_ANY", requestId: crypto.randomUUID() });
  await expect.poll(() => seen.length, { timeout: 4000 }).toBe(3);
  expect(seen[2]).toContain('"waiting_on":"nothing"');
  expect(seen[2]).toContain(`"idle":["${fast.id}","${slow.id}"]`);
  await expect.poll(async () => (await userMessages(parent)).length).toBe(5);
  expect(await sessionWakes(parent)).toHaveLength(2);

  // A list of one idle session is still a list: nothing to wait for, not an immediate wake.
  await post(`${parent}/messages`, {
    content: `WAIT_LIST=${slow.id}`,
    requestId: crypto.randomUUID(),
  });
  await expect.poll(() => seen.length, { timeout: 4000 }).toBe(4);
  expect(seen[3]).toContain('"waiting_on":"nothing"');
  await expect.poll(async () => (await userMessages(parent)).length).toBe(6);
  expect(await sessionWakes(parent)).toHaveLength(2);
}, 30000);

it("tells the parent once when a worker's run dies without reporting back", async () => {
  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    if (request.first.includes("Doomed job"))
      return new Response(JSON.stringify({ error: { message: "Invalid request: bad tool" } }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });

    return answer("Noted");
  });

  const parent = await root();
  const child = await spawn(parent, "Doomed job");

  await expect.poll(async () => (await sessionMessages(parent)).length, { timeout: 6000 }).toBe(1);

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

  // A second failure within the throttle window doesn't repeat the notice.
  await post(`${parent}/children/${child.id}/messages`, {
    content: "Again",
    requestId: crypto.randomUUID(),
  });
  await idle(parent, child.id);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(await sessionMessages(parent)).toHaveLength(1);
});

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
  // Stopping it is the parent's own doing: no failure notice follows.
  expect(await sessionMessages(parent)).toEqual([]);
});

it("enforces the spawn depth on the server, and lets a follow-up start an idle child with many working", async () => {
  let block = false;

  mockFetch(async (_, init) => (block ? blocked(init) : answer()));
  const parent = await root();
  const child = await spawn(parent, "Child prompt", "gpt-6-sol");
  const grandchild = await spawn(child.id);
  await idle(child.id, grandchild.id);

  // A spawned child may delegate one further level; the grandchild is the floor.
  const deep = await post(`${grandchild.id}/children`, {
    content: "Too deep",
    requestId: crypto.randomUUID(),
  });

  expect(deep.status).toBe(409);
  expect(await deep.json()).toEqual({
    error:
      "spawn_task refused: this session is already 2 spawn hops from a human-created session (max 2). Do the work here, or report back to your parent instead of delegating further.",
  });

  // Many children working never stop a follow-up from starting an idle one.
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

  // The depth guard holds after recovery too.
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
  // Every tool output the root's model has seen, as of its newest request.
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

  // The middle child's own turn ends with an interim reply while the deep child still runs.
  await expect.poll(async () => (await userMessages(middle.id)).length, { timeout: 4000 }).toBe(1);
  await expect
    .poll(async () => (await status(parent, middle.id)).text, { timeout: 4000 })
    .toContain("• assistant: Middle waiting");

  expect(await childState(parent, middle.id)).toBe("running");
  expect((await status(parent, middle.id)).state).toBe("running");

  // A session_turn wait on the middle child doesn't wake on its interim reply.
  await post(`${parent}/messages`, {
    content: `WATCH=${middle.id}`,
    requestId: crypto.randomUUID(),
  });
  await expect.poll(() => seen.length, { timeout: 4000 }).toBe(1);
  expect(seen[0]).toContain(`"now":"when session ${middle.id} finishes its turn`);
  await new Promise((resolve) => setTimeout(resolve, 300));
  expect(await sessionWakes(parent)).toEqual([]);

  // cancel_task reaches the running deep child; then the wait wakes.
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
  // A writable session outside the family, which a session started from the web app could reach.
  const other = await root();
  const otherConversation = await conversationOf(other);
  const strayed: string[] = [];

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    // The first child reports back the way its briefing says to.
    if (request.first.includes("Child {}") && !request.outputs.length)
      return toolCall("send_to_session", {
        id: parentIn(request.first) ?? "",
        message: "Read it; nothing to change.",
      });

    // Another tries to steer a writable session outside its family.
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

    // As a pinned pull request review is.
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

  // No lifetime cap: finished children never use up a session's ability to delegate.
  for (let count = 0; count < 52; count++) {
    const child = await spawn(parent, `Task ${count}`);
    finished.push(child.id);
    await idle(parent, child.id);
  }

  // No cap on working children either: a twelfth at once starts like the first.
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

  // The first child is past the listing's 50, and still a child: its status and a follow-up.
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

  // The worker is mid-run as it reports, but the parent is not: a new turn starts there.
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
  // Assert the list, not the whole reply: an ISO timeout like ...:33.252Z can contain an id, which
  // made the "not" below fail whenever a 3-digit id matched the milliseconds.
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

/** The conversation behind a session id, inside the owner object. */
async function conversationIn(agent: Agent, id: string) {
  const harness = agent["harness"];
  const alias = await agent["ctx"].storage.get<ConversationId>(`session:${id}`);
  const index = await harness.snapshot(SessionIndex, BACKGROUND_CONTEXT);
  const conversation = index?.ids[String(alias ?? id)];

  if (!conversation) throw new Error("Session missing");

  return { harness, conversation };
}

/** Record `count` finished children under `parent` directly, as many earlier spawns would have. */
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

  // HTTP: newest first, at most 50, with the total.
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

  // Nothing is working, so nothing is registered, and the idle ones are counted, not all listed.
  expect(wait).toContain('"waiting_on":"nothing"');
  expect(wait).toContain('"idleCount":100');
  // The newest 20 by id, oldest of them first.
  expect(wait).toContain(`"idle":${JSON.stringify(seeded.slice(80))}`);
}, 30_000);

it("shares the parent's checkout by default and isolates it on request", async () => {
  mockFetch(async () => answer());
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
      `You work in your own checkout of octocat/project on branch dolly/session-${isolated.id}, cloned fresh from main`,
    );
  await expect
    .poll(() => briefing(asked.id))
    .toContain("You have a read-only checkout of octocat/project at main");

  // Workers that can open pull requests own them through CI and review; the others aren't told.
  const ownership = "If you open a pull request, you own it until it is ready to merge";
  expect(await briefing(shared.id)).toContain(ownership);
  expect(await briefing(isolated.id)).toContain(ownership);
  // It opens as a draft, is marked ready only when it qualifies, and back to a draft when it isn't.
  const draft = await briefing(isolated.id);
  expect(draft).toContain("opens as a draft");
  expect(draft).toContain("not ready for a person to review or merge");
  expect(draft).toContain("github mark_pull_request_ready only when its checks have passed");
  expect(draft).toContain("no review thread from a trusted author is unresolved");
  expect(draft).toContain("convert_pull_request_to_draft when it stops being ready");
  // And it reports "ready" only once it has marked it ready.
  expect(draft).toContain("only when it is ready as above and marked ready");
  expect(await briefing(isolated.id)).toContain(
    "github list_pull_request_comments with filter unresolved",
  );
  expect(await briefing(isolated.id)).toContain(
    'interim status ("PR opened, waiting on CI/review")',
  );
  expect(await briefing(asked.id)).not.toContain(ownership);
  expect(await briefing(scratch.id)).not.toContain(ownership);

  const invalid = await post(`${parent}/children`, {
    content: "Bad branch",
    requestId: crypto.randomUUID(),
    branch: "bad..branch",
  });

  expect(invalid.status).toBe(409);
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
  // Runs are unbounded (agent.ts clears stored turn limits), so long tool loops still answer.
  { rounds: 100, reply: "Finished after 100 tool turns" },
])(
  "computes a child's evidence correctly after $rounds tool turns",
  async ({ rounds, reply }) => {
    let turns = 0;

    mockFetch(async () => {
      if (turns === rounds) return answer(reply);
      turns++;

      // A call that fails argument validation every time.
      return toolCall("task_status", { taskId: "missing", extra: "x" }, `status_${turns}`);
    });
    const parent = await root();
    const child = await spawn(parent);
    // A hundred real durable tool/generation turns need headroom under parallel CI load.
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
    // Named after its first run (agent.ts autoTitle), not after its first line.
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
  // Archiving does not forget the keep choice, and both survive eviction.
  expect(sessions.get(child.id)).toMatchObject({ parentId: parent, kept: true, archived: true });

  const invalid = await SELF.fetch(`https://worker/api/sessions/${child.id}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({}),
  });

  expect(invalid.status).toBe(400);
});

/** Change a session's settings, as the composer does. */
function configure(
  id: string,
  body: {
    model?: string;
    thinkingLevel?: string;
    workerModel?: string | number | null;
    workerThinkingLevel?: string;
    workerSpeed?: string;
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

/** A session's model and worker model, as the session list reports them. */
async function listed(id: string) {
  const sessions = await (
    await SELF.fetch("https://worker/api/sessions", { headers })
  ).json<{ id: string; model: string; workerModel?: string }[]>();

  const session = sessions.find((candidate) => candidate.id === id);

  return { model: session?.model, workerModel: session?.workerModel };
}

/** A session's model and own settings, as the session list reports them. */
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

it("spawns children on the session's worker model unless the owner's request names one, for new spawns only", async () => {
  mockFetch(async () => answer());
  const parent = await root();
  const own = (await listed(parent)).model;
  expect(own).toBe("gpt-6-luna");

  // Unset: a child inherits its parent's model, as before.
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

  // An explicit model wins over the setting.
  const explicit = await spawn(parent, "Explicit", "gpt-5.5");
  expect(explicit.model).toBe("gpt-5.5");

  // Changing the setting leaves running and idle workers, and follow-ups to them, on their model.
  expect((await configure(parent, { workerModel: "gpt-6.2-astra" })).status).toBe(200);
  await idle(parent, worker.id);

  const followUp = await post(`${parent}/children/${worker.id}/messages`, {
    content: "More",
    requestId: crypto.randomUUID(),
  });

  expect(followUp.status).toBe(202);
  await idle(parent, worker.id);
  expect((await listed(worker.id)).model).toBe("gpt-6-sol");
  expect((await listed(inherited.id)).model).toBe(own);
  expect((await spawn(parent, "Next")).model).toBe("gpt-6.2-astra");

  // The orchestrator's own model is still its own to switch.
  expect((await configure(parent, { model: "gpt-6.1-terra" })).status).toBe(200);
  expect(await listed(parent)).toEqual({ model: "gpt-6.1-terra", workerModel: "gpt-6.2-astra" });

  // null clears it: children inherit the parent's model again.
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

  // The child's own model requests run on the worker model, not the parent's.
  await expect.poll(() => models, { timeout: 8000 }).toEqual(["gpt-6-sol"]);
}, 20000);

it("refuses a spawn_task that names a worker's model, effort or speed, and creates no child", async () => {
  // Every guarded field, from the tool's own list: each is refused, not just a sample of them.
  const values: Record<(typeof WORKER_CHOICE_FIELDS)[number], string> = {
    model: "gpt-6.2-sol",
    workerModel: "gpt-6.2-sol",
    thinkingLevel: "max",
    effort: "max",
    speed: "fast",
    autoFallback: "true",
    workerThinkingLevel: "max",
    workerSpeed: "fast",
    workerAutoFallback: "true",
  };

  const attempts = WORKER_CHOICE_FIELDS.map((field) => ({
    field,
    arguments: { prompt: `Worker job ${field}`, [field]: values[field] },
  }));

  let outputs: readonly string[] = [];

  mockFetch(async (_, init) => {
    const request = await modelRequest(init);

    // Only the parent's requests are counted: a child that an accepted call created answers here.
    if (request.first.includes("Worker job")) return answer("Worker done");

    const done = request.recent.length;

    // Each attempt is refused in turn; the model's next request carries that refusal.
    if (done < attempts.length) {
      const attempt = attempts[done] ?? { field: "unknown", arguments: {} };

      return toolCall("spawn_task", attempt.arguments, `refuse_${attempt.field}`);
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

  // Each refusal names that field, where the owner sets it, and tells the model to spawn again
  // without that exact field; nothing was spawned. (The message always says "model", so matching
  // the field's own sentence is what tells the attempts apart.)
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
  // The fields known today, and names a later setting could take: the rule catches all of them,
  // including a model spelled with a suffix or a prefix.
  const offered = [
    ...WORKER_CHOICE_FIELDS,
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
      /must not offer a worker's model, thinking effort or speed: it offers .*\b\w/,
    );

  // spawn_task's own fields, `mode` included, name no worker setting: the rule leaves them be.
  for (const field of ["prompt", "repo", "branch", "isolatedWorktree", "mode"])
    expect(isWorkerChoiceField(field)).toBe(false);
});

it("builds spawn_task from the real schema, which offers no worker setting", () => {
  // The guard runs inside tools(): a guarded field in the real schema would fail registration for
  // every session, so building the tool from it must not throw.
  const tools = new Coordination(() => {
    throw new Error("building tools needs no harness");
  }).tools();

  expect(tools.map((tool) => tool.name)).toContain("spawn_task");
});

it("spawns on the owner's model, effort and speed, not what a replayed spawn_task call still carries", async () => {
  mockFetch(async () => answer());

  // The owner's default effort: what a child would keep if the worker effort were unset.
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

  // The owner's choice for this session's workers: a model, an effort and a speed, none of them
  // the defaults. The checkpointed arguments below name different ones.
  expect(
    (
      await configure(parent, {
        workerModel: "gpt-6-sol",
        workerThinkingLevel: "high",
        workerSpeed: "fast",
      })
    ).status,
  ).toBe(200);

  /**
   * spawn_task's execute as recovery reaches it: the arguments a build before this change
   * checkpointed, validated then, replayed without prepareArguments and without validation.
   */
  const replay = (taskId: string, saved: Record<string, string>) =>
    runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
      const { conversation } = await conversationIn(agent, parent);

      const tool = agent["coordination"]
        .tools()
        .find((candidate) => candidate.name === "spawn_task");

      if (!tool) throw new Error("spawn_task is not registered");

      // SAFETY: recovery supplies the real api, and this tool reads only these two fields of it.
      const api = { conversationId: conversation, taskId } as never;

      // The saved arguments still name fields this build's schema no longer has: exactly what a
      // checkpoint from before the change holds, and what execute() must not act on.
      const result = await tool.execute(saved, api, BACKGROUND_CONTEXT);

      return (result.output ?? []).flatMap((block) => (block.type === "text" ? [block.text] : []));
    });

  /**
   * What is at stake: a child's model, effort and speed are the owner's (its worker settings), never
   * the call's. These saved values differ from the owner's on purpose, so the assertions below can
   * fail: if execute() forwarded them, or spawn read them from its input, the child would start on
   * these instead. Auto-fallback is a string here, as a call from before the change could hold it.
   */
  const saved = {
    prompt: "Worker job",
    model: "gpt-6.2-sol",
    thinkingLevel: "max",
    speed: "ultrafast",
    autoFallback: "true",
  };

  const first = await replay("replayed-spawn", saved);
  const worker = spawned(first);
  expect(worker).toBeDefined();
  expect(await listedSettings(worker ?? "")).toEqual({
    model: "gpt-6-sol",
    thinkingLevel: "high",
    speed: "fast",
    autoFallback: undefined,
  });

  // The tool reports the child it made, on the owner's model, not on the saved one.
  expect(first.join("\n")).toContain("model=gpt-6-sol");
  expect(first.join("\n")).not.toContain("gpt-6.2-sol");

  // With no worker model, the parent's own model: never the one the saved call names.
  expect((await configure(parent, { workerModel: null })).status).toBe(200);

  const second = await replay("replayed-spawn-too", saved);
  const inherited = spawned(second);
  expect(inherited).toBeDefined();
  expect(await listedSettings(inherited ?? "")).toEqual({
    model: own,
    thinkingLevel: "high",
    speed: "fast",
    autoFallback: undefined,
  });
  expect(second.join("\n")).toContain(`model=${own}`);
  expect(second.join("\n")).not.toContain("gpt-6.2-sol");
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

  // The owner's default effort for new sessions: what a worker gets when none is set.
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

  // No worker settings: the parent's own model, at the owner's default effort rather than the
  // parent's own "high", and at standard speed.
  expect((await send("Delegate A")).status).toBe(202);
  await expect.poll(() => runs.length, { timeout: 8000 }).toBe(1);
  expect(runs[0]).toEqual({ task: "Worker job A", model: "gpt-6-luna", effort: "low" });

  // Once the parent's turn has ended, the owner sets the workers' model, effort and speed.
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

  // With them set, the worker runs on exactly those, whatever the parent runs on.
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

    // A spawned worker delegates on each turn the owner starts on it; the owner's session delegates
    // it once. The worker's first turn starts from its briefing, the second from the owner's message.
    if (request.first.includes("Worker job")) {
      if (request.recent.length > 0) return answer("Worker done");

      const job = request.last.includes("More") ? 2 : 1;

      return toolCall("spawn_task", { prompt: `Grandchild job ${job}` }, `spawn_grandchild_${job}`);
    }

    if (request.recent.length > 0) return answer("Delegated");

    return toolCall("spawn_task", { prompt: "Worker job" }, "spawn_worker");
  });

  // The owner's default effort: what a session with no worker effort gets, and what the worker's
  // own child must not fall back to. It differs from every effort the worker is given below, so a
  // child that did not inherit the worker's own effort would show it.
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

  // Give the parent a worker effort and speed, so the worker it spawns starts at "high", fast.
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

  // The worker runs on the parent's worker model, effort and speed, and its own child starts where
  // it starts: nothing was copied into the worker's settings, it hands down its current ones.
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

  // The owner changes the worker's own model and effort, as its model menu does. The model accepts
  // the worker's fast speed, so the speed it keeps is visible in the child's request too.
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

  // The next child follows the change: the worker's current model and effort (not the owner's
  // default "medium" it would keep without inheriting), and still at the worker's own speed.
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

  // Not a catalog model, or the wrong type: refused as invalid input.
  expect((await configure(parent, { workerModel: "unknown" })).status).toBe(400);
  expect((await configure(parent, { workerModel: 5 })).status).toBe(400);

  // A model whose subscription isn't connected is refused, like the session's own model.
  const disconnected = await configure(parent, { workerModel: "claude-opus-5-5" });
  expect(disconnected.status).toBe(409);
  expect(await disconnected.json()).toEqual({ error: "Connect your Claude subscription first" });
  expect((await listed(parent)).workerModel).toBeUndefined();

  const refused = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ orchestrator: true, workerModel: "claude-opus-5-5" }),
  });

  expect(refused.status).toBe(409);

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: "test-claude-key" });
  });

  // A new orchestrator can start with a worker model.
  const created = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ orchestrator: true, workerModel: "claude-sonnet-5-5" }),
  });

  expect(created.status).toBe(201);
  const orchestrator = (await created.json<{ id: string; workerModel?: string }>()).id;
  roots.push(orchestrator);
  expect((await listed(orchestrator)).workerModel).toBe("claude-sonnet-5-5");

  expect((await configure(parent, { workerModel: "claude-opus-5-5" })).status).toBe(200);

  // The subscription is disconnected later: with no worker fallback the spawn is refused with the
  // reason. A child never takes the parent's model in place of its worker model, and the choice
  // stays saved for when the subscription is back.
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:anthropic");
  });

  for (const [session, model] of [
    [parent, "claude-opus-5-5"],
    [orchestrator, "claude-sonnet-5-5"],
  ] as const) {
    const blocked = await post(`${session}/children`, {
      content: "Refused",
      requestId: crypto.randomUUID(),
    });

    expect(blocked.status).not.toBe(202);
    expect(await blocked.text()).toContain(`${model} can't run`);
  }

  // The worker fallback takes its place: children start on it, not on either parent's model.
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

  // Claude goes away; the children are on GPT, so spawning still works.
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("credential:anthropic");
  });

  const body = { content: "Retried", requestId: crypto.randomUUID() };
  const first = await post(`${parent}/children`, body);
  expect(first.status).toBe(202);
  const child = Schema.decodeUnknownSync(Created)(await first.json());
  expect(child.model).toBe("gpt-6-sol");

  // The setting changes before a lost response is retried: the retry still gets that child.
  expect((await configure(parent, { workerModel: "gpt-6.2-astra" })).status).toBe(200);
  const retried = await post(`${parent}/children`, body);
  expect(retried.status).toBe(202);
  expect(await retried.json()).toEqual(child);

  // Naming a different model for the same request is still a conflict.
  expect((await post(`${parent}/children`, { ...body, model: "gpt-5.5" })).status).toBe(409);
}, 20000);

/** The parent's Children document: its children and its size as stored. */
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

/** Write `count` settled records under `parent` straight into Children, each `size` bytes. */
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
          // The shape before this change kept the whole prompt; the current one a title and digest.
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

  // About 1.8 MB of current-shape records, the size about 7,700 spawns leave: unbounded, a few
  // hundred more spawns would pass the 2 MB a stored value may hold.
  const parent = await root();
  const held = await spawn(parent, "Held");
  await seedRecords(parent, 7_700, false);
  expect((await childrenDoc(parent)).bytes).toBeGreaterThan(1_800_000);

  // The held child is the oldest by far, but working, so it stays.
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

  // Records from before this change hold whole prompts: the byte bound prunes those too.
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

  // The child's own run ends, which settles a task the wait watched, but its grandchild works on:
  // the wait reads the live tasks again and keeps waiting.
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
