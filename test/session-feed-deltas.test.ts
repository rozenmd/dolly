import { env } from "cloudflare:workers";
import { runInDurableObject, SELF } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc, type ConversationId } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { SavedSession } from "../src/session-contracts";
import type { ActivityChange } from "../src/sessions-feed";
import { headers, signIn } from "./session";

beforeEach(signIn);

afterEach(() => vi.restoreAllMocks());

async function openFeed() {
  const response = await SELF.fetch("https://worker/api/events", {
    headers: { ...headers, Upgrade: "websocket" },
  });

  expect(response.status).toBe(101);
  const socket = response.webSocket!;

  const messages: {
    rows?: SavedSession[];
    sessions?: ActivityChange[];
    activities?: ActivityChange[];
  }[] = [];

  socket.addEventListener("message", (event) => {
    messages.push(JSON.parse(String(event.data)));
  });
  socket.accept();

  return { messages, close: () => socket.close() };
}

const row: SavedSession = {
  id: "alpha",
  title: "Original",
  repository: "",
  updatedAt: 1,
  model: "example",
};

it("coalesces full rows and disjoint activities without misleading legacy sidebars", async () => {
  const feed = await openFeed();

  try {
    await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
      const events = agent["sessionsFeed"];
      events.announce({ previous: 0, version: 1, rows: [row] });
      events.announce({ previous: 1, version: 2, activity: [{ id: row.id, activity: "stale" }] });
      events.announce({
        previous: 2,
        version: 3,
        rows: [
          { ...row, title: "Renamed", activity: "newer" },
          { ...row, id: "beta" },
        ],
      });
      events.announce({
        previous: 3,
        version: 4,
        activity: [
          { id: row.id },
          { id: "gamma", activity: "Reading" },
          { id: "beta", activity: "Writing" },
        ],
      });
    });
    await expect
      .poll(() => feed.messages, { timeout: 3000 })
      .toEqual([
        { type: "sessions", previous: 0, version: 1, rows: [row] },
        {
          type: "sessions",
          previous: 1,
          version: 4,
          rows: [
            { ...row, title: "Renamed" },
            { ...row, id: "beta", activity: "Writing" },
          ],
          activities: [{ id: "gamma", activity: "Reading" }],
        },
      ]);
  } finally {
    feed.close();
  }
});

it("discards all trailing deltas around a structural change", async () => {
  const feed = await openFeed();

  try {
    await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
      const events = agent["sessionsFeed"];
      events.announce({ previous: 0, version: 1, activity: [{ id: "beta" }] });
      events.announce({ previous: 1, version: 2, rows: [row] });
      events.announce({ previous: 2, version: 3 });
      events.announce({ previous: 3, version: 4, rows: [row], activity: [{ id: "beta" }] });
    });
    await expect
      .poll(() => feed.messages, { timeout: 3000 })
      .toEqual([
        { type: "sessions", previous: 0, version: 1, sessions: [{ id: "beta" }] },
        { type: "sessions", version: 4 },
      ]);
  } finally {
    feed.close();
  }
});

it("publishes and clears a live activity over the socket, then drops the settled watch", async () => {
  // Hold the provider request open, without streaming anything; the test drives the real live
  // document while its real foreground task remains running. No upstream request is made.
  const release = Promise.withResolvers<void>();

  const provider = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    await release.promise;

    return Response.json({ error: { message: "Finished fixture" } }, { status: 400 });
  });

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "fixture" }, exp: 9_999_999_999 }))}.signature`;
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "fixture-refresh-token",
      expires: Date.now() + 3600000,
    });
  });
  const created = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
  const { id } = await created.json<{ id: string }>();

  const sent = await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
    method: "POST",
    headers,
    body: JSON.stringify({ content: "Activity fixture", requestId: crypto.randomUUID() }),
  });

  expect(sent.status).toBe(202);
  await expect.poll(() => provider.mock.calls.length).toBeGreaterThan(0);
  await SELF.fetch("https://worker/api/sessions", { headers });
  const feed = await openFeed();
  const owner = env.AGENT.getByName("owner");

  const cid = await runInDurableObject(
    owner,
    async (_, state) => (await state.storage.get<ConversationId>(`session:${id}`))!,
  );

  const watched = () =>
    runInDurableObject(
      owner,
      async (agent) => agent["sessionsFeed"]["watched"].get(String(cid))?.key !== undefined,
    );

  const update = (name?: string) =>
    runInDurableObject(owner, async (agent) => {
      await agent["harness"].commit(async (tx) => {
        const live = await tx.doc(LiveDoc, cid);

        if (name) live.tools = [{ callId: name, name, status: "running" }];
        else delete live.tools;
      }, BACKGROUND_CONTEXT);
    });

  try {
    await expect.poll(watched).toBe(true);
    await update("edit_file");

    const changes = () =>
      feed.messages.flatMap((message) => message.sessions ?? message.activities ?? []);

    await expect
      .poll(changes, { timeout: 5000 })
      .toContainEqual({ id, activity: "Editing a file" });
    // Hold only the check timer across two real document edits. A pin's full row publishes the
    // intermediate step. Returning to the original one must correct that row, not be deduplicated.
    let resumeChecks = () => {};

    await runInDurableObject(owner, async (agent) => {
      const events = agent["sessionsFeed"];
      const schedule = events["scheduleActivity"].bind(events);
      events["scheduleActivity"] = () => {};

      resumeChecks = () => {
        events["scheduleActivity"] = schedule;
        schedule();
      };
    });
    await update("shell");
    await owner.updateSession(id, { pinned: true });
    await expect
      .poll(() => feed.messages.flatMap((message) => message.rows ?? []), { timeout: 5000 })
      .toContainEqual(
        expect.objectContaining({ id, activity: expect.stringContaining("Running") }),
      );
    await update("edit_file");
    await runInDurableObject(owner, async () => resumeChecks());
    await expect
      .poll(
        () =>
          changes().filter((item) => item.id === id && item.activity === "Editing a file").length,
        { timeout: 5000 },
      )
      .toBe(2);
    // A read error is not a clear. Wait for the injected failure to be consumed before
    // making the next change, then check there was exactly one successful removal.
    let failed = false;
    await runInDurableObject(owner, async (agent) => {
      vi.spyOn(agent["harness"], "snapshot").mockImplementationOnce(async () => {
        failed = true;
        throw new Error("fixture snapshot unavailable");
      });
    });
    await update("shell");
    await expect.poll(() => failed, { timeout: 5000 }).toBe(true);
    expect(changes().at(-1)).toEqual({ id, activity: "Editing a file" });
    await update();
    await expect.poll(() => changes().at(-1), { timeout: 5000 }).toEqual({ id });
    expect(changes().filter((item) => item.id === id && !item.activity)).toHaveLength(1);
    release.resolve();
    await expect.poll(watched).toBe(false);
  } finally {
    release.resolve();
    feed.close();
  }
}, 30000);
