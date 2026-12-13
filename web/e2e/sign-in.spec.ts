import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "./browser";
import { sleep } from "./browser/page";

const screens = process.env.E2E_SCREENS === "1";
const dir = join(import.meta.dirname, "../test-results/sign-in-screens");

const github = {
  connected: true,
  owner: "octocat",
  appSlug: "dolly-test",
  installUrl: "https://github.com/apps/dolly-test/installations/new",
  settingsUrl: "https://github.com/settings/apps/dolly-test",
  ingress: null,
  senders: ["octocat"],
};

const SID = "currentbrowserid000022";
const OTHER = "otherbrowserid00000002";
const PHONE = "thirdbrowserid00000003";

const builds = "a1b2c3d";

type Device = {
  id: string;
  label: string;
  country: string | null;
  createdAt: number;
  lastUsedAt: number;
  adopted: boolean;
  current: boolean;
};

const LONG_LABEL =
  "Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0 on Linux";

function browsers(now: number): Device[] {
  return [
    {
      id: SID,
      label: "Chrome on macOS",
      country: "GB",
      createdAt: Date.parse("2026-03-12T09:00:00Z"),
      lastUsedAt: now - 60_000,
      adopted: false,
      current: true,
    },
    {
      id: OTHER,
      label: "Firefox on macOS",
      country: "IE",
      createdAt: Date.parse("2026-02-20T09:00:00Z"),
      lastUsedAt: now - 10 * 60_000,
      adopted: false,
      current: false,
    },
    {
      id: PHONE,
      label: "Safari on iPhone",
      country: null,
      createdAt: Date.parse("2026-01-05T09:00:00Z"),
      lastUsedAt: now - 3 * 86_400_000,
      adopted: true,
      current: false,
    },
  ];
}

type Server = {
  devices: Device[];
  signedIn: boolean;
  build: string | null;
  sid: boolean;
  devicesStatus: number | null;
  revoked: boolean;
  revokedAnswer: boolean;
  authCalls: number;
  listStatus: number | null;
  listRevoked: boolean;
  held: Promise<void> | null;
  devicesHold: Promise<void> | null;
  signOutStatus: number | null;
  everywhereStatus: number | null;
  signedOut: string[];
  lists: number;
};

let state: Server;
let feeds: { send(message: string): void; close(options?: { code?: number }): void }[] = [];

function reset(): void {
  state = {
    devices: browsers(Date.now()),
    signedIn: true,
    build: builds,
    sid: true,
    devicesStatus: null,
    revoked: false,
    revokedAnswer: false,
    authCalls: 0,
    listStatus: null,
    listRevoked: false,
    held: null,
    devicesHold: null,
    signOutStatus: null,
    everywhereStatus: null,
    signedOut: [],
    lists: 0,
  };
  feeds = [];
}

const buildHeader = (): Record<string, string> =>
  state.build ? { "X-Dolly-Build": state.build } : {};

type AuthAnswer = {
  github: typeof github;
  ownerClaimed: boolean;
  user: { login: string } | null;
  sid?: string | null;
  build?: string;
};

const auth = () => {
  const answer: AuthAnswer = {
    github,
    ownerClaimed: true,
    user: state.signedIn ? { login: "octocat" } : null,
    sid: state.sid && state.signedIn ? SID : null,
  };

  if (state.build) answer.build = state.build;

  return answer;
};

async function routes(page: Page) {
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();
    const headers = buildHeader();

    if (path === "/api/auth") {
      state.authCalls += 1;

      if (state.revokedAnswer)
        return route.fulfill({
          json: {
            ...auth(),
            user: null,
            sid: null,
            error: "Signed out on another device",
            code: "session_revoked",
          },
          headers,
        });

      if (state.revoked)
        return route.fulfill({
          status: 401,
          json: { error: "Signed out on another device", code: "session_revoked" },
          headers,
        });

      return route.fulfill({ json: auth(), headers });
    }

    if (path === "/api/auth/devices" && method === "GET") {
      await state.devicesHold;
      state.devicesHold = null;

      if (state.devicesStatus !== null)
        return route.fulfill({
          status: state.devicesStatus,
          json: { error: "Unavailable" },
          headers,
        });

      return route.fulfill({ json: { devices: state.devices }, headers });
    }

    if (path === "/api/auth/devices" && method === "DELETE") {
      if (state.everywhereStatus !== null)
        return route.fulfill({ status: state.everywhereStatus, json: { error: "Unavailable" } });

      await state.held;
      state.held = null;
      state.signedOut.push("everywhere");
      state.devices = [];
      state.signedIn = false;

      return route.fulfill({ json: { ok: true }, headers });
    }

    const one = /^\/api\/auth\/devices\/([^/]+)$/.exec(path);

    if (one && method === "DELETE") {
      if (state.signOutStatus !== null)
        return route.fulfill({ status: state.signOutStatus, json: { error: "Unavailable" } });

      await state.held;
      state.held = null;

      const id = decodeURIComponent(one[1]);
      const held = state.devices.find((device) => device.id === id);

      if (!held) return route.fulfill({ status: 404, json: { error: "Unknown device" }, headers });

      state.devices = state.devices.filter((device) => device.id !== id);
      state.signedOut.push(id);

      return route.fulfill({ json: { ok: true }, headers });
    }

    if (path === "/api/sessions") {
      state.lists += 1;

      if (state.listStatus !== null)
        return route.fulfill({
          status: state.listStatus,
          json: state.listRevoked
            ? { error: "Signed out on another device", code: "session_revoked" }
            : { error: "Sign in to dolly." },
          headers,
        });

      return route.fulfill({
        json: [
          {
            id: "fix",
            title: "Fix the flaky test",
            model: "gpt-6-luna",
            repository: "octocat/project",
            updatedAt: Date.now() - 60_000,
            archived: false,
          },
        ],
        headers,
      });
    }

    if (path === "/api/settings/chief" && method === "GET")
      return route.fulfill({ json: { name: "Ada" }, headers });

    if (path === "/api/settings/projects" && method === "GET")
      return route.fulfill({ json: { enabled: false }, headers });

    if (path === "/api/settings/preferences")
      return route.fulfill({ json: { chiefWorkspacesOpen: false, busySend: "steer" }, headers });

    if (path === "/api/settings/model")
      return route.fulfill({
        json: {
          model: null,
          effective: "gpt-6-luna",
          thinkingLevel: "medium",
          speed: "standard",
          autoFallback: false,
          ultrafastAvailable: false,
          usable: true,
          fallback: { model: null, thinkingLevel: null, speed: null, usable: true },
        },
        headers,
      });

    if (path === "/api/auth/chatgpt")
      return route.fulfill({ json: { state: "connected" }, headers });

    if (path === "/api/auth/anthropic")
      return route.fulfill({ json: { connected: false }, headers });

    if (path === "/api/auth/opencode-go")
      return route.fulfill({ json: { connected: false }, headers });

    if (path === "/api/projects") return route.fulfill({ json: { projects: [] }, headers });

    if (path === "/api/integrations/github/onboarding")
      return route.fulfill({
        json: {
          accounts: ["octocat"],
          installations: [],
          enrolled: 0,
          missingPermissions: [],
          missingEvents: [],
        },
        headers,
      });

    return route.fulfill({ status: 404, json: { error: "unexpected" }, headers });
  });

  await page.routeWebSocket("**/api/events", (socket) => {
    feeds.push(socket);
  });
  await page.routeWebSocket("**/api/sessions/*/events", (socket) =>
    socket.send(JSON.stringify({ entries: [], docs: {} })),
  );
}

async function shell(page: Page) {
  await expect(page.locator(".app-shell")).toBeVisible();
  await expect(page.locator(".gate")).toHaveCount(0);
  await expect.poll(() => feeds.length).toBe(1);
}

test.beforeEach(async ({ page }) => {
  reset();
  await routes(page);
});

async function top(page: Page) {
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    document.querySelector(".settings-main")?.scrollTo(0, 0);
  });
}

async function frames(page: Page, name: string, region: string, focus?: string) {
  if (!screens) return;

  const place = async () => {
    if (!focus) return top(page);

    await page.locator(focus).evaluate((element) => element.scrollIntoView({ block: "center" }));
    await page.afterPaint();
  };

  await mkdir(dir, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await place();
  await page.afterPaint();
  await page.screenshot({ path: join(dir, `${name}-after-1440.png`) });
  await page.setViewportSize({ width: 1280, height: 900 });
  await place();
  await page.afterPaint();
  await crop(page, region, `${name}-after-1280-2x`);
  await page.setViewportSize({ width: 390, height: 844 });
  await place();
  await page.afterPaint();
  await page.screenshot({ path: join(dir, `${name}-after-390.png`) });
  await measure(page, `${name}-after-390`, region);
  await crop(page, region, `${name}-after-390-2x`);
  await page.setViewportSize({ width: 1280, height: 900 });
}

async function crop(page: Page, selector: string, name: string) {
  const box = await page.locator(selector).evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const x = Math.max(0, rect.x);
    const y = Math.max(0, rect.y);

    return {
      x: x + window.scrollX,
      y: y + window.scrollY,
      width: Math.min(rect.width - (x - rect.x), window.innerWidth - x),
      height: Math.min(rect.height - (y - rect.y), window.innerHeight - y),
    };
  });

  if (box.width < 1 || box.height < 1) throw new Error(`${name}: ${selector} has no box`);

  const { data } = await page.session.send("Page.captureScreenshot", {
    format: "png",
    clip: { ...box, scale: 2 },
  });

  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${name}.png`), Buffer.from(data, "base64"));
}

async function boxes(page: Page, within: string) {
  return page.evaluate((scope: string) => {
    const root = document.querySelector(scope);

    if (!root) return [];

    return Array.from(root.querySelectorAll("button, input, select, textarea, [role=button]"))
      .map((node) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);

        const shown =
          rect.width > 0 &&
          rect.height > 0 &&
          style.visibility !== "hidden" &&
          style.display !== "none" &&
          rect.bottom > 0 &&
          rect.right > 0;

        if (!shown) return null;

        return {
          label:
            node.getAttribute("aria-label") ||
            (node.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 32) ||
            node.tagName.toLowerCase(),
          width: Math.round(rect.width * 10) / 10,
          height: Math.round(rect.height * 10) / 10,
        };
      })
      .filter((box): box is { label: string; width: number; height: number } => box !== null);
  }, within);
}

async function measure(page: Page, name: string, within: string) {
  const controls = await boxes(page, within);

  await mkdir(dir, { recursive: true });
  await appendFile(`${dir}/heights.jsonl`, `${JSON.stringify({ name, controls })}\n`);
  console.log(
    `MEASURED ${name}: ${controls.map((control) => `${control.label} ${control.width}x${control.height}`).join(" | ")}`,
  );

  const short = controls.filter((control) => control.height < 44);

  if (short.length > 0)
    console.log(
      `UNDER44 ${name}: ${short.map((control) => `${control.label} ${control.height}`).join(", ")}`,
    );
}

async function account(page: Page) {
  await page.goto("/settings/account");
  await expect(page.getByRole("heading", { name: "Account" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Browsers signed in" })).toBeVisible();
  await expect(page.locator(".device-row")).toHaveCount(3);
}

test("lists the browsers signed in, marks this one, and signs another out", async ({ page }) => {
  await account(page);

  await expect(page.getByText("This browser")).toBeVisible();
  await expect(page.getByText("Chrome on macOS")).toBeVisible();
  await expect(
    page.getByText("Signed in 20 Feb 2026 · Last used 10 minutes ago · Ireland"),
  ).toBeVisible();
  await expect(
    page.getByText("Signed in 5 Jan 2026 · Last used 3 days ago", { exact: false }),
  ).toBeVisible();
  const current = page.locator(".device-row").filter({ hasText: "This browser" });
  await expect(current.getByRole("button", { name: "Sign out" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign out", exact: true })).toHaveCount(3);
  await expect(page.locator(".device-row").getByRole("button", { name: "Sign out" })).toHaveCount(
    2,
  );

  await frames(page, "account", ".settings-section");

  let release = () => {};

  state.held = new Promise<void>((resolve) => {
    release = resolve;
  });

  const firefox = page.locator(".device-row").filter({ hasText: "Firefox on macOS" });
  await firefox.getByRole("button", { name: "Sign out" }).click();
  await expect(firefox.getByRole("button", { name: "Signing out…" })).toBeDisabled();
  await frames(page, "row-pending", ".settings-section");

  release();
  await expect(firefox).toHaveCount(0);
  await expect(page.locator(".device-row")).toHaveCount(2);
  expect(state.signedOut).toEqual([OTHER]);
});

test("signs out everywhere only after the inline confirmation", async ({ page }) => {
  await account(page);

  await page.getByRole("button", { name: "Sign out everywhere" }).click();
  await expect(page.getByText("Sign out of every browser, including this one?")).toBeVisible();
  await expect(page.locator("dialog[open]")).toHaveCount(0);
  await frames(page, "confirm", ".settings-section");

  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByText("Sign out of every browser, including this one?")).toHaveCount(0);
  expect(state.signedOut).toEqual([]);

  await page.getByRole("button", { name: "Sign out everywhere" }).click();
  await page
    .locator(".device-confirm")
    .getByRole("button", { name: "Sign out everywhere" })
    .click();

  await expect(page.getByRole("heading", { name: "Sign in to dolly" })).toBeVisible();
  expect(state.signedOut).toEqual(["everywhere"]);
});

test("devices still on their way show a status and two skeleton rows", async ({ page }) => {
  let release = () => {};

  state.devicesHold = new Promise<void>((resolve) => {
    release = resolve;
  });

  await page.goto("/settings/account");
  await expect(page.getByRole("heading", { name: "Browsers signed in" })).toBeVisible();
  await expect(page.getByRole("status")).toContainText("Loading devices…");
  await expect(page.locator(".device-skeleton .connection-row")).toHaveCount(2);
  await expect(page.locator(".device-row")).toHaveCount(0);

  await frames(page, "devices-loading", ".settings-section");

  release();
  await expect(page.locator(".device-row")).toHaveCount(3);
  await expect(page.locator(".device-skeleton")).toHaveCount(0);
});

test("an empty list says no browser is signed in, not that none could be read", async ({
  page,
}) => {
  state.devices = [];

  await page.goto("/settings/account");
  await expect(page.getByRole("heading", { name: "Browsers signed in" })).toBeVisible();
  await expect(page.getByText("No browsers are signed in.")).toBeVisible();
  await expect(page.getByText("Couldn't load your devices. Try again.")).toHaveCount(0);
  await frames(page, "devices-empty", ".settings-section");
});

test("a row that cannot be signed out says so, and offers the action again", async ({ page }) => {
  state.signOutStatus = 500;

  await account(page);

  const firefox = page.locator(".device-row").filter({ hasText: "Firefox on macOS" });

  await firefox.getByRole("button", { name: "Sign out" }).click();
  await expect(firefox.getByRole("alert")).toContainText("Could not sign out that device.");
  await expect(firefox).toHaveCount(1);
  await expect(firefox.getByRole("button", { name: "Sign out" })).not.toBeDisabled();
  await frames(page, "row-failure", ".settings-section");

  state.signOutStatus = null;
  await firefox.getByRole("button", { name: "Sign out" }).click();
  await expect(firefox).toHaveCount(0);
  expect(state.signedOut).toEqual([OTHER]);
});

test("a refused sign-out everywhere keeps its confirmation and its message", async ({ page }) => {
  state.everywhereStatus = 500;

  await account(page);

  await page.getByRole("button", { name: "Sign out everywhere" }).click();
  await page
    .locator(".device-confirm")
    .getByRole("button", { name: "Sign out everywhere" })
    .click();

  await expect(page.locator(".device-confirm")).toHaveCount(1);
  await expect(page.locator(".device-confirm").getByRole("alert")).toContainText(
    "Could not sign out every browser.",
  );
  await expect(
    page.locator(".device-confirm").getByRole("button", { name: "Sign out everywhere" }),
  ).not.toBeDisabled();
  await frames(page, "everywhere-failure", ".settings-section");

  await page.setViewportSize({ width: 390, height: 844 });

  const rects = await page.evaluate(() => {
    const message = document.querySelector(".device-confirm .error-text")?.getBoundingClientRect();

    const action = Array.from(document.querySelectorAll(".device-confirm button")).map((node) => {
      const rect = node.getBoundingClientRect();

      return { width: Math.round(rect.width), height: Math.round(rect.height) };
    });

    return {
      overflow: document.documentElement.scrollWidth - window.innerWidth,
      message: message
        ? {
            width: Math.round(message.width),
            height: Math.round(message.height),
            bottom: Math.round(message.bottom),
          }
        : null,
      action,
    };
  });

  console.log(`RECTS everywhere-failure-390 ${JSON.stringify(rects)}`);

  expect(rects.overflow).toBeLessThanOrEqual(0);
  expect(rects.message?.width ?? 0).toBeGreaterThan(150);
  expect(rects.action.map((button) => button.height)).toEqual([44, 44]);
  expect(rects.action.every((button) => button.width > 200)).toBe(true);

  if (screens) {
    await page.locator(".device-confirm").evaluate((element) => {
      element.scrollIntoView({ block: "center" });
    });
    await page.afterPaint();
    await page.screenshot({ path: join(dir, "everywhere-failure-390-row.png") });
    await crop(page, ".device-confirm", "everywhere-failure-390-row-2x");
    await page.setViewportSize({ width: 1280, height: 900 });
  }

  state.everywhereStatus = null;
  await page
    .locator(".device-confirm")
    .getByRole("button", { name: "Sign out everywhere" })
    .click();
  await expect(page.getByRole("heading", { name: "Sign in to dolly" })).toBeVisible();
});

test("a long label and a long country wrap inside the row, at 390 and 320", async ({ page }) => {
  state.devices = [
    browsers(Date.now())[0],
    { ...browsers(Date.now())[1], label: LONG_LABEL, country: "AE" },
  ];

  await page.goto("/settings/account");
  await expect(page.locator(".device-row")).toHaveCount(2);

  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });

    const row = await page.evaluate(() => {
      const element = document.querySelector(".device-row:nth-child(2)");
      const label = element?.querySelector(".device-name");
      const detail = element?.querySelector(".muted");
      const button = element?.querySelector("button");

      if (!element || !label || !detail || !button) return null;

      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);

      const content = {
        left: box.left + parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft),
        right: box.right - parseFloat(style.borderRightWidth) - parseFloat(style.paddingRight),
      };

      function measureText(node: Element) {
        const { left, right, bottom } = node.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(node);
        const fragments = Array.from(range.getClientRects());

        return {
          box: { left, right },
          left: Math.min(...fragments.map((rect) => rect.left)),
          right: Math.max(...fragments.map((rect) => rect.right)),
          bottom,
          lines: new Set(fragments.map((rect) => rect.top)).size,
        };
      }

      const { top, height, width } = button.getBoundingClientRect();

      return {
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        content,
        label: measureText(label),
        detail: measureText(detail),
        button: { top, height, width },
      };
    });

    console.log(`RECTS long-label-${width} ${JSON.stringify(row)}`);

    if (!row)
      throw new Error("Expected a second device row with a label, detail and sign-out button");

    expect(row.overflow).toBeLessThanOrEqual(0);
    expect(Math.abs(row.label.box.left - row.content.left)).toBeLessThanOrEqual(0.5);
    expect(Math.abs(row.label.box.right - row.content.right)).toBeLessThanOrEqual(0.5);

    for (const text of [row.label, row.detail]) {
      expect(text.left).toBeGreaterThanOrEqual(row.content.left);
      expect(text.right).toBeLessThanOrEqual(row.content.right);
      expect(text.lines).toBeGreaterThan(1);
    }

    expect(row.button.top).toBeGreaterThanOrEqual(Math.max(row.label.bottom, row.detail.bottom));
    expect(row.button.height).toBeGreaterThanOrEqual(44);
    expect(Math.abs(row.button.width - (row.content.right - row.content.left))).toBeLessThanOrEqual(
      0.5,
    );
  }

  await frames(page, "long-label", ".settings-section", ".device-row:nth-child(2)");

  if (screens) {
    await page.setViewportSize({ width: 390, height: 1000 });
    await page.locator(".device-row:nth-child(2)").evaluate((element) => {
      element.scrollIntoView({ block: "center" });
    });
    await page.afterPaint();
    await page.screenshot({ path: join(dir, "long-label-row-390.png") });
    await crop(page, ".device-row:nth-child(2)", "long-label-row-390-2x");
    await page.setViewportSize({ width: 1280, height: 900 });
  }
});

test("an outage is an error to retry, never an empty list", async ({ page }) => {
  state.devicesStatus = 502;
  await page.goto("/settings/account");

  await expect(page.getByText("Couldn't load your devices. Try again.")).toBeVisible();
  await expect(page.locator(".device-row")).toHaveCount(0);
  await expect(page.getByText("No browsers are signed in.")).toHaveCount(0);

  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });

    const row = await page.evaluate(() => {
      const element = document.querySelector(".device-error");
      const message = element?.querySelector(".connection-label")?.getBoundingClientRect();
      const button = element?.querySelector("button")?.getBoundingClientRect();

      return {
        overflow: document.documentElement.scrollWidth - window.innerWidth,
        message: message
          ? {
              width: Math.round(message.width),
              height: Math.round(message.height),
              bottom: Math.round(message.bottom),
            }
          : null,
        button: button
          ? {
              width: Math.round(button.width),
              height: Math.round(button.height),
              top: Math.round(button.top),
            }
          : null,
      };
    });

    console.log(`RECTS devices-error-${width} ${JSON.stringify(row)}`);

    expect(row.overflow).toBeLessThanOrEqual(0);
    expect(row.message?.width ?? 0).toBeGreaterThan(width - 100);
    expect(row.message?.height ?? 0).toBeLessThan(60);
    expect(row.button?.top ?? 0).toBeGreaterThanOrEqual((row.message?.bottom ?? 0) - 1);
    expect(row.button?.width ?? 0).toBeGreaterThan(200);
    expect(row.button?.height ?? 0).toBeGreaterThanOrEqual(44);
  }

  await frames(page, "devices-error", ".settings-section");

  state.devicesStatus = null;
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.locator(".device-row")).toHaveCount(3);
});

test("an older server says the list is not available, and raises no banner", async ({ page }) => {
  state.build = null;
  state.sid = false;
  state.devicesStatus = 404;

  await page.goto("/settings/account");

  await expect(page.getByText("Not available on this version.")).toBeVisible();
  await frames(page, "unsupported", ".settings-section");

  await page.goto("/");
  await shell(page);
  await expect(page.locator(".auth-banner")).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Fix the flaky test", exact: true }),
  ).toBeVisible();
  await expect(page.locator(".auth-banner")).toHaveCount(0);
});

test("a revoked sign-in on a normal request is a 401 without a code, as today", async ({
  page,
}) => {
  await page.goto("/");
  await shell(page);

  state.listStatus = 401;
  feeds[0].send(JSON.stringify({ type: "sessions", version: 2 }));

  await expect(page.getByText("Sign in to dolly.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sign in to dolly" })).toHaveCount(0);
  await expect(page.locator(".auth-banner")).toHaveCount(0);
});

test("a socket closed 4001 reads /api/auth once and shows the gate and the notice", async ({
  page,
}) => {
  await page.goto("/");
  await shell(page);

  state.revoked = true;
  feeds[0].close({ code: 4001 });

  await expect(page.getByRole("heading", { name: "Sign in to dolly" })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText(
    "You were signed out on another device. Sign in again.",
  );
  await frames(page, "gate-signed-out", ".gate-card");

  await sleep(1_500);
  expect(feeds).toHaveLength(1);
});

test("a page loaded with a revoked sign-in shows the gate and the notice, not an outage", async ({
  page,
}) => {
  state.revoked = true;

  await page.goto("/");

  await expect(page.getByRole("heading", { name: "Sign in to dolly" })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText(
    "You were signed out on another device. Sign in again.",
  );
  await expect(page.getByText("Can't reach dolly")).toHaveCount(0);
  await frames(page, "gate-reload-revoked", ".gate-card");
});

test("a first answer that is already revoked shows the gate and the notice, and asks once", async ({
  page,
}) => {
  state.revokedAnswer = true;

  await page.goto("/");

  await expect(page.getByRole("heading", { name: "Sign in to dolly" })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText(
    "You were signed out on another device. Sign in again.",
  );
  await expect(page.getByText("Can't reach dolly")).toHaveCount(0);
  await expect(page.locator(".auth-banner")).toHaveCount(1);
  await frames(page, "gate-first-revoked", ".gate-card");

  await page.evaluate(() => {
    document.body.dataset.firstCallMarker = "kept";
  });
  await sleep(1_000);
  expect(state.authCalls).toBe(1);
  expect(await page.evaluate(() => document.body.dataset.firstCallMarker)).toBe("kept");
});

test("a signed-out answer with no code is the plain gate, as today", async ({ page }) => {
  state.signedIn = false;
  state.sid = false;
  state.build = null;

  await page.goto("/");

  await expect(page.getByRole("heading", { name: "Sign in to dolly" })).toBeVisible();
  await expect(page.locator(".auth-banner")).toHaveCount(0);
  await expect(page.getByText("You were signed out on another device. Sign in again.")).toHaveCount(
    0,
  );
  await expect(page.getByText("Can't reach dolly")).toHaveCount(0);
  expect(state.authCalls).toBe(1);
});

test("a deploy raises the reload prompt once, and never reloads the page itself", async ({
  page,
}) => {
  await page.route("**/api/sessions?scope=active", (route) => route.fulfill({ json: [] }));
  await page.route("**/api/integrations/github/onboarding", (route) =>
    route.fulfill({
      json: {
        accounts: [],
        installations: [],
        enrolled: 0,
        missingPermissions: [],
        missingEvents: [state.build],
      },
      headers: buildHeader(),
    }),
  );
  await page.goto("/");
  await shell(page);
  await page.getByRole("dialog", { name: "New session" }).press("Escape");
  const setup = page.getByRole("region", { name: "Get dolly ready" });
  await expect(setup.getByText(builds, { exact: true })).toBeVisible();

  const refresh = async (build: string) => {
    state.build = build;
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(setup.getByText(build, { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.body.dataset.bannerMarker)).toBe("kept");
  };

  await expect(page.locator(".auth-banner")).toHaveCount(0);

  await page.evaluate(() => {
    document.body.dataset.bannerMarker = "kept";
  });

  await refresh("f9e8d7c");

  await expect(page.getByRole("alert")).toContainText("Dolly was updated. Reload to continue.");
  await expect(page.getByRole("button", { name: "Reload" })).toBeVisible();

  const above = await page.evaluate(() => {
    const banner = document.querySelector(".auth-banner")?.getBoundingClientRect();
    const header = document.querySelector(".workspace-header")?.getBoundingClientRect();

    if (!banner || !header) return null;

    return { banner: { y: banner.y, height: banner.height }, header: { y: header.y } };
  });

  const bannerTop = above?.banner.y ?? -1;
  const headerTop = above?.header.y ?? -1;

  expect(bannerTop).toBe(0);
  expect(bannerTop).toBeLessThan(headerTop);
  await frames(page, "banner-update", ".app-frame");

  for (const build of ["a1b2c3d", "unknown", "f9e8d7c"]) {
    await refresh(build);
    await expect(page.locator(".auth-banner")).toHaveCount(1);
  }

  await sleep(500);
  await expect(page.locator(".auth-banner")).toHaveCount(1);
  expect(await page.evaluate(() => document.body.dataset.bannerMarker)).toBe("kept");
});

test("the phone stacks the rows and keeps every target 44 tall", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await account(page);

  const rows = await page.evaluate(() =>
    Array.from(document.querySelectorAll(".device-row")).map((row) => {
      const button = row.querySelector("button")?.getBoundingClientRect();
      const box = row.getBoundingClientRect();
      const style = getComputedStyle(row);

      return {
        row: Math.round(
          box.width - Number.parseFloat(style.paddingLeft) - Number.parseFloat(style.paddingRight),
        ),
        button: button ? Math.round(button.width) : 0,
        buttonHeight: button ? Math.round(button.height) : 0,
        top: button ? Math.round(button.top) : 0,
        labelBottom: Math.round(
          row.querySelector(".connection-label")?.getBoundingClientRect().bottom ?? 0,
        ),
      };
    }),
  );

  expect(rows).toHaveLength(3);

  for (const row of rows.filter((row) => row.button > 0)) {
    expect(row.buttonHeight).toBeGreaterThanOrEqual(44);
    expect(row.button).toBeGreaterThanOrEqual(row.row - 2);
    expect(row.top).toBeGreaterThanOrEqual(row.labelBottom - 1);
  }

  const targets = await boxes(page, ".signed-in-browsers");
  expect(targets.length).toBeGreaterThan(0);

  for (const target of targets) expect(target.height).toBeGreaterThanOrEqual(44);

  await frames(page, "phone-account", ".settings-section");

  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Sign out everywhere" }).click();
  const confirm = await boxes(page, ".device-confirm");
  expect(confirm).toHaveLength(2);

  for (const target of confirm) expect(target.height).toBeGreaterThanOrEqual(44);
  await frames(page, "phone-confirm", ".settings-section", ".device-confirm");
});

test("the phone's banner sits above the header, two lines at most", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await shell(page);

  state.build = "f9e8d7c";
  feeds[0].send(JSON.stringify({ type: "sessions", version: 2 }));
  await expect(page.getByRole("alert")).toContainText("Dolly was updated. Reload to continue.");

  const layout = await page.evaluate(() => {
    const banner = document.querySelector(".auth-banner")?.getBoundingClientRect();
    const header = document.querySelector(".workspace-header")?.getBoundingClientRect();
    const text = document.querySelector(".auth-banner-text");
    const textBox = text?.getBoundingClientRect();
    const line = text ? Number.parseFloat(getComputedStyle(text).lineHeight) : 0;

    return {
      banner: banner ? { y: Math.round(banner.y), height: Math.round(banner.height) } : null,
      header: header ? { y: Math.round(header.y) } : null,
      lines: textBox && line ? Math.round(textBox.height / line) : 0,
    };
  });

  expect(layout.banner?.y ?? -1).toBe(0);
  expect(layout.banner?.y ?? -1).toBeLessThan(layout.header?.y ?? -1);
  expect(layout.lines).toBeLessThanOrEqual(2);

  const text = await page.locator(".auth-banner-text").evaluate((element) => {
    const rect = element.getBoundingClientRect();

    return { width: rect.width, height: rect.height };
  });

  expect(text.width).toBeGreaterThan(100);
  expect(text.height).toBeGreaterThan(0);

  const reload = (await boxes(page, ".auth-banner"))[0];
  expect(reload.height).toBeGreaterThanOrEqual(44);
});
