import { env } from "cloudflare:workers";
import { SELF, reset, runInDurableObject } from "cloudflare:test";
import { expect, it, vi } from "vite-plus/test";
import { headers, signIn } from "../session";
import { ACCESS_COOKIE, RENEWAL_COOKIE } from "../../src/auth-cookie";
import { BUILD_HEADER } from "../../src/auth-contract";
import { chatgptProvider } from "../../src/chatgpt-login";

/**
 * Everything the owner object holds, so a request that must change nothing can be proven to. A
 * replayed callback is exactly that: the state was consumed by the answer before it.
 */
async function ownerSnapshot() {
  return runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    const entries: [string, unknown][] = [];

    for (const [key, value] of await state.storage.list()) entries.push([key, value]);

    return entries.sort(([left], [right]) => (left < right ? -1 : 1));
  });
}

it("serves the rendered workspace at the Worker root and its real bundled assets", async () => {
  const response = await SELF.fetch("https://worker/");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/html");
  expect(response.headers.get("cache-control")).toBe("no-store");
  const html = await response.text();
  expect(html).toContain("dolly");
  const stylesheet = html.match(/href="([^"]+\.css)"/);
  expect(stylesheet).not.toBeNull();

  if (!stylesheet) throw new Error("Rendered page did not link a stylesheet");
  const asset = await SELF.fetch(new URL(stylesheet[1], "https://worker"));
  expect(asset.status).toBe(200);
  expect(asset.headers.get("content-type")).toContain("text/css");
});

it("carries the build stamp on every API answer, and reports it from /api/auth", async () => {
  // The stamp belongs to the built Worker, not to this test bundle: a config that defines nothing
  // builds a Worker that names no build, so it sends no header and answers `null` — never the word
  // "unknown", which a client could not tell one nameless deploy from another by.
  const health = await SELF.fetch("https://worker/api/health");
  const stamp = health.headers.get(BUILD_HEADER);

  expect(stamp === null || /^[0-9a-f]{4,40}$/.test(stamp)).toBe(true);
  expect(stamp).not.toBe("unknown");
  expect(await health.json()).toEqual({ ok: true });

  await signIn();

  const answered = await SELF.fetch("https://worker/api/auth", { headers });

  expect(answered.headers.get(BUILD_HEADER)).toBe(stamp);
  expect(await answered.clone().json()).toMatchObject({ build: stamp, sid: expect.any(String) });

  // The same stamp on a refusal, a miss and a route answer: a page can compare it anywhere.
  const denied = await SELF.fetch("https://worker/api/sessions");

  expect(denied.status).toBe(401);
  expect(denied.headers.get(BUILD_HEADER)).toBe(stamp);

  const missing = await SELF.fetch("https://worker/api/missing", { headers });

  expect(missing.status).toBe(404);
  expect(missing.headers.get(BUILD_HEADER)).toBe(stamp);

  const listed = await SELF.fetch("https://worker/api/sessions", { headers });

  expect(listed.headers.get(BUILD_HEADER)).toBe(stamp);
});

it("accepts a seeded dev feed upgrade untagged, instead of refusing it", async () => {
  // The seeded sandbox (both bindings "true") signs in as `dev-seed`, whose sid is not a contract
  // sid: its sockets are untagged on purpose, and must not be refused as "no sign-in".
  if (env.DEV_SIGNED_IN !== "true") return;

  const upgrade = await SELF.fetch("https://worker/api/events", {
    headers: { Upgrade: "websocket" },
  });

  expect(upgrade.status).toBe(101);

  const socket = upgrade.webSocket;

  if (socket !== null) {
    socket.accept();
    socket.close();
  }
});

it("refuses a replayed MCP connect callback without touching the owner", async () => {
  await signIn();

  const state = "s".repeat(43);

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state_) => {
    await state_.storage.put(`mcp:pending:${state}`, {
      name: "fixture",
      serverId: "fixture",
      epoch: 1,
      verifier: "v".repeat(43),
      redirectUri: "https://worker/api/connections/mcp-oauth/callback",
      createdAt: Date.now(),
    });
  });

  const callback = () =>
    SELF.fetch(
      `https://worker/api/connections/mcp-oauth/callback?state=${state}&code=${"a".repeat(20)}`,
      { headers },
    );

  // The first visit consumes the flow (and refuses it: this owner has no such server any more).
  const first = await callback();
  expect(first.status).toBe(400);

  const after = await ownerSnapshot();
  const replay = await callback();

  expect(replay.status).toBe(400);
  expect(await replay.text()).toContain("expired");
  expect(await ownerSnapshot()).toEqual(after);
});

it("renews a page load's access cookie and asks for none on an asset", async () => {
  await signIn();

  const counted = { renew: 0 };

  // The bundle's own class is not importable here, so count on the live object's prototype — the
  // same seam the RPC layer calls through.
  await runInDurableObject(env.AUTH.getByName("auth"), async (auth) => {
    // SAFETY: the prototype of the bundle's Auth class, which declares `renew`.
    const prototype = Object.getPrototypeOf(auth) as { renew: typeof auth.renew };
    const renew = prototype.renew;

    prototype.renew = async (...args: Parameters<typeof renew>) => {
      counted.renew += 1;

      // SAFETY: the object the RPC layer addressed; `renew` reads only its own bindings.
      return renew.apply(auth, args);
    };
  });

  const renewal = { Cookie: "__Host-dolly-session=test-session-token" };

  const document = await SELF.fetch("https://worker/", {
    headers: { ...renewal, "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate" },
  });

  expect(document.status).toBe(200);
  expect(await document.clone().text()).toContain("dolly");
  expect(document.headers.get("cache-control")).toBe("no-store");
  expect(
    document.headers.getSetCookie().some((cookie) => cookie.startsWith(`${ACCESS_COOKIE}=`)),
  ).toBe(true);
  expect(counted.renew).toBe(1);

  // An asset changes nothing, so it renews nothing and addresses no object.
  const asset = await SELF.fetch("https://worker/assets/missing.js", { headers: renewal });

  expect(asset.status).toBe(404);
  expect(
    asset.headers.getSetCookie().filter((cookie) => cookie.startsWith(`${ACCESS_COOKIE}=`)),
  ).toEqual([]);
  expect(counted.renew).toBe(1);
});

it("keeps a browser signed in that only holds the cookie a previous version gave it", async () => {
  // Exactly what the previous version wrote for a finished sign-in: a 32-byte base64url token,
  // recorded only as a hashed `auth:session:` record beside the write-once owner, with nothing in
  // the `auth` object. No reset: the object instances this isolate already has are the ones a
  // deploy leaves behind, which is the state under test.
  // The previous version's helper, exactly: base64url of 32 random bytes, 43 characters.
  const token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)),
  );

  const key = btoa(String.fromCharCode(...digest))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
    await state.storage.put("auth:owner", { id: 1, login: "octocat" });
    await state.storage.put(`auth:session:${key}`, {
      ownerId: 1,
      expires: Date.now() + 30 * 24 * 60 * 60 * 1000,
    });
  });

  // A browser: it sends the cookies it holds and keeps the ones each answer sets.
  const jar = new Map([[RENEWAL_COOKIE, token]]);

  const keep = (response: Response) => {
    for (const header of response.headers.getSetCookie()) {
      const [pair, ...attributes] = header.split(";").map((part) => part.trim());
      const separator = pair.indexOf("=");
      const name = pair.slice(0, separator);

      if (attributes.some((attribute) => /^max-age=0$/i.test(attribute))) jar.delete(name);
      else jar.set(name, pair.slice(separator + 1));
    }

    return response;
  };

  // The headers a browser attaches to its own requests: the cookie jar, plus the origin headers
  // the Worker checks on anything that changes state.
  const headers = () => ({
    Cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; "),
    Origin: "https://worker",
    "Sec-Fetch-Site": "same-origin",
    "Content-Type": "application/json",
  });

  const ask = async (path: string, init: RequestInit = {}) =>
    keep(await SELF.fetch(`https://worker${path}`, { ...init, headers: headers() }));

  // A page load copies the legacy record into the `auth` object and hands the browser an access
  // cookie of its own.
  const navigation = keep(
    await SELF.fetch("https://worker/", {
      headers: { ...headers(), "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate" },
    }),
  );

  expect(navigation.status).toBe(200);
  expect(await navigation.clone().text()).toContain("dolly");
  expect(jar.has(ACCESS_COOKIE)).toBe(true);

  const auth = await ask("/api/auth");

  expect(auth.status).toBe(200);
  expect(await auth.clone().json()).toMatchObject({ user: { login: "octocat" } });

  const read = await ask("/api/sessions?scope=active");

  expect(read.status).toBe(200);

  // A non-GET request carries the browser's own origin headers, which the Worker checks. The model
  // it writes is the one this suite already holds, so the test leaves no setting changed.
  const write = await ask("/api/settings/model", {
    method: "PUT",
    body: JSON.stringify({ model: "gpt-6-luna" }),
  });

  expect(write.status).toBe(200);
  expect(await write.json()).toMatchObject({ model: "gpt-6-luna" });

  // Eleven minutes on, the ten-minute access cookie is gone: the renewal credential, now copied
  // into the `auth` object, has to carry the browser on its own.
  jar.delete(ACCESS_COOKIE);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(Date.now() + 11 * 60_000));

  const later = await ask("/api/auth");

  expect(later.status).toBe(200);
  expect(await later.clone().json()).toMatchObject({ user: { login: "octocat" } });
  expect(jar.has(ACCESS_COOKIE)).toBe(true);

  const laterRead = await ask("/api/sessions?scope=active");

  expect(laterRead.status).toBe(200);

  vi.useRealTimers();
});

it("renews a navigation whose answer has no body", async () => {
  await signIn();

  // The Worker rebuilds a navigation's response to carry the renewal. A HEAD page load answers
  // with no body, so the rebuild must not try to reuse one. (The test asset binding serves no
  // validators, so a 304 cannot be reached here; HEAD is the null-body answer it does give.)
  const renewal = { Cookie: `${RENEWAL_COOKIE}=test-session-token` };

  const head = await SELF.fetch("https://worker/", {
    method: "HEAD",
    headers: { ...renewal, "Sec-Fetch-Dest": "document", "Sec-Fetch-Mode": "navigate" },
  });

  expect(head.status).toBe(200);
  expect(head.headers.get("cache-control")).toBe("no-store");
  expect(head.headers.getSetCookie().some((value) => value.startsWith(`${ACCESS_COOKIE}=`))).toBe(
    true,
  );
  expect(await head.text()).toBe("");
});

it("renders the workspace at session and feed URLs", async () => {
  for (const path of [
    "/workspace/root/session/child",
    "/workspace/root",
    "/session/child",
    "/feed",
  ]) {
    const response = await SELF.fetch(`https://worker${path}`);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(await response.text()).toContain("dolly");
  }
});

it("keeps API authentication and JSON responses separate from frontend routing", async () => {
  const denied = await SELF.fetch("https://worker/api/auth/chatgpt");
  expect(denied.status).toBe(401);
  expect(await denied.json()).toEqual({ error: "Sign in with GitHub" });

  await signIn();

  const authorized = await SELF.fetch("https://worker/api/sessions", {
    method: "POST",
    headers,
  });

  expect(authorized.status).toBe(409);
  expect(await authorized.json()).toEqual({
    error:
      "gpt-6-luna can't run: Connect ChatGPT first. Set a fallback model in Settings > Models, or choose another model.",
  });

  const unknown = await SELF.fetch("https://worker/api/missing", { headers });

  expect(unknown.status).toBe(404);
  expect(await unknown.text()).not.toContain("<html");
});

it("accepts the new ChatGPT models through the Worker and registers them for inference", async () => {
  await signIn();
  const provider = chatgptProvider();

  for (const id of [
    "gpt-6.3-astra",
    "gpt-6.2-astra",
    "gpt-6.2-sol",
    "gpt-6.1-terra",
    "gpt-6-luna",
  ]) {
    const model = provider.getModels().find((entry) => entry.id === id);
    expect(model?.api).toBe("openai-responses");

    const response = await SELF.fetch("https://worker/api/settings/model", {
      method: "PUT",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ model: id }),
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ model: id });
  }

  const invalid = await SELF.fetch("https://worker/api/settings/model", {
    method: "PUT",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "gpt-6.2-unknown" }),
  });

  expect(invalid.status).toBe(400);
});

it("preserves the public health endpoint and missing asset status", async () => {
  const health = await SELF.fetch("https://worker/api/health");
  expect(await health.json()).toEqual({ ok: true });
  const missing = await SELF.fetch("https://worker/assets/missing.js");
  expect(missing.status).toBe(404);
});

it("routes GitHub App setup links and callbacks through Hono without a bearer token", async () => {
  await reset();

  // Before anyone owns this dolly, Cloudflare Access alone may start GitHub App setup.
  const started = await SELF.fetch("https://worker/api/integrations/github/setup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      owner: "example",
      ownerType: "personal",
      ingress: "https://ingress.example/hooks/github",
    }),
  });

  expect(started.status).toBe(200);
  const { setupUrl } = await started.json<{ setupUrl: string }>();
  expect(new URL(setupUrl).pathname).toMatch(/^\/api\/setup\/github\/[A-Za-z0-9_-]{43}$/);
  const setup = await SELF.fetch(setupUrl);
  expect(setup.status).toBe(200);
  expect(setup.headers.get("content-type")).toContain("text/html");
  expect(setup.headers.get("referrer-policy")).toBe("no-referrer");
  expect(setup.headers.get("content-security-policy")).toContain("form-action https://github.com");
  const html = await setup.text();
  expect(html).toContain("Create GitHub App");
  expect(html).toContain("https://worker/api/setup/github/callback");

  expect(html).toContain("https://ingress.example/hooks/github");

  const callback = await SELF.fetch("https://worker/api/setup/github/callback");
  expect(callback.status).toBe(400);
  expect(await callback.json()).toEqual({ error: "Invalid GitHub callback" });
});

it("does not expose backend handlers outside /api", async () => {
  for (const path of ["/health", "/setup/github/callback", `/setup/github/${"a".repeat(43)}`]) {
    const response = await SELF.fetch(`https://worker${path}`);
    expect(response.status).toBe(404);
  }
});

it("refuses a replayed GitHub App setup callback without touching the owner", async () => {
  await reset();

  const started = await SELF.fetch("https://worker/api/integrations/github/setup", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      owner: "example",
      ownerType: "personal",
      ingress: "https://ingress.example/hooks/github",
    }),
  });

  const { setupUrl } = await started.json<{ setupUrl: string }>();
  const state = new URL(setupUrl).pathname.split("/").pop() ?? "";

  const callback = (value: string) =>
    SELF.fetch(`https://worker/api/setup/github/callback?state=${value}&code=${"a".repeat(20)}`, {
      redirect: "manual",
    });

  // GitHub is unreachable here, so the first visit consumes the state and answers with the error.
  // Redirects are not followed: the answer itself is what a replayed link gets.
  const first = await callback(state);

  expect(first.status).toBe(303);
  expect(first.headers.get("Location")).toContain("github=");

  const after = await ownerSnapshot();
  const replay = await callback(state);

  // The state is spent: the replay is refused, and the owner is exactly as it was.
  expect(replay.status).toBe(303);
  expect(replay.headers.get("Location")).toContain("github=");
  expect(await ownerSnapshot()).toEqual(after);
});
