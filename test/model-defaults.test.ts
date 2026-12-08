import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import { headers, signIn } from "./session";
import { mockFetch } from "./titles";

const access = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" }, exp: 9_999_999_999 }))}.signature`;

/** A JSON request body: settings, a new session or a message. */
type Body = Record<string, string | boolean | null>;

const call = (path: string, method = "GET", body?: Body) =>
  SELF.fetch(`https://worker/api${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

type Listed = {
  id: string;
  model: string;
  thinkingLevel?: string;
  speed?: string;
  autoFallback?: boolean;
};

const listed = async (id: string) =>
  (await (await call("/sessions")).json<Listed[]>()).find((session) => session.id === id);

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
});

afterEach(() => vi.restoreAllMocks());

it("saves default effort, speed and auto-fallback and starts new sessions with them", async () => {
  const saved = await call("/settings/model", "PUT", {
    thinkingLevel: "high",
    speed: "fast",
    autoFallback: false,
  });

  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({
    model: null,
    effective: "gpt-6-luna",
    usable: true,
    thinkingLevel: "high",
    speed: "fast",
    autoFallback: false,
    fallback: { model: null, usable: true },
    ultrafastAvailable: false,
  });

  const invalid: Body[] = [
    { speed: "turbo" },
    { thinkingLevel: "extreme" },
    { autoFallback: "yes" },
  ];

  for (const body of invalid) expect((await call("/settings/model", "PUT", body)).status).toBe(400);

  const created = await call("/sessions", "POST", {});
  expect(created.status).toBe(201);
  const session = await created.json<Listed>();
  expect(session).toMatchObject({ thinkingLevel: "high", speed: "fast", autoFallback: false });
  expect(await listed(session.id)).toMatchObject({
    thinkingLevel: "high",
    speed: "fast",
    autoFallback: false,
  });

  // Choices made in the composer override the defaults.
  const chosen = await call("/sessions", "POST", { thinkingLevel: "low", speed: "standard" });
  expect(await chosen.json()).toMatchObject({ thinkingLevel: "low", speed: "standard" });

  // An existing session changes speed and auto-fallback on its own.
  const changed = await call(`/sessions/${session.id}/settings`, "PUT", {
    speed: "standard",
    autoFallback: true,
  });

  expect(changed.status).toBe(200);
  expect(await changed.json()).toEqual({ speed: "standard", autoFallback: true });
  expect((await call(`/sessions/${session.id}/settings`, "PUT", { speed: "turbo" })).status).toBe(
    400,
  );
  await abortAllDurableObjects();
  expect(await listed(session.id)).toMatchObject({
    thinkingLevel: "high",
    speed: "standard",
    autoFallback: true,
  });

  // Reset each default back to the built-in one; the defaults survive restarts until then.
  expect(await (await call("/settings/model")).json()).toMatchObject({ thinkingLevel: "high" });

  const restored = await call("/settings/model", "PUT", {
    thinkingLevel: null,
    speed: null,
    autoFallback: null,
  });

  expect(await restored.json()).toMatchObject({
    model: null,
    effective: "gpt-6-luna",
    thinkingLevel: "medium",
    speed: "standard",
    autoFallback: true,
    ultrafastAvailable: false,
  });
  expect(await (await call("/sessions", "POST", {})).json()).toMatchObject({
    thinkingLevel: "medium",
    speed: "standard",
    autoFallback: true,
  });
});

/** A ChatGPT access token on `plan` (opensession reads `chatgpt_plan_type` from it). */
const tokenOn = (plan?: string) =>
  `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account", ...(plan && { chatgpt_plan_type: plan }) }, exp: 9_999_999_999 })).replace(/=+$/, "")}.signature`;

it("sends ChatGPT's service tier for the session's speed, model and plan", async () => {
  const tiers: (string | undefined)[] = [];

  mockFetch(async (url, init) => {
    expect(String(url)).toContain("api.openai.com/v1/responses");

    const body = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Struct({ service_tier: Schema.optional(Schema.String) })),
    )(await new Response(init?.body).text());

    tiers.push(body.service_tier);

    return Response.json({ error: { message: "Model unavailable" } }, { status: 400 });
  });

  const send = async (model: string, speed: string) => {
    const { id } = await (await call("/sessions", "POST", { model, speed })).json<{ id: string }>();
    const before = tiers.length;

    const sent = await call(`/sessions/${id}/messages`, "POST", {
      content: "hi",
      requestId: crypto.randomUUID(),
    });

    expect(sent.status).toBe(202);
    await expect.poll(() => tiers.length, { timeout: 4000 }).toBe(before + 1);

    return tiers.at(-1);
  };

  expect(await (await call("/settings/model")).json()).toMatchObject({ ultrafastAvailable: false });
  expect(await send("gpt-6-luna", "standard")).toBeUndefined();
  expect(await send("gpt-6-luna", "fast")).toBe("priority");
  // gpt-5.5's backend doesn't take the priority tier.
  expect(await send("gpt-5.5", "fast")).toBeUndefined();
  // Ultrafast needs a ChatGPT Pro login; short of it the session runs Fast.
  expect(await send("gpt-6.2-sol", "ultrafast")).toBe("priority");

  const signIn = (plan: string) =>
    runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      await state.storage.put("credential:openai", {
        type: "oauth",
        access: tokenOn(plan),
        refresh: "test-refresh",
        expires: Date.now() + 3_600_000,
      });
    });

  // Pro Lite ($100) has no Ultrafast.
  await signIn("prolite");
  expect(await (await call("/settings/model")).json()).toMatchObject({ ultrafastAvailable: false });
  expect(await send("gpt-6.2-sol", "ultrafast")).toBe("priority");

  // Both Pro plans do: $200 ("pro") and $500 ("promax").
  for (const plan of ["pro", "promax"]) {
    await signIn(plan);
    expect(await (await call("/settings/model")).json()).toMatchObject({
      ultrafastAvailable: true,
    });
    expect(await send("gpt-6.2-sol", "ultrafast")).toBe("ultrafast");
  }

  // Only Astra and Sol serve Ultrafast; Luna runs Fast.
  expect(await send("gpt-6-luna", "ultrafast")).toBe("priority");
}, 30_000);

it("keeps each session's effort to what its model accepts", async () => {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("credential:anthropic", { type: "api_key", key: "test-claude-key" });
  });

  // Claude has no "none"; an unsupported level becomes High.
  const claude = await (
    await call("/sessions", "POST", { model: "claude-opus-5-5", thinkingLevel: "off" })
  ).json<Listed>();

  expect(claude.thinkingLevel).toBe("high");

  // GPT-6 Luna accepts none; GPT-6.2 Sol rejects it, so switching model moves it to High.
  const luna = await (
    await call("/sessions", "POST", { model: "gpt-6-luna", thinkingLevel: "off" })
  ).json<Listed>();

  expect(luna.thinkingLevel).toBe("off");

  const switched = await call(`/sessions/${luna.id}/settings`, "PUT", { model: "gpt-6.2-sol" });
  expect(await switched.json()).toEqual({ model: "gpt-6.2-sol", thinkingLevel: "high" });
  expect(await listed(luna.id)).toMatchObject({ model: "gpt-6.2-sol", thinkingLevel: "high" });

  // A saved default effort the default model doesn't take is normalized the same way.
  await call("/settings/model", "PUT", { model: "gpt-6.2-sol", thinkingLevel: "off" });
  expect(await (await call("/sessions", "POST", {})).json()).toMatchObject({
    model: "gpt-6.2-sol",
    thinkingLevel: "high",
  });
});
