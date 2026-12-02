import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { SavedSession } from "../src/session-contracts";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";

/** The owner renaming a session from the web app: PUT /api/sessions/:id/title. */

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

beforeEach(async () => {
  await reset();
  await signIn();
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:openai", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
    });
  });
  // No model or connection call is expected; anything else gets an empty JSON answer.
  mockFetch(async () => Response.json({}));
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

async function list() {
  const response = await SELF.fetch("https://worker/api/sessions", { headers });
  expect(response.status).toBe(200);

  return response.json<SavedSession[]>();
}

const titleOf = async (id: string) => (await list()).find((session) => session.id === id)?.title;

async function createSession() {
  const response = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
  expect(response.status).toBe(201);

  return (await response.json<{ id: string }>()).id;
}

/** A body sent as raw text, so malformed ones the endpoint must refuse can be sent too. */
const send = (id: string, body: string, init: RequestInit = { headers }) =>
  SELF.fetch(`https://worker/api/sessions/${id}/title`, { ...init, method: "PUT", body });

/** A rename with a well-formed body. */
const rename = (id: string, title: string, init?: RequestInit) =>
  send(id, JSON.stringify({ title }), init);

it("saves a trimmed title, lists it and reports the one it replaced", async () => {
  const id = await createSession();

  const response = await rename(id, "  Ship the billing migration  ");

  // A new session has no saved title yet (the list shows a placeholder), so none is replaced.
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ title: "Ship the billing migration" });
  expect(await titleOf(id)).toBe("Ship the billing migration");

  // Renaming again replaces it, and reports the owner's last name as the previous one.
  const again = await rename(id, "Dolly");

  expect(again.status).toBe(200);
  expect(await again.json()).toEqual({ title: "Dolly", previous: "Ship the billing migration" });
  expect(await titleOf(id)).toBe("Dolly");
});

it("refuses empty, too long and multi-line titles with the rule's message, keeping the title", async () => {
  const id = await createSession();
  expect((await rename(id, "Keep this name")).status).toBe(200);

  for (const [title, error] of [
    ["", "The title is empty"],
    ["   ", "The title is empty"],
    ["x".repeat(61), "longer than 60 characters"],
    ["Two\nlines", "control characters or line breaks"],
  ]) {
    const response = await rename(id, title);

    expect(response.status).toBe(400);
    expect((await response.json<{ error: string }>()).error).toContain(error);
  }

  // Exactly 60 characters is the longest title allowed.
  expect((await rename(id, "y".repeat(60))).status).toBe(200);
  expect(await titleOf(id)).toBe("y".repeat(60));
});

it("refuses malformed bodies and unknown sessions", async () => {
  const id = await createSession();

  for (const body of ["not json", "{}", '{"title":3}', '{"title":null}']) {
    const response = await send(id, body);

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Expected a title string" });
  }

  const missing = await rename("missing", "Anything");

  expect(missing.status).toBe(404);
  expect(await missing.json()).toEqual({ error: "Session not found" });
});

it("requires the signed-in owner", async () => {
  const id = await createSession();
  expect((await rename(id, "Mine")).status).toBe(200);

  expect((await rename(id, "Theirs", {})).status).toBe(401);
  expect(
    (await rename(id, "Theirs", { headers: { Cookie: "__Host-dolly-session=forged" } })).status,
  ).toBe(401);
  expect(await titleOf(id)).toBe("Mine");
});

it("keeps the chief of staff titled by its name", async () => {
  // Listing with a model connected creates the chief of staff.
  const chief = (await list()).find((session) => session.chief);
  expect(chief).toBeDefined();

  const response = await rename(chief!.id, "Renamed chief");

  expect(response.status).toBe(400);
  expect((await response.json<{ error: string }>()).error).toContain("Settings > Account");
  expect(await titleOf(chief!.id)).toBe(chief!.title);
});

it("redacts a stored MCP secret from the title, as retitle_session does", async () => {
  const secret = "plainsecret123456";

  const added = await SELF.fetch("https://worker/api/connections/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({
      name: "keyed",
      url: "https://keyed.example/mcp",
      headers: { "X-Secret-Key": secret },
    }),
  });

  expect(added.status).toBe(200);

  const id = await createSession();
  const response = await rename(id, `Use ${secret} here`);

  expect(response.status).toBe(200);

  const { title } = await response.json<{ title: string }>();

  expect(title).not.toContain(secret);
  expect(title).toMatch(/^Use .+ here$/);
  expect(await titleOf(id)).toBe(title);
});
