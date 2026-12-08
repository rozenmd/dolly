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

/** What GET /api/settings/model reports, as the Settings page reads it. */
type Defaults = {
  model: string | null;
  effective: string;
  usable: boolean;
  thinkingLevel: string;
  speed: string;
  autoFallback: boolean;
  ultrafastAvailable: boolean;
  fallback: {
    model: string | null;
    thinkingLevel: string | null;
    speed: string | null;
    usable: boolean;
  };
};

/** The changes the Models settings send: only the fields the owner set. */
const Change = Schema.Struct({
  fallbackModel: Schema.optional(Schema.NullOr(Schema.String)),
  fallbackThinkingLevel: Schema.optional(Schema.NullOr(Schema.String)),
  fallbackSpeed: Schema.optional(Schema.NullOr(Schema.String)),
});

for (const viewport of [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`saves the fallback model, its effort and its speed from Settings at ${viewport.width}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);

    const saved: unknown[] = [];

    let defaults: Defaults = {
      model: null,
      effective: "gpt-6-luna",
      usable: true,
      thinkingLevel: "medium",
      speed: "standard",
      autoFallback: true,
      ultrafastAvailable: false,
      fallback: {
        model: null,
        thinkingLevel: null,
        speed: null,
        usable: true,
      },
    };

    await page.route("**/api/**", (route) => {
      const path = new URL(route.request().url()).pathname;
      const method = route.request().method();

      if (path === "/api/auth")
        return route.fulfill({ json: { github, ownerClaimed: true, user: { login: "octocat" } } });

      if (path === "/api/auth/chatgpt") return route.fulfill({ json: { state: "connected" } });

      if (path === "/api/auth/anthropic")
        return route.fulfill({ json: { connected: true, transport: "direct" } });

      if (path === "/api/auth/opencode-go") return route.fulfill({ json: { connected: false } });

      if (path === "/api/settings/model" && method === "PUT") {
        const change = Schema.decodeUnknownSync(Change)(route.request().postDataJSON());

        saved.push(change);
        defaults = {
          ...defaults,
          fallback: {
            model: change.fallbackModel ?? defaults.fallback.model,
            thinkingLevel: change.fallbackThinkingLevel ?? defaults.fallback.thinkingLevel,
            speed: change.fallbackSpeed ?? defaults.fallback.speed,
            usable: true,
          },
        };

        return route.fulfill({ json: defaults });
      }

      if (path === "/api/settings/model") return route.fulfill({ json: defaults });

      return route.fulfill({ status: 404, json: { error: "unexpected" } });
    });

    await page.goto("/settings/models", { waitUntil: "networkidle" });

    // With nothing chosen, the row says plainly what a session does when its model runs out.
    await expect(
      page.getByText("None: a session whose model runs out stops with a notice"),
    ).toBeVisible();
    await expect(page.locator("#fallback-model")).toBeVisible();
    await expect(page.locator("#fallback-effort")).toBeVisible();
    await expect(page.locator("#fallback-speed")).toBeVisible();

    await page.locator("#fallback-model").click();
    await page.getByRole("option", { name: "Claude Opus 5.5" }).click();
    await expect(
      page.getByText("Sessions move onto it when their model runs out of usage or can't run"),
    ).toBeVisible();

    await page.locator("#fallback-effort").click();
    await page.getByRole("option", { name: "Low" }).click();

    await page.locator("#fallback-speed").click();
    await page.getByRole("option", { name: "Fast" }).click();

    expect(saved).toEqual([
      { fallbackModel: "claude-opus-5-5" },
      { fallbackThinkingLevel: "low" },
      { fallbackSpeed: "fast" },
    ]);
  });
}
