import { env } from "cloudflare:workers";
import {
  reset,
  runInDurableObject,
  runDurableObjectAlarm,
  abortAllDurableObjects,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { mockFetch } from "./titles";
import { sessionObjectName } from "../src/session-home";
import { remoteFactsKey, type SessionFacts } from "../src/session-facts";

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

  return { parent, publicId: spawned.id, home: sessionObjectName(spawned.id) };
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

  expect(await push(100_000, "Newer")).toEqual({ stored: true });
  expect((await owner().remoteFact(publicId))?.row.title).toBe("Newer");

  // Lower is stale: the facts `owner` holds are newer and stay exactly as they were.
  expect(await push(99_999, "Older")).toEqual({ stored: false });
  expect((await owner().remoteFact(publicId))?.row.title).toBe("Newer");

  // The same number is the duplicate a retried RPC sends: also dropped.
  expect(await push(100_000, "Duplicate")).toEqual({ stored: false });
  expect((await owner().remoteFact(publicId))?.row.title).toBe("Newer");

  expect(await push(100_001, "Newest")).toEqual({ stored: true });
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

  // The push is still pending; the alarm retries it, and the newer facts replace the old ones.
  failing = false;
  expect(await runDurableObjectAlarm(stub)).toBe(true);

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.row.title, { timeout: 15_000 })
    .toBe("Renamed while owner was away");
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
  expect(await keys(sessionObjectName(spawned.id))).toEqual([]);

  // The list still serves the local child, from `owner`'s own storage.
  const listed = await owner().sessions();

  expect(listed.map((row) => row.id)).toContain(spawned.id);
  expect(await owner().remoteFact(spawned.id)).toBeUndefined();
}, 30_000);
