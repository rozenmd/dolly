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
