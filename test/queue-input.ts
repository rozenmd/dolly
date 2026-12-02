import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ConversationId } from "@earendil-works/pi-durable";
import type { TextContent } from "@earendil-works/pi-ai";
import { OwnerInputDoc } from "../src/automation-tool";

/**
 * Queue an input in session `id`'s inbox as the non-owner sources do (a scheduled prompt, a CI
 * wake, a spawned task's report): a follow-up for the next turn, or a steer for the next step
 * boundary. The owner's own sends never queue; `owner` records it as the owner's, as messages an
 * older web app queued are. Returns its submission ID.
 */
export function queueInput(
  id: string,
  content: string | TextContent[],
  whenBusy: "followUp" | "steer",
  owner = false,
) {
  return runInDurableObject(env.AGENT.getByName("owner"), async (instance, state) => {
    const conversationId = (await state.storage.get<ConversationId>(`session:${id}`))!;
    const conversation = await instance["harness"].conversation(conversationId, BACKGROUND_CONTEXT);

    if (!conversation) throw new Error(`No conversation for session ${id}`);

    return await conversation.commit(async (tx) => {
      const submission = await conversation.submit(tx, {
        type: "input",
        content,
        requestId: crypto.randomUUID(),
        whenBusy,
      });

      if (owner) (await tx.doc(OwnerInputDoc, conversationId)).submissions.push(submission);

      return submission;
    }, BACKGROUND_CONTEXT);
  });
}
