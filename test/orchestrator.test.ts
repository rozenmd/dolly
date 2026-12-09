import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";

/**
 * An orchestrator is briefed to split one request into the pieces that can run at once and start
 * them together, rather than handing the whole request to one worker or working in sequence.
 */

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

const answer = (text = "Done") =>
  sse({
    type: "message",
    id: "msg_test",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  });

/** Capture every model request body and answer with the given responses, then plain answers. */
function mockModel(responses: (() => Response)[] = []) {
  const bodies: string[] = [];

  mockFetch(async (_, init) => {
    bodies.push(
      new TextDecoder().decode(new Uint8Array(await new Response(init?.body).arrayBuffer())),
    );

    return (responses.shift() ?? answer)();
  });

  return bodies;
}

const owner = () => env.AGENT.getByName("owner");

async function connectChatGPT() {
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });
}

async function send(id: string, content: string) {
  const response = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
  });

  expect(response.status).toBeLessThan(300);
}

beforeEach(async () => {
  await reset();
  await signIn();
  await connectChatGPT();
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("briefs an orchestrator to split a request and start the pieces that can start together", async () => {
  const created = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify({ orchestrator: true }),
  });

  expect(created.status).toBe(201);
  const id = (await created.json<{ id: string }>()).id;
  const bodies = mockModel();

  await send(id, "Own the public API in api/");
  await expect.poll(() => bodies.length).toBe(1);
  const briefing = bodies[0] ?? "";

  expect(briefing).toContain("You are an orchestrator");
  // Split one request into the pieces that can run at the same time: those that can start now
  // start together, and each later piece starts the moment its input exists.
  expect(briefing).toContain("A request is rarely one job");
  expect(briefing).toContain(
    "split it into every piece that can run at the same time, start together all that can start now, each on its own fresh worker, and start each remaining piece the moment its input exists rather than when the others finish",
  );
  expect(briefing).toContain("the moment its input exists");
  // The three shapes a request usually takes.
  expect(briefing).toContain(
    "For a change, that is the build, its evidence where there is any to gather (screenshots, measurements) and, from the first push, an independent read",
  );
  expect(briefing).toContain("for a diagnosis, one worker per plausible cause");
  expect(briefing).toContain("for research, one worker per source or question");
  // A single worker only when the job can't be split.
  expect(briefing).toContain("Use a single worker only when the job can't be split");
  // The existing rule still stands: never queue behind a busy worker or hand over a list of jobs.
  expect(briefing).toContain(
    "Never queue a new job behind a busy worker or hand one a list of jobs",
  );
  // A finding no live worker owns gets its own worker, not a re-run of the evidence sentence.
  expect(briefing).toContain(
    "a failing check or review finding that no live worker owns gets its own worker as soon as it is known",
  );
  expect(briefing).not.toContain("screenshots and an independent read each get their own worker");
  // The instruction is wired into the Delegate bullet, ahead of the queue rule.
  expect(briefing).toContain(
    "when the job can't be split. Start them with spawn_task. Never queue a new job behind a busy worker or hand one a list of jobs",
  );
});
