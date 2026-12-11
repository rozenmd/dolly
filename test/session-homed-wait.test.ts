import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Effect from "effect/Effect";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { mockFetch } from "./titles";
import { sessionObjectNameOf } from "./session-id";
import { mintObjectSessionId, mintPublicId } from "../src/session-id";
import { GitHubThreads } from "../src/github-inbox";
import { Children } from "../src/coordination";
import { Agent } from "../src/agent";

/**
 * `wait_for` kind `session_turn` for a session in an object of its own (`session-<16-char id>`), for
 * every caller/target pair this step covers.
 *
 * Who may wait on whom is exactly who may read the target's status (`task_status`): the wait is
 * resolved and authorised by `owner`'s own records, through the same decision `statusFrom`,
 * `statusInHomedObject` and `statusInHostedConversation` make, so there is no second rule.
 *
 * | waiter                      | target                              | result                     |
 * | --------------------------- | ----------------------------------- | -------------------------- |
 * | a session in `owner`        | a session it may read, in an object | waits, wakes on its stop   |
 * | a session in its own object | a session it may read, in an object | waits through `waitFrom`   |
 * | either                      | its own child (existing path)       | unchanged (`remote`)       |
 * | either                      | a session it may not read           | `task_status`'s refusal    |
 * | either                      | itself                              | refused, before any read   |
 * | a session in `owner`        | a session `owner` hosts             | reads it here (unchanged)  |
 * | a session in its own object | a session `owner` hosts             | the same rule, nap-only    |
 *
 * A target `owner` hosts is a conversation there, and `owner` is the only object that can read one
 * for a session in an object of its own: the decision is the one `task_status` makes for the same
 * pair (its parity table is in test/session-homed-status.test.ts), so a wait is allowed exactly
 * where a read is and refused in the same words. Nothing is registered for such a target — `owner`
 * keeps no wait state, and the target has no object of its own to write one in — so the answer says
 * `registered: false` and the waiter's own timer naps and re-reads (`HOMED_CHECK_FIRST_MS` and
 * after). An already idle target wakes at once, and the timeout wording is every other wait's.
 *
 * The registration for a target that DOES live in an object of its own is written in that object
 * (`waiters`, one key) and nowhere else: its stop push carries the waiters to `owner`, which
 * forwards the existing wake to each waiter's home and stores nothing. A lost wake is therefore
 * only a delay: the waiter's own task naps and re-reads the target through the same decision.
 *
 * Real Durable Objects, real storage and real RPC throughout; the model is the suite's fake.
 */

/** What every seeded credential carries: a JWT with an account id and a far-future expiry. */
const ACCESS = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** An OpenAI catalogue model, so a session started here is one this build knows. */
const MODEL = "gpt-6-luna";

/** The sentence a finished `session_turn` wait arrives as, as both wait paths write it. */
const WAKE = "[Session wait ";

const owner = () => env.AGENT.getByName("owner");

/** The object that hosts a session: its home, named by the public id `owner` minted. */
const home = (publicId: string) => env.AGENT.getByName(sessionObjectNameOf(publicId));

/** One value in one object's key-value storage. */
function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

/** The keys one object's own storage holds. */
function keys(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (_, state) => [
    ...(await state.storage.list()).keys(),
  ]);
}

/** A Codex Responses SSE stream answering `text`, so a held turn ends cleanly. */
function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_homed_wait",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_homed_wait", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_homed_wait",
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

/** A session the web app starts while the `web` switch is off: `owner` hosts it. */
async function webSessionInOwner(workspace?: { repository: string }) {
  await owner().setSessionObjects(false);

  const created = await owner().createSession(workspace === undefined ? {} : { workspace });

  if (!("id" in created)) throw new Error(`owner refused the start: ${JSON.stringify(created)}`);

  const conversation = await stored<ConversationId>("owner", `session:${created.id}`);

  if (conversation === undefined) throw new Error(`owner hosts no session ${created.id}`);

  return { publicId: created.id, conversation };
}

/** A web session `owner` creates in an object of its own, through the one web creation path. */
async function webSessionInObject(workspace?: { repository: string }) {
  await owner().setSessionObjects(false, undefined, { web: true });

  const input = { model: MODEL, requestId: crypto.randomUUID() };

  const created = await owner().createWebSession(
    workspace === undefined ? input : { ...input, workspace },
  );

  if ("error" in created) throw new Error(`the web creation was refused: ${created.error}`);

  return created.publicId;
}

/** A worker `owner` spawned into its own object from `parentPublicId`, behind the setting. */
async function workerInObject(
  parentPublicId: string,
  request: { mode?: "ask" | "code" | "scratch" } = {},
) {
  await owner().setSessionObjects(true);

  const spawned = await owner().spawnChild(parentPublicId, {
    content: "Do the worker's thing",
    requestId: crypto.randomUUID(),
    ...(request.mode !== undefined && { mode: request.mode }),
  });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return spawned.id;
}

/** The conversation a session object adopted: the id its own transcripts are keyed by. */
function adoptedConversation(publicId: string) {
  return runInDurableObject(home(publicId), (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${publicId} adopted no conversation`);

    return adopted.conversation;
  });
}

/** A session's state from its own object: the cheap read the waits themselves make. */
const stateOf = (publicId: string) =>
  home(publicId)
    .status(1, true)
    .then((status) => status.state)
    .catch(() => "unreadable");

/** How many times a session's transcript carries `needle`. */
async function occurrences(name: string, id: string, needle: string) {
  const text = JSON.stringify(
    await runInDurableObject(env.AGENT.getByName(name), (agent) => agent.transcript(id)),
  );

  return text.split(needle).length - 1;
}

/** `ciWaiter.waitFor`, the call `wait_for`'s execute makes, in the object hosting the waiter. */
function waitIn(
  name: string,
  caller: ConversationId,
  input: { session_id?: string; session_ids?: string[]; timeout_minutes?: number },
) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) =>
    agent["ciWaiter"].waitFor(
      caller,
      { kind: "session_turn" as const, ...input },
      BACKGROUND_CONTEXT,
    ),
  );
}

/** Main's refusal for a name neither the caller's records nor `owner`'s place. */
const unknownSession = (id: string) => `No task/session with id \`${id}\`.`;

/**
 * Unpublish a session the way an interrupted spawn leaves it: its own record has no confirmed
 * publication, so nothing may read it — `task_status` answers `No task/session with id …` for it,
 * and a registration must write nothing at all.
 */
async function unpublish(publicId: string) {
  await runInDurableObject(home(publicId), async (agent, state) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${publicId} adopted no session`);

    agent["adopted"] = { ...adopted, begun: false };
    await state.storage.put("session-home:adopted", { ...adopted, begun: false });
  });
}

/** The registration `waiter` wrote in `target`'s own object, or undefined when it wrote none. */
async function registrationOf(target: string, waiter: string) {
  const stored_ = await stored<Record<string, { deadline: number; token: string }>>(
    sessionObjectNameOf(target),
    "waiters",
  );

  return stored_?.[waiter];
}

/** Main's refusal for a session that exists but this caller may not read. */
const notReachable = (id: string) => `\`${id}\` is not a task this session spawned or its parent.`;

/** Start a turn in a session `owner` hosts, through the same call the composer's route makes. */
async function startHostedTurn(publicId: string, content: string) {
  const started = await owner().prompt(publicId, content, crypto.randomUUID());

  if (!started || "error" in started)
    throw new Error(`owner refused the prompt: ${JSON.stringify(started)}`);
}

/** The whole answer a session object's own status read gives for a target `owner` hosts. */
async function hostedRead(waiter: string, caller: ConversationId, target: string) {
  return runInDurableObject(home(waiter), (agent) =>
    Effect.runPromise(agent["coordination"].status(caller, target)),
  );
}

/** The state a session object's own status read answers for a target `owner` hosts: the same rung
 * the wait's registration and its naps use, so a test can see what the wait will see.
 */
async function hostedState(waiter: string, caller: ConversationId, target: string) {
  const read = await hostedRead(waiter, caller, target);

  return read.ok ? read.state : `refused: ${read.error}`;
}

/** `Coordination.cancel`, the call `cancel_task`'s execute makes, in the object hosting `caller`. */
function cancelIn(name: string, caller: ConversationId, id: string) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) =>
    Effect.runPromise(agent["coordination"].cancel(caller, id)),
  );
}

/**
 * `owner`'s record that `parentPublicId` spawned the session `childPublicId`, as a spawn from a
 * session in an object of its own records it. No creation path of this build puts a session `owner`
 * hosts under such a parent, so a test that needs that pairing writes the one record the rule reads.
 */
async function recordSpawnedBy(parentPublicId: string, childPublicId: string) {
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(`child-parent:${childPublicId}`, parentPublicId),
  );
}

/** The storage operations those spies recorded, as the counts a change is measured by. */
function counted(spies: {
  get: { mock: { calls: readonly unknown[][] } };
  put: { mock: { calls: readonly unknown[][] } };
  list: { mock: { calls: readonly unknown[][] } };
  delete: { mock: { calls: readonly unknown[][] } };
}) {
  return {
    get: spies.get.mock.calls.length,
    put: spies.put.mock.calls.length,
    list: spies.list.mock.calls.length,
    delete: spies.delete.mock.calls.length,
  };
}

/** The sentence a session waiting on itself is refused with, on every path. */
const selfWait = "A session can't wait for its own turn to end";

/** `owner`'s key-value calls, from here until the spies are restored. */
function countStorage(name = "owner") {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => {
    const spies = {
      get: vi.spyOn(state.storage, "get"),
      put: vi.spyOn(state.storage, "put"),
      list: vi.spyOn(state.storage, "list"),
      delete: vi.spyOn(state.storage, "delete"),
    };

    for (const spy of Object.values(spies)) spy.mockClear();

    return spies;
  });
}

/** The document a harness `snapshot` call read, for the counting assertions. */
function snapshotName(call: readonly unknown[]) {
  // SAFETY: every `snapshot` call the spy sees is `snapshot(Doc, …)`, and every document class this
  // build defines is a named class; anything else reads as no document.
  const [document] = call as readonly [{ name?: string }?];

  return String(document?.name ?? "");
}

/** The keys one `get` call read: the batched array of keys, or the single key. */
function getKeys(call: readonly unknown[]): string[] {
  const [first] = call;

  return Array.isArray(first) ? first.map(String) : [String(first)];
}

/**
 * A held model call: every request the fake provider answers waits for `release`, so a session's
 * turn runs (and its object says so) until this test lets it finish.
 */
function holdTurns(text: string) {
  let release!: () => void;

  const holding = new Promise<void>((resolve) => {
    release = resolve;
  });

  mockFetch(async () => {
    await holding;

    return answer(text);
  });

  return release;
}

/** Start a turn in a session hosted in an object of its own, and wait until its object says so. */
async function startTurn(publicId: string) {
  expect(await home(publicId).deliver({ requestId: crypto.randomUUID(), content: "Work" })).toEqual(
    {
      ok: true,
    },
  );

  await expect.poll(() => stateOf(publicId), { timeout: 30_000 }).toBe("running");
}

beforeEach(async () => {
  await reset();

  // The owner is the only object with a credential: a session object reaches it through
  // OwnerServices, never by keeping a copy.
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access: ACCESS,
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

it("wakes a wait owner holds on a session in its own object, and stores it there", async () => {
  const release = holdTurns("The target finished its turn");

  const waiter = await webSessionInOwner();
  const target = await webSessionInObject();

  await startTurn(target);

  const waited = await waitIn("owner", waiter.conversation, { session_id: target });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  expect(waited.waiting_on).toContain(target);
  expect(waited.now).toContain("finishes its turn");

  // The registration is the TARGET's own storage, named by the waiter's address in `owner`, and
  // `owner` records nothing of it: no such key, no record, exactly one write (the target's).
  expect(await stored(sessionObjectNameOf(target), "waiters")).toEqual({
    [String(waiter.conversation)]: { deadline: expect.any(Number), token: expect.any(String) },
  });
  expect(await keys("owner")).not.toContain("waiters");
  expect(await keys(sessionObjectNameOf(target))).toContain("waiters");

  release();

  await expect.poll(() => occurrences("owner", waiter.publicId, WAKE), { timeout: 30_000 }).toBe(1);

  const transcript = JSON.stringify(await owner().transcript(waiter.publicId));

  expect(transcript).toContain(target);
  expect(transcript).toContain("The target finished its turn");

  // The hand-off confirmed, the target forgets the waiter it woke.
  await expect
    .poll(async () => await stored(sessionObjectNameOf(target), "waiters"), { timeout: 10_000 })
    .toEqual({});
}, 90_000);

it("wakes a wait a session in its own object holds, through owner's records", async () => {
  const release = holdTurns("The other object's turn ended");

  const waiter = await webSessionInObject();
  const target = await webSessionInObject();
  const conversation = await adoptedConversation(waiter);

  await startTurn(target);

  const asked = vi.spyOn(Agent.prototype, "waitFrom");

  const waited = await waitIn(sessionObjectNameOf(waiter), conversation, { session_id: target });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  // The decision is `owner`'s, taken with the waiter's own stored identity — never the id the
  // session asked about — and the registration is written in the target's object, not here.
  expect(asked).toHaveBeenCalledWith(
    waiter,
    target,
    { deadlineAt: expect.any(Number), token: expect.any(String) },
    false,
  );
  expect(await stored(sessionObjectNameOf(target), "waiters")).toEqual({
    [waiter]: { deadline: expect.any(Number), token: expect.any(String) },
  });
  expect(await keys(sessionObjectNameOf(waiter))).not.toContain("waiters");

  release();

  await expect
    .poll(() => occurrences(sessionObjectNameOf(waiter), waiter, WAKE), { timeout: 30_000 })
    .toBe(1);

  expect(JSON.stringify(await home(waiter).transcript(waiter))).toContain(
    "The other object's turn ended",
  );
}, 90_000);

it("wakes a wait on an already idle target at once, and names idle ones when several are watched", async () => {
  mockFetch(async () => answer("Nothing left to do"));

  const waiter = await webSessionInOwner();
  const idle = await webSessionInObject();

  await expect.poll(() => stateOf(idle), { timeout: 30_000 }).toBe("idle");

  const atOnce = await waitIn("owner", waiter.conversation, { session_id: idle });

  if (!("id" in atOnce)) throw new Error(`wait refused: ${JSON.stringify(atOnce)}`);

  expect(atOnce.now).toContain("right away");

  await expect.poll(() => occurrences("owner", waiter.publicId, WAKE), { timeout: 20_000 }).toBe(1);

  // Several named: an idle one is listed and not watched, the running one is waited on.
  const release = holdTurns("The running one stopped");
  const running = await webSessionInObject();
  const second = await webSessionInOwner();

  await startTurn(running);

  const several = await waitIn("owner", second.conversation, {
    session_ids: [idle, running],
  });

  if (!("id" in several)) throw new Error(`wait refused: ${JSON.stringify(several)}`);

  expect(several.idle).toEqual([idle]);
  expect(several.waiting_on).toContain(running);

  release();

  await expect.poll(() => occurrences("owner", second.publicId, WAKE), { timeout: 30_000 }).toBe(1);
}, 120_000);

it("times a wait on a target in its own object out, in the wake the timeout always writes", async () => {
  // Never released: the target's turn is still running when the wait runs out of time.
  holdTurns("Never arrives");

  const waiter = await webSessionInOwner();
  const target = await webSessionInObject();

  await startTurn(target);

  const waited = await waitIn("owner", waiter.conversation, {
    session_id: target,
    // A fraction of a minute: the same path the tool's `timeout_minutes` takes.
    timeout_minutes: 0.02,
  });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  await expect.poll(() => occurrences("owner", waiter.publicId, WAKE), { timeout: 20_000 }).toBe(1);

  expect(JSON.stringify(await owner().transcript(waiter.publicId))).toContain(
    "still running when the wait timed out",
  );

  // The deadline a registration carries is bounded by main's longest wait (24 hours), whatever a
  // caller reaching this entry point directly asks for: the entry outlives nothing it could name.
  const bounded = await waitIn("owner", waiter.conversation, {
    session_id: target,
    timeout_minutes: 100_000,
  });

  if (!("id" in bounded)) throw new Error(`wait refused: ${JSON.stringify(bounded)}`);

  const left = Date.parse(bounded.timeout) - Date.now();

  expect(left).toBeLessThanOrEqual(24 * 60 * 60_000 + 60_000);
}, 120_000);

it("completes a wait whose wake never arrived from its own re-check", async () => {
  const release = holdTurns("Finished while nobody was listening");

  const waiter = await webSessionInObject();
  const target = await webSessionInObject();
  const conversation = await adoptedConversation(waiter);

  await startTurn(target);

  const waited = await waitIn(sessionObjectNameOf(waiter), conversation, { session_id: target });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  // An `owner` one deploy behind relays no wake to this object (it has no such method at all), so
  // the push is resent until it gives up and the target keeps its registrations: the nap the wait
  // took is what completes it.
  vi.spyOn(Agent.prototype, "waitedTurnEnded").mockRejectedValue(
    new Error('The RPC receiver does not implement the method "waitedTurnEnded".'),
  );

  release();

  await expect
    .poll(() => occurrences(sessionObjectNameOf(waiter), waiter, WAKE), { timeout: 60_000 })
    .toBe(1);

  const transcript = JSON.stringify(await home(waiter).transcript(waiter));

  expect(transcript).toContain("Finished while nobody was listening");
  expect(transcript).toContain("idle");
}, 120_000);

it("refuses a self-wait, a stranger and a read-only caller exactly as task_status does", async () => {
  const target = await webSessionInObject();

  // A worker under a GitHub-rooted session: its root is not the web app, so it may only reach its
  // own family, and this target is outside it.
  const rooted = await webSessionInOwner({ repository: "octo/app" });

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      (await tx.doc(GitHubThreads)).threads["octo/app#9"] = {
        id: rooted.conversation,
        events: {},
      };
    }, BACKGROUND_CONTEXT);
  });

  const stranger = await workerInObject(rooted.publicId);
  const conversation = await adoptedConversation(stranger);

  const refused = await waitIn(sessionObjectNameOf(stranger), conversation, { session_id: target });

  expect(refused).toEqual({ error: notReachable(target) });

  // Reading it is refused in the same words, which is the rule this wait rides on.
  expect(
    await runInDurableObject(home(stranger), (agent) =>
      Effect.runPromise(agent["coordination"].status(conversation, target)),
    ),
  ).toEqual({ ok: false, error: notReachable(target) });

  // It may wait on its own parent, which is the family edge main allows before any veto.
  const parent = await webSessionInObject({ repository: "octo/app" });

  const spawned = await runInDurableObject(home(parent), (agent) =>
    agent["spawnChild"](parent, {
      content: "Read only, please",
      requestId: crypto.randomUUID(),
      mode: "ask",
    }),
  );

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  const child = spawned.id;
  const childConversation = await adoptedConversation(child);

  expect(
    await runInDurableObject(home(child), (agent) => agent["isReadOnly"](childConversation)),
  ).toBe(true);

  const allowed = await waitIn(sessionObjectNameOf(child), childConversation, {
    session_id: parent,
  });

  if (!("id" in allowed)) throw new Error(`wait refused: ${JSON.stringify(allowed)}`);

  expect(allowed.waiting_on).toContain(parent);

  // ... and every stranger is refused for it, as a read is.
  expect(
    await waitIn(sessionObjectNameOf(child), childConversation, { session_id: target }),
  ).toEqual({ error: notReachable(target) });

  // A session naming itself is refused, in main's sentence, before anything is read.
  expect(
    await waitIn(sessionObjectNameOf(stranger), conversation, { session_id: stranger }),
  ).toEqual({ error: selfWait });
  // A session `owner` hosts keeps main's wording for its own id: `reach`'s widest leg never
  // answers a caller itself, so the refusal is the one `task_status` gives, byte for byte.
  const hosted = await webSessionInOwner();

  expect(await waitIn("owner", hosted.conversation, { session_id: hosted.publicId })).toEqual({
    error: notReachable(hosted.publicId),
  });

  // An id nothing places is main's unknown-session sentence.
  const unknown = mintObjectSessionId();

  expect(
    await waitIn(sessionObjectNameOf(stranger), conversation, { session_id: unknown }),
  ).toEqual({ error: unknownSession(unknown) });
}, 150_000);

it("waits on a session owner hosts from a session in its own object, napping through owner's records", async () => {
  const release = holdTurns("The hosted session finished its turn");

  const waiter = await webSessionInObject();
  const conversation = await adoptedConversation(waiter);

  // A session `owner` hosts as a conversation, running a turn this test holds open.
  const target = await webSessionInOwner();

  await startHostedTurn(target.publicId, "Work on the hosted thing");

  await expect
    .poll(() => hostedState(waiter, conversation, target.publicId), { timeout: 30_000 })
    .toBe("running");

  const asked = vi.spyOn(Agent.prototype, "waitFrom");

  const waited = await waitIn(sessionObjectNameOf(waiter), conversation, {
    session_id: target.publicId,
  });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  // The decision is `owner`'s, with the waiter's own stored identity: the same read `task_status`
  // makes, and the target is named as the session it was asked about.
  expect(asked).toHaveBeenCalledWith(
    waiter,
    target.publicId,
    { deadlineAt: expect.any(Number), token: expect.any(String) },
    false,
  );
  expect(waited.waiting_on).toContain(target.publicId);
  expect(waited.now).toContain("finishes its turn");

  // Nothing is registered anywhere: `owner` keeps no wait record, and the target has no object of
  // its own to write one in.
  expect(await keys("owner")).not.toContain("waiters");
  expect(await stored("owner", "waiters")).toBeUndefined();

  release();

  // No push wakes this wait: its own timer is what completes it, one nap after the registration.
  await expect
    .poll(() => occurrences(sessionObjectNameOf(waiter), waiter, WAKE), { timeout: 90_000 })
    .toBe(1);

  expect(JSON.stringify(await home(waiter).transcript(waiter))).toContain(
    "The hosted session finished its turn",
  );

  // Still nothing written for it in `owner`, after the wake.
  expect(await stored("owner", "waiters")).toBeUndefined();
}, 180_000);

it("wakes a wait on a session owner hosts that is already idle, at once", async () => {
  mockFetch(async () => answer("Nothing left to do"));

  const waiter = await webSessionInObject();
  const conversation = await adoptedConversation(waiter);
  const target = await webSessionInOwner();

  await startHostedTurn(target.publicId, "A turn that already finished");

  await expect
    .poll(() => hostedState(waiter, conversation, target.publicId), { timeout: 30_000 })
    .toBe("done");

  const waited = await waitIn(sessionObjectNameOf(waiter), conversation, {
    session_id: target.publicId,
  });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  expect(waited.now).toContain("right away");

  await expect
    .poll(() => occurrences(sessionObjectNameOf(waiter), waiter, WAKE), { timeout: 20_000 })
    .toBe(1);

  // The wake carries what the target last said, read through the same rung the registration used.
  expect(JSON.stringify(await home(waiter).transcript(waiter))).toContain("Nothing left to do");
}, 120_000);

it("times a wait on a session owner hosts out, in the wake the timeout always writes", async () => {
  // Never released: the target's turn is still running when the wait runs out of time.
  holdTurns("Never arrives");

  const waiter = await webSessionInObject();
  const conversation = await adoptedConversation(waiter);
  const target = await webSessionInOwner();

  await startHostedTurn(target.publicId, "A turn that never ends");

  await expect
    .poll(() => hostedState(waiter, conversation, target.publicId), { timeout: 30_000 })
    .toBe("running");

  const waited = await waitIn(sessionObjectNameOf(waiter), conversation, {
    session_id: target.publicId,
    // A fraction of a minute: the same path the tool's `timeout_minutes` takes.
    timeout_minutes: 0.02,
  });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  await expect
    .poll(() => occurrences(sessionObjectNameOf(waiter), waiter, WAKE), { timeout: 30_000 })
    .toBe(1);

  expect(JSON.stringify(await home(waiter).transcript(waiter))).toContain(
    "still running when the wait timed out",
  );
}, 150_000);

it("wakes a waiter on a hosted turn the owner stopped as cancelled", async () => {
  // A model call that streams part of an answer and then never ends: stopping the turn is what ends
  // it, so the harness saves the partial answer with `stopReason: "aborted"` — the transcript
  // `remoteTurnWake` must read as a cancellation, not a finished turn.
  mockFetch(async (_, init) => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;

    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        controller = stream;

        // Each frame is serialised here, where the event it carries is written.
        const send = (event: string, data: string) =>
          stream.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${data}\n\n`));

        send(
          "response.created",
          JSON.stringify({
            type: "response.created",
            response: { id: "resp_stalled", status: "in_progress", output: [] },
          }),
        );
        send(
          "response.output_item.added",
          JSON.stringify({
            type: "response.output_item.added",
            output_index: 0,
            item: {
              type: "message",
              id: "msg_stalled",
              role: "assistant",
              status: "in_progress",
              content: [],
            },
          }),
        );
        send(
          "response.output_text.delta",
          JSON.stringify({
            type: "response.output_text.delta",
            item_id: "msg_stalled",
            output_index: 0,
            content_index: 0,
            delta: "The first half of the answer",
          }),
        );
      },
    });

    init?.signal?.addEventListener(
      "abort",
      () => controller.error(new DOMException("Aborted", "AbortError")),
      { once: true },
    );

    return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
  });

  const caller = await webSessionInObject();
  const conversation = await adoptedConversation(caller);
  const target = await webSessionInOwner();

  // `owner`'s own record names the caller as the target's parent, so it may wait on it and stop it.
  await recordSpawnedBy(caller, target.publicId);
  await startHostedTurn(target.publicId, "A turn that will be stopped");

  await expect
    .poll(() => hostedState(caller, conversation, target.publicId), { timeout: 30_000 })
    .toBe("running");

  const waited = await waitIn(sessionObjectNameOf(caller), conversation, {
    session_id: target.publicId,
    timeout_minutes: 5,
  });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  // The harness commits a streaming answer's partial every `progress.partialIntervalMs` (100 ms) and
  // turns it into the `stopReason: "aborted"` entry only once one has landed: give the throttle a
  // few windows before stopping the turn, as a real turn spends far longer streaming than this.
  await new Promise((resolve) => setTimeout(resolve, 500));

  // The stop itself, through the same call `cancel_task` makes for a task this session spawned.
  expect(await cancelIn(sessionObjectNameOf(caller), conversation, target.publicId)).toBe(
    `Cancelled task \`${target.publicId}\`.`,
  );

  // The answer `owner` hands a session object now carries how the turn ended, from the same stop
  // reason its own object would report: without it a cancelled turn reads as a finished one.
  await expect
    .poll(
      () =>
        runInDurableObject(owner(), (agent) =>
          Effect.runPromise(
            agent["coordination"].hostedStatus(target.conversation, target.publicId, 12),
          ),
        ),
      { timeout: 30_000 },
    )
    .toMatchObject({ stopped: "aborted" });

  // No push completes this wait: its own nap reads the target and reports what the transcript says —
  // a cancelled turn — in the words every other cancelled turn gets.
  await expect
    .poll(() => occurrences(sessionObjectNameOf(caller), caller, WAKE), { timeout: 90_000 })
    .toBe(1);

  const transcript = JSON.stringify(await home(caller).transcript(caller));

  // The words every cancelled turn gets, and the partial answer it stopped at: a local wake prints
  // the last assistant message whatever the outcome, so this one does too.
  expect(transcript).toContain(`Session \`${target.publicId}\` is cancelled.`);
  expect(transcript).toContain("The first half of the answer");
  expect(transcript).not.toContain("idle (turn finished)");
}, 180_000);

it("refuses a wait on a session owner hosts exactly where task_status refuses it", async () => {
  mockFetch(async () => answer("Noted"));

  const target = await webSessionInOwner();

  // A worker under a GitHub-rooted session: its root is not the web app, so it may only reach its
  // own family, and this target is outside it.
  const rooted = await webSessionInOwner({ repository: "octo/app" });

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      (await tx.doc(GitHubThreads)).threads["octo/app#51"] = {
        id: rooted.conversation,
        events: {},
      };
    }, BACKGROUND_CONTEXT);
  });

  const stranger = await workerInObject(rooted.publicId);
  const conversation = await adoptedConversation(stranger);

  expect(
    await waitIn(sessionObjectNameOf(stranger), conversation, { session_id: target.publicId }),
  ).toEqual({ error: notReachable(target.publicId) });

  // Reading it is refused in the same words, which is the rule this wait rides on.
  expect(
    await runInDurableObject(home(stranger), (agent) =>
      Effect.runPromise(agent["coordination"].status(conversation, target.publicId)),
    ),
  ).toEqual({ ok: false, error: notReachable(target.publicId) });

  // A read-only worker is refused for a stranger, and may wait on its own parent `owner` hosts.
  const writable = await webSessionInOwner({ repository: "octo/app" });
  const readonly = await workerInObject(writable.publicId, { mode: "ask" });
  const readonlyConversation = await adoptedConversation(readonly);

  expect(
    await waitIn(sessionObjectNameOf(readonly), readonlyConversation, {
      session_id: target.publicId,
    }),
  ).toEqual({ error: notReachable(target.publicId) });

  const release = holdTurns("The parent's turn");
  await startHostedTurn(writable.publicId, "Parent work");

  const allowed = await waitIn(sessionObjectNameOf(readonly), readonlyConversation, {
    session_id: writable.publicId,
  });

  if (!("id" in allowed)) throw new Error(`wait refused: ${JSON.stringify(allowed)}`);

  expect(allowed.waiting_on).toContain(writable.publicId);

  release();

  // An id nothing places is main's unknown-session sentence, and writes nothing anywhere.
  const unknown = mintPublicId();

  expect(
    await waitIn(sessionObjectNameOf(stranger), conversation, { session_id: unknown }),
  ).toEqual({ error: unknownSession(unknown) });
  expect(await stored("owner", "waiters")).toBeUndefined();

  // A bare conversation id is a number the caller's object minted: `owner` refuses it without
  // resolving it in its own namespace, and without writing anything.
  const spies = await countStorage();

  expect(
    await runInDurableObject(owner(), (agent) =>
      agent.waitFrom(
        stranger,
        String(target.conversation),
        { deadlineAt: Date.now() + 60_000, token: crypto.randomUUID() },
        false,
      ),
    ),
  ).toEqual({ error: unknownSession(String(target.conversation)) });
  expect(counted(spies)).toEqual({ get: 0, put: 0, list: 0, delete: 0 });
}, 180_000);

it("refuses a registration past the target's bound, and prunes expired waiters on the write", async () => {
  mockFetch(async () => answer("Noted"));

  const waiter = await webSessionInOwner();
  const target = await webSessionInObject();

  // A registration is only written while the target runs, so the bound is reached there.
  const release = holdTurns("Noted");

  await startTurn(target);

  // A target whose list is full of live waiters refuses a new one, in the waiter's own result.
  const live = Object.fromEntries(
    Array.from({ length: 32 }, (_, index) => [
      `waiter-${index}`,
      { deadline: Date.now() + 600_000, token: `token-${index}` },
    ]),
  );

  await runInDurableObject(home(target), (_, state) => state.storage.put("waiters", live));

  const installed = await waitIn("owner", waiter.conversation, {
    session_id: target,
    timeout_minutes: 5,
  });

  // A full list is not a failed wait: the wait is installed, registered nowhere, and the waiter's
  // own re-check is what completes it — the same path a lost wake takes.
  if (!("id" in installed)) throw new Error(`wait refused: ${JSON.stringify(installed)}`);
  expect(await stored(sessionObjectNameOf(target), "waiters")).toEqual(live);

  // Expired entries are not waiters: they are dropped by the write that adds one, so the bound
  // counts the waits that are still running, and a list of them refuses nothing.
  const expired = Object.fromEntries(
    Array.from({ length: 32 }, (_, index) => [
      `finished-${index}`,
      { deadline: Date.now() - 1_000, token: "gone" },
    ]),
  );

  await runInDurableObject(home(target), (_, state) => state.storage.put("waiters", expired));

  const accepted = await waitIn("owner", waiter.conversation, {
    session_id: target,
    timeout_minutes: 5,
  });

  if (!("id" in accepted)) throw new Error(`wait refused: ${JSON.stringify(accepted)}`);

  expect(await stored(sessionObjectNameOf(target), "waiters")).toEqual({
    [String(waiter.conversation)]: { deadline: expect.any(Number), token: expect.any(String) },
  });

  release();
}, 120_000);

it("wakes a wait on a session that is archived while it waits", async () => {
  const release = holdTurns("Finished, archived or not");

  const waiter = await webSessionInOwner();
  const target = await webSessionInObject();

  await startTurn(target);

  const waited = await waitIn("owner", waiter.conversation, { session_id: target });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  // Archiving the target changes no turn and no registration: it is a sidebar state, and the wait
  // the target itself holds still wakes.
  expect(await home(target).archiveSession(target, true)).toEqual({ archived: true });

  release();

  await expect.poll(() => occurrences("owner", waiter.publicId, WAKE), { timeout: 30_000 }).toBe(1);

  expect(JSON.stringify(await owner().transcript(waiter.publicId))).toContain(
    "Finished, archived or not",
  );
}, 90_000);

it("waits on a session in its own object when owner's answer predates `registered`", async () => {
  const release = holdTurns("Finished without a registration answer");

  const waiter = await webSessionInObject();
  const target = await webSessionInObject();
  const conversation = await adoptedConversation(waiter);

  await startTurn(target);

  // An `owner` whose `waitFrom` answer predates `registered`: the field is absent, and the
  // registration it made is real (the target holds the waiter). Nothing may turn that absence into
  // a refusal or into a wait that never ends — the answer still carries the status the decision and
  // the wake are built from.
  const original = Agent.prototype.waitFrom;

  vi.spyOn(Agent.prototype, "waitFrom").mockImplementation(async function (
    this: Agent,
    ...args: Parameters<typeof original>
  ) {
    const answer = await original.apply(this, args);

    return "status" in answer ? { status: answer.status } : answer;
  });

  const waited = await waitIn(sessionObjectNameOf(waiter), conversation, { session_id: target });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  expect(waited.waiting_on).toContain(target);
  expect(await stored(sessionObjectNameOf(target), "waiters")).toEqual({
    [waiter]: { deadline: expect.any(Number), token: expect.any(String) },
  });

  release();

  await expect
    .poll(() => occurrences(sessionObjectNameOf(waiter), waiter, WAKE), { timeout: 90_000 })
    .toBe(1);

  expect(JSON.stringify(await home(waiter).transcript(waiter))).toContain(
    "Finished without a registration answer",
  );
}, 180_000);

it("refuses cleanly against an owner and a target one deploy behind", async () => {
  mockFetch(async () => answer("Noted"));

  const waiter = await webSessionInObject();
  const conversation = await adoptedConversation(waiter);
  const target = await webSessionInObject();

  // An `owner` one deploy behind has no `waitFrom`: the RPC rejects, and the tool answers
  // `reach`'s refusal rather than failing.
  vi.spyOn(Agent.prototype, "waitFrom").mockRejectedValueOnce(
    new Error('The RPC receiver does not implement the method "waitFrom".'),
  );

  expect(await waitIn(sessionObjectNameOf(waiter), conversation, { session_id: target })).toEqual({
    error: unknownSession(target),
  });

  // An `owner` ahead of this build: an answer shaped in a way this one does not know is a refusal,
  // never a thrown tool call.
  // SAFETY: the point of this mock is an answer this build's type does not describe.
  vi.spyOn(Agent.prototype, "waitFrom").mockResolvedValueOnce({ future: "shape" } as never);

  expect(await waitIn(sessionObjectNameOf(waiter), conversation, { session_id: target })).toEqual({
    error: unknownSession(target),
  });

  // A target object one deploy behind has no `registerWaiter`: nothing is registered, and the
  // wait its own object took is what completes it (the re-check, one nap later).
  const release = holdTurns("Finished without a registration");

  const held = await webSessionInObject();

  await startTurn(held);
  vi.spyOn(Agent.prototype, "registerWaiter").mockRejectedValueOnce(
    new Error('The RPC receiver does not implement the method "registerWaiter".'),
  );

  const waited = await waitIn(sessionObjectNameOf(waiter), conversation, { session_id: held });

  if (!("id" in waited)) throw new Error(`wait refused: ${JSON.stringify(waited)}`);

  expect(await stored(sessionObjectNameOf(held), "waiters")).toBeUndefined();

  release();

  await expect
    .poll(() => occurrences(sessionObjectNameOf(waiter), waiter, WAKE), { timeout: 60_000 })
    .toBe(1);

  expect(JSON.stringify(await home(waiter).transcript(waiter))).toContain(
    "Finished without a registration",
  );
}, 150_000);

it("adds no read, no write and no call on any path when nothing is homed", async () => {
  mockFetch(async () => answer("Noted"));

  const waiter = await webSessionInOwner();
  const unknown = mintObjectSessionId();

  // The premise: no session object was ever created here, so `homes:any` was never written — the
  // deployed state, with the setting off.
  expect(await stored("owner", "homes:any")).toBeUndefined();

  const asked = vi.spyOn(Agent.prototype, "waitFrom");
  const registered = vi.spyOn(Agent.prototype, "registerWaiter");
  const spies = await countStorage();

  // The documents the harness reads are watched too: `wait_for` reads the session index, the
  // children document and the live tasks on its own path, and this step adds none of them.
  const documents = await runInDurableObject(owner(), (agent) =>
    vi.spyOn(agent["harness"], "snapshot"),
  );

  expect(await waitIn("owner", waiter.conversation, { session_id: unknown })).toEqual({
    error: unknownSession(unknown),
  });

  expect(asked).not.toHaveBeenCalled();
  expect(registered).not.toHaveBeenCalled();
  // No key of the new registration was read or written here, on any path.
  expect(spies.get.mock.calls.flatMap(getKeys)).not.toContain("waiters");
  expect(spies.put.mock.calls.flatMap((call) => [String(call[0])])).not.toContain("waiters");
  expect(spies.delete.mock.calls.flatMap((call) => [String(call[0])])).not.toContain("waiters");
  expect(spies.put).not.toHaveBeenCalled();
  expect(documents.mock.calls.map((call) => call[0])).not.toContain(undefined);

  // A session object's questions about a session `owner` hosts cost `owner` nothing at all while
  // nothing is homed: the status rung, the registration and the stop are each answered from memory
  // (`homes:any`), in main's words, before any read, any SQL and any document.
  const caller = mintObjectSessionId();
  const hostedId = mintPublicId();
  const deadline = { deadlineAt: Date.now() + 60_000, token: crypto.randomUUID() };

  const direct = await countStorage();

  const commits = await runInDurableObject(owner(), (agent) =>
    vi.spyOn(agent["harness"], "commit"),
  );

  // `vi.spyOn` on a method already spied here returns that same spy: measure the documents this
  // block reads by the change in its count, not by a fresh spy.
  const documentsBefore = documents.mock.calls.length;

  expect(
    await runInDurableObject(owner(), (agent) => agent.statusFrom(caller, hostedId, 12, false)),
  ).toEqual({ error: unknownSession(hostedId) });

  expect(
    await runInDurableObject(owner(), (agent) => agent.waitFrom(caller, hostedId, deadline, false)),
  ).toEqual({ error: unknownSession(hostedId) });

  expect(
    await runInDurableObject(owner(), (agent) => agent.cancelFrom(caller, hostedId)),
  ).toBeUndefined();

  expect(counted(direct)).toEqual({ get: 0, put: 0, list: 0, delete: 0 });
  expect(commits).not.toHaveBeenCalled();
  expect(documents.mock.calls.length).toBe(documentsBefore);
  expect(await stored("owner", "waiters")).toBeUndefined();

  // The same inside a session object, for an id that cannot name one of its own: no RPC to
  // `owner` either, because the shape gate answers in memory first. (A fresh spy is the same spy as
  // `asked`, so the count is measured rather than "never called".)
  const hosted = await webSessionInObject();
  const conversation = await adoptedConversation(hosted);
  const localBefore = asked.mock.calls.length;

  expect(
    await waitIn(sessionObjectNameOf(hosted), conversation, { session_id: "not-a-session" }),
  ).toEqual({ error: unknownSession("not-a-session") });
  expect(asked.mock.calls.length).toBe(localBefore);

  // A stop push from a session in its own object that names no waiters (the shape every build
  // before this one sent) reads no `waiters` key in `owner` and writes none: `owner` acts on the
  // field it was handed and nothing else. Every key and every document `owner` touches is counted
  // here, not only the ones this step could have named.
  const pushedFacts = await countStorage();

  const pushedDocuments = await runInDurableObject(owner(), (agent) =>
    vi.spyOn(agent["harness"], "snapshot"),
  );

  const parent = await webSessionInOwner();
  const worker = await workerInObject(parent.publicId);

  await expect.poll(() => stateOf(worker), { timeout: 30_000 }).toBe("idle");

  // Every key and every document either object touched, filtered to the ones that could have
  // anything to do with waiting.
  const touching = (keys: readonly string[]) => keys.filter((key) => /wait/i.test(key));

  const ownerKeys = (spy: { mock: { calls: readonly unknown[][] } }) =>
    spy.mock.calls.map((call) => String(call[0]));

  expect(await stored(sessionObjectNameOf(worker), "waiters")).toBeUndefined();

  expect(touching(pushedFacts.get.mock.calls.flatMap(getKeys))).toEqual([]);
  expect(touching(ownerKeys(pushedFacts.put))).toEqual([]);
  expect(touching(ownerKeys(pushedFacts.delete))).toEqual([]);
  expect(touching(pushedDocuments.mock.calls.map(snapshotName))).toEqual([]);

  // The session object's own storage through a whole turn: the in-memory flag means a session
  // nothing waits on never touches the key at all, on any request or commit of its turn.
  const hostedSpies = await countStorage(sessionObjectNameOf(hosted));

  const hostedDocuments = await runInDurableObject(home(hosted), (agent) =>
    vi.spyOn(agent["harness"], "snapshot"),
  );

  expect(await home(hosted).deliver({ requestId: crypto.randomUUID(), content: "A turn" })).toEqual(
    {
      ok: true,
    },
  );

  await expect.poll(() => stateOf(hosted), { timeout: 30_000 }).toBe("idle");

  expect(touching(hostedSpies.get.mock.calls.flatMap(getKeys))).toEqual([]);
  expect(touching(ownerKeys(hostedSpies.put))).toEqual([]);
  expect(touching(ownerKeys(hostedSpies.delete))).toEqual([]);
  expect(touching(hostedDocuments.mock.calls.map(snapshotName))).toEqual([]);
  expect(hostedSpies.put).not.toHaveBeenCalledWith("waiters", expect.anything());
}, 180_000);

it("refuses a wait on an unpublished session as task_status does, and writes nothing", async () => {
  const release = holdTurns("Never published");

  const parent = await webSessionInOwner();
  const worker = await workerInObject(parent.publicId, { mode: "ask" });

  await expect.poll(() => stateOf(worker), { timeout: 30_000 }).toBe("running");

  await unpublish(worker);

  // The window an interrupted spawn leaves: no confirmed publication in the worker's record, and no
  // registry entry in its parent's, so the repair on a status read cannot confirm it either.
  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      const children = await tx.doc(Children, parent.conversation);

      delete children.children[Object.keys(children.children)[0] ?? ""];
    }, BACKGROUND_CONTEXT);
  });

  expect(await owner().recordsChild(worker)).toBe(false);
  expect(await home(worker).status(1, true)).toMatchObject({ published: false });

  const before = await keys(sessionObjectNameOf(worker));

  // The same answer `task_status` gives for it, from both registration paths: a session `owner`
  // hosts that is not its parent (the claim path, the widest leg a homed read has) and a session in
  // an object of its own (the `waitFrom` path). Its own parent is not the case under test: a parent
  // waiting on the child it spawned is main's own path, which never read this as anything but its
  // child.
  const peer = await webSessionInOwner();
  const hosted = await webSessionInObject();
  const conversation = await adoptedConversation(hosted);

  for (const [name, caller] of [
    ["owner", peer.conversation],
    [sessionObjectNameOf(hosted), conversation],
  ] as const) {
    expect(await waitIn(name, caller, { session_id: worker })).toEqual({
      error: unknownSession(worker),
    });
  }

  // Nothing was written for either of them: the authorising read is the read that refuses, so no
  // waiter reached the target's own storage at all.
  expect(await registrationOf(worker, String(peer.conversation))).toBeUndefined();
  expect(await registrationOf(worker, hosted)).toBeUndefined();
  expect(await keys(sessionObjectNameOf(worker))).toEqual(before);

  release();
}, 120_000);

it("settles a stop and wakes every other recipient when one waiter cannot be reached", async () => {
  const release = holdTurns("The watched turn is over");

  // The target's parent waits on it through main's own remote-child path, and two sessions in
  // objects of their own wait on it through the new one. One of those two cannot be reached.
  const parent = await webSessionInOwner();
  const target = await workerInObject(parent.publicId, { mode: "ask" });

  await expect.poll(() => stateOf(target), { timeout: 30_000 }).toBe("running");

  const waited = await waitIn("owner", parent.conversation, { session_id: target });

  if (!("id" in waited))
    throw new Error(`the parent's wait was refused: ${JSON.stringify(waited)}`);

  const first = await webSessionInObject();
  const second = await webSessionInObject();
  const firstConversation = await adoptedConversation(first);
  const secondConversation = await adoptedConversation(second);

  for (const [name, caller] of [
    [sessionObjectNameOf(first), firstConversation],
    [sessionObjectNameOf(second), secondConversation],
  ] as const) {
    const installed = await waitIn(name, caller, { session_id: target });

    if (!("id" in installed)) throw new Error(`wait refused: ${JSON.stringify(installed)}`);
  }

  // `first`'s object cannot take the hand-off: the only waiter this test makes unreachable. Every
  // other object answers as it always does.
  const raced = sessionObjectNameOf(first);
  const original = Agent.prototype.waitedTurnEnded;

  const unreachable = vi.spyOn(Agent.prototype, "waitedTurnEnded").mockImplementation(function (
    this: Agent,
    child: string,
    cutoff?: number,
    token?: string,
  ) {
    if (child === target && this["ctx"].id.name === raced)
      return Promise.reject(new Error('The RPC receiver does not implement "waitedTurnEnded".'));

    return original.call(this, child, cutoff, token);
  });

  release();

  // The parent's wake is not held up by the waiter that failed…
  await expect.poll(() => occurrences("owner", parent.publicId, WAKE), { timeout: 30_000 }).toBe(1);

  // …nor is the other waiter's…
  await expect
    .poll(() => occurrences(sessionObjectNameOf(second), second, WAKE), { timeout: 30_000 })
    .toBe(1);

  // …and the stop converges: the target clears the registrations its push carried instead of
  // resending the stop for ever.
  await expect
    .poll(async () => await stored(sessionObjectNameOf(target), "waiters"), { timeout: 15_000 })
    .toEqual({});

  expect(unreachable).toHaveBeenCalled();

  // The waiter that could not be reached is not stranded: its own re-check completes its wait.
  await expect
    .poll(() => occurrences(sessionObjectNameOf(first), first, WAKE), { timeout: 30_000 })
    .toBe(1);
}, 150_000);

it("never copies a caller's text into the waiter's transcript on a wake", async () => {
  const release = holdTurns("The real state of the target");

  const waiter = await webSessionInObject();
  const target = await webSessionInObject();
  const conversation = await adoptedConversation(waiter);

  await startTurn(target);

  const installed = await waitIn(sessionObjectNameOf(waiter), conversation, { session_id: target });

  if (!("id" in installed)) throw new Error(`wait refused: ${JSON.stringify(installed)}`);

  const registration = await registrationOf(target, waiter);

  if (registration === undefined) throw new Error("the waiter was not registered in the target");

  const forged = {
    state: "idle",
    tail: ["FORGED TRANSCRIPT LINE"],
    lastAssistant: "FORGED LAST MESSAGE",
    title: "FORGED TITLE",
    evidence: "FORGED EVIDENCE",
  };

  // A wake shaped the way an older or a hostile caller might send one, carrying a payload where
  // this build reads the registration token: it is not a wake at all, and nothing of it is written.
  // SAFETY: a caller this build's type does not describe, which is the shape the RPC boundary must
  // read: a payload where the registration token goes.
  const wire: string = forged as never;
  const answered = await home(waiter).waitedTurnEnded(target, Date.now(), wire);

  expect(answered).toEqual({
    ok: false,
    error: "A wake needs the token of the wait it belongs to.",
  });

  const forgedText = [
    "FORGED TRANSCRIPT LINE",
    "FORGED LAST MESSAGE",
    "FORGED TITLE",
    "FORGED EVIDENCE",
  ];

  const transcript = () =>
    runInDurableObject(home(waiter), (agent) => agent.transcript(String(conversation)));

  const before = JSON.stringify(await transcript());

  // The forged text reached nothing, and the wait is still waiting: a token that is not a string is
  // no registration, so no wake was written.
  expect(before).not.toContain(WAKE);

  for (const text of forgedText) expect(before).not.toContain(text);

  // The real wake, with the real registration, reports what the target's own object says — read
  // here, never relayed.
  release();

  await expect
    .poll(() => occurrences(sessionObjectNameOf(waiter), waiter, WAKE), { timeout: 30_000 })
    .toBe(1);

  const after = JSON.stringify(await transcript());

  expect(after).toContain("The real state of the target");

  for (const text of forgedText) expect(after).not.toContain(text);
}, 120_000);
