import { expect, test } from "./browser";

// Automatic pull request reviews stay out of the sidebar, after OpenSession; the open one keeps
// its row while it is open.
test.beforeEach(async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });

  const now = Date.now();

  const sessions = [
    { id: "review-1", title: "Review example/project#8", updatedAt: now, automation: "review" },
    { id: "task-1", title: "Ship the feature", updatedAt: now - 60_000 },
    { id: "task-2", title: "Fix the flaky test", updatedAt: now - 120_000 },
    // An older review, with writable work the owner started in its workspace.
    {
      id: "review-2",
      title: "Review example/project#9",
      updatedAt: now - 180_000,
      createdAt: now - 180_000,
      automation: "review",
    },
    {
      id: "fix-1",
      title: "Fix review feedback",
      updatedAt: now - 240_000,
      createdAt: now - 170_000,
      workspaceId: "review-2",
    },
  ].map((session) => ({ model: "gpt-6-sol", repository: "", archived: false, ...session }));

  await page.route("**/api/**", (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;

    if (path === "/api/sessions") {
      const scope = url.searchParams.get("scope") ?? "all";
      let rows = sessions;

      if (scope === "active")
        rows = sessions.filter((item) => !item.archived && item.automation !== "review");

      if (scope === "archived")
        rows = sessions.filter((item) => item.archived && item.automation !== "review");

      if (scope === "reviews") rows = sessions.filter((item) => item.automation === "review");

      if (scope === "pinned")
        rows = sessions.filter(
          (item) =>
            item.automation === "review" &&
            !item.archived &&
            "pinnedAt" in item &&
            Boolean(item.pinnedAt),
        );

      const counts = {
        active: sessions.filter((item) => !item.archived && item.automation !== "review").length,
        archived: sessions.filter((item) => item.archived && item.automation !== "review").length,
        reviews: sessions.filter((item) => item.automation === "review").length,
        all: sessions.length,
      };

      return route.fulfill({
        json: rows,
        headers: {
          ETag: `"7:${scope}"`,
          "X-Dolly-Counts": JSON.stringify(counts),
          "X-Dolly-Pinned": String(
            sessions.filter(
              (item) =>
                item.automation === "review" &&
                !item.archived &&
                "pinnedAt" in item &&
                item.pinnedAt,
            ).length,
          ),
        },
      });
    }

    if (path.startsWith("/api/sessions/") && path.endsWith("/row")) {
      const id = path.split("/").at(-2);
      const row = sessions.find((item) => item.id === id);

      return row
        ? route.fulfill({ json: row })
        : route.fulfill({ status: 404, json: { error: "Session not found" } });
    }

    if (path.startsWith("/api/sessions/") && route.request().method() === "PUT") {
      const id = path.split("/").at(-1);
      const body = route.request().postDataJSON();

      const session: { archived: boolean; pinnedAt?: number } | undefined = sessions.find(
        (item) => item.id === id,
      );

      if (session && "archived" in body) session.archived = body.archived;

      if (session && "pinned" in body) {
        if (body.pinned) session.pinnedAt = 1_000;
        else delete session.pinnedAt;
      }

      return route.fulfill({ json: { ...body, ...(body.pinned && { pinnedAt: 1_000 }) } });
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
});

test("leaves automatic reviews out of the sidebar and never opens on one", async ({ page }) => {
  await page.goto("/");

  const workspaces = page.getByRole("navigation", { name: "Workspaces", exact: true });

  // The newest session is a review, so the app opens on the newest of the others.
  await expect(page.getByRole("heading", { name: "Ship the feature", exact: true })).toBeVisible();
  // A review's workspace stays listed once writable work was started in it.
  await expect(workspaces.locator(".workspace-row")).toHaveCount(3);
  await expect(workspaces).not.toContainText("Review example/project#8");
  // It is named after, and opens, that work rather than the review.
  await expect(workspaces).not.toContainText("Review example/project#9");
  await workspaces.locator(".workspace-row").filter({ hasText: "Fix review feedback" }).click();
  await expect(
    page.getByRole("heading", { name: "Fix review feedback", exact: true }),
  ).toBeVisible();
  // The review root is not in Active, but opening its workspace loads it as the other tab.
  await expect(
    page.getByRole("button", { name: "Review example/project#9", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Review example/project#9", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Review example/project#9", exact: true }),
  ).toBeVisible();
});

test("loads the review tab on a direct workspace link", async ({ page }) => {
  await page.goto("/workspace/review-2/session/fix-1");
  await expect(
    page.getByRole("heading", { name: "Fix review feedback", exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Review example/project#9", exact: true }),
  ).toBeVisible();
});

test("shows an open review's row until another session is opened", async ({ page }) => {
  await page.goto("/workspace/review-1/session/review-1");

  const workspaces = page.getByRole("navigation", { name: "Workspaces", exact: true });

  await expect(
    page.getByRole("heading", { name: "Review example/project#8", exact: true }),
  ).toBeVisible();
  await expect(workspaces.locator(".workspace-row")).toHaveCount(4);
  await expect(workspaces.locator(".workspace-row.active")).toContainText(
    "Review example/project#8",
  );

  await workspaces.locator(".workspace-row").filter({ hasText: "Fix the flaky test" }).click();
  await expect(
    page.getByRole("heading", { name: "Fix the flaky test", exact: true }),
  ).toBeVisible();
  await expect(workspaces.locator(".workspace-row")).toHaveCount(3);
  await expect(workspaces).not.toContainText("Review example/project#8");
});

test("a pinned review appears in a fresh browser without loading every review", async ({
  page,
}) => {
  const review = {
    id: "pinned-review",
    title: "Review example/project#12",
    model: "gpt-6-sol",
    repository: "",
    updatedAt: 2,
    archived: false,
    automation: "review",
    pinnedAt: 1_000,
  };

  const work = {
    id: "pinned-work",
    title: "Fresh work",
    model: "gpt-6-sol",
    repository: "",
    updatedAt: 1,
    archived: false,
  };

  const counts = { active: 1, archived: 0, reviews: 1, all: 2 };

  const requested: string[] = [];

  await page.route("**/api/sessions*", (route) => {
    const scope = new URL(route.request().url()).searchParams.get("scope") ?? "all";
    let rows = [work, review];

    if (scope === "active") rows = [work];

    if (scope === "pinned") rows = [review];

    if (scope === "archived" || scope === "reviews") rows = [];

    requested.push(scope);

    return route.fulfill({
      json: rows,
      headers: {
        ETag: `"9:${scope}"`,
        "X-Dolly-Counts": JSON.stringify(counts),
        "X-Dolly-Pinned": "1",
      },
    });
  });

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "Fresh work", exact: true })).toBeVisible();
  const pinned = page.getByRole("navigation", { name: "Pinned workspaces", exact: true });

  await expect(pinned).toContainText("Review example/project#12");
  expect(requested).toContain("pinned");
  expect(requested).not.toContain("reviews");
});

test("refreshes a review's pin state when another device unpins it", async ({ page }) => {
  const work = {
    id: "unpin-work",
    title: "Unpin work",
    model: "gpt-6-sol",
    repository: "",
    updatedAt: 2,
    archived: false,
  };

  let pinned = true;

  let version = 10;

  const review = () => ({
    id: "unpin-review",
    title: "Review example/project#13",
    model: "gpt-6-sol",
    repository: "",
    updatedAt: 1,
    archived: false,
    automation: "review" as const,
    ...(pinned && { pinnedAt: 1_000 }),
  });

  const counts = { active: 1, archived: 0, reviews: 1, all: 2 };

  await page.route("**/api/sessions*", (route) => {
    const scope = new URL(route.request().url()).searchParams.get("scope") ?? "all";
    let rows = [work, review()];

    if (scope === "active") rows = [work];

    if (scope === "pinned") rows = pinned ? [review()] : [];

    if (scope === "archived") rows = [];

    return route.fulfill({
      json: rows,
      headers: {
        ETag: `"${version}:${scope}"`,
        "X-Dolly-Counts": JSON.stringify(counts),
        "X-Dolly-Pinned": pinned ? "1" : "0",
      },
    });
  });

  await page.goto("/workspace/unpin-review/session/unpin-review");
  const pinnedList = page.getByRole("navigation", { name: "Pinned workspaces", exact: true });

  await expect(pinnedList).toContainText("Review example/project#13");
  await page
    .getByRole("navigation", { name: "Workspaces", exact: true })
    .locator(".workspace-row")
    .filter({ hasText: "Unpin work" })
    .click();
  pinned = false;
  version = 11;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));

  await expect(pinnedList).toHaveCount(0);
});

test("a pinned review stays in the sidebar after another session is opened", async ({ page }) => {
  await page.goto("/workspace/review-1/session/review-1");

  const pinned = page.getByRole("navigation", { name: "Pinned workspaces", exact: true });
  const workspaces = page.getByRole("navigation", { name: "Workspaces", exact: true });

  await expect(
    page.getByRole("heading", { name: "Review example/project#8", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Pin workspace", exact: true }).click();
  await expect(pinned).toContainText("Review example/project#8");

  await workspaces.locator(".workspace-row").filter({ hasText: "Fix the flaky test" }).click();
  await expect(
    page.getByRole("heading", { name: "Fix the flaky test", exact: true }),
  ).toBeVisible();
  await expect(pinned).toContainText("Review example/project#8");

  // Another device, which never opened the review, lists it too.
  await page.goto("/workspace/task-2/session/task-2");
  await expect(
    page.getByRole("heading", { name: "Fix the flaky test", exact: true }),
  ).toBeVisible();
  await expect(pinned).toContainText("Review example/project#8");
});

test("archiving the writable tab in a review's workspace does not open the review", async ({
  page,
}) => {
  await page.goto("/workspace/review-2/session/fix-1");
  await expect(
    page.getByRole("heading", { name: "Fix review feedback", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Archive session", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Ship the feature", exact: true })).toBeVisible();

  // The workspace moves from Recent to Archived; its unarchived review doesn't hold it back.
  const workspaces = page.getByRole("navigation", { name: "Workspaces", exact: true });

  await expect(workspaces).not.toContainText("Fix review feedback");
  await page.getByRole("button", { name: "Archived workspaces (1)", exact: true }).click();
  await expect(workspaces).toContainText("Fix review feedback");
});
