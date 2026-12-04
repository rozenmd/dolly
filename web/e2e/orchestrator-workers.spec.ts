import { expect, test, type Page } from "./browser";
import type { SavedSession } from "../src/lib/api";

// Collapsible orchestrator rows: workers stay out of the sidebar until the owner asks for them,
// with the rolled-up status still visible and the open worker kept in view.
const now = Date.now();
const key = "dolly.orchestrators.expanded.v1";

const pull = (number: number) => ({
  repository: "octocat/project",
  number,
  url: `https://github.com/octocat/project/pull/${number}`,
  state: "open" as const,
});

const session = (fields: Partial<SavedSession> & { id: string; title: string }): SavedSession => ({
  model: "gpt-6-sol",
  repository: "octocat/project",
  updatedAt: now,
  archived: false,
  ...fields,
});

const fixtures = (): SavedSession[] => [
  // Oldest first in the Orchestrators section, so "Own the public API" is the first row.
  session({
    id: "platform",
    title: "Own the public API",
    orchestrator: true,
    createdAt: now - 400_000,
    updatedAt: now - 60_000,
  }),
  session({
    id: "rate",
    parentId: "platform",
    title: "Add rate limit headers",
    updatedAt: now - 30_000,
    pullRequest: pull(42),
    attention: { reason: "pr_ready", at: now - 20_000 },
  }),
  session({
    id: "slow",
    parentId: "platform",
    title: "Paginate the search endpoint",
    updatedAt: now - 31_000,
    running: true,
  }),
  {
    ...session({
      id: "logs",
      parentId: "slow",
      title: "Read the CI logs",
      updatedAt: now - 32_000,
    }),
  },
  session({
    id: "billing",
    title: "Own billing",
    orchestrator: true,
    createdAt: now - 300_000,
    updatedAt: now - 120_000,
  }),
  session({
    id: "ledger",
    parentId: "billing",
    title: "Fix invoice rounding",
    updatedAt: now - 90_000,
  }),
  session({
    id: "search",
    title: "Own search",
    orchestrator: true,
    createdAt: now - 200_000,
    updatedAt: now - 130_000,
  }),
  session({
    id: "ranking",
    parentId: "search",
    title: "Tune the ranking",
    updatedAt: now - 100_000,
    running: true,
  }),
  session({
    id: "solo",
    title: "Own the mobile app",
    orchestrator: true,
    createdAt: now - 100_000,
    updatedAt: now - 140_000,
  }),
  session({ id: "docs", title: "Fix the docs", updatedAt: now - 10_000 }),
];

let sessions: SavedSession[] = fixtures();

test.beforeEach(async ({ page }) => {
  sessions = fixtures();
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.route("**/api/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;

    if (path === "/api/sessions") return route.fulfill({ json: sessions });

    if (path === "/api/settings/chief") return route.fulfill({ json: { name: "Dolly" } });

    if (path === "/api/settings/preferences")
      return route.fulfill({ json: { chiefWorkspacesOpen: true, busySend: "steer" } });

    if (path.startsWith("/api/sessions/") && request.method() === "PUT") {
      const id = path.split("/").at(-1) ?? "";
      const body = request.postDataJSON() ?? {};

      // Opening a session clears the attention it showed, as the server does.
      if ("seen" in body) {
        sessions = sessions.map((item) => {
          if (item.id !== id) return item;
          const { attention: _seen, ...rest } = item;

          return rest;
        });
      }

      return route.fulfill({ json: body });
    }

    if (path === "/api/auth")
      return route.fulfill({
        json: {
          github: {
            connected: true,
            owner: "octocat",
            appSlug: "dolly-test",
            installUrl: "https://github.com/apps/dolly-test/installations/new",
            settingsUrl: "https://github.com/settings/apps/dolly-test",
            ingress: null,
            senders: ["octocat"],
          },
          ownerClaimed: true,
          user: { login: "octocat" },
        },
      });

    return route.fulfill({ json: { state: "connected" } });
  });
  await page.routeWebSocket("**/api/sessions/*/events", (socket) =>
    socket.send(JSON.stringify({ entries: [], docs: {} })),
  );
  await page.goto("/feed");
  await page.evaluate(() => localStorage.clear());
  await page.reload();
});

const orchestrators = (page: Page) =>
  page.getByRole("navigation", { name: "Orchestrators", exact: true });

// The toggle is a sibling of the row button, so it lives on the item, not inside the row.
const item = (page: Page, title: string) =>
  orchestrators(page).locator(".workspace-item").filter({ hasText: title });

const row = (page: Page, title: string) => item(page, title).locator(".workspace-row");

const stored = (page: Page) =>
  page.evaluate((name) => {
    const raw = localStorage.getItem(name);

    return raw === null ? null : JSON.parse(raw);
  }, key);

test("starts collapsed, shows how many workers are hidden, and reserves the chevron's width", async ({
  page,
}) => {
  const api = row(page, "Own the public API");

  const toggle = item(page, "Own the public API").locator(".workspace-workers-toggle");

  await expect(toggle).toHaveCount(1);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toHaveAttribute("aria-controls", "orchestrator-workers-platform");
  await expect(toggle).toHaveAttribute("aria-label", "Show workers of Own the public API");
  await expect(toggle).toHaveAttribute("title", "Show workers of Own the public API");
  await expect(api.locator(".workspace-worker-count")).toHaveText("3 workers");
  await expect(orchestrators(page).locator(".workspace-child")).toHaveCount(0);

  // The empty wrapper stays mounted (hidden) so the toggle's aria-controls resolves.
  const list = page.locator("#orchestrator-workers-platform");

  await expect(list).toHaveCount(1);
  await expect(list).not.toBeVisible();
  await expect(list.locator(".workspace-child")).toHaveCount(0);

  // An orchestrator with no workers has no toggle, but titles still line up.
  const solo = row(page, "Own the mobile app");

  await expect(
    item(page, "Own the mobile app").getByRole("button", { name: /workers of/ }),
  ).toHaveCount(0);
  await expect(solo.locator(".workspace-worker-count")).toHaveCount(0);

  const padding = (locator: ReturnType<Page["locator"]>) =>
    locator.evaluate((element) => getComputedStyle(element).paddingLeft);

  expect(await padding(api)).toBe(await padding(solo));
});

test("the chevron toggles without opening; the row opens without toggling", async ({ page }) => {
  const api = row(page, "Own the public API");

  const toggle = item(page, "Own the public API").locator(".workspace-workers-toggle");

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(toggle).toHaveAttribute("aria-label", "Hide workers of Own the public API");
  await expect(api.locator(".workspace-worker-count")).toHaveCount(0);
  await expect(
    orchestrators(page).locator(".workspace-child").filter({ hasText: "Add rate limit headers" }),
  ).toBeVisible();
  await expect(
    orchestrators(page).locator(".workspace-child").filter({ hasText: "Paginate the search" }),
  ).toBeVisible();
  // A worker of a worker shows too.
  await expect(
    orchestrators(page).locator(".workspace-child").filter({ hasText: "Read the CI logs" }),
  ).toBeVisible();
  // Toggling did not open the orchestrator.
  expect(await page.evaluate(() => window.location.pathname)).toBe("/feed");

  // The row still opens it, and leaves the workers open.
  await api.click();
  await expect(
    page.getByRole("heading", { name: "Own the public API", exact: true }),
  ).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.location.pathname))
    .toBe("/workspace/platform/session/platform");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");

  // Collapsing it again works from there, without navigating.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(
    page.getByRole("heading", { name: "Own the public API", exact: true }),
  ).toBeVisible();
  await expect(orchestrators(page).locator(".workspace-child")).toHaveCount(0);
});

test("remembers one orchestrator's choice across reloads, per browser", async ({ page }) => {
  await item(page, "Own the public API").locator(".workspace-workers-toggle").click();
  await expect(item(page, "Own billing").locator(".workspace-workers-toggle")).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await expect.poll(() => stored(page)).toEqual({ platform: true });

  await page.reload();

  // Only the one the owner expanded is open; the others are still collapsed.
  await expect(
    item(page, "Own the public API").locator(".workspace-workers-toggle"),
  ).toHaveAttribute("aria-expanded", "true");
  await expect(orchestrators(page).locator(".workspace-child")).toHaveCount(3);
  await expect(item(page, "Own billing").locator(".workspace-workers-toggle")).toHaveAttribute(
    "aria-expanded",
    "false",
  );
  await expect(
    orchestrators(page).locator(".workspace-child").filter({ hasText: "Fix invoice rounding" }),
  ).toHaveCount(0);

  // The stored map holds only orchestrators that still exist, and only what the owner chose.
  expect(await stored(page)).toEqual({ platform: true });
});

test("merges a toggle into another tab's saved choice instead of erasing it", async ({ page }) => {
  // Another tab saved its own choice after this page read the map. Toggling here must keep it.
  await page.evaluate(
    (name) => localStorage.setItem(name, JSON.stringify({ billing: true, gone: true })),
    key,
  );

  await item(page, "Own the public API").locator(".workspace-workers-toggle").click();
  expect(await stored(page)).toEqual({ billing: true, platform: true });

  await page.reload();

  // Both this tab's toggle and the other tab's earlier choice survive; the gone id is pruned.
  await expect(
    item(page, "Own the public API").locator(".workspace-workers-toggle"),
  ).toHaveAttribute("aria-expanded", "true");
  await expect(item(page, "Own billing").locator(".workspace-workers-toggle")).toHaveAttribute(
    "aria-expanded",
    "true",
  );
  await expect(
    orchestrators(page).locator(".workspace-child").filter({ hasText: "Add rate limit headers" }),
  ).toBeVisible();
  await expect(
    orchestrators(page).locator(".workspace-child").filter({ hasText: "Fix invoice rounding" }),
  ).toBeVisible();
});

test("a stale tab's first Show click keeps another tab's expansion", async ({ page }) => {
  const api = item(page, "Own the public API");
  const toggle = api.locator(".workspace-workers-toggle");

  // Let this tab hydrate on the empty map and render "Show".
  await expect(toggle).toHaveAttribute("aria-expanded", "false");

  // Another tab expands platform after this page read the map; this page still says "Show".
  await page.evaluate(
    (name) => localStorage.setItem(name, JSON.stringify({ platform: true })),
    key,
  );
  await expect(toggle).toHaveAttribute("aria-expanded", "false");

  await toggle.click();

  // The click follows what this tab rendered: it opens, rather than flipping storage's true to false.
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(
    orchestrators(page).locator(".workspace-child").filter({ hasText: "Add rate limit headers" }),
  ).toBeVisible();
  expect(await stored(page)).toEqual({ platform: true });
});

test("keeps the rolled-up attention and working dots while collapsed", async ({ page }) => {
  const api = row(page, "Own the public API");
  const search = row(page, "Own search");
  const attention = api.getByLabel("Needs you: pull request ready to merge", { exact: true });
  const working = search.getByLabel("Agent working", { exact: true });

  await expect(attention).toHaveCount(1);
  await expect(
    item(page, "Own the public API").getByRole("button", { name: /workers of/ }),
  ).toHaveAttribute("aria-expanded", "false");
  await expect(working).toHaveCount(1);
  await expect(search.locator(".workspace-worker-count")).toHaveText("1 worker");

  // Expanding and collapsing again leaves the same roll-up: the dot comes from the hidden rows.
  await item(page, "Own the public API").locator(".workspace-workers-toggle").click();
  await expect(attention).toHaveCount(1);
  await item(page, "Own the public API").locator(".workspace-workers-toggle").click();
  await expect(attention).toHaveCount(1);
  await expect(working).toHaveCount(1);

  // An idle orchestrator with no attention or running worker stays idle while collapsed.
  await expect(row(page, "Own billing").getByLabel("Idle", { exact: true })).toHaveCount(1);
  await expect(row(page, "Own the mobile app").getByLabel("Idle", { exact: true })).toHaveCount(1);
});

test("shows only the open worker under a collapsed orchestrator, and no longer once it closes", async ({
  page,
}) => {
  await page.goto("/workspace/platform/session/rate");
  await expect(
    page.getByRole("heading", { name: "Add rate limit headers", exact: true }),
  ).toBeVisible();

  const api = row(page, "Own the public API");

  const toggle = item(page, "Own the public API").locator(".workspace-workers-toggle");

  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(api.locator(".workspace-worker-count")).toHaveText("3 workers");
  await expect(orchestrators(page).locator(".workspace-child")).toHaveText(
    /Add rate limit headers/,
  );
  // The wrapper aria-controls names exists for the one row it holds.
  await expect(
    orchestrators(page).locator("#orchestrator-workers-platform .workspace-child"),
  ).toHaveCount(1);
  // Keeping the open worker visible is not a choice: nothing is written to storage.
  expect(await stored(page)).toBeNull();

  // Navigating away hides it again; the orchestrator never expanded itself.
  await page
    .getByRole("navigation", { name: "Workspaces", exact: true })
    .locator(".workspace-row")
    .filter({ hasText: "Fix the docs" })
    .click();
  await expect(page.getByRole("heading", { name: "Fix the docs", exact: true })).toBeVisible();
  await expect(orchestrators(page).locator(".workspace-child")).toHaveCount(0);
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
});

test("toggles from the keyboard, keeps focus on the chevron, and catches a hidden worker's focus", async ({
  page,
}) => {
  // The section's + is the row's preceding tab stop.
  await page.getByRole("button", { name: "New orchestrator", exact: true }).focus();
  await page.keyboard.press("Tab");

  const toggle = item(page, "Own the public API").locator(".workspace-workers-toggle");

  await expect(toggle).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(toggle).toBeFocused();
  await expect(
    orchestrators(page).locator(".workspace-child").filter({ hasText: "Add rate limit headers" }),
  ).toBeVisible();

  await page.keyboard.press("Space");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toBeFocused();
  await expect(orchestrators(page).locator(".workspace-child")).toHaveCount(0);

  // Collapsing while a worker row has focus moves focus to the chevron instead of dropping it.
  await page.keyboard.press("Enter");

  const rate = orchestrators(page)
    .locator(".workspace-child")
    .filter({ hasText: "Add rate limit headers" });

  await expect(rate).toBeVisible();
  await rate.focus();
  await page.evaluate(() =>
    document.querySelector<HTMLButtonElement>(".workspace-workers-toggle")?.click(),
  );
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toBeFocused();
  await expect(orchestrators(page).locator(".workspace-child")).toHaveCount(0);
});

test("works on a phone from the sidebar drawer, with the row's time still showing", async ({
  page,
}) => {
  await page.emulateTouch();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/feed");
  await page.getByRole("button", { name: "Open navigation", exact: true }).click();

  const api = row(page, "Own the public API");

  const toggle = item(page, "Own the public API").locator(".workspace-workers-toggle");

  await expect(toggle).toBeVisible();
  await expect(api.locator(".workspace-time")).toBeVisible();

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(
    orchestrators(page).locator(".workspace-child").filter({ hasText: "Add rate limit headers" }),
  ).toBeVisible();
  await expect(api.locator(".workspace-time")).toBeVisible();
});
