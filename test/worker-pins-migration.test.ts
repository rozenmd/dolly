import { env } from "cloudflare:workers";
import { SELF, abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { headers, signIn } from "./session";
import { resetStorage } from "./storage";
import { mockFetch } from "./titles";
import { sessionMetadataKey, type SessionMetadata } from "../src/model-defaults";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const Pins = {
  workerModel: "gpt-6.2-astra",
  workerThinkingLevel: "low",
  workerSpeed: "standard",
  workerAutoFallback: true,
} satisfies SessionMetadata;

const Own = {
  workerModel: "gpt-6.2-sol",
  workerThinkingLevel: "high",
  workerSpeed: "fast",
  workerAutoFallback: false,
} satisfies SessionMetadata;

let roots: string[] = [];

beforeEach(async () => {
  await resetStorage();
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
                                                                                                
  mockFetch(async () =>
    Response.json({ error: { message: "Model unavailable" } }, { status: 400 }),
  );
});

afterEach(async () => {
  for (const id of roots)
    await SELF.fetch(`https://worker/api/sessions/${id}/abort`, { method: "POST", headers });
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

async function create(body: SessionMetadata = {}) {
  const response = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });

  expect(response.status).toBe(201);

  const { id } = await response.json<{ id: string }>();

  roots.push(id);

  return id;
}

async function spawn(parent: string, content: string) {
  const response = await SELF.fetch(`https://worker/api/sessions/${parent}/children`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content, requestId: crypto.randomUUID() }),
  });

  expect(response.status).toBe(202);

  return (await response.json<{ id: string }>()).id;
}

async function conversationOf(state: DurableObjectState, id: string) {
  const conversation = await state.storage.get<ConversationId>(`session:${id}`);

  if (conversation !== undefined) return conversation;

  // SAFETY: only sessions the owner created have a UUID alias; a spawned child's public ID is the
  // decimal form of its ConversationId, as Coordination.spawn and the children routes use it.
  return Number(id) as ConversationId;
}

function metadataOf(id: string) {
  return runInDurableObject(env.AGENT.getByName("owner"), async (_, state) =>
    state.storage.get<SessionMetadata>(sessionMetadataKey(await conversationOf(state, id))),
  );
}

function pin(id: string, pins: SessionMetadata) {
  return runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const key = sessionMetadataKey(await conversationOf(state, id));
    const metadata = await state.storage.get<SessionMetadata>(key);

    await state.storage.put(key, { ...metadata, ...pins });
  });
}

async function migrate() {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.delete("migration:worker-pins");
  });
  await abortAllDurableObjects();

  expect((await SELF.fetch("https://worker/api/sessions", { headers })).status).toBe(200);
}

async function listed(id: string) {
  const sessions = await (
    await SELF.fetch("https://worker/api/sessions", { headers })
  ).json<
    {
      id: string;
      model?: string;
      thinkingLevel?: string;
      speed?: string;
      autoFallback?: boolean;
      workerModel?: string;
      workerThinkingLevel?: string;
      workerSpeed?: string;
      workerAutoFallback?: boolean;
    }[]
  >();

  const session = sessions.find((candidate) => candidate.id === id);

  if (!session) throw new Error(`Session ${id} not listed`);

  return session;
}

it("clears the worker settings pinned on spawned children, keeping the owner's own choices and running twice harmlessly", async () => {
  const top = await create(Own);
  const orchestrator = await create({ ...Own, orchestrator: true });
  const parent = await create();
  const child = await spawn(parent, "Child task");

  await pin(child, Pins);

  expect(await metadataOf(child)).toMatchObject(Pins);

  await migrate();

  expect(
    await runInDurableObject(env.AGENT.getByName("owner"), (_, state) =>
      state.storage.get("migration:worker-pins"),
    ),
  ).toBe(true);

  const cleared = (await metadataOf(child))!;

  expect(cleared).not.toHaveProperty("workerModel");
  expect(cleared).not.toHaveProperty("workerThinkingLevel");
  expect(cleared).not.toHaveProperty("workerSpeed");
  expect(cleared).not.toHaveProperty("workerAutoFallback");

  expect(await metadataOf(top)).toMatchObject(Own);
  expect(await metadataOf(orchestrator)).toMatchObject(Own);
  expect(await listed(top)).toMatchObject({ workerModel: "gpt-6.2-sol" });
  expect(await listed(orchestrator)).toMatchObject({ workerModel: "gpt-6.2-sol" });
  expect(await listed(child)).not.toHaveProperty("workerModel");

  await migrate();

  expect(
    await runInDurableObject(env.AGENT.getByName("owner"), (_, state) =>
      state.storage.get("migration:worker-pins"),
    ),
  ).toBe(true);
  expect(await metadataOf(child)).not.toHaveProperty("workerModel");
  expect(await metadataOf(top)).toMatchObject(Own);
  expect(await metadataOf(orchestrator)).toMatchObject(Own);
});

it("lets a migrated worker's next child follow the worker's own current model, effort and speed", async () => {
  const parent = await create(Own);
  const worker = await spawn(parent, "Worker task");

  await pin(worker, Pins);

  const before = await spawn(worker, "Before the migration");

  expect(await listed(before)).toMatchObject({
    model: "gpt-6.2-astra",
    thinkingLevel: "low",
    speed: "standard",
    autoFallback: true,
  });

  await migrate();

  expect(await metadataOf(worker)).not.toHaveProperty("workerModel");
  expect(await listed(worker)).toMatchObject({
    model: "gpt-6.2-sol",
    thinkingLevel: "high",
    speed: "fast",
    autoFallback: false,
  });

  const after = await spawn(worker, "After the migration");

  expect(await listed(after)).toMatchObject({
    model: "gpt-6.2-sol",
    thinkingLevel: "high",
    speed: "fast",
    autoFallback: false,
  });
});
