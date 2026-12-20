import { expect as dataExpect } from "vite-plus/test";
import { expect, test, type Page } from "./browser";
import type { SavedSession } from "../src/lib/api";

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
const creates: unknown[] = [];
const scopes: unknown[] = [];
const messages: unknown[] = [];

test.beforeEach(async ({ page }) => {
  sessions = fixtures();
  creates.length = 0;
  scopes.length = 0;
  messages.length = 0;
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.route("**/api/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;

    if (path === "/api/sessions" && request.method() === "POST") {
      creates.push(request.postDataJSON());

      return route.fulfill({
        status: 201,
        json: { id: "new-lead", model: "gpt-6-sol", scopeDescription: "Maintain [redacted]" },
      });
    }

    if (path === "/api/sessions/new-lead/messages" && request.method() === "POST") {
      messages.push(request.postDataJSON());

      return route.fulfill({ status: 202, json: {} });
    }

    if (path === "/api/sessions") return route.fulfill({ json: sessions });

    if (path === "/api/settings/chief") return route.fulfill({ json: { name: "Dolly" } });

    if (path === "/api/settings/preferences")
      return route.fulfill({ json: { chiefWorkspacesOpen: true, busySend: "steer" } });

    if (path.startsWith("/api/sessions/") && request.method() === "PUT") {
      const id = path.split("/").at(-1) ?? "";
      const body = request.postDataJSON() ?? {};

      if ("proposal" in body) return route.fulfill({ json: { proposal: null } });

      if ("scopeDescription" in body) scopes.push(body);

      if ("restoreScopeAt" in body) {
        scopes.push(body);
        const changed = sessions.find((item) => item.id === id)?.scopeChange;

        return route.fulfill({
          json: { scopeDescription: changed?.previous ?? "", scopeChange: null },
        });
      }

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

  const list = page.locator("#orchestrator-workers-platform");

  await expect(list).toHaveCount(1);
  await expect(list).not.toBeVisible();
  await expect(list.locator(".workspace-child")).toHaveCount(0);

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

  await expect(
    orchestrators(page).locator(".workspace-child").filter({ hasText: "Read the CI logs" }),
  ).toBeVisible();

  expect(await page.evaluate(() => window.location.pathname)).toBe("/feed");

  await api.click();
  await expect(
    page.getByRole("heading", { name: "Own the public API", exact: true }),
  ).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.location.pathname))
    .toBe("/workspace/platform/session/platform");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");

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

  expect(await stored(page)).toEqual({ platform: true });
});

test("merges a toggle into another tab's saved choice instead of erasing it", async ({ page }) => {
  await page.evaluate(
    (name) => localStorage.setItem(name, JSON.stringify({ billing: true, gone: true })),
    key,
  );

  await item(page, "Own the public API").locator(".workspace-workers-toggle").click();
  expect(await stored(page)).toEqual({ billing: true, platform: true });

  await page.reload();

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

  await expect(toggle).toHaveAttribute("aria-expanded", "false");

  await page.evaluate(
    (name) => localStorage.setItem(name, JSON.stringify({ platform: true })),
    key,
  );
  await expect(toggle).toHaveAttribute("aria-expanded", "false");

  await toggle.click();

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

  await item(page, "Own the public API").locator(".workspace-workers-toggle").click();
  await expect(attention).toHaveCount(1);
  await item(page, "Own the public API").locator(".workspace-workers-toggle").click();
  await expect(attention).toHaveCount(1);
  await expect(working).toHaveCount(1);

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

  await expect(
    orchestrators(page).locator("#orchestrator-workers-platform .workspace-child"),
  ).toHaveCount(1);

  expect(await stored(page)).toBeNull();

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

test("replaces the read-only legacy routing area on a phone without renaming the session", async ({
  page,
}) => {
  sessions = sessions.map((item) =>
    item.id === "platform" ? { ...item, area: "Legacy first task" } : item,
  );
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/session/platform");
  const edit = page.getByRole("button", { name: "Edit orchestrator scope" });
  await edit.click();
  const dialog = page.getByRole("dialog", { name: "Orchestrator scope" });
  await expect(
    dialog.getByText("From the first message (legacy). Set a scope to replace it."),
  ).toBeVisible();
  await expect(dialog.getByText("Legacy first task")).toBeVisible();
  const field = dialog.getByRole("textbox", { name: "Scope description" });
  await expect(field).toHaveValue("");
  await field.fill("Maintain the public API");
  await dialog.getByRole("button", { name: "Save scope" }).click();
  await expect.poll(() => scopes).toEqual([{ scopeDescription: "Maintain the public API" }]);
  await expect(dialog).toHaveCount(0);
  await edit.click();
  await expect(field).toHaveValue("Maintain the public API");
  await expect(dialog.getByText("Legacy first task")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Close dialog" }).click();
  await expect(
    page.getByRole("heading", { name: "Own the public API", exact: true }),
  ).toBeVisible();
});

test("shows chief scope audit and restores the previous value", async ({ page }) => {
  const updatedAt = Date.UTC(2026, 0, 2, 10, 30);
  sessions.push(
    session({
      id: "chief",
      title: "Dolly",
      chief: true,
      scopeDescription: "Route public API work",
      scopeChange: { previous: null, updatedBy: "chief", updatedAt },
    }),
  );
  await page.goto("/session/chief");
  const edit = page.getByRole("button", { name: "Edit chief scope" });
  await edit.click();
  const dialog = page.getByRole("dialog", { name: "Chief scope" });
  await expect(dialog.getByText("Previous scope: No saved scope")).toBeVisible();
  await expect(dialog.getByText(/Updated by chief session chief/)).toBeVisible();
  await dialog.getByRole("button", { name: "Restore previous scope" }).click();
  await expect.poll(() => scopes).toEqual([{ restoreScopeAt: updatedAt }]);
  await expect(dialog).toHaveCount(0);
  await edit.click();
  await expect(dialog.getByRole("textbox", { name: "Scope description" })).toHaveValue("");
  await expect(dialog.getByRole("button", { name: "Restore previous scope" })).toHaveCount(0);
});

test("sends a new orchestrator's scope separately from its first task", async ({ page }) => {
  await page.getByRole("button", { name: "New orchestrator", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New orchestrator" });
  await dialog.getByRole("textbox", { name: "Scope description" }).fill("Maintain search");
  await dialog.getByRole("textbox", { name: "Task" }).fill("Check ranking regressions");
  await dialog.getByRole("button", { name: "Create" }).click();
  await expect.poll(() => creates.length).toBe(1);
  dataExpect(creates).toMatchObject([{ orchestrator: true, scopeDescription: "Maintain search" }]);
  await expect.poll(() => messages.length).toBe(1);
  dataExpect(messages).toMatchObject([{ content: "Check ranking regressions" }]);

  await page.getByRole("button", { name: "Edit orchestrator scope" }).click();
  await expect(page.getByRole("textbox", { name: "Scope description" })).toHaveValue(
    "Maintain [redacted]",
  );
});
