import { env } from "cloudflare:workers";
import { abortAllDurableObjects, reset, runInDurableObject, SELF } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import * as Effect from "effect/Effect";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { SessionMetadata } from "../src/model-defaults";
import { headers, signIn } from "./session";

beforeEach(async () => {
  await reset();
  await signIn();
});

afterEach(() => vi.restoreAllMocks());

async function seed() {
  return runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const conversation = await agent["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    await agent["harness"].commit(async (tx) => {
      await tx.appendEntry(conversation.id, {
        kind: "pi.input",
        model: [{ role: "user", content: "Version test", timestamp: 1 }],
      });
    }, BACKGROUND_CONTEXT);

    return { id: String(conversation.id), cid: conversation.id };
  });
}

const list = (etag?: string) =>
  SELF.fetch("https://worker/api/sessions", {
    headers: etag === undefined ? headers : { ...headers, "If-None-Match": etag },
  });

it("answers an unchanged conditional list with 304 and does not rebuild it", async () => {
  const { id } = await seed();
  const first = await list();

  expect(first.status).toBe(200);
  const etag = first.headers.get("ETag");
  expect(etag).toMatch(/^"\d+:all"$/);
  expect((await first.json<{ id: string }[]>()).some((row) => row.id === id)).toBe(true);

  let builds = 0;

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const original = agent["buildSessions"].bind(agent);

    agent["buildSessions"] = async (scope) => {
      builds++;

      return original(scope);
    };
  });

  const second = await list(etag!);
  expect(second.status).toBe(304);
  expect(await second.text()).toBe("");
  // The test environment verifies every 304 with one full build.
  expect(builds).toBe(1);

  // A write moves the version; the old ETag must build a fresh body.
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await agent.updateSession(id, { archived: true });
  });

  const changed = await list(etag!);
  expect(changed.status).toBe(200);
  expect(changed.headers.get("ETag")).not.toBe(etag);
  expect(builds).toBe(2);
});

it("publishes a fresh version when a full build replaces a different served body", async () => {
  const { id } = await seed();
  const first = await list();
  const etag = first.headers.get("ETag")!;

  // A time-dependent or unannounced change: no sessionsChanged, so the version still says 100.
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const key = `session-meta:${id}`;
    const metadata = (await state.storage.get<SessionMetadata>(key)) ?? {};

    await state.storage.put(key, { ...metadata, title: "Unannounced" });
  });

  const full = await list();
  const next = full.headers.get("ETag")!;

  expect(next).not.toBe(etag);
  expect((await full.json<{ title: string }[]>())[0]?.title).toBe("Unannounced");

  // The old ETag must not be answered from the new baseline.
  const old = await list(etag);
  expect(old.status).toBe(200);
  expect((await old.json<{ title: string }[]>())[0]?.title).toBe("Unannounced");
});

it("does not reuse an ETag after eviction when the scope has no saved proof", async () => {
  await seed();
  const first = await list();
  const etag = first.headers.get("ETag")!;

  await runInDurableObject(env.AGENT.getByName("owner"), (_, state) => {
    // As on an upgrade from a release that never recorded a body/count witness.
    state.storage.kv.delete("session-list-proof:all");
  });
  await abortAllDurableObjects();

  const rebuilt = await list();
  expect(rebuilt.headers.get("ETag")).not.toBe(etag);

  const old = await list(etag);
  expect(old.status).toBe(200);
});

it("builds a conditional request once when its scope entry was evicted", async () => {
  await seed();
  const first = await list();
  const etag = first.headers.get("ETag")!;
  let builds = 0;

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    agent["sessionsCache"].delete("all");
    const original = agent["buildSessions"].bind(agent);

    agent["buildSessions"] = async (scope) => {
      builds++;

      return original(scope);
    };
  });

  const rebuilt = await list(etag);

  expect(rebuilt.status).toBe(200);
  expect(rebuilt.headers.get("ETag")).toBe(etag);
  expect(builds).toBe(1);
});

it("does not cache a pre-write body when a writer moves the version mid-build", async () => {
  const { id } = await seed();

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const original = agent["buildSessions"].bind(agent);
    let moved = false;

    agent["buildSessions"] = async (scope) => {
      const sessions = await original(scope);

      if (!moved) {
        moved = true;
        await agent.updateSession(id, { archived: true });
      }

      return sessions;
    };
  });

  const first = await list();
  const etag = first.headers.get("ETag")!;

  // The first body was read before the archive; its validator must not describe the cached state.
  const retry = await list(etag);
  expect(retry.status).toBe(200);
  expect(
    (await retry.json<{ id: string; archived?: boolean }[]>()).find((row) => row.id === id),
  ).toMatchObject({ archived: true });
});

it("re-verifies a conditional list after the trust window and still answers 304 when unchanged", async () => {
  await seed();
  const first = await list();
  const etag = first.headers.get("ETag")!;
  let builds = 0;

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const original = agent["buildSessions"].bind(agent);

    agent["buildSessions"] = async (scope) => {
      builds++;

      return original(scope);
    };
  });

  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 61_000);

  try {
    const second = await list(etag);
    expect(second.status).toBe(304);
    expect(builds).toBe(1);
  } finally {
    clock.mockRestore();
  }
});

it("keeps the version moving across eviction and versions every list-row writer", async () => {
  const { id, cid } = await seed();
  let etag = (await list()).headers.get("ETag")!;

  const moved = async (name: string) => {
    const response = await list(etag);

    expect(response.status, name).toBe(200);
    const next = response.headers.get("ETag")!;

    expect(next, name).not.toBe(etag);
    etag = next;
  };

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await agent.renameSession(id, "Renamed");
  });
  await moved("title");

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await agent.updateSession(id, { pinned: true });
  });
  await moved("pin");

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await agent.updateSession(id, { seen: Date.now() });
  });
  // No visible attention was cleared.
  expect((await list(etag)).status).toBe(304);

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await Effect.runPromise(agent["ownerPrompted"](cid));
  });
  await moved("prompt");

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await agent["recordStatus"](cid);
  });
  await moved("status");

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await agent["automationStarted"](
      cid,
      {
        id: "bench",
        name: "Bench",
        prompt: "Bench",
        enabled: true,
        readOnly: false,
        mcpServers: [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      },
      // A run that starts on its own model: nothing to record as a fallback.
      { model: { provider: "openai", modelId: "gpt-6-sol" }, thinkingLevel: "medium" },
    );
  });
  await moved("automation");

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    await agent.setChiefName("Boss");
  });
  await moved("chief name");

  const before = Number(etag.replaceAll('"', "").split(":")[0]);

  await abortAllDurableObjects();
  const after = Number((await list()).headers.get("ETag")!.replaceAll('"', "").split(":")[0]);

  expect(after).toBeGreaterThanOrEqual(before);
});

it("fails loudly in tests when a writer skips sessionsChanged", async () => {
  const { id } = await seed();
  const first = await list();
  const etag = first.headers.get("ETag")!;
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const key = `session-meta:${id}`;
    const metadata = (await state.storage.get<SessionMetadata>(key)) ?? {};

    // Bypassing the app's writer is exactly the mistake the test check must catch.
    await state.storage.put(key, { ...metadata, archived: true });
  });

  const drift = await list(etag);
  expect(drift.status).toBe(502);
  expect(warn).toHaveBeenCalledWith(
    "session_list_drift",
    expect.objectContaining({ fields: expect.arrayContaining(["archived"]) }),
  );
});

it("announces activity as a delta and other changes as a version-only refetch", async () => {
  const { id } = await seed();

  const response = await SELF.fetch("https://worker/api/events", {
    headers: { ...headers, Upgrade: "websocket" },
  });

  expect(response.status).toBe(101);
  const socket = response.webSocket!;

  socket.accept();

  const messages: Array<{
    type: string;
    version: number;
    previous?: number;
    sessions?: Array<{ id: string; activity?: string }>;
  }> = [];

  socket.addEventListener("message", (event) => {
    messages.push(JSON.parse(String(event.data)));
  });

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    agent["sessionsChanged"]("writer:activity", [id], [{ id, activity: "Editing checkout.tsx" }]);
  });

  await expect.poll(() => messages.length).toBe(1);
  expect(messages[0]).toMatchObject({
    type: "sessions",
    sessions: [{ id, activity: "Editing checkout.tsx" }],
  });
  expect(messages[0]!.version).toBeGreaterThan(messages[0]!.previous!);

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    agent["sessionsChanged"]("writer:metadata", [id]);
  });

  await expect.poll(() => messages.length, { timeout: 3_000 }).toBe(2);
  expect(messages[1]).toMatchObject({ type: "sessions" });
  expect(messages[1]!.sessions).toBeUndefined();

  socket.close();
});

it("does not let activity after a structural change hide the refetch", async () => {
  const { id } = await seed();

  const response = await SELF.fetch("https://worker/api/events", {
    headers: { ...headers, Upgrade: "websocket" },
  });

  expect(response.status).toBe(101);
  const socket = response.webSocket!;

  const messages: Array<{
    version: number;
    previous?: number;
    sessions?: Array<{ id: string; activity?: string }>;
  }> = [];

  socket.accept();
  socket.addEventListener("message", (event) => {
    messages.push(JSON.parse(String(event.data)));
  });

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    // Establish the leading-edge timestamp, then structure + activity inside one trailing window.
    agent["sessionsChanged"]("writer:activity", [id], [{ id, activity: "One" }]);
  });
  await expect.poll(() => messages.length).toBe(1);

  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    agent["sessionsChanged"]("writer:metadata", [id]);
    agent["sessionsChanged"]("writer:activity", [id], [{ id, activity: "Two" }]);
  });

  await expect.poll(() => messages.length, { timeout: 3_000 }).toBeGreaterThan(1);
  const structural = messages.findIndex((message) => message.sessions === undefined);

  // The structural change must have a version-only message, and no activity delta may follow it
  // in the same window: the tab would otherwise advance past the structural change unseen.
  expect(structural).toBeGreaterThanOrEqual(0);
  expect(messages.slice(structural).every((message) => message.sessions === undefined)).toBe(true);
  socket.close();
});
