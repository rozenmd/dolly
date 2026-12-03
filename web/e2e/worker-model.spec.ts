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

/** The server's saved worker settings by session; a PUT changes them, as the Agent does. */
let saved: Record<string, Saved> = {};
let settings: { id: string; body: unknown }[] = [];
let created: unknown[] = [];
let feeds: Feed[] = [];

// While set, a worker model change to Claude waits for it, then fails as a disconnected one does.
let holdClaude: Promise<void> | undefined;

// Whether the Claude subscription is connected, and the owner's defaults for new sessions.
let claude = false;
let defaultEffort = "medium";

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
    socket.send(JSON.stringify({ entries: [], docs: {} })),
  );
  await page.routeWebSocket("**/api/events", (socket) => {
    feeds.push(socket);
  });
});

/** Open the Workers control `selector`, then one of its lists, and choose `option` there. */
async function choose(page: Page, selector: string, list: RegExp, option: string | RegExp) {
  await page.locator(selector).click();
  await page.getByRole("menuitem", { name: list }).click();
  await page
    .getByRole(
      "option",
      option instanceof RegExp ? { name: option } : { name: option, exact: true },
    )
    .click();
}

test("sets an orchestrator's worker model and effort beside its own model, and they persist", async ({
  page,
}) => {
  await page.goto("/session/orch");

  const workers = page.locator("#worker-model");
  // Unset: the orchestrator's own model, and the effort new sessions start with (not its High).
  await expect(workers).toHaveText(/Workers:\s*Inherit\s*Medium/);

  await choose(page, "#worker-model", /^Model/, "Claude Opus 5.5");
  await expect(workers).toHaveText(/Workers:\s*Opus 5\.5\s*Medium/);
  expect(settings).toEqual([{ id: "orch", body: { workerModel: "claude-opus-5-5" } }]);

  await choose(page, "#worker-model", /^Effort/, "Extra high");
  await expect(workers).toHaveText(/Workers:\s*Opus 5\.5\s*Extra high/);
  expect(settings.at(-1)).toEqual({ id: "orch", body: { workerThinkingLevel: "xhigh" } });

  // The orchestrator's own model and effort are untouched.
  await expect(page.getByRole("button", { name: /^Model: GPT-6 Sol, effort: High/ })).toBeVisible();

  // Saved on the server: a fresh load shows them.
  await page.reload();
  await expect(page.locator("#worker-model")).toHaveText(/Workers:\s*Opus 5\.5\s*Extra high/);

  // Reset to inherit clears every worker setting.
  await page.locator("#worker-model").click();
  await page.getByRole("menuitem", { name: /^Reset to inherit/ }).click();
  await expect(page.locator("#worker-model")).toHaveText(/Workers:\s*Inherit\s*Medium/);
  expect(settings.at(-1)).toEqual({
    id: "orch",
    body: {
      workerModel: null,
      workerThinkingLevel: null,
      workerSpeed: null,
      workerAutoFallback: null,
    },
  });
});

test("normalises the worker effort for a worker model that doesn't accept it", async ({ page }) => {
  saved.orch = { workerThinkingLevel: "off" };
  await page.goto("/session/orch");

  const workers = page.locator("#worker-model");
  await expect(workers).toHaveText(/Workers:\s*Inherit\s*None/);

  // GPT-6.2 has no None: the effort moves to High with the model, as the session control does.
  await choose(page, "#worker-model", /^Model/, "GPT-6.2 Astra");
  await expect(workers).toHaveText(/Workers:\s*GPT-6\.2 Astra\s*High/);
  expect(settings.at(-1)).toEqual({
    id: "orch",
    body: { workerModel: "gpt-6.2-astra", workerThinkingLevel: "high" },
  });

  // Its Effort list offers only what that model accepts.
  await page.locator("#worker-model").click();
  await page.getByRole("menuitem", { name: /^Effort/ }).click();
  await expect(page.getByRole("option", { name: "None" })).toHaveCount(0);
  await expect(page.getByRole("option", { name: "Max" })).toBeVisible();
});

test("sets the worker speed and auto-fallback", async ({ page }) => {
  await page.goto("/session/orch");

  await choose(page, "#worker-model", /^Speed/, /^Fast/);
  expect(settings.at(-1)).toEqual({ id: "orch", body: { workerSpeed: "fast" } });
  await expect(page.locator("#worker-model")).toHaveAttribute("data-speed", "fast");

  await page.locator("#worker-model").click();
  await page.getByRole("menuitemcheckbox", { name: /^Auto-fallback/ }).click();
  await expect
    .poll(() => settings.at(-1))
    .toEqual({
      id: "orch",
      body: { workerAutoFallback: false },
    });
});

test("shows another tab's change when the sessions feed announces it", async ({ page }) => {
  await page.goto("/session/orch");

  const workers = page.locator("#worker-model");
  await expect(workers).toHaveText(/Workers:\s*Inherit/);
  await expect.poll(() => feeds.length > 0).toBe(true);

  saved.orch = { workerModel: "gpt-6.2-astra", workerThinkingLevel: "low" };

  for (const feed of feeds) feed.send(JSON.stringify({ type: "sessions" }));
  await expect(workers).toHaveText(/Workers:\s*GPT-6\.2 Astra\s*Low/);
});

test("offers the worker settings on orchestrators and the chief of staff only", async ({
  page,
}) => {
  await page.goto("/session/chief");
  await expect(page.locator("#worker-model")).toBeVisible();

  await page.goto("/session/plain");
  await expect(page.locator(".model-control .picker-trigger")).toBeVisible();
  await expect(page.locator("#worker-model")).toHaveCount(0);
});

test("starts a new orchestrator with worker settings", async ({ page }) => {
  await page.goto("/session/plain");
  await page.getByRole("button", { name: "New orchestrator", exact: true }).click();

  const dialog = page.getByRole("dialog");
  const workers = dialog.locator("#new-session-worker-model");
  await expect(workers).toHaveText(/Workers:\s*Inherit/);
  await choose(page, "#new-session-worker-model", /^Model/, "GPT-6 Luna");
  await choose(page, "#new-session-worker-model", /^Effort/, "Low");
  await expect(workers).toHaveText(/Workers:\s*GPT-6 Luna\s*Low/);

  // Not an orchestrator: no worker settings to choose.
  await dialog.getByRole("button", { name: "Orchestrator", exact: true }).click();
  await expect(workers).toHaveCount(0);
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

  const workers = page.locator("#worker-model");
  await choose(page, "#worker-model", /^Model/, "Claude Opus 5.5");
  await choose(page, "#worker-model", /^Model/, "GPT-6.1 Terra");
  await expect.poll(() => settings.length).toBe(2);
  await expect(workers).toHaveText(/Workers:\s*GPT-6\.1 Terra/);

  // The Claude change fails after the GPT one was saved: the newer choice stays.
  release();
  await expect(page.getByText("Connect your Claude subscription first")).toBeVisible();
  await expect(workers).toHaveText(/Workers:\s*GPT-6\.1 Terra/);
  expect(saved.orch?.workerModel).toBe("gpt-6.1-terra");
});

test("offers the efforts of the model workers get now when the saved one can't run", async ({
  page,
}) => {
  // Opus is saved, but Claude isn't connected: workers spawn on the orchestrator's GPT-6 Sol.
  saved.orch = { workerModel: "claude-opus-5-5" };
  await page.goto("/session/orch");

  const workers = page.locator("#worker-model");
  await expect(workers).toHaveText(/Workers:\s*Opus 5\.5/);
  await workers.click();
  await page.getByRole("menuitem", { name: /^Effort/ }).click();
  // GPT-6 Sol accepts None; Opus wouldn't.
  await expect(page.getByRole("option", { name: "None" })).toBeVisible();
  await page.getByRole("option", { name: "None" }).click();
  expect(settings.at(-1)).toEqual({ id: "orch", body: { workerThinkingLevel: "off" } });
  await expect(workers).toHaveText(/Workers:\s*Opus 5\.5\s*None/);
});

test("shows an unset worker effort as the owner's default a worker really starts with", async ({
  page,
}) => {
  claude = true;
  defaultEffort = "off";
  saved.orch = { workerModel: "claude-opus-5-5" };
  await page.goto("/session/orch");

  // A new conversation starts at the owner's default, None, whatever its model accepts, and
  // spawning without a worker effort leaves it there: the pill says so instead of High.
  await expect(page.locator("#worker-model")).toHaveText(/Workers:\s*Opus 5\.5\s*None/);
});
