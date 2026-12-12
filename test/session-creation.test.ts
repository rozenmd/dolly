import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { mockFetch } from "./titles";
import { homeKey } from "../src/session-home";
import { sessionDirKey, type SessionDirRecord } from "../src/session-directory";
import { mintObjectSessionId, type PublicSessionId } from "../src/session-id";
import { remoteParentKey, type SessionFacts } from "../src/session-facts";
import { branchFor } from "../src/workspace";
import { Agent } from "../src/agent";
import { asPublicId, sessionObjectNameOf } from "./session-id";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

const MODEL = "gpt-6-luna";

function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_creation",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_creation", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_creation",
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

const owner = () => env.AGENT.getByName("owner");

function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

function conversationOf(publicId: PublicSessionId) {
  return stored<number>("owner", `session:${publicId}`);
}

function recordOf(publicId: PublicSessionId) {
  return stored<SessionDirRecord>("owner", sessionDirKey(publicId));
}

async function createSession() {
  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error(`owner could not create a session: ${created.error}`);

  return asPublicId(created.id);
}

async function spawnChild(parent: PublicSessionId, content: string, requestId: string) {
  const spawned = await owner().spawnChild(parent, { content, requestId });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned;
}

function recordSpawn(publicId: PublicSessionId, parent: string) {
  return runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(publicId)]: sessionObjectNameOf(publicId),
      [remoteParentKey(publicId)]: parent,
      "homes:any": true,
    }),
  );
}

type StatedKind = string | number | null | { readonly kind: string };

function push(publicId: PublicSessionId, seq: number, kind?: StatedKind) {
  const facts = {
    publicId,
    seq,
    row: {
      id: publicId,
      model: MODEL,
      title: `push ${seq}`,
      repository: "",
      updatedAt: Date.now() + seq,
    },
    running: false,
    at: Date.now(),
    ...(kind !== undefined && { kind }),
  };

  // SAFETY: the RPC boundary decodes this (`Schema.Unknown` for `kind`) and narrows it; a value of
  // the wrong type is exactly what the compatibility test below sends.
  return owner().sessionFacts(facts as SessionFacts);
}

type ClaimRecord = {
  publicId: string;
  contentDigest?: string;
  parentPublicId: string;
  model: string;
  createdAt: number;
                                                                                                         
  searchShard?: string;
};

function putKeys(call: readonly unknown[]): string[] {
  const [first] = call;

  if (call.length > 1) return [String(first)];

  // SAFETY: the entries form hands `put` one object, whose own keys are the keys it writes.
  return Object.keys(first as object);
}

function spyOnOwnerPuts() {
  return runInDurableObject(owner(), (_, state) => vi.spyOn(state.storage, "put"));
}

beforeEach(async () => {

  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
                                                                                        
      expires: Date.now() + 30 * 86_400_000,
    });
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("makes one worker spawn the writes and RPCs it made on main, in the same order", async () => {
  mockFetch(async () => answer("Spawned through one creator"));

  await owner().setSessionObjects(true);

  const puts = await spyOnOwnerPuts();

  const adopt = vi.spyOn(Agent.prototype, "adopt");
  const begin = vi.spyOn(Agent.prototype, "begin");
  const published = vi.spyOn(Agent.prototype, "published");

  const sequence = () => {
                                                                                   
    const written: unknown[][] = puts.mock.calls;

    return [
      ...written.map((call, index) => ({
        order: puts.mock.invocationCallOrder[index],
        text: `put ${putKeys(call).join(",")}`,
      })),
      ...adopt.mock.calls.map((call, index) => ({
        order: adopt.mock.invocationCallOrder[index],
        text: `adopt ${call[0].publicId}`,
      })),
      ...begin.mock.calls.map((call, index) => ({
        order: begin.mock.invocationCallOrder[index],
        text: `begin ${call[0].spawnKey}`,
      })),
      ...published.mock.calls.map((_call, index) => ({
        order: published.mock.invocationCallOrder[index],
        text: "published",
      })),
    ]
      .sort((left, right) => left.order - right.order)
      .map((event) => event.text);
  };

  const clear = () => {
    puts.mockClear();
    adopt.mockClear();
    begin.mockClear();
    published.mockClear();
  };

  const sequenceOf = (parent: number, requestId: string, publicId: string) => [
                                                                                                
    `put ${[
      `spawn:${parent}:${requestId}`,
      homeKey(publicId),
      remoteParentKey(publicId),
      `child-branch:${publicId}`,
      "homes:any",
    ].join(",")}`,
    `adopt ${publicId}`,
    `begin ${requestId}`,
    "published",
  ];

  const measured: { expected: string[]; actual: string[] }[] = [];

  for (const content of ["Spawning once", "Spawning twice"]) {
    const parent = await createSession();
    const conversation = await conversationOf(parent);
    const requestId = crypto.randomUUID();

    if (conversation === undefined) throw new Error(`owner has no conversation for ${parent}`);

    clear();

    const spawned = await spawnChild(parent, content, requestId);
    const publicId = asPublicId(spawned.id);

    measured.push({ expected: sequenceOf(conversation, requestId, publicId), actual: sequence() });

    expect(await stored<ClaimRecord>("owner", `spawn:${conversation}:${requestId}`)).toEqual({
      publicId,
      contentDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      parentPublicId: String(conversation),
      model: MODEL,
      createdAt: expect.any(Number),

      searchShard: "search-1",
    });
    expect(await stored("owner", homeKey(publicId))).toBe(sessionObjectNameOf(publicId));
    expect(await stored("owner", remoteParentKey(publicId))).toBe(String(conversation));
    expect(await stored("owner", `child-branch:${publicId}`)).toEqual([branchFor(publicId)]);
    expect(await stored("owner", "homes:any")).toBe(true);

    await expect
      .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 20_000 })
      .toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }

  for (const measurement of measured) expect(measurement.actual).toEqual(measurement.expected);
}, 60_000);

it("keeps a kind this build knows, and drops one it does not", async () => {
  const speaking = mintObjectSessionId();

  await recordSpawn(speaking, "2");

  expect(await push(speaking, 1, "worker")).toEqual({ stored: true, woke: true });

  expect(await stored<SessionFacts>("owner", `remote-facts:${speaking}`)).toMatchObject({
    kind: "worker",
  });
  expect(await recordOf(speaking)).toEqual({
    home: sessionObjectNameOf(speaking),
    kind: "worker",
    createdAt: expect.any(Number),
  });

  const silent = mintObjectSessionId();

  await recordSpawn(silent, "2");
  expect((await push(silent, 1)).stored).toBe(true);
  expect(await recordOf(silent)).toEqual({
    home: sessionObjectNameOf(silent),
    kind: "worker",
    createdAt: expect.any(Number),
  });

  for (const stated of ["some-future-kind", 42, { kind: "worker" }, null]) {
    const id = mintObjectSessionId();

    await recordSpawn(id, "2");

    expect(await push(id, 1, stated)).toEqual({ stored: true, woke: true });

    const facts = await stored<SessionFacts>("owner", `remote-facts:${id}`);

    expect(facts).not.toHaveProperty("kind");
    expect(facts?.row.title).toBe("push 1");
    expect(await recordOf(id)).toMatchObject({ kind: "worker" });
  }
});

it("carries the kind from the creation, through the adoption, to the record", async () => {
  mockFetch(async () => answer("Says what it is"));

  await owner().setSessionObjects(true);

  const parent = await createSession();
  const spawned = await spawnChild(parent, "Say what you are", crypto.randomUUID());
  const publicId = asPublicId(spawned.id);

  expect(
    await stored<{ kind?: string }>(sessionObjectNameOf(spawned.id), "session-home:adopted"),
  ).toMatchObject({ kind: "worker" });

  await expect.poll(async () => recordOf(publicId), { timeout: 20_000 }).toBeDefined();

  expect(await stored<SessionFacts>("owner", `remote-facts:${publicId}`)).toMatchObject({
    kind: "worker",
  });
  expect(await recordOf(publicId)).toEqual({
    home: sessionObjectNameOf(spawned.id),
    kind: "worker",
    createdAt: expect.any(Number),
  });
}, 40_000);
