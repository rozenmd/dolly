import * as Schema from "effect/Schema";
import { expect, test, type Page } from "./browser";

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

/** The changes a session's model menu sends for its workers' fallback. */
const WorkerChange = Schema.Struct({
  workerFallbackModel: Schema.optional(Schema.NullOr(Schema.String)),
  workerFallbackThinkingLevel: Schema.optional(Schema.NullOr(Schema.String)),
});

/** The server's saved state for one test: the owner's defaults and one orchestrator's worker settings. */
type Server = {
  defaults: Defaults;
  worker: Record<string, string | null>;
  changes: unknown[];
  workerChanges: { id: string; body: unknown }[];
};

const now = Date.now();

function server(): Server {
  return {
    defaults: {
      model: null,
      effective: "gpt-6-luna",
      usable: true,
      thinkingLevel: "medium",
      speed: "standard",
      autoFallback: true,
      ultrafastAvailable: false,
      fallback: { model: null, thinkingLevel: null, speed: null, usable: true },
    },
    worker: {},
    changes: [],
    workerChanges: [],
  };
}

/** One orchestrator, whose model menu carries the Workers rows and their fallback. */
const sessions = (value: Server) => [
  {
    id: "orch",
    title: "Own the public API",
    orchestrator: true,
    model: "gpt-6-sol",
    thinkingLevel: "high",
    repository: "octocat/project",
    updatedAt: now - 60_000,
    createdAt: now - 86_400_000,
    archived: false,
    ...value.worker,
  },
];

/**
 * Serve the Settings page and the orchestrator's model menu from `value`: a PUT changes it, as the
 * real routes do, so a reload reads back what the owner saved.
 */
async function routeApi(page: Page, value: Server) {
  await page.route("**/api/**", (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const workerSettings = /^\/api\/sessions\/([^/]+)\/settings$/.exec(path);

    if (workerSettings && request.method() === "PUT") {
      const id = workerSettings[1];
      const change = Schema.decodeUnknownSync(WorkerChange)(request.postDataJSON());

      value.workerChanges.push({ id, body: change });

      // Clearing a field removes it, as the Agent does: the session list omits unset ones.
      for (const [field, setting] of Object.entries(change)) {
        if (setting === null) delete value.worker[field];
        else value.worker[field] = setting;
      }

      return route.fulfill({ json: request.postDataJSON() });
    }

    if (path === "/api/settings/model" && request.method() === "PUT") {
      const change = Schema.decodeUnknownSync(Change)(request.postDataJSON());

      value.changes.push(change);
      value.defaults = {
        ...value.defaults,
        fallback: {
          ...value.defaults.fallback,
          ...(change.fallbackModel !== undefined && { model: change.fallbackModel }),
          ...(change.fallbackThinkingLevel !== undefined && {
            thinkingLevel: change.fallbackThinkingLevel,
          }),
          ...(change.fallbackSpeed !== undefined && { speed: change.fallbackSpeed }),
          usable: true,
        },
      };

      return route.fulfill({ json: value.defaults });
    }

    if (path === "/api/settings/model") return route.fulfill({ json: value.defaults });

    if (path === "/api/sessions") return route.fulfill({ json: sessions(value) });

    if (path === "/api/auth")
      return route.fulfill({
        json: { github, ownerClaimed: true, user: { login: "octocat" } },
      });

    if (path === "/api/auth/anthropic")
      return route.fulfill({ json: { connected: true, transport: "direct" } });

    if (path === "/api/auth/chatgpt") return route.fulfill({ json: { state: "connected" } });

    if (path === "/api/auth/opencode-go") return route.fulfill({ json: { connected: false } });

    return route.fulfill({ json: { state: "connected" } });
  });
  await page.routeWebSocket("**/api/sessions/*/events", (socket) =>
    socket.send(JSON.stringify({ entries: [], docs: {} })),
  );
  await page.routeWebSocket("**/api/events", () => {});
}

/**
 * Each control's box fully in the window, its own text not cut off, and the page not scrolled
 * sideways: what "nothing overflows or is clipped" means here. A row's value may ellipsise by
 * design, but a control whose label doesn't fit is clipped.
 */
const fits = (page: Page, selectors: string[]) =>
  page.evaluate((selectors) => {
    const measure = (element: Element) => {
      const rect = element.getBoundingClientRect();

      return {
        inside:
          rect.left >= -0.5 &&
          rect.right <= window.innerWidth + 0.5 &&
          rect.top >= -0.5 &&
          rect.bottom <= window.innerHeight + 0.5,
        text: element.scrollWidth <= element.clientWidth + 1,
      };
    };

    return {
      page: document.documentElement.scrollWidth <= window.innerWidth + 1,
      controls: Object.fromEntries(
        selectors.map((selector) => {
          const element = document.querySelector(selector);

          return [selector, element ? measure(element) : null];
        }),
      ),
    };
  }, selectors);

/** The open model menu's box, all four sides inside the window. */
const menuBox = (page: Page) =>
  page.evaluate(() => {
    const rect = document.querySelector(".model-control-menu")?.getBoundingClientRect();

    if (!rect) return null;

    return {
      inside:
        rect.left >= -0.5 &&
        rect.right <= window.innerWidth + 0.5 &&
        rect.top >= -0.5 &&
        rect.bottom <= window.innerHeight + 0.5,
    };
  });

/** Open a session's model menu at its Workers rows, where its workers' fallback lives. */
async function openWorkers(page: Page) {
  await page.locator("#session-model").click();
  await page.locator("[data-row='workers']").click();
  await expect(page.getByRole("menu", { name: "Workers model settings" })).toBeVisible();
}

for (const viewport of [
  { width: 1280, height: 900 },
  { width: 390, height: 844 },
]) {
  test(`saves, keeps and clears the fallback model, its effort and its speed at ${viewport.width}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);

    const value = server();

    await routeApi(page, value);
    await page.goto("/settings/models", { waitUntil: "networkidle" });

    // With nothing chosen, the row says plainly what a session does when its model runs out.
    await expect(
      page.getByText("None: a session whose model runs out stops with a notice"),
    ).toBeVisible();
    await expect(page.locator("#fallback-model")).toHaveAttribute("data-value", "");
    await expect(page.locator("#fallback-model")).toHaveText(/None/);

    await page.locator("#fallback-model").click();
    await page.getByRole("option", { name: "Claude Opus 5.5" }).click();
    await expect(
      page.getByText("Sessions move onto it when their model runs out of usage or can't run"),
    ).toBeVisible();

    await page.locator("#fallback-effort").click();
    await page.getByRole("option", { name: "Low" }).click();

    await page.locator("#fallback-speed").click();
    await page.getByRole("option", { name: "Fast" }).click();

    // Each choice is its own save: wait for the last one to land rather than racing its request.
    await expect
      .poll(() => value.changes)
      .toEqual([
        { fallbackModel: "claude-opus-5-5" },
        { fallbackThinkingLevel: "low" },
        { fallbackSpeed: "fast" },
      ]);

    // Saved on the server: a fresh load shows the fallback with its own effort and speed.
    await page.reload({ waitUntil: "networkidle" });

    await expect(page.locator("#fallback-model")).toHaveAttribute("data-value", "claude-opus-5-5");
    await expect(page.locator("#fallback-model")).toHaveText(/Claude Opus 5\.5/);
    await expect(page.locator("#fallback-effort")).toHaveAttribute("data-value", "low");
    await expect(page.locator("#fallback-effort")).toHaveText(/Low/);
    await expect(page.locator("#fallback-speed")).toHaveAttribute("data-value", "fast");
    await expect(page.locator("#fallback-speed")).toHaveText(/Fast/);
    await expect(
      page.getByText("Sessions move onto it when their model runs out of usage or can't run"),
    ).toBeVisible();

    // The controls fit the window, and their own text fits them, at either width.
    await page.evaluate(() =>
      document.querySelector("#fallback-speed")?.scrollIntoView({ block: "center" }),
    );
    await expect
      .poll(() => fits(page, ["#fallback-model", "#fallback-effort", "#fallback-speed"]))
      .toEqual({
        page: true,
        controls: {
          "#fallback-model": { inside: true, text: true },
          "#fallback-effort": { inside: true, text: true },
          "#fallback-speed": { inside: true, text: true },
        },
      });

    // Clear it: the row says None again and nothing will move a session.
    await page.locator("#fallback-model").click();
    await page.getByRole("option", { name: "None", exact: true }).click();

    await expect.poll(() => value.changes.at(-1)).toEqual({ fallbackModel: null });
    await expect(page.locator("#fallback-model")).toHaveAttribute("data-value", "");
    await expect(page.locator("#fallback-model")).toHaveText(/None/);
    await expect(
      page.getByText("None: a session whose model runs out stops with a notice"),
    ).toBeVisible();
  });

  test(`sets and clears a worker fallback from the Workers rows at ${viewport.width}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);

    const value = server();

    await routeApi(page, value);
    await page.goto("/session/orch");

    const pill = page.locator("#session-model");
    await expect(pill).toBeVisible();

    // Into the Workers rows: with no fallback saved, the row says None and nothing switches.
    await openWorkers(page);
    await expect(page.locator("[data-row='workers-fallback-model']")).toHaveText(/Fallback\s*None/);
    await expect(page.locator("[data-row='workers-fallback-effort']")).toHaveText(
      /Fallback effort\s*Medium/,
    );

    // The menu fits the window at either width, its longest row and all.
    await expect.poll(() => menuBox(page)).toEqual({ inside: true });

    await page.locator("[data-row='workers-fallback-model']").click();
    await page.getByRole("option", { name: "Claude Opus 5.5" }).click();

    // The fallback has its own effort, saved next to it.
    await openWorkers(page);
    await expect(page.locator("[data-row='workers-fallback-model']")).toHaveText(
      /Fallback\s*Claude Opus 5\.5/,
    );
    await page.locator("[data-row='workers-fallback-effort']").click();
    await page.getByRole("option", { name: "Low" }).click();

    // The worker fallback is the session's own settings: the right route, the right keys.
    await expect
      .poll(() => value.workerChanges)
      .toEqual([
        { id: "orch", body: { workerFallbackModel: "claude-opus-5-5" } },
        { id: "orch", body: { workerFallbackThinkingLevel: "low" } },
      ]);

    // Saved on the server: reopening the menu shows both.
    await openWorkers(page);
    await expect(page.locator("[data-row='workers-fallback-model']")).toHaveText(
      /Fallback\s*Claude Opus 5\.5/,
    );
    await expect(page.locator("[data-row='workers-fallback-effort']")).toHaveText(
      /Fallback effort\s*Low/,
    );

    // Clearing it back to None switches nothing again.
    await page.locator("[data-row='workers-fallback-model']").click();
    await page.getByRole("option", { name: "None", exact: true }).click();

    await expect
      .poll(() => value.workerChanges.at(-1))
      .toEqual({ id: "orch", body: { workerFallbackModel: null } });
    await openWorkers(page);
    await expect(page.locator("[data-row='workers-fallback-model']")).toHaveText(/Fallback\s*None/);
  });
}
