import { env } from "cloudflare:workers";
import { SELF, runInDurableObject } from "cloudflare:test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { Agent } from "../src/agent";
import { Auth, socketCloseForTests } from "../src/auth";
import {
  ACCESS_COOKIE,
  ACCESS_TTL_MS,
  RENEWAL_COOKIE,
  resetAuthKeyCache,
} from "../src/auth-cookie";
import { BUILD_HEADER, SIGNED_OUT_ELSEWHERE, type AuthDeviceList } from "../src/auth-contract";
import type { Env } from "../src/env";
import {
  SignInGuard,
  checkSocketHost,
  seededMarkerTrusted,
  signInInForce,
  sidTag,
  untaggedRefusal,
} from "../src/socket-sign-in";
import { BUILD } from "../src/build";
import { headers as signedIn, signIn, signInBrowser } from "./session";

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

    // Past the window, so the next unknown key id may ask the object once.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + 61_000));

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
  it("serves a burst from one refresh a minute, and shares that one refresh", async () => {
    await signIn();
    await warm();

    // Inside the window, a burst of requests — unknown key ids included — asks the object nothing.
    const start = Date.now();
    const exp = start + 5 * 60_000;
    const valid = await mint({ exp });

    const unknownKid = await mint({
      exp,
      kid: base64url(crypto.getRandomValues(new Uint8Array(12))),
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(start));

    const keyList = vi.spyOn(Auth.prototype, "keyList");

    for (let index = 0; index < 10; index++)
      expect((await request(accessCookie(valid))).status).toBe(404);

    expect(keyList).not.toHaveBeenCalled();

    // The window is over: the list is re-read once, however many requests arrive, and the cookie
    // the old list already covers waits for that one read.
    vi.setSystemTime(new Date(start + 61_000));

    const answers = await Promise.all([
      request(accessCookie(valid)),
      request(accessCookie(unknownKid)),
      request(accessCookie(valid)),
    ]);

    expect(answers.map((answer) => answer.status)).toEqual([404, 401, 404]);
    expect(keyList).toHaveBeenCalledTimes(1);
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
  it("does not issue an access cookie when revoke beats a renewal's owner lookup", async () => {
    const mine = await signIn();
    const auth = env.AUTH.getByName("auth");
    const original = Agent.prototype.authOwner;
    let entered = false;
    let resume = false;

    await runInDurableObject(auth, (_, state) => state.storage.delete("auth:owner"));
    vi.spyOn(Agent.prototype, "authOwner").mockImplementation(async function (this: Agent) {
      const owner = await original.call(this);

      entered = true;

      while (!resume) await new Promise<void>((resolve) => setTimeout(resolve, 5));

      return owner;
    });

    const pending = request(renewalCookie());

    try {
      await expect.poll(() => entered).toBe(true);
      expect(await auth.revokeSid(Date.now(), mine.sid)).toEqual({ state: "ok" });
    } finally {
      resume = true;
    }

    const answer = await pending;

    expect(answer.status).toBe(401);
    expect(setAccess(answer)).toBeUndefined();
    expect((await auth.listDevices(Date.now(), mine.sid)).devices).toEqual([]);
  });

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

    // A copy of the access cookie now stops working inside one key-list window: signing out marks
    // this browser's sid revoked, the same window a revocation from another browser gets.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + 61_000));

    const copy = await SELF.fetch(missing, { headers: signedIn });

    expect(copy.status).toBe(401);
    expect(await copy.json()).toEqual(SIGNED_OUT_ELSEWHERE);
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

  it.each(["all", "one"])(
    "refuses a legacy adoption paused across sign-out (%s)",
    async (scope) => {
      await seedLegacy();
      const original = Agent.prototype.authSession;
      let entered = false;
      let resume = false;

      vi.spyOn(Agent.prototype, "authSession").mockImplementation(async function (
        this: Agent,
        value,
      ) {
        const live = await original.call(this, value);

        entered = true;

        while (!resume) await new Promise<void>((resolve) => setTimeout(resolve, 5));

        return live;
      });

      const auth = env.AUTH.getByName("auth");
      const pending = request(renewalCookie(legacy));

      try {
        await expect.poll(() => entered).toBe(true);

        if (scope === "all") await auth.revokeAll(Date.now());
        else await auth.signOut(Date.now(), legacy);
      } finally {
        resume = true;
      }

      const answer = await pending;

      expect(answer.status).toBe(401);
      expect(setAccess(answer)).toBeUndefined();
      expect((await auth.listDevices(Date.now(), "")).devices).toEqual([]);

      const hash = await sha256(legacy);

      expect(
        await runInDurableObject(auth, (_, state) => state.storage.get(`auth:renewal:${hash}`)),
      ).toBeUndefined();
    },
  );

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

    const other = await signInBrowser("second-browser");

    // A whole lifecycle, including the paths that log: a valid request, a renewal, a forged
    // cookie, the device list, a revocation whose socket close fails, sign-out and a sign-in.
    await SELF.fetch(missing, { headers: signedIn });
    await request(renewalCookie());
    await request(accessCookie(`${access.split(".")[0]}.${"a".repeat(43)}`));
    await request(accessCookie(await mint({ kid: "aaaaaaaaaaaaaaaa" })));
    await listDevices();
    await revokeDevice(other.sid);
    await SELF.fetch(`${worker}/api/auth/session`, { method: "DELETE", headers: {} });

    const secrets = [token, "second-browser", access, access.split(".")[0], current.secret];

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

const devicesPath = `${worker}/api/auth/devices`;

const cleared = [
  `${ACCESS_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Strict`,
  `${RENEWAL_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`,
];

const listDevices = (cookie = signedIn.Cookie) =>
  SELF.fetch(devicesPath, { headers: { Cookie: cookie } });

const revokeDevice = (id: string, cookie = signedIn.Cookie) =>
  SELF.fetch(`${devicesPath}/${id}`, { method: "DELETE", headers: { Cookie: cookie } });

const revokeEveryDevice = (cookie = signedIn.Cookie) =>
  SELF.fetch(devicesPath, { method: "DELETE", headers: { Cookie: cookie } });

/** How many sign-in records the auth object holds: what a route that changes nothing must leave. */
async function renewals() {
  return runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
    return (await state.storage.list({ prefix: "auth:renewal:" })).size;
  });
}

describe("the signed-in browsers", () => {
  it("lists every sign-in with its label, country and times, and never a credential", async () => {
    const mine = await signIn();

    const other = await signInBrowser("second-browser", {
      label: "Firefox on Linux",
      country: "nz",
    });

    const answer = await listDevices();

    expect(answer.status).toBe(200);
    expect(answer.headers.get(BUILD_HEADER)).toBe(BUILD);

    const body = await answer.json<AuthDeviceList>();

    expect(body.devices.map((device) => device.id).sort()).toEqual([mine.sid, other.sid].sort());
    expect(body.devices.filter((device) => device.current).map((device) => device.id)).toEqual([
      mine.sid,
    ]);
    expect(body.devices.find((device) => device.id === other.sid)).toEqual({
      id: other.sid,
      label: "Firefox on Linux",
      country: "NZ",
      createdAt: expect.any(Number),
      lastUsedAt: expect.any(Number),
      adopted: false,
      current: false,
    });

    // The caller's own row is there too, with nothing to show for a sign-in that named no browser.
    expect(body.devices.find((device) => device.id === mine.sid)).toMatchObject({
      label: "",
      country: null,
      adopted: false,
    });

    // Never a token or a hash of one: the sid is the whole identifier.
    const text = JSON.stringify(body);

    expect(text).not.toContain("second-browser");
    expect(text).not.toContain(await sha256("second-browser"));
  });

  it("revokes one sign-in: renewal at once, its access cookie inside one key-list window", async () => {
    const mine = await signIn();
    const other = await signInBrowser("second-browser");

    await warm();
    expect((await request(other.cookie)).status).toBe(404);

    const revoked = await revokeDevice(other.sid);

    expect(revoked.status).toBe(200);
    expect(await revoked.json()).toEqual({ ok: true });
    // Another browser was revoked, so the caller keeps its own cookies.
    expect(revoked.headers.getSetCookie()).toEqual([]);

    // The record is gone and its token is tombstoned, so no renewal and no legacy adopt brings it
    // back — the revoke/renew race has one answer.
    const hash = await sha256("second-browser");

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      expect(await state.storage.get(`auth:renewal:${hash}`)).toBeUndefined();
      expect(await state.storage.get(`auth:revoked:${hash}`)).toMatchObject({
        at: expect.any(Number),
        expires: expect.any(Number),
      });
      expect(await state.storage.get(`auth:revoked-sid:${other.sid}`)).toMatchObject({
        until: expect.any(Number),
      });
    });

    expect((await request(renewalCookie("second-browser"))).status).toBe(401);
    expect((await request(renewalCookie("second-browser"))).status).toBe(401);

    // Unknown from now on, and the caller is untouched.
    expect((await revokeDevice(other.sid)).status).toBe(404);
    expect((await request(signedIn.Cookie)).status).toBe(404);

    // The access cookie it already holds keeps working until this isolate's list is a window old.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + 61_000));

    const refused = await request(other.cookie);

    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual(SIGNED_OUT_ELSEWHERE);
    expect(refused.headers.getSetCookie()).toEqual(cleared);
    void mine;
  });

  it("stops accepting a revoked access cookie even when every refresh fails", async () => {
    await signIn();
    const other = await signInBrowser("second-browser");
    const access = other.cookie.split(";")[0]!;
    const start = Date.now();

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
    resetAuthKeyCache();
    await warm();
    expect((await revokeDevice(other.sid)).status).toBe(200);

    const keyList = vi.spyOn(Auth.prototype, "keyList").mockImplementation(async () => {
      throw new Error("auth object unavailable");
    });

    const renew = vi.spyOn(Auth.prototype, "renew");

    vi.setSystemTime(start + 59_999);
    expect((await request(access)).status).toBe(404);
    expect(keyList).not.toHaveBeenCalled();
    expect(renew).not.toHaveBeenCalled();

    // The last successful list can answer during one missed refresh, but not after two windows.
    vi.setSystemTime(start + 60_000);
    expect((await request(access)).status).toBe(404);
    vi.setSystemTime(start + 119_999);
    expect((await request(access)).status).toBe(404);
    expect(keyList).toHaveBeenCalledTimes(1);
    expect(renew).not.toHaveBeenCalled();

    vi.setSystemTime(start + 120_000);
    expect((await request(access)).status).toBe(502);
    vi.setSystemTime(start + 119_999);
    expect((await request(access)).status).toBe(502);
    expect((await request(other.cookie)).status).toBe(502);
    expect(renew).toHaveBeenCalledWith(expect.any(Number), "second-browser");
    expect((await request(signedIn.Cookie)).status).toBe(404);
    expect(renew).toHaveBeenCalledTimes(2);
    expect(keyList).toHaveBeenCalledTimes(2);
  });

  it.each([119_999, -1])(
    "checks key-list age again after HMAC (clock offset: %s)",
    async (offset) => {
      await signIn();
      const access = signedIn.Cookie.split(";")[0]!;
      const start = Date.now();

      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(start);
      resetAuthKeyCache();
      await warm();

      const keyList = vi
        .spyOn(Auth.prototype, "keyList")
        .mockRejectedValue(new Error("unavailable"));

      const verify = crypto.subtle.verify.bind(crypto.subtle);

      vi.setSystemTime(start + (offset > 0 ? offset : 1));
      vi.spyOn(crypto.subtle, "verify").mockImplementationOnce(async (...args) => {
        const valid = await verify(...args);

        vi.setSystemTime(start + (offset > 0 ? offset + 1 : offset));

        return valid;
      });

      expect((await request(access)).status).toBe(502);
      expect(keyList).toHaveBeenCalledTimes(offset > 0 ? 1 : 0);

      // Returning to a timestamp inside the old list's lifetime cannot revive it.
      vi.setSystemTime(start + 1);
      expect((await request(access)).status).toBe(502);
    },
  );

  it("clears both cookies when the caller revokes its own sign-in", async () => {
    const mine = await signIn();

    const answer = await revokeDevice(mine.sid);

    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ ok: true });
    expect(answer.headers.getSetCookie()).toEqual(cleared);
    expect((await request(renewalCookie())).status).toBe(401);
  });

  it("signs out everywhere in one answer, this browser included", async () => {
    const mine = await signIn();
    const other = await signInBrowser("second-browser");

    expect(await renewals()).toBe(2);

    const answer = await revokeEveryDevice();

    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ ok: true });
    expect(answer.headers.getSetCookie()).toEqual(cleared);

    expect((await request(renewalCookie())).status).toBe(401);
    expect((await request(renewalCookie("second-browser"))).status).toBe(401);
    expect(await renewals()).toBe(0);

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      for (const sid of [mine.sid, other.sid])
        expect(await state.storage.get(`auth:revoked-sid:${sid}`)).toMatchObject({
          until: expect.any(Number),
        });
    });
  });

  it("leaves no legacy browser able to adopt itself back afterwards", async () => {
    const legacy = "legacy-session-token";
    const hash = await sha256(legacy);

    await signIn();

    // A browser signed in before the `auth` object existed: its only credential is the legacy
    // record, and nothing in `auth` names it — so no tombstone can be written for it.
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      await state.storage.put(`auth:session:${hash}`, {
        ownerId: 1,
        expires: Date.now() + 86_400_000,
      });
    });

    expect(await renewals()).toBe(1);

    expect((await revokeEveryDevice()).status).toBe(200);

    const came = await request(renewalCookie(legacy));

    expect(came.status).toBe(401);
    expect(await renewals()).toBe(0);
  });

  it("lets a fresh sign-in through after signing out everywhere, and still refuses the legacy one", async () => {
    const legacy = "legacy-session-token";
    const hash = await sha256(legacy);

    await signIn();

    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      await state.storage.put(`auth:session:${hash}`, {
        ownerId: 1,
        expires: Date.now() + 86_400_000,
      });
    });

    expect((await revokeEveryDevice()).status).toBe(200);

    // The barrier is one-way for legacy records, but it must not lock the owner out: a new GitHub
    // sign-in arrives with a new token, so it is not a legacy record and not a tombstoned one.
    const fresh = await signInBrowser("fresh-browser");

    expect((await SELF.fetch(missing, { headers: { Cookie: fresh.cookie } })).status).toBe(404);
    expect(
      await env.AUTH.getByName("auth").socketHost(Date.now(), fresh.sid, "agent:owner", "upgrade"),
    ).toEqual({ state: "ok" });

    // The legacy credential is still refused, before and after that sign-in.
    expect((await request(renewalCookie(legacy))).status).toBe(401);
  });

  it("answers 404 for an id that names no sign-in, and touches nothing", async () => {
    await signIn();

    const before = await renewals();

    expect((await revokeDevice("a".repeat(21))).status).toBe(404);
    expect((await revokeDevice("A".repeat(22))).status).toBe(404);

    expect(await renewals()).toBe(before);

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      expect((await state.storage.list({ prefix: "auth:revoked-sid:" })).size).toBe(0);
    });
  });

  it("answers as an outage, never as an empty list, when the object cannot answer", async () => {
    await signIn();

    const list = vi.spyOn(Auth.prototype, "listDevices").mockImplementation(async () => {
      throw new Error("auth object unavailable");
    });

    const failed = await listDevices();

    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: "Request failed; check Worker logs" });

    list.mockRestore();

    const revoke = vi.spyOn(Auth.prototype, "revokeSid").mockImplementation(async () => {
      throw new Error("auth object unavailable");
    });

    const revokeAll = vi.spyOn(Auth.prototype, "revokeAll").mockImplementation(async () => {
      throw new Error("auth object unavailable");
    });

    expect((await revokeDevice("A".repeat(22))).status).toBe(502);
    expect((await revokeEveryDevice()).status).toBe(502);

    revoke.mockRestore();
    revokeAll.mockRestore();
  });
});

describe("the record a renewal reads", () => {
  it("decodes a record written before the device fields existed", async () => {
    const mine = await signIn();

    const hash = await sha256(token);
    const createdAt = Date.now() - 60_000;

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      // Exactly the shape the first version of this object wrote: four fields, nothing else.
      await state.storage.put(`auth:renewal:${hash}`, {
        signInId: mine.sid,
        ownerId: 1,
        expires: Date.now() + 86_400_000,
        createdAt,
      });
    });

    // It still renews, so an older record is not a sign-out.
    expect((await request(renewalCookie())).status).toBe(404);

    const body = await (await listDevices()).json<AuthDeviceList>();

    expect(body.devices).toEqual([
      {
        id: mine.sid,
        label: "",
        country: null,
        createdAt,
        // The renewal above wrote a last-used time; an older record has none until its first one.
        lastUsedAt: expect.any(Number),
        adopted: false,
        current: true,
      },
    ]);
  });

  it("refreshes last-used at most once an hour, not on every renewal", async () => {
    await signIn();

    const hash = await sha256(token);
    const start = Date.now();

    const lastUsedAt = async () =>
      runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
        const record = await state.storage.get<{ lastUsedAt?: number }>(`auth:renewal:${hash}`);

        return record?.lastUsedAt;
      });

    const written = await lastUsedAt();

    expect(written).toBeTypeOf("number");

    // Two minutes later the credential renews twice: the record's last-used time does not move.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(start + 2 * 60_000));

    expect((await request(renewalCookie())).status).toBe(404);
    expect((await request(renewalCookie())).status).toBe(404);
    expect(await lastUsedAt()).toBe(written);

    // An hour on, the next renewal records it.
    vi.setSystemTime(new Date(start + 61 * 60_000));

    expect((await request(renewalCookie())).status).toBe(404);
    expect(await lastUsedAt()).toBe(start + 61 * 60_000);
  });
});

describe("the socket registry", () => {
  it("records one entry per upgrade and one host per entry", async () => {
    const mine = await signIn();
    const auth = env.AUTH.getByName("auth");

    expect(await auth.socketHost(Date.now(), mine.sid, "agent:owner")).toEqual({ state: "ok" });
    expect(await auth.socketHost(Date.now(), mine.sid, "agent:owner")).toEqual({ state: "ok" });
    expect(await auth.socketHost(Date.now(), mine.sid, "agent:session-object")).toEqual({
      state: "ok",
    });

    await runInDurableObject(auth, async (_, state) => {
      expect(await state.storage.get(`auth:sockets:${mine.sid}`)).toMatchObject({
        hosts: ["agent:owner", "agent:session-object"],
        until: expect.any(Number),
      });
    });

    // Never an id that could not be a sign-in, and never a host name that could be a request.
    expect(await auth.socketHost(Date.now(), "not-a-sid", "agent:owner")).toEqual({
      state: "refused",
    });
    // A name that addresses no object is a failure, not a "signed out elsewhere": a refusal would
    // clear the browser's cookies for a browser that is signed in perfectly well.
    expect(await checkSocketHost(env, mine.sid, "not a host")).toBe("unavailable");
  });

  it("answers a send-time check with one read, and refuses every sign-in that is over", async () => {
    const mine = await signIn();
    const other = await signInBrowser("second-browser");
    const auth = env.AUTH.getByName("auth");

    // A live sign-in: registered once, and a repeat check writes nothing.
    expect(await auth.socketHost(Date.now(), mine.sid, "agent:owner")).toEqual({ state: "ok" });

    let writes: (() => number) | undefined;

    await runInDurableObject(auth, async (_, state) => {
      const put = vi.spyOn(state.storage, "put");
      const remove = vi.spyOn(state.storage, "delete");

      writes = () => put.mock.calls.length + remove.mock.calls.length;
    });

    expect(await auth.socketHost(Date.now(), mine.sid, "agent:owner")).toEqual({ state: "ok" });
    expect(writes?.()).toBe(0);

    // A sign-in past its own expiry, its record not pruned yet: refused.
    const expiredSid = "e".repeat(22);

    await runInDurableObject(auth, async (_, state) => {
      await state.storage.put("auth:renewal:expired-record", {
        signInId: expiredSid,
        ownerId: 1,
        expires: Date.now() - 1,
        createdAt: Date.now() - 86_400_000,
      });
    });

    expect(await auth.socketHost(Date.now(), expiredSid, "agent:owner")).toEqual({
      state: "refused",
    });

    // A sign-in revoked 20 minutes ago: its marker has expired and its record is gone, and a
    // socket of it may still be open — so it is still refused.
    expect(await revokeDevice(other.sid)).toEqual(expect.anything());

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + 20 * 60_000));

    expect(await auth.socketHost(Date.now(), other.sid, "agent:owner")).toEqual({
      state: "refused",
    });
    vi.useRealTimers();

    // A sign-in whose record was pruned is refused too: nothing live is behind the sid.
    await runInDurableObject(auth, async (_, state) => {
      for (const [key] of await state.storage.list({ prefix: "auth:renewal:" }))
        await state.storage.delete(key);
    });

    expect(await auth.socketHost(Date.now(), mine.sid, "agent:owner")).toEqual({
      state: "refused",
    });
  });

  it("closes the sockets of a revoked sign-in, and retries a host that does not answer", async () => {
    await signIn();

    const other = await signInBrowser("second-browser");
    const auth = env.AUTH.getByName("auth");

    const closes: string[] = [];
    const broken = ["agent:owner"];

    socketCloseForTests(async (host, sid) => {
      closes.push(`${host}:${sid}`);

      if (broken.includes(host)) throw new Error("the socket host did not answer");
    });

    try {
      expect(await auth.socketHost(Date.now(), other.sid, "agent:owner")).toEqual({ state: "ok" });
      expect(await auth.socketHost(Date.now(), other.sid, "agent:session-object")).toEqual({
        state: "ok",
      });

      // The reachable host closes; the broken one stays on the registration for the alarm.
      expect((await revokeDevice(other.sid)).status).toBe(200);

      const revokedAt = Date.now();
      expect(closes).toEqual([`agent:owner:${other.sid}`, `agent:session-object:${other.sid}`]);

      const pending = async () =>
        runInDurableObject(auth, async (_, state) =>
          state.storage.get<{ nextAt?: number; pending?: string[] }>(`auth:sockets:${other.sid}`),
        );

      const first = await pending();

      expect(first).toMatchObject({
        hosts: ["agent:owner"],
        pending: ["agent:owner"],
        attempts: 1,
      });
      expect((first?.nextAt ?? 0) - revokedAt).toBeGreaterThanOrEqual(29_000);
      expect((first?.nextAt ?? 0) - revokedAt).toBeLessThanOrEqual(31_000);

      // A revoked sign-in is never given a socket.
      expect(await auth.socketHost(Date.now(), other.sid, "agent:owner")).toEqual({
        state: "refused",
      });

      // Nothing is due before the backoff, and the registration is not touched.
      await auth.retrySocketCloses(Date.now());
      expect(closes).toHaveLength(2);

      // The host comes back: the next due pass closes the socket and drops the registration.
      broken.length = 0;
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(first?.nextAt ?? Date.now()));
      await auth.retrySocketCloses(Date.now());
      vi.useRealTimers();

      expect(await pending()).toBeUndefined();
      expect(closes.at(-1)).toBe(`agent:owner:${other.sid}`);
    } finally {
      socketCloseForTests();
    }
  });

  it("keeps retrying a close that never lands, with a capped backoff, until the sign-in is over", async () => {
    await signIn();

    const other = await signInBrowser("second-browser");
    const auth = env.AUTH.getByName("auth");

    socketCloseForTests(async () => {
      throw new Error("the socket host did not answer");
    });

    try {
      expect(await auth.socketHost(Date.now(), other.sid, "agent:owner")).toEqual({ state: "ok" });

      const start = Date.now();

      expect((await revokeDevice(other.sid)).status).toBe(200);

      const pending = async () =>
        runInDurableObject(auth, async (_, state) =>
          state.storage.get<{ attempts?: number; nextAt?: number; pending?: string[] }>(
            `auth:sockets:${other.sid}`,
          ),
        );

      // Ten passes, each after the backoff the previous one named: the registration is still
      // there, the backoff stops growing at fifteen minutes, and every pass is still owed.
      vi.useFakeTimers({ toFake: ["Date"] });

      const first = await pending();

      vi.setSystemTime(new Date(first?.nextAt ?? start));

      let delay = 0;

      for (let pass = 0; pass < 10; pass += 1) {
        expect((await pending())?.pending).toEqual(["agent:owner"]);

        await auth.retrySocketCloses(Date.now());

        const next = await pending();

        delay = (next?.nextAt ?? 0) - Date.now();

        vi.setSystemTime(new Date(next?.nextAt ?? Date.now()));
      }

      expect((await pending())?.attempts).toBe(11);
      expect(delay).toBe(15 * 60_000);

      // Only the end of the sign-in's own window drops it: never the attempt count.
      vi.setSystemTime(new Date(start + 31 * 24 * 60 * 60_000));
      await auth.retrySocketCloses(Date.now());
      vi.useRealTimers();

      expect(await pending()).toBeUndefined();
    } finally {
      socketCloseForTests();
    }
  });
});

describe("hourly pruning", () => {
  it("deletes only what is expired, and only once an hour", async () => {
    await signIn();

    const hash = await sha256(token);
    const start = Date.now();
    const live = { signInId: "c".repeat(22), ownerId: 1, expires: start + 3 * 60 * 60_000 };

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      await state.storage.put("auth:renewal:live", { ...live, createdAt: start });
      await state.storage.put("auth:renewal:expired", {
        ...live,
        signInId: "d".repeat(22),
        expires: start - 1,
        createdAt: start - 60,
      });
      await state.storage.put("auth:revoked:live-token", {
        at: start,
        expires: start + 3 * 60 * 60_000,
      });
      await state.storage.put("auth:revoked:expired-token", { at: start - 60, expires: start - 1 });
      await state.storage.put("auth:revoked-sid:live-sid", { until: start + 3 * 60 * 60_000 });
      await state.storage.put("auth:revoked-sid:expired-sid", { until: start - 1 });
      // A registration for a sign-in that has no record left, and one for the record above.
      await state.storage.put("auth:sockets:orphan-sid", {
        hosts: ["agent:owner"],
        until: start + 3 * 60 * 60_000,
      });
      await state.storage.put(`auth:sockets:${live.signInId}`, {
        hosts: ["agent:owner"],
        until: start + 3 * 60 * 60_000,
      });
      await state.storage.put("auth:sockets:expired-sid", {
        hosts: ["agent:owner"],
        until: start - 1,
      });
      // A record this version cannot read is left where it is, byte for byte.
      await state.storage.put("auth:revoked:unreadable", { nonsense: true });
    });

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(start + 2 * 60 * 60_000));

    await env.AUTH.getByName("auth").keyList(Date.now());

    const after = (key: string) =>
      runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => state.storage.get(key));

    expect(await after(`auth:renewal:${hash}`)).toBeDefined();
    expect(await after("auth:renewal:live")).toEqual({ ...live, createdAt: start });
    expect(await after("auth:renewal:expired")).toBeUndefined();
    expect(await after("auth:revoked:live-token")).toBeDefined();
    expect(await after("auth:revoked:expired-token")).toBeUndefined();
    expect(await after("auth:revoked-sid:live-sid")).toBeDefined();
    expect(await after("auth:revoked-sid:expired-sid")).toBeUndefined();
    expect(await after("auth:sockets:orphan-sid")).toBeUndefined();
    expect(await after(`auth:sockets:${live.signInId}`)).toBeDefined();
    expect(await after("auth:sockets:expired-sid")).toBeUndefined();
    expect(await after("auth:revoked:unreadable")).toEqual({ nonsense: true });

    // Inside the hour another pass does not run: a record that expires now stays until the next.
    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      await state.storage.put("auth:revoked:expired-token", { at: start, expires: start + 1 });
    });

    vi.setSystemTime(new Date(start + 2 * 60 * 60_000 + 30_000));
    await env.AUTH.getByName("auth").keyList(Date.now());

    expect(await after("auth:revoked:expired-token")).toBeDefined();

    vi.setSystemTime(new Date(start + 3 * 60 * 60_000 + 30_000));
    await env.AUTH.getByName("auth").keyList(Date.now());

    expect(await after("auth:revoked:expired-token")).toBeUndefined();
    expect(await after("auth:pruned")).toEqual({ at: start + 3 * 60 * 60_000 + 30_000 });
  });
});

describe("version skew", () => {
  /**
   * An `auth` object one deploy behind, which has no such RPC. Removing the method from the class
   * makes the runtime reject outside any handler the Worker can see (the test runner reports it as
   * an unhandled rejection); a method that rejects is the same answer at every boundary here.
   */
  async function without<A>(name: string, run: () => Promise<A>) {
    const real = Object.getOwnPropertyDescriptor(Auth.prototype, name);

    Object.defineProperty(Auth.prototype, name, {
      configurable: true,
      value: async () => {
        throw new Error(`No such RPC: ${name}`);
      },
    });

    try {
      return await run();
    } finally {
      if (real) Object.defineProperty(Auth.prototype, name, real);
    }
  }

  it("verifies live cookies when the object answers no revoked list at all", async () => {
    await signIn();
    await warm();

    // The object's own answer, from the live instance — not the same method re-run with a stub as
    // its receiver, which cannot run it at all. An older shape is this list minus the field it
    // never had.
    const older = await runInDurableObject(env.AUTH.getByName("auth"), (instance) =>
      instance.keyList(Date.now()),
    );

    expect(older.revoked).toBeDefined();

    vi.spyOn(Auth.prototype, "keyList").mockImplementation(async () => ({
      ...older,
      revoked: undefined,
    }));

    const renewed = vi.spyOn(Auth.prototype, "renew");

    resetAuthKeyCache();

    // The access cookie verifies through the older list, never through a fallback renewal: a 404
    // here is the key list's answer, not the renewal's.
    expect((await request(signedIn.Cookie)).status).toBe(404);
    expect(renewed).not.toHaveBeenCalled();

    // The renewal credential alone, which is a renewal by design and still signed in.
    expect((await request(renewalCookie())).status).toBe(404);
  });

  it("never treats an older object's missing device RPCs as answers", async () => {
    const mine = await signIn();

    await without("listDevices", async () => {
      expect((await listDevices()).status).toBe(502);
    });

    await without("revokeSid", async () => {
      expect((await revokeDevice(mine.sid)).status).toBe(502);
    });
  });

  it("cannot register a socket with an object that has no socket registry", async () => {
    await signIn();

    await without("socketHost", async () => {
      // Called inside the object: the Worker's own call would reject, which is what makes its
      // upgrade handler refuse rather than open a socket.
      const answer = await runInDurableObject(env.AUTH.getByName("auth"), async (auth) => {
        try {
          await auth.socketHost(Date.now(), "a".repeat(22), "agent:owner");

          return "registered";
        } catch (error) {
          return error instanceof Error ? error.message : "refused";
        }
      });

      expect(answer).toContain("No such RPC");
    });
  });

  it("still satisfies the client that predates build and sid", async () => {
    await signIn();

    const answer = await SELF.fetch(`${worker}/api/auth`, { headers: signedIn });
    const body = await answer.json<unknown>();

    // The fields the client already reads, in the shapes it reads them.
    const prior = Schema.Struct({
      github: Schema.Unknown,
      ownerClaimed: Schema.Boolean,
      user: Schema.Union([Schema.Null, Schema.Struct({ login: Schema.String })]),
    });

    expect(Option.isSome(Schema.decodeUnknownOption(prior)(body))).toBe(true);
    expect(
      Option.isSome(
        Schema.decodeUnknownOption(
          Schema.Struct({
            build: Schema.String,
            sid: Schema.String,
          }),
        )(body),
      ),
    ).toBe(true);
  });
});

describe("the cost of a warm request", () => {
  it("makes no object call and no storage read, and one key-list read a minute", async () => {
    await signIn();
    await warm();

    // Count the auth object's own storage traffic. A request that never reachesthe object cannot
    // read or write its storage, so a zero here is the measurement, not a deduction.
    let counted: (() => { reads: number; writes: number }) | undefined;

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      const get = vi.spyOn(state.storage, "get");
      const list = vi.spyOn(state.storage, "list");
      const put = vi.spyOn(state.storage, "put");
      const remove = vi.spyOn(state.storage, "delete");

      counted = () => ({
        reads: get.mock.calls.length + list.mock.calls.length,
        writes: put.mock.calls.length + remove.mock.calls.length,
      });
    });

    const start = Date.now();

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(start));

    const keyList = vi.spyOn(Auth.prototype, "keyList");

    for (let index = 0; index < 20; index += 1)
      expect((await request(signedIn.Cookie)).status).toBe(404);

    // No object call, so nothing reached the object's storage either.
    expect(keyList).not.toHaveBeenCalled();
    expect(counted?.()).toEqual({ reads: 0, writes: 0 });

    // The window's end: one read for the whole burst, not one per request.
    vi.setSystemTime(new Date(start + 61_000));

    for (let index = 0; index < 20; index += 1)
      expect((await request(signedIn.Cookie)).status).toBe(404);

    expect(keyList).toHaveBeenCalledTimes(1);
  });
});

/** Wait for work the object does after its answer (the background legacy prune) to land. */
async function until<A>(read: () => Promise<A>, done: (value: A) => boolean, tries = 120) {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    const value = await read();

    if (done(value)) return value;

    await new Promise((resolve) => setTimeout(resolve, 25));
  }

  throw new Error("The object never finished its background work");
}

describe("the legacy records in owner", () => {
  const put = async (key: string, value: Schema.Json) => {
    await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      await state.storage.put(key, value);
    });
  };

  const read = (key: string) =>
    runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => state.storage.get(key));

  /** One hourly pass, the way production runs it: key list first, owner-side prune behind it. */
  const hourly = (now = Date.now()) => env.AUTH.getByName("auth").keyList(now);

  it("deletes only the legacy records whose own stored expiry has passed", async () => {
    const now = Date.now();

    await put("auth:session:live", { ownerId: 1, expires: now + 86_400_000 });
    await put("auth:session:expired", { ownerId: 1, expires: now - 1 });
    await put("auth:device:live", {
      deviceCode: "private-device-code",
      userCode: "WDJB-MJHT",
      verificationUri: "https://github.com/login/device",
      expiresAt: now + 900_000,
      interval: 5,
      nextPollAt: now,
    });
    await put("auth:device:expired", {
      deviceCode: "private-device-code",
      userCode: "WDJB-MJHT",
      verificationUri: "https://github.com/login/device",
      expiresAt: now - 1,
      interval: 5,
      nextPollAt: now,
    });
    // A record this version cannot read, and one that carries no expiry at all.
    await put("auth:session:unreadable", { expires: "soon" });
    await put("auth:device:no-expiry", { deviceCode: "private-device-code" });

    await hourly();

    await until(
      () => read("auth:session:expired"),
      (record) => record === undefined,
    );
    await until(
      () => read("auth:device:expired"),
      (record) => record === undefined,
    );

    expect(await read("auth:session:live")).toEqual({
      ownerId: 1,
      expires: now + 86_400_000,
    });
    expect(await read("auth:device:live")).toMatchObject({ expiresAt: now + 900_000 });

    // Byte for byte: left exactly as they were, not rewritten or dropped.
    expect(await read("auth:session:unreadable")).toEqual({ expires: "soon" });
    expect(await read("auth:device:no-expiry")).toEqual({ deviceCode: "private-device-code" });
  });

  it("lets no caller's clock decide what is expired or move the prune", async () => {
    const now = Date.now();
    const far = now + 10 * 365 * 24 * 60 * 60_000;

    await put("auth:session:live", { ownerId: 1, expires: now + 86_400_000 });
    await put("auth:device:live", { expiresAt: now + 900_000 });

    // Every caller-supplied moment a caller could try: the far future, the far past, and junk
    // beside it. The object's own clock decides, so none of these deletes anything.
    for (const claimed of [far, 1, now + 86_400_000 + 1]) {
      await hourly(claimed);

      const ownerStub = env.AGENT.getByName("owner");

      // SAFETY: the intersection only adds the signature this call is written with; a method that
      // read a clock from its caller would delete the live records below.
      const olderCaller = ownerStub as typeof ownerStub & {
        authPruneLegacy(first: number, second: string): Promise<{ deleted: number; next: null }>;
      };

      await olderCaller.authPruneLegacy(claimed, "not a cursor");
    }

    expect(await read("auth:session:live")).toEqual({ ownerId: 1, expires: now + 86_400_000 });
    expect(await read("auth:device:live")).toEqual({ expiresAt: now + 900_000 });

    const stamped = await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) =>
      state.storage.get<{ at?: number }>("auth:pruned"),
    );

    expect(stamped?.at).toBeGreaterThanOrEqual(now);
    expect(stamped?.at).toBeLessThan(far);

    // The real path still works: one hourly pass at the object's clock deletes the expired record.
    await put("auth:session:expired", { ownerId: 1, expires: now - 1 });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(now + 2 * 60 * 60_000));

    await hourly(now + 2 * 60 * 60_000);
    await until(
      () => read("auth:session:expired"),
      (record) => record === undefined,
    );
    vi.useRealTimers();

    expect(await read("auth:session:live")).toEqual({ ownerId: 1, expires: now + 86_400_000 });
  });

  it("runs inside the hourly prune, one bounded page at a time", async () => {
    const now = Date.now();

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(now));

    const keys = Array.from({ length: 17 }, (_, index) => `auth:session:expired-${index}`);

    for (const [index, key] of keys.entries())
      await put(key, { ownerId: 1, expires: now - 60_000 + index });

    const remaining = async () =>
      runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
        let left = 0;

        for (const [key] of await state.storage.list({ prefix: "auth:session:" }))
          if (key.startsWith("auth:session:expired-")) left += 1;

        return left;
      });

    await hourly(now);

    // One page of 16, and a cursor for the hour after it.
    expect(await until(remaining, (left) => left === 1)).toBe(1);

    const stamp = await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) =>
      state.storage.get("auth:pruned"),
    );

    expect(stamp).toMatchObject({ legacy: { session: expect.any(String) } });

    // The next hourly pass resumes from the cursor and finishes the backlog.
    vi.setSystemTime(new Date(now + 61 * 60_000));
    await hourly(Date.now());

    expect(await until(remaining, (left) => left === 0)).toBe(0);
  });
});

/** Everything the auth object holds: what a call that must change nothing is compared against. */
async function authStorage() {
  return runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
    const entries: [string, unknown][] = [];

    for (const [key, value] of await state.storage.list()) entries.push([key, value]);

    return entries.sort(([left], [right]) => (left < right ? -1 : 1));
  });
}

describe("the auth object's own clock", () => {
  it("lets no caller-supplied moment delete, expire, extend or un-revoke anything", async () => {
    const mine = await signIn();
    const other = await signInBrowser("second-browser");
    const auth = env.AUTH.getByName("auth");
    const now = Date.now();
    const far = now + 10 * 365 * 24 * 60 * 60_000;

    // A tombstone and a revoked-sid marker exist now, beside two live sign-ins.
    expect((await revokeDevice(other.sid)).status).toBe(200);

    const stamped = await runInDurableObject(auth, async (_, state) =>
      state.storage.get<{ at?: number }>("auth:pruned"),
    );

    expect(stamped?.at).toBeGreaterThan(0);

    // The non-destructive methods, with a clock from each end of time.
    for (const claimed of [far, 1]) {
      expect(await auth.keyList(claimed)).toMatchObject({ current: expect.any(String) });
      expect(await auth.listDevices(claimed, mine.sid)).toMatchObject({
        devices: [expect.objectContaining({ id: mine.sid, current: true })],
      });
      expect(await auth.renew(claimed, token)).toMatchObject({ state: "ok", sid: mine.sid });
      expect(await auth.socketHost(claimed, mine.sid, "agent:owner")).toEqual({ state: "ok" });
      expect(await auth.retrySocketCloses(claimed)).toEqual({ ok: true });
    }

    // Nothing a caller said expired: both sign-ins are still listed, the tombstone and the revoked
    // marker are still there, and the prune stamp did not move to the caller's moment.
    expect(
      (await auth.listDevices(now, mine.sid)).devices.map((device) => device.id).sort(),
    ).toEqual([mine.sid].sort());

    const after = await authStorage();

    expect(after.some(([key]) => key.startsWith("auth:revoked-sid:"))).toBe(true);
    expect(after.some(([key]) => key.startsWith("auth:revoked:"))).toBe(true);
    expect(after.find(([key]) => key === "auth:pruned")).toEqual([
      "auth:pruned",
      expect.objectContaining({ at: expect.any(Number) }),
    ]);

    const pruned = after.find(([key]) => key === "auth:pruned")?.[1];
    const stamp = Schema.is(Schema.Struct({ at: Schema.Finite }))(pruned) ? pruned : undefined;

    expect(stamp?.at).toBeLessThan(far);

    // A revoked sign-in stays refused with a caller's clock handed in: the window is its own.
    expect(await auth.socketHost(far, other.sid, "agent:owner")).toEqual({ state: "refused" });
    expect(await auth.keyList(far)).toMatchObject({ revoked: expect.arrayContaining([other.sid]) });
  });

  it("writes a sign-in, a sign-out and a revocation with its own clock, never the caller's", async () => {
    await signIn();

    const far = Date.now() + 10 * 365 * 24 * 60 * 60_000;
    const hash = await sha256(token);

    const registered = await env.AUTH.getByName("auth").register(far, {
      token: "another-sign-in-token",
      ownerId: 1,
      login: "octocat",
    });

    expect(registered.state).toBe("ok");

    const other = await sha256("another-sign-in-token");

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      const record = await state.storage.get<{ createdAt?: number; expires?: number }>(
        `auth:renewal:${other}`,
      );

      // Not a thirty-day record starting ten years from now.
      expect((record?.expires ?? 0) - (record?.createdAt ?? 0)).toBe(30 * 24 * 60 * 60 * 1000);
      expect(record?.createdAt).toBeLessThan(far);
    });

    await env.AUTH.getByName("auth").signOut(far, token);

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      const tombstone = await state.storage.get<{ at?: number; expires?: number }>(
        `auth:revoked:${hash}`,
      );

      expect((tombstone?.expires ?? 0) - (tombstone?.at ?? 0)).toBe(30 * 24 * 60 * 60 * 1000);
      expect(tombstone?.at).toBeLessThan(far);
    });
  });
});

describe("the security review's cases", () => {
  it("refuses a tombstoned token at sign-in instead of reviving it", async () => {
    await signIn();

    const hash = await sha256(token);

    expect(
      (await SELF.fetch(`${worker}/api/auth/session`, { method: "DELETE", headers: signedIn }))
        .status,
    ).toBe(200);

    const before = await (await listDevices()).json<AuthDeviceList>();

    // The same token is offered again — the one way a tombstone could be undone.
    const again = await env.AUTH.getByName("auth").register(Date.now(), {
      token,
      ownerId: 1,
      login: "octocat",
    });

    expect(again).toEqual({ state: "refused" });
    expect((await request(renewalCookie())).status).toBe(401);

    // Nothing came back: no record, no device row, no access cookie to hand the browser.
    expect(await (await listDevices()).json<AuthDeviceList>()).toEqual({ devices: [] });
    expect(before.devices).toEqual([]);

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      expect(await state.storage.get(`auth:revoked:${hash}`)).toBeDefined();
      expect(await state.storage.get(`auth:renewal:${hash}`)).toBeUndefined();
    });
  });

  it("never writes a last-used time onto a record a revoke deleted first", async () => {
    const mine = await signIn();
    const hash = await sha256(token);
    const start = Date.now();

    // Past the hourly refresh, so this renewal wants to write the record.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(start + 61 * 60_000));

    const real = Object.getOwnPropertyDescriptor(Auth.prototype, "ownerCopy");
    let revoked = false;

    // The record is read by the time `renew` asks for its owner copy. Deleting it right there is
    // exactly the window between that read and the last-used write — and it happens inside the one
    // event, as a revoke landing from another request would.
    Object.defineProperty(Auth.prototype, "ownerCopy", {
      configurable: true,
      value: async function (this: Auth) {
        if (!revoked) {
          revoked = true;

          await this.revokeSid(Date.now(), mine.sid);
        }

        return real?.value?.call(this);
      },
    });

    try {
      const renewed = await request(renewalCookie());

      expect(revoked).toBe(true);
      expect([401, 404]).toContain(renewed.status);
    } finally {
      if (real) Object.defineProperty(Auth.prototype, "ownerCopy", real);
      vi.useRealTimers();
    }

    // No phantom record came back, and the sign-in is refused for good.
    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      expect(await state.storage.get(`auth:renewal:${hash}`)).toBeUndefined();
    });

    expect((await request(renewalCookie())).status).toBe(401);
  });

  it("keeps a close it still owes to a host when the hourly pass runs", async () => {
    await signIn();

    const other = await signInBrowser("second-browser");
    const auth = env.AUTH.getByName("auth");

    socketCloseForTests(async () => {
      throw new Error("the socket host did not answer");
    });

    try {
      expect(await auth.socketHost(Date.now(), other.sid, "agent:owner")).toEqual({ state: "ok" });
      expect((await revokeDevice(other.sid)).status).toBe(200);

      const registration = () =>
        runInDurableObject(auth, async (_, state) =>
          state.storage.get(`auth:sockets:${other.sid}`),
        );

      expect(await registration()).toMatchObject({ pending: ["agent:owner"] });

      // The next hourly pass would drop a registration whose sign-in is gone — unless a close is
      // still owed to a host, which this one is.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(Date.now() + 2 * 60 * 60_000));
      await auth.keyList(Date.now());
      vi.useRealTimers();

      expect(await registration()).toMatchObject({ pending: ["agent:owner"] });
    } finally {
      socketCloseForTests();
    }
  });

  it("keeps the sixty-four most recent hosts, and never refuses an upgrade past them", async () => {
    const mine = await signIn();
    const auth = env.AUTH.getByName("auth");

    // A tab that walks through a hundred sessions: a cap here would refuse the sixty-fifth upgrade,
    // so there is none — the oldest host that owes no close is evicted instead.
    for (let index = 0; index < 100; index += 1)
      expect(await auth.socketHost(Date.now(), mine.sid, `agent:session-${index}`)).toEqual({
        state: "ok",
      });

    const registration = await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) =>
      state.storage.get<{ hosts: string[] }>(`auth:sockets:${mine.sid}`),
    );

    expect(registration?.hosts).toHaveLength(64);
    expect(registration?.hosts[0]).toBe("agent:session-36");
    expect(registration?.hosts.at(-1)).toBe("agent:session-99");

    const closed: string[] = [];

    socketCloseForTests(async (host) => {
      closed.push(host);
    });

    try {
      expect((await revokeDevice(mine.sid)).status).toBe(200);
    } finally {
      socketCloseForTests();
    }

    // The sixty-four still in the registration are asked at once; the evicted thirty-six are not
    // (their sockets stop at their next frame instead, which is the bound's cost).
    expect(closed).toHaveLength(64);
    expect(closed).toContain("agent:session-36");
    expect(closed).not.toContain("agent:session-35");
  });

  it("never evicts a host whose close is still owed", async () => {
    const mine = await signIn();
    const auth = env.AUTH.getByName("auth");
    const now = Date.now();

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      await state.storage.put(`auth:sockets:${mine.sid}`, {
        hosts: ["agent:old"],
        until: now + 86_400_000,
        pending: ["agent:old"],
        attempts: 1,
        nextAt: now + 30_000,
      });
    });

    for (let index = 0; index < 100; index += 1)
      await auth.socketHost(Date.now(), mine.sid, `agent:session-${index}`);

    const registration = await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) =>
      state.storage.get<{ hosts: string[]; pending: string[] }>(`auth:sockets:${mine.sid}`),
    );

    expect(registration?.hosts).toHaveLength(64);
    expect(registration?.hosts).toContain("agent:old");
    expect(registration?.hosts).not.toContain("agent:session-36");
    expect(registration?.pending).toEqual(["agent:old"]);
  });

  it("reads without writing on a re-check, and moves a host only on an upgrade", async () => {
    const mine = await signIn();
    const auth = env.AUTH.getByName("auth");

    await auth.socketHost(Date.now(), mine.sid, "agent:owner", "upgrade");
    await auth.socketHost(Date.now(), mine.sid, "agent:session-1", "upgrade");

    let transactionWrites = 0;
    let plainWrites = () => 0;

    await runInDurableObject(auth, (_, state) => {
      const put = vi.spyOn(state.storage, "put");
      const transaction = state.storage.transaction.bind(state.storage);

      vi.spyOn(state.storage, "transaction").mockImplementation((callback) =>
        transaction(async (tx) => {
          const write = vi.spyOn(tx, "put");
          const result = await callback(tx);

          transactionWrites += write.mock.calls.length;
          write.mockRestore();

          return result;
        }),
      );
      plainWrites = () => put.mock.calls.length;
    });

    const writes = () => plainWrites() + transactionWrites;

    // The send-time re-check of the oldest host: the frame path does not write.
    expect(await auth.socketHost(Date.now(), mine.sid, "agent:owner", "recheck")).toEqual({
      state: "ok",
    });
    expect(writes()).toBe(0);

    // The same host on an upgrade moves to the newest end, which is one write.
    expect(await auth.socketHost(Date.now(), mine.sid, "agent:owner", "upgrade")).toEqual({
      state: "ok",
    });
    expect(writes()).toBe(1);

    const registration = await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) =>
      state.storage.get<{ hosts: string[] }>(`auth:sockets:${mine.sid}`),
    );

    expect(registration?.hosts).toEqual(["agent:session-1", "agent:owner"]);

    // Already newest on an upgrade: nothing moved, so nothing was written.
    expect(await auth.socketHost(Date.now(), mine.sid, "agent:owner", "upgrade")).toEqual({
      state: "ok",
    });
    expect(writes()).toBe(1);
  });

  it("leaves a renewal record it cannot read where it is", async () => {
    await signIn();

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      await state.storage.put("auth:renewal:unreadable", { nonsense: true });
    });

    const start = Date.now();

    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(start + 2 * 60 * 60_000));
    await env.AUTH.getByName("auth").keyList(Date.now());
    vi.useRealTimers();

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      expect(await state.storage.get("auth:renewal:unreadable")).toEqual({ nonsense: true });
    });
  });

  it("answers a key list while the owner object is not answering at all", async () => {
    await signIn();

    const prune = vi.spyOn(Agent.prototype, "authPruneLegacy").mockImplementation(() => {
      return new Promise(() => {});
    });

    const start = Date.now();
    const answer = await env.AUTH.getByName("auth").keyList(Date.now());

    expect(answer.current).toBeTypeOf("string");
    expect(Date.now() - start).toBeLessThan(2_000);

    prune.mockRestore();
  });
});

describe("a revoked page and the log", () => {
  it("answers /api/auth with the revoked signal and clears the dead cookies", async () => {
    const mine = await signIn();
    const other = await signInBrowser("second-browser");

    expect((await revokeDevice(other.sid)).status).toBe(200);

    void mine;

    // The isolate's list is a window old, so this request is the one that learns of it.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now() + 61_000));

    const answer = await SELF.fetch(`${worker}/api/auth`, { headers: { Cookie: other.cookie } });

    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({
      user: null,
      sid: null,
      error: "Signed out on another device",
      code: "session_revoked",
      ownerClaimed: expect.any(Boolean),
      build: expect.anything(),
    });
    expect(answer.headers.getSetCookie()).toEqual(cleared);
  });

  it("never writes a sid, a token or a hash to a log", async () => {
    const lines: string[] = [];

    const record = (...args: unknown[]) =>
      lines.push(
        args
          .map((value) => (Schema.is(Schema.String)(value) ? value : JSON.stringify(value)))
          .join(" "),
      );

    for (const name of ["log", "info", "warn", "error", "debug"] as const)
      vi.spyOn(console, name).mockImplementation(record);

    const mine = await signIn();
    const other = await signInBrowser("second-browser");

    // A close that fails logs (twice: once now, once from the retry), the devices routes log their
    // refusals, and the revoked page logs nothing at all.
    socketCloseForTests(async () => {
      throw new Error("the socket host did not answer");
    });

    try {
      expect(
        await env.AUTH.getByName("auth").socketHost(Date.now(), other.sid, "agent:owner"),
      ).toEqual({ state: "ok" });
      await revokeDevice(other.sid);

      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(Date.now() + 61_000));

      const registration = await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) =>
        state.storage.get<{ nextAt?: number }>(`auth:sockets:${other.sid}`),
      );

      vi.setSystemTime(new Date(registration?.nextAt ?? Date.now()));
      await env.AUTH.getByName("auth").retrySocketCloses(Date.now());
      vi.useRealTimers();

      await SELF.fetch(`${worker}/api/auth/devices`, { headers: { Cookie: other.cookie } });
    } finally {
      socketCloseForTests();
    }

    const forbidden = [mine.sid, other.sid, token, "second-browser", await sha256(token)];

    for (const line of lines) for (const value of forbidden) expect(line).not.toContain(value);

    expect(lines.some((line) => line.includes("auth_socket_close_failed"))).toBe(true);
  });
});

describe("signing out everywhere at scale", () => {
  it("revokes five hundred sign-ins in one pass", async () => {
    const mine = await signIn();
    const start = Date.now();

    // Five hundred signed-in browsers: no cap on how many a dolly can have.
    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      for (let chunk = 0; chunk < 5; chunk += 1) {
        const records: Record<
          string,
          { signInId: string; ownerId: number; expires: number; createdAt: number }
        > = {};

        for (let index = 0; index < 100; index += 1) {
          const sid = `s${String(chunk * 100 + index).padStart(21, "0")}`;

          records[`auth:renewal:bulk-${chunk}-${index}`] = {
            signInId: sid,
            ownerId: 1,
            expires: start + 86_400_000,
            createdAt: start,
          };
        }

        await state.storage.put(records);
      }
    });

    const before = Date.now();
    const answer = await revokeEveryDevice();
    const elapsed = Date.now() - before;

    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ ok: true });

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      expect((await state.storage.list({ prefix: "auth:renewal:" })).size).toBe(0);
      expect((await state.storage.list({ prefix: "auth:revoked-sid:" })).size).toBe(501);
      expect((await state.storage.list({ prefix: "auth:revoked:" })).size).toBe(501);
    });

    // Measured here rather than assumed: one transaction over every record, plus one sid marker.
    console.log(JSON.stringify({ event: "revoke_all_500", milliseconds: elapsed }));

    expect(elapsed).toBeLessThan(10_000);
    void mine;
  });
});

describe("sockets accepted before a build enforced sign-in", () => {
  /** One untagged socket in the owner's own state: an upgrade an older Worker forwarded. */
  const untagged = async (guard: (state: DurableObjectState) => SignInGuard) =>
    runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      const { 0: client, 1: server } = new WebSocketPair();

      state.acceptWebSocket(server);
      client.accept();

      const frames: string[] = [];
      const closed: { code: number; reason: string }[] = [];

      client.addEventListener("message", (event) => frames.push(String(event.data)));
      client.addEventListener("close", (event) =>
        closed.push({ code: event.code, reason: event.reason }),
      );

      guard(state).send([server], '{"type":"sessions"}', { frame: true });

      await new Promise((resolve) => setTimeout(resolve, 100));

      return { frames, closed };
    });

  it("closes an untagged socket at its next frame, without delivering the frame", async () => {
    const result = await untagged((state) => new SignInGuard(state, env, "agent"));

    expect(result.frames).toEqual([]);
    expect(result.closed).toEqual([{ code: 1001, reason: "Sign-in check failed" }]);
  });

  it("leaves dev-seed mode alone, where there is no sign-in to enforce", async () => {
    const result = await untagged(
      (state) =>
        new SignInGuard(
          state,
          { ...env, ACCESS_LOCAL_DEV: "true", DEV_SIGNED_IN: "true" },
          "agent",
        ),
    );

    expect(result.frames).toEqual(['{"type":"sessions"}']);
    expect(result.closed).toEqual([]);
  });

  it("serves an attachment an older build wrote, `acceptedAt` and all", async () => {
    const mine = await signIn();

    const result = await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      const { 0: client, 1: server } = new WebSocketPair();

      state.acceptWebSocket(server, [sidTag(mine.sid)]);
      // The shape the build before this one stored: `acceptedAt` beside `checkedAt`.
      server.serializeAttachment({
        sid: mine.sid,
        checkedAt: Date.now(),
        acceptedAt: Date.now() - 1_000,
      });
      client.accept();

      const frames: string[] = [];
      const closed: { code: number }[] = [];

      client.addEventListener("message", (event) => frames.push(String(event.data)));
      client.addEventListener("close", (event) => closed.push({ code: event.code }));

      new SignInGuard(state, env, "agent").send([server], '{"type":"sessions"}');

      await new Promise((resolve) => setTimeout(resolve, 100));

      return { frames, closed };
    });

    expect(result.frames).toEqual(['{"type":"sessions"}']);
    expect(result.closed).toEqual([]);
  });

  it("knows seeded mode by the same predicate the seed itself uses", async () => {
    // `devSignedIn` requires both bindings, and both are the string "true"; the launcher's `1` is
    // not what the Worker reads.
    // SAFETY: `signInInForce` reads only these two bindings, and neither is set here.
    expect(signInInForce({} as Env)).toBe(true);
    // SAFETY: the same, with one of the two set.
    expect(signInInForce({ ACCESS_LOCAL_DEV: "true" } as Env)).toBe(true);
    // SAFETY: the same, with the other.
    expect(signInInForce({ DEV_SIGNED_IN: "true" } as Env)).toBe(true);
    // SAFETY: both, exactly as `test/worker/vite.config.ts` sets them for the seed.
    expect(signInInForce({ ACCESS_LOCAL_DEV: "true", DEV_SIGNED_IN: "true" } as Env)).toBe(false);
  });

  it("closes a dev-seed socket at its next frame where sign-in is in force", async () => {
    // The mark is trusted only under the seed's own bindings (or a test binding): with the test
    // binding off, a seeded attachment buys nothing and the socket is closed, not served.
    const result = await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      const { 0: client, 1: server } = new WebSocketPair();

      state.acceptWebSocket(server);
      server.serializeAttachment({ devSeed: true });
      client.accept();

      const frames: string[] = [];
      const closed: { code: number }[] = [];

      client.addEventListener("message", (event) => frames.push(String(event.data)));
      client.addEventListener("close", (event) => closed.push({ code: event.code }));

      new SignInGuard(state, { ...env, DOLLY_TEST: "0" }, "agent").send(
        [server],
        '{"type":"sessions"}',
      );

      await new Promise((resolve) => setTimeout(resolve, 100));

      return { frames, closed };
    });

    expect(result.frames).toEqual([]);
    expect(result.closed).toEqual([{ code: 1001 }]);
    // SAFETY: `seededMarkerTrusted` reads only `ACCESS_LOCAL_DEV`, `DEV_SIGNED_IN` and `DOLLY_TEST`.
    expect(seededMarkerTrusted({ ...env, DOLLY_TEST: "0" } as Env)).toBe(false);
  });

  it("exempts only the socket that carries the mark, not its untagged neighbours", async () => {
    const result = await runInDurableObject(env.AGENT.getByName("owner"), async (_, state) => {
      const first = new WebSocketPair();
      const second = new WebSocketPair();

      state.acceptWebSocket(first[1]);
      first[1].serializeAttachment({ devSeed: true });
      state.acceptWebSocket(second[1]);
      second[1].serializeAttachment({});

      first[0].accept();
      second[0].accept();

      const frames = { seeded: new Array<string>(), plain: new Array<string>() };
      const closed = { seeded: new Array<number>(), plain: new Array<number>() };

      first[0].addEventListener("message", (event) => frames.seeded.push(String(event.data)));
      first[0].addEventListener("close", (event) => closed.seeded.push(event.code));
      second[0].addEventListener("message", (event) => frames.plain.push(String(event.data)));
      second[0].addEventListener("close", (event) => closed.plain.push(event.code));

      new SignInGuard(state, env, "agent").send([first[1], second[1]], '{"type":"sessions"}');

      await new Promise((resolve) => setTimeout(resolve, 100));

      return { frames, closed };
    });

    // Under the test binding the seeded socket is served; the one beside it is closed.
    expect(result.frames.seeded).toEqual(['{"type":"sessions"}']);
    expect(result.frames.plain).toEqual([]);
    expect(result.closed).toEqual({ seeded: [], plain: [1001] });
  });

  it("refuses an upgrade that carries no sign-in wherever sign-in is in force", async () => {
    // SAFETY: `untaggedRefusal` reads `DEV_SIGNED_IN` and nothing else.
    const production = {} as Env;

    expect(untaggedRefusal(production, undefined)?.status).toBe(503);
    // SAFETY: `untaggedRefusal` reads `ACCESS_LOCAL_DEV` and `DEV_SIGNED_IN`, both set here.
    const seeded = { ACCESS_LOCAL_DEV: "true", DEV_SIGNED_IN: "true" } as Env;

    expect(untaggedRefusal(seeded, undefined)).toBeUndefined();
    expect(untaggedRefusal(production, "s".repeat(22))).toBeUndefined();
    expect(untaggedRefusal(seeded, "s".repeat(22))).toBeUndefined();
  });
});

describe("a registration that names someone else's record", () => {
  it("refuses a re-check whose record belongs to a different sid", async () => {
    const first = await signIn();
    const hash = await sha256(token);

    // The same token registered again: a replayed exchange replaces the record, and its sid is a
    // new one. The older registration still points at that key.
    const second = await env.AUTH.getByName("auth").register(Date.now(), {
      token,
      ownerId: 1,
      login: "octocat",
    });

    expect(second.state).toBe("ok");

    if (second.state !== "ok") throw new Error("the second sign-in was refused");

    expect(second.sid).not.toBe(first.sid);

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      await state.storage.put(`auth:sockets:${first.sid}`, {
        hosts: ["agent:owner"],
        until: Date.now() + 86_400_000,
        record: `auth:renewal:${hash}`,
      });
    });

    // The record is live, but it is not this sid's: the frame must not reach that browser.
    expect(
      await env.AUTH.getByName("auth").socketHost(Date.now(), first.sid, "agent:owner", "recheck"),
    ).toEqual({ state: "refused" });
    expect(
      await env.AUTH.getByName("auth").socketHost(Date.now(), second.sid, "agent:owner", "recheck"),
    ).toEqual({ state: "ok" });
  });
});

describe("the cost of a send-time check", () => {
  it("reads a fixed number of records and writes nothing, once the registration names its record", async () => {
    const mine = await signIn();
    const auth = env.AUTH.getByName("auth");

    await auth.socketHost(Date.now(), mine.sid, "agent:owner", "upgrade");

    let counted: (() => { reads: number; lists: number; writes: number }) | undefined;

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      const get = vi.spyOn(state.storage, "get");
      const list = vi.spyOn(state.storage, "list");
      const put = vi.spyOn(state.storage, "put");

      counted = () => ({
        reads: get.mock.calls.length,
        lists: list.mock.calls.length,
        writes: put.mock.calls.length,
      });
    });

    expect(await auth.socketHost(Date.now(), mine.sid, "agent:owner", "recheck")).toEqual({
      state: "ok",
    });

    // The revoked-sid marker, the registration, the record it names, and that record's tombstone.
    expect(counted?.()).toEqual({ reads: 4, lists: 0, writes: 0 });
  });

  it("pays one scan for a registration written before the field existed, and still no write", async () => {
    const mine = await signIn();
    const auth = env.AUTH.getByName("auth");
    const hash = await sha256(token);

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      await state.storage.put(`auth:sockets:${mine.sid}`, {
        hosts: ["agent:owner"],
        until: Date.now() + 86_400_000,
      });
    });

    let counted: (() => { lists: number; writes: number }) | undefined;

    await runInDurableObject(env.AUTH.getByName("auth"), async (_, state) => {
      const list = vi.spyOn(state.storage, "list");
      const put = vi.spyOn(state.storage, "put");

      counted = () => ({ lists: list.mock.calls.length, writes: put.mock.calls.length });
    });

    expect(await auth.socketHost(Date.now(), mine.sid, "agent:owner", "recheck")).toEqual({
      state: "ok",
    });
    expect(counted?.()).toEqual({ lists: 1, writes: 0 });
    expect(hash).toBeTruthy();
  });

  it("answers a host name that addresses no object as a failure, not a refusal", async () => {
    const mine = await signIn();

    // `unavailable` is the 503 an upgrade gets: never `refused`, which is the 401 that clears a
    // browser's cookies and has the page say it was signed out somewhere else.
    expect(await checkSocketHost(env, mine.sid, "owner")).toBe("unavailable");
    expect(await checkSocketHost(env, mine.sid, "agent:owner")).toBe("ok");
    expect(await checkSocketHost(env, "s".repeat(22), "agent:owner")).toBe("refused");
  });
});
