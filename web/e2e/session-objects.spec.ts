import { expect, test } from "./browser";

const path = "/settings/session-objects";
const endpoint = `**/api${path}`;

const all = (on: boolean) => ({
  enabled: on,
  web: on,
  orchestrator: on,
  chief: on,
  automation: on,
  github: on,
});

const parent = "abc123def456";

type ParentFixture = { enabled: boolean; parents?: string[] };

test.beforeEach(async ({ page }) => {
  await page.route("**/api/auth", (route) =>
    route.fulfill({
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
    }),
  );
});

test("renders legacy, all-off and parent allowlist states without making a write", async ({
  page,
}) => {
  let payload: ParentFixture = { enabled: true };
  await page.route(endpoint, (route) => {
    expect(route.request().method()).toBe("GET");

    return route.fulfill({ json: payload });
  });

  await page.goto(path);
  await expect(page.getByText("Mixed (1 of 6 on)")).toBeVisible();
  await expect(page.getByText("All owner-hosted direct parents", { exact: true })).toBeVisible();
  await expect(page.locator("dt")).toHaveCount(6);
  await expect(page.locator("dd").first()).toHaveText("On");
  await expect(page.locator("dd").last()).toHaveText("Off");

  payload = { enabled: false, parents: [parent] };
  await page.reload();
  await expect(page.getByText("All off", { exact: true })).toBeVisible();
  await expect(page.getByText(parent, { exact: true })).toBeVisible();
  await expect(page.getByText("Ignored while the worker switch is off.")).toBeVisible();

  payload = { enabled: true, parents: [] };
  await page.reload();
  await expect(page.getByText("None (empty allowlist)")).toBeVisible();
});

test("confirms a full replacement and waits for a matching GET before success", async ({
  page,
}) => {
  const calls: string[] = [];
  const put = Promise.withResolvers<void>();
  const verify = Promise.withResolvers<void>();
  await page.route(endpoint, async (route) => {
    const method = route.request().method();
    calls.push(method);

    if (method === "PUT") {
      expect(route.request().postDataJSON()).toEqual(all(true));
      await put.promise;

      return route.fulfill({ json: all(true) });
    }

    if (!calls.includes("PUT"))
      return route.fulfill({ json: { enabled: false, parents: [parent], web: true } });
    await verify.promise;

    return route.fulfill({ json: all(true) });
  });

  await page.goto(path);
  const enable = page.getByRole("button", { name: "Enable all", exact: true });
  const disable = page.getByRole("button", { name: "Disable all", exact: true });
  await enable.click();
  const dialog = page.getByRole("dialog", { name: "Enable all session objects?" });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("replaces the entire setting");
  await expect(dialog).toContainText("removes any saved parents allowlist");
  await expect(dialog).toContainText("Existing sessions stay where they are");
  await expect(dialog).toContainText("Object-hosted descendants stay object-hosted");
  await dialog.getByRole("button", { name: "Cancel" }).click();
  expect(calls).toEqual(["GET", "GET"]);

  await enable.click();
  await dialog.getByRole("button", { name: "Enable all" }).click();
  await expect(page.getByText("Saving and checking live settings…")).toBeVisible();
  await expect(enable).toBeDisabled();
  await expect(disable).toBeDisabled();
  await expect.poll(() => calls).toEqual(["GET", "GET", "GET", "PUT"]);
  put.resolve();

  await expect.poll(() => calls).toEqual(["GET", "GET", "GET", "PUT", "GET"]);
  await expect(enable).toBeDisabled();
  await expect(page.getByText(/Saved and verified/)).toHaveCount(0);
  verify.resolve();

  await expect(page.getByText("Saved and verified: all on.")).toBeVisible();
  await expect(page.getByText("All on", { exact: true })).toBeVisible();
  await expect(page.getByText(parent, { exact: true })).toHaveCount(0);
  await enable.click();
  await expect(dialog).toContainText(
    "The live settings already match. You can still reapply them.",
  );
  await expect(dialog.getByRole("button", { name: "Enable all" })).not.toBeDisabled();
});

test("a pending save and its readback survive leaving the settings page", async ({ page }) => {
  const commit = Promise.withResolvers<void>();
  const calls: string[] = [];
  let on = false;
  await page.route(endpoint, async (route) => {
    const method = route.request().method();
    calls.push(method);

    if (method === "PUT") {
      await commit.promise;
      on = true;
    }

    return route.fulfill({ json: all(on) });
  });

  try {
    await page.goto(path);
    await page.getByRole("button", { name: "Enable all" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Enable all" }).click();
    await expect.poll(() => calls).toEqual(["GET", "GET", "PUT"]);
    await page.getByRole("link", { name: "Automations", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Automations", exact: true })).toBeVisible();
    await page.getByRole("link", { name: "Session objects", exact: true }).click();
    await expect(page.getByText("Saving and checking live settings…")).toBeVisible();
    await expect(page.getByRole("button", { name: "Enable all" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Disable all" })).toBeDisabled();
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    expect(calls).toEqual(["GET", "GET", "PUT"]);
    commit.resolve();

    await expect(page.getByText("Saved and verified: all on.")).toBeVisible();
    await expect(page.getByText("All on", { exact: true })).toBeVisible();
    expect(calls).toEqual(["GET", "GET", "PUT", "GET"]);
  } finally {
    commit.resolve();
  }
});

for (const rejected of [false, true]) {
  test(`returning after an off-page ${rejected ? "rejected" : "successful"} save reads fresh state`, async ({
    page,
  }) => {
    const commit = Promise.withResolvers<void>();
    const refresh = Promise.withResolvers<void>();
    const calls: string[] = [];
    let on = false;
    await page.route("**/api/automations", (route) => route.fulfill({ json: { automations: [] } }));
    await page.route(endpoint, async (route) => {
      const method = route.request().method();
      calls.push(method);

      if (method === "PUT") {
        await commit.promise;

        if (rejected) return route.fulfill({ status: 403, json: { error: "Forbidden origin" } });
        on = true;
      }

      if (calls.length === 5) await refresh.promise;

      return route.fulfill({ json: all(on) });
    });

    try {
      await page.goto(path);
      await page.getByRole("button", { name: "Enable all" }).click();
      await page.getByRole("dialog").getByRole("button", { name: "Enable all" }).click();
      await expect.poll(() => calls).toEqual(["GET", "GET", "PUT"]);
      await page.getByRole("link", { name: "Automations", exact: true }).click();
      await expect(page.getByRole("heading", { name: "Automations", exact: true })).toBeVisible();
      commit.resolve();
      await expect.poll(() => calls).toEqual(["GET", "GET", "PUT", "GET"]);
      await expect
        .poll(() =>
          page.evaluate(
            (url) => performance.getEntriesByName(new URL(url, location.href).href).length,
            `/api${path}`,
          ),
        )
        .toBe(4);
      on = rejected;
      await page.getByRole("link", { name: "Session objects", exact: true }).click();
      await expect(page.getByText("Loading live settings…")).toBeVisible();
      await expect(page.getByRole("button", { name: "Enable all" })).toBeDisabled();
      await expect(page.getByRole("button", { name: "Disable all" })).toBeDisabled();
      await expect.poll(() => calls).toEqual(["GET", "GET", "PUT", "GET", "GET"]);
      refresh.resolve();
      await expect(page.getByText(rejected ? "All on" : "All off", { exact: true })).toBeVisible();
      await expect(page.getByRole("alert")).toHaveCount(0);
      await expect(page.getByText(/Saved and verified/)).toHaveCount(0);
      await expect(page.getByRole("button", { name: "Enable all" })).not.toBeDisabled();
    } finally {
      commit.resolve();
      refresh.resolve();
    }
  });
}

test("refreshes before confirmation and derives its no-op message from that read", async ({
  page,
}) => {
  const refresh = Promise.withResolvers<void>();
  let reads = 0;
  await page.route(endpoint, async (route) => {
    expect(route.request().method()).toBe("GET");
    reads += 1;

    if (reads === 1) return route.fulfill({ json: all(false) });
    await refresh.promise;

    return route.fulfill({ json: all(true) });
  });

  try {
    await page.goto(path);
    await expect(page.getByText("All off", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Disable all" }).click();
    await expect.poll(() => reads).toBe(2);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Enable all" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Disable all" })).toBeDisabled();
    refresh.resolve();

    const dialog = page.getByRole("dialog", { name: "Disable all session objects?" });
    await expect(dialog).toBeVisible();
    await expect(dialog).not.toContainText("The live settings already match");
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("button", { name: "Disable all" })).toBeFocused();
    await expect(page.getByText("All on", { exact: true })).toBeVisible();
  } finally {
    refresh.resolve();
  }
});

test("revalidates on focus and when the tab becomes visible", async ({ page }) => {
  let on = false;
  let reads = 0;
  await page.route(endpoint, (route) => {
    expect(route.request().method()).toBe("GET");
    reads += 1;

    return route.fulfill({ json: all(on) });
  });

  await page.goto(path);
  await expect(page.getByText("All off", { exact: true })).toBeVisible();
  on = true;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(page.getByText("All on", { exact: true })).toBeVisible();
  on = false;
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(page.getByText("All off", { exact: true })).toBeVisible();
  expect(reads).toBe(3);
});

test("returning to the tab supersedes a pending confirmation read", async ({ page }) => {
  const release = Promise.withResolvers<void>();
  let reads = 0;
  let on = false;
  await page.route(endpoint, async (route) => {
    expect(route.request().method()).toBe("GET");
    reads += 1;
    const setting = all(on);

    if (reads === 2) await release.promise;

    return route.fulfill({ json: setting });
  });

  try {
    await page.goto(path);
    await expect(page.getByText("All off", { exact: true })).toBeVisible();
    const disable = page.getByRole("button", { name: "Disable all", exact: true });
    await disable.click();
    await expect.poll(() => reads).toBe(2);
    on = true;
    await page.evaluate(() => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    release.resolve();

    await expect(page.getByText("All on", { exact: true })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await disable.click();
    const dialog = page.getByRole("dialog", { name: "Disable all session objects?" });
    await expect(dialog).toBeVisible();
    await expect(dialog).not.toContainText("The live settings already match");
  } finally {
    release.resolve();
  }
});

test("keyboard confirmation moves focus to the saving and result messages", async ({ page }) => {
  const commit = Promise.withResolvers<void>();
  let on = false;
  await page.route(endpoint, async (route) => {
    if (route.request().method() === "PUT") {
      await commit.promise;
      on = true;
    }

    return route.fulfill({ json: all(on) });
  });

  try {
    await page.goto(path);
    await expect(page.getByText("All off", { exact: true })).toBeVisible();
    await page.getByRole("button", { name: "Enable all" }).press("Enter");
    await page.getByRole("dialog").getByRole("button", { name: "Enable all" }).press("Enter");
    await expect(page.getByText("Saving and checking live settings…")).toBeFocused();
    commit.resolve();
    await expect(page.getByText("Saved and verified: all on.")).toBeFocused();
  } finally {
    commit.resolve();
  }
});

for (const failure of [
  "mismatch",
  "forbidden",
  "invalid",
  "network",
  "write 5xx",
  "readback",
] as const) {
  test(`never reports success on ${failure} and refreshes the live values`, async ({ page }) => {
    const calls: string[] = [];
    await page.route(endpoint, (route) => {
      const method = route.request().method();
      calls.push(method);

      if (method === "PUT") {
        expect(route.request().postDataJSON()).toEqual(all(false));

        if (failure === "forbidden")
          return route.fulfill({ status: 403, json: { error: "Forbidden origin" } });

        if (failure === "invalid")
          return route.fulfill({ status: 400, json: { error: "Invalid settings" } });

        if (failure === "network") return route.abort();

        if (failure === "write 5xx")
          return route.fulfill({ status: 502, json: { error: "Write failed" } });

        return route.fulfill({ json: all(false) });
      }

      if (!calls.includes("PUT")) return route.fulfill({ json: all(true) });

      if (failure === "readback" && calls.length === 4)
        return route.fulfill({ status: 502, json: { error: "Read failed" } });

      if (failure === "write 5xx" || failure === "readback")
        return route.fulfill({ json: all(false) });

      return route.fulfill({ json: { enabled: false, parents: [], github: true } });
    });

    await page.goto(path);
    await page.getByRole("button", { name: "Disable all", exact: true }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Disable all" }).click();

    const message = {
      mismatch: "Saved value doesn't match",
      forbidden: "HTTP 403: Forbidden origin",
      invalid: "HTTP 400: Invalid settings",
      network: "Network error:",
      "write 5xx": "HTTP 502: Write failed",
      readback: "HTTP 502: Read failed",
    }[failure];

    await expect(page.getByRole("alert")).toContainText(message);
    await expect(page.getByText(/Saved and verified/)).toHaveCount(0);
    expect(calls).toEqual(["GET", "GET", "PUT", "GET"]);

    if (failure === "readback") {
      await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Disable all" })).toBeDisabled();
      await expect(page.getByRole("button", { name: "Enable all" })).toBeDisabled();
      await expect(page.locator("dt")).toHaveCount(0);
      await page.getByRole("button", { name: "Retry" }).click();
      await expect(page.getByText("All off", { exact: true })).toBeVisible();
      await expect(page.getByRole("button", { name: "Enable all" })).not.toBeDisabled();
      await expect(page.getByRole("button", { name: "Disable all" })).not.toBeDisabled();
      await expect(page.getByRole("alert")).toHaveCount(0);
      await expect(page.getByText(/Saved and verified/)).toHaveCount(0);
      expect(calls).toEqual(["GET", "GET", "PUT", "GET", "GET"]);
    } else if (failure === "write 5xx") {
      await expect(page.getByText("All off", { exact: true })).toBeVisible();
    } else {
      await expect(page.getByText("Mixed (1 of 6 on)")).toBeVisible();
      await expect(page.getByText("None (empty allowlist)")).toBeVisible();
    }
  });
}

for (const mode of [401, 403, 500, "malformed", "network"] as const) {
  test(`unreadable settings (${mode}) disable both actions until a retry succeeds`, async ({
    page,
  }) => {
    let retry = false;
    await page.route(endpoint, (route) => {
      expect(route.request().method()).toBe("GET");

      if (retry) return route.fulfill({ json: { enabled: false } });

      if (mode === "network") return route.abort();

      if (mode === "malformed") return route.fulfill({ json: { enabled: "yes" } });

      return route.fulfill({ status: mode, json: { error: "Read denied" } });
    });

    await page.goto(path);
    await expect(page.getByRole("alert")).toContainText("Could not read live session objects.");
    await expect(page.getByRole("button", { name: "Enable all" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Disable all" })).toBeDisabled();
    await expect(page.locator("dt")).toHaveCount(0);
    retry = true;
    await page.getByRole("button", { name: "Retry" }).click();
    await expect(page.getByText("All off", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Enable all" })).not.toBeDisabled();
    await expect(page.getByRole("alert")).toHaveCount(0);
  });
}
