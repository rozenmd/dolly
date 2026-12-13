import { env } from "cloudflare:workers";
import {
  reset,
  runInDurableObject,
  runDurableObjectAlarm,
  abortAllDurableObjects,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { mockFetch } from "./titles";
import type { ConversationId } from "@earendil-works/pi-durable";
import { CHIEF_KEY, type ChiefRecord } from "../src/chief";
import { isLocalConversationId, mintPublicId } from "../src/session-id";
import { sessionObjectNameOf } from "./session-id";
import {
  remoteFactsKey,
  remoteParentKey,
  remoteRowAtOrigin,
  type SessionFacts,
} from "../src/session-facts";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_facts",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    { type: "response.created", response: { id: "resp_facts", status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_facts",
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

function toolCall(name: string, args: Record<string, string>) {
  const call = {
    type: "function_call",
    id: `fc_${name}`,
    call_id: `call_${name}`,
    name,
    arguments: JSON.stringify(args),
  };

  const events = [
    { type: "response.created", response: { id: "resp_facts", status: "in_progress", output: [] } },
    { type: "response.output_item.done", output_index: 0, item: call },
    {
      type: "response.completed",
      response: {
        id: "resp_facts",
        status: "completed",
        output: [call],
        usage: { input_tokens: 10, output_tokens: 4, total_tokens: 14 },
      },
    },
  ];

  return new Response(
    events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

const owner = () => env.AGENT.getByName("owner");

function keys(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);
}

function stored(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get(key));
}

function storageKeys(call: readonly unknown[]): string[] {
  const [first, ...rest] = call;

  if (rest.length > 0) return [String(first)];

  if (Schema.is(Schema.String)(first)) return [first];

  if (Array.isArray(first)) return first.map(String);

  // SAFETY: the entries form hands the call one object, whose own keys are the keys it names.
  return Object.keys(first as object);
}

async function createSession() {
  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error("owner could not create a session");

  return created.id;
}

async function spawnChild(parent: string, content: string) {
  const spawned = await owner().spawnChild(parent, {
    content,
    requestId: crypto.randomUUID(),
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned;
}

function conversationOf(publicId: string) {
  return runInDurableObject(owner(), async (_, state) =>
    String((await state.storage.get<number>(`session:${publicId}`)) ?? publicId),
  );
}

function idsOf(body: string | undefined) {
  // SAFETY: the body is the list route's own JSON, an array of SavedSession rows.
  return (JSON.parse(body ?? "[]") as { id: string }[]).map((row) => row.id);
}

it("publishes a worker's first facts as a membership change for a warm sidebar", async () => {
  mockFetch(async () => answer("Done"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const publicId = mintPublicId();
  const parentConversation = await conversationOf(parent);

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [`home:${publicId}`]: sessionObjectNameOf(publicId),
      [remoteParentKey(publicId)]: parentConversation,
      "homes:any": true,
    }),
  );

  const facts = {
    publicId,
    seq: 1,
    row: {
      id: publicId,
      model: "gpt-6-sol",
      title: "Pushed by the worker",
      repository: "",
      updatedAt: Date.now(),
    },
    running: false,
    at: Date.now(),
  };

  const result = await runInDurableObject(owner(), async (agent) => {
    const previous = agent["env"].DOLLY_TEST;

    agent["env"].DOLLY_TEST = "0";

    try {
      await agent.sessionsPage("active");
      const warm = await agent.sessionsPage("active");
      const before = agent["sessionsCache"].get("active");

      expect(idsOf(warm.body)).toContain(parent);
      expect(idsOf(warm.body)).not.toContain(publicId);

      expect(await agent.sessionFacts(facts)).toEqual({ stored: true, woke: true });

      const version = agent["sessionsVersion"];
      const next = await agent.sessionsPage("active", [version]);

      return { before, held: agent["sessionsCache"].get("active"), version, next };
    } finally {
      agent["env"].DOLLY_TEST = previous;
    }
  });

  expect(result.before?.version).toBeDefined();

  expect(result.held === undefined || result.held.rows.some((row) => row.id === publicId)).toBe(
    true,
  );

  expect(result.next.notModified).toBe(false);
  expect(idsOf(result.next.body)).toContain(publicId);
}, 40_000);

it("reports what may wake a worker, so a schedule moves the row owner serves", async () => {
  mockFetch(async () => answer("Done"));

  const { publicId, home } = await remoteChild();
  const stub = env.AGENT.getByName(home);

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.row.status, { timeout: 15_000 })
    .toBeDefined();
  expect((await factsOf(publicId)).row.status?.waitingOn).toBe("owner");

  const at = new Date(Date.now() + 90 * 60_000).toISOString();

  const created = await stub.schedulePrompt(publicId, {
    content: "Check back later",
    at,
    requestId: crypto.randomUUID(),
  });

  const scheduleId = created !== undefined && "id" in created ? created.id : undefined;

  if (scheduleId === undefined)
    throw new Error(`scheduling was refused: ${JSON.stringify(created)}`);

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.row.status?.waitingOn, {
      timeout: 15_000,
    })
    .toBe("schedule");

  expect(await stub.cancelScheduledPrompt(publicId, scheduleId)).toEqual({
    id: scheduleId,
    state: "cancelled",
  });

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.row.status?.waitingOn, {
      timeout: 15_000,
    })
    .toBe("owner");
}, 40_000);

it("publishes a push in another case as the delta for the row the list holds", async () => {
  mockFetch(async () => answer("Done"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const publicId = mintPublicId();
  const parentConversation = await conversationOf(parent);

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [`home:${publicId}`]: sessionObjectNameOf(publicId),
      [remoteParentKey(publicId)]: parentConversation,
      "homes:any": true,
    }),
  );

  const row = {
    id: publicId,
    model: "gpt-6-sol",
    title: "First push",
    repository: "",
    updatedAt: Date.now(),
  };

  const result = await runInDurableObject(owner(), async (agent) => {
    const previous = agent["env"].DOLLY_TEST;

    agent["env"].DOLLY_TEST = "0";

    try {
      await agent.sessionFacts({ publicId, seq: 1, row, running: true, at: Date.now() });
      await agent.sessionsPage("active");
      const warm = await agent.sessionsPage("active");
      const version = agent["sessionsVersion"];

      await agent.sessionFacts({
        publicId: publicId.toUpperCase(),
        seq: 2,
        row: { ...row, title: "Second push", updatedAt: Date.now() },
        running: true,
        at: Date.now(),
      });

      const held = agent["sessionsCache"].get("active");
      const next = await agent.sessionsPage("active", [version]);

      return { warm, held, next };
    } finally {
      agent["env"].DOLLY_TEST = previous;
    }
  });

  const shown = result.held?.rows.find((entry) => entry.id === publicId);

  expect(shown?.title).toBe("Second push");
  expect(result.next.notModified).toBe(false);
  expect(idsOf(result.next.body)).toContain(publicId);
  expect(idsOf(result.next.body)).not.toContain(publicId.toUpperCase());
}, 40_000);

it("restores the home flag at startup, so an idle worker is listed after owner restarts", async () => {
  mockFetch(async () => answer("Done"));

  const { publicId } = await remoteChild();

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.running, { timeout: 15_000 })
    .toBe(false);

  await abortAllDurableObjects();

  const listed = (await owner().sessions()).find((row) => row.id === publicId);

  expect(listed).toMatchObject({ id: publicId });
  expect(await owner().remoteSessionRow(publicId)).toMatchObject({ id: publicId });
}, 40_000);

async function factsOf(publicId: string): Promise<SessionFacts> {
  const facts = await owner().remoteFact(publicId);

  if (facts === undefined) throw new Error(`owner holds no facts for ${publicId}`);

  return facts;
}

async function remoteChild() {
  await owner().setSessionObjects(true);

  const parent = await createSession();
  const spawned = await spawnChild(parent, "Do the thing");

  return { parent, publicId: spawned.id, home: sessionObjectNameOf(spawned.id) };
}

beforeEach(async () => {
  await reset();

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",

      expires: Date.now() + 30 * 86_400_000,
    });
  });
});

let restoreOwnerFacts: (() => void) | undefined;

afterEach(async () => {
  restoreOwnerFacts?.();
  restoreOwnerFacts = undefined;
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("pushes a remote child's row, running state and activity to owner", async () => {
  let calls = 0;
  let release!: () => void;

  const holding = new Promise<void>((resolve) => {
    release = resolve;
  });

  mockFetch(async () => {
    calls += 1;

    if (calls === 1) return toolCall("retitle_session", { title: "Named by the worker" });

    await holding;

    return answer("Finished");
  });

  const { parent, publicId } = await remoteChild();

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 15_000 })
    .toBe(true);

  const first = await owner().remoteFact(publicId);

  expect(first?.publicId).toBe(publicId);
  expect(first?.row.id).toBe(publicId);

  expect(await stored("owner", `child-parent:${publicId}`)).toBe(await conversationOf(parent));
  expect(first?.row.parentId).toBeUndefined();

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.row.title, { timeout: 15_000 })
    .toBe("Named by the worker");

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.running, { timeout: 15_000 })
    .toBe(true);

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.activity, { timeout: 15_000 })
    .toContain("retitle_session");

  const running = await owner().remoteFact(publicId);

  expect(running?.running).toBe(true);
  expect(running?.row.running).toBe(true);

  const all = await owner().sessions();
  const parentRow = all.find((row) => row.id === parent);
  const listed = all.find((row) => row.id === publicId);

  expect(listed).toMatchObject({
    id: publicId,

    parentId: parent,
    workspaceId: parentRow?.workspaceId,
    running: true,
    title: "Named by the worker",
  });
  expect(listed?.activity).toContain("retitle_session");

  const deepLink = await owner().remoteSessionRow(publicId);

  expect(deepLink).toMatchObject({
    id: publicId,
    parentId: parent,
    workspaceId: parentRow?.workspaceId,
    running: true,
    title: "Named by the worker",
  });

  release();

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.running, { timeout: 15_000 })
    .toBe(false);

  const idle = await owner().remoteFact(publicId);

  expect(idle?.running).toBe(false);
  expect(idle?.activity).toBeUndefined();
  expect(idle?.row.running).toBe(false);
}, 40_000);

it("does not republish an acknowledged idle payload when only the send time changes", async () => {
  const at = Date.parse("2030-01-01T00:00:00Z");
  const clock = vi.spyOn(Date, "now").mockReturnValue(at);

  try {
    await owner().setSessionObjects(false, undefined, { web: true });
    const publicId = await createSession();
    const stub = env.AGENT.getByName(sessionObjectNameOf(publicId));
    await expect
      .poll(
        () =>
          runInDurableObject(
            stub,
            (agent) => agent["factsAck"] !== undefined && !agent["factsSending"],
          ),
        { timeout: 15_000 },
      )
      .toBe(true);

    const acknowledged = await factsOf(publicId);
    expect(acknowledged.at).toBe(at);

    clock.mockReturnValue(at + 1_000);
    await runInDurableObject(stub, async (agent) => {
      agent["remoteFactsChanged"]();
      await agent["flushRemoteFacts"]();
    });
    expect(await factsOf(publicId)).toEqual(acknowledged);
  } finally {
    clock.mockRestore();
  }
}, 30_000);

it("keeps only a strictly newer push, so a stale or duplicate seq changes nothing", async () => {
  mockFetch(async () => answer("Done"));

  const { publicId } = await remoteChild();

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 15_000 })
    .toBe(true);

  const base = await factsOf(publicId);
  const at = Date.now();

  const push = (seq: number, title: string) =>
    owner().sessionFacts({
      ...base,
      seq,
      row: { ...base.row, title },
      at,
    });

  expect(await push(100_000, "Newer")).toEqual({ stored: true, woke: true });
  expect((await owner().remoteFact(publicId))?.row.title).toBe("Newer");

  expect(await push(99_999, "Older")).toEqual({ stored: false });
  expect((await owner().remoteFact(publicId))?.row.title).toBe("Newer");

  expect(await push(100_000, "Duplicate")).toEqual({ stored: false, woke: true });
  expect((await owner().remoteFact(publicId))?.row.title).toBe("Newer");

  expect(await push(100_001, "Newest")).toEqual({ stored: true, woke: true });
  expect((await owner().remoteFact(publicId))?.row.title).toBe("Newest");
}, 30_000);

it("refuses facts for an id no spawn recorded a home for, and stores nothing", async () => {
  mockFetch(async () => answer("Done"));

  const { publicId } = await remoteChild();

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 15_000 })
    .toBe(true);

  const base = await factsOf(publicId);
  const unknown = crypto.randomUUID();

  expect(
    await owner().sessionFacts({
      ...base,
      publicId: unknown,
      seq: 1,
      row: { ...base.row, id: unknown },
    }),
  ).toEqual({ stored: false });

  expect(await owner().remoteFact(unknown)).toBeUndefined();

  expect(
    await owner().sessionFacts({
      ...base,
      publicId: "12",
      seq: 1,
      row: { ...base.row, id: "12" },
    }),
  ).toEqual({ stored: false });

  expect((await keys("owner")).filter((key) => key.startsWith("remote-facts:"))).toEqual([
    `remote-facts:${publicId}`,
  ]);
}, 30_000);

it("retries a failed push from the session object's alarm, so owner converges", async () => {
  mockFetch(async () => answer("Done"));

  const { publicId, home } = await remoteChild();
  const stub = env.AGENT.getByName(home);

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.running, { timeout: 15_000 })
    .toBe(false);

  const before = await factsOf(publicId);
  let failing = true;
  let rejected = 0;

  await runInDurableObject(stub, (agent) => {
    const original = agent["sendRemoteFacts"].bind(agent);

    agent["sendRemoteFacts"] = async (facts: SessionFacts) => {
      if (failing) {
        rejected += 1;

        throw new Error("owner is unavailable");
      }

      return original(facts);
    };

    restoreOwnerFacts = () => {
      agent["sendRemoteFacts"] = original;
    };
  });

  expect(await stub.renameSession(publicId, "Renamed while owner was away")).toMatchObject({
    title: "Renamed while owner was away",
  });

  await expect.poll(() => rejected, { timeout: 15_000 }).toBeGreaterThan(0);
  expect((await owner().remoteFact(publicId))?.row.title).toBe(before.row.title);

  expect(await stub.renameSession(publicId, "Renamed again while owner was away")).toMatchObject({
    title: "Renamed again while owner was away",
  });

  const waiting = await runInDurableObject(stub, (agent) => ({
    timer: agent["factsTimer"],
    retryAt: agent["factsRetryAt"],
  }));

  expect(waiting.timer).toBeUndefined();
  expect(waiting.retryAt).toBeGreaterThan(Date.now());
  expect(rejected).toBe(1);

  failing = false;
  expect(await runDurableObjectAlarm(stub)).toBe(true);

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.row.title, { timeout: 15_000 })
    .toBe("Renamed again while owner was away");
}, 40_000);

it("with the setting off, no session object exists and owner stores no remote facts", async () => {
  mockFetch(async () => answer("Answered in owner"));

  const parent = await createSession();
  const spawned = await spawnChild(parent, "A local child");

  expect(await owner().hasHomes()).toBe(false);
  expect(await owner().remoteFact(spawned.id)).toBeUndefined();
  expect(await owner().remoteSessionRow(spawned.id)).toBeUndefined();
  expect(await stored("owner", remoteFactsKey(spawned.id))).toBeUndefined();
  expect((await keys("owner")).filter((key) => key.startsWith("remote-facts:"))).toEqual([]);
  expect((await keys("owner")).filter((key) => key.startsWith("home:"))).toEqual([]);

  expect(isLocalConversationId(spawned.id)).toBe(true);

  const listed = await owner().sessions();

  expect(listed.map((row) => row.id)).toContain(spawned.id);
  expect(await owner().remoteFact(spawned.id)).toBeUndefined();
}, 30_000);

it("builds a chief's delegation row from its own workspace, without the review marker", () => {
  const pushed: SessionFacts = {
    publicId: "aaaaaaaa-aaaa-4aaa-8aaa-000000009001",
    seq: 1,
    row: {
      id: "aaaaaaaa-aaaa-4aaa-8aaa-000000009001",
      model: "gpt-6-sol",
      title: "Investigated the ordering bug",
      repository: "",
      updatedAt: 1,

      automation: "review",
      workspaceId: "11111111-1111-4111-8111-111111111111",
    },
    running: false,
    at: 1,
  };

  const chief = "chief-of-staff";

  expect(
    remoteRowAtOrigin(pushed, { parentId: chief, chiefChild: true, parentWorkspaceId: "chief-ws" }),
  ).toEqual({
    id: pushed.publicId,
    model: "gpt-6-sol",
    title: "Investigated the ordering bug",
    repository: "",
    updatedAt: 1,
    running: false,
    parentId: chief,
    workspaceId: "11111111-1111-4111-8111-111111111111",
  });

  expect(
    remoteRowAtOrigin(pushed, { parentId: "a-parent", chiefChild: false, parentWorkspaceId: "ws" }),
  ).toMatchObject({ automation: "review", workspaceId: "ws", parentId: "a-parent" });

  expect(remoteRowAtOrigin(pushed, { parentId: "a-parent", chiefChild: false })).toMatchObject({
    workspaceId: "a-parent",
  });

  const root = remoteRowAtOrigin(pushed, { chiefChild: false });

  expect(root).not.toHaveProperty("workspaceId");
  expect(root).not.toHaveProperty("parentId");
});

it("uses the facts prefix and checked lineage on a first worker push, then reuses trusted identity", async () => {
  const publicId = mintPublicId();
  const parent = mintPublicId();

  const spies = await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put({
      [`home:${publicId}`]: sessionObjectNameOf(publicId),
      [remoteParentKey(publicId)]: parent,
      "homes:any": true,
    });

    return { get: vi.spyOn(state.storage, "get").mockClear() };
  });

  const keys = () => spies.get.mock.calls.flatMap(storageKeys);
  const at = Date.now();

  const push = (seq: number) =>
    owner().sessionFacts({
      publicId,
      seq,
      at,
      running: true,
      row: {
        id: publicId,
        model: "gpt-6-sol",
        title: "ACME worker",
        repository: "",
        updatedAt: at,
      },
    });

  expect(await push(1)).toMatchObject({ stored: true });
  expect.soft(keys()).not.toContain(remoteFactsKey(publicId));
  expect.soft(keys().filter((key) => key === remoteParentKey(publicId))).toHaveLength(1);

  await runInDurableObject(owner(), async (agent) => {
    const view = await agent["remoteFacts"].view(true);
    expect(view?.parents.get(publicId)).toBe(parent);
  });
  expect.soft(keys().filter((key) => key === remoteParentKey(publicId))).toHaveLength(1);

  spies.get.mockClear();
  expect(await push(2)).toMatchObject({ stored: true });
  expect(
    keys().filter(
      (key) => key === `home:${publicId}` || key === remoteParentKey(publicId) || key === CHIEF_KEY,
    ),
  ).toEqual([]);
});

it("decides a chief's child from the record it already read, in one read and no write", async () => {
  mockFetch(async () => answer("Done"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const parentConversation = await conversationOf(parent);

  const chiefRecord = (conversation?: ConversationId): ChiefRecord => ({
    session: parent,
    ...(conversation !== undefined && { conversation }),
  });

  const push = (publicId: string): SessionFacts => ({
    publicId,
    seq: 1,
    row: {
      id: publicId,
      model: "gpt-6-sol",
      title: "Pushed by the worker",
      repository: "",
      updatedAt: Date.now(),

      automation: "review",
    },
    running: false,
    at: Date.now(),
  });

  const first = mintPublicId();
  const second = mintPublicId();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [`home:${first}`]: sessionObjectNameOf(first),
      [remoteParentKey(first)]: parentConversation,
      [`home:${second}`]: sessionObjectNameOf(second),
      [remoteParentKey(second)]: parentConversation,
      "homes:any": true,
    }),
  );

  const count = () =>
    runInDurableObject(owner(), (_, state) => ({
      get: vi.spyOn(state.storage, "get"),
      put: vi.spyOn(state.storage, "put"),
    }));

  let spy = await count();

  spy.get.mockClear();
  spy.put.mockClear();

  const names = (call: readonly unknown[]) => storageKeys(call);

  const chiefReads = () => spy.get.mock.calls.filter((call) => names(call).includes(CHIEF_KEY));
  const chiefWrites = () => spy.put.mock.calls.filter((call) => names(call).includes(CHIEF_KEY));

  expect(
    await runInDurableObject(owner(), (agent) => agent.sessionFacts(push(first))),
  ).toMatchObject({ stored: true });

  expect(chiefReads()).toHaveLength(1);
  expect(Array.isArray(chiefReads()[0]?.[0])).toBe(true);
  expect(chiefWrites()).toHaveLength(0);
  expect((await factsOf(first)).row.automation).toBe("review");

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(
      CHIEF_KEY,
      // SAFETY: `conversationOf` answers the conversation id `owner` stored, a number as text.
      chiefRecord(Number(parentConversation) as ConversationId),
    ),
  );

  await abortAllDurableObjects();
  spy = await count();

  spy.get.mockClear();
  spy.put.mockClear();

  expect(
    await runInDurableObject(owner(), (agent) => agent.sessionFacts(push(second))),
  ).toMatchObject({ stored: true });

  expect(chiefReads()).toHaveLength(1);
  expect(chiefWrites()).toHaveLength(0);

  expect((await factsOf(second)).row.automation).toBeUndefined();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(CHIEF_KEY, chiefRecord() satisfies ChiefRecord),
  );

  const served = (publicId: string) =>
    runInDurableObject(owner(), (agent) => agent.remoteSessionRow(publicId));

  for (const publicId of [first, second]) {
    const row = await served(publicId);

    expect(row).toMatchObject({ id: publicId, parentId: parent });
    expect(row).not.toHaveProperty("automation");
    expect(row).not.toHaveProperty("workspaceId");
  }
}, 30_000);
