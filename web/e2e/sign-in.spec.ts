import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, type Page } from "./browser";
import { sleep } from "./browser/page";

// Sign-in in the browser (src/auth-contract.ts): Account's "Browsers signed in" block, the
// signed-out gate a revoked sign-in leads to, and the reload prompt a new build raises. Every
// answer is a fixture: no route here creates a live session.
//
// `E2E_SCREENS=1` also writes the evidence set under web/test-results/sign-in-screens: full desktop
// and phone frames plus 2x crops of the region each state changes, and the phone controls' measured
// boxes in heights.jsonl. Without the variable the spec asserts exactly the same things.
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

/** This browser's sid: 22 base64url characters, as src/auth-contract.ts's SID names one. */
const SID = "currentbrowserid000022";
const OTHER = "otherbrowserid00000002";
const PHONE = "thirdbrowserid00000003";

/** A build id as the server stamps it: the short commit the Worker was built from. */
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

/** A label long enough to need two lines on a narrow screen, with the longest country name there is. */
const LONG_LABEL =
  "Mozilla/5.0 (X11; Linux x86_64; rv:131.0) Gecko/20100101 Firefox/131.0 on Linux";

/** Three browsers: this one, another Mac, and a phone whose sign-in never named a country. */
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

/** What the fixtures' server holds and what each answer says. */
type Server = {
  devices: Device[];
  signedIn: boolean;
  /** The build every answer carries, or null for a server older than the build stamp. */
  build: string | null;
  /** Whether `/api/auth` names a sid; an older server does not. */
  sid: boolean;
  /** The route's own answer when the devices call must fail (404 on an old server, 502 on an outage). */
  devicesStatus: number | null;
  /** A revoked sign-in: `/api/auth` answers 401 with src/auth-contract.ts's code. */
  revoked: boolean;
  /** A revoked sign-in answered the way src/index.ts does now: 200 with the contract's code. */
  revokedAnswer: boolean;
  /** How many times `/api/auth` was asked, so a reload loop is visible. */
  authCalls: number;
  /** The status the session list answers, and whether that refusal carries the revoked code. */
  listStatus: number | null;
  listRevoked: boolean;
  /** A sign-out one row's request waits on, so the pending row can be seen and captured. */
  held: Promise<void> | null;
  /** A devices read a journey holds open, so the loading state can be seen and captured. */
  devicesHold: Promise<void> | null;
  /** The status a single row's sign-out answers, and the one signing out everywhere answers. */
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

/** The build header each answer carries; an older server sends none. */
const buildHeader = (): Record<string, string> =>
  state.build ? { "X-Dolly-Build": state.build } : {};

/**
 * `/api/auth`'s answer, shaped as the Worker sends it: `sid` is null or absent, and the build is
 * only there while the fixture server has one.
 */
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

      // A page whose first call meets a sign-out elsewhere: the answer itself carries the code,
      // clears nothing a browser can see, and names no user (src/index.ts).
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

      // One session, so the shell opens on it instead of the first-run composer.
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

    // What the workspace reads on the way in, so the shell renders instead of a model dialog.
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
  // The open session's own feed: an empty transcript, so the shell has nothing to wait for.
  await page.routeWebSocket("**/api/sessions/*/events", (socket) =>
    socket.send(JSON.stringify({ entries: [], docs: {} })),
  );
}

/** The signed-in shell: the gate is gone and the sidebar's feed is open. */
async function shell(page: Page) {
  await expect(page.locator(".app-shell")).toBeVisible();
  await expect(page.locator(".gate")).toHaveCount(0);
  await expect.poll(() => feeds.length).toBe(1);
}

test.beforeEach(async ({ page }) => {
  reset();
  await routes(page);
});

/**
 * Back to the top of the page: an earlier assertion may have scrolled a row into view, and both the
 * frames and the measured controls have to be the ones a reader first sees.
 */
async function top(page: Page) {
  await page.evaluate(() => {
    window.scrollTo(0, 0);
    document.querySelector(".settings-main")?.scrollTo(0, 0);
  });
}

/**
 * One evidence frame at 1440, a 2x crop at 1280, the same pair at 390, and the phone controls. A
 * `focus` scrolls that element into the phone frame, for a row a narrow screen puts below the fold.
 */
async function frames(page: Page, name: string, region: string, focus?: string) {
  if (!screens) return;

  const place = async () => {
    if (!focus) return top(page);

    await page.locator(focus).evaluate((element) => element.scrollIntoView({ block: "center" }));
    await sleep(150);
  };

  await mkdir(dir, { recursive: true });
  await page.setViewportSize({ width: 1440, height: 900 });
  await place();
  await sleep(350);
  await page.screenshot({ path: join(dir, `${name}-after-1440.png`) });
  await page.setViewportSize({ width: 1280, height: 900 });
  await place();
  await sleep(250);
  await crop(page, region, `${name}-after-1280-2x`);
  await page.setViewportSize({ width: 390, height: 844 });
  await place();
  await sleep(350);
  await page.screenshot({ path: join(dir, `${name}-after-390.png`) });
  await measure(page, `${name}-after-390`, region);
  await crop(page, region, `${name}-after-390-2x`);
  await page.setViewportSize({ width: 1280, height: 900 });
}

async function crop(page: Page, selector: string, name: string) {
  // The part of the region the viewport shows: a region taller than a phone frame is cropped to it.
  // The clip is in page coordinates, so the scroll offset is added to the on-screen box.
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

/**
 * Every control's CSS box in `within` that the region lays out — folded as well as on screen, since
 * a target is as tall as it is wherever it sits — optionally written beside the screenshots.
 */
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

/** The Account page, signed in, with the fixtures' three browsers. */
async function account(page: Page) {
  await page.goto("/settings/account", { waitUntil: "networkidle" });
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
  // This browser's row has the pill and no button; the other two offer one, plus the GitHub row's.
  const current = page.locator(".device-row").filter({ hasText: "This browser" });
  await expect(current.getByRole("button", { name: "Sign out" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Sign out", exact: true })).toHaveCount(3);
  await expect(page.locator(".device-row").getByRole("button", { name: "Sign out" })).toHaveCount(
    2,
  );

  await frames(page, "account", ".settings-section");

  // A row's sign-out answers slowly enough to see the pending state, and only that row's button
  // is disabled meanwhile.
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
  // The confirmation is a row in the page, not a dialog.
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

  // This browser was signed out with the rest: the app's next screen is the gate.
  await expect(page.getByRole("heading", { name: "Sign in to dolly" })).toBeVisible();
  expect(state.signedOut).toEqual(["everywhere"]);
});

test("devices still on their way show a status and two skeleton rows", async ({ page }) => {
  let release = () => {};

  state.devicesHold = new Promise<void>((resolve) => {
    release = resolve;
  });

  // `networkidle` would wait for the devices read this test is holding open.
  await page.goto("/settings/account", { waitUntil: "load" });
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

  await page.goto("/settings/account", { waitUntil: "networkidle" });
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

  // The next attempt answers, and the row goes.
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

  // On a phone the message and both actions read down a column, each target full width and 44 tall.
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
    // The confirmation and its message on a phone, where the row sits below the fold.
    await page.locator(".device-confirm").evaluate((element) => {
      element.scrollIntoView({ block: "center" });
    });
    await sleep(250);
    await page.screenshot({ path: join(dir, "everywhere-failure-390-row.png") });
    await crop(page, ".device-confirm", "everywhere-failure-390-row-2x");
    await page.setViewportSize({ width: 1280, height: 900 });
  }

  // The action answers now, and this browser goes with the rest.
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

  await page.goto("/settings/account", { waitUntil: "networkidle" });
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

    // At 390px CI measured a 327px row, a 301px label and a 15px scrollbar. At 390/320px
    // Browser Run measured rows of 342/272px and labels of 316/246px. The label fills the padded
    // row in both browsers; the viewport width is not the available text width.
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
    // A taller phone frame: the whole wrapped row, label and button, in one picture.
    await page.setViewportSize({ width: 390, height: 1000 });
    await page.locator(".device-row:nth-child(2)").evaluate((element) => {
      element.scrollIntoView({ block: "center" });
    });
    await sleep(250);
    await page.screenshot({ path: join(dir, "long-label-row-390.png") });
    await crop(page, ".device-row:nth-child(2)", "long-label-row-390-2x");
    await page.setViewportSize({ width: 1280, height: 900 });
  }
});

test("an outage is an error to retry, never an empty list", async ({ page }) => {
  state.devicesStatus = 502;
  await page.goto("/settings/account", { waitUntil: "networkidle" });

  await expect(page.getByText("Couldn't load your devices. Try again.")).toBeVisible();
  await expect(page.locator(".device-row")).toHaveCount(0);
  await expect(page.getByText("No browsers are signed in.")).toHaveCount(0);

  // On a phone the message takes the row's width and Retry is a full-width target under it, not
  // a column of six words squeezed beside the button.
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
    // The message reads in one or two lines, across the row, above a 44-tall full-width button.
    expect(row.message?.width ?? 0).toBeGreaterThan(width - 100);
    expect(row.message?.height ?? 0).toBeLessThan(60);
    expect(row.button?.top ?? 0).toBeGreaterThanOrEqual((row.message?.bottom ?? 0) - 1);
    expect(row.button?.width ?? 0).toBeGreaterThan(200);
    expect(row.button?.height ?? 0).toBeGreaterThanOrEqual(44);
  }

  await frames(page, "devices-error", ".settings-section");

  // Retry reads the list again, and the same route now answers.
  state.devicesStatus = null;
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.locator(".device-row")).toHaveCount(3);
});

test("an older server says the list is not available, and raises no banner", async ({ page }) => {
  state.build = null;
  state.sid = false;
  state.devicesStatus = 404;

  await page.goto("/settings/account", { waitUntil: "networkidle" });

  await expect(page.getByText("Not available on this version.")).toBeVisible();
  await frames(page, "unsupported", ".settings-section");

  // The workspace raises no banner for a server that names no build, and stays signed in.
  await page.goto("/", { waitUntil: "networkidle" });
  await shell(page);
  await expect(page.locator(".auth-banner")).toHaveCount(0);
  await sleep(500);
  await expect(page.locator(".auth-banner")).toHaveCount(0);
});

test("a revoked sign-in on a normal request is a 401 without a code, as today", async ({
  page,
}) => {
  await page.goto("/", { waitUntil: "networkidle" });
  await shell(page);

  // A list refresh refused with a plain 401: no code, so today's behaviour stays.
  state.listStatus = 401;
  feeds[0].send(JSON.stringify({ type: "sessions", version: 2 }));

  await expect(page.getByText("Sign in to dolly.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sign in to dolly" })).toHaveCount(0);
  await expect(page.locator(".auth-banner")).toHaveCount(0);
});

test("a socket closed 4001 reads /api/auth once and shows the gate and the notice", async ({
  page,
}) => {
  await page.goto("/", { waitUntil: "networkidle" });
  await shell(page);

  state.revoked = true;
  feeds[0].close({ code: 4001 });

  await expect(page.getByRole("heading", { name: "Sign in to dolly" })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText(
    "You were signed out on another device. Sign in again.",
  );
  await frames(page, "gate-signed-out", ".gate-card");

  // A revoked socket is not retried: the page is at the gate, where a new one would be refused.
  await sleep(1_500);
  expect(feeds).toHaveLength(1);
});

test("a page loaded with a revoked sign-in shows the gate and the notice, not an outage", async ({
  page,
}) => {
  state.revoked = true;

  await page.goto("/", { waitUntil: "networkidle" });

  // `/api/auth` itself refused, so the gate cannot name the account; it explains itself instead.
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
  // The sign-in was revoked elsewhere before this page loaded, so `/api/auth` is the first call
  // that meets it: the answer carries the contract's code (src/index.ts).
  state.revokedAnswer = true;

  await page.goto("/", { waitUntil: "networkidle" });

  await expect(page.getByRole("heading", { name: "Sign in to dolly" })).toBeVisible();
  await expect(page.getByRole("alert")).toContainText(
    "You were signed out on another device. Sign in again.",
  );
  await expect(page.getByText("Can't reach dolly")).toHaveCount(0);
  await expect(page.locator(".auth-banner")).toHaveCount(1);
  await frames(page, "gate-first-revoked", ".gate-card");

  // Nothing re-reads and nothing reloads: one answer, one notice, and the same document.
  await page.evaluate(() => {
    document.body.dataset.firstCallMarker = "kept";
  });
  await sleep(1_000);
  expect(state.authCalls).toBe(1);
  expect(await page.evaluate(() => document.body.dataset.firstCallMarker)).toBe("kept");
});

test("a signed-out answer with no code is the plain gate, as today", async ({ page }) => {
  // An older server (no sid, no build) answering a sign-out it cannot name the reason for.
  state.signedIn = false;
  state.sid = false;
  state.build = null;

  await page.goto("/", { waitUntil: "networkidle" });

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
  await page.goto("/", { waitUntil: "networkidle" });
  await shell(page);
  await expect(page.locator(".auth-banner")).toHaveCount(0);

  // Mark the live document: only a reload can clear it, and nothing may reload but the reader.
  await page.evaluate(() => {
    document.body.dataset.bannerMarker = "kept";
  });

  // The next answers come from the next build, as they would after a deploy.
  state.build = "f9e8d7c";
  feeds[0].send(JSON.stringify({ type: "sessions", version: 2 }));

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

  // A deploy answers from both Workers for a while: the older build, a server that cannot name
  // one, then the newer one again. One banner, and still the same document.
  for (const build of ["a1b2c3d", "unknown", "f9e8d7c"]) {
    state.build = build;
    feeds[0].send(JSON.stringify({ type: "sessions", version: 2 + feeds.length }));
    await sleep(250);
  }

  await sleep(500);
  await expect(page.locator(".auth-banner")).toHaveCount(1);
  expect(await page.evaluate(() => document.body.dataset.bannerMarker)).toBe("kept");
});

test("the phone stacks the rows and keeps every target 44 tall", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await account(page);

  // Rows stack: each row's Sign out button is as wide as the row it sits in.
  const rows = await page.evaluate(() =>
    Array.from(document.querySelectorAll(".device-row")).map((row) => {
      const button = row.querySelector("button")?.getBoundingClientRect();
      const box = row.getBoundingClientRect();
      const style = getComputedStyle(row);

      return {
        // The room a full-width button has inside the row's padding.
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
    // Stacked: the button starts at or below the label it follows.
    expect(row.top).toBeGreaterThanOrEqual(row.labelBottom - 1);
  }

  const targets = await boxes(page, ".signed-in-browsers");
  expect(targets.length).toBeGreaterThan(0);

  for (const target of targets) expect(target.height).toBeGreaterThanOrEqual(44);

  await frames(page, "phone-account", ".settings-section");

  // The frames end at the desktop width; the confirmation is measured on the phone it is for.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Sign out everywhere" }).click();
  const confirm = await boxes(page, ".device-confirm");
  expect(confirm).toHaveLength(2);

  for (const target of confirm) expect(target.height).toBeGreaterThanOrEqual(44);
  await frames(page, "phone-confirm", ".settings-section", ".device-confirm");
});

test("the phone's banner sits above the header, two lines at most", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/", { waitUntil: "networkidle" });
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

  // The sentence keeps the room it needs; the button is full width under it and 44 tall.
  const text = await page.locator(".auth-banner-text").evaluate((element) => {
    const rect = element.getBoundingClientRect();

    return { width: rect.width, height: rect.height };
  });

  expect(text.width).toBeGreaterThan(100);
  expect(text.height).toBeGreaterThan(0);

  const reload = (await boxes(page, ".auth-banner"))[0];
  expect(reload.height).toBeGreaterThanOrEqual(44);
});
