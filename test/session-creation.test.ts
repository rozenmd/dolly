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

/**
 * The one creator for a session in its own object (`Agent.createSessionObject`) and the one creation
 * path this pull request has, a worker spawn: the contract it keeps, and the proof that it is the
 * contract `main` already had.
 *
 * The first test records what `owner` really does for one worker spawn — its own key-value puts and
 * the RPCs it makes into the child's object, in call order — and compares that with the sequence
 * measured on main (ddefc66) with the same probe: one put of five keys, `adopt`, `begin`,
 * `published`, and nothing else (this build adds one key to that put — the session's search object —
 * and no operation). The storage spies are installed on `owner`'s own storage instance,
 * so only `owner`'s writes are recorded: the child object's writes are its own and are covered by
 * test/session-object.test.ts.
 *
 * The rest is the kind: a session object states what it is in its facts push, and `owner` writes the
 * directory record's `kind` from that rather than assuming it. What the push costs is asserted in
 * one place only, `test/session-directory.test.ts`, which measures a push that states its kind
 * against main's budget (a first push 5 gets / 2 puts / 1 list, a later one 1 / 2 / 0). Real Durable
 * Objects and real storage throughout; the model is the fake provider.
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** An OpenAI catalogue model, so the fake provider's Responses request is used. */
const MODEL = "gpt-6-luna";

/** A Codex Responses SSE stream answering `text`, as the fake provider answers. */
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

/** One value in one object's key-value storage. */
function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

/** The conversation id a public id names in `owner`: how `owner` addresses one of its own sessions. */
function conversationOf(publicId: PublicSessionId) {
  return stored<number>("owner", `session:${publicId}`);
}

/** One session's directory record as stored, or undefined when nothing wrote one. */
function recordOf(publicId: PublicSessionId) {
  return stored<SessionDirRecord>("owner", sessionDirKey(publicId));
}

/** A session `owner` started, through the same call the web app's composer makes. */
async function createSession() {
  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error(`owner could not create a session: ${created.error}`);

  return asPublicId(created.id);
}

/** A child spawned through `owner`'s own spawn boundary (Agent.spawnChild). */
async function spawnChild(parent: PublicSessionId, content: string, requestId: string) {
  const spawned = await owner().spawnChild(parent, { content, requestId });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned;
}

/** `owner`'s records for a spawn it claimed: its home, the parent it recorded, and the gate's flag. */
function recordSpawn(publicId: PublicSessionId, parent: string) {
  return runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(publicId)]: sessionObjectNameOf(publicId),
      [remoteParentKey(publicId)]: parent,
      "homes:any": true,
    }),
  );
}

/**
 * What an unauthenticated push may carry as its kind: the field's own type, or a value the field's
 * type does not allow — a number, null, an object — which is exactly what a broken or newer sender
 * can put on the wire.
 */
type StatedKind = string | number | null | { readonly kind: string };

/** One facts push, as a session object's own loop sends it: `kind` is what the object states. */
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

/** One stored claim, as `owner` has written it since sessions in their own objects existed. */
type ClaimRecord = {
  publicId: string;
  contentDigest?: string;
  parentPublicId: string;
  model: string;
  createdAt: number;
  /** The search object this session's feed pushes to, in the claim's own copy (search-assignment.ts). */
  searchShard?: string;
};

/** The keys one `put` call wrote: the entries object it was handed, or the single key. */
function putKeys(call: readonly unknown[]): string[] {
  const [first] = call;

  if (call.length > 1) return [String(first)];

  // SAFETY: the entries form hands `put` one object, whose own keys are the keys it writes.
  return Object.keys(first as object);
}

/**
 * `owner`'s key-value storage, spied so every `put` it makes is recorded. The spy is installed on
 * `owner`'s own storage instance (the runtime hands the same object to `ctx.storage`), so a session
 * object's writes — which share the runtime's prototype implementation — are not recorded, and the
 * spy calls the real method through unchanged.
 */
function spyOnOwnerPuts() {
  return runInDurableObject(owner(), (_, state) => vi.spyOn(state.storage, "put"));
}

beforeEach(async () => {
  // The owner is the only object with a credential: a session object reaches it through
  // OwnerServices, never by keeping a copy.
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      // Outlives the test, so no OAuth refresh (which would need a write) is attempted.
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

  // The three RPCs a spawn makes into the child's object. The object's facts push is not one of
  // them: `published` only starts it, on its own coalesced timer, after the spawn has answered.
  const adopt = vi.spyOn(Agent.prototype, "adopt");
  const begin = vi.spyOn(Agent.prototype, "begin");
  const published = vi.spyOn(Agent.prototype, "published");

  /** Every recorded call, in the order the runtime made them: vitest numbers all spies together. */
  const sequence = () => {
    // `put` is overloaded, so its recorded calls are read as plain argument lists.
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

  /**
   * The sequence `main` (ddefc66) produced, measured with this same probe, with the ids filled in —
   * plus the one key the search assignment added to the same put (search-assignment.ts): the session's
   * search object, written with its claim rather than beside it.
   */
  const sequenceOf = (parent: number, requestId: string, publicId: string) => [
    // One put: the spawn claim, the home, the parent, the branches, the search object and the routing
    // gate's flag.
    `put ${[
      `spawn:${parent}:${requestId}`,
      homeKey(publicId),
      remoteParentKey(publicId),
      `child-branch:${publicId}`,
      `search-shard:${publicId}`,
      "homes:any",
    ].join(",")}`,
    `adopt ${publicId}`,
    `begin ${requestId}`,
    "published",
  ];

  const measured: { expected: string[]; actual: string[] }[] = [];

  // Two spawns, each from a session of its own: the same sequence every time, so the first spawn's
  // own follow-up work (its object's facts push) cannot be mistaken for part of it.
  for (const content of ["Spawning once", "Spawning twice"]) {
    const parent = await createSession();
    const conversation = await conversationOf(parent);
    const requestId = crypto.randomUUID();

    if (conversation === undefined) throw new Error(`owner has no conversation for ${parent}`);

    clear();

    const spawned = await spawnChild(parent, content, requestId);
    const publicId = asPublicId(spawned.id);

    measured.push({ expected: sequenceOf(conversation, requestId, publicId), actual: sequence() });

    // What that one put wrote, unchanged from main: the claim a retry is found in, the home the
    // routing gate reads, the parent, and the branches `owner` handed the session.
    expect(await stored<ClaimRecord>("owner", `spawn:${conversation}:${requestId}`)).toEqual({
      publicId,
      contentDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
      parentPublicId: String(conversation),
      model: MODEL,
      createdAt: expect.any(Number),
      // Its parent is a session `owner` hosts, so there is no tree record to inherit: the child takes
      // the current object, and records it in its claim and beside it.
      searchShard: "search-1",
    });
    expect(await stored("owner", `search-shard:${publicId}`)).toBe("search-1");
    expect(await stored("owner", homeKey(publicId))).toBe(sessionObjectNameOf(publicId));
    expect(await stored("owner", remoteParentKey(publicId))).toBe(String(conversation));
    expect(await stored("owner", `child-branch:${publicId}`)).toEqual([branchFor(publicId)]);
    expect(await stored("owner", "homes:any")).toBe(true);

    // Let this child's first push land before the next measurement: its owner writes are outside the
    // next window, and a stored push is also the proof that its object really came up.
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

  // The push states what it is, and the record written in that same put carries it rather than one
  // `owner` assumed.
  expect(await stored<SessionFacts>("owner", `remote-facts:${speaking}`)).toMatchObject({
    kind: "worker",
  });
  expect(await recordOf(speaking)).toEqual({
    home: sessionObjectNameOf(speaking),
    kind: "worker",
    createdAt: expect.any(Number),
  });

  // An object that states no kind is one built before the field existed: a worker, the only kind
  // there was, and the record says so.
  const silent = mintObjectSessionId();

  await recordSpawn(silent, "2");
  expect((await push(silent, 1)).stored).toBe(true);
  expect(await recordOf(silent)).toEqual({
    home: sessionObjectNameOf(silent),
    kind: "worker",
    createdAt: expect.any(Number),
  });

  // The push is an unauthenticated RPC, so `owner` stores nothing it cannot name: a kind this build
  // does not know, and a value that is not even a string, are both dropped from the stored facts —
  // the row is still kept and listed — and the record says worker, the one kind this build holds.
  // Nothing reads the record, so a wrong kind would be inert anyway; not storing it is what keeps
  // that true without trusting the sender.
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

  // The kind its creation decided, written by `adopt` with the adoption record: an object that
  // restarts still knows what it is.
  expect(
    await stored<{ kind?: string }>(sessionObjectNameOf(spawned.id), "session-home:adopted"),
  ).toMatchObject({ kind: "worker" });

  // It states it in the push, `owner` stores the push as it came, and the record is built from it.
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
