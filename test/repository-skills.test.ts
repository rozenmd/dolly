import { env } from "cloudflare:workers";
import { SELF, abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { Sandbox } from "../src/sandbox";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";

/**
 * The repository-skills section reads the active checkout without waking its sandbox, so it must
 * say in words why it has no inventory, and list the inventory on the next request once the
 * sandbox reports one.
 */

const token = `sk-ant-oat01-${"a".repeat(64)}`;

const inventory = JSON.stringify({
  skills: [
    {
      name: "verify",
      description: "Verify Dolly changes",
      path: ".agents/skills/verify/SKILL.md",
    },
  ],
  truncated: false,
  unreadable: [],
});

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

type Workspace = { repository: string; ref: string };

type Body =
  | { token: string }
  | { workspace: Workspace }
  | { model: string; workspace: Workspace }
  | { content: string; requestId: string };

const call = (path: string, method = "GET", body?: Body) =>
  SELF.fetch(`https://worker/api${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

function reply(text = "OK") {
  const events = [
    {
      type: "message_start",
      message: {
        id: "msg_claude",
        type: "message",
        role: "assistant",
        model: "claude-haiku-5-5",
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
    { headers: { "content-type": "text/event-stream", "request-id": "req_claude_test" } },
  );
}

type CodexEventValue = {
  [key: string]: string | number | null | CodexEventValue | CodexEventValue[];
};

type CodexEvent = { type: string } & Record<
  string,
  string | number | CodexEventValue | CodexEventValue[]
>;

function codex(events: CodexEvent[]) {
  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

function answer(text = "OK") {
  const item = {
    type: "message",
    id: "msg_test",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  return codex([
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
  ]);
}

function toolCall(name: string, args: Record<string, string>) {
  const item = {
    type: "function_call",
    id: "fc_test",
    call_id: "call_test",
    name,
    arguments: JSON.stringify(args),
  };

  return codex([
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
  ]);
}

type Command = { stdout: string; stderr: string; exitCode: number };

/**
 * A sandbox with no container: its commands answer from `commands`, and it reports a container
 * running so the real `skills()` gate has one to check. `started` counts calls to the method that
 * would start a container.
 */
async function stubSandbox(id: string, commands: () => Command) {
  const executed: string[] = [];
  const started = { count: 0 };

  await runInDurableObject(env.SANDBOX.getByName(id), async (instance, state) => {
    Object.defineProperty(state, "container", { value: { running: true }, configurable: true });

    Object.assign(instance, {
      container: () => {
        started.count++;

        return Effect.void;
      },
      execute: (command: string) => {
        executed.push(command);

        return Effect.sync(() => commands());
      },
      installDependencies: () => Effect.succeed(undefined),
    });
  });

  return { executed, started };
}

/** Answer the model with one shell call and then a reply; `called` runs as the call is returned. */
function mockTurn(called: () => void) {
  const bodies: string[] = [];

  const responses = [
    () => {
      called();

      return toolCall("shell", { command: "ls" });
    },
    () => answer("Turn finished."),
  ];

  mockFetch(async (_, init) => {
    bodies.push(
      new TextDecoder().decode(new Uint8Array(await new Response(init?.body).arrayBuffer())),
    );

    return (responses.shift() ?? (() => answer("Turn finished.")))();
  });

  return bodies;
}

async function session() {
  return (
    await call("/sessions", "POST", { workspace: { repository: "rozenmd/dolly", ref: "main" } })
  ).json<{ id: string }>();
}

async function send(id: string) {
  const sent = await call(`/sessions/${id}/messages`, "POST", {
    content: "Start",
    requestId: crypto.randomUUID(),
  });

  expect(sent.status).toBe(202);
}

beforeEach(async () => {
  await signIn();
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("settings:default-model");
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

it("says in words that an unread inventory is not proof of absence", async () => {
  await call("/auth/anthropic", "PUT", { token });
  let system = "";
  mockFetch(async (_, init) => {
    system = JSON.stringify(JSON.parse(String(init?.body)).system);

    return reply();
  });

  const created = await (
    await call("/sessions", "POST", {
      model: "claude-haiku-5-5",
      workspace: { repository: "rozenmd/dolly", ref: "main" },
    })
  ).json<{ id: string }>();

  await send(created.id);
  await expect.poll(() => system, { timeout: 4000 }).toContain("repository-skills");

  expect(system).toContain("Skill inventory unavailable");
  // True whether no checkout is running or the read failed, with no promise about later requests.
  expect(system).toContain("no running, prepared checkout in this session, or the inventory");
  expect(system).toContain("neither is evidence the repository has no skills");
  expect(system).toContain("If you need it, run workspace checkout for rozenmd/dolly");
  expect(system).toContain(".agents/skills");
  expect(system).not.toContain("the next request lists them");
  // In words, not only the bare status field the section used to render.
  expect(system).not.toContain('\\"status\\":\\"unavailable\\"');
});

it("reads the inventory only from a prepared, running checkout and never starts one", async () => {
  const id = crypto.randomUUID();
  let command: Command = { stdout: "", stderr: "", exitCode: 0 };
  const sandbox = await stubSandbox(id, () => command);

  await runInDurableObject(env.SANDBOX.getByName(id), async (instance, state) => {
    expect(await instance.skills()).toEqual({ status: "unavailable" });
    // Never started: a prompt read must not wake a sandbox.
    expect(sandbox.started.count).toBe(0);

    Object.assign(instance, { prepared: true });
    command = { stdout: inventory, stderr: "", exitCode: 0 };
    expect(await instance.skills()).toEqual({ status: "ready", inventory });
    expect(sandbox.executed.at(-1)).toContain("python3 -I -c");

    // A read that had a prepared checkout failed: still unavailable, still nothing started.
    command = { stdout: "", stderr: "boom", exitCode: 1 };
    expect(await instance.skills()).toEqual({ status: "unavailable" });

    // The other half of the gate: prepared, but its container is not running.
    Object.defineProperty(state, "container", { value: undefined, configurable: true });
    expect(await instance.skills()).toEqual({ status: "unavailable" });

    // A container restart clears the checkout, as src/sandbox.ts does before the next checkout.
    Object.assign(instance, { prepared: false });
    expect(await instance.skills()).toEqual({ status: "unavailable" });
  });

  expect(sandbox.started.count).toBe(0);
});

it("lists the skills on the next request once the sandbox reports them", async () => {
  let ready = false;

  // The section's boundary is this read; what makes it ready is the test above. This environment
  // has no container binding, so a ready read cannot be produced for real here.
  vi.spyOn(Sandbox.prototype, "skills").mockImplementation(async () =>
    ready ? { status: "ready" as const, inventory } : { status: "unavailable" as const },
  );

  const bodies = mockTurn(() => {
    ready = true;
  });

  const created = await session();

  await send(created.id);
  await expect.poll(() => bodies.length, { timeout: 10_000 }).toBe(2);

  // The first request came before the checkout held the inventory, and says so in words.
  expect(bodies[0]).toContain("Skill inventory unavailable");
  expect(bodies[0]).not.toContain(".agents/skills/verify/SKILL.md");

  // The next request carries the inventory, with no other prompt built by hand.
  expect(bodies[1]).toContain('\\"status\\":\\"ready\\"');
  expect(bodies[1]).toContain(".agents/skills/verify/SKILL.md");
});
