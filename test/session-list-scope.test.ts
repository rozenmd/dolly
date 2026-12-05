import { env } from "cloudflare:workers";
import { reset, runInDurableObject, SELF } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { ConversationId } from "@earendil-works/pi-durable";
import { Anchor } from "../src/coordination";
import { GitHubThreads } from "../src/github-inbox";
import { PROMPTED_BACKFILL_KEY } from "../src/session-list";
import { ConversationWorkspace, workspaceConfig } from "../src/workspace";
import { headers, signIn } from "./session";

beforeEach(async () => {
  await reset();
  await signIn();
});

afterEach(() => vi.restoreAllMocks());

/** A conversation with one prompt, as history discovery sees it. */
async function seed(parent?: ConversationId) {
  return runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const conversation = await agent["harness"].commit(async (tx) => {
      if (parent === undefined) return tx.createConversation({ ownership: { kind: "ownerless" } });

      // Owned through an anchor task, as spawn_task creates its workers.
      const anchor = await tx.createTask(Anchor, null, {
        ownership: { kind: "conversation" },
        conversationId: parent,
        background: true,
      });

      return tx.createConversation({ ownership: { kind: "task", taskId: anchor } });
    }, BACKGROUND_CONTEXT);

    await agent["harness"].commit(async (tx) => {
      await tx.appendEntry(conversation.id, {
        kind: "pi.input",
        model: [{ role: "user", content: "Scope test", timestamp: 1 }],
      });
    }, BACKGROUND_CONTEXT);

    return { id: String(conversation.id), cid: conversation.id };
  });
}

async function list(scope: string, etag?: string) {
  return SELF.fetch(`https://worker/api/sessions?scope=${scope}`, {
    headers: etag === undefined ? headers : { ...headers, "If-None-Match": etag },
  });
}

it("fills a second scope without publishing a list change", async () => {
  await seed();
  const archived = await seed();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await agent.updateSession(archived.id, { archived: true });
  });

  // Let the full build finish the one-time index/backfill migrations, then verify scope fills.
  await list("all");

  const active = await list("active");
  const etag = active.headers.get("ETag")!;
  const filled = await list("archived");
  const version = /^"(\d+):active"$/.exec(etag)?.[1];

  expect(filled.headers.get("ETag")).toBe(`"${version}:archived"`);
  expect((await list("active", etag)).status).toBe(304);
});

it("serves pinned reviews in the startup projection", async () => {
  const review = await seed();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await agent.updateSession(review.id, { pinned: true });
    await agent["harness"].commit(async (tx) => {
      (await tx.doc(ConversationWorkspace, review.cid)).config = workspaceConfig(
        { repository: "octo/app", ref: "refs/pull/21/head" },
        String(review.cid),
        { readOnly: true },
      );
      (await tx.doc(GitHubThreads)).threads["review:octo/app#21@abcdef1"] = {
        id: review.cid,
        events: {},
      };
    }, BACKGROUND_CONTEXT);
  });

  const pinned = await list("pinned");
  const body = await pinned.json<{ id: string }[]>();

  expect(body.map((row) => row.id)).toEqual([review.id]);
  expect(JSON.parse(pinned.headers.get("X-Dolly-Counts")!)).toEqual({
    active: 0,
    archived: 0,
    reviews: 1,
    all: 1,
  });
  expect(pinned.headers.get("X-Dolly-Pinned")).toBe("1");
});

it("splits the list into active, archived and review scopes with counts", async () => {
  const work = await seed();
  const archived = await seed();
  const review = await seed();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await agent.updateSession(archived.id, { archived: true });

    // As github-inbox.ts admits an automatic review.
    await agent["harness"].commit(async (tx) => {
      (await tx.doc(ConversationWorkspace, review.cid)).config = workspaceConfig(
        { repository: "octo/app", ref: "refs/pull/7/head" },
        String(review.cid),
        { readOnly: true },
      );
      (await tx.doc(GitHubThreads)).threads["review:octo/app#7@abcdef1234567"] = {
        id: review.cid,
        events: {},
      };
    }, BACKGROUND_CONTEXT);
  });

  const active = await list("active");
  const conditional = await list("active", active.headers.get("ETag")!);

  const archivedPage = await list("archived");
  const reviews = await list("reviews");
  const all = await list("all");

  expect(active.status).toBe(200);
  expect(archivedPage.status).toBe(200);
  expect(reviews.status).toBe(200);
  expect(all.status).toBe(200);

  const ids = async (response: Response) =>
    (await response.json<{ id: string }[]>()).map((row) => row.id).sort();

  expect(await ids(active)).toEqual([work.id]);
  expect(await ids(archivedPage)).toEqual([archived.id]);
  expect(await ids(reviews)).toEqual([review.id]);
  expect(await ids(all)).toEqual([work.id, archived.id, review.id].sort());

  const counts = JSON.parse(active.headers.get("X-Dolly-Counts")!);

  expect(counts).toEqual({ active: 1, archived: 1, reviews: 1, all: 3 });
  // Every scope has its own ETag: a valid active token cannot 304 a different body.
  expect(active.headers.get("ETag")).toMatch(/:active"$/);
  expect(archivedPage.headers.get("ETag")).toMatch(/:archived"$/);

  expect(conditional.status).toBe(304);
  expect(conditional.headers.get("X-Dolly-Counts")).toBe(active.headers.get("X-Dolly-Counts"));

  const wrongScope = await list("archived", active.headers.get("ETag")!);
  expect(wrongScope.status).toBe(200);
  expect(await ids(wrongScope)).toEqual([archived.id]);
});

it("partitions a mixed list exactly into active, archived and reviews", async () => {
  const lead = await seed();
  const worker = await seed(lead.cid);
  const archivedWork = await seed();
  const archivedReview = await seed();
  const laterReview = await seed();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    await state.storage.put(`session-meta:${lead.cid}`, { orchestrator: true });
    await state.storage.put(`session-meta:${archivedWork.cid}`, { archived: true });
    await state.storage.put(`session-meta:${archivedReview.cid}`, { archived: true });

    await agent["harness"].commit(async (tx) => {
      const threads = (await tx.doc(GitHubThreads)).threads;

      (await tx.doc(ConversationWorkspace, archivedReview.cid)).config = workspaceConfig(
        { repository: "octo/app", ref: "refs/pull/11/head" },
        String(archivedReview.cid),
        { readOnly: true },
      );
      threads["review:octo/app#11@abcdef1"] = { id: archivedReview.cid, events: {} };

      // A session that was ordinary work, then became an automatic review after creation.
      (await tx.doc(ConversationWorkspace, laterReview.cid)).config = workspaceConfig(
        { repository: "octo/app", ref: "refs/pull/12/head" },
        String(laterReview.cid),
        { readOnly: true },
      );
      threads["review:octo/app#12@abcdef1"] = { id: laterReview.cid, events: {} };
    }, BACKGROUND_CONTEXT);
  });

  const pages = {
    active: await list("active"),
    archived: await list("archived"),
    reviews: await list("reviews"),
    all: await list("all"),
  };

  const unscoped = await SELF.fetch("https://worker/api/sessions", { headers });

  // SAFETY: the keys and values are the four response pages constructed immediately above.
  const ids = Object.fromEntries(
    await Promise.all(
      Object.entries(pages).map(async ([scope, response]) => [
        scope,
        (await response.json<{ id: string }[]>()).map((row) => row.id),
      ]),
    ),
  ) as Record<keyof typeof pages, string[]>;

  const union = [...ids.active, ...ids.archived, ...ids.reviews].sort();

  expect(ids.all.sort()).toEqual(union);
  expect(new Set(union).size).toBe(union.length);
  expect(unscoped.headers.get("ETag")).toMatch(/:all"$/);
  expect((await unscoped.json<{ id: string }[]>()).map((row) => row.id).sort()).toEqual(union);

  const invalid = await list("nope");

  expect(invalid.status).toBe(400);
  expect(ids.active).toContain(worker.id);
  expect(ids.reviews).toContain(archivedReview.id);
  expect(ids.reviews).toContain(laterReview.id);
  expect(ids.archived).not.toContain(archivedReview.id);
  expect(JSON.parse(pages.active.headers.get("X-Dolly-Counts")!)).toEqual({
    active: 2,
    archived: 1,
    reviews: 2,
    all: 5,
  });
});

it("keeps a scoped grandchild under its workspace when its parent is archived", async () => {
  const root = await seed();
  const middle = await seed(root.cid);
  const grandchild = await seed(middle.cid);

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await agent.updateSession(middle.id, { archived: true });
  });

  const active = await list("active");

  const activeRows =
    await active.json<
      { id: string; parentId?: string; sidebarParentId?: string; workspaceId?: string }[]
    >();

  const byId = new Map(activeRows.map((row) => [row.id, row]));

  expect([...byId.keys()].sort()).toEqual([root.id, grandchild.id].sort());
  expect(byId.get(grandchild.id)).toMatchObject({
    parentId: middle.id,
    sidebarParentId: root.id,
    workspaceId: root.id,
  });
  expect(byId.has(middle.id)).toBe(false);

  // The full list still has the real parent, so it needs no sidebar shortcut.
  const all = await SELF.fetch("https://worker/api/sessions", { headers });
  const allRows = await all.json<{ id: string; parentId?: string; sidebarParentId?: string }[]>();
  const grandchildAll = allRows.find((row) => row.id === grandchild.id);

  expect(grandchildAll?.parentId).toBe(middle.id);
  expect(grandchildAll).not.toHaveProperty("sidebarParentId");
});

it("does not let a 304 carry stale scope counts", async () => {
  const active = await seed();
  const archived = await seed();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    await state.storage.put(`session-meta:${archived.cid}`, { archived: true });
    // Keep the active row's cache warm with a build the app has seen.
    await agent.sessions();
  });

  const first = await list("active");
  const etag = first.headers.get("ETag")!;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

  // The archived row becomes a review: active's body is unchanged (both are excluded), but the
  // counts move. A writer that forgot sessionsChanged must not let the cached counts 304.
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await agent["harness"].commit(async (tx) => {
      (await tx.doc(GitHubThreads)).threads["review:octo/app#9@abcdef1"] = {
        id: archived.cid,
        events: {},
      };
    }, BACKGROUND_CONTEXT);
  });

  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
  const stale = await list("active", etag);

  clock.mockRestore();
  const detail = await stale.clone().text();

  expect(stale.status, detail).toBe(502);
  expect(warn).toHaveBeenCalledWith(
    "session_list_drift",
    expect.objectContaining({ fields: expect.arrayContaining(["counts"]) }),
  );
  expect(active.id).not.toBe(archived.id);
});

it("serves one deep-link row by its public id", async () => {
  const archived = await seed();
  const publicId = crypto.randomUUID();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
    await state.storage.put(`session:${publicId}`, archived.cid);
    await agent.updateSession(archived.id, { archived: true });
  });

  const row = await SELF.fetch(`https://worker/api/sessions/${publicId}/row`, {
    headers,
  });

  expect(row.status).toBe(200);
  const body = await row.json<{ id: string; archived: boolean }>();

  expect(body.id).toBe(publicId);
  expect(body.archived).toBe(true);

  const missing = await SELF.fetch("https://worker/api/sessions/not-a-session/row", {
    headers,
  });

  expect(missing.status).toBe(404);
});

it("does not finish the prompted-at backfill from one deep-link row", async () => {
  const first = await seed();

  await seed();

  const row = await SELF.fetch(`https://worker/api/sessions/${first.id}/row`, { headers });

  expect(row.status).toBe(200);

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    expect(await state.storage.get(PROMPTED_BACKFILL_KEY)).toBeUndefined();
  });

  await list("all");

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    expect(await state.storage.get(PROMPTED_BACKFILL_KEY)).toBeDefined();
  });
});

it("keeps the server's full read and list_sessions output identical to all", async () => {
  const first = await seed();

  await seed();

  const all = await list("all");
  const body = await all.json<{ id: string }[]>();

  expect(body).toHaveLength(2);

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const sessions = await agent.sessions();

    expect(sessions.map((session) => session.id)).toEqual(body.map((session) => session.id));
    expect(sessions.every((session) => session.id !== first.id || !session.archived)).toBe(true);
  });
});
