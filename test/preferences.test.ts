import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it } from "vite-plus/test";
import { PREFERENCES_KEY } from "../src/preferences";
import { headers, signIn } from "./session";

const owner = () => env.AGENT.getByName("owner");

const read = () => SELF.fetch("https://worker/api/settings/preferences", { headers });

/** A request body as sent, including the malformed ones the endpoint must refuse. */
type Sent = {
  chiefWorkspacesOpen?: boolean | string | null;
  busySend?: string | null;
  somethingElse?: number;
};

const send = (body: string) =>
  SELF.fetch("https://worker/api/settings/preferences", {
    method: "PUT",
    headers: { ...headers, "Content-Type": "application/json" },
    body,
  });

const write = (body: Sent) => send(JSON.stringify(body));

beforeEach(async () => {
  await reset();
  await signIn();
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.delete(PREFERENCES_KEY);
  });
});

afterEach(async () => {
  await abortAllDurableObjects();
});

it("keeps the chief's sidebar section open until the owner closes it, in the owner Durable Object", async () => {
  const fresh = await read();
  expect(fresh.status).toBe(200);
  expect(await fresh.json()).toEqual({ chiefWorkspacesOpen: true, busySend: "steer" });

  const closed = await write({ chiefWorkspacesOpen: false });
  expect(closed.status).toBe(200);
  expect(await closed.json()).toEqual({ chiefWorkspacesOpen: false, busySend: "steer" });
  expect(await (await read()).json()).toEqual({ chiefWorkspacesOpen: false, busySend: "steer" });

  // It is the owner's, in storage, not a browser's: it survives the object restarting.
  await abortAllDurableObjects();
  expect(await (await read()).json()).toEqual({ chiefWorkspacesOpen: false, busySend: "steer" });
  await runInDurableObject(owner(), async (_, state) => {
    expect(await state.storage.get(PREFERENCES_KEY)).toEqual({
      chiefWorkspacesOpen: false,
      busySend: "steer",
    });
  });

  // A change that names nothing keeps what is saved; unknown fields are not stored.
  expect(await (await write({ somethingElse: 1 })).json()).toEqual({
    chiefWorkspacesOpen: false,
    busySend: "steer",
  });
  await runInDurableObject(owner(), async (_, state) => {
    expect(await state.storage.get(PREFERENCES_KEY)).toEqual({
      chiefWorkspacesOpen: false,
      busySend: "steer",
    });
  });

  expect(await (await write({ chiefWorkspacesOpen: true })).json()).toEqual({
    chiefWorkspacesOpen: true,
    busySend: "steer",
  });
});

it("refuses malformed preferences and leaves the saved ones alone", async () => {
  await write({ chiefWorkspacesOpen: false });

  for (const body of [
    { chiefWorkspacesOpen: "no" },
    { chiefWorkspacesOpen: null },
    { busySend: "later" },
    { busySend: null },
  ]) {
    const response = await write(body);
    expect(response.status, JSON.stringify(body)).toBe(400);
    expect(await response.json()).toEqual({
      error: "Expected chiefWorkspacesOpen (a boolean) or busySend (steer or queue)",
    });
  }

  const unparsed = await send("not json");
  expect(unparsed.status).toBe(400);
  expect(await unparsed.json()).toEqual({
    error: "Expected chiefWorkspacesOpen (a boolean) or busySend (steer or queue)",
  });

  expect(await (await read()).json()).toEqual({ chiefWorkspacesOpen: false, busySend: "steer" });
});

it("reads stored values that no longer decode as the defaults", async () => {
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put(PREFERENCES_KEY, { chiefWorkspacesOpen: "yes" });
  });

  expect(await (await read()).json()).toEqual({ chiefWorkspacesOpen: true, busySend: "steer" });

  // Each value that no longer decodes falls back on its own; the others keep theirs.
  await runInDurableObject(owner(), async (_, state) => {
    await state.storage.put(PREFERENCES_KEY, { chiefWorkspacesOpen: false, busySend: "later" });
  });

  expect(await (await read()).json()).toEqual({ chiefWorkspacesOpen: false, busySend: "steer" });
});

it("steers by default and keeps the owner's choice of queueing in the owner Durable Object", async () => {
  expect((await (await read()).json<{ busySend: string }>()).busySend).toBe("steer");

  const queued = await write({ busySend: "queue" });
  expect(queued.status).toBe(200);
  expect(await queued.json()).toEqual({ chiefWorkspacesOpen: true, busySend: "queue" });

  // Changing another preference keeps it.
  await write({ chiefWorkspacesOpen: false });
  await abortAllDurableObjects();
  expect(await (await read()).json()).toEqual({ chiefWorkspacesOpen: false, busySend: "queue" });
  await runInDurableObject(owner(), async (_, state) => {
    expect(await state.storage.get(PREFERENCES_KEY)).toEqual({
      chiefWorkspacesOpen: false,
      busySend: "queue",
    });
  });
});

it("needs a signed-in owner", async () => {
  const response = await SELF.fetch("https://worker/api/settings/preferences");
  expect(response.status).toBe(401);

  const put = await SELF.fetch("https://worker/api/settings/preferences", {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chiefWorkspacesOpen: false }),
  });

  expect(put.status).toBe(401);
});
