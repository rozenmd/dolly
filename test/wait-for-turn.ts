import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { agentFor } from "../src/session-home";

export async function waitForTurnToSettle(id: string) {
  await runInDurableObject(await agentFor(env, id), async (agent) => {
    const local = await agent["conversationOf"](id);

    if (local === undefined) throw new Error(`Missing conversation for session ${id}`);
    const conversation = await agent["harness"].conversation(local, BACKGROUND_CONTEXT);

    if (!conversation) throw new Error(`Missing conversation ${local}`);
    await conversation.waitForIdle(BACKGROUND_CONTEXT);
  });
}
