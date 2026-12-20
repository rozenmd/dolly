import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ConversationWorkspace } from "../src/workspace";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { headers, signIn } from "./session";
import type { ConversationId } from "@earendil-works/pi-durable";
import { sessionMetadataKey, type SessionMetadata } from "../src/model-defaults";
import { ProposalPreview, SavedSession, type ProposalDecision } from "../src/session-contracts";
import type { Revision } from "../src/instructions";
import type { ScopeOperation, SelfQueryRequest } from "../src/self-query";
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

  const user = request.input.findLastIndex(
    Schema.is(Schema.Struct({ role: Schema.Literal("user") })),
  );

  return request.input
    .slice(user + 1)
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
  expect(await saved.json()).toEqual({ scopeDescription: scope, scopeChange: null });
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

type ScopeCall = { action: "scope"; session: string; scope: ScopeOperation };

type SendCall = { id: string; message: string };

function call(name: string, input: ScopeCall | SendCall | SelfQueryRequest) {
  return () =>
    sse({
      type: "function_call",
      id: `fc_${name}`,
      call_id: `call_${crypto.randomUUID()}`,
      name,
      arguments: JSON.stringify(input),
    });
}

const scopeCall = (input: Omit<ScopeCall, "action">) =>
  call("dolly", { action: "scope", ...input });

const chiefSession = async () =>
  (await runInDurableObject(owner(), (agent) => agent["ensureChief"]()))!;

type TestPost =
  | { content: string; requestId: string; at?: string }
  | { name: string; prompt: string }
  | { requestId: string };

const post = (path: string, body: TestPost) =>
  SELF.fetch(`https://worker/api${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

const transcript = async (id: string) =>
  (await SELF.fetch(`https://worker/api/sessions/${id}`, { headers })).text();

type Preview = typeof ProposalPreview.Type;

const proposalRequest = (
  id: string,
  proposal: typeof ProposalDecision.Type,
  requestHeaders: HeadersInit = headers,
) =>
  SELF.fetch(`https://worker/api/sessions/${id}`, {
    method: "PUT",
    headers: requestHeaders,
    body: JSON.stringify({ proposal }),
  });

async function preview(id: string, kind: Preview["kind"] = "scope") {
  const response = await proposalRequest(id, { action: "read", kind });

  expect(response.status).toBe(200);

  return (await response.json<{ proposal: Preview | null }>()).proposal;
}

function decide(
  id: string,
  pending: Preview,
  action: "apply" | "dismiss" = "apply",
  requestHeaders: HeadersInit = headers,
) {
  const { id: proposalId, kind, text } = pending;

  return proposalRequest(id, { action, kind, id: proposalId, text }, requestHeaders);
}

async function toolTurn(id: string, invoke: () => Response) {
  const bodies = mockModel([invoke, () => answer("Tool finished")]);

  await send(id, `Synthetic proposal test ${crypto.randomUUID()}`);
  await expect.poll(() => bodies.length).toBe(2);

  return lastToolOutput(bodies[1]!) ?? "";
}

it.each([false, true])(
  "applies scope only after owner review (session objects: %s)",
  async (remote) => {
    await owner().setSessionObjects(false, undefined, { orchestrator: remote, chief: remote });
    const initial = "Maintain synthetic examples";
    const target = (await create({ orchestrator: true, scopeDescription: initial })).id;
    const chief = (await chiefSession()).session;

    const propose = (text: string, mode: "replace" | "append" = "replace", id = target) =>
      scopeCall({ session: id, scope: { operation: "update", mode, text } });

    const read = scopeCall({ session: target, scope: { operation: "read", kind: null } });

    expect(await toolTurn(chief, propose("Maintain fixtures TOKEN=example"))).toContain(
      "Pending the owner's Apply",
    );

    const first = (await preview(target))!;

    const requests = mockModel();

    expect(first).toMatchObject({
      current: initial,
      text: "Maintain fixtures TOKEN=[redacted]",
      proposedBy: chief,
    });
    await send(target, "Check the current prompt");
    await expect.poll(() => requests[0]).toContain(initial);
    expect(requests[0]).not.toContain(first.text);
    await expect.poll(() => row(target)).toMatchObject({ scopeDescription: initial });

    const inList = await toolTurn(
      chief,
      call("dolly", { action: "list_sessions", orchestrator: true }),
    );

    expect(inList).toContain(initial);
    expect(inList).not.toContain(first.text);
    expect(await toolTurn(chief, propose("and synthetic docs", "append"))).toContain(
      "next model request",
    );

    const pending = (await preview(target))!;

    expect(pending.text).toBe(`${initial} and synthetic docs`);
    expect((await decide(target, first)).status).toBe(409);
    expect((await decide(target, { ...pending, text: "Altered" })).status).toBe(409);
    expect((await decide(target, pending, "apply", {})).status).toBe(401);
    expect((await decide(target, pending, "dismiss", {})).status).toBe(401);
    expect(
      (await decide(target, pending, "apply", { ...headers, Origin: "https://other.example" }))
        .status,
    ).toBe(403);
    expect(
      (await decide(target, pending, "dismiss", { ...headers, Origin: "https://other.example" }))
        .status,
    ).toBe(403);
    expect((await decide(target, pending)).status).toBe(200);
    expect(await preview(target)).toBeNull();
    await expect.poll(() => row(target)).toMatchObject({ scopeDescription: pending.text });

    const changed = mockModel();

    await send(target, "Check the prompt after apply");
    await expect.poll(() => changed[0]).toContain(pending.text);

    const change = (await row(target))?.scopeChange;

    expect(change).toMatchObject({ previous: initial, updatedBy: chief });

    const restored = await SELF.fetch(`https://worker/api/sessions/${target}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ restoreScopeAt: change!.updatedAt }),
    });

    expect(restored.status).toBe(200);
    await expect.poll(() => row(target)).toMatchObject({ scopeDescription: initial });
    expect(await toolTurn(chief, read)).toContain('"status":"applied"');
    expect(await toolTurn(chief, propose("a".repeat(235), "append"))).toContain("240 characters");
    expect(await toolTurn(chief, propose("Discard this"))).toContain("Pending");
    expect((await decide(target, (await preview(target))!, "dismiss")).status).toBe(200);
    expect(await toolTurn(chief, read)).toContain('"status":"dismissed"');
    expect(await preview(target)).toBeNull();
    expect(await toolTurn(chief, propose("Chief routing scope", "replace", chief))).toContain(
      "Pending",
    );
    expect((await decide(chief, (await preview(chief))!)).status).toBe(200);

    const ordinary = (await create({})).id;
    const otherList = await toolTurn(ordinary, call("dolly", { action: "list_sessions" }));

    expect(otherList).toContain(initial);
    expect(otherList).not.toContain("Chief routing scope");
    expect(await toolTurn(ordinary, propose("Synthetic replacement"))).toContain("Only the chief");
    expect(await toolTurn(chief, propose("Invalid target", "replace", ordinary))).toContain(
      "Only orchestrators and the chief",
    );
  },
);

it("refuses proposals from a read-only chief", async () => {
  const target = (await create({ orchestrator: true, scopeDescription: "Original" })).id;
  const chief = await chiefSession();

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const doc = await tx.doc(ConversationWorkspace, chief.conversation!);

      doc.readOnly = true;
    }, BACKGROUND_CONTEXT);
  });

  const attempt = scopeCall({
    session: target,
    scope: { operation: "update", mode: "replace", text: "Synthetic replacement" },
  });

  expect(await toolTurn(chief.session, attempt)).toContain(
    "Only the chief in its writable web session",
  );
  expect(await preview(target)).toBeNull();
});

it("does not let spawned workers or automation runs use chief scope", async () => {
  const target = (await create({ orchestrator: true, scopeDescription: "Synthetic examples" })).id;
  const chief = (await chiefSession()).session;
  const text = "Replace synthetic examples";

  const attempt = scopeCall({
    session: target,
    scope: { operation: "update", mode: "replace", text },
  });

  mockModel([attempt, answer, attempt, answer]);

  const spawned = await post(`/sessions/${chief}/children`, {
    content: text,
    requestId: crypto.randomUUID(),
  });

  expect(spawned.status).toBe(202);
  const worker = (await spawned.json<{ id: string }>()).id;
  await expect
    .poll(() => transcript(worker))
    .toContain("Only the chief in its writable web session");

  const created = await post("/automations", { name: "Synthetic automation", prompt: text });
  expect(created.status).toBe(201);
  const automation = (await created.json<{ id: string }>()).id;
  const run = await post(`/automations/${automation}/run`, { requestId: crypto.randomUUID() });
  expect(run.status).toBe(202);
  const session = (await run.json<{ sessionId: string }>()).sessionId;
  await expect
    .poll(() => transcript(session))
    .toContain("Only the chief in its writable web session");
  expect(await row(target)).toMatchObject({ scopeDescription: "Synthetic examples" });
});

it("keeps scope records readable through the previous metadata and row contracts", async () => {
  const id = (await create({ orchestrator: true, scopeDescription: "Before" })).id;
  const chief = await chiefSession();
  const text = "After";
  mockModel([
    scopeCall({ session: id, scope: { operation: "update", mode: "replace", text } }),
    answer,
  ]);
  await send(chief.session, `Replace the standing scope with ${text}`);
  await expect.poll(() => preview(id)).toMatchObject({ text });

  const LegacyScopeMetadata = Schema.Struct({
    orchestrator: Schema.Boolean,
    scopeDescription: Schema.String,
  });

  await runInDurableObject(owner(), async (_, state) => {
    const conversation = (await state.storage.get<ConversationId>(`session:${id}`))!;
    const record = await state.storage.get(sessionMetadataKey(conversation));

    expect(record).toMatchObject({ standingProposals: { scope: { text } } });
    expect(Schema.decodeUnknownSync(LegacyScopeMetadata)(record)).toEqual({
      orchestrator: true,
      scopeDescription: "Before",
    });
  });
  const { scopeChange: _newField, ...legacyFields } = SavedSession.fields;
  const decoded = Schema.decodeUnknownSync(Schema.Struct(legacyFields))(await row(id));
  expect(decoded).toMatchObject({ orchestrator: true, scopeDescription: "Before" });
  expect(decoded).not.toHaveProperty("scopeChange");
});

it("refuses to restore an audit entry left stale by an older Worker's owner edit", async () => {
  const id = (await create({ orchestrator: true, scopeDescription: "Before" })).id;
  const chief = await chiefSession();
  const text = "After";
  const attempt = scopeCall({ session: id, scope: { operation: "update", mode: "replace", text } });
  const bodies = mockModel([attempt, answer, attempt, answer]);

  await send(chief.session, `Replace the scope with ${text}`);
  await expect.poll(() => bodies.length).toBe(2);
  expect((await decide(id, (await preview(id))!)).status).toBe(200);

  const audit = (await row(id))?.scopeChange;

  expect(audit).toMatchObject({ previous: "Before", updatedBy: chief.session });
  await send(chief.session, `Replace the scope with ${text}`);
  await expect.poll(() => bodies.length).toBe(4);
  expect(lastToolOutput(bodies[3]!)).toContain("Nothing changed");
  expect((await row(id))?.scopeChange).toEqual(audit);

  await runInDurableObject(owner(), async (_, state) => {
    const conversation = (await state.storage.get<ConversationId>(`session:${id}`))!;
    const key = sessionMetadataKey(conversation);
    const metadata = await state.storage.get<SessionMetadata>(key);

    await state.storage.put(key, { ...metadata, scopeDescription: "Newer owner edit" });
  });

  const restored = await SELF.fetch(`https://worker/api/sessions/${id}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ restoreScopeAt: audit!.updatedAt }),
  });

  expect(restored.status).toBe(409);

  const saved = await SELF.fetch(`https://worker/api/sessions/${id}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ scopeDescription: "Newer owner edit" }),
  });

  expect(await saved.json()).toEqual({ scopeDescription: "Newer owner edit", scopeChange: null });
});

it.each([false, true])(
  "applies AGENTS through revision history without exposing it (session objects: %s)",
  async (remote) => {
    await owner().setSessionObjects(false, undefined, { orchestrator: remote, chief: remote });
    const id = (await create({ orchestrator: true, scopeDescription: "Fixtures" })).id;
    const chief = (await chiefSession()).session;
    const other = (await create({})).id;
    const path = `https://worker/api/instructions/orchestrator:${id}/AGENTS`;
    const marker = "SyntheticPrivateNeedle";
    const original = `# ${marker}\n\nOwner formatting is preserved.  \n`;
    const section = "## New examples\n\nKeep examples tiny.";

    const head = async () =>
      (await (await SELF.fetch(path, { headers })).json<{ head: Revision }>()).head;

    const save = async (base: string | null, text: string) => {
      const response = await SELF.fetch(path, {
        method: "PUT",
        headers,
        body: JSON.stringify({ base, text, reason: "Synthetic edit" }),
      });

      expect(response.status).toBe(200);

      return (await response.json<{ head: Revision }>()).head;
    };

    const initial = await save(null, original);
    const read = scopeCall({ session: id, scope: { operation: "read", kind: "instructions" } });

    const propose = (text: string, mode: "append" | "replace" = "append") =>
      scopeCall({ session: id, scope: { operation: "update", kind: "instructions", mode, text } });

    const output = await toolTurn(chief, read);

    expect(JSON.parse(output)).toMatchObject({
      revisionId: initial.revisionId,
      exists: true,
      bytes: new TextEncoder().encode(original).byteLength,
    });
    expect(output).not.toContain(marker);
    expect(await toolTurn(other, read)).toContain("Only the chief");
    expect(await toolTurn(other, propose(section))).toContain("Only the chief");
    expect(await toolTurn(chief, propose(section, "replace"))).toContain("only propose appending");
    expect(await toolTurn(chief, propose("ü".repeat(4096)))).toContain("8192 UTF-8 bytes");

    const scope = scopeCall({
      session: id,
      scope: { operation: "update", mode: "replace", text: "Pending scope change" },
    });

    expect(await toolTurn(chief, scope)).toContain("Pending");
    expect(await preview(id)).toMatchObject({ text: "Pending scope change" });

    const separate = await toolTurn(chief, propose("## A discarded proposal"));

    expect(separate).toContain("Pending");
    expect(separate).not.toContain("replacedProposal");
    expect(await preview(id)).toMatchObject({ text: "Pending scope change" });

    const discarded = (await preview(id, "instructions"))!;

    expect(JSON.parse(await toolTurn(chief, propose(section)))).toMatchObject({
      replacedProposal: { kind: "instructions" },
    });
    expect(await toolTurn(chief, propose(section))).toContain("Nothing changed");

    const pending = (await preview(id, "instructions"))!;

    expect(pending.current).toBe(original);
    expect(pending.text).toBe(`${original}\n\n${section}`);
    expect((await head()).text).toBe(original);
    expect((await decide(id, discarded)).status).toBe(409);
    expect((await decide(id, pending, "apply", {})).status).toBe(401);
    expect(
      (await decide(id, pending, "dismiss", { ...headers, Origin: "https://other.example" }))
        .status,
    ).toBe(403);

    const newer = await save(initial.revisionId, `${original}Owner edit\n`);

    expect((await decide(id, pending)).status).toBe(409);
    expect((await head()).revisionId).toBe(newer.revisionId);
    expect((await decide(id, pending, "dismiss")).status).toBe(200);
    expect(await preview(id, "instructions")).toBeNull();
    expect(await toolTurn(chief, propose(section))).toContain("Pending");
    expect((await decide(id, (await preview(id, "instructions"))!)).status).toBe(200);

    const applied = await head();

    expect(applied).toMatchObject({
      text: `${newer.text}\n\n${section}`,
      parentRevision: newer.revisionId,
      actor: { kind: "agent", session: chief },
    });
    expect(await preview(id, "instructions")).toBeNull();

    const restored = await SELF.fetch(`${path}/restore`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        base: applied.revisionId,
        revision: newer.revisionId,
        reason: "Restore fixture",
      }),
    });

    expect(restored.status).toBe(200);
    expect((await head()).text).toBe(newer.text);

    const full = await toolTurn(
      other,
      call("dolly", { action: "read_session", session: chief, full: true, limit: 50 }),
    );

    const found = await toolTurn(
      other,
      call("dolly", { action: "search_sessions", session: chief, query: marker }),
    );

    const listed = await toolTurn(other, call("dolly", { action: "list_sessions" }));

    expect(full).toContain("proposal");
    expect(full).not.toContain(marker);
    expect(found).toContain('"hits":[]');
    expect(listed).toContain("Fixtures");
    expect(listed).not.toContain(marker);
  },
);

it("rejects an append that would redact the existing scope prefix", async () => {
  const opening = "Synthetic example: -----BEGIN RSA PRIVATE";
  const id = (await create({ orchestrator: true, scopeDescription: opening })).id;
  const chief = (await chiefSession()).session;

  const attempt = scopeCall({
    session: id,
    scope: {
      kind: "scope",
      operation: "update",
      mode: "append",
      text: "KEY----- illustrative marker",
    },
  });

  expect(await toolTurn(chief, attempt)).toContain("Propose a replacement instead");
  expect(await preview(id)).toBeNull();
  expect(await row(id)).toMatchObject({ scopeDescription: opening });
});

it("invalidates a pending scope on owner save or restore, even if the value later matches", async () => {
  const id = (await create({ orchestrator: true, scopeDescription: "Original" })).id;
  const chief = (await chiefSession()).session;

  const propose = (text: string) =>
    scopeCall({ session: id, scope: { operation: "update", mode: "replace", text } });

  expect(await toolTurn(chief, propose("Proposal"))).toContain("Pending");

  const stale = (await preview(id))!;

  expect((await update(id, "Owner edit")).status).toBe(200);
  expect((await decide(id, stale)).status).toBe(409);
  expect((await update(id, "Original")).status).toBe(200);
  expect((await decide(id, stale)).status).toBe(409);
  expect(await toolTurn(chief, propose("Applied"))).toContain("Pending");
  expect((await decide(id, (await preview(id))!)).status).toBe(200);

  const restored = (await row(id))!.scopeChange!;

  expect(await toolTurn(chief, propose("Discard after restore"))).toContain("Pending");

  const pending = (await preview(id))!;

  const response = await SELF.fetch(`https://worker/api/sessions/${id}`, {
    method: "PUT",
    headers,
    body: JSON.stringify({ restoreScopeAt: restored.updatedAt }),
  });

  expect(response.status).toBe(200);
  expect((await update(id, "Applied")).status).toBe(200);
  expect((await decide(id, pending)).status).toBe(409);
});
