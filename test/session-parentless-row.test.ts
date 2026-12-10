import { env } from "cloudflare:workers";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { abortAllDurableObjects, reset, runInDurableObject, SELF } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { mockFetch } from "./titles";
import { sessionObjectNameOf } from "./session-id";
import { sessionMetadataKey, type SessionMetadata } from "../src/model-defaults";
import { homeKey } from "../src/session-home";
import { sessionOriginKey } from "../src/session-origin";
import { remoteFactsKey, remoteParentKey, type SessionFacts } from "../src/session-facts";
import type { SessionListCounts } from "../src/session-list";
import { mintObjectSessionId, type PublicSessionId } from "../src/session-id";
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
 * (live and stored), the row route, and the pin route — each answered by the object that really
 * holds the state.
 *
 * The web session's own workspace id is read from its meta, written by the creation path; nothing
 * here writes a workspace record to `owner`, because a parentless session's workspace lives in
 * `owner` only as the id its row states.
 *
 * Real Durable Objects and real storage throughout. No test prompts a session, so no model is
 * called: the fake provider is installed and unused, and no test runs a shell command or a git
 * operation.
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** An OpenAI catalogue model, so a session started here is one this build knows. */
const MODEL = "gpt-6-luna";

const owner = () => env.AGENT.getByName("owner");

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

/** A web session, through the owner-only method the web app's composer will call. */
async function createWebSession() {
  const answered = await owner().createWebSession({
    model: MODEL,
    workspace: { repository: "octo/app" },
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

  // No test prompts a session, so nothing calls the provider; the fake is in place so an object
  // that decides to (a title, a cheap one-shot) answers the same way in every run.
  mockFetch(async () => new Response("{}", { headers: { "Content-Type": "application/json" } }));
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

it("groups a worker of a parentless session in its workspace, and ignores the worker's own push", async () => {
  const parent = await createWebSession();
  const parentFacts = await pushed(parent);
  const workspace = parentFacts?.row.workspaceId;

  expect(workspace).toEqual(expect.any(String));

  // The edge a spawn from the parent would write: a home and a `child-parent:` naming it, and
  // nothing else (a worker has no origin record). The records are written directly because a spawn
  // *from* a session `owner` created itself does not work yet: its object adopts with no parent
  // depth, so `createChildForSessionObject` refuses the `depth: 0` a spawn from it sends
  // (agent.ts). The merge is what this test is about — the path that produces the edge once it can
  // is a later change — and the push below goes through the real facts boundary.
  const worker = mintObjectSessionId();

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put({
      [homeKey(worker)]: sessionObjectNameOf(worker),
      [remoteParentKey(worker)]: parent,
      "homes:any": true,
    }),
  );

  // Its own object states a workspace of its own: a worker's push cannot decide that, and `owner`
  // drops it exactly as it always has.
  expect(
    await owner().sessionFacts({
      publicId: worker,
      seq: 1,
      row: {
        id: worker,
        model: MODEL,
        title: "A worker",
        repository: "",
        updatedAt: Date.now(),
        workspaceId: "unused",
      },
      running: false,
      at: Date.now(),
    }),
  ).toEqual({ stored: true, woke: true });

  const storedWorker = await stored<SessionFacts>("owner", remoteFactsKey(worker));

  // What was stored is the push, field for field — the pushed workspace id included — and no
  // parentless flag: only `owner`'s origin record sets that, and a spawn writes none.
  expect(storedWorker?.row.workspaceId).toBe("unused");
  expect(Object.hasOwn(storedWorker ?? {}, "ownWorkspace")).toBe(false);
  expect(await owner().remoteFact(worker)).toEqual(storedWorker);

  // Served, it joins the parentless parent's workspace rather than the pushed one, and nests under
  // it: a root in that workspace, and its workers follow it there.
  const live = await listed(worker);

  expect(live).toMatchObject({ id: worker, parentId: parent, workspaceId: workspace });
  expect(live?.workspaceId).not.toBe("unused");

  const active = await page("active");

  expect(active.rows.find((row) => row.id === worker)).toMatchObject({
    parentId: parent,
    workspaceId: workspace,
  });
  expect(active.rows.find((row) => row.id === parent)?.workspaceId).toBe(workspace);
}, 40_000);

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
