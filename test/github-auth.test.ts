import { createPrivateKey } from "node:crypto";
import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type * as Schema from "effect/Schema";
import { headers as signedIn, signIn } from "./session";
import { Agent } from "../src/agent";
import { Auth } from "../src/auth";
import { ACCESS_COOKIE, RENEWAL_COOKIE } from "../src/auth-cookie";
import type { AuthDeviceList } from "../src/auth-contract";
import { DEVICE_FLOW_DISABLED } from "../src/github-auth";

const keys = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
);

if (!("privateKey" in keys)) throw new Error("Expected an RSA key pair");

const exported = await crypto.subtle.exportKey("pkcs8", keys.privateKey);

if (!(exported instanceof ArrayBuffer)) throw new Error("Expected PKCS8 bytes");

const pem = createPrivateKey(
  `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...new Uint8Array(exported)))}\n-----END PRIVATE KEY-----`,
)
  .export({ type: "pkcs1", format: "pem" })
  .toString();

const app = {
  id: 42,
  slug: "dolly-test",
  pem,
  client_id: "app-client-id",
  webhook_secret: "private-webhook-secret-at-least-32-characters",
  owner: { login: "octocat", type: "User" },
};

const json = (value: Schema.Json, status = 200) => Response.json(value, { status });

const deviceCode = {
  device_code: "private-device-code",
  user_code: "WDJB-MJHT",
  verification_uri: "https://github.com/login/device",
  expires_in: 900,
  interval: 5,
};

function cookie(response: Response, name: string) {
  return response.headers
    .getSetCookie()
    .find((value) => value.startsWith(`${name}=`))
    ?.split(";")[0];
}

async function connectApp() {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("github:connected", { app });
  });
}

/** Everything the owner object holds, so a replay that changes nothing can be proven to. */
async function ownerSnapshot() {
  return runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const entries: [string, unknown][] = [];

    for (const [key, value] of await state.storage.list()) entries.push([key, value]);

    return entries.sort(([left], [right]) => (left < right ? -1 : 1));
  });
}

async function due() {
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    for (const [key, value] of await state.storage.list<object>({ prefix: "auth:device:" }))
      await state.storage.put(key, { ...value, nextPollAt: 0 });
  });
}

/** Start a device sign-in and approve it on "GitHub" as the given user. */
async function signInAs(
  user: { id: number; login: string },
  beforeResult?: () => void,
  requestHeaders: Record<string, string> = {},
  accessToken = "private-user-token",
) {
  let fetch = vi.spyOn(globalThis, "fetch").mockImplementationOnce(async (url, init) => {
    expect(String(url)).toBe("https://github.com/login/device/code");
    expect(init?.redirect).toBe("manual");
    expect(String(init?.body)).toBe("client_id=app-client-id");

    return json(deviceCode);
  });

  const start = await SELF.fetch("https://worker/api/auth/github", {
    method: "POST",
    headers: requestHeaders,
  });

  expect(await start.json()).toMatchObject({ state: "awaiting_code", userCode: "WDJB-MJHT" });
  const device = cookie(start, "__Host-dolly-github-device");
  expect(device).toBeDefined();
  expect(fetch).toHaveBeenCalledTimes(1);
  fetch.mockRestore();

  const poll = () =>
    SELF.fetch("https://worker/api/auth/github", {
      headers: { ...requestHeaders, Cookie: device ?? "" },
      cf: { country: "NZ" },
    });

  fetch = vi.spyOn(globalThis, "fetch");
  expect(await (await poll()).json()).toMatchObject({ state: "awaiting_code" });
  expect(fetch).not.toHaveBeenCalled();
  await due();
  fetch.mockImplementationOnce(async () => json({ error: "authorization_pending" }));
  expect(await (await poll()).json()).toMatchObject({ state: "awaiting_code" });
  await due();
  fetch.mockImplementationOnce(async (url, init) => {
    expect(String(url)).toBe("https://github.com/login/oauth/access_token");
    expect(init?.redirect).toBe("manual");
    expect(String(init?.body)).toContain("device_code=private-device-code");

    return json({ access_token: accessToken, token_type: "bearer" });
  });
  fetch.mockImplementationOnce(async (url, init) => {
    expect(String(url)).toBe("https://api.github.com/user");
    expect(init?.redirect).toBe("manual");
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${accessToken}`);

    return json(user);
  });

  beforeResult?.();

  const result = await poll();
  fetch.mockRestore();

  return result;
}

beforeEach(async () => {
  await reset();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("GitHub sign-in", () => {
  it("refuses a replayed sign-in flow and touches nothing", async () => {
    await connectApp();

    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockImplementationOnce(async () => json(deviceCode));

    const start = await SELF.fetch("https://worker/api/auth/github", { method: "POST" });
    const device = cookie(start, "__Host-dolly-github-device");

    expect(device).toBeDefined();
    await due();

    fetch.mockImplementationOnce(async () =>
      json({ access_token: "private-user-token", token_type: "bearer" }),
    );
    fetch.mockImplementationOnce(async () => json({ id: 1, login: "octocat" }));

    const finished = await SELF.fetch("https://worker/api/auth/github", {
      headers: { Cookie: device ?? "" },
    });

    expect(await finished.clone().json()).toMatchObject({ state: "signed_in" });
    fetch.mockRestore();

    const before = await ownerSnapshot();

    const replay = await SELF.fetch("https://worker/api/auth/github", {
      headers: { Cookie: device ?? "" },
    });

    // The flow was consumed by the sign-in: the replay is a dead cookie, and nothing was written.
    expect(await replay.clone().json()).toEqual({ state: "expired" });
    expect(
      replay.headers.getSetCookie().filter((value) => value.startsWith(`${RENEWAL_COOKIE}=`)),
    ).toEqual([]);
    expect(await ownerSnapshot()).toEqual(before);
  });

  it("ends signed in, and records the browser the sign-in came from", async () => {
    await connectApp();

    const result = await signInAs({ id: 1, login: "octocat" }, undefined, {
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36",
    });

    expect(await result.clone().json()).toMatchObject({ state: "signed_in", login: "octocat" });

    const renewal = cookie(result, RENEWAL_COOKIE);

    expect(renewal).toBeDefined();

    const answer = await SELF.fetch("https://worker/api/auth/devices", {
      headers: { Cookie: renewal ?? "" },
    });

    expect(answer.status).toBe(200);

    const body = await answer.json<AuthDeviceList>();

    expect(body.devices).toHaveLength(1);
    expect(body.devices[0]).toMatchObject({
      label: "Chrome on macOS",
      country: "NZ",
      current: true,
      adopted: false,
    });
    expect(body.devices[0]?.id).toMatch(/^[A-Za-z0-9_-]{22}$/);
  });

  it("rejects a redirected device-code response even when its JSON looks valid", async () => {
    await connectApp();

    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe("https://github.com/login/device/code");
      expect(init?.redirect).toBe("manual");

      return Response.json(deviceCode, {
        status: 302,
        headers: { Location: "https://attacker.example/device" },
      });
    });

    const result = await SELF.fetch("https://worker/api/auth/github", { method: "POST" });
    expect(result.status).toBe(409);
    expect(await result.clone().text()).toContain("unexpected redirect");
    expect(cookie(result, "__Host-dolly-github-device")).toBeUndefined();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  for (const redirected of ["token", "user"]) {
    it(`rejects a redirected ${redirected} response without creating a session`, async () => {
      await connectApp();

      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockImplementationOnce(async () => json(deviceCode));

      const start = await SELF.fetch("https://worker/api/auth/github", {
        method: "POST",
      });

      const device = cookie(start, "__Host-dolly-github-device");
      expect(device).toBeDefined();
      await due();
      fetch.mockClear();
      fetch.mockImplementation(async (url, init) => {
        expect(init?.redirect).toBe("manual");

        if (String(url) === "https://github.com/login/oauth/access_token")
          return Response.json(
            { access_token: "private-user-token", token_type: "bearer" },
            redirected === "token"
              ? { status: 307, headers: { Location: "https://attacker.example/token" } }
              : { status: 200 },
          );

        expect(String(url)).toBe("https://api.github.com/user");

        return Response.json(
          { id: 7, login: "octocat" },
          { status: 302, headers: { Location: "https://attacker.example/user" } },
        );
      });

      const result = await SELF.fetch("https://worker/api/auth/github", {
        headers: { Cookie: device ?? "" },
      });

      expect(result.status).toBe(502);
      expect(cookie(result, "__Host-dolly-session")).toBeUndefined();
      expect(fetch).toHaveBeenCalledTimes(redirected === "token" ? 1 : 2);
      expect(await (await SELF.fetch("https://worker/api/auth")).json()).toMatchObject({
        ownerClaimed: false,
        user: null,
      });
    });
  }

  it("lets Cloudflare Access alone start GitHub App setup only until someone owns dolly", async () => {
    const setup = () =>
      SELF.fetch("https://worker/api/integrations/github/setup", {
        method: "POST",
        body: JSON.stringify({
          owner: "octocat",
          ownerType: "personal",
          ingress: "https://ingress.example/hooks/github",
        }),
      });

    expect((await setup()).status).toBe(200);
    expect(await (await SELF.fetch("https://worker/api/auth")).json()).toMatchObject({
      github: { connected: false },
      ownerClaimed: false,
      user: null,
    });
    await connectApp();
    expect((await signInAs({ id: 7, login: "octocat" })).status).toBe(200);
    expect((await setup()).status).toBe(401);
  });

  it("makes the first GitHub account the owner and gives that browser a session", async () => {
    await connectApp();
    expect((await SELF.fetch("https://worker/api/sessions/missing")).status).toBe(401);

    const result = await signInAs({ id: 7, login: "octocat" });
    expect(await result.clone().json()).toEqual({ state: "signed_in", login: "octocat" });
    expect(await result.clone().text()).not.toContain("private-user-token");
    const set = result.headers.getSetCookie();
    const session = cookie(result, RENEWAL_COOKIE);

    expect(session).toBeDefined();
    expect(
      set.find((header) => header.startsWith(`${RENEWAL_COOKIE}=`))?.replace(/^[^=]+=[^;]+/, ""),
    ).toBe("; Max-Age=2592000; Path=/; Secure; HttpOnly; SameSite=Lax");
    expect(session?.split("=")[1]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(
      set.find((header) => header.startsWith(`${ACCESS_COOKIE}=`))?.replace(/^[^=]+=[^;]+/, ""),
    ).toBe("; Max-Age=600; Path=/; Secure; HttpOnly; SameSite=Strict");
    expect(cookie(result, ACCESS_COOKIE)?.split("=")[1]).toMatch(
      /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/,
    );

    const headers = { Cookie: session ?? "" };
    expect((await SELF.fetch("https://worker/api/sessions/missing", { headers })).status).toBe(404);
    expect(await (await SELF.fetch("https://worker/api/auth", { headers })).json()).toMatchObject({
      ownerClaimed: true,
      user: { login: "octocat" },
    });

    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      const stored = JSON.stringify([...(await state.storage.list())]);
      expect(stored).not.toContain("private-user-token");
      expect(stored).not.toContain(session?.split("=")[1]);
    });

    const signedOut = await SELF.fetch("https://worker/api/auth/session", {
      method: "DELETE",
      headers,
    });

    expect(signedOut.status).toBe(200);
    expect((await SELF.fetch("https://worker/api/sessions/missing", { headers })).status).toBe(401);

    // The stated limit is one key-list window: signing out marks this browser's sid revoked, so a
    // copied access cookie is refused as soon as an isolate re-reads the list — well before the
    // access cookie's own ten minutes.
    const access = cookie(result, ACCESS_COOKIE) ?? "";

    const copied = () =>
      SELF.fetch("https://worker/api/sessions/missing", { headers: { Cookie: access } });

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + 61_000));

    const replay = await copied();

    expect(replay.status).toBe(401);
    expect(await replay.clone().json()).toEqual({
      error: "Signed out on another device",
      code: "session_revoked",
    });

    vi.setSystemTime(new Date(Date.now() + 10 * 60_000 + 1));

    expect((await copied()).status).toBe(401);
    vi.useRealTimers();
  });

  it("sets no cookie and ends the attempt, truthfully, when the auth object cannot record it", async () => {
    await connectApp();

    const failed = await signInAs({ id: 7, login: "octocat" }, () => {
      vi.spyOn(Auth.prototype, "register").mockImplementation(async () => {
        throw new Error("auth object unavailable");
      });
    });

    // 403 is what the sign-in screen treats as over, so the person reads this instead of a retry
    // that can only answer "the code expired": the poll already exchanged the device code.
    expect(failed.status).toBe(403);
    expect(await failed.clone().json()).toEqual({
      error: "GitHub approved the sign-in, but dolly could not record it. Sign in again.",
    });
    // No credential reaches the browser, and the consumed device flow is cleared: the next attempt
    // starts a new sign-in rather than polling a code that is gone.
    expect(
      failed.headers
        .getSetCookie()
        .filter(
          (header) =>
            header.startsWith(`${ACCESS_COOKIE}=`) || header.startsWith(`${RENEWAL_COOKIE}=`),
        ),
    ).toEqual([]);
    expect(
      failed.headers
        .getSetCookie()
        .filter((header) => header.startsWith("__Host-dolly-github-device=")),
    ).toEqual(["__Host-dolly-github-device=; Max-Age=0; Path=/; Secure"]);
  });

  it("refuses any other GitHub account once dolly has an owner", async () => {
    await connectApp();
    await signInAs({ id: 7, login: "octocat" });

    const result = await signInAs({ id: 8, login: "intruder" });
    expect(result.status).toBe(403);
    expect(await result.clone().json()).toEqual({
      state: "denied",
      message: "You signed in as @intruder, but this dolly belongs to @octocat.",
    });
    expect(cookie(result, "__Host-dolly-session")).toBeUndefined();
  });

  it("explains how to turn on device flow when GitHub has it disabled", async () => {
    await connectApp();
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () =>
      json({ error: "device_flow_disabled" }, 400),
    );

    const start = await SELF.fetch("https://worker/api/auth/github", {
      method: "POST",
    });

    expect(start.status).toBe(409);
    expect(await start.json()).toEqual({ error: DEVICE_FLOW_DISABLED });
  });

  it("points the GitHub App webhook at a new ingress URL without leaving dolly", async () => {
    await connectApp();
    const session = cookie(await signInAs({ id: 7, login: "octocat" }), "__Host-dolly-session");
    const headers = { Cookie: session ?? "" };

    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      expect(String(url)).toBe("https://api.github.com/app/hook/config");
      expect(init?.method).toBe("PATCH");
      expect(JSON.parse(String(init?.body))).toEqual({
        url: "https://new-ingress.example/hooks/github",
        content_type: "json",
        secret: app.webhook_secret,
        insecure_ssl: "0",
      });

      return json({ url: "https://new-ingress.example/hooks/github" });
    });

    const invalid = await SELF.fetch("https://worker/api/integrations/github/ingress", {
      method: "PUT",
      headers,
      body: JSON.stringify({ url: "http://insecure.example" }),
    });

    expect(invalid.status).toBe(409);
    expect(fetch).not.toHaveBeenCalled();

    const updated = await SELF.fetch("https://worker/api/integrations/github/ingress", {
      method: "PUT",
      headers,
      body: JSON.stringify({ url: "https://new-ingress.example/" }),
    });

    expect(await updated.json()).toEqual({ ingress: "https://new-ingress.example/hooks/github" });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(
      await (await SELF.fetch("https://worker/api/integrations/github", { headers })).json(),
    ).toMatchObject({
      ingress: "https://new-ingress.example/hooks/github",
      settingsUrl: "https://github.com/settings/apps/dolly-test",
      // GitHub now signs deliveries with the App's secret, so dolly accepts them: no /dolly
      // commands yet, but pull requests Dolly sessions open can be reviewed.
      senders: [],
    });
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      expect(await state.storage.get("github:webhook")).toEqual({
        secret: app.webhook_secret,
        senders: [],
      });
    });
  });
});

it("does not misreport an owner lookup error as a signed-out session", async () => {
  await signIn();

  // With no auth record, the renewal falls back to the legacy record in `owner`, where storage
  // can't supply a usable owner record. That is an outage, not a sign-out.
  await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
    for (const key of (await state.storage.list({ prefix: "auth:renewal:" })).keys())
      await state.storage.delete(key);
  });
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("auth:owner", { id: "invalid" });
  });

  const url = "https://worker/api/sessions?scope=active";

  const failed = await SELF.fetch(url, {
    headers: { Cookie: `${RENEWAL_COOKIE}=test-session-token` },
  });

  expect(failed.status).toBe(502);
  expect(await failed.json()).toEqual({ error: "Request failed; check Worker logs" });

  await signIn();

  expect((await SELF.fetch(url, { headers: signedIn })).status).toBe(200);
  expect((await SELF.fetch(url)).status).toBe(401);
});

/** The record `owner` wrote for a sign-in before the `auth` object existed. */
async function legacySession(token: string, ownerId = 7, expires = Date.now() + 86_400_000) {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)),
  );

  const key = btoa(String.fromCharCode(...digest))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("auth:owner", { id: ownerId, login: "octocat" });
    await state.storage.put(`auth:session:${key}`, { ownerId, expires });
  });
}

/**
 * The answers the previous version gave, which the current types no longer describe: a sign-in
 * without the owner id, and a session without the owner id or the expiry. The fields the types
 * declare but the values lack are exactly what this test is about.
 */
type PreviousPollAnswer = {
  state: "signed_in";
  login: string;
  session: string;
  ownerId: number;
};

type PreviousSessionAnswer = { login: string; ownerId: number; expires: number };

it("names the field a sign-in payload is missing, and no value with it", async () => {
  const token = `missing-${"a".repeat(35)}`;

  // SAFETY: the owner id this leaves out is exactly the field the message must name.
  const value = { token, login: "octocat" } as Parameters<Auth["register"]>[1];

  let message = "";

  try {
    await env.AUTH.getByName("auth").register(Date.now(), value);
  } catch (cause) {
    message = cause instanceof Error ? cause.message : String(cause);
  }

  expect(message).toBe("Invalid sign-in (ownerId)");
  expect(message).not.toContain(token);
  expect(message).not.toContain("octocat");
});

describe("a sign-in across a deploy, while `owner` still runs the previous version", () => {
  // What the previous `poll` answered: the login and the session token, with no owner id. It also
  // stored the token as the legacy record `legacySession` writes.
  const previousAnswer = (token: string) => {
    // SAFETY: the previous version's answer, deliberately missing the owner id this type declares.
    const answer = { state: "signed_in", login: "octocat", session: token } as PreviousPollAnswer;

    return answer;
  };

  async function startFlow() {
    vi.spyOn(globalThis, "fetch").mockImplementationOnce(async () => json(deviceCode));

    const start = await SELF.fetch("https://worker/api/auth/github", {
      method: "POST",
    });

    vi.restoreAllMocks();

    const value = cookie(start, "__Host-dolly-github-device");

    if (!value) throw new Error("The device cookie was not set");

    return value;
  }

  const poll = (device: string) =>
    SELF.fetch("https://worker/api/auth/github", { headers: { Cookie: device } });

  it("records the sign-in through the renewal credential, which the next request copies", async () => {
    await connectApp();
    const token = `legacy-${"a".repeat(36)}`;
    await legacySession(token);

    const device = await startFlow();
    // SAFETY: the old answer the route must still accept; no owner id is part of it.
    vi.spyOn(Agent.prototype, "authPoll").mockResolvedValue(previousAnswer(token));

    const signedIn = await poll(device);

    expect(signedIn.status).toBe(200);
    expect(await signedIn.clone().json()).toEqual({ state: "signed_in", login: "octocat" });
    expect(cookie(signedIn, RENEWAL_COOKIE)).toBe(`__Host-dolly-session=${token}`);
    expect(cookie(signedIn, ACCESS_COOKIE)).toBeUndefined();

    vi.restoreAllMocks();

    // The browser's next request copies the legacy record into the auth object and signs in.
    const adopted = await SELF.fetch("https://worker/api/auth", {
      headers: { Cookie: `${RENEWAL_COOKIE}=${token}` },
    });

    expect(adopted.status).toBe(200);
    expect(await adopted.clone().json()).toMatchObject({ user: { login: "octocat" } });
    expect(
      adopted.headers.getSetCookie().some((value) => value.startsWith(`${ACCESS_COOKIE}=`)),
    ).toBe(true);
    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      expect((await state.storage.list({ prefix: "auth:renewal:" })).size).toBe(1);
    });
  });

  it("fails closed when that token is not a sign-in `owner` recorded", async () => {
    await connectApp();
    const token = `legacy-${"b".repeat(36)}`;

    const device = await startFlow();
    // SAFETY: the old answer the route must still accept; no owner id is part of it.
    vi.spyOn(Agent.prototype, "authPoll").mockResolvedValue(previousAnswer(token));

    const signedIn = await poll(device);

    expect(cookie(signedIn, RENEWAL_COOKIE)).toBe(`__Host-dolly-session=${token}`);

    vi.restoreAllMocks();

    // No record behind it, so the browser is signed out — the sign-in screen, not an error.
    const refused = await SELF.fetch("https://worker/api/auth", {
      headers: { Cookie: `${RENEWAL_COOKIE}=${token}` },
    });

    expect(refused.status).toBe(200);
    expect(await refused.json()).toMatchObject({ user: null });
    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      expect((await state.storage.list({ prefix: "auth:renewal:" })).size).toBe(0);
    });
  });

  it("keeps a signed-in browser's credential when `owner` answers the older lookup", async () => {
    const token = `legacy-${"c".repeat(36)}`;
    await legacySession(token);

    // SAFETY: the previous `authSession` answered the login alone: no owner id, no expiry.
    const previous = { login: "octocat" } as PreviousSessionAnswer;

    vi.spyOn(Agent.prototype, "authSession").mockResolvedValue(previous);

    const duringDeploy = await SELF.fetch("https://worker/api/auth", {
      headers: { Cookie: `${RENEWAL_COOKIE}=${token}` },
    });

    // Not a sign-out: `owner` could not be read in the shape this version understands.
    expect(duringDeploy.status).toBe(502);
    expect(duringDeploy.headers.getSetCookie()).toEqual([]);
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      expect((await state.storage.list({ prefix: "auth:session:" })).size).toBe(1);
    });
    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      expect((await state.storage.list({ prefix: "auth:revoked:" })).size).toBe(0);
      expect((await state.storage.list({ prefix: "auth:renewal:" })).size).toBe(0);
    });

    vi.restoreAllMocks();

    // The same cookie signs in once `owner` runs this version: nothing was lost in between.
    const afterDeploy = await SELF.fetch("https://worker/api/auth", {
      headers: { Cookie: `${RENEWAL_COOKIE}=${token}` },
    });

    expect(afterDeploy.status).toBe(200);
    expect(await afterDeploy.json()).toMatchObject({ user: { login: "octocat" } });
  });
});

it("lets a fresh GitHub sign-in through after signing out everywhere", async () => {
  await connectApp();

  const first = await signInAs({ id: 7, login: "octocat" });

  // A browser that has not visited since the migration: its only credential is `owner`'s record.
  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put(`auth:session:${"l".repeat(43)}`, {
      ownerId: 7,
      expires: Date.now() + 86_400_000,
    });
  });

  const signedOut = await SELF.fetch("https://worker/api/auth/devices", {
    method: "DELETE",
    headers: { Cookie: cookie(first, RENEWAL_COOKIE) ?? "" },
  });

  expect(signedOut.status).toBe(200);

  // GitHub hands a new exchange a new token: it is neither a legacy record nor a tombstoned one.
  const again = await signInAs({ id: 7, login: "octocat" }, undefined, {}, "fresh-user-token");

  expect(await again.clone().json()).toEqual({ state: "signed_in", login: "octocat" });

  const access = cookie(again, ACCESS_COOKIE) ?? "";

  expect(
    (await SELF.fetch("https://worker/api/sessions/missing", { headers: { Cookie: access } }))
      .status,
  ).toBe(404);

  const upgrade = await SELF.fetch("https://worker/api/events", {
    headers: { Cookie: access, Upgrade: "websocket", Origin: "https://worker" },
  });

  expect(upgrade.status).toBe(101);

  const socket = upgrade.webSocket;

  if (socket !== null) {
    socket.accept();
    socket.close();
  }
});
