import * as Schema from "effect/Schema";
import { expect, test, type Page } from "./browser";

type Feed = { send(message: string): void };

const Settings = Schema.Struct({
  workerModel: Schema.optional(Schema.NullOr(Schema.String)),
  workerThinkingLevel: Schema.optional(Schema.NullOr(Schema.String)),
  workerSpeed: Schema.optional(Schema.NullOr(Schema.String)),
  workerAutoFallback: Schema.optional(Schema.NullOr(Schema.Boolean)),
});

type Saved = {
  workerModel?: string;
  workerThinkingLevel?: string;
  workerSpeed?: string;
  workerAutoFallback?: boolean;
};

const now = Date.now();

let saved: Record<string, Saved> = {};
let settings: { id: string; body: unknown }[] = [];
let created: unknown[] = [];
let feeds: Feed[] = [];

let holdClaude: Promise<void> | undefined;

let claude = false;
let defaultEffort = "medium";

let working = false;

const sessions = () => [
  {
    id: "chief",
    title: "Dolly",
    chief: true,
    model: "gpt-6-sol",
    repository: "",
    updatedAt: now - 86_400_000,
    archived: false,
    ...saved.chief,
  },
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
    ...saved.orch,
  },
  {
    id: "plain",
    title: "Fix the flaky test",
    model: "gpt-6-sol",
    repository: "octocat/project",
    updatedAt: now,
    archived: false,
  },
];

test.beforeEach(async ({ page }) => {
  saved = {};
  settings = [];
  created = [];
  feeds = [];
  holdClaude = undefined;
  claude = false;
  defaultEffort = "medium";
  working = false;
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const settingsPath = /^\/api\/sessions\/([^/]+)\/settings$/.exec(path);

    if (settingsPath && request.method() === "PUT") {
      const id = settingsPath[1];
      const body = request.postDataJSON();
      const change = Schema.decodeUnknownSync(Settings)(body);
      settings.push({ id, body });

      if (holdClaude && change.workerModel?.startsWith("claude-")) {
        await holdClaude;

        return route.fulfill({
          status: 409,
          json: { error: "Connect your Claude subscription first" },
        });
      }

      const next: Saved = { ...saved[id] };

      for (const [field, value] of Object.entries(change))
        Object.assign(next, { [field]: value ?? undefined });

      saved[id] = next;

      return route.fulfill({ json: body });
    }

    if (path === "/api/sessions" && request.method() === "POST") {
      created.push(request.postDataJSON());

      return route.fulfill({ status: 201, json: { id: "new", model: "gpt-6-sol" } });
    }

    if (path === "/api/sessions") return route.fulfill({ json: sessions() });

    if (path === "/api/auth/anthropic") return route.fulfill({ json: { connected: claude } });

    if (path === "/api/settings/model")
      return route.fulfill({
        json: {
          model: null,
          effective: "gpt-6-luna",
          thinkingLevel: defaultEffort,
          speed: "standard",
          autoFallback: true,
          ultrafastAvailable: false,
          usable: true,
          fallback: { model: null, thinkingLevel: null, speed: null, usable: true },
        },
      });

    if (path === "/api/auth")
      return route.fulfill({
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
      });

    return route.fulfill({ json: { state: "connected" } });
  });
  await page.routeWebSocket("**/api/sessions/*/events", (socket) =>
    socket.send(JSON.stringify({ entries: [], docs: working ? { "pi.live": { run: {} } } : {} })),
  );
  await page.routeWebSocket("**/api/events", (socket) => {
    feeds.push(socket);
  });
});

async function choose(page: Page, selector: string, list: RegExp, option: string | RegExp) {
  await page.locator(selector).click();
  await page.locator("[data-row='workers']").click();
  await page.getByRole("menuitem", { name: list }).click();
  await page
    .getByRole(
      "option",
      option instanceof RegExp ? { name: option } : { name: option, exact: true },
    )
    .click();
}

const activeRow = (page: Page) =>
  page.evaluate(() => {
    const panel = document.activeElement;
    const id = panel?.getAttribute("aria-activedescendant");

    return {
      menu: panel?.getAttribute("aria-label") ?? "",

      row: (id && document.getElementById(id)?.querySelector(".picker-label")?.textContent) || "",
    };
  });

test("sets an orchestrator's worker model and effort from one menu, and they persist", async ({
  page,
}) => {
  await page.goto("/session/orch");

  const pill = page.locator("#session-model");

  await expect(pill).toHaveText(/^GPT-6 Sol\s*High$/);
  await expect(pill).toHaveAttribute("aria-label", /Workers: inherit$/);
  await expect(page.locator("#worker-model")).toHaveCount(0);

  await pill.click();
  await expect(page.locator("[data-row='workers']")).toHaveText(/Workers\s*Inherit/);
  await page.locator("[data-row='workers']").click();
  const view = page.getByRole("menu", { name: "Workers model settings" });
  await expect(view).toContainText("New workers start on these. Running workers keep theirs.");

  await expect(view.locator("[data-row='workers-model']")).toHaveText(/Inherit · GPT-6 Sol/);
  await expect(view.locator("[data-row='workers-effort']")).toHaveText(/Medium/);
  await expect(view.locator("[data-row='workers-reset']")).toHaveAttribute("aria-disabled", "true");
  await view.locator("[data-row='workers-model']").click();
  const models = page.getByRole("listbox", { name: "Workers model" });
  const opus = models.getByRole("option", { name: "Claude Opus 5.5", exact: true });
  await opus.click();
  await expect(pill).toHaveAttribute("aria-expanded", "true");
  await expect(opus).toHaveAttribute("aria-selected", "true");
  await expect(models).toBeFocused();
  await expect(pill).toHaveText(/GPT-6 Sol\s*High\s*· Workers: Opus 5\.5 Medium/);
  expect(settings).toEqual([{ id: "orch", body: { workerModel: "claude-opus-5-5" } }]);

  await models.getByRole("option", { name: "Workers model", exact: true }).click();
  await view.locator("[data-row='workers-effort']").click();
  const extraHigh = page.getByRole("option", { name: "Extra high", exact: true });
  await extraHigh.click();
  await expect(pill).toHaveText(/· Workers: Opus 5\.5 Extra high/);
  expect(settings.at(-1)).toEqual({ id: "orch", body: { workerThinkingLevel: "xhigh" } });
  await expect(pill).toHaveAttribute(
    "aria-label",
    "Model: GPT-6 Sol, effort: High. Workers: Claude Opus 5.5, effort: Extra high",
  );

  await expect(pill).toHaveAttribute("data-model", "gpt-6-sol");
  await expect(pill).toHaveAttribute("data-effort", "high");

  await expect(pill).toHaveAttribute("aria-expanded", "true");
  await expect(extraHigh).toHaveAttribute("aria-selected", "true");
  await page.getByRole("heading", { level: 1 }).click();
  await expect(pill).toHaveAttribute("aria-expanded", "false");

  await page.reload();
  await expect(page.locator("#session-model")).toHaveText(/· Workers: Opus 5\.5 Extra high/);

  await page.locator("#session-model").click();
  await expect(page.locator("[data-row='workers']")).toHaveText(/Opus 5\.5 Extra high/);
  await page.locator("[data-row='workers']").click();
  await page.locator("[data-row='workers-reset']").click();
  await expect(view.locator("[data-row='workers-reset']")).toHaveAttribute("aria-disabled", "true");
  await expect(page.locator("#session-model")).toHaveText(/^GPT-6 Sol\s*High$/);
  expect(settings.at(-1)).toEqual({
    id: "orch",
    body: {
      workerModel: null,
      workerThinkingLevel: null,
      workerSpeed: null,
      workerAutoFallback: null,
      workerFallbackModel: null,
      workerFallbackThinkingLevel: null,
      workerFallbackSpeed: null,
    },
  });
});

test("reads Inherit in the segment when only the worker effort is saved", async ({ page }) => {
  saved.orch = { workerThinkingLevel: "low" };
  await page.goto("/session/orch");

  await expect(page.locator("#session-model")).toHaveText(/· Workers: Inherit Low/);
  await expect(page.locator("#session-model")).toHaveAttribute(
    "aria-label",
    /Workers: inherit, effort: Low$/,
  );
});

test("normalises the worker effort for a worker model that doesn't accept it", async ({ page }) => {
  saved.orch = { workerThinkingLevel: "off" };
  await page.goto("/session/orch");

  const pill = page.locator("#session-model");
  await expect(pill).toHaveText(/· Workers: Inherit None/);

  await choose(page, "#session-model", /^Model/, "GPT-6.2 Astra");
  await expect(pill).toHaveText(/· Workers: GPT-6\.2 Astra High/);
  expect(settings.at(-1)).toEqual({
    id: "orch",
    body: { workerModel: "gpt-6.2-astra", workerThinkingLevel: "high" },
  });

  await page.keyboard.press("Escape");
  await page.getByRole("menuitem", { name: /^Effort/ }).click();
  await expect(page.getByRole("listbox", { name: "Workers thinking effort" })).toBeVisible();
  await expect(page.getByRole("option", { name: "None" })).toHaveCount(0);
  await expect(page.getByRole("option", { name: "Max" })).toBeVisible();
});

test("sets the worker speed and auto-fallback", async ({ page }) => {
  await page.goto("/session/orch");

  await choose(page, "#session-model", /^Speed/, /^Fast/);
  expect(settings.at(-1)).toEqual({ id: "orch", body: { workerSpeed: "fast" } });
  await expect(page.locator("#session-model")).toHaveAttribute("data-workers-speed", "fast");

  const speed = page.getByRole("listbox", { name: "Workers speed" });
  await expect(speed.getByRole("option", { name: /^Fast/ })).toHaveAttribute(
    "aria-selected",
    "true",
  );
  await page.keyboard.press("Escape");
  await page.locator("[data-row='workers-fallback']").click();
  await expect
    .poll(() => settings.at(-1))
    .toEqual({ id: "orch", body: { workerAutoFallback: false } });
  await expect(page.getByRole("menu", { name: "Workers model settings" })).toBeVisible();
});

test("chooses worker effort by keyboard without closing, then backs out and closes with Escape", async ({
  page,
}) => {
  await page.goto("/session/orch");

  const pill = page.locator("#session-model");
  await pill.click();
  await expect.poll(() => activeRow(page)).toEqual({ menu: "Model settings", row: "Model" });

  await page.keyboard.press("End");
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect.poll(async () => (await activeRow(page)).row).toBe("Workers");
  await page.keyboard.press("ArrowRight");
  await expect
    .poll(() => activeRow(page))
    .toEqual({ menu: "Workers model settings", row: "Model" });

  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect
    .poll(() => activeRow(page))
    .toEqual({ menu: "Workers thinking effort", row: "Medium" });

  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await expect
    .poll(() => activeRow(page))
    .toEqual({ menu: "Workers thinking effort", row: "High" });
  await expect(page.getByRole("option", { name: "High", exact: true })).toHaveAttribute(
    "aria-selected",
    "true",
  );

  await page.keyboard.press("ArrowLeft");
  await expect
    .poll(() => activeRow(page))
    .toEqual({ menu: "Workers model settings", row: "Effort" });
  await page.keyboard.press("ArrowRight");
  await expect
    .poll(() => activeRow(page))
    .toEqual({ menu: "Workers thinking effort", row: "High" });
  await page.keyboard.press("Escape");
  await expect
    .poll(() => activeRow(page))
    .toEqual({ menu: "Workers model settings", row: "Effort" });
  await page.keyboard.press("Escape");
  await expect.poll(() => activeRow(page)).toEqual({ menu: "Model settings", row: "Workers" });

  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await expect
    .poll(() => page.evaluate(() => document.activeElement?.id ?? ""))
    .toBe("session-model");
});

test("selecting the session's own effort still closes the menu and returns focus", async ({
  page,
}) => {
  await page.goto("/session/orch");

  const pill = page.locator("#session-model");
  await pill.click();
  await page.locator("[data-row='effort']").click();
  await page.getByRole("option", { name: "Low", exact: true }).click();

  await expect(pill).toHaveAttribute("data-effort", "low");
  await expect(pill).toHaveAttribute("aria-expanded", "false");
  await expect(pill).toBeFocused();
});

test("shows another tab's change when the sessions feed announces it", async ({ page }) => {
  await page.goto("/session/orch");

  const pill = page.locator("#session-model");
  await expect(pill).toHaveText(/^GPT-6 Sol\s*High$/);
  await expect.poll(() => feeds.length > 0).toBe(true);

  saved.orch = { workerModel: "gpt-6.2-astra", workerThinkingLevel: "low" };

  for (const feed of feeds) feed.send(JSON.stringify({ type: "sessions" }));
  await expect(pill).toHaveText(/· Workers: GPT-6\.2 Astra Low/);
});

test("offers the Workers row on orchestrators and the chief of staff only", async ({ page }) => {
  await page.goto("/session/chief");
  await page.locator("#session-model").click();
  await expect(page.locator("[data-row='workers']")).toBeVisible();

  await page.goto("/session/plain");
  await page.locator("#session-model").click();
  await expect(page.getByRole("menu", { name: "Model settings" })).toBeVisible();
  await expect(page.locator("[data-row='workers']")).toHaveCount(0);
  await expect(page.locator("#session-model")).not.toHaveAttribute("aria-label", /Workers/);
});

test("starts a new orchestrator with worker settings from its one model control", async ({
  page,
}) => {
  await page.goto("/session/plain");
  await page.getByRole("button", { name: "New orchestrator", exact: true }).click();

  const dialog = page.getByRole("dialog");
  const pill = dialog.locator("#new-session-model");
  await choose(page, "#new-session-model", /^Model/, "GPT-6 Luna");
  await page.keyboard.press("Escape");
  await page.locator("[data-row='workers-effort']").click();
  await page.getByRole("option", { name: "Low", exact: true }).click();
  await expect(pill).toHaveText(/· Workers: GPT-6 Luna Low/);

  await dialog.getByRole("button", { name: "Orchestrator", exact: true }).click();
  await pill.click();
  await expect(page.locator("[data-row='workers']")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await dialog.getByRole("button", { name: "Orchestrator", exact: true }).click();

  await dialog.getByRole("textbox", { name: "Task" }).fill("Own the billing service");
  await dialog.getByRole("button", { name: /Create/ }).click();
  await expect.poll(() => created.length).toBe(1);
  expect(created[0]).toMatchObject({
    orchestrator: true,
    workerModel: "gpt-6-luna",
    workerThinkingLevel: "low",
  });
  expect(created[0]).not.toHaveProperty("workerSpeed");
});

test("a late failed change doesn't undo a newer worker model choice", async ({ page }) => {
  let release = () => {};

  holdClaude = new Promise((resolve) => (release = resolve));
  await page.goto("/session/orch");

  const pill = page.locator("#session-model");
  await choose(page, "#session-model", /^Model/, "Claude Opus 5.5");
  await page.getByRole("option", { name: "GPT-6.1 Terra", exact: true }).click();
  await expect.poll(() => settings.length).toBe(2);
  await expect(pill).toHaveText(/· Workers: GPT-6\.1 Terra/);

  release();
  await expect(page.getByText("Connect your Claude subscription first")).toBeVisible();
  await expect(pill).toHaveText(/· Workers: GPT-6\.1 Terra/);
  expect(saved.orch?.workerModel).toBe("gpt-6.1-terra");
});

test("offers the efforts of the model workers get now when the saved one can't run", async ({
  page,
}) => {
  saved.orch = { workerModel: "claude-opus-5-5" };
  await page.goto("/session/orch");

  const pill = page.locator("#session-model");
  await expect(pill).toHaveText(/· Workers: Opus 5\.5/);
  await choose(page, "#session-model", /^Effort/, "None");
  await expect
    .poll(() => settings.at(-1))
    .toEqual({
      id: "orch",
      body: { workerThinkingLevel: "off" },
    });
  await expect(pill).toHaveText(/· Workers: Opus 5\.5 None/);
});

test("shows an unset worker effort as the owner's default a worker really starts with", async ({
  page,
}) => {
  claude = true;
  defaultEffort = "off";
  saved.orch = { workerModel: "claude-opus-5-5" };
  await page.goto("/session/orch");

  await expect(page.locator("#session-model")).toHaveText(/· Workers: Opus 5\.5 None/);
});

test("fits every view of the menu on a 320px phone beside Stop and Send", async ({ page }) => {
  working = true;
  saved.orch = { workerModel: "gpt-6.2-astra" };
  await page.setViewportSize({ width: 320, height: 740 });
  await page.goto("/session/orch");
  await expect(page.getByRole("button", { name: "Stop agent" })).toBeVisible();
  await page.getByLabel("Message your agent").fill("Next, the changelog");

  const box = () =>
    page.evaluate(() => {
      const rect = document.querySelector(".model-control-menu")?.getBoundingClientRect();

      return rect ? { inside: rect.left >= 0 && rect.right <= window.innerWidth } : null;
    });

  await page.locator("#session-model").click();
  await expect.poll(box).toEqual({ inside: true });
  await page.locator("[data-row='workers']").click();
  await expect(page.getByRole("menu", { name: "Workers model settings" })).toBeVisible();
  await expect.poll(box).toEqual({ inside: true });
  await page.locator("[data-row='workers-effort']").click();
  await expect(page.getByRole("listbox", { name: "Workers thinking effort" })).toBeVisible();
  await expect.poll(box).toEqual({ inside: true });
});

test("closes the menu when history moves to another session", async ({ page }) => {
  await page.goto("/session/plain");
  await expect(page.locator("#session-model")).toBeVisible();

  await page.evaluate(() => {
    history.pushState(null, "", "/session/orch");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  await page.locator("#session-model").click();
  await page.locator("[data-row='workers']").click();
  await expect(page.getByRole("menu", { name: "Workers model settings" })).toBeVisible();

  await page.evaluate(() => history.back());
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Fix the flaky test");
  await expect(page.getByRole("menu")).toHaveCount(0);
  await page.locator("#session-model").click();
  await expect(page.getByRole("menu", { name: "Model settings" })).toBeVisible();
  await expect(page.locator("[data-row='workers']")).toHaveCount(0);
});
