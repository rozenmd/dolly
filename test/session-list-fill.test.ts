import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vite-plus/test";
import { sessionMetadataKey, type SessionMetadata } from "../src/model-defaults";
import { PROMPTED_BACKFILL_KEY } from "../src/session-list";
import { DIRTY_LIMIT, MAINTENANCE_DRAIN_ROWS } from "../src/session-list-store";
import { sessionStatusKey } from "../src/session-status";

it.each(["stable", "unseen failure", "attention cleared"] as const)(
  "publishes only visible mutations during a production fill: %s",
  async (scenario) => {
    await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
      const setting = agent["env"].DOLLY_TEST;
      agent["env"].DOLLY_TEST = "0";

      try {
        const id = await agent["harness"].commit(async (tx) => {
          const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } });

          if (scenario === "unseen failure") {
            const live = await tx.doc(LiveDoc, conversation.id);
            live.runFailure = {
              // SAFETY: the listing uses the branded task ID only as the failure's identity.
              taskId: 1 as never,
              inputs: [],
              reason: "model_error",
            };
          }

          return conversation.id;
        }, BACKGROUND_CONTEXT);

        const key = sessionMetadataKey(id);
        await state.storage.put(key, { archived: true, createdAt: 120 } satisfies SessionMetadata);

        if (scenario === "attention cleared")
          await state.storage.put(sessionStatusKey(id), {
            text: "Waiting",
            at: 100,
            ask: "Ready?",
          });

        const globals = await agent["listGlobals"]();
        expect(agent["sessionList"].adopt(globals.redaction)).toBe(false);
        const before = agent["sessionsVersion"];
        const beforeRecord = await state.storage.get("sessions-version-bump");
        expect(beforeRecord).toMatchObject({ version: before });
        await agent["sessionListMaintenance"](globals.redaction, globals);
        expect(agent["sessionList"].ready(globals.redaction)).toBe(true);
        expect(await state.storage.get(PROMPTED_BACKFILL_KEY)).toBeTruthy();
        expect((await state.storage.get<SessionMetadata>(key))?.promptedAt).toBe(120);
        const row = JSON.parse(agent["sessionList"].storedRow(String(id))!);
        expect(row).toMatchObject({ archived: true, promptedAt: 120 });

        if (scenario === "unseen failure") expect(row.attention?.reason).toBe("failed");
        else expect(row.attention).toBeUndefined();

        if (scenario === "stable") {
          expect(agent["sessionsVersion"]).toBe(before);
          expect(await state.storage.get("sessions-version-bump")).toEqual(beforeRecord);

          // With a complete table and no dirty rows, the next two passes claim distinct guards.
          for (const guard of ["sweep", "presence"] as const) {
            expect(agent["sessionList"].taskLastRun(guard)).toBe(0);
            await agent["sessionListMaintenance"](globals.redaction, globals);
            expect(agent["sessionList"].taskLastRun(guard)).toBeGreaterThan(0);
            expect(agent["sessionsVersion"]).toBe(before);
            expect(await state.storage.get("sessions-version-bump")).toEqual(beforeRecord);
          }
        } else {
          expect(agent["sessionsVersion"]).toBeGreaterThan(before);
          expect(await state.storage.get("sessions-version-bump")).toMatchObject({
            version: agent["sessionsVersion"],
            cause: "fill",
          });
        }
      } finally {
        agent["env"].DOLLY_TEST = setting;
      }
    });
  },
);

it.each(["sweep_heal", "drain"] as const)(
  "publishes a first failure exactly once as %s",
  async (cause) => {
    await runInDurableObject(env.AGENT.getByName("owner"), async (agent, state) => {
      const ids = await agent["harness"].commit(async (tx) => {
        const ids = [];
        const count = cause === "drain" ? DIRTY_LIMIT + 1 : 1;

        for (let index = 0; index < count; index++) {
          ids.push((await tx.createConversation({ ownership: { kind: "ownerless" } })).id);
        }

        return ids;
      }, BACKGROUND_CONTEXT);

      const globals = await agent["listGlobals"]();
      const id = ids[0]!;
      await agent["liveSessions"]("all", undefined, globals);
      await agent["harness"].commit(async (tx) => {
        const live = await tx.doc(LiveDoc, id);
        // SAFETY: the listing uses the branded task ID only as the failure's identity.
        live.runFailure = { taskId: 1 as never, inputs: [], reason: "model_error" };
      }, BACKGROUND_CONTEXT);

      // Without a mark the sweep both stores the first sighting and heals the attention field.
      // With a backlog the oldest mark must be rebuilt in the first bounded drain instead.
      if (cause === "drain") {
        agent["sessionList"].markDirty([String(id)]);
        agent["sessionList"].markDirty(ids.slice(1).map(String));
      }

      const before = agent["sessionsVersion"];
      const announce = vi.spyOn(agent["sessionsFeed"], "announce");

      try {
        await agent["sessionListMaintenance"](globals.redaction, globals);
        expect(JSON.parse(agent["sessionList"].storedRow(String(id))!)).toMatchObject({
          attention: { reason: "failed" },
        });
        expect(announce).toHaveBeenCalledTimes(1);
        expect(agent["sessionsVersion"]).toBeGreaterThan(before);
        expect(await state.storage.get("sessions-version-bump")).toMatchObject({
          cause,
          version: agent["sessionsVersion"],
        });

        if (cause === "drain") {
          expect(agent["sessionList"].dirtyCount()).toBeLessThan(ids.length);
          expect(agent["sessionList"].dirtyCount()).toBeGreaterThanOrEqual(
            ids.length - MAINTENANCE_DRAIN_ROWS,
          );
        }
      } finally {
        announce.mockRestore();
      }
    });
  },
);
