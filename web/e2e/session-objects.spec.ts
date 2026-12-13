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

    if (calls.length === 1)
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
  expect(calls).toEqual(["GET"]);

  await enable.click();
  await dialog.getByRole("button", { name: "Enable all" }).click();
  await expect(page.getByText("Saving and checking live settings…")).toBeVisible();
  await expect(enable).toBeDisabled();
  await expect(disable).toBeDisabled();
  await expect.poll(() => calls).toEqual(["GET", "PUT"]);
  put.resolve();

  await expect.poll(() => calls).toEqual(["GET", "PUT", "GET"]);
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

for (const failure of ["mismatch", "forbidden", "invalid", "network", "readback"] as const) {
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

        return route.fulfill({ json: all(false) });
      }

      if (calls.length === 1) return route.fulfill({ json: all(true) });

      if (failure === "readback")
        return route.fulfill({ status: 502, json: { error: "Read failed" } });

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
      readback: "HTTP 502: Read failed",
    }[failure];

    await expect(page.getByRole("alert")).toContainText(message);
    await expect(page.getByText(/Saved and verified/)).toHaveCount(0);
    expect(calls).toEqual(["GET", "PUT", "GET"]);

    if (failure === "readback") {
      await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Disable all" })).toBeDisabled();
      await expect(page.locator("dt")).toHaveCount(0);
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
