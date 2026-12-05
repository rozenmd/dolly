import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc } from "@earendil-works/pi-durable";
import { expect, it, vi } from "vite-plus/test";
import { sessionMetadataKey, type SessionMetadata } from "../src/model-defaults";
import { PROMPTED_BACKFILL_KEY } from "../src/session-list";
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
        await agent["sessionListFill"](globals.redaction, globals);
        expect(agent["sessionList"].ready(globals.redaction)).toBe(true);
        expect(await state.storage.get(PROMPTED_BACKFILL_KEY)).toBeTruthy();
        expect((await state.storage.get<SessionMetadata>(key))?.promptedAt).toBe(120);
        const row = JSON.parse(agent["sessionList"].storedRow(String(id))!);
        expect(row).toMatchObject({ archived: true, promptedAt: 120 });

        if (scenario === "unseen failure") expect(row.attention?.reason).toBe("failed");
        else expect(row.attention).toBeUndefined();

        if (scenario === "stable") expect(agent["sessionsVersion"]).toBe(before);
        else expect(agent["sessionsVersion"]).toBeGreaterThan(before);
      } finally {
        agent["env"].DOLLY_TEST = setting;
      }
    });
  },
);

it("publishes a sweep repair and its first-observed failure as one change", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (agent) => {
    const id = await agent["harness"].commit(
      async (tx) => (await tx.createConversation({ ownership: { kind: "ownerless" } })).id,
      BACKGROUND_CONTEXT,
    );

    const globals = await agent["listGlobals"]();
    await agent["liveSessions"]("all", undefined, globals);
    await agent["harness"].commit(async (tx) => {
      const live = await tx.doc(LiveDoc, id);
      // SAFETY: the listing uses the branded task ID only as the failure's identity.
      live.runFailure = { taskId: 1 as never, inputs: [], reason: "model_error" };
    }, BACKGROUND_CONTEXT);
    // No writer marked it. The sweep both stores the first sighting and discovers the
    // changed attention field. Those describe one publication, not a second change later.
    const announce = vi.spyOn(agent["sessionsFeed"], "announce");

    try {
      await agent["sessionListMaintenance"](globals.redaction, globals);
      expect(JSON.parse(agent["sessionList"].storedRow(String(id))!)).toMatchObject({
        attention: { reason: "failed" },
      });
      expect(announce).toHaveBeenCalledTimes(1);
    } finally {
      announce.mockRestore();
    }
  });
});
