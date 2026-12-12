import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject, SELF } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { GitHubThreads } from "../src/github-inbox";
import { listSessions } from "../src/session-list";
import type { SavedSession, SessionScope } from "../src/session-contracts";
import { headers, signIn } from "./session";

beforeEach(signIn);

afterEach(() => vi.restoreAllMocks());

const owner = () => env.AGENT.getByName("owner");

async function seed(review = false) {
  return runInDurableObject(owner(), async (agent) =>
    agent["harness"].commit(async (tx) => {
      const session = await tx.createConversation({ ownership: { kind: "ownerless" } });
      await tx.appendEntry(session.id, {
        kind: "pi.input",
        model: [{ role: "user", content: "Fixture", timestamp: 1 }],
      });

      if (review)
        (await tx.doc(GitHubThreads)).threads["review:fixture/repo#1@abc123"] = {
          id: session.id,
          events: {},
        };

      return session.id;
    }, BACKGROUND_CONTEXT),
  );
}

async function list(scope: SessionScope) {
  const response = await SELF.fetch(`https://worker/api/sessions?scope=${scope}`, { headers });
  expect(response.status).toBe(200);

  return {
    rows: await response.json<SavedSession[]>(),
    pinned: Number(response.headers.get("X-Dolly-Pinned")),
  };
}

async function listen() {
  const response = await SELF.fetch("https://worker/api/events", {
    headers: { ...headers, Upgrade: "websocket" },
  });

  expect(response.status).toBe(101);
  const socket = response.webSocket!;
  const frames: { type: string; version: number; rows?: SavedSession[] }[] = [];
  socket.addEventListener("message", (event) => {
    frames.push(JSON.parse(String(event.data)));
  });
  socket.accept();

  return { frames, close: () => socket.close() };
}

it.each([true, false])(
  "invalidates a cold sidebar when a thread-only review changes pinned membership to %s",
  async (pinned) => {
    const id = String(await seed(true));

    if (!pinned)
      await runInDurableObject(owner(), async (agent) => agent.updateSession(id, { pinned: true }));
    await list("all");
    const before = await list("reviews");
    expect(before.rows.map((row) => row.id)).toEqual([id]);
    expect(before.rows[0]?.automation).toBeUndefined();
    expect(before.pinned).toBe(Number(!pinned));
    expect((await list("pinned")).rows.map((row) => row.id)).toEqual(pinned ? [] : [id]);

    await abortAllDurableObjects();
    const feed = await listen();

    try {
      const version = await runInDurableObject(owner(), async (agent) => {
        expect(agent["sessionsCache"].size).toBe(0);

        if (pinned) await agent.updateSession(id, { pinned });
        else {
          const project = agent["projectSessions"].bind(agent);
          const read = Promise.withResolvers<void>();
          const release = Promise.withResolvers<void>();
          agent["projectSessions"] = async (...args) => {
            const result = await project(...args);

            if (args[1] === id) {
              agent["projectSessions"] = project;
              read.resolve();
              await release.promise;
            }

            return result;
          };

          const unpin = agent.updateSession(id, { pinned });
          await read.promise;

          try {
            await agent.renameSession(id, "Superseding rename");
          } finally {
            release.resolve();
          }

          await unpin;
        }

        return agent["sessionsVersion"];
      });

      await expect.poll(() => feed.frames.at(-1)?.version, { timeout: 3000 }).toBe(version);
                                                                                               
      expect(feed.frames).toContainEqual({ type: "sessions", version: expect.any(Number) });
      const after = await list("pinned");
      expect(after.rows.map((row) => row.id)).toEqual(pinned ? [id] : []);
      expect(after.pinned).toBe(Number(pinned));
      expect((await list("reviews")).rows.map((row) => row.id)).toEqual([id]);
    } finally {
      feed.close();
    }
  },
);

it("publishes fresh stored rows at both foreground transitions inside the running memo lifetime", async () => {
  const cid = await seed();
  const id = String(cid);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  expect((await list("all")).rows[0]?.running).toBe(false);
  const feed = await listen();

  try {
    const checkRow = async (running: boolean) => {
      const row = await runInDurableObject(owner(), async (agent, state) => {

        const stored = await agent["storedSessions"](
          "all",
          undefined,
          await agent["listGlobals"](),
        );

        const built = await listSessions(agent["harness"], state.storage, [], (cid) =>
          agent["pendingWork"](cid),
        );

        return {
          live: built.sessions.find((row) => row.id === id),
          stored: stored.sessions.find((row) => row.id === id),
        };
      });

      expect(row.live?.running).toBe(running);
      expect(row.live?.activity).toBe(running ? "Editing a file" : undefined);
      expect(row.stored).toEqual(row.live);
      expect(feed.frames.flatMap((frame) => frame.rows ?? []).at(-1)).toEqual(row.live);
    };

    clock.mockReturnValue(now + 50);

    const task = await runInDurableObject(owner(), async (agent) => {
      const h = agent["harness"];

      const task = await h.commit(async (tx) => {
        (await tx.doc(LiveDoc, cid)).tools = [
          { callId: "edit", name: "edit_file", status: "running" },
        ];

        return tx.createTask(
          agent["ciWaiter"].task,
          {
            target: { kind: "pr_checks", repository: "fixture/repo", number: 1 },
            createdAt: now + 60000,
            deadlineAt: now + 120000,
            prompt: "fixture",
          },
          { ownership: { kind: "conversation" }, conversationId: cid, background: false },
        );
      }, BACKGROUND_CONTEXT);

      h.resume();

      return task;
    });

    await expect
      .poll(() => feed.frames.flatMap((frame) => frame.rows ?? []).at(-1)?.running, {
        timeout: 3000,
      })
      .toBe(true);
    await checkRow(true);
    clock.mockReturnValue(now + 100);
    await runInDurableObject(owner(), async (agent) => {
      const h = agent["harness"];
      await h.abortTask(task, BACKGROUND_CONTEXT);
      await h.waitForTask(task, BACKGROUND_CONTEXT);
    });
    await expect
      .poll(() => feed.frames.flatMap((frame) => frame.rows ?? []).at(-1)?.running, {
        timeout: 3000,
      })
      .toBe(false);
    await checkRow(false);
  } finally {
    feed.close();
    clock.mockRestore();
  }
});
