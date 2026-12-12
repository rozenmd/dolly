/**
 * Sign-in against the real test Worker: no route is intercepted, so `/api/auth`, the devices route
 * and its refusals are the Worker's own answers (src/index.ts, src/auth-routes.ts, src/auth.ts).
 *
 * The Worker runs with the local sign-in fixture (`DOLLY_DEV_SIGNED_IN`), which is a cookie-less
 * dev sign-in whose sid `"dev-seed"` has no renewal record: the device list really is empty, and
 * that empty answer is what the Account page must show — not the outage or the version state. The
 * shape of `/api/auth` (a build, and a sid that can be null) is the part this proves.
 *
 * The browser journeys in sign-in.spec.ts cover the populated list, the revoked 401 and a 4001
 * close against fixtures; this spec is the shape check against the server itself.
 */
import * as Schema from "effect/Schema";
import { test } from "vite-plus/test";
import { AUTH_DEVICES_PATH } from "../../src/auth-contract";
import { CdpConnection } from "./browser/cdp";
import { expect } from "./browser/expect";
import { Page } from "./browser/page";
import { startTestWorker } from "./browser/setup";

/** A build id: the short commit the Worker was built from (src/build.ts). */
const BUILD_ID = /^[0-9a-z]{4,40}$/;

/** `/api/auth`'s answer, as src/index.ts sends it: a build, and a sid that is null when signed out. */
const AuthAnswer = Schema.Struct({
  /** `null` when the build cannot name itself (src/build.ts); absent on an older server. */
  build: Schema.optional(Schema.NullOr(Schema.String)),
  sid: Schema.optional(Schema.NullOr(Schema.String)),
  user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  /** The revoked-sign-in answer's pair; a plain answer carries neither. */
  error: Schema.optional(Schema.String),
  code: Schema.optional(Schema.String),
});

/** `GET /api/auth/devices`, as src/auth-contract.ts names it. */
const DeviceList = Schema.Struct({
  devices: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      label: Schema.String,
      country: Schema.NullOr(Schema.String),
      createdAt: Schema.Number,
      lastUsedAt: Schema.Number,
      adopted: Schema.Boolean,
      current: Schema.Boolean,
    }),
  ),
});

const decodeAuth = Schema.decodeUnknownSync(Schema.fromJsonString(AuthAnswer));
const decodeDevices = Schema.decodeUnknownSync(Schema.fromJsonString(DeviceList));

test("the browser's sign-in reads the real Worker's answers", { timeout: 180_000 }, async () => {
  const previous = process.env.DOLLY_DEV_SIGNED_IN;
  let worker: Awaited<ReturnType<typeof startTestWorker>>;
  let connection: CdpConnection | undefined;
  let page: Page | undefined;

  process.env.DOLLY_DEV_SIGNED_IN = "1";

  try {
    worker = await startTestWorker();
  } finally {
    if (previous === undefined) delete process.env.DOLLY_DEV_SIGNED_IN;
    else process.env.DOLLY_DEV_SIGNED_IN = previous;
  }

  const base = worker.url;

  // Paths here are the Worker's own, `/api` included: the contract names the devices route that way.
  const call = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(new URL(path, base), init);

    return {
      status: response.status,
      build: response.headers.get("X-Dolly-Build"),
      body: await response.text(),
    };
  };

  try {
    // `/api/auth`: the build the page starts from, and this sign-in's sid.
    const auth = await call("/api/auth");

    expect(auth.status).toBe(200);

    const signedIn = decodeAuth(auth.body);

    // The header every answer carries and the id in the answer agree. A build that cannot name
    // itself sends neither (src/build.ts), which is the only case with no id to check.
    if (auth.build === null) expect(signedIn.build).toBeNull();
    else {
      expect(auth.build).toMatch(BUILD_ID);
      expect(signedIn.build).toBe(auth.build);
    }

    expect(signedIn.sid).toBe("dev-seed");
    expect(signedIn.user).toEqual({ login: "octocat" });

    // The devices route answers the contract's shape, with no interception behind it.
    const devices = await call(AUTH_DEVICES_PATH);

    expect(devices.status).toBe(200);
    expect(decodeDevices(devices.body).devices).toEqual([]);

    // An id that is not a sid names no sign-in this object can hold: 404, not an outage.
    const unknown = await call(`${AUTH_DEVICES_PATH}/${"z".repeat(22)}`, { method: "DELETE" });

    expect(unknown.status).toBe(404);

    const endpoint = process.env.BROWSER_WS_ENDPOINT;

    if (!endpoint) throw new Error("The browser suite did not provide a DevTools endpoint");

    connection = await CdpConnection.connect(endpoint, process.env.BROWSER_CDP_TOKEN);
    page = await Page.create(connection, process.env.E2E_PAGE_URL ?? base, base);
    await page.setViewportSize({ width: 1280, height: 900 });

    await page.goto("/settings/account", { waitUntil: "networkidle" });

    // The real answer is an empty list: that is a list with no browsers, not an outage and not an
    // older server, so neither the retry row nor the version note may show.
    await expect(page.getByRole("heading", { name: "Browsers signed in" })).toBeVisible();
    await expect(page.getByText("No browsers are signed in.")).toBeVisible();
    await expect(page.getByText("Couldn't load your devices. Try again.")).toHaveCount(0);
    await expect(page.getByText("Not available on this version.")).toHaveCount(0);

    // A build this page has seen from its own first answers is its baseline: no reload prompt.
    await expect(page.locator(".auth-banner")).toHaveCount(0);
  } finally {
    await page?.close();
    connection?.close();
    await worker.stop();
  }
});

test(
  "a signed-out browser reads the real Worker's answer and its code-less 401",
  { timeout: 180_000 },
  async () => {
    const previous = process.env.DOLLY_DEV_SIGNED_IN;
    let worker: Awaited<ReturnType<typeof startTestWorker>>;
    let connection: CdpConnection | undefined;
    let page: Page | undefined;

    // No local sign-in fixture: this is the Worker as a browser without a sign-in meets it.
    delete process.env.DOLLY_DEV_SIGNED_IN;

    try {
      worker = await startTestWorker();
    } finally {
      if (previous === undefined) delete process.env.DOLLY_DEV_SIGNED_IN;
      else process.env.DOLLY_DEV_SIGNED_IN = previous;
    }

    const base = worker.url;

    const call = async (path: string, init: RequestInit = {}) => {
      const response = await fetch(new URL(path, base), init);

      return { status: response.status, body: await response.text() };
    };

    try {
      // Signed out, the answer still names the build, and the sid is null: the page has to parse
      // that, or its own gate would read as an unreachable server.
      const auth = await call("/api/auth");

      expect(auth.status).toBe(200);

      const answer = decodeAuth(auth.body);

      expect(answer.user).toBeNull();
      expect(answer.sid).toBeNull();

      // A server that cannot name its build answers null rather than a stamp (src/build.ts).
      if (answer.build !== null) expect(answer.build).toMatch(BUILD_ID);

      // A plain sign-out: no reason, so the gate stays plain.
      expect(answer.code).toBeUndefined();

      // The devices route refuses a request with no sign-in, and without the revoked code: today's
      // refusal, not a sign-out elsewhere.
      const devices = await call(AUTH_DEVICES_PATH);

      expect(devices.status).toBe(401);
      expect(JSON.parse(devices.body)).toEqual({ error: "Sign in with GitHub" });

      const endpoint = process.env.BROWSER_WS_ENDPOINT;

      if (!endpoint) throw new Error("The browser suite did not provide a DevTools endpoint");

      connection = await CdpConnection.connect(endpoint, process.env.BROWSER_CDP_TOKEN);
      page = await Page.create(connection, process.env.E2E_PAGE_URL ?? base, base);
      await page.setViewportSize({ width: 1280, height: 900 });

      await page.goto("/", { waitUntil: "networkidle" });

      // The gate — set up or sign in, depending on this fresh store — and not "Can't reach dolly":
      // the null sid parsed, and nothing was revoked elsewhere.
      await expect(page.locator(".gate-card")).toBeVisible();
      await expect(page.getByText("Can't reach dolly")).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Try again" })).toHaveCount(0);
      await expect(page.locator(".auth-banner")).toHaveCount(0);
    } finally {
      await page?.close();
      connection?.close();
      await worker.stop();
    }
  },
);
