import * as Schema from "effect/Schema";
import { expect, test, type Page } from "./browser";

/** Renaming a session from its sidebar row or the session header (PUT /api/sessions/:id/title). */

const Rename = Schema.Struct({ title: Schema.String });

const now = Date.now();

let title = "Fix the flaky test";
const renames: { id: string; title: string }[] = [];

// While set, a rename waits for it before the server answers, to see the optimistic title.
let hold: Promise<void> | undefined;

test.beforeEach(async ({ page }) => {
  title = "Fix the flaky test";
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
