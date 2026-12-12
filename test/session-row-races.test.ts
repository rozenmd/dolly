import { env } from "cloudflare:workers";
import { reset, runInDurableObject, SELF } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { beforeEach, expect, it } from "vite-plus/test";
import { headers, signIn } from "./session";

beforeEach(async () => {
  await reset();
  await signIn();
});

async function setup() {
  const agent = env.AGENT.getByName("owner");

  const ids = await runInDurableObject(agent, async (instance) => {
    const create = async () =>
      String(
        (
          await instance["harness"].createConversation(
            { ownership: { kind: "ownerless" } },
            BACKGROUND_CONTEXT,
          )
        ).id,
      );

    return [await create(), await create()] as const;
  });

  await SELF.fetch("https://worker/api/sessions", { headers });
  const list = await SELF.fetch("https://worker/api/sessions?scope=active", { headers });
  const version = Number(/^"(\d+):active"$/.exec(list.headers.get("ETag")!)?.[1]);
  expect(version).toBeGreaterThan(0);

  return { agent, ids, version };
}

it.each(["list read", "competing writes"] as const)(
  "does not publish a superseded row projection after %s",
  async (race) => {
    const {
      agent,
      ids: [first, other],
      version,
    } = await setup();

    const latest = await runInDurableObject(agent, async (instance) => {
      const original = instance["projectSessions"].bind(instance);
      const read = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
                                                                                    
      instance["projectSessions"] = async (...args) => {
        const snapshot = await original(...args);

        if (args[1] === first) {
          instance["projectSessions"] = original;
          read.resolve();
          await release.promise;
        }

        return snapshot;
      };

      const pin = instance.updateSession(first, { pinned: true });
      await read.promise;

      try {
        if (race === "list read") {
          const page = await instance.sessionsPage("active", [version]);
          expect(page.notModified).toBe(false);
          expect(JSON.parse(page.body!)).toContainEqual(
            expect.objectContaining({ id: first, pinnedAt: expect.any(Number) }),
          );
        } else {
          await instance.updateSession(other, { pinned: true });
          await instance.updateSession(first, { pinned: false });
        }
      } finally {
        release.resolve();
      }

      await pin;

      return instance["sessionsVersion"];
    });

    expect(latest).toBeGreaterThan(version);

    for (const scope of ["active", "all"]) {
      const url = `https://worker/api/sessions?scope=${scope}`;

      const result = await SELF.fetch(url, {
        headers: { ...headers, "If-None-Match": `"${latest}:${scope}"` },
      });

      expect(result.status).toBe(race === "list read" && scope === "all" ? 200 : 304);
      expect(result.headers.get("ETag")).toBe(`"${latest}:${scope}"`);

      const rows = await (
        await SELF.fetch(url, { headers })
      ).json<{ id: string; pinnedAt?: number }[]>();

      expect(rows.filter((row) => row.pinnedAt).map((row) => row.id)).toEqual([
        race === "list read" ? first : other,
      ]);
    }
  },
);
