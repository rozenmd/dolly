import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject, abortAllDurableObjects } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import * as Schema from "effect/Schema";
import type { Credential, Message } from "@earendil-works/pi-ai";
import type { Env as WorkerEnv } from "../src/env";
import { headers, signIn } from "./session";

declare global {
  namespace Cloudflare {
    interface Env extends WorkerEnv {}
  }
}

const claims = (account: string) =>
  btoa(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: account } }));

const access = `eyJhbGciOiJub25lIn0.${claims("codex-account")}.signature`;
const idToken = `eyJhbGciOiJub25lIn0.${btoa(JSON.stringify({ chatgpt_account_id: "codex-account" }))}.signature`;
const appAccess = `eyJhbGciOiJub25lIn0.${claims("app-account")}.signature`;

const json = (value: Schema.Json, status = 200) => Response.json(value, { status });

const tokens = {
  access_token: access,
  refresh_token: "private-refresh",
  id_token: idToken,
  expires_in: 3600,
};

const device = { device_auth_id: "private-device", user_code: "ABCD-1234", interval: 5 };

type Awaiting = {
  state: "awaiting_code";
  verificationUri: string;
  userCode: string;
  pollAfterSeconds: number;
};

const status = async () => (await SELF.fetch("https://worker/api/auth/codex", { headers })).json();

const start = async () =>
  (await SELF.fetch("https://worker/api/auth/codex", { method: "POST", headers })).json<Awaiting>();

/** The device grant the Worker has pending, as it is stored. */
type DeviceGrant = { nextPollAt: number; expiresAt: number };

/** A pending device grant that is due: the next GET poll asks ChatGPT again. */
const dueDevice = () =>
  runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const stored = await state.storage.get<DeviceGrant>("login:codex");

    await state.storage.put("login:codex", { ...stored, nextPollAt: 0 });
  });

/** Every URL a mocked `fetch` was asked for, in order. */
const urls = (fetch: { mock: { calls: unknown[][] } }) =>
  fetch.mock.calls.map((call) => String(call[0]));

const stored = (key: string) =>
  runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => state.storage.get(key));

/** Every request a device sign-in makes, answered the way ChatGPT answers it. */
const deviceSignIn = () =>
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    const target = String(url);

    if (target.endsWith("/api/accounts/deviceauth/usercode")) {
      expect(JSON.parse(String(init?.body))).toEqual({
        client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
      });

      return json(device);
    }

    if (target.endsWith("/api/accounts/deviceauth/token")) {
      expect(JSON.parse(String(init?.body))).toEqual({
        device_auth_id: "private-device",
        user_code: "ABCD-1234",
      });

      return json({ authorization_code: "private-code", code_verifier: "private-verifier" });
    }

    if (target.endsWith("/oauth/token")) {
      expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
        grant_type: "authorization_code",
        client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
        code: "private-code",
        code_verifier: "private-verifier",
        redirect_uri: "https://auth.openai.com/deviceauth/callback",
      });

      return json(tokens);
    }

    throw new Error(`unexpected request to ${target}`);
  });

beforeEach(async () => {
  await reset();
  await signIn();
});

afterEach(async () => {
  await abortAllDurableObjects();
  vi.restoreAllMocks();
});

describe("Codex sign-in", () => {
  it("answers a refused device grant with its reason, without the code or a token", async () => {
    deviceSignIn();
    await start();

    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      json({ error: "access_denied" }, 400),
    );

    await dueDevice();
    const refused = await SELF.fetch("https://worker/api/auth/codex", { headers });

    expect(refused.status).toBe(400);
    const { error } = await refused.json<{ error: string }>();

    expect(error).toContain("ChatGPT did not approve this sign-in");
    expect(error).toContain("access_denied");
    // What the person typed and the Worker's own device id stay out of the answer.
    expect(error).not.toContain("ABCD-1234");
    expect(error).not.toContain("private-device");

    // The refused code is dropped rather than polled again and again.
    expect(await status()).toEqual({ state: "not_connected" });
  });

  it("shows a device code, stores its own credential and signs out", async () => {
    const fetch = deviceSignIn();

    const awaiting = await start();
    expect(awaiting).toMatchObject({
      state: "awaiting_code",
      verificationUri: "https://auth.openai.com/codex/device",
      userCode: "ABCD-1234",
    });
    expect(awaiting.pollAfterSeconds).toBeGreaterThan(0);

    // The code is not polled before its interval, and a restart resumes it rather than replacing it.
    expect(await status()).toMatchObject({ state: "awaiting_code", userCode: "ABCD-1234" });
    expect(fetch).toHaveBeenCalledTimes(1);

    await abortAllDurableObjects();
    await dueDevice();
    expect(await status()).toEqual({ state: "connected" });

    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      // Its own credential, separate from the connected app's, with the account it belongs to.
      expect(await state.storage.get("credential:openai-codex")).toMatchObject({
        type: "oauth",
        access,
        refresh: "private-refresh",
        accountId: "codex-account",
        signIn: "codex",
      });
      expect(await state.storage.get("credential:openai")).toBeUndefined();
      expect(await state.storage.get("login:codex")).toBeUndefined();
    });

    // No response ever carries a token.
    const text = JSON.stringify(await status());
    expect(text).not.toContain(access);
    expect(text).not.toContain("private-refresh");

    expect(
      await (
        await SELF.fetch("https://worker/api/auth/codex", { method: "DELETE", headers })
      ).json(),
    ).toEqual({ state: "not_connected" });
    expect(await stored("credential:openai-codex")).toBeUndefined();
  });

  it("keeps a pending code while ChatGPT has not approved it yet", async () => {
    vi.spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => json(device))
      .mockImplementation(async () => json({ error: "deviceauth_authorization_pending" }, 403));

    await start();
    await dueDevice();

    expect(await status()).toMatchObject({ state: "awaiting_code", userCode: "ABCD-1234" });
    expect(await stored("credential:openai-codex")).toBeUndefined();
  });

  it("expires a device code nobody approved", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => json(device));
    await start();
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      const grant = await state.storage.get<DeviceGrant>("login:codex");

      await state.storage.put("login:codex", { ...grant, expiresAt: 0 });
    });

    expect(await status()).toEqual({ state: "expired" });
    expect(await status()).toEqual({ state: "not_connected" });
  });
});

/**
 * One model request through the provider the Agent registers, with a fixed sign-in. It runs inside
 * the owner Durable Object, whose storage holds the credential, and answers with the assistant
 * message the request produced.
 */
const ask = (
  signIn: "connected-app" | "codex",
  credential: Credential,
  {
    key = signIn === "codex" ? "openai-codex" : "openai",
    messages = [{ role: "user", content: "hi", timestamp: Date.now() }],
    onPayload,
  }: {
    key?: string;
    messages?: Message[];
    onPayload?: (payload: string) => void;
  } = {},
) =>
  runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const { createModels } = await import("@earendil-works/pi-ai/models");
    const { Credentials, chatgptCredentials } = await import("../src/credentials");
    const { chatgptProvider } = await import("../src/chatgpt-login");

    await state.storage.put(`credential:${key}`, credential);

    const models = createModels({
      credentials: chatgptCredentials(new Credentials(state.storage), () => signIn),
    });

    models.setProvider(chatgptProvider(undefined, undefined, () => signIn));

    const model = models.getModel("openai", "gpt-6-luna");

    if (!model) throw new Error("The ChatGPT catalog has no gpt-6-luna");

    return models.completeSimple(
      model,
      { messages },
      {
        sessionId: "conv-1",
        onPayload: (payload) => {
          onPayload?.(JSON.stringify(payload));
        },
      },
    );
  });

/** A Responses SSE stream answering `text`, as both adapters read it. */
const reply = (text: string) =>
  new Response(
    [
      {
        type: "response.created",
        response: { id: "resp_test", status: "in_progress", output: [] },
      },
      {
        type: "response.output_item.added",
        output_index: 0,
        item: { type: "message", id: "msg_test", role: "assistant", content: [] },
      },
      {
        type: "response.output_text.delta",
        output_index: 0,
        content_index: 0,
        item_id: "msg_test",
        delta: text,
      },
      {
        type: "response.output_item.done",
        output_index: 0,
        item: {
          type: "message",
          id: "msg_test",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text, annotations: [] }],
        },
      },
      {
        type: "response.completed",
        response: {
          id: "resp_test",
          status: "completed",
          output: [
            {
              type: "message",
              id: "msg_test",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text, annotations: [] }],
            },
          ],
          usage: {
            input_tokens: 3,
            output_tokens: 2,
            total_tokens: 5,
            input_tokens_details: { cached_tokens: 0 },
          },
        },
      },
    ]
      .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );

describe("Codex requests", () => {
  it("sends codex requests to the Codex backend with Dolly's identity", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe("https://chatgpt.com/backend-api/codex/responses");
      const sent = new Headers(init?.headers);
      expect(sent.get("authorization")).toBe(`Bearer ${access}`);
      // The plan's account comes from the token claim; the request names Dolly, not the Codex CLI.
      expect(sent.get("chatgpt-account-id")).toBe("codex-account");
      expect(sent.get("originator")).toBe("dolly");
      expect(sent.get("user-agent")).toMatch(/^dolly\//);
      expect(sent.get("session-id")).toBe("conv-1");

      return reply("Hello from Codex");
    });

    const message = await ask("codex", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
      signIn: "codex",
      accountId: "codex-account",
    });

    expect(message.stopReason).toBe("stop");
    expect(message.errorMessage).toBeUndefined();
    expect(message.content).toMatchObject([{ type: "text", text: "Hello from Codex" }]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps connected-app requests on the OpenAI Responses endpoint", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe("https://api.openai.com/v1/responses");
      expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${appAccess}`);

      return reply("Hello from ChatGPT");
    });

    const message = await ask("connected-app", {
      type: "oauth",
      access: appAccess,
      refresh: "app-refresh",
      expires: Date.now() + 3_600_000,
      clientId: "app_dolly_registered",
      scopes: ["chatgpt.tokens.use.direct"],
    });

    expect(message.content).toMatchObject([{ type: "text", text: "Hello from ChatGPT" }]);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("names an HTML edge block instead of reporting the page as the model error", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response("<!DOCTYPE html><html><body>Blocked</body></html>", {
          status: 403,
          headers: { "content-type": "text/html" },
        }),
    );

    const message = await ask("codex", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
      signIn: "codex",
    });

    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain("HTTP 403 HTML instead of a model response");
    expect(message.errorMessage).toContain("Cloudflare Worker");
    expect(message.errorMessage).not.toContain("DOCTYPE");
  });

  it("names a plain-text edge refusal too, not only an HTML page", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(
      async () =>
        new Response("error code: 1020", {
          status: 403,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
    );

    const message = await ask("codex", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
      signIn: "codex",
    });

    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain("HTTP 403 text instead of a model response");
    expect(message.errorMessage).not.toContain("1020");
  });

  it("keeps a Codex usage limit and its reset time classifiable", async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      json(
        {
          error: {
            type: "usage_limit_reached",
            message: "You've reached your usage limit",
            resets_at: Math.floor(Date.now() / 1000) + 3600,
          },
        },
        429,
      ),
    );

    const { modelError } = await import("../src/model-capabilities");

    const message = await ask("codex", {
      type: "oauth",
      access,
      refresh: "test-refresh",
      expires: Date.now() + 3_600_000,
      signIn: "codex",
    });

    expect(message.stopReason).toBe("error");
    expect(message.errorMessage).toContain("usage limit");
    expect(modelError("openai", message.errorMessage ?? "")).toMatchObject({ kind: "usage" });
  });

  it("refreshes the Codex credential with its own client and stores it in its own slot", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe("https://auth.openai.com/oauth/token");
      expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toEqual({
        grant_type: "refresh_token",
        client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
        refresh_token: "old-refresh",
      });

      return json(tokens);
    });

    const keys = await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      const { createModels } = await import("@earendil-works/pi-ai/models");
      const { Credentials, chatgptCredentials } = await import("../src/credentials");
      const { chatgptProvider } = await import("../src/chatgpt-login");

      await state.storage.put("credential:openai-codex", {
        type: "oauth",
        access: "expired-access",
        refresh: "old-refresh",
        expires: 0,
        signIn: "codex",
      });

      const models = createModels({
        credentials: chatgptCredentials(new Credentials(state.storage), () => "codex"),
      });

      models.setProvider(chatgptProvider(undefined, undefined, () => "codex"));

      // Two requests race: Pi refreshes once, under the credential lock.
      const results = await Promise.all([models.getAuth("openai"), models.getAuth("openai")]);

      return results.map((result) => result?.auth.apiKey);
    });

    expect(keys).toEqual([access, access]);
    expect(fetch).toHaveBeenCalledTimes(1);

    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      const { Credentials } = await import("../src/credentials");
      const store = new Credentials(state.storage);

      expect(await store.read("openai-codex")).toMatchObject({
        access,
        refresh: "private-refresh",
      });
      // A refresh never lands in the connected app's slot.
      expect(await store.read("openai")).toBeUndefined();
    });
  });
});

describe("both sign-ins connected", () => {
  const put = (signIn: string) =>
    SELF.fetch("https://worker/api/auth/chatgpt/sign-in", {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ signIn }),
    });

  const chose = async () =>
    (await SELF.fetch("https://worker/api/auth/chatgpt/sign-in", { headers })).json();

  const connectCodex = async () => {
    deviceSignIn();
    await start();
    await dueDevice();
    expect(await status()).toMatchObject({ state: "connected" });
  };

  /** Sign in the connected app the way its own flow does, pasting the redirected address back. */
  const connectApp = async () => {
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      json({
        access_token: appAccess,
        refresh_token: "app-refresh",
        expires_in: 3600,
        scope: "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct",
      }),
    );

    const awaiting = await (
      await SELF.fetch("https://worker/api/auth/chatgpt", { method: "POST", headers })
    ).json<{ authorizeUrl: string }>();

    const redirected = new URL("http://127.0.0.1:1455/auth/callback");

    redirected.search = new URLSearchParams({
      code: "private-code",
      state: new URL(awaiting.authorizeUrl).searchParams.get("state") ?? "",
      client_id: "app_dolly_registered",
    }).toString();

    expect(
      (
        await SELF.fetch("https://worker/api/auth/chatgpt", {
          method: "PUT",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify({ callbackUrl: redirected.toString() }),
        })
      ).status,
    ).toBe(200);
  };

  it("uses the connected app until the owner chooses Codex, and falls back when it signs out", async () => {
    await connectApp();
    // Default unchanged: an existing account keeps the connected app.
    expect(await chose()).toEqual({ signIn: "connected-app", active: "connected-app" });

    await connectCodex();
    expect(await chose()).toEqual({ signIn: "connected-app", active: "connected-app" });

    const chosen = await put("codex");
    expect(chosen.status).toBe(200);
    expect(await chosen.json()).toEqual({ signIn: "codex", active: "codex" });

    // Both credentials are kept side by side.
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      expect(await state.storage.get("credential:openai")).toBeTruthy();
      expect(await state.storage.get("credential:openai-codex")).toBeTruthy();
    });

    // Signing out of Codex leaves the connected app signed in; requests go back to it.
    await SELF.fetch("https://worker/api/auth/codex", { method: "DELETE", headers });
    expect(await chose()).toEqual({ signIn: "codex", active: "connected-app" });
    expect(await (await SELF.fetch("https://worker/api/auth/chatgpt", { headers })).json()).toEqual(
      { state: "connected" },
    );
  });

  it("moves to Codex when the connected app signs out while chosen", async () => {
    await connectApp();
    await connectCodex();

    // The saved choice is still the connected app, and the next message goes there.
    const appFetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => reply("From app"));

    await ask(
      "connected-app",
      {
        type: "oauth",
        access: appAccess,
        refresh: "app-refresh",
        expires: Date.now() + 3_600_000,
        clientId: "app_dolly_registered",
        scopes: ["chatgpt.tokens.use.direct"],
      },
      { onPayload: () => undefined },
    );

    expect(urls(appFetch)).toContain("https://api.openai.com/v1/responses");

    // Signing the connected app out leaves Codex as the only credential: it becomes the route,
    // even though the saved choice still says connected-app.
    expect(
      (await SELF.fetch("https://worker/api/auth/chatgpt", { method: "DELETE", headers })).status,
    ).toBe(200);
    expect(await chose()).toEqual({ signIn: "connected-app", active: "codex" });

    const codexFetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => reply("From Codex"));

    const sentFrom = urls(codexFetch).length;

    const created = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
    expect(created.status).toBe(201);
    const { id } = await created.json<{ id: string }>();

    expect(
      (
        await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
          method: "POST",
          headers,
          body: JSON.stringify({ content: "hi", requestId: crypto.randomUUID() }),
        })
      ).status,
    ).toBe(202);

    await expect
      .poll(
        async () =>
          await (await SELF.fetch(`https://worker/api/sessions/${id}`, { headers })).text(),
        { timeout: 4000 },
      )
      .toContain("From Codex");
    // The message went to the Codex backend, not to the connected app's endpoint.
    const sent = urls(codexFetch).slice(sentFrom);

    expect(sent).toContain("https://chatgpt.com/backend-api/codex/responses");
    expect(sent).not.toContain("https://api.openai.com/v1/responses");
  });

  it("rejects a sign-in that is not one of the two", async () => {
    const response = await put("codex-cli");

    expect(response.status).toBe(400);
    expect((await response.json<{ error: string }>()).error).toContain('"connected-app"');
    expect(await chose()).toEqual({ signIn: "connected-app", active: "connected-app" });
  });

  it("hands Pi the chosen sign-in's credential for ChatGPT models", async () => {
    await connectApp();
    await connectCodex();
    expect((await put("codex")).status).toBe(200);

    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      const { CHATGPT_SIGNIN_KEY, activeSignIn, storedSignIn } =
        await import("../src/chatgpt-signin");

      const { Credentials, chatgptCredentials } = await import("../src/credentials");

      const choice = storedSignIn(await state.storage.get(CHATGPT_SIGNIN_KEY));

      const codex = await chatgptCredentials(new Credentials(state.storage), () =>
        activeSignIn(choice, { app: true, codex: true }),
      ).read("openai");

      expect(codex).toMatchObject({ access, signIn: "codex" });

      // The same choice for the connected app hands Pi its own credential.
      const app = await chatgptCredentials(new Credentials(state.storage), () =>
        activeSignIn("connected-app", { app: true, codex: true }),
      ).read("openai");

      expect(app).toMatchObject({ access: appAccess, clientId: "app_dolly_registered" });
    });
  });
});

describe("only a Codex sign-in", () => {
  it("runs ChatGPT models on the Codex route without any connected-app credential", async () => {
    deviceSignIn();
    await start();
    await dueDevice();
    expect(await status()).toMatchObject({ state: "connected" });

    // The saved choice is still the connected app; there is nothing to choose because the
    // connected app's credential does not exist.
    expect(
      await (await SELF.fetch("https://worker/api/auth/chatgpt/sign-in", { headers })).json(),
    ).toEqual({ signIn: "connected-app", active: "codex" });

    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      expect(String(url)).toBe("https://chatgpt.com/backend-api/codex/responses");

      return reply("Hello from Codex");
    });

    const created = await SELF.fetch("https://worker/api/sessions", { method: "POST", headers });
    expect(created.status).toBe(201);
    const { id } = await created.json<{ id: string }>();

    expect(
      (
        await SELF.fetch(`https://worker/api/sessions/${id}/messages`, {
          method: "POST",
          headers,
          body: JSON.stringify({ content: "hi", requestId: crypto.randomUUID() }),
        })
      ).status,
    ).toBe(202);

    await expect
      .poll(
        async () =>
          await (await SELF.fetch(`https://worker/api/sessions/${id}`, { headers })).text(),
        { timeout: 4000 },
      )
      .toContain("Hello from Codex");
    expect(fetch).toHaveBeenCalled();
  });
});

// Pi drops thinking a model did not produce (transform-messages.js), which keeps one endpoint's
// encrypted reasoning out of the other's requests: the route is account-wide, so a session can move
// between them. These tests hold that guarantee in place.
describe("moving between the two routes", () => {
  // SAFETY: Pi types `api` as the union of its adapters' ids; these are the two this route uses.
  const signed = (api: "openai-responses" | "openai-codex-responses", signature: string) => ({
    role: "assistant" as const,
    api,
    provider: "openai",
    model: "gpt-6-luna",
    content: [
      { type: "thinking" as const, thinking: "keep it short", thinkingSignature: signature },
      { type: "text" as const, text: "Earlier answer" },
      {
        type: "toolCall" as const,
        id: "call_1|item_1",
        name: "shell",
        arguments: { command: "ls" },
      },
    ],
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse" as const,
    timestamp: Date.now(),
  });

  const user = { role: "user" as const, content: "hi", timestamp: Date.now() };

  /** The tool result that answers the turn's call: its id must still pair with the call's. */
  const result = {
    role: "toolResult" as const,
    toolCallId: "call_1|item_1",
    toolName: "shell",
    content: [{ type: "text" as const, text: "file.txt" }],
    isError: false,
    timestamp: Date.now(),
  };

  const Payload = Schema.Struct({
    input: Schema.Array(
      Schema.Struct({
        type: Schema.optional(Schema.String),
        call_id: Schema.optional(Schema.String),
        encrypted_content: Schema.optional(Schema.String),
      }),
    ),
  });

  const body = (payload: string) =>
    Schema.decodeUnknownSync(Schema.fromJsonString(Payload))(payload);

  const ids = (payload: string, type: string) =>
    body(payload)
      .input.filter((item) => item.type === type)
      .map((item) => item.call_id);

  it("does not replay a connected-app turn's encrypted reasoning to the Codex backend", async () => {
    const payloads: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => reply("Done"));

    await ask(
      "codex",
      {
        type: "oauth",
        access,
        refresh: "test-refresh",
        expires: Date.now() + 3_600_000,
        signIn: "codex",
      },
      {
        messages: [user, signed("openai-responses", '{"encrypted_content":"app-only"}'), result],
        onPayload: (payload) => payloads.push(payload),
      },
    );

    expect(payloads).toHaveLength(1);
    expect(payloads[0]).not.toContain("app-only");
    // The answer and the tool call of that turn still replay, and the result still answers it.
    expect(payloads[0]).toContain("Earlier answer");
    expect(ids(payloads[0] ?? "", "function_call")).toEqual(["call_1"]);
    expect(ids(payloads[0] ?? "", "function_call_output")).toEqual(["call_1"]);
  });

  it("does not replay a Codex turn's encrypted reasoning to the connected app", async () => {
    const payloads: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => reply("Done"));

    await ask(
      "connected-app",
      {
        type: "oauth",
        access: appAccess,
        refresh: "app-refresh",
        expires: Date.now() + 3_600_000,
        clientId: "app_dolly_registered",
        scopes: ["chatgpt.tokens.use.direct"],
      },
      {
        messages: [
          user,
          signed("openai-codex-responses", '{"encrypted_content":"codex-only"}'),
          result,
        ],
        onPayload: (payload) => payloads.push(payload),
      },
    );

    expect(payloads).toHaveLength(1);
    expect(payloads[0]).not.toContain("codex-only");
    expect(payloads[0]).toContain("Earlier answer");
    expect(ids(payloads[0] ?? "", "function_call")).toEqual(["call_1"]);
    expect(ids(payloads[0] ?? "", "function_call_output")).toEqual(["call_1"]);
  });

  it("still sends a turn's encrypted reasoning on the route that produced it", async () => {
    const payloads: string[] = [];

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => reply("Done"));

    await ask(
      "connected-app",
      {
        type: "oauth",
        access: appAccess,
        refresh: "app-refresh",
        expires: Date.now() + 3_600_000,
        clientId: "app_dolly_registered",
        scopes: ["chatgpt.tokens.use.direct"],
      },
      {
        messages: [user, signed("openai-responses", '{"encrypted_content":"same-route"}'), result],
        onPayload: (payload) => payloads.push(payload),
      },
    );

    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toContain("same-route");
    expect(ids(payloads[0] ?? "", "function_call")).toEqual(["call_1"]);
    expect(ids(payloads[0] ?? "", "function_call_output")).toEqual(["call_1"]);
  });
});

describe("credential handling", () => {
  it("lists the Codex credential beside Pi's own providers", async () => {
    deviceSignIn();
    await start();
    await dueDevice();
    expect(await status()).toMatchObject({ state: "connected" });

    const entries = await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      const { Credentials } = await import("../src/credentials");

      return new Credentials(state.storage).list();
    });

    expect(entries).toContainEqual({ providerId: "openai-codex", type: "oauth" });
  });

  it("refreshes a credential with the sign-in that issued it, and keeps its account", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe("https://auth.openai.com/oauth/token");
      expect(Object.fromEntries(new URLSearchParams(String(init?.body)))).toMatchObject({
        grant_type: "refresh_token",
        client_id: "app_EMoamEEZ73f0CkXaXp7hrann",
        refresh_token: "test-refresh",
      });

      // A refresh response rarely repeats the id_token the account id came from.
      return json({ access_token: "next-access", refresh_token: "next-refresh", expires_in: 3600 });
    });

    await runInDurableObject(env.AGENT.getByName("owner"), async () => {
      const { chatgptProvider } = await import("../src/chatgpt-login");
      const { CodexProtocol } = await import("../src/codex-login");
      const { Effect } = await import("effect");

      // The saved choice points the other way: the credential decides its own protocol.
      const provider = chatgptProvider(undefined, undefined, () => "connected-app");
      const oauth = provider.auth?.oauth ?? undefined;

      if (!oauth) throw new Error("expected the provider to offer an OAuth refresh");

      const next = await Effect.runPromise(
        Effect.promise(() =>
          oauth.refresh(
            {
              type: "oauth",
              access,
              refresh: "test-refresh",
              expires: 0,
              signIn: "codex",
              accountId: "acct-1",
            },
            new AbortController().signal,
          ),
        ).pipe(Effect.provide(CodexProtocol.layer)),
      );

      expect(next).toMatchObject({
        access: "next-access",
        refresh: "next-refresh",
        signIn: "codex",
        accountId: "acct-1",
      });
    });

    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("slows down when asked and names the OAuth code a device grant fails with", async () => {
    await runInDurableObject(env.AGENT.getByName("owner"), async () => {
      const { CodexProtocol } = await import("../src/codex-login");
      const { Effect } = await import("effect");

      const device = {
        device_auth_id: "dev-1",
        user_code: "CODE-1",
        interval: 5,
        expiresAt: Date.now() + 600_000,
        nextPollAt: Date.now(),
      };

      const poll = (body: { error: string }, status: number) => {
        vi.spyOn(globalThis, "fetch").mockImplementation(async () => json(body, status));

        return Effect.runPromise(
          Effect.provide(
            Effect.gen(function* () {
              const protocol = yield* CodexProtocol;

              return yield* protocol.poll(device);
            }),
            CodexProtocol.layer,
          ).pipe(
            Effect.map((state) => ({ state })),
            Effect.catch((error) => Effect.succeed({ error })),
          ),
        );
      };

      expect(await poll({ error: "slow_down" }, 400)).toEqual({ state: { kind: "slow_down" } });

      const failed = await poll({ error: "access_denied" }, 400);
      expect(failed).toMatchObject({
        error: { message: expect.stringContaining("access_denied") },
      });
    });
  });
});
