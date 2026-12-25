import { env } from "cloudflare:workers";
import {
  SELF,
  abortAllDurableObjects,
  runInDurableObject,
  runDurableObjectAlarm,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { resetStorage } from "./storage";
import { sessionObjectNameOf } from "./session-id";
import { Snapshot } from "../src/transcript";
import { FALLBACK_ENTRY } from "../src/model-defaults";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const Listed = Schema.Struct({
  id: Schema.String,
  model: Schema.String,
  thinkingLevel: Schema.optional(Schema.String),
  speed: Schema.optional(Schema.String),
  autoFallback: Schema.optional(Schema.Boolean),
  workerModel: Schema.optional(Schema.String),
  workerThinkingLevel: Schema.optional(Schema.String),
  workerSpeed: Schema.optional(Schema.String),
  workerAutoFallback: Schema.optional(Schema.Boolean),
});

const RequestBody = Schema.fromJsonString(
  Schema.Struct({ model: Schema.String, service_tier: Schema.optional(Schema.String) }),
);

function claudeReply(text = "Done") {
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
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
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

const usageLimit = () =>
  Response.json(
    {
      error: {
        type: "usage_limit_reached",
        message: "subscription_sharing_usage_limit_exceeded: The usage limit has been reached",
      },
    },
    { status: 429 },
  );

let requests: { task: string; model: string; tier: string | undefined }[] = [];
let roots: string[] = [];

beforeEach(async () => {
  await resetStorage();
  await signIn();
  requests = [];
  roots = [];
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });
  mockFetch(async (_, init) => {
    const text = await new Response(init?.body).text();
    const task = /Worker task \d+/.exec(text)?.[0];

    if (task) {
      const body = Schema.decodeUnknownSync(RequestBody)(text);
      requests.push({ task, model: body.model, tier: body.service_tier });
    }

    return Response.json({ error: { message: "Model unavailable" } }, { status: 400 });
  });
});

afterEach(async () => {
  for (const id of roots)
    await SELF.fetch(`https://worker/api/sessions/${id}/abort`, { method: "POST", headers });
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

type Body = Record<string, string | boolean | number | null>;

function call(path: string, method = "GET", body?: Body) {
  return SELF.fetch(`https://worker/api${path}`, {
    method,
    headers,
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
}

async function root(body: Record<string, string | boolean>) {
  const response = await call("/sessions", "POST", body);

  expect(response.status).toBe(201);
  const { id } = await response.json<{ id: string }>();
  roots.push(id);

  return id;
}

let tasks = 0;

async function spawn(parent: string, model?: string) {
  const task = `Worker task ${++tasks}`;

  const response = await call(`/sessions/${parent}/children`, "POST", {
    content: task,
    requestId: crypto.randomUUID(),
    ...(model && { model }),
  });

  expect(response.status).toBe(202);

  const { id, model: childModel } = await response.json<{ id: string; model: string }>();

  return { id, model: childModel, task };
}

async function listed(id: string) {
  const sessions = Schema.decodeUnknownSync(Schema.Array(Listed))(
    await (await call("/sessions")).json(),
  );

  const session = sessions.find((candidate) => candidate.id === id);

  if (!session) throw new Error(`Session ${id} not listed`);

  return session;
}

const configure = (id: string, body: Record<string, string | boolean | null>) =>
  call(`/sessions/${id}/settings`, "PUT", body);

const workerChoices = {
  workerModel: "gpt-6-luna",
  workerThinkingLevel: "low",
  workerSpeed: "standard",
  workerAutoFallback: true,
};

const changedChoices = {
  workerModel: "gpt-6.2-sol",
  workerThinkingLevel: "high",
  workerSpeed: "fast",
  workerAutoFallback: false,
};

const originalChoices = {
  model: "gpt-6-luna",
  thinkingLevel: "low",
  speed: "standard",
  autoFallback: true,
};

const updatedChoices = {
  model: "gpt-6.2-sol",
  thinkingLevel: "high",
  speed: "fast",
  autoFallback: false,
};

async function idleChild(parent: string, child: string) {
  await expect
    .poll(
      async () => {
        const response = await call(`/sessions/${parent}/children`);
        const { children } = await response.json<{ children: { id: string; state: string }[] }>();

        return children.find((candidate) => candidate.id === child)?.state;
      },
      { timeout: 20_000 },
    )
    .toBe("idle");
}

async function nextTurn(parent: string, child: string) {
  const response = await call(`/sessions/${parent}/children/${child}/messages`, "POST", {
    content: "Continue worker task",
    requestId: crypto.randomUUID(),
  });

  expect(response.status).toBe(202);
  await idleChild(parent, child);
}

function codexReply() {
  const item = {
    type: "message",
    id: "msg_worker",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text: "First turn completed", annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_worker", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_worker",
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
}

const openai = {
  type: "oauth",
  access,
  refresh: "test-refresh",
  expires: Date.now() + 3_600_000,
};

async function credential(provider: string, value?: Record<string, string | number>) {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    if (value) await state.storage.put(`credential:${provider}`, value);
    else await state.storage.delete(`credential:${provider}`);
  });
}

async function remoteListed(id: string) {
  await expect
    .poll(async () => (await env.AGENT.getByName("owner").remoteFact(id)) !== undefined, {
      timeout: 15_000,
    })
    .toBe(true);
}

async function metadata(id: string, homed: boolean) {
  const name = homed ? sessionObjectNameOf(id) : "owner";

  return runInDurableObject(env.AGENT.getByName(name), async (agent, state) => {
    const conversation = homed
      ? agent["adopted"]?.conversation
      : ((await state.storage.get<string>(`session:${id}`)) ?? id);

    if (!conversation) throw new Error("Missing worker conversation");

    return state.storage.get<{ fallback?: { from: string; to: string; reason: string } }>(
      `session-meta:${conversation}`,
    );
  });
}

it.each([false, true])(
  "retains settings and delivers when the parent's new provider is disconnected (homed=%s)",
  async (homed) => {
    if (homed) await env.AGENT.getByName("owner").setSessionObjects(true);
    const delivered: string[] = [];
    mockFetch(async (_, init) => {
      const body = await new Response(init?.body).text();
      delivered.push(body);

      return codexReply();
    });
    await credential("anthropic", { type: "api_key", key: "test-key" });
    const parent = await root({});
    expect((await configure(parent, workerChoices)).status).toBe(200);
    const child = (await spawn(parent)).id;
    await idleChild(parent, child);

    if (homed) await remoteListed(child);
    expect(await listed(child)).toMatchObject(originalChoices);
    expect(
      (
        await configure(parent, {
          workerModel: "claude-opus-5-5",
          workerThinkingLevel: "high",
          workerSpeed: "fast",
          workerAutoFallback: false,
        })
      ).status,
    ).toBe(200);
    await credential("anthropic");
    await nextTurn(parent, child);
    await expect
      .poll(() => delivered.some((body) => body.includes("Continue worker task")), {
        timeout: 15_000,
      })
      .toBe(true);
    await expect
      .poll(() => listed(child), { timeout: 15_000 })
      .toMatchObject({
        model: "gpt-6-luna",
        thinkingLevel: "high",
        speed: "fast",
        autoFallback: false,
      });

    const notices = async () => {
      const response = await call(`/sessions/${child}`);
      expect(response.status).toBe(200);
      const snapshot = Schema.decodeUnknownSync(Snapshot)(await response.json());

      return snapshot.entries.filter((entry) => {
        const value = (JSON.stringify(entry.data) ?? "").toLowerCase();

        return (
          value.includes("claude-opus-5-5") &&
          value.includes("gpt-6-luna") &&
          /unavailable|can't run|connect/.test(value)
        );
      });
    };

    expect(await notices()).toHaveLength(1);
    await nextTurn(parent, child);
    expect(await notices()).toHaveLength(1);
    expect(await listed(child)).toMatchObject({
      model: "gpt-6-luna",
      thinkingLevel: "high",
      speed: "fast",
      autoFallback: false,
    });
  },
  40_000,
);

it.each([false, true])(
  "retains settings and runs the turn when the parent read times out (homed=%s)",
  async (homed) => {
    if (homed) await env.AGENT.getByName("owner").setSessionObjects(true);
    const delivered: string[] = [];
    mockFetch(async (_, init) => {
      delivered.push(await new Response(init?.body).text());

      return codexReply();
    });
    const parent = await root({});
    expect((await configure(parent, workerChoices)).status).toBe(200);
    const child = (await spawn(parent)).id;
    await idleChild(parent, child);

    if (homed) await remoteListed(child);
    expect(await listed(child)).toMatchObject(originalChoices);
    expect((await configure(parent, changedChoices)).status).toBe(200);
    let reads = 0;
    let restore = () => {};

    await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
      const original = agent["workerSettings"];
      agent["workerSettings"] = () => {
        reads += 1;

        return new Promise(() => {});
      };

      restore = () => {
        agent["workerSettings"] = original;
      };
    });
    await nextTurn(parent, child);
    expect(reads).toBeGreaterThan(0);
    restore();
    await expect
      .poll(() => delivered.some((body) => body.includes("Continue worker task")), {
        timeout: 15_000,
      })
      .toBe(true);
    expect(await listed(child)).toMatchObject(originalChoices);
  },
  40_000,
);

it.each([false, true])(
  "records a returnable fallback on resume like a fresh spawn when the parent is on fallback (homed=%s)",
  async (homed) => {
    if (homed) await env.AGENT.getByName("owner").setSessionObjects(true);
    await credential("anthropic", { type: "api_key", key: "test-key" });
    let limit = false;
    mockFetch(async (input) => {
      const url = new URL(input instanceof Request ? input.url : String(input));

      return url.hostname === "api.openai.com"
        ? limit
          ? usageLimit()
          : codexReply()
        : claudeReply();
    });
    expect(
      (await call("/settings/model", "PUT", { fallbackModel: "claude-opus-5-5" })).status,
    ).toBe(200);
    const parent = await root({ model: "gpt-6-luna" });
    const child = (await spawn(parent)).id;
    await idleChild(parent, child);

    if (homed) await remoteListed(child);
    limit = true;
    expect(
      (
        await call(`/sessions/${parent}/messages`, "POST", {
          content: "Move onto the fallback",
          requestId: crypto.randomUUID(),
        })
      ).status,
    ).toBe(202);
    await expect
      .poll(() => listed(parent).then((s) => s.model), { timeout: 20_000 })
      .toBe("claude-opus-5-5");
    await credential("openai");
    expect((await configure(parent, { workerFallbackModel: "claude-opus-5-5" })).status).toBe(200);
    const fresh = (await spawn(parent)).id;
    await idleChild(parent, fresh);

    if (homed) await remoteListed(fresh);
    expect((await metadata(fresh, homed))?.fallback).toMatchObject({
      from: "gpt-6-luna",
      to: "claude-opus-5-5",
      reason: "unavailable",
    });
    await nextTurn(parent, child);
    await expect
      .poll(() => listed(child), { timeout: 15_000 })
      .toMatchObject({ model: "claude-opus-5-5" });
    expect((await metadata(child, homed))?.fallback).toMatchObject({
      from: "gpt-6-luna",
      to: "claude-opus-5-5",
      reason: "unavailable",
    });
    await credential("openai", openai);
    limit = false;
    const future = Date.now() + 16 * 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(future);
    const objectName = homed ? sessionObjectNameOf(child) : "owner";
    expect(await runDurableObjectAlarm(env.AGENT.getByName(objectName))).toBe(true);
    clock.mockRestore();
    await expect
      .poll(() => listed(child), { timeout: 15_000 })
      .toMatchObject({ model: "gpt-6-luna" });
    expect((await metadata(child, homed))?.fallback).toBeUndefined();

    const snapshot = Schema.decodeUnknownSync(Snapshot)(
      await (await call(`/sessions/${child}`)).json(),
    );

    expect(
      snapshot.entries.filter(
        (entry) =>
          entry.kind === FALLBACK_ENTRY && JSON.stringify(entry.data).includes('"returned":true'),
      ),
    ).toHaveLength(1);
  },
  60_000,
);

it("retains settings without logging a failure when the parent object lacks workerSettingsSnapshot", async () => {
  await env.AGENT.getByName("owner").setSessionObjects(true);
  const delivered: string[] = [];
  mockFetch(async (_, init) => {
    delivered.push(await new Response(init?.body).text());

    return codexReply();
  });
  const parent = await root({});
  expect((await configure(parent, workerChoices)).status).toBe(200);
  const child = (await spawn(parent)).id;
  await idleChild(parent, child);
  await remoteListed(child);
  expect(await listed(child)).toMatchObject(originalChoices);

  const lines: string[] = [];

  vi.spyOn(console, "warn").mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(" "));
  });

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    Object.defineProperty(agent, "workerSettingsSnapshot", {
      value: undefined,
      configurable: true,
    });
  });

  try {
    expect((await configure(parent, changedChoices)).status).toBe(200);
    await nextTurn(parent, child);
    await expect
      .poll(() => delivered.some((body) => body.includes("Continue worker task")), {
        timeout: 15_000,
      })
      .toBe(true);
    expect(lines.filter((line) => line.includes("worker_settings_resume_failed"))).toEqual([]);
    expect(await listed(child)).toMatchObject(originalChoices);
  } finally {
    await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
      Reflect.deleteProperty(agent, "workerSettingsSnapshot");
    });
  }

  await nextTurn(parent, child);
  await expect.poll(() => listed(child), { timeout: 15_000 }).toMatchObject(updatedChoices);
}, 40_000);
