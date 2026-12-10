import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";
import { resetSessionHomesForTests } from "../src/session-home";
import type { SessionFacts } from "../src/session-facts";
import { buildSessionRow, type SessionListCounts, type RowPreload } from "../src/session-list";
import { sessionMetadataKey } from "../src/model-defaults";
import type { SavedSession } from "../src/session-contracts";
import { ConversationWorkspace, workspaceConfig } from "../src/workspace";

/**
 * Sidebar housekeeping for a session that runs in its own Durable Object: archive, "keep in
 * sidebar", pin, seen, a rename and its model settings are the session's own metadata, so they are
 * applied by the object that hosts it (which pushes the fresh row) and never by `owner`. The rows,
 * scopes and count badges `owner` serves are asserted from what that object pushed.
 *
 * Real Durable Objects, real storage and the real Worker routes throughout: only the model's HTTP
 * responses are faked. No container runs here, so no shell command or git operation is exercised.
 */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** A Codex Responses SSE stream answering `text`. */
function answer(text: string) {
  const item = {
    type: "message",
    id: "msg_choices",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };

  const events = [
    {
      type: "response.created",
      response: { id: "resp_choices", status: "in_progress", output: [] },
    },
    { type: "response.output_item.done", output_index: 0, item },
    {
      type: "response.completed",
      response: {
        id: "resp_choices",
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

/** A model error, as a provider refusing the request answers: the run fails (`attention.ts`). */
const failure = () =>
  new Response(JSON.stringify({ error: { message: "Invalid request: bad tool" } }), {
    status: 400,
    headers: { "Content-Type": "application/json" },
  });

const owner = () => env.AGENT.getByName("owner");

/** The public id of a session `owner` created, as the composer would. */
async function createSession() {
  const created = await owner().createSession({});

  if (!("id" in created)) throw new Error("owner could not create a session");

  return created.id;
}

/** A worker spawned through `owner`'s own spawn boundary, with the setting on. */
async function remoteChild(content = "Do the thing") {
  await owner().setSessionObjects(true);

  const parent = await createSession();
  const spawned = await owner().spawnChild(parent, { content, requestId: crypto.randomUUID() });

  if (!spawned || "error" in spawned) throw new Error(`spawn refused: ${JSON.stringify(spawned)}`);

  return { parent, publicId: spawned.id };
}

/** The facts `owner` holds for a remote session, once its object has pushed them. */
async function factsOf(publicId: string): Promise<SessionFacts> {
  await expect
    .poll(async () => (await owner().remoteFact(publicId)) !== undefined, { timeout: 15_000 })
    .toBe(true);

  const facts = await owner().remoteFact(publicId);

  if (facts === undefined) throw new Error(`owner holds no facts for ${publicId}`);

  return facts;
}

/** One list page as the sidebar reads it: the rows it shows and the badges it announces. */
async function page(scope: string) {
  const response = await SELF.fetch(`https://worker/api/sessions?scope=${scope}`, { headers });

  expect(response.status).toBe(200);

  const announced = response.headers.get("X-Dolly-Counts") ?? "{}";

  // SAFETY: the header is the list route's own JSON of the five counts it just built.
  const counts = JSON.parse(announced) as SessionListCounts;

  return { rows: await response.json<SavedSession[]>(), counts };
}

/** The badges alone, for a scope nobody asserts rows of. */
async function badges(): Promise<SessionListCounts> {
  return (await page("all")).counts;
}

/** The body each sidebar choice sends: one of the three the routes decode (session-contracts.ts). */
type ChoiceBody =
  | { archived?: boolean; kept?: boolean; pinned?: boolean; seen?: number }
  | { title: string }
  | { model?: string; speed?: string };

const select = (id: string, body: ChoiceBody, suffix = "") =>
  SELF.fetch(`https://worker/api/sessions/${id}${suffix}`, {
    method: "PUT",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(async () => {
  await reset();
  await signIn();

  // The owner is the only object with a credential: a session object reaches it over RPC.
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      // Outlives the test, so no OAuth refresh (which would need a write) is attempted.
      expires: Date.now() + 30 * 86_400_000,
    });
  });

  // The Worker's routing gate caches per isolate, and these tests share one.
  resetSessionHomesForTests();
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

it("archives a remote session: its row moves scope and the badges follow it", async () => {
  mockFetch(async () => answer("Done"));

  const { parent, publicId } = await remoteChild();
  await factsOf(publicId);

  // A first list read creates the chief of staff and fills the stored table, so the badges below
  // move only because of the archive.
  expect((await page("active")).rows.map(({ id }) => id)).toEqual(
    expect.arrayContaining([parent, publicId]),
  );

  const before = await badges();

  const archived = await select(publicId, { archived: true });

  expect(archived.status).toBe(200);
  expect(await archived.json()).toEqual({ archived: true });

  // The choice is its own object's metadata, and the row it pushed carries it to `owner`.
  await expect
    .poll(async () => (await factsOf(publicId)).row.archived, { timeout: 15_000 })
    .toBe(true);

  const after = await badges();

  expect(after.archived).toBe(before.archived + 1);
  expect(after.active).toBe(before.active - 1);
  expect(after.all).toBe(before.all);

  expect((await page("active")).rows.map(({ id }) => id)).not.toContain(publicId);
  expect((await page("archived")).rows.map(({ id }) => id)).toContain(publicId);

  // Unarchiving puts it back, and the badges return to what they were.
  const restored = await select(publicId, { archived: false });

  expect(restored.status).toBe(200);
  expect(await restored.json()).toEqual({ archived: false });

  await expect
    .poll(async () => (await factsOf(publicId)).row.archived, { timeout: 15_000 })
    .toBe(false);

  expect(await badges()).toEqual(before);
  expect((await page("archived")).rows.map(({ id }) => id)).not.toContain(publicId);
}, 60_000);

it("renames a remote session, and the row a deep link reads is the renamed one", async () => {
  mockFetch(async () => answer("Done"));

  const { parent, publicId } = await remoteChild();
  await factsOf(publicId);

  const renamed = await select(publicId, { title: "Renamed by the owner" }, "/title");

  expect(renamed.status).toBe(200);
  expect(await renamed.json()).toMatchObject({ title: "Renamed by the owner" });

  await expect
    .poll(async () => (await factsOf(publicId)).row.title, { timeout: 15_000 })
    .toBe("Renamed by the owner");

  // `owner` serves the deep link row from the pushed facts, nested under the parent it recorded.
  const row = await SELF.fetch(`https://worker/api/sessions/${publicId}/row`, { headers });

  expect(row.status).toBe(200);
  expect(await row.json()).toMatchObject({
    id: publicId,
    title: "Renamed by the owner",
    parentId: parent,
  });

  expect((await page("active")).rows.find(({ id }) => id === publicId)?.title).toBe(
    "Renamed by the owner",
  );
}, 60_000);

it("keeps, pins and re-models a remote session, and the row it pushes carries each", async () => {
  mockFetch(async () => answer("Done"));

  const { publicId } = await remoteChild();
  await factsOf(publicId);

  const kept = await select(publicId, { kept: true, pinned: true });

  expect(kept.status).toBe(200);
  expect(await kept.json()).toMatchObject({ kept: true, pinned: true });

  await expect.poll(async () => (await factsOf(publicId)).row.kept, { timeout: 15_000 }).toBe(true);
  expect((await factsOf(publicId)).row.pinnedAt).toBeGreaterThan(0);

  const settings = await select(publicId, { speed: "fast" }, "/settings");

  expect(settings.status).toBe(200);
  expect(await settings.json()).toEqual({ speed: "fast" });

  await expect
    .poll(async () => (await factsOf(publicId)).row.speed, { timeout: 15_000 })
    .toBe("fast");

  // Each one is in the row the sidebar reads, not in a copy `owner` keeps beside it.
  const listed = (await page("active")).rows.find(({ id }) => id === publicId);

  expect(listed).toMatchObject({ kept: true, speed: "fast" });
  expect(listed?.pinnedAt).toBeGreaterThan(0);
}, 60_000);

it("clears a remote session's attention when the owner sees it", async () => {
  mockFetch(async () => failure());

  const { publicId } = await remoteChild();
  await factsOf(publicId);

  // The run failed in the child's own object, so its own row carries the attention it built.
  await expect
    .poll(async () => (await factsOf(publicId)).row.attention?.reason, { timeout: 20_000 })
    .toBe("failed");

  const at = (await factsOf(publicId)).row.attention?.at;

  expect(at).toBeGreaterThan(0);
  expect((await page("active")).rows.find(({ id }) => id === publicId)?.attention).toMatchObject({
    reason: "failed",
  });

  // Opening the session shows it seen up to the time of the attention the owner was shown.
  const seen = await select(publicId, { seen: at });

  expect(seen.status).toBe(200);
  expect(await seen.json()).toEqual({ seen: at });

  await expect
    .poll(async () => (await factsOf(publicId)).row.attention, { timeout: 15_000 })
    .toBeUndefined();

  expect((await page("active")).rows.find(({ id }) => id === publicId)?.attention).toBeUndefined();
}, 60_000);

it("serves the same choices for a local session from owner while a home exists", async () => {
  mockFetch(async () => answer("Done"));

  // A remote worker first, so the deployment has homes and the gate routes: this is the case a
  // local session must not be confused with.
  const { publicId } = await remoteChild();
  await factsOf(publicId);

  const local = await createSession();
  const before = await badges();

  expect((await page("active")).rows.map(({ id }) => id)).toEqual(
    expect.arrayContaining([local, publicId]),
  );

  const archived = await select(local, { archived: true });

  expect(archived.status).toBe(200);
  expect(await archived.json()).toEqual({ archived: true });
  expect((await page("archived")).rows.map(({ id }) => id)).toContain(local);
  expect((await page("active")).rows.map(({ id }) => id)).not.toContain(local);

  const renamed = await select(local, { title: "Renamed locally" }, "/title");

  expect(renamed.status).toBe(200);
  expect(await renamed.json()).toEqual({ title: "Renamed locally" });
  expect((await page("archived")).rows.find(({ id }) => id === local)?.title).toBe(
    "Renamed locally",
  );

  // The remote worker was never involved: `owner` answered for its own conversation.
  expect((await factsOf(publicId)).row.title).not.toBe("Renamed locally");
  expect(await badges()).toEqual({
    ...before,
    active: before.active - 1,
    archived: before.archived + 1,
  });
}, 60_000);

it("redacts the owner's MCP credentials from a remote title", async () => {
  mockFetch(async () => answer("Done"));

  // A static header value, as `/api/connections/mcp` stores it in `owner` (mcp.ts's `secrets()`).
  // No generic redaction pattern matches it, so only the owner's MCP list can remove it.
  const header = "bento-static-header-value-123";

  await runInDurableObject(owner(), (_, state) =>
    state.storage.put("mcp:servers", {
      bento: {
        type: "http",
        id: "bento-1",
        url: "http://bento.example/mcp",
        headers: { "X-Api-Key": header },
      },
    }),
  );

  const { publicId } = await remoteChild();
  await factsOf(publicId);

  const renamed = await select(publicId, { title: `Uses ${header}` }, "/title");

  expect(renamed.status).toBe(200);
  // The title the object saved is the redacted one, in the answer and in the row it pushed.
  expect(await renamed.json()).toMatchObject({ title: "Uses [redacted]" });

  await expect
    .poll(async () => (await factsOf(publicId)).row.title, { timeout: 15_000 })
    .toBe("Uses [redacted]");
  expect(JSON.stringify(await factsOf(publicId))).not.toContain(header);
}, 60_000);

it("validates a remote session's model against the owner's OpenCode Go list", async () => {
  mockFetch(async () => answer("Done"));

  // The account's Go allowlist is `owner`'s: only it refreshes and stores the list.
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put("credential:opencode-go", { type: "api_key", key: "go-test-key" });
    await state.storage.put("opencode-go:models", { ids: ["glm-5.3"], fetchedAt: Date.now() });
  });

  const { publicId } = await remoteChild();
  await factsOf(publicId);

  const chosen = await select(publicId, { model: "opencode-go/glm-5.3" }, "/settings");

  // A model the account allows must be accepted where the session runs, not only in `owner`.
  expect(chosen.status).toBe(200);
  expect(await chosen.json()).toMatchObject({ model: "opencode-go/glm-5.3" });

  await expect
    .poll(async () => (await factsOf(publicId)).row.model, { timeout: 15_000 })
    .toBe("opencode-go/glm-5.3");
}, 60_000);

/** Give a session the repository its workspace is checked out from, as a code session has one. */
async function withRepository(id: string) {
  const conversation = await runInDurableObject(owner(), (_, state) =>
    state.storage.get<ConversationId>(`session:${id}`),
  );

  if (conversation === undefined) throw new Error(`no conversation for ${id}`);

  await runInDurableObject(owner(), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      (await tx.doc(ConversationWorkspace, conversation)).config = workspaceConfig(
        { repository: "octo/app", ref: "HEAD" },
        String(conversation),
      );
    }, BACKGROUND_CONTEXT);
  });
}

it("applies the chief-child exception to a remote ask task, and only to a chief's child", async () => {
  mockFetch(async () => answer("Investigated"));

  await owner().setSessionObjects(true);

  // A repository-backed `ask` task: its workspace is read-only, so its row carries `automation:
  // "review"`. Spawned by the chief, it is a delegation — and a local chief delegation's row has no
  // marker (`buildSessionRow` skips it for the chief's children), so the sidebar keeps its
  // workspace visible. A child in its own object cannot see that owner edge (`child-parent:` is
  // `owner`'s record), so `owner` applies the same exception when it receives the push.
  const chief = await runInDurableObject(owner(), (agent) => agent["ensureChief"]());

  if (chief === undefined) throw new Error("owner could not create the chief");

  // The same repository as the parent's: no GitHub lookup, and the child's checkout is read-only.
  await withRepository(chief.session);

  const investigate = await owner().spawnChild(chief.session, {
    content: "Investigate the flaky check",
    requestId: crypto.randomUUID(),
    mode: "ask",
    repo: "octo/app",
  });

  if (investigate === undefined || "error" in investigate)
    throw new Error(`spawn refused: ${JSON.stringify(investigate)}`);

  // Stored, served and deep-linked: one row, with no marker.
  expect((await factsOf(investigate.id)).row.automation).toBeUndefined();

  const listed = (await page("active")).rows.find(({ id }) => id === investigate.id);

  expect(listed).toMatchObject({ id: investigate.id, parentId: chief.session });
  expect(listed?.automation).toBeUndefined();
  expect((await page("reviews")).rows.map(({ id }) => id)).not.toContain(investigate.id);

  const deep = await SELF.fetch(`https://worker/api/sessions/${investigate.id}/row`, { headers });

  expect(deep.status).toBe(200);
  expect(await deep.json()).toMatchObject({ id: investigate.id, parentId: chief.session });

  // The same read-only workspace spawned by an ordinary session keeps its marker: the exception is
  // the chief's child, not a read-only worker.
  const parent = await createSession();

  await withRepository(parent);

  const ordinary = await owner().spawnChild(parent, {
    content: "Investigate the same check",
    requestId: crypto.randomUUID(),
    mode: "ask",
    repo: "octo/app",
  });

  if (ordinary === undefined || "error" in ordinary)
    throw new Error(`spawn refused: ${JSON.stringify(ordinary)}`);

  expect((await factsOf(ordinary.id)).row.automation).toBe("review");
}, 120_000);

it("builds a read-only spawned worker's row as its workspace gives it, marker and kept alike", async () => {
  const parent = await createSession();

  // A repository-backed ask-mode worker: its workspace is read-only, so `buildSessionRow` puts
  // `automation: "review"` on its row — the marker the web reads to decide what is automated. A
  // remote row must carry exactly what a local one would (the sidebar's own classification, which
  // never takes it as a review, is `session-facts.ts`'s `inScope`, tested there).
  const cid = await runInDurableObject(owner(), async (agent) => {
    const created = await agent["harness"].commit(async (tx) => {
      const made = await tx.createConversation({ ownership: { kind: "ownerless" } });

      await tx.appendEntry(made.id, {
        kind: "pi.input",
        model: [{ role: "user", content: "Ask job", timestamp: 1 }],
      });

      const state = await tx.doc(ConversationWorkspace, made.id);

      state.config = {
        ...workspaceConfig({ repository: "octo/app", ref: "HEAD" }, String(made.id)),
        readOnly: true,
      };

      return made;
    }, BACKGROUND_CONTEXT);

    // The worker's own sidebar choice: "keep in sidebar" only means anything for a spawned
    // session, and its owner edge lives in `owner` (`child-parent:`), not in this object.
    await agent["ctx"].storage.put(sessionMetadataKey(created.id), { kept: true });

    return created.id;
  });

  const built = (preload: RowPreload) =>
    runInDurableObject(owner(), async (agent) => {
      const pass = await agent["beginPass"](await agent["listGlobals"](), true);

      return (await buildSessionRow(pass, cid, preload))?.row;
    });

  // The session object's row: its owner edge is `owner`'s record, so it says `spawned`.
  const remote = await built({ parent: undefined, spawned: true });

  expect(remote?.automation).toBe("review");
  expect(remote?.kept).toBe(true);

  // A local child keeps today's row: its owner edge is the conversation id `owner` minted, which
  // is what a local row's parent is.
  const parentConversation = await runInDurableObject(owner(), (_, state) =>
    state.storage.get<ConversationId>(`session:${parent}`),
  );

  const local = await built({ parent: parentConversation });

  expect(local?.automation).toBe("review");
  expect(local?.kept).toBe(true);
}, 60_000);
