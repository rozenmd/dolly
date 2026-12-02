import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Live, Snapshot } from "../src/transcript";
import { INTERRUPT_NOTE, stripInterruptNote } from "../src/interrupt-message";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { InboxDoc, LiveDoc, type ConversationId } from "@earendil-works/pi-durable";
import { OwnerInputDoc } from "../src/automation-tool";
import { InterruptDoc } from "../src/queue";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { queueInput } from "./queue-input";

/**
 * "Interrupt and send now" through the HTTP API, the Agent Durable Object, Pi and the Sandbox
 * Durable Object: a steer waiting behind a long-running command stops the turn (killing the
 * command), and is answered as the next turn at once; the rest of the queue waits its turn. Only
 * the container process and the model are simulated.
 */

type Script = (stopped: Promise<number>) => Promise<number>;

const SIGUSR1 = 10;

/** A process that exits 0 at once, printing `stdout`. */
function finishedProcess(stdout = "") {
  const stream = (text: string) =>
    new ReadableStream<Uint8Array>({
      start: (controller) => {
        if (text) controller.enqueue(new TextEncoder().encode(text));
        controller.close();
      },
    });

  return {
    stdout: stream(stdout),
    stderr: stream(""),
    exitCode: Promise.resolve(0),
    kill: () => {},
  };
}

/** A container whose commands are scripts that end when they are stopped. */
function fakeContainer(scripts: Record<string, Script>) {
  const kills: { command: string; signal: number }[] = [];

  return {
    kills,
    running: true,
    // The command travels in DOLLY_COMMAND; argv carries only the fixed wrapper script.
    exec: async (argv: string[], options: { env?: Record<string, string> }) => {
      const command = options.env?.["DOLLY_COMMAND"];

      // The Sandbox's own housekeeping, such as installing the background job supervisor. A
      // background job's status reads as just started (running), so no finish notice arrives.
      if (command === undefined)
        return finishedProcess(argv[3] === "status" ? JSON.stringify({ state: "missing" }) : "");
      const script = scripts[command];

      if (!script) throw new Error(`Unexpected command: ${command}`);

      const stop = Promise.withResolvers<number>();
      const exitCode = script(stop.promise);

      // The streams end when the process does.
      const output = () =>
        new ReadableStream<Uint8Array>({
          start: (controller) =>
            void exitCode.then(() => {
              // A stopped process's streams may be cancelled already.
              try {
                controller.close();
              } catch {}
            }),
        });

      return {
        stdout: output(),
        stderr: output(),
        exitCode,
        kill: (signal: number) => {
          kills.push({ command, signal });

          // SIGUSR1 tells the job supervisor to keep the command running in the background.
          if (signal !== SIGUSR1) stop.resolve(signal);
        },
      };
    },
  };
}

/** A Codex response: a shell call, or an answer. */
function codex(index: number, reply: { command: string } | { text: string }) {
  const item =
    "command" in reply
      ? {
          type: "function_call",
          id: `fc_${index}`,
          call_id: `call_${index}`,
          name: "shell",
          arguments: JSON.stringify({ command: reply.command }),
        }
      : {
          type: "message",
          id: `msg_${index}`,
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: reply.text, annotations: [] }],
        };

  const events = [
    { type: "response.created", response: { id: `resp_${index}`, status: "in_progress" } },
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
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

type Body = Readonly<Record<string, string | boolean>>;

function post(path: string, body?: Body) {
  const init: RequestInit = { method: "POST", headers };

  if (body) init.body = JSON.stringify(body);

  return SELF.fetch(`https://worker${path}`, init);
}

async function snapshot(id: string) {
  const raw = await (await SELF.fetch(`https://worker/api/sessions/${id}`, { headers })).text();

  return Schema.decodeUnknownSync(Snapshot)(JSON.parse(raw));
}

const liveRun = async (id: string) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(Live)((await snapshot(id)).docs["pi.live"]));

const userTexts = async (id: string) =>
  (await snapshot(id)).entries
    .flatMap((entry) => entry.model ?? [])
    .filter((message) => message.role === "user")
    .map((message) =>
      Schema.is(Schema.String)(message.content)
        ? message.content
        : message.content.map((block) => block.text ?? "").join("\n\n"),
    );

/** Tool failures the Agent counted for session `id`. */
const toolPapercuts = (id: string) =>
  runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const conversationId = await state.storage.get<ConversationId>(`session:${id}`);

    return state.storage.sql
      .exec<{ source: string; message: string }>(
        "SELECT source, message FROM app_tool_failures WHERE conversation_id = ?",
        String(conversationId),
      )
      .toArray();
  });

const queued = async (id: string) =>
  Schema.decodeUnknownSync(Schema.Struct({ items: Schema.Array(Schema.Unknown) }))(
    (await snapshot(id)).docs["pi.inbox"] ?? { items: [] },
  ).items.length;

/** Send the owner's message from the composer; `steer` is what an older web app sent. */
async function send(id: string, content: string, steer?: boolean) {
  const path = `/api/sessions/${id}/messages`;
  const requestId = crypto.randomUUID();

  const sent = await (steer === undefined
    ? post(path, { content, requestId })
    : post(path, { content, requestId, steer }));

  expect(sent.status).toBe(202);

  return (await sent.json<{ submissionId: number }>()).submissionId;
}

/**
 * A session whose model calls shell `serve` (which runs until stopped), then answers, or makes
 * request `index`'s reply from `later` when given.
 */
async function start(
  scripts: Record<string, Script> = {},
  later?: (index: number) => { command: string } | { text: string },
) {
  const created = await (await post("/api/sessions")).json<{ id: string }>();

  const conversation = await runInDurableObject(env.AGENT.getByName("owner"), (_, state) =>
    state.storage.get(`session:${created.id}`),
  );

  const container = fakeContainer({
    serve: async (stopped) => 128 + (await stopped),
    ...scripts,
  });

  await runInDurableObject(env.SANDBOX.getByName(String(conversation)), async (instance) => {
    Object.assign(instance, {
      container: () => Effect.succeed(container),
      liveContainer: () => container,
    });
  });

  const requests: string[] = [];
  mockFetch(async (url, init) => {
    expect(String(url)).toContain("api.openai.com");
    const index = requests.push(await new Response(init?.body).text()) - 1;

    return codex(
      index,
      index === 0 ? { command: "serve" } : (later?.(index) ?? { text: `Answer ${index}` }),
    );
  });

  await send(created.id, "Start the server");

  // The command is running: the turn sits in its tool call.
  await expect
    .poll(async () => (await liveRun(created.id))?.tools?.length ?? 0, { timeout: 15_000 })
    .toBe(1);

  return { id: created.id, container, requests };
}

beforeEach(async () => {
  await reset();
  await signIn();
  const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;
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
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it(
  "stops the running command and answers the interrupting message next, leaving the queue",
  { timeout: 45_000 },
  async () => {
    const { id, container, requests } = await start();

    // Queued as an older web app queued the owner's messages.
    const later = await queueInput(id, "Then run the tests", "followUp", true);
    const first = await queueInput(id, "Back up the database", "followUp", true);
    const steer = await queueInput(id, "Actually, use port 3000", "steer", true);
    const other = await queueInput(id, "Also check the logs", "steer", true);

    // The owner moved the backup ahead of the tests.
    const reordered = await SELF.fetch(`https://worker/api/sessions/${id}/queue`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ order: [first, later] }),
    });

    expect(reordered.status).toBe(200);
    expect((await post(`/api/sessions/${id}/queue/${steer}/interrupt`)).status).toBe(202);

    // The command was killed rather than waited out, and the interrupting message went first.
    expect(container.kills).toEqual([{ command: "serve", signal: 15 }]);
    await expect.poll(() => requests.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
    expect(requests[1]).toContain("Actually, use port 3000");
    expect(requests[1]).toContain(INTERRUPT_NOTE.slice(0, 60));
    expect(requests[1]).not.toContain("Then run the tests");
    expect(requests[1]).not.toContain("Back up the database");
    expect(requests[1]).not.toContain("Also check the logs");

    // The rest of the queue stayed queued in the owner's order, the other steer as a follow-up,
    // and ran after it.
    await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(5);
    await expect.poll(() => queued(id)).toBe(0);
    expect(requests[2]).toContain("Back up the database");
    expect(requests[3]).toContain("Then run the tests");
    expect(requests[4]).toContain("Also check the logs");

    const texts = await userTexts(id);
    expect(texts.map(stripInterruptNote)).toEqual([
      "Start the server",
      "Actually, use port 3000",
      "Back up the database",
      "Then run the tests",
      "Also check the logs",
    ]);
    // The note rides only the interrupting message, and the web app strips it.
    expect(texts[1]).toContain(INTERRUPT_NOTE);
    expect(stripInterruptNote(texts[1]!)).not.toContain("Delivery note");

    // The interrupting message is still the owner's own, as the one it replaced was: a new
    // submission joins the owner's inputs.
    const owner = await runInDurableObject(
      env.AGENT.getByName("owner"),
      async (instance, state) => {
        const conversationId = (await state.storage.get<ConversationId>(`session:${id}`))!;

        return await instance["harness"].snapshot(
          OwnerInputDoc,
          conversationId,
          BACKGROUND_CONTEXT,
        );
      },
    );

    const submissions = owner?.submissions ?? [];
    expect(submissions).toEqual(expect.arrayContaining([later, first, steer, other]));
    expect(submissions).toHaveLength(6);
    expect(Math.max(...submissions)).toBeGreaterThan(other);

    // The command the interrupt killed is not a tool failure.
    expect(await toolPapercuts(id)).toEqual([]);
  },
);

it(
  "steers the owner's message into the turn mid-command, moving the command to the background",
  { timeout: 45_000 },
  async () => {
    const { id, container, requests } = await start();

    // An older web app set to queue sends steer: false; it steers all the same.
    await send(id, "Actually, use port 3000", false);

    // The command moved to the background rather than holding the step boundary, and was not
    // stopped: its supervisor got SIGUSR1, not TERM.
    await expect.poll(() => requests.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
    expect(container.kills).toEqual([{ command: "serve", signal: SIGUSR1 }]);

    // The same turn went on: the call returned its background job, and the message joined it.
    expect(requests[1]).toContain("Actually, use port 3000");
    expect(requests[1]).toContain("moved to the background to let you read it now");
    expect(requests[1]).toMatch(/job-[0-9a-f]+/);
    expect(requests[1]).not.toContain("was aborted");
    expect(requests[1]).not.toContain(INTERRUPT_NOTE.slice(0, 60));

    expect(await userTexts(id)).toEqual(["Start the server", "Actually, use port 3000"]);
    await expect.poll(() => queued(id)).toBe(0);
    expect(await toolPapercuts(id)).toEqual([]);
  },
);

it(
  "steers the owner's message ahead of queued follow-ups, which run after it",
  { timeout: 45_000 },
  async () => {
    const { id, requests } = await start();

    // A scheduled prompt and a CI wake queued behind the running turn.
    await queueInput(id, "Scheduled: back up the database", "followUp");
    await queueInput(id, "CI: checks passed", "followUp");
    await send(id, "Actually, use port 3000");

    await expect.poll(() => requests.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
    expect(requests[1]).toContain("Actually, use port 3000");
    expect(requests[1]).not.toContain("back up the database");
    expect(requests[1]).not.toContain("checks passed");

    // The follow-ups keep their order and run after it.
    await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(4);
    await expect.poll(() => queued(id)).toBe(0);
    expect(requests[2]).toContain("Scheduled: back up the database");
    expect(requests[3]).toContain("CI: checks passed");
  },
);

it(
  "steers each message sent while the agent works into the turn, in order, ahead of follow-ups",
  { timeout: 45_000 },
  async () => {
    // The first message's turn runs a long command too, so the second must move it as well.
    const { id, container } = await start({}, (index) =>
      index === 1 ? { command: "serve" } : { text: `Answer ${index}` },
    );

    await send(id, "Actually, use port 3000");
    await expect
      .poll(async () => (await liveRun(id))?.tools?.length ?? 0, { timeout: 15_000 })
      .toBe(1);
    await expect.poll(() => container.kills.length, { timeout: 15_000 }).toBe(1);
    await queueInput(id, "Scheduled: back up the database", "followUp");
    await send(id, "And bind 0.0.0.0");

    await expect
      .poll(() => userTexts(id), { timeout: 15_000 })
      .toEqual([
        "Start the server",
        "Actually, use port 3000",
        "And bind 0.0.0.0",
        "Scheduled: back up the database",
      ]);
    await expect.poll(() => queued(id), { timeout: 15_000 }).toBe(0);

    // Neither command was stopped: both moved to the background.
    expect(container.kills).toEqual([
      { command: "serve", signal: SIGUSR1 },
      { command: "serve", signal: SIGUSR1 },
    ]);
  },
);

it(
  "steers two messages sent at the same moment into the same step, ahead of queued follow-ups",
  { timeout: 45_000 },
  async () => {
    const { id, container, requests } = await start();

    await queueInput(id, "Scheduled: back up the database", "followUp");
    await Promise.all([send(id, "Use port 3000"), send(id, "Bind 0.0.0.0")]);

    await expect.poll(() => requests.length, { timeout: 15_000 }).toBeGreaterThanOrEqual(2);
    expect(requests[1]).toContain("Use port 3000");
    expect(requests[1]).toContain("Bind 0.0.0.0");
    expect(requests[1]).not.toContain("back up the database");

    await expect
      .poll(async () => (await userTexts(id)).at(-1), { timeout: 15_000 })
      .toBe("Scheduled: back up the database");
    expect(container.kills).toEqual([{ command: "serve", signal: SIGUSR1 }]);
  },
);

it(
  "still logs a failure of the run that replaced the interrupted one",
  { timeout: 45_000 },
  async () => {
    // The interrupting message's own turn runs a command that kills itself (exit 143).
    const { id, requests } = await start({ selfkill: async () => 143 }, (index) =>
      index === 1 ? { command: "selfkill" } : { text: `Answer ${index}` },
    );

    const steer = await queueInput(id, "Actually, restart it", "steer", true);
    expect((await post(`/api/sessions/${id}/queue/${steer}/interrupt`)).status).toBe(202);
    await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(3);

    // The interrupted `serve` is not logged; the replacement's own exit 143 is.
    await expect
      .poll(async () => (await toolPapercuts(id)).map((row) => JSON.parse(row.message)), {
        timeout: 15_000,
      })
      .toEqual([{ exitCode: 143, command: "selfkill" }]);
  },
);

it(
  "refuses to interrupt with a message that is no longer queued",
  { timeout: 45_000 },
  async () => {
    const { id, requests } = await start();
    const steer = await queueInput(id, "Actually, use port 3000", "steer", true);

    expect((await post(`/api/sessions/${id}/queue/${steer}/interrupt`)).status).toBe(202);
    await expect.poll(() => requests.length, { timeout: 15_000 }).toBe(2);

    // Delivered: it has already interrupted, and can't again.
    const again = await post(`/api/sessions/${id}/queue/${steer}/interrupt`);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: "This message is no longer queued" });
  },
);

it("finishes an interrupt a restart cut short", { timeout: 45_000 }, async () => {
  const { id, requests } = await start();
  const steer = await queueInput(id, "Actually, use port 3000", "steer", true);

  // The process stopped right after taking the message aside, before aborting the turn.
  await runInDurableObject(env.AGENT.getByName("owner"), async (instance, state) => {
    const conversationId = (await state.storage.get<ConversationId>(`session:${id}`))!;

    await state.storage.put(`interrupt:${conversationId}`, true);
    await instance["harness"].commit(async (tx) => {
      const inbox = await tx.doc(InboxDoc, conversationId);
      const live = await tx.doc(LiveDoc, conversationId);
      const pending = await tx.doc(InterruptDoc, conversationId);

      pending.item = inbox.items.splice(0, 1)[0];
      pending.run = { task: live.run!.taskId };
    }, BACKGROUND_CONTEXT);
  });
  expect(await queued(id)).toBe(0);

  await abortAllDurableObjects();

  // Waking up (here on a read; an alarm in production) finishes it: the message is answered next.
  await expect
    .poll(async () => (await snapshot(id)) && requests.length, { timeout: 20_000 })
    .toBeGreaterThanOrEqual(2);
  const answered = requests.findIndex((request) => request.includes("Actually, use port 3000"));
  expect(answered).toBeGreaterThan(0);
  expect(requests[answered]).toContain(INTERRUPT_NOTE.slice(0, 60));
  await expect.poll(async () => (await liveRun(id))?.run, { timeout: 15_000 }).toBeUndefined();
  expect(steer).toBeGreaterThan(0);
  // Neither the restart nor the interrupt it finished left a tool failure behind.
  expect(await toolPapercuts(id)).toEqual([]);

  const marked = await runInDurableObject(env.AGENT.getByName("owner"), (_, state) =>
    state.storage.list({ prefix: "interrupt:" }),
  );

  expect(marked.size).toBe(0);
});

it("leaves a running turn alone when a restart finds no interrupt pending", async () => {
  const { id, container, requests } = await start();

  // The process stopped after marking the conversation, before taking the message aside (or
  // after the delivery commit, before clearing the marker).
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const conversationId = (await state.storage.get<ConversationId>(`session:${id}`))!;

    await state.storage.put(`interrupt:${conversationId}`, true);
  });
  const queuedId = await queueInput(id, "Then run the tests", "followUp", true);

  await abortAllDurableObjects();

  // Waking clears the marker without aborting anything: the queued message is not withdrawn
  // (as a conversation abort would), and runs once the turn ends, with no interrupt note.
  await expect
    .poll(
      async () =>
        (await snapshot(id)) && requests.some((request) => request.includes("Then run the tests")),
      { timeout: 20_000 },
    )
    .toBe(true);
  expect(requests.some((request) => request.includes(INTERRUPT_NOTE.slice(0, 60)))).toBe(false);
  expect(container.kills).toEqual([]);

  const marked = await runInDurableObject(env.AGENT.getByName("owner"), (_, state) =>
    state.storage.list({ prefix: "interrupt:" }),
  );

  expect(marked.size).toBe(0);
  expect(queuedId).toBeGreaterThan(0);

  // The restart cut the running command off ("may have partially run"): not a tool failure.
  expect(await toolPapercuts(id)).toEqual([]);
});
