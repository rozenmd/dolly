import { expect, test, type WebSocketRoute } from "./browser";

const task = { id: "task", model: "gpt-6-sol", repository: "", title: "Original", updatedAt: 1 };
let connected = Promise.withResolvers<WebSocketRoute>();
let version = 1;
let reads: string[] = [];

test.beforeEach(async ({ page }) => {
  connected = Promise.withResolvers<WebSocketRoute>();
  reads = [];
  version = 1;
  await page.routeWebSocket("**/api/events", (socket) => {
    connected.resolve(socket);
  });
  await page.routeWebSocket("**/api/sessions/*/events", (socket) =>
    socket.send(JSON.stringify({ entries: [], docs: {} })),
  );
  await page.route("**/api/**", (route) => {
    const url = new URL(route.request().url());

    if (url.pathname === "/api/auth")
      return route.fulfill({
        json: {
          github: {
            connected: true,
            owner: "octocat",
            appSlug: "test",
            installUrl: "",
            settingsUrl: "",
            ingress: null,
            senders: [],
          },
          ownerClaimed: true,
          user: { login: "octocat" },
        },
      });

    if (url.pathname === "/api/sessions") {
      const scope = url.searchParams.get("scope");
      reads.push(`${scope}:${route.request().headers()["if-none-match"] ?? "none"}`);

      return route.fulfill({
        json:
          scope === "active"
            ? [{ ...task, activity: "old activity", sidebarParentId: "projected" }]
            : [],
        headers: { ETag: `"${version}:${scope}"` },
      });
    }

    return route.fulfill({ json: { state: "connected" } });
  });
});

test("replaces held rows, skips unloaded rows and coalesces version invalidations", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  (await connected.promise).send(
    JSON.stringify({
      type: "sessions",
      previous: 1,
      version: 2,
      rows: [{ ...task, title: "Renamed" }],
    }),
  );
  await expect(page.getByRole("heading", { name: "Renamed", exact: true })).toBeVisible();
  (await connected.promise).send(
    JSON.stringify({
      type: "sessions",
      previous: 2,
      version: 3,
      sessions: [{ id: "not-loaded", activity: "Working" }],
    }),
  );
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("dolly.sessions.version.v1")))
    .toBe("3");
  expect(
    await page.evaluate(() => JSON.parse(localStorage.getItem("dolly.sessions.cache.v1") ?? "[]")),
  ).toEqual([{ ...task, title: "Renamed", sidebarParentId: "projected" }]);
  (await connected.promise).send(
    JSON.stringify({
      type: "sessions",
      previous: 3,
      version: 4,
      rows: [{ ...task, id: "other-scope" }],
      activities: [{ id: task.id, activity: "Mixed activity" }],
    }),
  );
  await expect
    .poll(() =>
      page.evaluate(
        () => JSON.parse(localStorage.getItem("dolly.sessions.cache.v1") ?? "[]")[0]?.activity,
      ),
    )
    .toBe("Mixed activity");
  expect(reads).toEqual(["active:none"]);
  version = 7;

  for (let i = 5; i <= 7; i++)
    (await connected.promise).send(JSON.stringify({ type: "sessions", version: i }));
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  await page.waitForTimeout(250);
  expect(reads).toEqual(["active:none", 'active:"4:active"']);
});

test("uses a weak scoped ETag on the next conditional read, not a different scope's tag", async ({
  page,
}) => {
  const validators: (string | undefined)[] = [];
  await page.route("**/api/sessions*", (route) => {
    validators.push(route.request().headers()["if-none-match"]);

    if (validators.length === 2)
      return route.fulfill({ status: 304, headers: { ETag: 'W/"42:active"' } });
    const tag = validators.length === 1 ? 'W/"42:active"' : '"900:archived"';

    return route.fulfill({ json: [task], headers: { ETag: tag } });
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  const focus = () => page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await focus();
  await expect.poll(() => validators.length).toBe(2);
  // A new version after that 304 still applies against its confirmed body.
  (await connected.promise).send(
    JSON.stringify({
      type: "sessions",
      previous: 42,
      version: 43,
      rows: [{ ...task, title: "Confirmed" }],
    }),
  );
  await expect(page.getByRole("heading", { name: "Confirmed", exact: true })).toBeVisible();
  await focus();
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  await focus();
  await expect.poll(() => validators).toEqual([undefined, '"42:active"', '"43:active"', undefined]);
});

test("a full response newer than a racing delta installs its body, not just its validator", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await page.route("**/api/sessions*", async (route) => {
    started.resolve();
    await release.promise;

    return route.fulfill({ json: [{ ...task, title: "Newest" }], headers: { ETag: '"3:active"' } });
  });

  try {
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await started.promise;
    (await connected.promise).send(
      JSON.stringify({
        type: "sessions",
        previous: 1,
        version: 2,
        rows: [{ ...task, title: "Intermediate" }],
      }),
    );
    await expect(page.getByRole("heading", { name: "Intermediate", exact: true })).toBeVisible();
  } finally {
    release.resolve();
  }

  await expect(page.getByRole("heading", { name: "Newest", exact: true })).toBeVisible();
});

test("a refused list ignores feed, poll and focus noise until focus returns", async ({ page }) => {
  await page.addInitScript(() => {
    const browser: Window = window;
    const interval = browser.setInterval;
    browser.setInterval = (fn, ms, ...args) => interval(fn, ms === 60_000 ? 200 : ms, ...args);
  });
  let calls = 0;
  await page.route("**/api/sessions*", (route) =>
    ++calls === 1
      ? route.fulfill({ status: 403, json: { error: "Refused" } })
      : route.fulfill({ json: [task] }),
  );
  await page.goto("/");
  await expect(page.getByRole("alert")).toContainText("Could not sync sessions");
  (await connected.promise).send(JSON.stringify({ type: "sessions", version: 2 }));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.waitForTimeout(450);
  expect(calls).toBe(1);
  await page.evaluate(() => {
    window.dispatchEvent(new Event("blur"));
    window.dispatchEvent(new Event("focus"));
  });
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
});

test("a first archived read racing a delta catches up; a later lazy read keeps its validator", async ({
  page,
}) => {
  const release = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  const archived = { ...task, id: "archive", title: "Archived task", archived: true };
  const validators: (string | undefined)[] = [];
  await page.route("**/api/sessions?scope=archived", async (route) => {
    validators.push(route.request().headers()["if-none-match"]);
    const captured = version;

    if (validators.length === 1) {
      started.resolve();
      await release.promise;
    }

    return route.fulfill({
      json: [{ ...archived, title: `Archive v${captured}` }],
      headers: { ETag: `"${captured}:archived"` },
    });
  });
  await page.goto("/");
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  const archive = page.getByRole("button", { name: /Archived workspaces/ });

  try {
    await archive.click();
    await started.promise;
    version = 2;
    (await connected.promise).send(
      JSON.stringify({ type: "sessions", previous: 1, version, rows: [archived] }),
    );
    await expect
      .poll(() => page.evaluate(() => localStorage.getItem("dolly.sessions.version.v1")))
      .toBe("2");
  } finally {
    release.resolve();
  }

  await expect(page.getByRole("navigation", { name: "Workspaces", exact: true })).toContainText(
    "Archive v2",
  );
  await page.getByRole("button", { name: "Back to recent" }).click();
  version = 3;
  (await connected.promise).send(
    JSON.stringify({ type: "sessions", previous: 2, version, sessions: [{ id: task.id }] }),
  );
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("dolly.sessions.version.v1")))
    .toBe("3");
  version = 4;
  (await connected.promise).send(JSON.stringify({ type: "sessions", version }));
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("dolly.sessions.version.v1")))
    .toBe("4");
  expect(validators).toEqual([undefined, undefined]);
  await archive.click();
  await expect(page.getByRole("navigation", { name: "Workspaces", exact: true })).toContainText(
    "Archive v4",
  );
  expect(validators).toEqual([undefined, undefined, '"3:archived"']);
});

test("a cached startup validates first and coalesces the feed burst its 304 didn't cover", async ({
  page,
}) => {
  await page.addInitScript((row) => {
    localStorage.setItem("dolly.sessions.cache.v1", JSON.stringify([row]));
    localStorage.setItem("dolly.sessions.version.v1", "40");
  }, task);
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const validators: (string | undefined)[] = [];
  await page.route("**/api/sessions*", async (route) => {
    validators.push(route.request().headers()["if-none-match"]);

    if (validators.length === 1) {
      await first.promise;

      return route.fulfill({ status: 304, headers: { ETag: '"40:active"' } });
    }

    await second.promise;

    return route.fulfill({
      json: [{ ...task, title: "Authoritative" }],
      headers: { ETag: '"46:active"' },
    });
  });

  try {
    await page.goto("/");
    await expect.poll(() => validators.length).toBe(1);
    (await connected.promise).send(
      JSON.stringify({
        type: "sessions",
        previous: 40,
        version: 41,
        rows: [{ ...task, title: "Provisional" }],
      }),
    );
    (await connected.promise).send(JSON.stringify({ type: "sessions", version: 42 }));
    first.resolve();
    await expect.poll(() => validators.length).toBe(2);

    for (let v = 43; v <= 46; v++)
      (await connected.promise).send(JSON.stringify({ type: "sessions", version: v }));
    second.resolve();
    await expect(page.getByRole("heading", { name: "Authoritative", exact: true })).toBeVisible();
    await page.waitForTimeout(200);
    expect(validators).toEqual(['"40:active"', '"40:active"']);
  } finally {
    first.resolve();
    second.resolve();
  }
});

test("keeps Archived when it finishes before same-version Active startup", async ({ page }) => {
  const release = Promise.withResolvers<void>();
  const archive = { ...task, id: "old", title: "Earlier work", archived: true };
  let archivedReads = 0;
  await page.route("**/api/sessions?scope=active", async (route) => {
    await release.promise;

    return route.fulfill({ json: [task], headers: { ETag: '"1:active"' } });
  });
  await page.route("**/api/sessions?scope=archived", (route) => {
    archivedReads++;

    return route.fulfill({ json: [archive], headers: { ETag: '"1:archived"' } });
  });
  const navigation = page.getByRole("navigation", { name: "Workspaces", exact: true });

  try {
    await page.goto("/");
    await page.getByRole("button", { name: /Archived workspaces/ }).click();
    await expect(navigation).toContainText(archive.title);
  } finally {
    release.resolve();
  }

  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  await expect(navigation).toContainText(archive.title);
  expect(archivedReads).toBe(1);
});

test("retries a discarded Pinned refresh after a concurrent Archived refusal", async ({ page }) => {
  const review = {
    ...task,
    id: "review",
    title: "Pinned review",
    automation: "review",
    pinnedAt: 1,
  };

  const release = Promise.withResolvers<void>();
  const discarded = Promise.withResolvers<void>();
  const pinned: (string | undefined)[] = [];
  const archived: (string | undefined)[] = [];
  await page.route("**/api/sessions?scope=active", (route) => {
    const headers = { ETag: `"${version}:active"`, "X-Dolly-Pinned": version === 1 ? "1" : "0" };

    return route.request().headers()["if-none-match"] === headers.ETag
      ? route.fulfill({ status: 304, headers })
      : route.fulfill({ json: [task], headers });
  });
  await page.route("**/api/sessions?scope=pinned", async (route) => {
    pinned.push(route.request().headers()["if-none-match"]);

    if (pinned.length === 2) await release.promise;
    await route.fulfill({
      json: version === 1 ? [review] : [],
      headers: { ETag: `"${version}:pinned"` },
    });

    if (pinned.length === 2) discarded.resolve();
  });
  await page.route("**/api/sessions?scope=archived", (route) => {
    archived.push(route.request().headers()["if-none-match"]);

    return archived.length === 2
      ? route.fulfill({ status: 403, json: { error: "Refused" } })
      : route.fulfill({ json: [], headers: { ETag: `"${version}:archived"` } });
  });

  try {
    await page.goto("/");
    await expect
      .poll(() =>
        page.evaluate(
          (title) => localStorage.getItem("dolly.sessions.cache.v1")?.includes(title),
          review.title,
        ),
      )
      .toBe(true);
    await page.getByRole("button", { name: /Archived workspaces/ }).click();
    await expect.poll(() => archived.length).toBe(1);
    version = 2;
    (await connected.promise).send(JSON.stringify({ type: "sessions", version }));
    await expect(page.getByRole("alert")).toContainText("Refused");
    await expect.poll(() => pinned.length).toBe(2);
  } finally {
    release.resolve();
  }

  await discarded.promise;
  // Dispatch recovery only after the routed result has been consumed by loadScope.
  await page.waitForTimeout(100);
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expect.poll(() => pinned).toEqual([undefined, '"1:pinned"', '"1:pinned"']);
  await expect
    .poll(() =>
      page.evaluate(
        (title) => localStorage.getItem("dolly.sessions.cache.v1")?.includes(title),
        review.title,
      ),
    )
    .toBe(false);
});

test("accepts Active startup after the server resets below the cached validator", async ({
  page,
}) => {
  await page.addInitScript((row) => {
    localStorage.setItem(
      "dolly.sessions.cache.v1",
      JSON.stringify([{ ...row, title: "Before reset" }]),
    );
    localStorage.setItem("dolly.sessions.version.v1", "200");
  }, task);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: task.title, exact: true })).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem("dolly.sessions.version.v1")))
    .toBe("1");
  await page.waitForTimeout(250);
  expect(reads).toEqual(['active:"200:active"']);
});
