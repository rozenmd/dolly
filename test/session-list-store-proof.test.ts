import { env } from "cloudflare:workers";
import { abortAllDurableObjects, runInDurableObject, SELF } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { sessionMetadataKey, type SessionMetadata } from "../src/model-defaults";
import type { SavedSession } from "../src/session-contracts";
import { headers, signIn } from "./session";

const owner = () => env.AGENT.getByName("owner");
const testSetting = env.DOLLY_TEST;

// The production decision matters: DOLLY_TEST normally forces both a live comparison and a list
// rebuild even inside the trust window. Set the binding again after a forced object restart.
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

    // A full first listing establishes the complete SQL table. A pinned baseline can have an empty
    // body and still require a 200 for changed counts after the trust window.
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
      // Deliberately bypass the writer. The fingerprint still matches and no dirty mark warns the
      // SQL reader, so comparing SQL with the already-served body would silently re-certify it.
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
      // The fast production path is allowed to trust its existing in-memory baseline until expiry.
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
      // The authoritative pinned rebuild contains no rows to write back. A second tab carrying
      // the old validator must not replace the repaired counts with the stale SQL counts.
      const secondTab = await list(scope, tag);
      expect(secondTab.status).toBe(200);
      expect(secondTab.headers.get("X-Dolly-Counts")).toBe(fresh.headers.get("X-Dolly-Counts"));
    }
  },
);

it("preserves proven scope versions when a second cold tab or a lazy scope loads", async () => {
  // Two tabs can share a validator. A startup that cannot offer one still needs a body,
  // not a new generation. Warm both scopes first, as a prior tab with Pinned open would.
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
