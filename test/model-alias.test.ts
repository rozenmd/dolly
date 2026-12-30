import { env } from "cloudflare:workers";
import {
  SELF,
  abortAllDurableObjects,
  runDurableObjectAlarm,
  runInDurableObject,
} from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { AgentDoc, configure, type ConversationId } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { claudeProvider } from "../src/anthropic";
import { AutomationDoc } from "../src/automations";
import { Children } from "../src/coordination";
import type { SessionMetadata } from "../src/model-defaults";
import { headers, signIn } from "./session";
import { sessionObjectNameOf } from "./session-id";
import { mockFetch } from "./titles";

const oldOpus = "claude-opus-5-5";
const opus = "claude-opus-5-6";
const luna = "gpt-6-luna";
const owner = () => env.AGENT.getByName("owner");
const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const api = (path: string, method = "GET", body?: Record<string, string | boolean>) =>
  SELF.fetch(`https://worker/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

type Session = { id: string; model: string };

type Automation = {
  id: string;
  nextRunAt: number;
  runs: { status: string; trigger: string; sessionId?: string; error?: string }[];
};

const sessions: string[] = [];
const providerRequests: { model: string; body: string; host: string }[] = [];

const checked = async <T>(response: Response, status: number) => {
  expect(
    response.status,
    response.status === status ? undefined : await response.clone().text(),
  ).toBe(status);

  return response.json<T>();
};

const create = async (model?: string) => {
  const session = await checked<Session>(
    await api("/sessions", "POST", model ? { model } : {}),
    201,
  );

  sessions.push(session.id);

  return session;
};

const send = async (id: string, content: string) => {
  const response = await api(`/sessions/${id}/messages`, "POST", {
    content,
    requestId: crypto.randomUUID(),
  });

  expect(response.status, await response.text()).toBe(202);
};

const spawn = async (id: string, content: string, model?: string) => {
  const child = await checked<Session>(
    await api(`/sessions/${id}/children`, "POST", {
      content,
      requestId: crypto.randomUUID(),
      ...(model && { model }),
    }),
    202,
  );

  sessions.push(child.id);

  return child;
};

const transcript = async (id: string) =>
  checked<{
    entries: { kind: string; model?: { model?: string; content: unknown }[]; data?: unknown }[];
  }>(await api(`/sessions/${id}`), 200);

const sentTo = (prompt: string, model: string) =>
  expect
    .poll(() => providerRequests.find((request) => request.body.includes(prompt))?.model)
    .toBe(model);

function sse<T extends { type: string }>(events: readonly T[], named = false) {
  return new Response(
    events
      .map((event) => `${named ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

function claudeReply(model: string) {
  return sse(
    [
      {
        type: "message_start",
        message: {
          id: "msg_alias",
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
        delta: { type: "text_delta", text: "Claude finished" },
      },
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 4 },
      },
      { type: "message_stop" },
    ],
    true,
  );
}

type CodexItem =
  | {
      type: "message";
      id: string;
      role: "assistant";
      status: "completed";
      content: { type: "output_text"; text: string; annotations: never[] }[];
    }
  | { type: "function_call"; id: string; call_id: string; name: string; arguments: string };

function chatgptReply(
  item: CodexItem = {
    type: "message",
    id: "msg_alias",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "ChatGPT finished", annotations: [] }],
  },
) {
  return sse([
    { type: "response.created", response: { id: "resp_alias", status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_alias",
        status: "completed",
        output: [item],
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      },
    },
  ]);
}

function provider(reply: (url: URL, model: string, body: string) => Response | Promise<Response>) {
  mockFetch(async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));

    const payload = new Response(
      init?.body ?? (input instanceof Request ? input.clone().body : null),
    );

    const body = await payload.text();
    const { model } = await new Response(body).json<{ model: string }>();
    providerRequests.push({ model, body, host: url.hostname });

    return reply(url, model, body);
  });
}

const defaultReply = (url: URL, model: string) => {
  switch (url.hostname) {
    case "api.anthropic.com":
      return claudeReply(model);
    case "api.openai.com":
    case "chatgpt.com":
      return chatgptReply();
    default:
      throw new Error(`Unexpected provider request: ${url}`);
  }
};

beforeEach(async () => {
  sessions.length = 0;
  providerRequests.length = 0;
  await signIn();
  await runInDurableObject(owner(), async (agent, state) => {
    await agent.setSessionObjects(false);
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 30 * 86_400_000,
    });
    await state.storage.put("credential:anthropic", { type: "api_key", key: "test-claude-key" });
  });
  provider(defaultReply);
});

afterEach(async () => {
  for (const id of sessions) await api(`/sessions/${id}/abort`, "POST", {});
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

async function seedSession(
  id: string,
  options: {
    agentModel?: string;
    history?: boolean;
    homed?: boolean;
    metadata?: Partial<SessionMetadata>;
  },
) {
  const home = options.homed ? env.AGENT.getByName(sessionObjectNameOf(id)) : owner();

  await runInDurableObject(home, async (agent, state) => {
    const conversation = options.homed
      ? agent["adopted"]?.conversation
      : await state.storage.get<ConversationId>(`session:${id}`);

    if (!conversation) throw new Error("Missing session fixture conversation");
    const harness = agent["harness"];

    if (options.agentModel) {
      const live = await harness.conversation(conversation, BACKGROUND_CONTEXT);

      if (!live) throw new Error("Session fixture has no conversation");
      await live.configure(
        {
          model: { provider: "anthropic", modelId: options.agentModel },
          thinkingLevel: "medium",
        },
        BACKGROUND_CONTEXT,
      );
    }

    if (options.history) {
      await harness.commit(async (tx) => {
        await tx.appendEntry(conversation, {
          kind: "pi.assistant",
          model: [
            {
              role: "assistant",
              content: [{ type: "text", text: "Historic Opus answer" }],
              api: "anthropic-messages",
              provider: "anthropic",
              model: oldOpus,
              usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
              },
              stopReason: "stop",
              timestamp: Date.now(),
            },
          ],
        });
      }, BACKGROUND_CONTEXT);
    }

    if (options.metadata) {
      const key = `session-meta:${conversation}`;
      await state.storage.put(key, {
        ...(await state.storage.get<SessionMetadata>(key)),
        ...options.metadata,
      });
    }
  });
}

it("supplies the published Opus 5.6 metadata to the Anthropic harness", () => {
  const models = claudeProvider()
    .getModels()
    .filter((model) => model.id === opus);

  expect(models).toHaveLength(1);
  expect(models[0]).toMatchObject({
    id: opus,
    provider: "anthropic",
    contextWindow: 1_000_000,
    maxTokens: 128_000,
    cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
    reasoning: true,
    input: ["text", "image"],
  });
});

it("accepts Opus 5.6 as a selectable session model and resolves it for a turn", async () => {
  const session = await create(opus);
  expect(session.model).toBe(opus);
  await send(session.id, "Run a new Opus 5.6 session");
  await sentTo("Run a new Opus 5.6 session", opus);
  await expect
    .poll(async () => JSON.stringify(await transcript(session.id)))
    .toContain("Claude finished");
});

it.each([
  { field: "model", key: "settings:default-model" },
  { field: "fallbackModel", key: "settings:fallback-model" },
])("stores an old Opus id submitted as the owner's $field as 5.6", async ({ field, key }) => {
  await checked(await api("/settings/model", "PUT", { [field]: oldOpus }), 200);
  expect(await runInDurableObject(owner(), (_, state) => state.storage.get(key))).toBe(opus);
});

it("starts a newly implicit session using an owner default saved as Opus 5.5", async () => {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("settings:default-model", oldOpus),
  );
  const session = await create();
  expect(session.model).toBe(opus);
  await send(session.id, "Run the migrated owner default");
  await sentTo("Run the migrated owner default", opus);
});

it("uses an owner fallback saved as Opus 5.5 when its primary is disconnected", async () => {
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("settings:default-model", luna);
    await state.storage.put("settings:fallback-model", oldOpus);
    await state.storage.delete("credential:openai");
  });

  expect(await checked(await api("/settings/model"), 200)).toMatchObject({
    fallback: { model: opus, usable: true },
  });
  const session = await create();
  expect(session.model).toBe(opus);
  await send(session.id, "Run the migrated owner fallback");
  await sentTo("Run the migrated owner fallback", opus);
});

const storedAgentModel = (id: string, homed = false) =>
  runInDurableObject(
    homed ? env.AGENT.getByName(sessionObjectNameOf(id)) : owner(),
    async (agent, state) => {
      const conversation = homed
        ? agent["adopted"]?.conversation
        : await state.storage.get<ConversationId>(`session:${id}`);

      if (!conversation) throw new Error("Missing saved session fixture conversation");

      const doc = await agent["harness"].snapshot(AgentDoc, conversation, BACKGROUND_CONTEXT);

      return doc?.model?.modelId;
    },
  );

it("starts the next turn on 5.6 without rewriting the session's historical 5.5 answer", async () => {
  const { id } = await create("claude-sonnet-5-5");
  await seedSession(id, { agentModel: oldOpus, history: true });
  await abortAllDurableObjects();

  await send(id, "Continue the old Opus conversation");
  await sentTo("Continue the old Opus conversation", opus);
  await expect
    .poll(async () => (await transcript(id)).entries.flatMap((entry) => entry.model ?? []))
    .toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          model: oldOpus,
          content: [{ type: "text", text: "Historic Opus answer" }],
        }),
        expect.objectContaining({
          model: opus,
          content: [expect.objectContaining({ type: "text", text: "Claude finished" })],
        }),
      ]),
    );
  expect(await storedAgentModel(id)).toBe(oldOpus);
});

it.each(["workerModel", "workerFallbackModel"])(
  "uses the saved 5.5 Workers %s for an unpinned child",
  async (field) => {
    const parent = await create(luna);
    await seedSession(parent.id, {
      metadata: {
        workerModel: luna,
        workerAutoFallback: true,
        [field]: oldOpus,
      },
    });

    if (field === "workerFallbackModel") {
      await runInDurableObject(owner(), (_, state) => state.storage.delete("credential:openai"));
    }

    const child = await spawn(parent.id, "Run the inherited worker model");
    expect(child.model).toBe(opus);
    await sentTo("Run the inherited worker model", opus);
  },
);

it("runs an HTTP child pinned to the old Opus id on 5.6", async () => {
  const parent = await create(luna);
  const child = await spawn(parent.id, "Run the HTTP pinned child", oldOpus);
  expect(child.model).toBe(opus);
  await sentTo("Run the HTTP pinned child", opus);
});

it.each(["owner-local", "remote"])(
  "replays a child request recorded on Opus 5.5 without loosening the content guard (%s)",
  async (placement) => {
    const parent = await create(luna);
    const remote = placement === "remote";
    await owner().setSessionObjects(remote);

    const path = `/sessions/${parent.id}/children`;
    const requestId = crypto.randomUUID();
    const request = { content: "Start the replay fixture once", requestId, model: opus };
    const child = await checked<Session>(await api(path, "POST", request), 202);
    sessions.push(child.id);

    expect(await owner().homeOf(child.id)).toBe(remote ? sessionObjectNameOf(child.id) : undefined);
    await expect
      .poll(async () => JSON.stringify(await transcript(child.id)))
      .toContain("Claude finished");

    await runInDurableObject(owner(), async (agent, state) => {
      const conversation = await state.storage.get<ConversationId>(`session:${parent.id}`);

      if (!conversation) throw new Error("Missing replay fixture parent conversation");

      await agent["harness"].commit(async (tx) => {
        const record = (await tx.doc(Children, conversation)).children[requestId];

        if (!record) throw new Error("Missing replay fixture child record");
        expect(record.model).toBe(opus);
        record.model = oldOpus;

        if (!record.remote)
          await configure(tx, record.id, { model: { provider: "anthropic", modelId: oldOpus } });
      }, BACKGROUND_CONTEXT);
    });

    if (remote) await seedSession(child.id, { homed: true, agentModel: oldOpus });

    for (const model of [opus, oldOpus]) {
      const replay = await checked<Session>(await api(path, "POST", { ...request, model }), 202);
      expect.soft(replay).toMatchObject({ id: child.id, model: opus });
    }

    const conflict = await checked(
      await api(path, "POST", { ...request, content: "Different work" }),
      409,
    );

    expect(conflict).toEqual({ error: "requestId already used with different content or model" });
    expect.soft(await checked(await api(path), 200)).toMatchObject({
      total: 1,
      children: [{ id: child.id, model: opus }],
    });

    const inspected = await checked<{ text: string }>(await api(`${path}/${child.id}`), 200);

    expect(inspected.text).toContain(opus);
    expect(inspected.text).not.toContain(oldOpus);
  },
);

it("continues a saved pinned child on 5.6 when its stored agent model is 5.5", async () => {
  await runInDurableObject(owner(), (agent) => agent.setSessionObjects(true));
  const parent = await create(luna);
  const child = await spawn(parent.id, "Start the saved child fixture", "claude-sonnet-5-5");
  await expect
    .poll(async () => JSON.stringify(await transcript(child.id)))
    .toContain("Claude finished");
  await seedSession(child.id, { agentModel: oldOpus, homed: true });
  await abortAllDurableObjects();

  await send(child.id, "Continue the saved pinned child");
  await sentTo("Continue the saved pinned child", opus);
});

it.each(["legacy pin", "invalid model"])(
  "resolves spawn_task (%s) against the current catalogue",
  async (scenario) => {
    const parent = await create(luna);
    const invalid = "nonexistent-test-model";
    const childPrompt = "Run the tool-pinned child";
    let toolResult = "";
    provider(async (url, model, body) => {
      if (url.hostname === "api.anthropic.com") return claudeReply(model);

      const { input } = await new Response(body).json<{
        input: { type: string; call_id?: string; output?: string }[];
      }>();

      const result = input.find(
        (entry) => entry.type === "function_call_output" && entry.call_id === "call_alias",
      );

      if (!result) {
        if (!body.includes("Delegate a model-specific task")) return chatgptReply();

        return chatgptReply({
          type: "function_call",
          id: "fc_alias",
          call_id: "call_alias",
          name: "spawn_task",
          arguments: JSON.stringify({
            prompt: childPrompt,
            model: scenario === "legacy pin" ? oldOpus : invalid,
          }),
        });
      }

      toolResult = result.output ?? "";

      return chatgptReply();
    });

    await send(parent.id, "Delegate a model-specific task");

    if (scenario === "legacy pin") {
      await expect
        .poll(
          () =>
            providerRequests.find(
              ({ host, body }) => host === "api.anthropic.com" && body.includes(childPrompt),
            )?.model,
        )
        .toBe(opus);
    } else {
      await expect.poll(() => toolResult).toContain(opus);
      expect(toolResult).toContain(invalid);
      expect(toolResult).not.toContain(oldOpus);
      expect(await checked(await api(`/sessions/${parent.id}/children`), 200)).toMatchObject({
        total: 0,
      });
    }
  },
);

it.each(["POST", "PUT"])(
  "stores the canonical automation model when %s names 5.5",
  async (method) => {
    const body = { name: "Opus alias", prompt: "Check the fixtures" };

    const path =
      method === "POST"
        ? "/automations"
        : `/automations/${
            (await checked<Automation>(await api("/automations", "POST", body), 201)).id
          }`;

    const saved = await checked<Automation>(
      await api(path, method, { ...body, model: oldOpus }),
      method === "POST" ? 201 : 200,
    );

    const stored = await runInDurableObject(owner(), (agent) =>
      agent["harness"].snapshot(AutomationDoc, saved.id, BACKGROUND_CONTEXT),
    );

    expect(stored?.state?.automation.model).toBe(opus);
  },
);

it("runs a scheduled automation whose stored model is still 5.5", async () => {
  const rule = await checked<Automation>(
    await api("/automations", "POST", {
      name: "Scheduled Opus alias",
      prompt: "Run the scheduled Opus check",
      schedule: "0 * * * *",
    }),
    201,
  );

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const { state } = await tx.doc(AutomationDoc, rule.id, null);

      if (state === null) throw new Error("Missing automation fixture");
      state.automation.model = oldOpus;
    }, BACKGROUND_CONTEXT);
  });

  const clock = vi.spyOn(Date, "now").mockReturnValue(rule.nextRunAt + 1_000);

  try {
    expect(await runDurableObjectAlarm(owner())).toBe(true);
  } finally {
    clock.mockRestore();
  }

  const run = async () => {
    const status = (await checked<Automation>(await api(`/automations/${rule.id}`), 200)).runs[0];

    if (status?.sessionId && !sessions.includes(status.sessionId)) sessions.push(status.sessionId);

    return status;
  };

  await expect
    .poll(run, { timeout: 10_000 })
    .toMatchObject({ status: "succeeded", trigger: "schedule" });
  await sentTo("Run the scheduled Opus check", opus);
}, 15_000);

it.each([
  { from: oldOpus, to: luna, due: true, expected: opus },
  { from: luna, to: oldOpus, due: false, expected: opus },
  { from: luna, to: oldOpus, due: true, expected: luna },
])(
  "uses the current model ids for active fallback $from -> $to (return due: $due)",
  async ({ from, to, due, expected }) => {
    const { id } = await create(to === luna ? luna : "claude-sonnet-5-5");
    await seedSession(id, {
      ...(to === oldOpus && { agentModel: oldOpus }),
      metadata: {
        fallback: {
          from,
          to,
          at: Date.now() - 120_000,
          returnAt: Date.now() + (due ? -60_000 : 600_000),
          reason: "usage",
          returnThinkingLevel: "medium",
          speed: "standard",
        },
      },
    });

    await send(id, "Continue with stored active fallback");
    await sentTo("Continue with stored active fallback", expected);

    if (due) {
      expect((await transcript(id)).entries).toContainEqual(
        expect.objectContaining({
          kind: "dolly.fallback",
          data: expect.objectContaining({
            from: to === oldOpus ? opus : to,
            to: expected,
            returned: true,
          }),
        }),
      );
    }
  },
);

it("lists a saved 5.5 session as Opus 5.6 before any turn rewrites its model", async () => {
  const { id } = await create("claude-sonnet-5-5");
  await seedSession(id, { agentModel: oldOpus, history: true });

  const rows = await checked<Session[]>(await api("/sessions"), 200);

  expect.soft(rows.find((row) => row.id === id)).toMatchObject({ model: opus });
  expect((await transcript(id)).entries.flatMap((entry) => entry.model ?? [])).toContainEqual(
    expect.objectContaining({
      model: oldOpus,
      content: [{ type: "text", text: "Historic Opus answer" }],
    }),
  );
});

it("serves Opus 5.6 when an existing materialised list row still contains 5.5", async () => {
  const { id } = await create(opus);

  const setting = await runInDurableObject(owner(), async (agent) => {
    const previous = agent["env"].DOLLY_TEST;
    agent["env"].DOLLY_TEST = "0";

    return previous;
  });

  try {
    const first = await checked<Session[]>(await api("/sessions"), 200);
    expect(first.find((row) => row.id === id)?.model).toBe(opus);

    await runInDurableObject(owner(), (_, state) => {
      const sql = state.storage.sql;
      sql.exec(
        "UPDATE session_list SET row = json_set(row, '$.model', ?) WHERE public_id = ?",
        oldOpus,
        id,
      );
      expect(
        sql
          .exec(
            "SELECT json_extract(row, '$.model') AS model FROM session_list WHERE public_id = ?",
            id,
          )
          .one(),
      ).toEqual({ model: oldOpus });
    });

    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const rows = await checked<Session[]>(await api("/sessions"), 200);

    expect(log.mock.calls).toContainEqual([
      "session_list_serve",
      expect.objectContaining({ path: "stored" }),
    ]);
    expect(rows.find((row) => row.id === id)?.model).toBe(opus);
  } finally {
    await runInDurableObject(owner(), async (agent) => {
      agent["env"].DOLLY_TEST = setting;
    });
  }
});

it("reports Opus 5.6 for a saved 5.5 session in the dolly list_sessions tool", async () => {
  const { id } = await create("claude-sonnet-5-5");
  const caller = await create(luna);
  await seedSession(id, { agentModel: oldOpus });

  let result: { sessions?: Session[] } | undefined;
  provider(async (url, model, body) => {
    if (!body.includes("List current session models")) return defaultReply(url, model);

    const { input } = await new Response(body).json<{
      input: { type: string; call_id?: string; output?: string }[];
    }>();

    const output = input.find(
      (entry) => entry.type === "function_call_output" && entry.call_id === "call_model_list",
    )?.output;

    if (output !== undefined) {
      result = await new Response(output).json<{ sessions?: Session[] }>();

      return chatgptReply();
    }

    return chatgptReply({
      type: "function_call",
      id: "fc_model_list",
      call_id: "call_model_list",
      name: "dolly",
      arguments: JSON.stringify({ action: "list_sessions", kind: "all" }),
    });
  });

  await send(caller.id, "List current session models");
  await expect.poll(() => result?.sessions?.find((row) => row.id === id)?.model).toBe(opus);
});

async function withAliasWriteBlocked(home: ReturnType<typeof owner>, work: () => Promise<void>) {
  await runInDurableObject(home, (_, state) => {
    state.storage.sql.exec(`CREATE TRIGGER test_reject_alias_rewrite
      BEFORE INSERT ON document_revisions
      WHEN instr(NEW.content, 'claude-opus-5-6') > 0
        AND NEW.document_id IN (SELECT id FROM documents WHERE json_extract(record, '$.kind') = 'pi.agent')
      BEGIN SELECT RAISE(ABORT, 'test rejected Opus alias rewrite'); END`);
  });

  try {
    await work();
  } finally {
    await runInDurableObject(home, (_, state) =>
      state.storage.sql.exec("DROP TRIGGER test_reject_alias_rewrite"),
    );
  }
}

it("runs a saved Opus 5.5 session on 5.6 without rewriting its stored model", async () => {
  const { id } = await create("claude-sonnet-5-5");
  await seedSession(id, { agentModel: oldOpus });

  await withAliasWriteBlocked(owner(), async () => {
    await send(id, "Continue despite the Opus storage fault");
    await sentTo("Continue despite the Opus storage fault", opus);
    await expect
      .poll(async () => JSON.stringify(await transcript(id)))
      .toContain("Claude finished");

    expect(await storedAgentModel(id)).toBe(oldOpus);
  });
});

it("resumes an unpinned worker on Opus 5.6 without rewriting its saved 5.5 model", async () => {
  const parent = await create(luna);
  await owner().setSessionObjects(true);

  const settings = `/sessions/${parent.id}/settings`;
  await checked(
    await api(settings, "PUT", {
      workerModel: opus,
      workerThinkingLevel: "medium",
      workerAutoFallback: true,
    }),
    200,
  );

  const child = await spawn(parent.id, "Start an unpinned Opus worker");
  const home = env.AGENT.getByName(sessionObjectNameOf(child.id));
  const path = `/sessions/${parent.id}/children/${child.id}`;

  const replies = async () =>
    (await transcript(child.id)).entries.filter(
      (entry) =>
        entry.kind === "pi.assistant" && JSON.stringify(entry.model).includes("Claude finished"),
    ).length;

  await expect.poll(replies).toBe(1);
  await expect
    .poll(async () => (await checked<{ state: string }>(await api(path), 200)).state)
    .toBe("done");
  await seedSession(child.id, { homed: true, agentModel: oldOpus });

  const metadata = () =>
    runInDurableObject(home, async (agent, state) => {
      const conversation = agent["adopted"]?.conversation;

      if (!conversation) throw new Error("Missing worker resume fixture conversation");

      return state.storage.get<SessionMetadata>(`session-meta:${conversation}`);
    });

  expect(await metadata()).toMatchObject({ followsParentSettings: true, autoFallback: true });
  await checked(await api(settings, "PUT", { workerAutoFallback: false }), 200);

  await withAliasWriteBlocked(home, async () => {
    const content = "Resume the unpinned Opus worker";
    await checked(
      await api(`${path}/messages`, "POST", { content, requestId: crypto.randomUUID() }),
      202,
    );
    await sentTo(content, opus);
    await expect.poll(replies).toBe(2);

    expect(await storedAgentModel(child.id, true)).toBe(oldOpus);
    expect(await metadata()).toMatchObject({ followsParentSettings: true, autoFallback: false });
  });
});
