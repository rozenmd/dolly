import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject, SELF } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { sessionMetadataKey, type SessionMetadata } from "../src/model-defaults";
import type { SavedSession } from "../src/session-contracts";
import { headers, signIn } from "./session";
import { observeListWrites } from "./session-list-sql";

const owner = () => env.AGENT.getByName("owner");
const testSetting = env.DOLLY_TEST;

const production = () =>
  runInDurableObject(owner(), (agent) => {
    agent["env"].DOLLY_TEST = "0";
  });

beforeEach(async () => {
  await signIn();
  await production();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await runInDurableObject(owner(), (agent) => {
    agent["env"].DOLLY_TEST = testSetting;
  });
});

function list(scope: string, tag?: string) {
  return SELF.fetch(`https://worker/api/sessions?scope=${scope}`, {
    headers: tag === undefined ? headers : { ...headers, "If-None-Match": tag },
  });
}

it.each(["cold", "cold unconditionally", "trust expiry"] as const)(
  "verifies the scope when %s against live sessions, not the clean SQLite rows",
  async (when) => {
    const id = await runInDurableObject(owner(), async (agent) =>
      agent["harness"].commit(async (tx) => {
        const row = await tx.createConversation({ ownership: { kind: "ownerless" } });
        await tx.appendEntry(row.id, {
          kind: "pi.input",
          model: [{ role: "user", content: "Original row", timestamp: 1 }],
        });

        return row.id;
      }, BACKGROUND_CONTEXT),
    );

    expect((await list("all")).status).toBe(200);
    const scope = when !== "trust expiry" ? "active" : "pinned";
    const first = await list(scope);
    expect(first.status).toBe(200);
    const tag = first.headers.get("ETag")!;
    expect(tag).toMatch(new RegExp(`^"\\d+:${scope}"$`));
    const firstBody = await first.json<SavedSession[]>();
    expect(firstBody).toHaveLength(when !== "trust expiry" ? 1 : 0);
    expect(JSON.parse(first.headers.get("X-Dolly-Counts")!)).toMatchObject({
      active: 1,
      archived: 0,
    });

    if (when !== "trust expiry") {
      await abortAllDurableObjects();
      await production();
    }

    await runInDurableObject(owner(), async (agent, state) => {
      const key = sessionMetadataKey(id);
      const metadata = await state.storage.get<SessionMetadata>(key);

      await state.storage.put(key, {
        ...metadata,
        ...(when !== "trust expiry" ? { title: "Missed rename" } : { archived: true }),
      });
      const globals = await agent["listGlobals"]();
      expect(agent["sessionList"].ready(globals.redaction)).toBe(true);
      expect(agent["sessionList"].dirtyCount()).toBe(0);
      expect(JSON.parse(agent["sessionList"].storedRow(String(id))!)).toMatchObject({
        title: "Original row",
        archived: false,
      });
    });

    if (when === "trust expiry") {
      expect((await list(scope, tag)).status).toBe(304);
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
    }

    const fresh = await list(scope, when === "cold unconditionally" ? undefined : tag);
    expect(fresh.status).toBe(200);
    expect(fresh.headers.get("ETag")).not.toBe(tag);
    const freshBody = await fresh.json<SavedSession[]>();

    if (when !== "trust expiry") {
      expect(freshBody).toMatchObject([{ id: String(id), title: "Missed rename" }]);
      expect(fresh.headers.get("X-Dolly-Counts")).toBe(first.headers.get("X-Dolly-Counts"));
    } else {
      expect(freshBody).toEqual(firstBody);
      expect(JSON.parse(fresh.headers.get("X-Dolly-Counts")!)).toMatchObject({
        active: 0,
        archived: 1,
      });

      const secondTab = await list(scope, tag);
      expect(secondTab.status).toBe(200);
      expect(secondTab.headers.get("X-Dolly-Counts")).toBe(fresh.headers.get("X-Dolly-Counts"));
    }
  },
);

it("preserves proven scope versions when a second cold tab or a lazy scope loads", async () => {
  const active = await list("active");
  const pinned = await list("pinned");
  const tags = { active: active.headers.get("ETag")!, pinned: pinned.headers.get("ETag")! };
  expect(tags.pinned).toBe(tags.active.replace("active", "pinned"));
  const bytes = await pinned.text();

  for (const validator of [undefined, '"1:pinned"']) {
    await abortAllDurableObjects();
    await production();
    expect((await list("active", tags.active)).status).toBe(304);
    const load = await list("pinned", validator);
    expect(load.status).toBe(200);
    expect(await load.text()).toBe(bytes);
    expect(load.headers.get("ETag")).toBe(tags.pinned);
    expect((await list("active", tags.active)).status).toBe(304);
  }
});

it("rechecks an expired active-list validator without rewriting rows and saves only a renamed row", async () => {
  const ids = await runInDurableObject(owner(), (agent) =>
    agent["harness"].commit(async (tx) => {
      const created = [];

      for (const content of ["Original title", "Unchanged title"]) {
        const row = await tx.createConversation({ ownership: { kind: "ownerless" } });
        await tx.appendEntry(row.id, {
          kind: "pi.input",
          model: [{ role: "user", content, timestamp: 1 }],
        });
        created.push(row.id);
      }

      return created;
    }, BACKGROUND_CONTEXT),
  );

  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const event = "session_list_saves";
  const info = vi.spyOn(console, "info").mockImplementation(() => {});
  const summaries = () => info.mock.calls.filter(([name]) => name === event);

  const meter = await runInDurableObject(owner(), (agent, state) => {
    agent["sessionListMaintenanceRunning"] = true;

    return observeListWrites(state.storage.sql);
  });

  const savedRows = () =>
    runInDurableObject(owner(), (_, state) =>
      state.storage.sql
        .exec<{ conversation_id: string; built_at: number; row: string }>(
          "SELECT conversation_id, built_at, row FROM session_list ORDER BY conversation_id",
        )
        .toArray(),
    );

  try {
    expect((await list("all")).status).toBe(200);
    const initialSummaries = summaries();
    info.mockClear();
    const first = await list("active");
    expect(first.status).toBe(200);
    const tag = first.headers.get("ETag")!;
    expect(tag).toMatch(/^"\d+:active"$/);
    expect((await first.json<SavedSession[]>()).map(({ title }) => title).sort()).toEqual([
      "Original title",
      "Unchanged title",
    ]);
    const quietSummaries = summaries();
    const before = await savedRows();
    meter.reset();
    info.mockClear();

    expect((await list("active", tag)).status).toBe(304);
    expect(summaries()).toEqual([]);
    expect(meter.rowsWritten()).toBe(0);
    clock.mockReturnValue(now + 61_000);
    const checked = await list("active", tag);
    expect(checked.status).toBe(304);
    expect(checked.headers.get("ETag")).toBe(tag);
    expect(await checked.text()).toBe("");
    expect(meter.rowsWritten()).toBe(0);
    expect(await savedRows()).toEqual(before);
    const checkedSummaries = summaries();

    await runInDurableObject(owner(), async (_, state) => {
      await state.storage.put(sessionMetadataKey(ids[0]!), {
        title: "Renamed title",
      } satisfies SessionMetadata);
    });
    clock.mockReturnValue(now + 122_000);
    info.mockClear();
    meter.reset();
    const changed = await list("active", tag);
    expect(changed.status).toBe(200);
    expect(changed.headers.get("ETag")).not.toBe(tag);
    expect((await changed.json<SavedSession[]>()).map(({ title }) => title).sort()).toEqual([
      "Renamed title",
      "Unchanged title",
    ]);
    expect(meter.rowsWritten()).toBeGreaterThan(0);
    expect(meter.writingStatements()).toBe(1);
    expect(initialSummaries).toEqual([[event, { event, saved: 2, skipped: 0 }]]);
    expect(quietSummaries).toEqual([]);
    expect(checkedSummaries).toEqual([[event, { event, saved: 0, skipped: 2 }]]);
    expect(summaries()).toEqual([[event, { event, saved: 1, skipped: 1 }]]);
    const after = await savedRows();
    expect(
      after
        .filter((row, index) => row.built_at !== before[index]?.built_at)
        .map((row) => row.conversation_id),
    ).toEqual([String(ids[0])]);
    expect(after.find((row) => row.conversation_id === String(ids[1]))).toEqual(
      before.find((row) => row.conversation_id === String(ids[1])),
    );
  } finally {
    meter.restore();
    await runInDurableObject(owner(), (agent) => {
      agent["sessionListMaintenanceRunning"] = false;
    });
  }
});
