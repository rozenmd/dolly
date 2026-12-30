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

const Change = Schema.Struct({
  fallbackModel: Schema.optional(Schema.NullOr(Schema.String)),
  fallbackThinkingLevel: Schema.optional(Schema.NullOr(Schema.String)),
  fallbackSpeed: Schema.optional(Schema.NullOr(Schema.String)),
});

const WorkerChange = Schema.Struct({
  workerFallbackModel: Schema.optional(Schema.NullOr(Schema.String)),
  workerFallbackThinkingLevel: Schema.optional(Schema.NullOr(Schema.String)),
});

type Server = {
  defaults: Defaults;
  worker: Record<string, string | null>;
  changes: unknown[];
  workerChanges: { id: string; body: unknown }[];
  rejectWorkerChange?: Promise<void>;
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

async function routeApi(page: Page, value: Server) {
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const workerSettings = /^\/api\/sessions\/([^/]+)\/settings$/.exec(path);

    if (workerSettings && request.method() === "PUT") {
      const id = workerSettings[1];
      const change = Schema.decodeUnknownSync(WorkerChange)(request.postDataJSON());

      value.workerChanges.push({ id, body: change });

      if (value.rejectWorkerChange) {
        await value.rejectWorkerChange;

        return route.fulfill({
          status: 409,
          json: { error: "Could not change the worker fallback" },
        });
      }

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
    await page.goto("/settings/models");

    await expect(
      page.getByText("None: a session whose model runs out stops with a notice"),
    ).toBeVisible();
    await expect(page.locator("#fallback-model")).toHaveAttribute("data-value", "");
    await expect(page.locator("#fallback-model")).toHaveText(/None/);

    await page.locator("#fallback-model").click();
    await page.getByRole("option", { name: "Claude Opus 5.6" }).click();
    await expect(
      page.getByText("Sessions move onto it when their model runs out of usage or can't run"),
    ).toBeVisible();

    await page.locator("#fallback-effort").click();
    await page.getByRole("option", { name: "Low" }).click();

    await page.locator("#fallback-speed").click();
    await page.getByRole("option", { name: "Fast" }).click();

    await expect
      .poll(() => value.changes)
      .toEqual([
        { fallbackModel: "claude-opus-5-6" },
        { fallbackThinkingLevel: "low" },
        { fallbackSpeed: "fast" },
      ]);

    await page.reload();

    await expect(page.locator("#fallback-model")).toHaveAttribute("data-value", "claude-opus-5-6");
    await expect(page.locator("#fallback-model")).toHaveText(/Claude Opus 5\.6/);
    await expect(page.locator("#fallback-effort")).toHaveAttribute("data-value", "low");
    await expect(page.locator("#fallback-effort")).toHaveText(/Low/);
    await expect(page.locator("#fallback-speed")).toHaveAttribute("data-value", "fast");
    await expect(page.locator("#fallback-speed")).toHaveText(/Fast/);
    await expect(
      page.getByText("Sessions move onto it when their model runs out of usage or can't run"),
    ).toBeVisible();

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

    await openWorkers(page);
    await expect(page.locator("[data-row='workers-fallback-model']")).toHaveText(/Fallback\s*None/);
    await expect(page.locator("[data-row='workers-fallback-effort']")).toHaveText(
      /Fallback effort\s*Medium/,
    );

    await expect.poll(() => menuBox(page)).toEqual({ inside: true });

    await page.locator("[data-row='workers-fallback-model']").click();
    const opus = page.getByRole("option", { name: "Claude Opus 5.6" });
    await opus.click();
    await expect(opus).toHaveAttribute("aria-selected", "true");

    await page.keyboard.press("Escape");
    await expect(page.locator("[data-row='workers-fallback-model']")).toHaveText(
      /Fallback\s*Claude Opus 5\.6/,
    );
    await page.locator("[data-row='workers-fallback-effort']").click();
    await page.getByRole("option", { name: "Low" }).click();

    await expect
      .poll(() => value.workerChanges)
      .toEqual([
        { id: "orch", body: { workerFallbackModel: "claude-opus-5-6" } },
        { id: "orch", body: { workerFallbackThinkingLevel: "low" } },
      ]);

    await page.keyboard.press("Escape");
    await expect(page.locator("[data-row='workers-fallback-model']")).toHaveText(
      /Fallback\s*Claude Opus 5\.6/,
    );
    await expect(page.locator("[data-row='workers-fallback-effort']")).toHaveText(
      /Fallback effort\s*Low/,
    );

    await page.locator("[data-row='workers-fallback-model']").click();
    await page.getByRole("option", { name: "None", exact: true }).click();

    await expect
      .poll(() => value.workerChanges.at(-1))
      .toEqual({ id: "orch", body: { workerFallbackModel: null } });
    await page.keyboard.press("Escape");
    await expect(page.locator("[data-row='workers-fallback-model']")).toHaveText(/Fallback\s*None/);
  });
}

test("restores the previous fallback selection in the open list when a worker change is rejected", async ({
  page,
}) => {
  const value = server();
  const rejection = Promise.withResolvers<void>();
  value.worker.workerFallbackModel = "claude-opus-5-6";
  value.rejectWorkerChange = rejection.promise;

  await routeApi(page, value);
  await page.goto("/session/orch");
  await openWorkers(page);
  await page.locator("[data-row='workers-fallback-model']").click();

  const list = page.getByRole("listbox", { name: "Workers fallback model" });
  const previous = list.getByRole("option", { name: "Claude Opus 5.6", exact: true });
  const next = list.getByRole("option", { name: "None", exact: true });
  await expect(previous).toHaveAttribute("aria-selected", "true");

  try {
    await next.click();
    await expect(next).toHaveAttribute("aria-selected", "true");
  } finally {
    rejection.resolve();
  }

  await expect(page.getByText("Could not change the worker fallback")).toBeVisible();
  await expect(previous).toHaveAttribute("aria-selected", "true");
  await expect(next).toHaveAttribute("aria-selected", "false");
  await expect(list).toBeFocused();
});
