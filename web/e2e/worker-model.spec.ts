import * as Schema from "effect/Schema";
import { expect, test } from "./browser";

type Feed = { send(message: string): void };

const Settings = Schema.Struct({ workerModel: Schema.optional(Schema.NullOr(Schema.String)) });

const now = Date.now();

/** The server's saved worker models by session; a PUT changes them, as the Agent does. */
let saved: Record<string, string | undefined> = {};
let settings: { id: string; body: unknown }[] = [];
let created: unknown[] = [];
let feeds: Feed[] = [];

// While set, a worker model change to Claude waits for it, then fails as a disconnected one does.
let holdClaude: Promise<void> | undefined;

const sessions = () => [
  {
    id: "chief",
    title: "Dolly",
    chief: true,
    model: "gpt-6-sol",
    repository: "",
    updatedAt: now - 86_400_000,
    archived: false,
    ...(saved.chief && { workerModel: saved.chief }),
  },
  {
    id: "orch",
    title: "Own the public API",
    orchestrator: true,
    model: "gpt-6-sol",
    repository: "octocat/project",
    updatedAt: now - 60_000,
    createdAt: now - 86_400_000,
    archived: false,
    ...(saved.orch && { workerModel: saved.orch }),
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
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const settingsPath = /^\/api\/sessions\/([^/]+)\/settings$/.exec(path);

    if (settingsPath && request.method() === "PUT") {
      const body = request.postDataJSON();
      const { workerModel } = Schema.decodeUnknownSync(Settings)(body);
      settings.push({ id: settingsPath[1], body });

      if (holdClaude && workerModel?.startsWith("claude-")) {
        await holdClaude;

        return route.fulfill({
          status: 409,
          json: { error: "Connect your Claude subscription first" },
        });
      }

      if (workerModel !== undefined) saved[settingsPath[1]] = workerModel ?? undefined;

      return route.fulfill({ json: body });
    }

    if (path === "/api/sessions" && request.method() === "POST") {
      created.push(request.postDataJSON());

      return route.fulfill({ status: 201, json: { id: "new", model: "gpt-6-sol" } });
    }

    if (path === "/api/sessions") return route.fulfill({ json: sessions() });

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

test("sets an orchestrator's worker model beside its own model, and it persists", async ({
  page,
}) => {
  await page.goto("/session/orch");

  const workers = page.getByRole("button", { name: "Worker model", exact: true });
  await expect(workers).toHaveText(/Workers: Inherit/);

  await workers.click();
  // "Inherit" names the model new workers get now: the orchestrator's own.
  await expect(page.getByRole("option", { name: "Inherit (GPT-6 Sol)" })).toBeVisible();
  await page.getByRole("option", { name: "Claude Opus 5.5" }).click();
  await expect(workers).toHaveText(/Workers: Opus 5\.5/);
  expect(settings).toEqual([{ id: "orch", body: { workerModel: "claude-opus-5-5" } }]);

  // The orchestrator's own model is untouched.
  await expect(page.locator(".model-control .picker-trigger")).toHaveText(/GPT-6 Sol/);

  // Saved on the server: a fresh load shows it.
  await page.reload();
  await expect(page.getByRole("button", { name: "Worker model", exact: true })).toHaveText(
    /Workers: Opus 5\.5/,
  );

  // Inherit clears it.
  await page.getByRole("button", { name: "Worker model", exact: true }).click();
  await page.getByRole("option", { name: "Inherit (GPT-6 Sol)" }).click();
  await expect(page.getByRole("button", { name: "Worker model", exact: true })).toHaveText(
    /Workers: Inherit/,
  );
  expect(settings.at(-1)).toEqual({ id: "orch", body: { workerModel: null } });
});

test("shows another tab's change when the sessions feed announces it", async ({ page }) => {
  await page.goto("/session/orch");

  const workers = page.getByRole("button", { name: "Worker model", exact: true });
  await expect(workers).toHaveText(/Workers: Inherit/);
  await expect.poll(() => feeds.length > 0).toBe(true);

  saved.orch = "gpt-6.2-astra";

  for (const feed of feeds) feed.send(JSON.stringify({ type: "sessions" }));
  await expect(workers).toHaveText(/Workers: GPT-6\.2 Astra/);
});

test("offers the worker model on orchestrators and the chief of staff only", async ({ page }) => {
  await page.goto("/session/chief");
  await expect(page.getByRole("button", { name: "Worker model", exact: true })).toBeVisible();

  await page.goto("/session/plain");
  await expect(page.locator(".model-control .picker-trigger")).toBeVisible();
  await expect(page.getByRole("button", { name: "Worker model", exact: true })).toHaveCount(0);
});

test("starts a new orchestrator with a worker model", async ({ page }) => {
  await page.goto("/session/plain");
  await page.getByRole("button", { name: "New orchestrator", exact: true }).click();

  const dialog = page.getByRole("dialog");
  const workers = dialog.getByRole("button", { name: "Worker model", exact: true });
  await expect(workers).toHaveText(/Workers: Inherit/);
  await workers.click();
  await page.getByRole("option", { name: "GPT-6 Luna" }).click();
  await expect(workers).toHaveText(/Workers: GPT-6 Luna/);

  // Not an orchestrator: no worker model to choose.
  await dialog.getByRole("button", { name: "Orchestrator", exact: true }).click();
  await expect(workers).toHaveCount(0);
  await dialog.getByRole("button", { name: "Orchestrator", exact: true }).click();

  await dialog.getByRole("textbox", { name: "Task" }).fill("Own the billing service");
  await dialog.getByRole("button", { name: /Create/ }).click();
  await expect.poll(() => created.length).toBe(1);
  expect(created[0]).toMatchObject({ orchestrator: true, workerModel: "gpt-6-luna" });
});

test("a late failed change doesn't undo a newer worker model choice", async ({ page }) => {
  let release = () => {};

  holdClaude = new Promise((resolve) => (release = resolve));
  await page.goto("/session/orch");

  const workers = page.getByRole("button", { name: "Worker model", exact: true });
  await workers.click();
  await page.getByRole("option", { name: "Claude Opus 5.5" }).click();
  await workers.click();
  await page.getByRole("option", { name: "GPT-6.1 Terra" }).click();
  await expect.poll(() => settings.length).toBe(2);
  await expect(workers).toHaveText(/Workers: GPT-6\.1 Terra/);

  // The Claude change fails after the GPT one was saved: the newer choice stays.
  release();
  await expect(page.getByText("Connect your Claude subscription first")).toBeVisible();
  await expect(workers).toHaveText(/Workers: GPT-6\.1 Terra/);
  expect(saved.orch).toBe("gpt-6.1-terra");
});
