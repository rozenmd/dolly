import * as Schema from "effect/Schema";
import { expect, test } from "./browser";

const github = {
  connected: true,
  owner: "octocat",
  appSlug: "dolly-test",
  installUrl: "https://github.com/apps/dolly-test/installations/new",
  settingsUrl: "https://github.com/settings/apps/dolly-test",
  ingress: "https://dolly-ingress.example.workers.dev/hooks/github",
  senders: ["octocat"],
};

const KeyChange = Schema.Struct({ key: Schema.String });
const goodKey = `oc_sk_${"g".repeat(40)}`;

test("connects OpenCode Go with an API key, shows its usage and models, and disconnects", async ({
  page,
}) => {
  let connected = false;
  const saved: string[] = [];
  let deleted = 0;

  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();

    if (path === "/api/auth")
      return route.fulfill({ json: { github, ownerClaimed: true, user: { login: "octocat" } } });

    if (path === "/api/auth/chatgpt") return route.fulfill({ json: { state: "not_connected" } });

    if (path === "/api/auth/anthropic")
      return route.fulfill({ json: { connected: false, transport: "direct" } });

    if (path === "/api/auth/opencode-go" && method === "PUT") {
      const { key } = Schema.decodeUnknownSync(KeyChange)(route.request().postDataJSON());
      saved.push(key);

      // The Worker checks the key with Go first: a wrong one comes back as an error.
      if (key !== goodKey)
        return route.fulfill({
          status: 400,
          json: {
            error: "OpenCode rejected this key. Create a new API key in the OpenCode Console.",
          },
        });

      connected = true;

      return route.fulfill({ json: { connected } });
    }

    if (path === "/api/auth/opencode-go" && method === "DELETE") {
      deleted += 1;
      connected = false;

      return route.fulfill({ json: { connected } });
    }

    if (path === "/api/auth/opencode-go") return route.fulfill({ json: { connected } });

    if (path === "/api/settings/model")
      return route.fulfill({
        json: {
          model: null,
          effective: connected ? "opencode-go/kimi-k3.1-pro" : "gpt-6-luna",
          thinkingLevel: "medium",
          speed: "standard",
          autoFallback: true,
          ultrafastAvailable: false,
        },
      });

    if (path === "/api/usage")
      return route.fulfill({
        json: {
          providers: [
            { providerId: "openai", connected: false, usage: null },
            { providerId: "anthropic", connected: false, usage: null },
            connected
              ? {
                  providerId: "opencode-go",
                  connected: true,
                  usage: {
                    windows: [
                      { label: "5h", usedPercent: 30, resetsAt: Date.now() + 3_600_000 },
                      { label: "7d", usedPercent: 12, resetsAt: Date.now() + 86_400_000 },
                      { label: "Monthly", usedPercent: 50, resetsAt: Date.now() + 864_000_000 },
                    ],
                    observedAt: Date.now(),
                    source: "live",
                  },
                }
              : { providerId: "opencode-go", connected: false, usage: null },
          ],
        },
      });

    return route.fulfill({ status: 404, json: { error: "unexpected" } });
  });

  await page.goto("/settings/models", { waitUntil: "networkidle" });

  const row = page.getByLabel("OpenCode Go connection");
  await expect(row).toContainText("Not connected");
  await row.getByRole("button", { name: "Connect" }).click();

  const field = page.getByLabel("OpenCode API key");
  await field.fill("oc_sk_wrong-key-for-this-test");
  await page.getByRole("button", { name: "Save key" }).click();
  await expect(page.getByText("OpenCode rejected this key")).toBeVisible();
  await expect(row).toContainText("Not connected");

  await field.fill(goodKey);
  await page.getByRole("button", { name: "Save key" }).click();
  await expect(row).toContainText("Connected");
  await expect(row.getByRole("button", { name: "Test" })).toBeVisible();
  await expect(page.getByLabel("OpenCode API key")).toHaveCount(0);
  expect(saved).toEqual(["oc_sk_wrong-key-for-this-test", goodKey]);

  // Its limits join the usage list, and new sessions default to its model.
  await expect(page.getByText("Monthly")).toBeVisible();
  await expect(
    page.getByText("New sessions use Kimi K3.1 Pro unless you pick another"),
  ).toBeVisible();

  await page.locator("#default-model").click();
  await expect(page.getByText("OpenCode Go", { exact: true }).last()).toBeVisible();
  await expect(page.getByRole("option", { name: "Kimi K3.1 Pro" })).toBeVisible();
  await expect(page.getByRole("option", { name: "Qwen3.8 Flash" })).toBeVisible();
  await page.keyboard.press("Escape");

  await page.evaluate(() => {
    window.confirm = () => true;
  });
  await row.getByRole("button", { name: "Disconnect" }).click();
  await expect(row).toContainText("Not connected");
  expect(deleted).toBe(1);
});
