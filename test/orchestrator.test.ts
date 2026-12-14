import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { headers, signIn } from "./session";
import type { ConversationId } from "@earendil-works/pi-durable";
import { sessionMetadataKey, type SessionMetadata } from "../src/model-defaults";
import type { SavedSession } from "../src/session-contracts";
import { expectInstructionLayers } from "./instruction-layers";
import { mockFetch } from "./titles";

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
  const ownerRule = "Coordinate maintenance one task at a time.";

  const saved = await SELF.fetch("https://worker/api/instructions/global/AGENTS", {
    method: "PUT",
    headers,
    body: JSON.stringify({ base: null, reason: "Test precedence", text: ownerRule }),
  });

  expect(saved.status).toBe(200);
  const bodies = mockModel();

  await send(id, "Own the public API in api/");
  await expect.poll(() => bodies.length).toBe(1);
  const briefing = bodies[0] ?? "";

  await expectInstructionLayers(
    id,
    briefing,
    "orchestrator",
    "orchestrator-defaults",
    "A request is rarely one job",
  );
  expect(briefing.indexOf("</orchestrator-defaults>")).toBeLessThan(briefing.indexOf(ownerRule));
  expect(briefing.split(ownerRule)).toHaveLength(2);
  expect(briefing).toContain("Never infer standing scope from the first turn");
  expect(briefing).toContain("Work that belongs elsewhere goes back to the owner");

  expect(briefing).toContain("You are an orchestrator");

  expect(briefing).toContain("A request is rarely one job");
  expect(briefing).toContain(
    "split it into every piece that can run at the same time, start together all that can start now, each on its own fresh worker, and start each remaining piece the moment its input exists rather than when the others finish",
  );
  expect(briefing).toContain("the moment its input exists");

  expect(briefing).toContain(
    "For a change, that is the build, its evidence where there is any to gather (screenshots, measurements) and, from the first push, an independent read",
  );
  expect(briefing).toContain("for a diagnosis, one worker per plausible cause");
  expect(briefing).toContain("for research, one worker per source or question");

  expect(briefing).toContain("Use a single worker only when the job can't be split");

  expect(briefing).toContain(
    "Never queue a new job behind a busy worker or hand one a list of jobs",
  );

  expect(briefing).toContain(
    "a failing check or review finding that no live worker owns gets its own worker as soon as it is known",
  );
  expect(briefing).not.toContain("screenshots and an independent read each get their own worker");

  expect(briefing).toContain(
    "when the job can't be split. Start them with spawn_task. Never queue a new job behind a busy worker or hand one a list of jobs",
  );
});

async function create(input: {
  orchestrator?: boolean;
  scopeDescription?: string;
  requestId?: string;
}) {
  const response = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify(input),
  });

  expect(response.status).toBe(201);

  return response.json<{ id: string; scopeDescription?: string }>();
}

async function row(id: string): Promise<SavedSession | undefined> {
  const response = await SELF.fetch("https://worker/api/sessions", { headers });
  expect(response.status).toBe(200);

  return (await response.json<SavedSession[]>()).find((item) => item.id === id);
}

const update = (id: string, scopeDescription: string) =>
  SELF.fetch(`https://worker/api/sessions/${id}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ scopeDescription }),
  });

function lastToolOutput(body: string) {
  const request = Schema.decodeUnknownSync(
    Schema.fromJsonString(Schema.Struct({ input: Schema.Array(Schema.Unknown) })),
  )(body);

  return request.input
    .filter(
      Schema.is(
        Schema.Struct({ type: Schema.Literal("function_call_output"), output: Schema.String }),
      ),
    )
    .at(-1)?.output;
}

it("keeps the first message as compatibility routing data only until the owner sets a scope", async () => {
  const { id } = await create({ orchestrator: true });
  await runInDurableObject(owner(), async (_, state) => {
    const conversation = await state.storage.get<ConversationId>(`session:${id}`);
    const key = sessionMetadataKey(conversation!);

    const { scopeDescription: _newField, ...legacy } =
      (await state.storage.get<SessionMetadata>(key))!;

    await state.storage.put(key, legacy);
  });
  const legacy = "Legacy public API area";
  const scope = "Own payments integrations";

  const listOrchestrators = () =>
    sse({
      type: "function_call",
      id: "list_orchestrators",
      call_id: `call_${crypto.randomUUID()}`,
      name: "dolly",
      arguments: JSON.stringify({ action: "list_sessions", orchestrator: true }),
    });

  const bodies = mockModel([() => answer(), listOrchestrators, () => answer(), listOrchestrators]);

  await send(id, `${legacy}\nFirst task`);
  await expect.poll(() => bodies.length).toBe(1);
  await expect.poll(() => row(id)).toMatchObject({ area: legacy });

  const chief = (
    await (await SELF.fetch("https://worker/api/sessions", { headers })).json<SavedSession[]>()
  ).find((item) => item.chief);

  expect(chief).toBeDefined();

  await send(chief!.id, "List orchestrator routing areas");
  await expect.poll(() => bodies.length).toBe(3);
  expect(bodies[1]).not.toContain(legacy);
  expect(bodies[1]).toContain(
    "Fall back to the legacy first-message `area` only when `scopeDescription` is absent.",
  );
  expect(bodies[2]).toContain(legacy);
  expect(lastToolOutput(bodies[2])).toContain(`"area":"${legacy}"`);

  const saved = await update(id, ` ${scope} `);
  expect(saved.status).toBe(200);
  expect(await saved.json()).toEqual({ scopeDescription: scope });
  await expect.poll(() => row(id)).toMatchObject({ scopeDescription: scope, area: legacy });
  expect((await env.INSTRUCTIONS.list()).objects).toHaveLength(0);

  await send(chief!.id, "List routing areas again");
  await expect.poll(() => bodies.length).toBe(5);

  const toolOutput = lastToolOutput(bodies[4]);

  expect(toolOutput).toContain(`"scopeDescription":"${scope}"`);
  expect(toolOutput).toContain(`"area":"${legacy}"`);

  await send(id, "Next task");
  await expect.poll(() => bodies.length).toBe(6);
  expect(bodies[5]?.split(scope)).toHaveLength(2);
  const fixed = bodies[5]?.split("<orchestrator>")[1]?.split("</orchestrator>")[0];
  expect(fixed).toContain(scope);
  expect(fixed).not.toContain(legacy);
  const transcript = await SELF.fetch(`https://worker/api/sessions/${id}`, { headers });
  expect(await transcript.text()).toContain(legacy);
});

it.each([false, true])(
  "writes and edits an explicit scope in the hosting object (session object: %s)",
  async (remote) => {
    await owner().setSessionObjects(false, undefined, { orchestrator: remote });

    const input = {
      orchestrator: true,
      scopeDescription: "Public API ownership TOKEN=example",
      requestId: "scope-create",
    };

    const { id, scopeDescription } = await create(input);

    expect(scopeDescription).toBe("Public API ownership TOKEN=[redacted]");
    await expect.poll(() => row(id)).toMatchObject({ scopeDescription });

    if (remote)
      expect(await create({ ...input, scopeDescription: "Not the recorded scope" })).toMatchObject({
        id,
        scopeDescription,
      });

    const saved = await update(id, "Customer identity");
    expect(saved.status).toBe(200);
    await expect.poll(() => row(id)).toMatchObject({ scopeDescription: "Customer identity" });
    expect((await row(id))?.area).toBeUndefined();
    expect((await update(id, "\n")).status).toBe(400);
    expect((await update((await create({})).id, "Not a leader")).status).toBe(409);
  },
);
