import * as Schema from "effect/Schema";
import { expect, test } from "./browser";

const auth = {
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
};

const PreferencesBody = Schema.Struct({ busySend: Schema.Literals(["steer", "queue"]) });

test("Settings > Account picks what Enter does while the agent works, defaulting to steer, saved on the server", async ({
  page,
}) => {
  // The owner's preferences as the server keeps them.
  let saved = { chiefWorkspacesOpen: true, busySend: "steer" };
  const writes: unknown[] = [];

  await page.route("**/api/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;

    if (path === "/api/auth") return route.fulfill({ json: auth });

    if (path === "/api/settings/preferences") {
      if (request.method() === "PUT") {
        const body = Schema.decodeUnknownSync(PreferencesBody)(request.postDataJSON());
        writes.push(body);
        saved = { ...saved, ...body };
      }

      return route.fulfill({ json: saved });
    }

    return route.fulfill({ json: {} });
  });

  await page.goto("/settings/account", { waitUntil: "networkidle" });

  const picker = page.getByRole("button", { name: "While the agent is working" });
  await expect(picker).toContainText("Steer into running turn");

  await picker.click();
  await page.getByRole("option", { name: /Queue after run finishes/ }).click();
  await expect(picker).toContainText("Queue after run finishes");
  await expect.poll(() => writes).toEqual([{ busySend: "queue" }]);

  // Nothing is kept in the browser: a fresh load reads the choice back from the server.
  expect(
    await page.evaluate(() => Object.keys(localStorage).filter((key) => /busy/i.test(key))),
  ).toEqual([]);
  await page.reload({ waitUntil: "networkidle" });
  await expect(picker).toContainText("Queue after run finishes");
});

test("a refused save says so and shows the choice the server kept", async ({ page }) => {
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;

    if (path === "/api/auth") return route.fulfill({ json: auth });

    if (path === "/api/settings/preferences")
      return request.method() === "PUT"
        ? route.fulfill({ status: 503, json: { error: "Storage is unavailable" } })
        : route.fulfill({ json: { chiefWorkspacesOpen: true, busySend: "steer" } });

    return route.fulfill({ json: {} });
  });

  await page.goto("/settings/account", { waitUntil: "networkidle" });

  const picker = page.getByRole("button", { name: "While the agent is working" });
  await expect(picker).toContainText("Steer into running turn");

  await picker.click();
  await page.getByRole("option", { name: /Queue after run finishes/ }).click();
  await expect(page.getByRole("alert")).toContainText("Storage is unavailable");
  await expect(picker).toContainText("Steer into running turn");
});

test("a slow read never overwrites a newer one", async ({ page }) => {
  // The server holds Queue when the first read starts; the owner then switches to Steer elsewhere.
  let busySend = "queue";
  let reads = 0;
  let releaseFirst = () => {};

  const firstHeld = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;

    if (path === "/api/auth") return route.fulfill({ json: auth });

    if (path === "/api/settings/preferences") {
      const answer = { chiefWorkspacesOpen: true, busySend };
      reads++;

      if (reads === 1) await firstHeld;

      return route.fulfill({ json: answer });
    }

    return route.fulfill({ json: {} });
  });

  await page.goto("/settings/account");

  const picker = page.getByRole("button", { name: "While the agent is working" });
  await expect(picker).toBeDisabled();
  await expect.poll(() => reads).toBe(1);

  // Changed in another browser; returning to this tab reads it again.
  busySend = "steer";
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await expect(picker).toContainText("Steer into running turn");

  // The first read's stale answer arrives last and is ignored.
  releaseFirst();
  await expect.poll(() => reads).toBe(2);
  await page.waitForTimeout(500);
  await expect(picker).toContainText("Steer into running turn");
});
