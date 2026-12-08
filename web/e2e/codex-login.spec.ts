import { expect, test } from "./browser";

/**
 * The Codex sign-in beside Sign in with ChatGPT. Dolly shows a device code to enter at ChatGPT and
 * polls its Worker; the account keeps the connected-app sign-in on the same page. With both
 * connected, a picker chooses which sign-in ChatGPT models use.
 */
test("connects Codex beside Sign in with ChatGPT, chooses between them and signs out", async ({
  page,
}) => {
  const github = {
    connected: true,
    owner: "octocat",
    appSlug: "dolly-test",
    installUrl: "https://github.com/apps/dolly-test/installations/new",
    settingsUrl: "https://github.com/settings/apps/dolly-test",
    ingress: "https://dolly-ingress.example.workers.dev/hooks/github",
    senders: ["octocat"],
  };

  let codexConnected = false;
  let started = false;
  let polls = 0;
  let choice: "connected-app" | "codex" = "connected-app";
  const savedChoices: string[] = [];
  let signedOut = 0;

  const signInStatus = () => ({
    signIn: choice,
    active: codexConnected ? choice : "connected-app",
  });

  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();

    if (path === "/api/auth")
      return route.fulfill({ json: { github, ownerClaimed: true, user: { login: "octocat" } } });

    if (path === "/api/auth/chatgpt") return route.fulfill({ json: { state: "connected" } });

    if (path === "/api/auth/chatgpt/sign-in") {
      if (method === "PUT") {
        // SAFETY: the page sends the only two values the API accepts; the fixture records them.
        const body = route.request().postDataJSON() as { signIn: "connected-app" | "codex" };

        savedChoices.push(body.signIn);
        choice = body.signIn;

        return route.fulfill({ json: signInStatus() });
      }

      return route.fulfill({ json: signInStatus() });
    }

    if (path === "/api/auth/codex") {
      if (method === "DELETE") {
        signedOut += 1;
        codexConnected = false;

        return route.fulfill({ json: { state: "not_connected" } });
      }

      if (method === "POST") {
        started = true;

        return route.fulfill({
          json: {
            state: "awaiting_code",
            verificationUri: "https://auth.openai.com/codex/device",
            userCode: "ABCD-1234",
            expiresAt: Date.now() + 900_000,
            pollAfterSeconds: 1,
          },
        });
      }

      // Before a sign-in starts there is nothing pending; after it, the code waits for approval.
      if (!started) return route.fulfill({ json: { state: "not_connected" } });
      polls += 1;

      if (polls <= 2)
        return route.fulfill({
          json: {
            state: "awaiting_code",
            verificationUri: "https://auth.openai.com/codex/device",
            userCode: "ABCD-1234",
            expiresAt: Date.now() + 900_000,
            pollAfterSeconds: 1,
          },
        });

      codexConnected = true;

      return route.fulfill({ json: { state: "connected" } });
    }

    if (path === "/api/auth/anthropic")
      return route.fulfill({ json: { connected: false, transport: "direct" } });

    if (path === "/api/auth/opencode-go") return route.fulfill({ json: { connected: false } });

    if (path === "/api/settings/model")
      return route.fulfill({
        json: {
          model: null,
          effective: "gpt-6-luna",
          thinkingLevel: "medium",
          speed: "standard",
          autoFallback: true,
          ultrafastAvailable: false,
          usable: true,
          fallback: { model: null, thinkingLevel: null, speed: null, usable: true },
        },
      });

    if (path === "/api/usage")
      return route.fulfill({
        json: {
          providers: [
            { providerId: "openai", connected: !codexConnected, usage: null },
            { providerId: "anthropic", connected: false, usage: null },
            {
              providerId: "openai-codex",
              connected: codexConnected,
              usage: codexConnected
                ? {
                    windows: [
                      { label: "5h", usedPercent: 40, resetsAt: Date.now() + 3_600_000 },
                      { label: "7d", usedPercent: 12, resetsAt: Date.now() + 86_400_000 },
                    ],
                    observedAt: Date.now(),
                    source: "headers",
                  }
                : null,
            },
          ],
        },
      });

    if (path === "/api/sessions") return route.fulfill({ json: [] });

    return route.fulfill({ status: 404, json: { error: "unexpected" } });
  });

  await page.goto("/settings/models", { waitUntil: "networkidle" });

  const chatgpt = page.getByLabel("ChatGPT connection");
  const codex = page.getByLabel("Codex connection");

  // Today's sign-in is untouched, and the second option sits beside it.
  await expect(chatgpt).toContainText("ChatGPT");
  await expect(chatgpt).toContainText("Signed in");
  await expect(codex).toContainText("Codex");
  await expect(codex).toContainText("Not signed in");
  // One sign-in alone needs no choice.
  await expect(page.getByLabel("ChatGPT models use")).toHaveCount(0);

  await codex.getByRole("button", { name: "Sign in" }).click();

  // The device code to enter at ChatGPT, and the link to enter it.
  await expect(page.getByText("ABCD-1234")).toBeVisible();
  await expect(page.getByText("auth.openai.com/codex/device")).toBeVisible();
  await expect(page.getByText("Enter this code at")).toBeVisible();

  // Polling reports the approval, and the account now has both sign-ins.
  await expect(codex).toContainText("Signed in");
  expect(polls).toBeGreaterThan(1);

  // Both connected: a choice appears, defaulting to the connected app.
  const picker = page.getByLabel("ChatGPT models use");
  await expect(picker).toContainText("Sign in with ChatGPT");
  await picker.click();
  await page.getByRole("option", { name: "Codex" }).click();
  await expect(picker).toContainText("Codex");
  expect(savedChoices).toEqual(["codex"]);

  // Codex's limits join the usage list under their own name.
  await expect(page.getByText("ChatGPT (Codex sign-in)")).toBeVisible();

  await page.evaluate(() => {
    window.confirm = () => true;
  });

  await codex.getByRole("button", { name: "Sign out" }).click();
  await expect(codex).toContainText("Not signed in");
  await expect(chatgpt).toContainText("Signed in");
  // With Codex signed out there is nothing to choose, and requests fall back to the connected app.
  await expect(page.getByLabel("ChatGPT models use")).toHaveCount(0);
  expect(signedOut).toBe(1);
});

/**
 * A Codex-only account: the saved choice still says connected app, but there is no connected-app
 * credential, so ChatGPT models run on the Codex route and the page offers no choice to make.
 */
test("uses the Codex sign-in when it is the only one connected", async ({ page }) => {
  const github = {
    connected: true,
    owner: "octocat",
    appSlug: "dolly-test",
    installUrl: "https://github.com/apps/dolly-test/installations/new",
    settingsUrl: "https://github.com/settings/apps/dolly-test",
    ingress: "https://dolly-ingress.example.workers.dev/hooks/github",
    senders: ["octocat"],
  };

  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;

    if (path === "/api/auth")
      return route.fulfill({ json: { github, ownerClaimed: true, user: { login: "octocat" } } });

    if (path === "/api/auth/chatgpt") return route.fulfill({ json: { state: "not_connected" } });

    if (path === "/api/auth/chatgpt/sign-in")
      return route.fulfill({ json: { signIn: "connected-app", active: "codex" } });

    if (path === "/api/auth/codex") return route.fulfill({ json: { state: "connected" } });

    if (path === "/api/auth/anthropic")
      return route.fulfill({ json: { connected: false, transport: "direct" } });

    if (path === "/api/auth/opencode-go") return route.fulfill({ json: { connected: false } });

    if (path === "/api/settings/model")
      return route.fulfill({
        json: {
          model: null,
          effective: "gpt-6-luna",
          thinkingLevel: "medium",
          speed: "standard",
          autoFallback: true,
          ultrafastAvailable: false,
          usable: true,
          fallback: { model: null, thinkingLevel: null, speed: null, usable: true },
        },
      });

    if (path === "/api/usage")
      return route.fulfill({
        json: {
          providers: [
            { providerId: "openai", connected: true, usage: null },
            { providerId: "anthropic", connected: false, usage: null },
            {
              providerId: "openai-codex",
              connected: true,
              usage: {
                windows: [{ label: "5h", usedPercent: 40, resetsAt: Date.now() + 3_600_000 }],
                observedAt: Date.now(),
                source: "headers",
              },
            },
          ],
        },
      });

    if (path === "/api/sessions") return route.fulfill({ json: [] });

    return route.fulfill({ status: 404, json: { error: "unexpected" } });
  });

  await page.goto("/settings/models", { waitUntil: "networkidle" });

  await expect(page.getByLabel("Codex connection")).toContainText("Signed in");
  await expect(page.getByLabel("ChatGPT connection")).toContainText("Not signed in");
  // The page says which sign-in runs ChatGPT models, and offers no empty picker.
  await expect(page.getByText("The Codex sign-in, the only one connected")).toBeVisible();
  // One sign-in connected, so there is nothing to choose and no empty picker.
  await expect(page.getByLabel("ChatGPT models use")).toHaveCount(0);
  await expect(page.getByText("ChatGPT (Codex sign-in)")).toBeVisible();
});

/**
 * A code ChatGPT refuses (denied or expired): the route answers 4xx with the reason, and the dialog
 * shows it on the first failed poll instead of retrying five times and reporting a generic failure.
 */
test("shows a refused device grant at once, with its reason", async ({ page }) => {
  const github = {
    connected: true,
    owner: "octocat",
    appSlug: "dolly-test",
    installUrl: "https://github.com/apps/dolly-test/installations/new",
    settingsUrl: "https://github.com/settings/apps/dolly-test",
    ingress: "https://dolly-ingress.example.workers.dev/hooks/github",
    senders: ["octocat"],
  };

  const reason =
    "ChatGPT did not approve this sign-in (access_denied). Start again for a new code.";

  let started = false;
  let polls = 0;

  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;
    const method = route.request().method();

    if (path === "/api/auth")
      return route.fulfill({ json: { github, ownerClaimed: true, user: { login: "octocat" } } });

    if (path === "/api/auth/chatgpt") return route.fulfill({ json: { state: "not_connected" } });

    if (path === "/api/auth/chatgpt/sign-in")
      return route.fulfill({ json: { signIn: "connected-app", active: "connected-app" } });

    if (path === "/api/auth/codex") {
      if (method === "DELETE") return route.fulfill({ json: { state: "not_connected" } });

      if (method === "POST") {
        started = true;

        return route.fulfill({
          json: {
            state: "awaiting_code",
            verificationUri: "https://auth.openai.com/codex/device",
            userCode: "ABCD-1234",
            expiresAt: Date.now() + 900_000,
            pollAfterSeconds: 1,
          },
        });
      }

      if (!started) return route.fulfill({ json: { state: "not_connected" } });

      polls += 1;

      return route.fulfill({ status: 400, json: { error: reason } });
    }

    if (path === "/api/auth/anthropic")
      return route.fulfill({ json: { connected: false, transport: "direct" } });

    if (path === "/api/auth/opencode-go") return route.fulfill({ json: { connected: false } });

    if (path === "/api/settings/model")
      return route.fulfill({
        json: {
          model: null,
          effective: "gpt-6-luna",
          thinkingLevel: "medium",
          speed: "standard",
          autoFallback: true,
          ultrafastAvailable: false,
          usable: true,
          fallback: { model: null, thinkingLevel: null, speed: null, usable: true },
        },
      });

    if (path === "/api/usage") return route.fulfill({ json: { providers: [] } });

    if (path === "/api/sessions") return route.fulfill({ json: [] });

    return route.fulfill({ status: 404, json: { error: "unexpected" } });
  });

  await page.goto("/settings/models", { waitUntil: "networkidle" });
  await page.getByLabel("Codex connection").getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByText("ABCD-1234")).toBeVisible();

  await expect(page.getByRole("alert")).toContainText("access_denied");
  // One poll, not five: the 4xx is ChatGPT's answer, so the dialog stops asking.
  expect(polls).toBe(1);
});
