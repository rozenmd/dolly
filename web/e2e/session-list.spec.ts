import { expect, test } from "./browser";

test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });

  let sessions: { id: string; archived: boolean; pinnedAt?: number }[] = Array.from(
    { length: 8 },
    (_, index) => ({
      id: `session-${index}`,
      title: `Task ${index}`,
      model: "gpt-6-sol",
      repository: "",
      updatedAt: index,
      archived: false,
    }),
  );

  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;

    if (path === "/api/sessions") return route.fulfill({ json: sessions });

    if (path.startsWith("/api/sessions/") && route.request().method() === "PUT") {
      const id = path.split("/").at(-1);
      const body = route.request().postDataJSON();
      sessions = sessions.map((session) => {
        if (session.id !== id) return session;
        const next = { ...session, ...("archived" in body && { archived: body.archived }) };

        if (body.pinned === true) return { ...next, pinnedAt: Date.now() };

        if (body.pinned === false) return { ...next, pinnedAt: undefined };

        return next;
      });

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
  await page.goto("/");
});

test("loads server sessions on mobile with empty browser storage", async ({ page }) => {
  await page.evaluate(() => localStorage.clear());
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await expect(page.getByRole("heading", { name: "Task 7", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Open navigation", exact: true }).click();
  const workspaces = page.getByRole("navigation", { name: "Workspaces", exact: true });
  await expect(workspaces.locator(".workspace-row")).toHaveCount(5);
  await page.getByRole("button", { name: "Show older (3)", exact: true }).click();
  await expect(workspaces.locator(".workspace-row")).toHaveCount(8);
  await workspaces.locator(".workspace-row").filter({ hasText: "Task 0" }).click();
  await expect(page.getByRole("heading", { name: "Task 0", exact: true })).toBeVisible();
});

test("loads an archived row on demand from the scoped endpoint", async ({ page }) => {
  const active = {
    id: "active-session",
    title: "Active task",
    model: "gpt-6-sol",
    repository: "",
    updatedAt: 2,
    archived: false,
  };

  const archived = {
    id: "archived-session",
    title: "Archived task",
    model: "gpt-6-sol",
    repository: "",
    updatedAt: 1,
    archived: true,
  };

  const counts = { active: 1, archived: 1, reviews: 0, all: 2 };

  const requested: string[] = [];

  await page.route("**/api/sessions*", (route) => {
    const scope = new URL(route.request().url()).searchParams.get("scope") ?? "all";
    let rows = [active, archived];

    if (scope === "active") rows = [active];

    if (scope === "archived") rows = [archived];

    if (scope === "reviews") rows = [];

    if (scope === "pinned") rows = [];

    requested.push(scope);

    return route.fulfill({
      json: rows,
      headers: {
        ETag: `"42:${scope}"`,
        "X-Dolly-Counts": JSON.stringify(counts),
      },
    });
  });

  await page.reload();
  await expect(page.getByRole("heading", { name: "Active task", exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Archived workspaces (1)", exact: true }),
  ).toBeVisible();
  expect(requested).not.toContain("all");

  await page.getByRole("button", { name: "Archived workspaces (1)", exact: true }).click();
  const workspaces = page.getByRole("navigation", { name: "Workspaces", exact: true });

  await expect(workspaces).toContainText("Archived task");
  expect(requested).toContain("archived");
});

test("opens an archived workspace from a workspace-only link", async ({ page }) => {
  const archived = {
    id: "archived-main",
    title: "Archived main",
    model: "gpt-6-sol",
    repository: "",
    updatedAt: 2,
    createdAt: 1,
    workspaceId: "w1",
    archived: true,
  };

  const counts = { active: 0, archived: 1, reviews: 0, all: 1 };

  const requested: string[] = [];

  await page.route("**/api/sessions*", (route) => {
    const scope = new URL(route.request().url()).searchParams.get("scope") ?? "all";
    const rows = scope === "archived" ? [archived] : [];

    requested.push(scope);

    return route.fulfill({
      json: rows,
      headers: {
        ETag: `"8:${scope}"`,
        "X-Dolly-Counts": JSON.stringify(counts),
      },
    });
  });

  await page.goto("/workspace/w1");
  await expect(page.locator("h1")).toHaveText("Archived main");
  expect(requested).toContain("archived");
});

test("keeps a scoped grandchild under its orchestrator row", async ({ page }) => {
  const orchestrator = {
    id: "orch",
    title: "Orchestrate",
    model: "gpt-6-sol",
    repository: "",
    updatedAt: 2,
    createdAt: 1,
    workspaceId: "orch",
    archived: false,
  };

  const grandchild = {
    id: "grand",
    title: "Grandchild",
    model: "gpt-6-sol",
    repository: "",
    updatedAt: 3,
    createdAt: 3,
    workspaceId: "orch",
    parentId: "worker",
    sidebarParentId: "orch",
    running: true,
    archived: false,
  };

  const counts = { active: 2, archived: 1, reviews: 0, all: 3 };

  await page.route("**/api/sessions*", (route) => {
    const scope = new URL(route.request().url()).searchParams.get("scope") ?? "all";

    return route.fulfill({
      json: scope === "active" ? [orchestrator, grandchild] : [],
      headers: {
        ETag: `"9:${scope}"`,
        "X-Dolly-Counts": JSON.stringify(counts),
      },
    });
  });

  await page.reload();

  const workspaces = page.getByRole("navigation", { name: "Workspaces", exact: true });

  await expect(
    workspaces.locator(".workspace-row").filter({ hasText: "Orchestrate" }),
  ).toBeVisible();
  await expect(
    workspaces.locator(".workspace-child").filter({ hasText: "Grandchild" }),
  ).toBeVisible();
});

test("a failed focus refresh retains sessions and recovers without a second focus", async ({
  page,
}) => {
  await expect(page.getByRole("heading", { name: "Task 7", exact: true })).toBeVisible();
  const recovery = Promise.withResolvers<void>();
  let calls = 0;
  await page.route("**/api/sessions*", async (route) => {
    if (++calls === 1) return route.fulfill({ status: 503, json: { error: "Server unavailable" } });
    await recovery.promise;

    return route.fulfill({
      json: [
        {
          id: "another-device",
          title: "Created on desktop",
          model: "gpt-6-sol",
          repository: "",
          updatedAt: 8,
          archived: false,
        },
      ],
    });
  });
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByRole("alert")).toContainText("Could not sync sessions");
  await expect(page.getByRole("heading", { name: "Task 7", exact: true })).toBeVisible();
  await expect.poll(() => calls).toBe(2);
  recovery.resolve();
  await expect(
    page.locator(".workspace-row").filter({ hasText: "Created on desktop" }),
  ).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("archives and restores sessions across reloads, with older sessions discoverable", async ({
  page,
}) => {
  const workspaces = page.getByRole("navigation", { name: "Workspaces", exact: true });
  await expect(page.getByRole("heading", { name: "Task 7", exact: true })).toBeVisible();
  await expect(workspaces.locator(".workspace-row")).toHaveCount(5);
  await page.getByRole("button", { name: "Show older (3)", exact: true }).click();
  await expect(workspaces.locator(".workspace-row")).toHaveCount(8);
  await page.getByRole("button", { name: "Hide older", exact: true }).click();
  await page.getByRole("button", { name: "Search workspaces", exact: true }).click();
  await page.getByRole("searchbox").fill("Task 0");
  await expect(workspaces.locator(".workspace-row")).toHaveCount(1);
  await expect(workspaces).toContainText("Task 0");
  await page.getByRole("searchbox").fill("");
  await page.getByRole("button", { name: "Archive session", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Task 6", exact: true })).toBeVisible();
  await expect(workspaces).not.toContainText("Task 7");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Task 6", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Archived workspaces (1)", exact: true }).click();
  await expect(workspaces.getByRole("button")).toHaveCount(1);
  await workspaces.getByRole("button", { name: /Task 7/ }).click();
  await page.getByRole("button", { name: "Restore session", exact: true }).click();
  await page.getByRole("button", { name: "Back to recent", exact: true }).click();
  await expect(workspaces).toContainText("Task 7");
  await page.reload();
  await expect(page.getByRole("heading", { name: "Task 7", exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Archived workspaces (0)", exact: true }),
  ).toBeVisible();
});

test("archives sidebar sessions on hover or keyboard focus without opening them", async ({
  page,
}) => {
  const workspaces = page.getByRole("navigation", { name: "Workspaces", exact: true });
  const row = workspaces.locator(".workspace-item").filter({ hasText: "Task 6" });
  const archive = row.getByRole("button", { name: "Archive workspace: Task 6", exact: true });

  await expect(page.getByRole("heading", { name: "Task 7", exact: true })).toBeVisible();
  await expect(archive).toHaveCSS("opacity", "0");
  await row.hover();
  await expect(archive).toHaveCSS("opacity", "1");
  await archive.click();
  await expect(workspaces).not.toContainText("Task 6");
  await expect(page.getByRole("heading", { name: "Task 7", exact: true })).toBeVisible();

  const selectedRow = workspaces.locator(".workspace-item").filter({ hasText: "Task 7" });

  await page.mouse.move(1000, 700);
  await selectedRow.locator(".workspace-row").focus();

  const selectedArchive = selectedRow.getByRole("button", {
    name: "Archive workspace: Task 7",
    exact: true,
  });

  await expect(selectedArchive).toHaveCSS("opacity", "1");
  // Rename, then pin, then archive in the row's actions.
  await page.keyboard.press("Tab");
  await expect(
    selectedRow.getByRole("button", { name: "Rename workspace: Task 7", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(
    selectedRow.getByRole("button", { name: "Pin workspace: Task 7", exact: true }),
  ).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(selectedArchive).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", { name: "Task 5", exact: true })).toBeVisible();

  await page.reload();
  await expect(page.getByRole("heading", { name: "Task 5", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Archived workspaces (2)", exact: true }).click();
  await expect(workspaces).toContainText("Task 6");
  await expect(workspaces).toContainText("Task 7");
});

test("pins an older workspace above Recent and keeps it pinned across reloads", async ({
  page,
}) => {
  const pinned = page.getByRole("navigation", { name: "Pinned workspaces", exact: true });
  const workspaces = page.getByRole("navigation", { name: "Workspaces", exact: true });

  await expect(page.getByRole("heading", { name: "Task 7", exact: true })).toBeVisible();
  await expect(pinned).toHaveCount(0);
  await page.getByRole("button", { name: "Show older (3)", exact: true }).click();

  const row = workspaces.locator(".workspace-item").filter({ hasText: "Task 0" });
  await row.hover();
  await row.getByRole("button", { name: "Pin workspace: Task 0", exact: true }).click();

  // An old pinned workspace stays in sight without Show older, and leaves Recent.
  await expect(pinned.locator(".workspace-row")).toHaveCount(1);
  await expect(pinned).toContainText("Task 0");
  await expect(workspaces).not.toContainText("Task 0");
  await page.getByRole("button", { name: "Hide older", exact: true }).click();
  await expect(page.getByRole("button", { name: "Show older (2)", exact: true })).toBeVisible();
  await expect(pinned).toContainText("Task 0");

  // The header pins the open workspace; Pinned lists workspaces in the order they were pinned.
  await page.getByRole("button", { name: "Pin workspace", exact: true }).click();
  await expect(page.getByRole("button", { name: "Unpin workspace", exact: true })).toBeVisible();
  await expect(pinned.locator(".workspace-title")).toHaveCount(2);
  await expect(pinned.locator(".workspace-title").nth(0)).toHaveText("Task 0");
  await expect(pinned.locator(".workspace-title").nth(1)).toHaveText("Task 7");

  await page.reload();
  await expect(page.getByRole("heading", { name: "Task 7", exact: true })).toBeVisible();
  await expect(pinned.locator(".workspace-title")).toHaveCount(2);
  await expect(pinned.locator(".workspace-title").nth(0)).toHaveText("Task 0");
  await expect(pinned.locator(".workspace-title").nth(1)).toHaveText("Task 7");

  const pinnedRow = pinned.locator(".workspace-item").filter({ hasText: "Task 0" });
  await pinnedRow.hover();
  await pinnedRow.getByRole("button", { name: "Unpin workspace: Task 0", exact: true }).click();
  await expect(pinned.locator(".workspace-title")).toHaveCount(1);
  await expect(pinned.locator(".workspace-title").nth(0)).toHaveText("Task 7");
  await page.getByRole("button", { name: "Unpin workspace", exact: true }).click();
  await expect(pinned).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Show older (3)", exact: true })).toBeVisible();
});
