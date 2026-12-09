import { env } from "cloudflare:workers";
import { SELF, abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { Sandbox } from "../src/sandbox";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";

/**
 * The repository-skills section reads the active checkout without waking its sandbox, so it must
 * say plainly when no checkout is prepared, and list the inventory on the next request once one
 * is ready.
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

/**
 * A sandbox whose container reports running and whose commands answer from stubs, so a test never
 * needs a real container. `starts` counts calls to the method that would start one.
 */
async function stubSandbox(id: string) {
  const executed: string[] = [];
  const counts = { starts: 0 };

  await runInDurableObject(env.SANDBOX.getByName(id), async (instance, state) => {
    // A container that reports running, without the binding a test environment lacks.
    Object.defineProperty(state, "container", { value: { running: true }, configurable: true });

    Object.assign(instance, {
      container: () => {
        counts.starts++;

        return Effect.void;
      },
      execute: (command: string) => {
        executed.push(command);

        return Effect.sync(() => ({
          stdout: command.startsWith("python3 -I -c") ? inventory : "",
          stderr: "",
          exitCode: 0,
        }));
      },
      installDependencies: () => Effect.succeed(undefined),
    });
  });

  return { executed, counts };
}

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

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

  const session = await (
    await call("/sessions", "POST", {
      model: "claude-haiku-5-5",
      workspace: { repository: "rozenmd/dolly", ref: "main" },
    })
  ).json<{ id: string }>();

  await call(`/sessions/${session.id}/messages`, "POST", {
    content: "Work on dolly",
    requestId: crypto.randomUUID(),
  });
  await expect.poll(() => system, { timeout: 4000 }).toContain("repository-skills");

  expect(system).toContain("Skill inventory unavailable");
  expect(system).toContain("no running, prepared checkout yet");
  expect(system).toContain("no evidence the repository has no skills");
  expect(system).toContain("workspace checkout for rozenmd/dolly");
  expect(system).toContain(".agents/skills");
  // In words, not only the bare status field the section used to render.
  expect(system).not.toContain('\\"status\\":\\"unavailable\\"');
});

it("reads the inventory only from a prepared, running checkout and never starts one", async () => {
  const id = crypto.randomUUID();
  const sandbox = await stubSandbox(id);

  await runInDurableObject(env.SANDBOX.getByName(id), async (instance) => {
    expect(await instance.skills()).toEqual({ status: "unavailable" });
    expect(sandbox.executed).toEqual([]);

    Object.assign(instance, { prepared: true });
    expect(await instance.skills()).toEqual({ status: "ready", inventory });
    expect(sandbox.executed).toHaveLength(1);
    expect(sandbox.executed[0]).toContain("python3 -I -c");

    // A container restart clears it, as src/sandbox.ts does before the next checkout.
    Object.assign(instance, { prepared: false });
    expect(await instance.skills()).toEqual({ status: "unavailable" });
  });

  expect(sandbox.counts.starts).toBe(0);
});

/**
 * A Codex-style answer, and a call to the sandbox shell tool: the first repository tool call is
 * what prepares a session's checkout, so its result drives the next model request.
 */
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

it("lists the skills on the next request once the checkout holds them", async () => {
  let ready = false;

  // The inventory seam: what src/sandbox.ts answers while its checkout is (not yet) prepared.
  vi.spyOn(Sandbox.prototype, "skills").mockImplementation(async () =>
    ready ? { status: "ready" as const, inventory } : { status: "unavailable" as const },
  );

  const bodies: string[] = [];

  const responses = [
    () => {
      // The first repository tool call is what prepares the checkout; it lands mid-turn.
      ready = true;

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

  const session = await (
    await call("/sessions", "POST", {
      workspace: { repository: "rozenmd/dolly", ref: "main" },
    })
  ).json<{ id: string }>();

  const sent = await call(`/sessions/${session.id}/messages`, "POST", {
    content: "Start",
    requestId: crypto.randomUUID(),
  });

  expect(sent.status).toBe(202);

  await expect.poll(() => bodies.length, { timeout: 10_000 }).toBe(2);

  // The first request came before the checkout held the inventory, and says so in words.
  expect(bodies[0]).toContain("Skill inventory unavailable");
  expect(bodies[0]).not.toContain(".agents/skills/verify/SKILL.md");

  // The request after it lists the inventory, with no other prompt built by hand.
  expect(bodies[1]).toContain('\\"status\\":\\"ready\\"');
  expect(bodies[1]).toContain(".agents/skills/verify/SKILL.md");
});
