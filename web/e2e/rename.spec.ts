import * as Schema from "effect/Schema";
import { expect, test, type Page } from "./browser";

/** Renaming a session from its sidebar row or the session header (PUT /api/sessions/:id/title). */

const Rename = Schema.Struct({ title: Schema.String });

const now = Date.now();

let title = "Fix the flaky test";
const renames: { id: string; title: string }[] = [];

// A second session, in a workspace of its own, for the tests that switch sessions.
let docs: { title: string } | undefined;

// While set, a rename waits for it before the server answers, to see the optimistic title.
let hold: Promise<void> | undefined;

test.beforeEach(async ({ page }) => {
  title = "Fix the flaky test";
  docs = undefined;
  renames.length = 0;
  hold = undefined;
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;

    if (path === "/api/sessions")
      return route.fulfill({
        json: [
          {
            id: "fix",
            title,
            model: "gpt-6-sol",
            repository: "octocat/project",
            updatedAt: now,
            archived: false,
          },
          ...(docs
            ? [
                {
                  id: "docs",
                  title: docs.title,
                  model: "gpt-6-sol",
                  repository: "octocat/project",
                  updatedAt: now - 60_000,
                  archived: false,
                },
              ]
            : []),
        ],
      });

    const renamed = /^\/api\/sessions\/([^/]+)\/title$/.exec(path);

    if (renamed && request.method() === "PUT") {
      const body = Schema.decodeUnknownSync(Rename)(request.postDataJSON());
      renames.push({ id: renamed[1] ?? "", title: body.title });
      await hold;

      // The server's rules (session-title.ts), as far as these tests reach them.
      const next = body.title.trim();

      if (!next)
        return route.fulfill({
          status: 400,
          json: { error: "The title is empty; the current title is unchanged" },
        });

      if ([...next].length > 60)
        return route.fulfill({
          status: 400,
          json: {
            error: "The title is longer than 60 characters; the current title is unchanged",
          },
        });

      if (renamed[1] === "docs" && docs) {
        const previous = docs.title;
        docs.title = next;

        return route.fulfill({ json: { title: next, previous } });
      }

      const previous = title;
      title = next;

      return route.fulfill({ json: { title, previous } });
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
  await page.goto("/");
});

const workspaces = (page: Page) =>
  page.getByRole("navigation", { name: "Workspaces", exact: true });

test("renames a session from its sidebar row, showing the new title at once", async ({ page }) => {
  const list = workspaces(page);
  const row = list.locator(".workspace-item").filter({ hasText: "Fix the flaky test" });

  await expect(
    page.getByRole("heading", { name: "Fix the flaky test", exact: true }),
  ).toBeVisible();
  await row.hover();
  await row
    .getByRole("button", { name: "Rename workspace: Fix the flaky test", exact: true })
    .click();

  const field = list.getByRole("textbox", { name: "Rename workspace: Fix the flaky test" });
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("Fix the flaky test");

  // The server answers only once released: the new title shows before it does.
  let release = () => {};

  hold = new Promise((resolve) => (release = resolve));
  await field.fill("  Ship the onboarding flow ");
  await page.keyboard.press("Enter");

  await expect(list.locator(".workspace-title")).toHaveText("Ship the onboarding flow");
  await expect(
    page.getByRole("heading", { name: "Ship the onboarding flow", exact: true }),
  ).toBeVisible();
  await expect.poll(() => renames.length).toBe(1);
  // Sent as typed: trimming and the title rules are the server's.
  expect(renames).toEqual([{ id: "fix", title: "  Ship the onboarding flow " }]);
  release();

  // Focus goes back to the row, and the title stays after the list is read again.
  await expect(list.locator(".workspace-row")).toBeFocused();
  await page.reload();
  await expect(workspaces(page).locator(".workspace-title")).toHaveText("Ship the onboarding flow");
});

test("Escape cancels a rename without saving", async ({ page }) => {
  const list = workspaces(page);
  const row = list.locator(".workspace-item").filter({ hasText: "Fix the flaky test" });

  await row.locator(".workspace-row").focus();
  await page.keyboard.press("Tab");

  const rename = row.getByRole("button", {
    name: "Rename workspace: Fix the flaky test",
    exact: true,
  });

  await expect(rename).toBeFocused();
  await page.keyboard.press("Enter");

  const field = list.getByRole("textbox", { name: "Rename workspace: Fix the flaky test" });
  await expect(field).toBeFocused();
  await field.fill("Something else");
  await page.keyboard.press("Escape");

  await expect(field).toHaveCount(0);
  await expect(list.locator(".workspace-title")).toHaveText("Fix the flaky test");
  await expect(list.locator(".workspace-row")).toBeFocused();
  expect(renames).toEqual([]);
});

test("a refused title rolls back and shows the server's reason inline", async ({ page }) => {
  const list = workspaces(page);
  const row = list.locator(".workspace-item").filter({ hasText: "Fix the flaky test" });

  await row.hover();
  await row
    .getByRole("button", { name: "Rename workspace: Fix the flaky test", exact: true })
    .click();

  const field = list.getByRole("textbox", { name: "Rename workspace: Fix the flaky test" });
  await field.fill("   ");
  await page.keyboard.press("Enter");

  // Reopened on what was typed, with the reason, and the old title back in place.
  await expect(list.getByRole("alert")).toHaveText(
    "The title is empty; the current title is unchanged",
  );
  await expect(field).toBeFocused();
  await expect(field).toHaveValue("   ");
  await expect(field).toHaveAttribute("aria-invalid", "true");
  await expect(
    page.getByRole("heading", { name: "Fix the flaky test", exact: true }),
  ).toBeVisible();

  // Correcting it saves.
  await field.fill("Fix the flaky checkout test");
  await page.keyboard.press("Enter");
  await expect(list.locator(".workspace-title")).toHaveText("Fix the flaky checkout test");
  await expect(list.getByRole("alert")).toHaveCount(0);
  expect(renames.map((rename) => rename.title)).toEqual(["   ", "Fix the flaky checkout test"]);
});

test("renames the open session from its header", async ({ page }) => {
  await page.getByRole("button", { name: "Rename session", exact: true }).click();

  const field = page.getByRole("textbox", { name: "Session title" });
  await expect(field).toBeFocused();
  await field.fill("Header rename");
  await page.keyboard.press("Enter");

  await expect(page.getByRole("heading", { name: "Header rename", exact: true })).toBeVisible();
  await expect(workspaces(page).locator(".workspace-title")).toHaveText("Header rename");
  await expect(page.getByRole("button", { name: "Rename session", exact: true })).toBeFocused();
  expect(renames).toEqual([{ id: "fix", title: "Header rename" }]);
});

/** The session list as this browser cached it (localStorage), as text. */
const cached = (page: Page) =>
  page.evaluate(() => localStorage.getItem("dolly.sessions.cache.v2") ?? "");

test("a title still saving is shown but never cached in the browser", async ({ page }) => {
  const list = workspaces(page);
  const row = list.locator(".workspace-item").filter({ hasText: "Fix the flaky test" });

  await expect.poll(async () => (await cached(page)).includes("Fix the flaky test")).toBe(true);
  await row.hover();
  await row
    .getByRole("button", { name: "Rename workspace: Fix the flaky test", exact: true })
    .click();

  let release = () => {};

  hold = new Promise((resolve) => (release = resolve));
  await list.getByRole("textbox").fill("Use sk-secret-draft here");
  await page.keyboard.press("Enter");

  // On screen at once, but the cache keeps the confirmed title: the server may redact the draft.
  await expect(list.locator(".workspace-title")).toHaveText("Use sk-secret-draft here");
  await expect.poll(() => renames.length).toBe(1);
  expect(await cached(page)).not.toContain("sk-secret-draft");
  expect(await cached(page)).toContain("Fix the flaky test");

  release();
  await expect
    .poll(async () => (await cached(page)).includes("Use sk-secret-draft here"))
    .toBe(true);
});

test("two refused renames in flight fall back to the confirmed title", async ({ page }) => {
  const list = workspaces(page);
  const row = list.locator(".workspace-item").filter({ hasText: "Fix the flaky test" });

  const rename = row.getByRole("button", {
    name: "Rename workspace: Fix the flaky test",
    exact: true,
  });

  let release = () => {};

  hold = new Promise((resolve) => (release = resolve));

  await row.hover();
  await rename.click();
  await list.getByRole("textbox").fill("a".repeat(61));
  await page.keyboard.press("Enter");
  await expect(list.locator(".workspace-title")).toHaveText("a".repeat(61));

  // The row now reads the first draft; its Rename opens on it.
  const again = list.locator(".workspace-item").first();

  await again.hover();
  await again.getByRole("button", { name: /^Rename workspace:/ }).click();
  await list.getByRole("textbox").fill("b".repeat(62));
  await page.keyboard.press("Enter");
  await expect.poll(() => renames.length).toBe(2);

  release();

  // The latest refusal reopens its editor; behind it, the title is the server's, not a draft.
  await expect(list.getByRole("alert")).toContainText("longer than 60 characters");
  await expect(list.getByRole("textbox")).toHaveValue("b".repeat(62));
  await expect(
    page.getByRole("heading", { name: "Fix the flaky test", exact: true }),
  ).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(list.locator(".workspace-title")).toHaveText("Fix the flaky test");
  expect(await cached(page)).not.toContain("a".repeat(61));
});

test("a late refusal never reopens the header editor on another session", async ({ page }) => {
  docs = { title: "Write the docs" };
  await page.reload();

  const list = workspaces(page);

  await expect(
    page.getByRole("heading", { name: "Fix the flaky test", exact: true }),
  ).toBeVisible();

  let release = () => {};

  hold = new Promise((resolve) => (release = resolve));
  await page.getByRole("button", { name: "Rename session", exact: true }).click();
  await page.getByRole("textbox", { name: "Session title" }).fill("c".repeat(61));
  await page.keyboard.press("Enter");
  await expect.poll(() => renames.length).toBe(1);

  // Open the other session and open and cancel its rename while the first one is pending.
  await list
    .locator(".workspace-item")
    .filter({ hasText: "Write the docs" })
    .locator(".workspace-row")
    .click();
  await expect(page.getByRole("heading", { name: "Write the docs", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Rename session", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Session title" })).toBeFocused();
  await page.keyboard.press("Escape");

  release();

  // The refusal is for the first session's draft: nothing reopens here, and nothing is renamed.
  await expect(list.locator(".workspace-title").first()).toHaveText("Fix the flaky test");
  await expect(page.getByRole("textbox", { name: "Session title" })).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Write the docs", exact: true })).toBeVisible();
  expect(renames).toEqual([{ id: "fix", title: "c".repeat(61) }]);
});
