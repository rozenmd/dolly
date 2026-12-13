import * as Schema from "effect/Schema";
import { test } from "vite-plus/test";
import { AUTH_DEVICES_PATH } from "../../src/auth-contract";
import { CdpConnection } from "./browser/cdp";
import { expect } from "./browser/expect";
import { Page } from "./browser/page";
import { startTestWorker } from "./browser/setup";

const BUILD_ID = /^[0-9a-z]{4,40}$/;

const AuthAnswer = Schema.Struct({
  build: Schema.optional(Schema.NullOr(Schema.String)),
  sid: Schema.optional(Schema.NullOr(Schema.String)),
  user: Schema.NullOr(Schema.Struct({ login: Schema.String })),
  error: Schema.optional(Schema.String),
  code: Schema.optional(Schema.String),
});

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

  const call = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(new URL(path, base), init);

    return {
      status: response.status,
      build: response.headers.get("X-Dolly-Build"),
      body: await response.text(),
    };
  };

  try {
    const auth = await call("/api/auth");

    expect(auth.status).toBe(200);

    const signedIn = decodeAuth(auth.body);

    if (auth.build === null) expect(signedIn.build).toBeNull();
    else {
      expect(auth.build).toMatch(BUILD_ID);
      expect(signedIn.build).toBe(auth.build);
    }

    expect(signedIn.sid).toBe("dev-seed");
    expect(signedIn.user).toEqual({ login: "octocat" });

    const devices = await call(AUTH_DEVICES_PATH);

    expect(devices.status).toBe(200);
    expect(decodeDevices(devices.body).devices).toEqual([]);

    const unknown = await call(`${AUTH_DEVICES_PATH}/${"z".repeat(22)}`, { method: "DELETE" });

    expect(unknown.status).toBe(404);

    const endpoint = process.env.BROWSER_WS_ENDPOINT;

    if (!endpoint) throw new Error("The browser suite did not provide a DevTools endpoint");

    connection = await CdpConnection.connect(endpoint, process.env.BROWSER_CDP_TOKEN);
    page = await Page.create(connection, process.env.E2E_PAGE_URL ?? base, base);
    await page.setViewportSize({ width: 1280, height: 900 });

    await page.goto("/settings/account");

    await expect(page.getByRole("heading", { name: "Browsers signed in" })).toBeVisible();
    await expect(page.getByText("No browsers are signed in.")).toBeVisible();
    await expect(page.getByText("Couldn't load your devices. Try again.")).toHaveCount(0);
    await expect(page.getByText("Not available on this version.")).toHaveCount(0);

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
      const auth = await call("/api/auth");

      expect(auth.status).toBe(200);

      const answer = decodeAuth(auth.body);

      expect(answer.user).toBeNull();
      expect(answer.sid).toBeNull();

      if (answer.build !== null) expect(answer.build).toMatch(BUILD_ID);

      expect(answer.code).toBeUndefined();

      const devices = await call(AUTH_DEVICES_PATH);

      expect(devices.status).toBe(401);
      expect(JSON.parse(devices.body)).toEqual({ error: "Sign in with GitHub" });

      const endpoint = process.env.BROWSER_WS_ENDPOINT;

      if (!endpoint) throw new Error("The browser suite did not provide a DevTools endpoint");

      connection = await CdpConnection.connect(endpoint, process.env.BROWSER_CDP_TOKEN);
      page = await Page.create(connection, process.env.E2E_PAGE_URL ?? base, base);
      await page.setViewportSize({ width: 1280, height: 900 });

      await page.goto("/");

      await expect(page.locator(".gate-card")).toBeVisible();
      await expect(
        page.getByRole("heading", { name: /^(Sign in to|Set up) dolly$/ }),
      ).toBeVisible();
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
