import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { abortAllDurableObjects, reset, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { mockFetch } from "./titles";
import { asPublicId, sessionObjectNameOf } from "./session-id";
import { sessionMetadataKey, type SessionMetadata } from "../src/model-defaults";
import { sessionOriginKey } from "../src/session-origin";
import { homeKey } from "../src/session-home";
import { remoteFactsKey, type SessionFacts } from "../src/session-facts";
import type { SessionListCounts } from "../src/session-list";
import { mintObjectSessionId, type PublicSessionId } from "../src/session-id";
import { Agent } from "../src/agent";
import { normalizeEffort } from "../src/model-capabilities";
import { Children } from "../src/coordination";
import { headers, signIn } from "./session";

/**
 * A session with no parent, in an object of its own: the workspace it starts, the workers it spawns,
 * and the pin the owner sets on it.
 *
 * The one thing only `owner`'s own records can tell apart is a session it created itself with no
 * parent (a `session-origin:` record, session-origin.ts) from any other row with no recorded parent:
 * the first starts the workspace its row states, while a row with no parent and no origin record is
 * the workspace root it has always been. These tests prove both, through the production paths and
 * real Durable Objects: the creation path `Agent.createWebSession` (#331), the facts push, the list
 * (live and stored), the row route, the spawns it makes and the pin route — each answered by the
 * object that really holds the state.
 *
 * The web session's own workspace id is read from its meta, written by the creation path; nothing
 * here writes a workspace record to `owner`, because a parentless session's workspace lives in
 * `owner` only as the id its row states.
 *
 * Real Durable Objects and real storage throughout: the two spawns below run through the production
 * spawn path (`Agent.spawnChild` → `Coordination.spawn` → `owner.createChildForSessionObject`), and
 * the fake model provider answers their runs. No test runs a shell command or a git operation.
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** An OpenAI catalogue model, so a session started here is one this build knows. */
const MODEL = "gpt-6-luna";

const owner = () => env.AGENT.getByName("owner");

/** A Codex Responses SSE stream answering `text`, as the fake provider answers a spawn's run. */
function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_parentless",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_parentless", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_parentless",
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

/** A child spawned through an object's own spawn boundary (`Agent.spawnChild`). */
async function spawnFrom(object: DurableObjectStub<Agent>, parent: string, content: string) {
  const spawned = await object.spawnChild(parent, { content, requestId: crypto.randomUUID() });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return asPublicId(spawned.id);
}

/**
 * A session object's recorded spawn depth (`session-home:depth`, agent.ts): absent for the session
 * `owner` created itself with no parent, and one hop further out for each spawn below it.
 */
function depthOf(name: string) {
  return stored<number>(name, "session-home:depth");
}

/** One value in one object's key-value storage. */
function stored<T>(name: string, key: string) {
  return runInDurableObject(env.AGENT.getByName(name), (_, state) => state.storage.get<T>(key));
}

/** One session object's own conversation id, which its storage keys are written under. */
function conversationOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), (agent) => agent["adopted"]?.conversation);
}

/** The switch a session of this kind needs: the web one alone. */
async function switchWebOn() {
  await owner().setSessionObjects(false, undefined, { web: true });
}

/** The credential the fake provider's model needs, in `owner` (its only holder). */
async function connectOpenAI() {
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      // Outlives the test, so no OAuth refresh (which would need a write) is attempted.
      expires: Date.now() + 30 * 86_400_000,
    });
  });
}

/** What a web start may carry besides its model, as the composer sends it. */
type WebStart = {
  speed?: "standard" | "fast" | "ultrafast";
  autoFallback?: boolean;
  thinkingLevel?: string;
  /** Started as an orchestrator, which its own switch gates (and which `createWebSession` records). */
  orchestrator?: boolean;
};

/** A web session, through the owner-only method the web app's composer will call. */
async function createWebSession(extra: WebStart = {}) {
  const answered = await owner().createWebSession({
    model: MODEL,
    workspace: { repository: "octo/app" },
    ...extra,
  });

  if ("error" in answered) throw new Error(`owner refused the web creation: ${answered.error}`);

  // SAFETY: every id this path mints is an object session id (mintObjectSessionId).
  return answered.publicId as PublicSessionId;
}

/** Wait for the session object's first push to land in `owner`. */
async function pushed(publicId: PublicSessionId) {
  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 20_000 })
    .toBe(true);

  return await owner().remoteFact(publicId);
}

/** One row as the sidebar serves it, by public id, from the live list path. */
async function listed(publicId: string) {
  return (await owner().sessions()).find((row) => row.id === publicId);
}

/** One row from the HTTP list a browser reads. */
async function routeRow(publicId: string) {
  const response = await SELF.fetch(`https://worker/api/sessions/${publicId}/row`, { headers });

  expect(response.status).toBe(200);

  return await response.json<{ id: string; workspaceId?: string; parentId?: string }>();
}

/** One scope's rows and its count headers, as the sidebar's own request reads them. */
async function page(scope: string) {
  const response = await SELF.fetch(`https://worker/api/sessions?scope=${scope}`, { headers });

  expect(response.status).toBe(200);

  // SAFETY: the route writes its own counts as JSON in that header (`X-Dolly-Counts`), and its own
  // roll-up is exactly `SessionListCounts`.
  const counts = JSON.parse(response.headers.get("X-Dolly-Counts") ?? "{}") as SessionListCounts;

  return {
    rows: await response.json<{ id: string; pinnedAt?: number; workspaceId?: string }[]>(),
    counts,
    pinned: Number(response.headers.get("X-Dolly-Pinned") ?? "0"),
  };
}

/** One session `owner` hosts, with a prompt, as `startSession` seeds one. */
async function seedLocalSession() {
  return await runInDurableObject(owner(), async (agent) => {
    const conversation = await agent["harness"].commit(
      (tx) => tx.createConversation({ ownership: { kind: "ownerless" } }),
      BACKGROUND_CONTEXT,
    );

    await agent["harness"].commit(async (tx) => {
      await tx.appendEntry(conversation.id, {
        kind: "pi.input",
        model: [{ role: "user", content: "Local session", timestamp: 1 }],
      });
    }, BACKGROUND_CONTEXT);

    return String(conversation.id);
  });
}

/** Set one session's sidebar choice, through the route a browser uses. */
async function choose(id: string, patch: { pinned: boolean }) {
  const response = await SELF.fetch(`https://worker/api/sessions/${id}`, {
    method: "PUT",
    body: JSON.stringify(patch),
    headers: { ...headers, "Content-Type": "application/json" },
  });

  expect(response.status).toBe(200);

  return await response.json<{ pinned?: boolean; pinnedAt?: number }>();
}

beforeEach(async () => {
  await reset();
  await signIn();
  await connectOpenAI();
  await switchWebOn();

  // The two spawns below run a worker's first turn, which the fake provider answers; the other
  // tests prompt nothing, so for them the fake is in place and unused.
  mockFetch(async () => answer("Noted"));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await abortAllDurableObjects();
});

it("keeps a parentless web session's own workspace on every row it serves", async () => {
  const publicId = await createWebSession();
  const home = sessionObjectNameOf(publicId);
  const conversation = await conversationOf(home);

  expect(conversation).toBeDefined();

  // SAFETY: a session object's adopted conversation is a Pi conversation id.
  const metadata = await stored<SessionMetadata>(home, sessionMetadataKey(conversation!));

  // The creation path gives it a workspace of its own, before it ever reports.
  expect(metadata?.workspaceId).toEqual(expect.any(String));

  const pushedFacts = await pushed(publicId);

  // Its own row states that workspace, and `owner`'s records let it stand: the origin record the
  // creation wrote with its home says it has no parent.
  expect(pushedFacts?.row.workspaceId).toBe(metadata?.workspaceId);
  expect(await stored("owner", sessionOriginKey(publicId))).toMatchObject({ kind: "web" });
  expect(pushedFacts?.ownWorkspace).toBe(true);

  // The stored value keeps the push's own workspace id, one key more than the push writes: the
  // first push is still 4 gets / 2 puts / 1 list (`test/session-origin.test.ts` pins those numbers).
  const facts = await stored<SessionFacts>("owner", remoteFactsKey(publicId));

  expect(facts?.row.workspaceId).toBe(metadata?.workspaceId);

  // The live list: a root in the workspace it starts, not in a workspace named after itself.
  const live = await listed(publicId);

  expect(live).toMatchObject({ id: publicId, workspaceId: metadata?.workspaceId });
  expect(live?.parentId).toBeUndefined();

  // The stored list path, which is what a browser's list request reads.
  const active = await page("active");

  expect(active.rows.find((row) => row.id === publicId)?.workspaceId).toBe(metadata?.workspaceId);

  // The row route: answered by the session's own object, from its own conversation, and the same
  // row `owner` answers for it — one row, workspace included.
  const route = await routeRow(publicId);
  const fromOwner = await owner().remoteSessionRow(publicId);

  const fromObject = await runInDurableObject(env.AGENT.getByName(home), (agent) =>
    agent.sessionRow(publicId),
  );

  expect(route.workspaceId).toBe(metadata?.workspaceId);
  expect(fromOwner?.workspaceId).toBe(metadata?.workspaceId);
  expect(fromObject?.workspaceId).toBe(metadata?.workspaceId);
  expect(fromObject).toEqual(fromOwner);
  expect(route).toEqual(JSON.parse(JSON.stringify(fromOwner)));
}, 40_000);

it("groups a worker of a parentless session in its workspace, and answers its route the same row", async () => {
  const parent = await createWebSession();
  const parentFacts = await pushed(parent);
  const workspace = parentFacts?.row.workspaceId;

  expect(workspace).toEqual(expect.any(String));

  // A real spawn from the parentless session: its own object runs it, `owner` mints the worker's
  // id, records its home and its `child-parent:` edge, and the worker's own object adopts it. The
  // parent records no depth, so it spawns as the top of its own tree (agent.ts).
  const worker = await spawnFrom(
    env.AGENT.getByName(sessionObjectNameOf(parent)),
    parent,
    "A worker",
  );

  // Its own object states a workspace of its own: a worker's push cannot decide that, and `owner`
  // drops it exactly as it always has. What it pushes states no parentless flag either — only
  // `owner`'s origin record sets that, and a spawn writes none.
  const pushedWorker = await pushed(worker);

  expect(Object.hasOwn(pushedWorker ?? {}, "ownWorkspace")).toBe(false);
  expect(pushedWorker?.row.workspaceId).not.toBe(workspace);

  // Served, it joins the parentless parent's workspace rather than its own, and nests under it: a
  // root in that workspace, and its workers follow it there.
  const live = await listed(worker);

  expect(live).toMatchObject({ id: worker, parentId: parent, workspaceId: workspace });
  expect(live?.workspaceId).not.toBe(pushedWorker?.row.workspaceId);

  const active = await page("active");

  expect(active.rows.find((row) => row.id === worker)).toMatchObject({
    parentId: parent,
    workspaceId: workspace,
  });
  expect(active.rows.find((row) => row.id === parent)?.workspaceId).toBe(workspace);

  // The row route answers the same row, workspace included: the one the list shows for this worker
  // (its parentless parent's workspace), never the worker's own id — which is what the route
  // answered for a worker under a parentless parent before this change. `owner`'s reference row for
  // the same session is the third answer, and is the same one.
  const route = await routeRow(worker);
  const fromOwner = await owner().remoteSessionRow(worker);

  expect(route.workspaceId).toBe(workspace);
  expect(route.parentId).toBe(parent);
  expect(fromOwner).toMatchObject({ id: worker, parentId: parent, workspaceId: workspace });
  expect(route).toEqual(JSON.parse(JSON.stringify(fromOwner)));
}, 60_000);

it("spawns a worker from a parentless session, lets it spawn one, and refuses the next", async () => {
  const parent = await createWebSession();

  await pushed(parent);

  // A session `owner` created itself with no parent records no spawn depth: it is the top of its
  // own tree, and spawns as a session at the top does.
  expect(await depthOf(sessionObjectNameOf(parent))).toBeUndefined();

  const worker = await spawnFrom(
    env.AGENT.getByName(sessionObjectNameOf(parent)),
    parent,
    "One level down",
  );

  // One hop out from the top, recorded by its own adoption.
  expect(await depthOf(sessionObjectNameOf(worker))).toBe(1);

  const grandchild = await spawnFrom(
    env.AGENT.getByName(sessionObjectNameOf(worker)),
    worker,
    "Two levels down",
  );

  expect(await depthOf(sessionObjectNameOf(grandchild))).toBe(2);

  // Two hops from the session `owner` created is the whole depth a spawn chain may have, exactly as
  // it is for a tree `owner` hosts: the grandchild may not delegate further.
  const refused = await env.AGENT.getByName(sessionObjectNameOf(grandchild)).spawnChild(
    grandchild,
    { content: "One level too far", requestId: crypto.randomUUID() },
  );

  expect(refused).toMatchObject({ error: expect.stringContaining("2 spawn hops") });
}, 60_000);

it("keeps a parentless session out of the worker inheritance its own workers get", async () => {
  // A web root running Fast, at the lowest effort, with auto-fallback off: a top-level session
  // `owner` hosts in the same shape starts its children on the owner's worker settings (none here),
  // so its child gets the owner's default effort, standard speed and the default auto-fallback —
  // `test/worker-settings.test.ts` pins that. This session is at the top of its own tree, so it must
  // not hand its own effort, speed and fallback down as a spawned worker does.
  const parent = await createWebSession({
    speed: "fast",
    autoFallback: false,
    thinkingLevel: "off",
  });

  await pushed(parent);

  const conversation = await conversationOf(sessionObjectNameOf(parent));

  const parentMeta = await stored<SessionMetadata>(
    sessionObjectNameOf(parent),
    sessionMetadataKey(conversation!),
  );

  // The session really is running Fast, at "off", with fallback off: the record the creation wrote.
  expect(parentMeta).toMatchObject({ speed: "fast", autoFallback: false });
  expect(await effortOf(sessionObjectNameOf(parent))).toBe("off");

  const worker = await spawnFrom(
    env.AGENT.getByName(sessionObjectNameOf(parent)),
    parent,
    "At the defaults",
  );

  const workerConversation = await conversationOf(sessionObjectNameOf(worker));

  // SAFETY: a session object's adopted conversation is a Pi conversation id.
  const workerMeta = await stored<SessionMetadata>(
    sessionObjectNameOf(worker),
    sessionMetadataKey(workerConversation!),
  );

  // A spawned worker records that it was spawned, and nothing about speed or fallback: the two
  // values it would have inherited from a Fast parent.
  expect(workerMeta?.spawned).toBe(true);
  expect(workerMeta?.speed).toBeUndefined();
  expect(workerMeta?.autoFallback).toBeUndefined();

  // Its effort is the one a child of a top-level session starts on — the model's own default, which
  // is what a conversation is configured with when the spawn names no effort — never the "off" its
  // parent runs at.
  expect(await effortOf(sessionObjectNameOf(worker))).toBe(normalizeEffort(MODEL, undefined));
}, 60_000);

it("refuses a root that claims one hop out, and only accepts the depth its records settle", async () => {
  const parent = await createWebSession();

  await pushed(parent);

  // A session `owner` created itself is recorded at the top of its own tree. A create naming it one
  // hop out would make its child two hops from the top and unable to delegate, so it is refused
  // rather than honoured: `owner` decides the depth from its own records, never from the caller.
  const claimed = await owner().createChildForSessionObject({
    spawnKey: crypto.randomUUID(),
    parentPublicId: parent,
    model: `openai/${MODEL}`,
    prompt: "One hop too deep",
    requestId: crypto.randomUUID(),
    workspace: {
      checkout: { kind: "none" as const },
      keepsAskOwner: false,
      start: {},
      title: "One hop too deep",
    },
    mode: "code",
    depth: 1,
  });

  expect(claimed).toMatchObject({
    error: expect.stringContaining("is recorded at 0"),
  });

  // Nothing was created for it.
  expect(
    await runInDurableObject(owner(), async (_, state) => [
      ...(await state.storage.list({ prefix: `spawn:${parent}:` })).keys(),
    ]),
  ).toEqual([]);

  // The same records accept the depth it does settle, and the child it makes records one hop out.
  const child = await spawnFrom(
    env.AGENT.getByName(sessionObjectNameOf(parent)),
    parent,
    "At the top",
  );

  expect(await depthOf(sessionObjectNameOf(child))).toBe(1);
}, 60_000);

it("stops answering a parent's id once that parent's own push lands, even if a row was read before it", async () => {
  const parent = await createWebSession();
  const facts = await pushed(parent);
  const workspace = facts?.row.workspaceId;

  expect(workspace).toEqual(expect.any(String));

  const worker = await spawnFrom(
    env.AGENT.getByName(sessionObjectNameOf(parent)),
    parent,
    "Read early",
  );

  await pushed(worker);

  // The parent's facts are what `owner` answers a child's row origin with. Take them away, as the
  // window between a web root's creation and its first push does: the route now answers the
  // parent's id, exactly as the list does while the parent has no workspace to give.
  await runInDurableObject(owner(), (_, state) => state.storage.delete(remoteFactsKey(parent)));

  expect((await routeRow(worker)).workspaceId).toBe(parent);

  // The push lands. The worker's object reads the row again: the answer is the parent's workspace,
  // because the earlier, pending answer was not remembered for the object's life.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put(remoteFactsKey(parent), facts!),
  );

  expect((await routeRow(worker)).workspaceId).toBe(workspace);
  expect((await listed(worker))?.workspaceId).toBe(workspace);
}, 60_000);

/** The effort one session object's own conversation is configured with, as its agent reports it. */
function effortOf(name: string) {
  return runInDurableObject(env.AGENT.getByName(name), async (agent) => {
    const adopted = agent["adopted"];

    if (adopted === undefined) throw new Error(`${name} hosts no session`);

    const conversation = await agent["harness"].conversation(
      adopted.conversation,
      BACKGROUND_CONTEXT,
    );

    if (!conversation) throw new Error("the adopted conversation is gone");

    return (await conversation.agent(BACKGROUND_CONTEXT)).thinkingLevel;
  });
}

/** `owner`'s own count of one RPC, by the name its meter keeps (rows-meter.ts). */
async function ownerCalls(name: string) {
  return await runInDurableObject(owner(), (agent) => {
    // SAFETY: rows-meter.ts keeps `calls` as a Map of counter name to count; this reads it as is.
    const counted = agent["rows"]["calls"] as Map<string, number>;

    return counted.get(name) ?? 0;
  });
}

it("serves a row from an answer with no pending field, as an owner built before this change gives", async () => {
  const parent = await createWebSession();

  await pushed(parent);

  const worker = await spawnFrom(
    env.AGENT.getByName(sessionObjectNameOf(parent)),
    parent,
    "From an older owner",
  );

  await pushed(worker);

  // What an `owner` of the previous build answers for this child's row origin: no workspace (it never
  // looked one up for a parent that lives in an object of its own) and no `pendingWorkspace`, the
  // field this change adds. Its records are what produces that answer here — with neither the
  // parent's facts nor its origin record, there is nothing that would say the workspace is on its
  // way, so the answer is the old shape, settled.
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.delete(remoteFactsKey(parent));
    await state.storage.delete(sessionOriginKey(parent));
  });

  const before = await ownerCalls("ownerServices.rowOrigin");

  // The field is optional on the reading side, so this is a settled answer, never one passed on as
  // `undefined`: the route answers the parent's id exactly as main did.
  expect((await routeRow(worker)).workspaceId).toBe(parent);

  // And it is kept, as main kept it: the next row costs `owner` no second ask.
  expect((await routeRow(worker)).workspaceId).toBe(parent);
  expect(await ownerCalls("ownerServices.rowOrigin")).toBe(before + 1);
}, 60_000);

it("fails a top-of-tree spawn closed when owner is a build that still refuses that depth", async () => {
  const parent = await createWebSession();

  await pushed(parent);

  // `owner` on the previous build answers the one thing it did for this spawn: a refusal, because it
  // required a depth of at least one. The session object surfaces it and creates nothing — the
  // deploy window costs a failed spawn, never a session without a recorded home.
  expect(Object.hasOwn(Agent.prototype, "createChildForSessionObject")).toBe(true);

  vi.spyOn(Agent.prototype, "createChildForSessionObject").mockResolvedValue({
    error: "A session in its own object spawns from at least one hop out.",
  });

  const refused = await env.AGENT.getByName(sessionObjectNameOf(parent)).spawnChild(parent, {
    content: "Too shallow for that owner",
    requestId: crypto.randomUUID(),
  });

  expect(refused).toMatchObject({ error: expect.stringContaining("at least one hop") });

  // Nothing was minted and nothing was recorded: the parent's registry is still empty, and `owner`
  // holds no spawn claim for it.
  expect(
    await runInDurableObject(owner(), async (_, state) => [
      ...(await state.storage.list({ prefix: `spawn:${parent}:` })).keys(),
    ]),
  ).toEqual([]);
  expect(
    await runInDurableObject(env.AGENT.getByName(sessionObjectNameOf(parent)), async (agent) => {
      const adopted = agent["adopted"];

      if (adopted === undefined) throw new Error("the parent hosts no session");

      return agent["harness"].snapshot(Children, adopted.conversation, BACKGROUND_CONTEXT);
    }),
  ).toMatchObject({ children: {} });
}, 60_000);

it("ignores a pushed workspace id for a row with no parent and no origin record", async () => {
  const id = mintObjectSessionId();

  // A home with no parent and no origin record: the one shape the facts push refuses, so a value
  // can only be there if something else wrote it (a corrupt write, or a record from before this
  // change). It is the row the merge has always treated as a workspace root of its own.
  const written: SessionFacts = {
    publicId: id,
    seq: 1,
    row: {
      id,
      model: MODEL,
      title: "A row with no records",
      repository: "",
      updatedAt: Date.now(),
      workspaceId: "unused",
    },
    running: false,
    at: Date.now(),
  };

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [remoteFactsKey(id)]: written,
      // The routing gate's own flag: a deployment with any remote session has it, and the list only
      // merges remote rows when it is set.
      "homes:any": true,
    }),
  );

  // Stored byte for byte: nothing rewrites an existing value, and no parentless flag is inferred
  // from a row that has none.
  expect(await stored("owner", remoteFactsKey(id))).toEqual(written);
  expect(Object.hasOwn(written, "ownWorkspace")).toBe(false);
  expect(await pushed(id)).toEqual(written);

  // Served as it always was: a root of its own id, whichever workspace its row states.
  expect(await listed(id)).toMatchObject({ id, workspaceId: id });
  expect((await page("all")).rows.find((row) => row.id === id)?.workspaceId).toBe(id);
}, 40_000);

it("pins an object-hosted session exactly as owner-hosted one, and stores the pin in its own object", async () => {
  const publicId = await createWebSession();
  const home = sessionObjectNameOf(publicId);

  await pushed(publicId);

  // An owner-hosted session to compare with, and the counts the sidebar holds before any pin.
  const local = await seedLocalSession();
  const before = (await page("active")).counts;
  const localBefore = (await page("all")).rows;

  expect(localBefore.find((row) => row.id === local)?.pinnedAt).toBeUndefined();

  // Pinning the object-hosted session is a `routedWrite` to the object that hosts it: the choice is
  // written to that object's own metadata, and the fresh row it pushes carries the pin.
  const pinned = await choose(publicId, { pinned: true });

  expect(pinned).toMatchObject({ pinned: true });
  expect(pinned.pinnedAt).toBeGreaterThan(0);

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.row.pinnedAt, { timeout: 20_000 })
    .toBe(pinned.pinnedAt);

  const conversation = await conversationOf(home);

  // Stored where it is really held: the session's own meta, keyed by its own conversation. Nothing
  // about the pin is written in `owner` beside the row the object pushes.
  // SAFETY: a session object's adopted conversation is a Pi conversation id.
  const meta = await stored<SessionMetadata>(home, sessionMetadataKey(conversation!));

  expect(meta?.pinnedAt).toBe(pinned.pinnedAt);
  // `owner`'s key of that number is its own conversation's meta (a session object numbers its one
  // conversation from one too), and the pin did not land there: the choice is the object's own.
  expect(
    (await stored<SessionMetadata>("owner", sessionMetadataKey(conversation!)))?.pinnedAt,
  ).toBeUndefined();

  // The active row carries the pin, as an owner-hosted session's does, and no count moves (a pin is
  // not a scope: only a pinned review is, and a session in its own object is never one).
  const after = await page("active");

  expect(after.rows.find((row) => row.id === publicId)?.pinnedAt).toBe(pinned.pinnedAt);
  expect(after.counts).toEqual(before);
  expect(after.pinned).toBe(0);
  expect((await page("pinned")).rows).toEqual([]);

  // The same pin on an owner-hosted session, through the same route: its row carries it, its counts
  // are the same ones (moved by one active row, never by Pinned), and the pinned projection - which
  // is for pinned reviews the active scope leaves out - holds neither.
  const localPinned = await choose(local, { pinned: true });

  expect(localPinned.pinnedAt).toBeGreaterThan(0);

  const localPage = await page("active");
  const localRow = localPage.rows.find((row) => row.id === local);

  expect(localRow?.pinnedAt).toBe(localPinned.pinnedAt);
  expect(localPage.pinned).toBe(0);
  expect((await page("pinned")).rows).toEqual([]);

  // Unpinning the object-hosted one takes the pin off its row, and leaves the counts where they were.
  const unpinned = await choose(publicId, { pinned: false });

  expect(unpinned).toEqual({ pinned: false });

  await expect
    .poll(async () => (await owner().remoteFact(publicId))?.row.pinnedAt, { timeout: 20_000 })
    .toBeUndefined();

  const restored = await page("active");

  expect(restored.rows.find((row) => row.id === publicId)?.pinnedAt).toBeUndefined();
  expect(restored.counts).toEqual(before);
  expect(restored.pinned).toBe(0);
}, 60_000);

it("keeps orchestrator and its area only as owner's own record states them", async () => {
  // A plain web session, hosted in its own object, whose push claims to be an orchestrator: the
  // claim is dropped, because the origin record `owner` wrote for it says it was not started as one.
  const plain = await createWebSession();
  const plainFacts = await pushed(plain);

  if (plainFacts === undefined) throw new Error("the session pushed no facts");

  await owner().sessionFacts({
    ...plainFacts,
    seq: plainFacts.seq + 1,
    running: false,
    row: { ...plainFacts.row, orchestrator: true, area: "A forged area" },
  });

  const forged = await stored<SessionFacts>("owner", remoteFactsKey(plain));

  expect(forged?.row.orchestrator).toBeUndefined();
  expect(forged?.row.area).toBeUndefined();
  expect((await listed(plain))?.orchestrator).toBeUndefined();

  // The other direction: an orchestrator `owner` recorded as one stays one when a push omits the
  // flag — the shape an object built before its own meta carried it would send — and keeps no area
  // it did not state (only the object hosting the session can read the owner's first message).
  await owner().setSessionObjects(false, undefined, { orchestrator: true });

  const lead = await createWebSession({ orchestrator: true });

  // Prompted first, so its row really has an area: without one, the assertion below that an
  // old-shape push leaves no area would hold vacuously.
  const prompted = await SELF.fetch(`https://worker/api/sessions/${lead}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      content: "Own the public API in api/\nand keep it green",
      requestId: crypto.randomUUID(),
    }),
  });

  expect(prompted.status).toBe(202);
  await expect
    .poll(async () => (await owner().remoteFact(lead))?.row.area, {
      timeout: 20_000,
      interval: 100,
    })
    .toBe("Own the public API in api/");

  const leadFacts = await pushed(lead);

  if (leadFacts === undefined) throw new Error("the orchestrator pushed no facts");

  const { orchestrator: _pushed, area: _pushedArea, ...older } = leadFacts.row;

  expect(leadFacts.row.orchestrator).toBe(true);
  expect(leadFacts.row.area).toBe("Own the public API in api/");
  expect(await stored("owner", sessionOriginKey(lead))).toMatchObject({ orchestrator: true });

  // Nothing may push while the stored row is read: the session's own next push would carry its
  // area again and the old-shape one below would be judged against that, not against what it stated.
  await abortAllDurableObjects();

  await owner().sessionFacts({
    ...leadFacts,
    seq: leadFacts.seq + 1,
    running: false,
    row: { ...older, id: lead },
  });

  const kept = await stored<SessionFacts>("owner", remoteFactsKey(lead));

  expect(kept?.row.orchestrator).toBe(true);
  expect(kept?.row.area).toBeUndefined();
  expect((await listed(lead))?.orchestrator).toBe(true);
}, 60_000);

it("clips an over-long pushed area to the bound the object applies to a title", async () => {
  await owner().setSessionObjects(false, undefined, { orchestrator: true });

  const lead = await createWebSession({ orchestrator: true });
  const facts = await pushed(lead);

  if (facts === undefined) throw new Error("the orchestrator pushed no facts");

  // A push is unauthenticated, so the area it states is a string `owner` must bound itself rather
  // than trust: the object clips the title this is read from to 80 characters, and so does `owner`.
  // Nothing may push over it while this is read.
  await abortAllDurableObjects();

  await owner().sessionFacts({
    ...facts,
    seq: facts.seq + 1,
    running: false,
    row: { ...facts.row, orchestrator: true, area: `${"a".repeat(200)}` },
  });

  const kept = await stored<SessionFacts>("owner", remoteFactsKey(lead));
  const bounded = "a".repeat(80);

  expect(kept?.row.area).toBe(bounded);
  expect((await listed(lead))?.area).toBe(bounded);
}, 60_000);

it("masks a pushed area before clipping it, as the object masks the title it is read from", async () => {
  await owner().setSessionObjects(false, undefined, { orchestrator: true });

  const lead = await createWebSession({ orchestrator: true });
  const facts = await pushed(lead);

  if (facts === undefined) throw new Error("the orchestrator pushed no facts");

  await abortAllDurableObjects();

  // Masking lengthens this one — `sk-ant-…` becomes a 24-character marker — so a row that clipped
  // first would store the raw token's first characters, a cut secret that no longer matches, and
  // would still be longer than the bound after masking. Both halves of the order are asserted.
  const raw = `${"a".repeat(72)}sk-ant-${"b".repeat(40)}`;

  await owner().sessionFacts({
    ...facts,
    seq: facts.seq + 1,
    running: false,
    row: { ...facts.row, orchestrator: true, area: raw },
  });

  const kept = await stored<SessionFacts>("owner", remoteFactsKey(lead));

  expect(kept?.row.area).toBe(`${"a".repeat(72)}[redacted Anthropic token]`.slice(0, 80));
  expect(kept?.row.area).toHaveLength(80);
  expect(kept?.row.area).not.toContain("sk-ant-");
}, 60_000);

it("hands a parentless web root's MCP scope to its grandchild unchanged", async () => {
  // Two servers, as Settings stores them: the root's answer must be both of them, and the
  // grandchild's the same, not a narrowed copy and not nothing.
  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("mcp:servers", {
      linear: { type: "http", id: "linear-1", url: "https://mcp.linear.example/mcp" },
      posthog: { type: "http", id: "posthog-1", url: "https://mcp.posthog.example/mcp" },
    }),
  );

  const root = await createWebSession();

  await pushed(root);

  // Two spawns, each from the object hosting its parent: the root `owner` created itself, then the
  // worker it spawned, so all three sessions live in objects of their own.
  const worker = await spawnFrom(
    env.AGENT.getByName(sessionObjectNameOf(root)),
    root,
    "One hop down",
  );

  expect(await stored("owner", homeKey(worker))).toBe(sessionObjectNameOf(worker));

  const grandchild = await spawnFrom(
    env.AGENT.getByName(sessionObjectNameOf(worker)),
    worker,
    "Two hops down",
  );

  expect(await stored("owner", homeKey(grandchild))).toBe(sessionObjectNameOf(grandchild));

  // The root's scope: a web session with no automation run gets every server (`workerScope` in
  // agent.ts), and the servers come with it.
  const fromRoot = await owner().ownerMcp(root);

  expect(fromRoot.scope).toEqual({});
  expect(Object.keys(fromRoot.servers).sort()).toEqual(["linear", "posthog"]);

  // Two hops away, the walk ends at the same origin record, so the grandchild borrows exactly what
  // its root may: the same scope, the same servers. A grandchild cannot borrow more than its root,
  // and here there is nothing to borrow less of.
  const fromGrandchild = await owner().ownerMcp(grandchild);

  expect(fromGrandchild.scope).toEqual(fromRoot.scope);
  expect(Object.keys(fromGrandchild.servers).sort()).toEqual(["linear", "posthog"]);

  // Why this tree has no narrowed variant, rather than one this test leaves out: the only narrowing
  // `workerScope` applies is the automation run of the conversation the walk ends at in `owner`
  // (`host.parent`, read from `owner`'s own harness), and a session `owner` created in an object of
  // its own has no conversation here — the walk ends at its origin record with no `parent` at all.
  // An automation's run is a conversation in `owner` (automations.ts creates it there), so a run's
  // root is always `owner`-hosted; its workers and grandchildren are the shapes a run narrows, and
  // `test/session-object.test.ts` pins that they still are.
  expect(await runInDurableObject(owner(), (agent) => agent["hostedFrom"](root))).toEqual({
    origin: { kind: "web" },
  });
  expect(await stored("owner", `session:${root}`)).toBeUndefined();
}, 60_000);

it("keeps spawning from a web root once the web switch and then the setting are off", async () => {
  // A session `owner` created itself, in an object of its own: the switches gate where sessions
  // that start in `owner` go, never whether a session already in an object of its own may spawn.
  const root = await createWebSession();

  await pushed(root);

  expect(await stored("owner", homeKey(root))).toBe(sessionObjectNameOf(root));

  const spawning = env.AGENT.getByName(sessionObjectNameOf(root));

  // The web switch off, with the whole setting still on.
  expect(await owner().setSessionObjects(true, undefined, { web: false })).toMatchObject({
    enabled: true,
    web: false,
  });

  const first = await spawnFrom(spawning, root, "With the web switch off");

  // The child is in an object of its own, recorded where the spawn put it: a spawn from a session
  // object is not a start the switches decide. They are read by `startSession` and `createWebSession`
  // only, and neither runs for this child.
  expect(await stored("owner", homeKey(first))).toBe(sessionObjectNameOf(first));
  expect(await depthOf(sessionObjectNameOf(first))).toBe(1);

  // And the whole setting off: still a spawn, still an object of its own.
  expect(await owner().setSessionObjects(false)).toMatchObject({ enabled: false });

  const second = await spawnFrom(spawning, root, "With the setting off");

  expect(await stored("owner", homeKey(second))).toBe(sessionObjectNameOf(second));
  expect(await depthOf(sessionObjectNameOf(second))).toBe(1);

  // Both are the root's children, one hop out, as a spawn from any top-of-tree session is: the
  // parent's own registry holds them, and its list serves them.
  expect(await spawning.children(root)).toMatchObject({
    total: 2,
    children: expect.arrayContaining([
      expect.objectContaining({ id: first, title: "With the web switch off" }),
      expect.objectContaining({ id: second, title: "With the setting off" }),
    ]),
  });
}, 60_000);
