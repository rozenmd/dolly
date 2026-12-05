import { env } from "cloudflare:workers";
import { runInDurableObject, SELF } from "cloudflare:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { expect, it } from "vite-plus/test";
import { headers, signIn } from "./session";

it("publishes each visible pin and schedule change once, not retries or refusals", async () => {
  await signIn();
  const stub = env.AGENT.getByName("owner");

  const id = await runInDurableObject(stub, async (agent) => {
    const conversation = await agent["harness"].createConversation(
      { ownership: { kind: "ownerless" } },
      BACKGROUND_CONTEXT,
    );

    await agent["recordStatus"](conversation.id);

    return String(conversation.id);
  });

  const list = () => SELF.fetch("https://worker/api/sessions", { headers });
  expect(await (await list()).json()).toEqual([
    expect.objectContaining({ id, status: expect.objectContaining({ waitingOn: "owner" }) }),
  ]);
  let publications = 0;
  await runInDurableObject(stub, async (agent) => {
    const feed = agent["sessionsFeed"];
    const announce = feed.announce.bind(feed);
    feed.announce = (change) => {
      publications++;
      announce(change);
    };
  });

  const pin = () =>
    SELF.fetch(`https://worker/api/sessions/${id}`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ pinned: true }),
    });

  const pinned = await (await pin()).json();
  expect(pinned).toMatchObject({ pinned: true });
  expect(await (await pin()).json()).toEqual(pinned);
  expect(publications).toBe(1);

  const body = {
    at: new Date(Date.now() + 3_600_000).toISOString(),
    requestId: crypto.randomUUID(),
  };

  const schedule = (content: string) =>
    SELF.fetch(`https://worker/api/sessions/${id}/scheduled`, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...body, content }),
    });

  const scheduled = await (await schedule("later")).json<{ id: string }>();
  expect(scheduled.id).toBeTruthy();
  expect(await (await schedule("later")).json()).toMatchObject({ id: scheduled.id });
  expect((await schedule("different")).status).toBe(409);
  expect(publications).toBe(2);
  expect(await (await list()).json()).toEqual([
    expect.objectContaining({ id, status: expect.objectContaining({ waitingOn: "schedule" }) }),
  ]);

  const cancel = () =>
    SELF.fetch(`https://worker/api/sessions/${id}/scheduled/${scheduled.id}`, {
      method: "DELETE",
      headers,
    });

  expect((await cancel()).status).toBe(200);
  expect((await cancel()).status).toBe(404);
  expect(publications).toBe(3);

  // A Pi setting has no SessionMetadata patch. It must still move the validator exactly once.
  const settings = () =>
    SELF.fetch(`https://worker/api/sessions/${id}/settings`, {
      method: "PUT",
      headers,
      body: JSON.stringify({ thinkingLevel: "low" }),
    });

  expect(await (await settings()).json()).toMatchObject({ thinkingLevel: "low" });
  expect(await (await settings()).json()).toMatchObject({ thinkingLevel: "low" });
  expect(publications).toBe(4);
  expect(await (await list()).json()).toEqual([
    expect.objectContaining({
      id,
      thinkingLevel: "low",
      status: expect.objectContaining({ waitingOn: "owner" }),
    }),
  ]);
});
