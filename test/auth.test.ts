import { env } from "cloudflare:workers";
import { SELF, runInDurableObject } from "cloudflare:test";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { Agent } from "../src/agent";
import { Auth } from "../src/auth";
import {
  ACCESS_COOKIE,
  ACCESS_TTL_MS,
  RENEWAL_COOKIE,
  resetAuthKeyCache,
} from "../src/auth-cookie";
import { headers as signedIn, signIn } from "./session";

/**
 * The sign-in scheme: a signed ten-minute access cookie verified in the Worker isolate, and the
 * opaque 30-day renewal credential behind the `auth` object. These tests use the real Durable
 * Objects and the real Worker through `SELF`, and count calls by wrapping the class prototypes, so
 * "no object call" means no RPC method ran.
 */

const worker = "https://worker";
const missing = `${worker}/api/sessions/missing`;
const token = "test-session-token";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

async function sha256(value: string) {
  return base64url(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
  );
}

function decode(value: string) {
  return Uint8Array.from(atob(value.replace(/-/g, "+").replace(/_/g, "/")), (character) =>
    character.charCodeAt(0),
  );
}

/** The keys the auth object holds now, as an isolate's `keyList` read would see them. */
async function keys() {
  const list = await env.AUTH.getByName("auth").keyList(Date.now());

  const current = list.keys.find((key) => key.kid === list.current);

  if (!current) throw new Error("The auth object has no signing key");

  return { list, current };
}

/** Mint an access cookie from a secret the test holds, so a payload can be anything. */
async function accessValue(payload: string, secret: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    decode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));

  return `${base64url(new TextEncoder().encode(payload))}.${base64url(new Uint8Array(signature))}`;
}

type Claim = {
  kid?: string;
  sid?: string;
  ownerId?: number;
  login?: string;
  exp?: number;
  version?: string;
};

/** A validly signed access cookie, with fields overridden where a test needs them to be wrong. */
async function mint(claim: Claim = {}) {
  const { current } = await keys();

  const payload = [
    claim.version ?? "v1",
    claim.kid ?? current.kid,
    claim.sid ?? "aaaaaaaaaaaaaaaaaaaaaa",
    String(claim.ownerId ?? 1),
    base64url(new TextEncoder().encode(claim.login ?? "octocat")),
    String(claim.exp ?? Date.now() + 60_000),
  ].join("|");

  return accessValue(payload, current.secret);
}

function request(cookie: string) {
  return SELF.fetch(missing, { headers: { Cookie: cookie } });
}

function renewalCookie(value = token) {
  return `${RENEWAL_COOKIE}=${value}`;
}

function accessCookie(value: string) {
  return `${ACCESS_COOKIE}=${value}`;
}

function setAccess(response: Response) {
  return response.headers
    .getSetCookie()
    .find((header) => header.startsWith(`${ACCESS_COOKIE}=`))
    ?.split(";")[0];
}

/** One authenticated request, so this isolate holds the key list before a call count starts. */
async function warm() {
  expect((await SELF.fetch(missing, { headers: signedIn })).status).toBe(404);
}

describe("the signed access cookie", () => {
  it("makes no object call at all once the isolate holds the key list", async () => {
    await signIn();

    // The first authenticated request of a cold isolate reads the key list once.
    const firstKeyList = vi.spyOn(Auth.prototype, "keyList");
    await warm();
    expect(firstKeyList).toHaveBeenCalledTimes(1);

    const owner = vi.spyOn(Agent.prototype, "authSession");
    const register = vi.spyOn(Auth.prototype, "register");
    const renew = vi.spyOn(Auth.prototype, "renew");
    const signOut = vi.spyOn(Auth.prototype, "signOut");
    firstKeyList.mockClear();

    for (let index = 0; index < 5; index++)
      expect((await SELF.fetch(missing, { headers: signedIn })).status).toBe(404);

    expect(owner).not.toHaveBeenCalled();
    expect([firstKeyList, register, renew, signOut].map((spy) => spy.mock.calls.length)).toEqual([
      0, 0, 0, 0,
    ]);
  });

  it("refuses an expired, tampered or wrong-version cookie without an object call", async () => {
    await signIn();
    await warm();

    const valid = await mint();
    const [payload, signature] = valid.split(".");
    const flipped = signature.startsWith("A") ? `B${signature.slice(1)}` : `A${signature.slice(1)}`;

    const values = [
      await mint({ exp: Date.now() - 1_000 }),
      `${payload}.${flipped}`,
      `${payload.slice(0, -1)}${payload.endsWith("A") ? "B" : "A"}.${signature}`,
      await mint({ version: "v2" }),
      await mint({ kid: "aaaaaaaaaaaaaaaa" }),
      "not-a-cookie",
    ];

    const keyList = vi.spyOn(Auth.prototype, "keyList");

    for (const value of values)
      expect((await request(accessCookie(value))).status, value.slice(0, 24)).toBe(401);

    // Every forged key id in the window: no refresh, because no forged id is worth an object call.
    expect(keyList).not.toHaveBeenCalled();
  });

  it("refuses a cookie for a different owner even when the signature is valid", async () => {
    await signIn();
    await warm();

    expect((await request(accessCookie(await mint({ ownerId: 999 })))).status).toBe(401);
    expect((await request(accessCookie(await mint({ ownerId: 1 })))).status).toBe(404);
  });

  it("refreshes the key list at most once per window, however many key ids are forged", async () => {
    await signIn();
    await warm();

    // Past the floor, so the next unknown key id may ask the object once.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + 31_000));

    const { current } = await keys();
    const exp = Date.now() + 60_000;
    const keyList = vi.spyOn(Auth.prototype, "keyList");

    for (let index = 0; index < 25; index++) {
      const kid = base64url(crypto.getRandomValues(new Uint8Array(12)));
      const payload = `v1|${kid}|aaaaaaaaaaaaaaaaaaaaaa|1|b2N0b2NhdA|${exp}`;

      expect((await request(accessCookie(await accessValue(payload, current.secret)))).status).toBe(
        401,
      );
    }

    expect(keyList).toHaveBeenCalledTimes(1);
  });

  it("verifies a cookie signed by the previous key until that key is past retention", async () => {
    await signIn();

    const start = Date.now();

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(start));

    const { current } = await keys();
    // The cookie outlives the key's signing period: retention, not the cookie's own expiry, is
    // what finally refuses it.
    const exp = start + 8 * 24 * 60 * 60 * 1000;
    const previous = await mint({ kid: current.kid, exp });

    expect((await request(accessCookie(previous))).status).toBe(404);

    // The signing period is over, but this key still verifies everything it signed.
    vi.setSystemTime(new Date(start + 7 * 24 * 60 * 60 * 1000 + 1));
    expect((await request(accessCookie(previous))).status).toBe(404);

    // Past retention: the object rotated, pruned the old key, and this isolate re-read the list.
    vi.setSystemTime(new Date(start + 7 * 24 * 60 * 60 * 1000 + ACCESS_TTL_MS + 1));
    expect((await request(accessCookie(previous))).status).toBe(401);

    const rotated = await keys();
    expect(rotated.current.kid).not.toBe(current.kid);
    expect(rotated.list.keys.map((key) => key.kid)).not.toContain(current.kid);

    // The key that signs now works again.
    expect((await request(accessCookie(await mint()))).status).toBe(404);
  });
});

describe("a warm isolate", () => {
  it("keeps verifying while another request refreshes the key list", async () => {
    await signIn();
    await warm();

    // Past the floor, so an unknown key id may trigger one refresh — and hold it open.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + 31_000));

    const valid = await mint();
    const forged = base64url(crypto.getRandomValues(new Uint8Array(12)));
    const unknown = await mint({ kid: forged });

    let release = () => {};

    const held = new Promise<void>((resolve) => {
      release = resolve;
    });

    const real = Auth.prototype.keyList;

    vi.spyOn(Auth.prototype, "keyList").mockImplementation(async (...args) => {
      await held;

      return real.apply(env.AUTH.getByName("auth"), args);
    });

    const refreshing = request(accessCookie(unknown));

    // The refresh is still in flight; a cookie the cached list already covers must not wait for it.
    expect((await request(accessCookie(valid))).status).toBe(404);

    release();
    expect((await refreshing).status).toBe(401);
  });
});

describe("an unreadable key list", () => {
  it("answers 502 rather than signing out, asks once per window, and lets a live renewal through", async () => {
    await signIn();
    await warm();

    const access = await mint();

    const keyList = vi.spyOn(Auth.prototype, "keyList").mockImplementation(async () => {
      throw new Error("auth object unavailable");
    });

    resetAuthKeyCache();

    // Every request while the object cannot be read: an outage, never a sign-out.
    for (let index = 0; index < 8; index++)
      expect((await request(accessCookie(access))).status).toBe(502);

    // A cold cache and a failing load: exactly one attempt for the window, not one per request.
    // Only the first request is outside the floor; the loader throws, so the cache stays empty and
    // every later request in the window is answered from it without an object call.
    expect(keyList.mock.calls.length).toBe(1);

    // A live renewal still proves who is asking, so an outage does not lock the browser out.
    expect((await request(`${accessCookie(access)}; ${renewalCookie()}`)).status).toBe(404);
  });
});

describe("renewal", () => {
  it("renews an expired access cookie with one auth call and sets a fresh one", async () => {
    await signIn();
    await warm();

    const renew = vi.spyOn(Auth.prototype, "renew");
    const owner = vi.spyOn(Agent.prototype, "authSession");
    const expired = await mint({ exp: Date.now() - 1_000 });
    const response = await request(`${accessCookie(expired)}; ${renewalCookie()}`);

    expect(response.status).toBe(404);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(owner).not.toHaveBeenCalled();

    const refreshed = setAccess(response);

    expect(refreshed).toBeDefined();
    expect(response.headers.getSetCookie().join("\n")).toContain("SameSite=Strict");

    // The refreshed cookie on its own is an authenticated request with no further object call.
    expect((await request(refreshed ?? "")).status).toBe(404);
    expect(renew).toHaveBeenCalledTimes(1);
  });

  it("lets concurrent renewals of one browser all pass", async () => {
    await signIn();
    await warm();

    const renewals = await Promise.all(Array.from({ length: 4 }, () => request(renewalCookie())));

    expect(renewals.map((response) => response.status)).toEqual([404, 404, 404, 404]);
    expect(renewals.every((response) => setAccess(response) !== undefined)).toBe(true);
  });

  it("refuses a renewal record past its 30-day expiry and removes it", async () => {
    await signIn();

    const start = Date.now();

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(start + 30 * 24 * 60 * 60 * 1000 + 1));

    expect((await request(renewalCookie())).status).toBe(401);

    const hash = await sha256(token);

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      expect(await state.storage.get(`auth:renewal:${hash}`)).toBeUndefined();
    });
  });
});

describe("sign-out", () => {
  it("clears both cookies, drops the record and refuses the renewal credential", async () => {
    await signIn();

    const signedOut = await SELF.fetch(`${worker}/api/auth/session`, {
      method: "DELETE",
      headers: signedIn,
    });

    expect(signedOut.status).toBe(200);
    expect(signedOut.headers.getSetCookie()).toEqual([
      `${ACCESS_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Strict`,
      `${RENEWAL_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`,
    ]);

    const hash = await sha256(token);

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      expect(await state.storage.get(`auth:renewal:${hash}`)).toBeUndefined();
      expect(await state.storage.get(`auth:revoked:${hash}`)).toEqual({
        at: expect.any(Number),
        expires: expect.any(Number),
      });
    });

    // Signed out at once, and not adoptable from `owner`'s legacy record either.
    expect((await request(renewalCookie())).status).toBe(401);
    expect((await request(`${accessCookie(await mint())}; ${renewalCookie()}`)).status).toBe(404);

    // A copy of the access cookie keeps working only until it expires: the stated limit.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + ACCESS_TTL_MS + 1));
    expect((await SELF.fetch(missing, { headers: signedIn })).status).toBe(401);
  });
});

describe("a sign-in that predates the auth object", () => {
  const legacy = "legacy-session-token";

  async function seedLegacy() {
    const hash = await sha256(legacy);

    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      await state.storage.put("auth:owner", { id: 1, login: "octocat" });
      await state.storage.put(`auth:session:${hash}`, {
        ownerId: 1,
        expires: Date.now() + 86_400_000,
      });
    });
  }

  it("works on first use, is copied, and never reads owner again", async () => {
    await seedLegacy();

    const owner = vi.spyOn(Agent.prototype, "authSession");
    const first = await request(renewalCookie(legacy));

    expect(first.status).toBe(404);
    expect(owner).toHaveBeenCalledTimes(1);
    expect(setAccess(first)).toBeDefined();

    const hash = await sha256(legacy);

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      expect(await state.storage.get(`auth:renewal:${hash}`)).toMatchObject({ ownerId: 1 });
      expect(await state.storage.get("auth:owner")).toEqual({ id: 1, login: "octocat" });
    });

    // A later renewal of the same browser reads the copy, not `owner`.
    expect((await request(renewalCookie(legacy))).status).toBe(404);
    expect(owner).toHaveBeenCalledTimes(1);
  });

  it("cannot come back after signing out", async () => {
    await seedLegacy();
    expect((await request(renewalCookie(legacy))).status).toBe(404);

    const signedOut = await SELF.fetch(`${worker}/api/auth/session`, {
      method: "DELETE",
      headers: { Cookie: renewalCookie(legacy) },
    });

    expect(signedOut.status).toBe(200);
    expect((await request(renewalCookie(legacy))).status).toBe(401);

    // Today's sign-out deleted the legacy key in `owner`; the copy is tombstoned besides.
    const hash = await sha256(legacy);

    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      expect(await state.storage.get(`auth:session:${hash}`)).toBeUndefined();
    });
    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      expect(await state.storage.get(`auth:revoked:${hash}`)).toBeDefined();
    });
  });
});

describe("cross-site requests", () => {
  const put = (origin?: Record<string, string>) =>
    SELF.fetch(`${worker}/api/settings/model`, {
      method: "PUT",
      headers: { ...signedIn, "Content-Type": "application/json", ...origin },
      body: JSON.stringify({ model: "gpt-6.2-sol" }),
    });

  it("refuses a cross-site non-GET and accepts same-origin and non-browser requests", async () => {
    await signIn();

    expect((await put({ Origin: "https://evil.example" })).status).toBe(403);
    expect((await put({ "Sec-Fetch-Site": "cross-site" })).status).toBe(403);
    expect(
      (await put({ Origin: "https://evil.example", "Sec-Fetch-Site": "same-origin" })).status,
    ).toBe(403);
    expect((await put({ "Sec-Fetch-Site": "none" })).status).toBe(403);

    // A browser's own request, and one from a client that sends neither header.
    expect((await put({ Origin: worker, "Sec-Fetch-Site": "same-origin" })).status).toBe(200);
    expect((await put({})).status).toBe(200);
  });

  it("leaves reads and the GitHub setup routes alone", async () => {
    await signIn();

    expect((await SELF.fetch(`${worker}/api/sessions`, { headers: signedIn })).status).toBe(200);
    expect(
      (
        await SELF.fetch(`${worker}/api/settings/model`, {
          headers: { Origin: "https://evil.example" },
        })
      ).status,
    ).toBe(401);

    // GET-only, and above the sign-in gate: a cross-site navigation still reaches it.
    const setup = await SELF.fetch(`${worker}/api/setup/github/${"a".repeat(43)}`, {
      headers: { Origin: "https://evil.example" },
    });

    expect(setup.status).not.toBe(403);

    // The same route family's only non-GET is refused cross-site.
    expect(
      (
        await SELF.fetch(`${worker}/api/integrations/github/setup`, {
          method: "POST",
          headers: { Origin: "https://evil.example", "Content-Type": "application/json" },
          body: "{}",
        })
      ).status,
    ).toBe(403);
  });
});

describe("sign-out failures", () => {
  it("keeps the credential when the revocation could not be recorded, so a retry can revoke it", async () => {
    await signIn();

    const signOut = vi.spyOn(Auth.prototype, "signOut").mockImplementation(async () => {
      throw new Error("auth object unavailable");
    });

    const signOutOnce = () =>
      SELF.fetch(`${worker}/api/auth/session`, { method: "DELETE", headers: signedIn });

    const failed = await signOutOnce();

    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: "Request failed; check Worker logs" });
    // Nothing was revoked, so nothing is cleared: the browser is still signed in.
    expect(failed.headers.getSetCookie()).toEqual([]);
    expect((await request(renewalCookie())).status).toBe(404);

    // With the object back, the same credential revokes the record, and only then is it cleared.
    signOut.mockRestore();

    const retried = await signOutOnce();

    expect(retried.status).toBe(200);
    expect(retried.headers.getSetCookie()).toEqual([
      `${ACCESS_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Strict`,
      `${RENEWAL_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`,
    ]);
    expect((await request(renewalCookie())).status).toBe(401);
  });
});

describe("the owner copy", () => {
  it("is re-read from owner when the auth object lost it", async () => {
    await signIn();

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      await state.storage.delete("auth:owner");
    });

    const owner = vi.spyOn(Agent.prototype, "authOwner");

    expect((await request(renewalCookie())).status).toBe(404);
    expect(owner).toHaveBeenCalledTimes(1);

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      expect(await state.storage.get("auth:owner")).toEqual({ id: 1, login: "octocat" });
    });
  });

  it("is a failure when it cannot be read, and a refusal when it names another owner", async () => {
    await signIn();

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      await state.storage.put("auth:owner", { id: "invalid" });
    });

    expect((await request(renewalCookie())).status).toBe(502);

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      await state.storage.put("auth:owner", { id: 2, login: "intruder" });
    });

    expect((await request(renewalCookie())).status).toBe(401);
  });

  it("keeps a sign-out tombstone only as long as the record it revoked", async () => {
    await signIn();

    const start = Date.now();

    await SELF.fetch(`${worker}/api/auth/session`, { method: "DELETE", headers: signedIn });

    const hash = await sha256(token);

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      expect(await state.storage.get(`auth:revoked:${hash}`)).toBeDefined();
    });

    // Past the record's 30 days and past the key's signing period, the next touch rotates the keys
    // and sweeps the tombstone with them.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(start + 31 * 24 * 60 * 60 * 1000));

    // The revoked credential stays refused, whether the tombstone went with the rotation or with
    // its own expiry.
    expect((await request(renewalCookie())).status).toBe(401);

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      expect(await state.storage.get(`auth:revoked:${hash}`)).toBeUndefined();
    });
  });

  it("sweeps a tombstone when the keys rotate, before any renewal touches it", async () => {
    await signIn();

    const start = Date.now();

    await SELF.fetch(`${worker}/api/auth/session`, { method: "DELETE", headers: signedIn });

    const hash = await sha256(token);

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(start + 31 * 24 * 60 * 60 * 1000));

    // Reading the key list rotates the ring, and the tombstone sweep rides that rotation — no
    // renewal has looked at the tombstone, so only the sweep can remove it.
    await env.AUTH.getByName("auth").keyList(Date.now());

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      expect(await state.storage.get(`auth:revoked:${hash}`)).toBeUndefined();
    });
  });
});

describe("GET /api/auth", () => {
  it("answers 502 when the auth object failed, and null only when the answer is no", async () => {
    await signIn();

    expect(
      await (
        await SELF.fetch(`${worker}/api/auth`, { headers: { Cookie: renewalCookie() } })
      ).json(),
    ).toMatchObject({ user: { login: "octocat" } });

    const renew = vi.spyOn(Auth.prototype, "renew").mockImplementation(async () => {
      throw new Error("auth object unavailable");
    });

    const failed = await SELF.fetch(`${worker}/api/auth`, {
      headers: { Cookie: renewalCookie() },
    });

    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: "Request failed; check Worker logs" });
    renew.mockRestore();

    const signedOut = await SELF.fetch(`${worker}/api/auth`, {
      headers: { Cookie: renewalCookie("nothing-has-ever-been-issued") },
    });

    expect(signedOut.status).toBe(200);
    expect(await signedOut.json()).toMatchObject({ user: null });
  });
});

describe("WebSockets", () => {
  it("authenticate the upgrade with the new scheme", async () => {
    await signIn();

    const denied = await SELF.fetch(`${worker}/api/events`, {
      headers: { Upgrade: "websocket", Origin: worker },
    });

    expect(denied.status).toBe(401);

    const upgraded = await SELF.fetch(`${worker}/api/events`, {
      headers: { ...signedIn, Upgrade: "websocket", Origin: worker },
    });

    expect(upgraded.status).toBe(101);
    upgraded.webSocket?.accept();
    upgraded.webSocket?.close();
  });
});

describe("logs", () => {
  it("never carry a cookie value or key material", async () => {
    const lines: string[] = [];

    const record = (...args: unknown[]) =>
      lines.push(
        args
          .map((value) => (Schema.is(Schema.String)(value) ? value : JSON.stringify(value)))
          .join(" "),
      );

    for (const name of ["log", "info", "warn", "error", "debug"] as const)
      vi.spyOn(console, name).mockImplementation(record);

    await signIn();

    const { current } = await keys();
    const access = await mint();

    // A whole lifecycle, including the paths that log: a valid request, a renewal, a forged
    // cookie, a failed sign-out and a sign-in.
    await SELF.fetch(missing, { headers: signedIn });
    await request(renewalCookie());
    await request(accessCookie(`${access.split(".")[0]}.${"a".repeat(43)}`));
    await request(accessCookie(await mint({ kid: "aaaaaaaaaaaaaaaa" })));
    await SELF.fetch(`${worker}/api/auth/session`, { method: "DELETE", headers: {} });

    const secrets = [token, access, access.split(".")[0], current.secret];

    for (const line of lines) for (const secret of secrets) expect(line).not.toContain(secret);
  });
});

describe("the test helper", () => {
  it("signs a request in with both credentials, so a renewal needs no owner read", async () => {
    resetAuthKeyCache();
    await signIn();

    expect(signedIn.Cookie).toContain(`${ACCESS_COOKIE}=`);
    expect(signedIn.Cookie).toContain(renewalCookie());

    const owner = vi.spyOn(Agent.prototype, "authSession");

    expect((await SELF.fetch(missing, { headers: signedIn })).status).toBe(404);
    expect((await request(renewalCookie())).status).toBe(404);
    expect(owner).not.toHaveBeenCalled();
  });
});
