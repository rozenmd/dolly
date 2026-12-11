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

/**
 * A session object pushing its facts to `owner`, so the sidebar `owner` serves can show a remote
 * session with its row, running state and activity.
 *
 * Real Durable Objects and real storage throughout: `owner` mints the public id and records the
 * home, `session-<public id>` adopts the conversation and pushes the row it built from it, and
 * `owner` stores the facts under `remote-facts:<public id>`. Only the container is unexercised: no
 * test here runs a shell command or a git operation.
 *
 * The list merge itself (session-list.ts) and the stored-row table are the other half of the
 * programme: these tests prove the facts `owner` is given are the ones a list can merge.
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** A Codex Responses SSE stream answering `text`, as the fake provider answers. */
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

/** A Codex Responses SSE stream calling `name` with `args`, as the fake provider answers. */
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

/** This object's key-value storage: settings, its adoption record and its metadata. */
function keys(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);
}

function stored(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get(key));
}

/**
 * The keys one storage call names: the single key of `get(key)` / `put(key, value)`, the keys of a
 * batched get's array, or the entries of a batched put's object — the form `RemoteFacts.save` uses,
 * so a chief key added to that batch is counted rather than read as `[object Object]`.
 */
function storageKeys(call: readonly unknown[]): string[] {
  const [first, ...rest] = call;

  if (rest.length > 0) return [String(first)];

  if (Schema.is(Schema.String)(first)) return [first];

  if (Array.isArray(first)) return first.map(String);

  // SAFETY: the entries form hands the call one object, whose own keys are the keys it names.
  return Object.keys(first as object);
}

/** The public id of a session `owner` created, as the composer would. */
async function createSession() {
  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error("owner could not create a session");

  return created.id;
}

/** A child spawned through `owner`'s own spawn boundary (Agent.spawnChild). */
async function spawnChild(parent: string, content: string) {
  const spawned = await owner().spawnChild(parent, {
    content,
    requestId: crypto.randomUUID(),
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned;
}

/** The conversation id a public session id names in `owner` (a session's sandbox/branch name). */
function conversationOf(publicId: string) {
  return runInDurableObject(owner(), async (_, state) =>
    String((await state.storage.get<number>(`session:${publicId}`)) ?? publicId),
  );
}

/** The ids in a list page's body, the JSON the list route itself serves. */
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

  // Record the home, the parent and the gate's flag as a spawn does, but do not push the worker's
  // facts yet: the warm list below is built without it.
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

  // Production mode: the test binding otherwise forces a live comparison on every conditional
  // read, which would hide a cached scope that never learned the new membership.
  const result = await runInDurableObject(owner(), async (agent) => {
    const previous = agent["env"].DOLLY_TEST;

    agent["env"].DOLLY_TEST = "0";

    try {
      // The first warm build can race the chief's creation and not fill the cache; the second
      // one is the warm baseline a sidebar would hold.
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

  // The first push must not leave a cached scope advanced to the new version without the worker:
  // a tab that already held the warm rows would then keep a list that never learned it exists.
  expect(result.held === undefined || result.held.rows.some((row) => row.id === publicId)).toBe(
    true,
  );

  // The conditional read a sidebar makes at the announced version rebuilds rather than 304s.
  expect(result.next.notModified).toBe(false);
  expect(idsOf(result.next.body)).toContain(publicId);
}, 40_000);

it("reports what may wake a worker, so a schedule moves the row owner serves", async () => {
  mockFetch(async () => answer("Done"));

  const { publicId, home } = await remoteChild();
  const stub = env.AGENT.getByName(home);

  // The worker's first run ended, so it has a status line for the sidebar: nothing but the owner
  // would wake it.
  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.row.status, { timeout: 15_000 })
    .toBeDefined();
  expect((await factsOf(publicId)).row.status?.waitingOn).toBe("owner");

  // A schedule lives in the worker's own object; what the worker pushes is what `owner`'s row can
  // say about it. The row the sidebar serves moves to the schedule, not staying on the owner.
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

  // Cancelling it puts the row back where it was, again by the worker's own facts.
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
      // The first push is a membership change; the warm scope below then holds the row.
      await agent.sessionFacts({ publicId, seq: 1, row, running: true, at: Date.now() });
      await agent.sessionsPage("active");
      const warm = await agent.sessionsPage("active");
      const version = agent["sessionsVersion"];

      // A session object always pushes its own canonical id. This proves the boundary holds if a
      // caller sends another case: the delta must name the row the list holds, or the cached scope
      // advances its version without replacing it.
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

  // Both objects are evicted; the worker is idle, so no push teaches the new owner instance and
  // nothing calls the routing gate before the list read.
  await abortAllDurableObjects();

  const listed = (await owner().sessions()).find((row) => row.id === publicId);

  expect(listed).toMatchObject({ id: publicId });
  expect(await owner().remoteSessionRow(publicId)).toMatchObject({ id: publicId });
}, 40_000);

/** The facts `owner` holds for a session, with the poll's narrowed result checked. */
async function factsOf(publicId: string): Promise<SessionFacts> {
  const facts = await owner().remoteFact(publicId);

  if (facts === undefined) throw new Error(`owner holds no facts for ${publicId}`);

  return facts;
}

/** One remote child, spawned for real: its public id, its object's name and its stub. */
async function remoteChild() {
  await owner().setSessionObjects(true);

  const parent = await createSession();
  const spawned = await spawnChild(parent, "Do the thing");

  return { parent, publicId: spawned.id, home: sessionObjectNameOf(spawned.id) };
}

beforeEach(async () => {
  await reset();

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

/** Put back a prototype the failed-push test patched, before the next test builds objects. */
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

    // The first turn names itself with a real tool call; the second is held so the running dot
    // and the activity line can be observed from `owner`'s side of the wire.
    if (calls === 1) return toolCall("retitle_session", { title: "Named by the worker" });

    await holding;

    return answer("Finished");
  });

  const { parent, publicId } = await remoteChild();

  // The object built a row from its own conversation and `owner` stored it, keyed by public id.
  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 15_000 })
    .toBe(true);

  const first = await owner().remoteFact(publicId);

  expect(first?.publicId).toBe(publicId);
  expect(first?.row.id).toBe(publicId);
  // The parent is `owner`'s own record, not a claim on the row from the child's object.
  expect(await stored("owner", `child-parent:${publicId}`)).toBe(await conversationOf(parent));
  expect(first?.row.parentId).toBeUndefined();

  // The tool call is a row change: the title the worker set reaches the facts `owner` holds.
  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.row.title, { timeout: 15_000 })
    .toBe("Named by the worker");

  // The second request is held inside the child's object: its run is running, and what it is
  // doing reaches `owner` without `owner` being able to watch the child's task graph.
  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.running, { timeout: 15_000 })
    .toBe(true);

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.activity, { timeout: 15_000 })
    .toContain("retitle_session");

  const running = await owner().remoteFact(publicId);

  expect(running?.running).toBe(true);
  expect(running?.row.running).toBe(true);

  // And the list `owner` serves merges those facts: the row, nested under the parent that
  // spawned it, with the running dot and activity line its own task graph cannot see.
  const all = await owner().sessions();
  const parentRow = all.find((row) => row.id === parent);
  const listed = all.find((row) => row.id === publicId);

  expect(listed).toMatchObject({
    id: publicId,
    // The sidebar's name for its parent, which is the alias its own row carries, not the
    // conversation id `child-parent:` records for `owner`'s reach.
    parentId: parent,
    workspaceId: parentRow?.workspaceId,
    running: true,
    title: "Named by the worker",
  });
  expect(listed?.activity).toContain("retitle_session");

  // The deep-link row route C serves for a homed session reads the same pushed facts, with the
  // parent and workspace the sidebar shows, not a local conversation that shares its number.
  const deepLink = await owner().remoteSessionRow(publicId);

  expect(deepLink).toMatchObject({
    id: publicId,
    parentId: parent,
    workspaceId: parentRow?.workspaceId,
    running: true,
    title: "Named by the worker",
  });

  // Released: the run ends, and the running dot and the activity line are cleared by a push.
  release();

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.running, { timeout: 15_000 })
    .toBe(false);

  const idle = await owner().remoteFact(publicId);

  expect(idle?.running).toBe(false);
  expect(idle?.activity).toBeUndefined();
  expect(idle?.row.running).toBe(false);
}, 40_000);

it("keeps only a strictly newer push, so a stale or duplicate seq changes nothing", async () => {
  mockFetch(async () => answer("Done"));

  const { publicId } = await remoteChild();

  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 15_000 })
    .toBe(true);

  // The live child keeps pushing small sequence numbers; hold a high one so those are all stale
  // and the test controls what `owner` holds.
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

  // Lower is stale: the facts `owner` holds are newer and stay exactly as they were, and its wake
  // step is not run again for a stop that has been superseded.
  expect(await push(99_999, "Older")).toEqual({ stored: false });
  expect((await owner().remoteFact(publicId))?.row.title).toBe("Newer");

  // The same number is the duplicate a retried RPC sends: nothing is stored again, but the wake
  // step runs again, so a resend after a lost wake can still finish its job.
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

  // A public id outside the format names no session object: it is refused before any storage
  // read, so it writes no key — and an all-digit id could otherwise collide with a local
  // conversation id.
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

  // The owner is unreachable for a while, as a restart or an overloaded control plane is: the
  // push RPC rejects, the object keeps the facts pending and arms its alarm.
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

  // A rename is a row change: the child pushes it, the push fails, and the object arms its alarm.
  expect(await stub.renameSession(publicId, "Renamed while owner was away")).toMatchObject({
    title: "Renamed while owner was away",
  });

  await expect.poll(() => rejected, { timeout: 15_000 }).toBeGreaterThan(0);
  expect((await owner().remoteFact(publicId))?.row.title).toBe(before.row.title);

  // A change inside the retry window is folded into the pending snapshot, not sent early: the
  // coalescing timer is not armed while the object waits for its alarm.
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

  // The push is still pending; the alarm retries it with the latest row, and owner converges.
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

  // Today's spawn, exactly: no home, no flag, no fact, and the object that would host it empty.
  expect(await owner().hasHomes()).toBe(false);
  expect(await owner().remoteFact(spawned.id)).toBeUndefined();
  expect(await owner().remoteSessionRow(spawned.id)).toBeUndefined();
  expect(await stored("owner", remoteFactsKey(spawned.id))).toBeUndefined();
  expect((await keys("owner")).filter((key) => key.startsWith("remote-facts:"))).toEqual([]);
  expect((await keys("owner")).filter((key) => key.startsWith("home:"))).toEqual([]);

  // The child is a local conversation id, not a public id: with the setting off no public id is
  // minted, so no session object name exists to hold anything.
  expect(isLocalConversationId(spawned.id)).toBe(true);

  // The list still serves the local child, from `owner`'s own storage.
  const listed = await owner().sessions();

  expect(listed.map((row) => row.id)).toContain(spawned.id);
  expect(await owner().remoteFact(spawned.id)).toBeUndefined();
}, 30_000);

/**
 * The rule `owner` used to apply inline when it built a homed session's row, now one function both
 * paths call (`remoteRowAtOrigin`): a chief of staff's delegation is not an automatic review, and it
 * keeps a workspace of its own instead of joining the chief's. `owner` applies it to the facts a
 * session object pushed; the object applies it to the row it builds itself, so neither can answer a
 * different row for the same session. The rest of the rule (the parent, the workspace a row under
 * any other parent joins) is proven end to end by `test/parity-routes.test.ts`.
 */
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
      // What a read-only worker's own object sets, because it cannot see that its parent is the
      // chief: `automation` is the sidebar's "this is an automatic review" marker.
      automation: "review",
      workspaceId: "11111111-1111-4111-8111-111111111111",
    },
    running: false,
    at: 1,
  };

  const chief = "chief-of-staff";

  // The chief's child: the marker is dropped, and its own recorded workspace is kept rather than the
  // chief's, exactly as `owner` answered for a local one before this rule moved here.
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

  // Any other worker under a read-only parent stays labelled, and joins its parent's workspace.
  expect(
    remoteRowAtOrigin(pushed, { parentId: "a-parent", chiefChild: false, parentWorkspaceId: "ws" }),
  ).toMatchObject({ automation: "review", workspaceId: "ws", parentId: "a-parent" });

  // A parent recorded before workspaces existed is a workspace of its own id.
  expect(remoteRowAtOrigin(pushed, { parentId: "a-parent", chiefChild: false })).toMatchObject({
    workspaceId: "a-parent",
  });

  // A row with no parent recorded keeps no workspace: the scope decides one, as for a local root.
  const root = remoteRowAtOrigin(pushed, { chiefChild: false });

  expect(root).not.toHaveProperty("workspaceId");
  expect(root).not.toHaveProperty("parentId");
});

/**
 * The chief reader in the push path (chief.ts, `isChiefSession`): whether a pushed row belongs to a
 * chief's delegation is decided from the record the push's one batched get already carries, so the
 * decision adds no storage operation — and a record without a conversation is still the chief's for
 * its children, exactly as it was when the record always had one.
 */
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
      // What a read-only worker's own object sets: it cannot see that its parent is the chief.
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

  const spy = await runInDurableObject(owner(), (_, state) => ({
    get: vi.spyOn(state.storage, "get"),
    put: vi.spyOn(state.storage, "put"),
  }));

  spy.get.mockClear();
  spy.put.mockClear();

  const names = (call: readonly unknown[]) => storageKeys(call);

  const chiefReads = () => spy.get.mock.calls.filter((call) => names(call).includes(CHIEF_KEY));
  const chiefWrites = () => spy.put.mock.calls.filter((call) => names(call).includes(CHIEF_KEY));

  // The first delegation pushes before the record names a chief at all, so its stored row keeps the
  // marker a read-only worker sets: that is the value the serving path below must drop.
  expect(
    await runInDurableObject(owner(), (agent) => agent.sessionFacts(push(first))),
  ).toMatchObject({ stored: true });

  // One read, in the batched get the push already makes; the record is never written back.
  expect(chiefReads()).toHaveLength(1);
  expect(Array.isArray(chiefReads()[0]?.[0])).toBe(true);
  expect(chiefWrites()).toHaveLength(0);
  expect((await factsOf(first)).row.automation).toBe("review");

  // Now the record names the chief, with the conversation `owner` gives it today.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(
      CHIEF_KEY,
      // SAFETY: `conversationOf` answers the conversation id `owner` stored, a number as text.
      chiefRecord(Number(parentConversation) as ConversationId),
    ),
  );

  spy.get.mockClear();
  spy.put.mockClear();

  expect(
    await runInDurableObject(owner(), (agent) => agent.sessionFacts(push(second))),
  ).toMatchObject({ stored: true });

  expect(chiefReads()).toHaveLength(1);
  expect(chiefWrites()).toHaveLength(0);
  // Its delegation is not an automatic review: the marker a read-only worker sets is dropped.
  expect((await factsOf(second)).row.automation).toBeUndefined();

  // Both rows are served after the record lost its conversation, and both go through `rowOrigin`,
  // which asks the record's session. A non-chief answer would add the parent's workspace to the row
  // and keep the first row's stored marker, so the row that answer builds — parented to the chief,
  // no workspace it would inherit, no marker — is the only one these assertions accept.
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
