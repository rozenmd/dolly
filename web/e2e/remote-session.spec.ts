import { expect, test, type Page } from "./browser";

const now = Date.now();

const remote = "6f1c2f0e-0a44-4e8b-9a1e-2e2f0f5a4d10";

const signedIn = {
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

const NOT_HOME = "Not available for this session yet";

const base = { model: "gpt-6-sol", repository: "octocat/project", archived: false };

const fixture = [
  {
    ...base,
    id: "parent",
    title: "Ship the migration",
    createdAt: now - 60_000,
    updatedAt: now,
    promptedAt: now,
  },
  {
    ...base,
    id: remote,
    parentId: "parent",
    title: "Move the fixtures",
    createdAt: now - 30_000,
    updatedAt: now - 500,
    running: true,
    activity: "Editing test/session-home.test.ts",
  },
];

const transcript = () => ({
  entries: [
    {
      id: 1,
      kind: "pi.user",
      model: [{ role: "user", content: "Move the fixtures over", timestamp: now - 60_000 }],
    },
    {
      id: 2,
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          content: [{ type: "text", text: "Both fixture files are moved." }],
          timestamp: now - 59_000,
          stopReason: "stop",
        },
      ],
    },
  ],

  docs: { "pi.inbox": { items: [{ id: 7, mode: "followUp", content: "A second task" }] } },
});

type Pending = { id: string; at: string; prompt: string; source: "agent" | "owner" };

async function open(page: Page, options: { scheduled?: "pending" | "refused" } = {}) {
                                                                          
  const pending: Pending[] = [];
                                                                      
  const steered: string[] = [];

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;

    if (path === "/api/sessions") return route.fulfill({ json: fixture });

    if (path === "/api/auth") return route.fulfill({ json: signedIn });

    if (path === `/api/sessions/${remote}/scheduled` && route.request().method() === "POST") {
      const body = route.request().postDataJSON();

      pending.push({ id: "41", at: body.at, prompt: body.content, source: "owner" });

      return route.fulfill({ status: 201, json: { id: "41", at: body.at } });
    }

    if (path === `/api/sessions/${remote}/scheduled` && options.scheduled === "refused")
      return route.fulfill({ status: 409, json: { error: NOT_HOME } });

    if (path === `/api/sessions/${remote}/scheduled`)
      return route.fulfill({ json: { now: new Date().toISOString(), scheduled: pending } });

    if (path === `/api/sessions/${remote}/queue/7/steer`) {
      steered.push(path);

      return route.fulfill({ status: 202, json: { state: "steering" } });
    }

    if (path === `/api/sessions/${remote}` && route.request().method() === "PUT")
      return route.fulfill({ status: 409, json: { error: NOT_HOME } });

    return route.fulfill({ json: { state: "connected" } });
  });
  await page.routeWebSocket("**/api/sessions/*/events", (socket) => {
    const id = new URL(socket.url()).pathname.split("/").at(-2) ?? "";
    socket.send(
      JSON.stringify(
        id === remote
          ? transcript()
          : {
              entries: [
                {
                  id: 1,
                  kind: "pi.user",
                  model: [{ role: "user", content: "Prompt for parent", timestamp: now - 60_000 }],
                },
              ],
              docs: {},
            },
      ),
    );
  });

  return { steered };
}

const sidebar = (page: Page) => page.getByRole("navigation", { name: "Workspaces", exact: true });

test("lists a remote session under its parent, with its running state", async ({ page }) => {
  await open(page);
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Ship the migration", exact: true }),
  ).toBeVisible();

  const row = sidebar(page).locator(".workspace-row");
  await expect(row).toHaveCount(1);
  await expect(row).toHaveText(/Ship the migration/);
  await expect(row.locator(".status-dot.working")).toBeVisible();

  const child = sidebar(page).locator(".workspace-child");
  await expect(child).toHaveCount(1);
  await expect(child).toHaveText(/Move the fixtures/);
  await expect(child.locator(".status-dot.working")).toBeVisible();
});

test("opens a remote session's transcript, and schedules and steers in its own object", async ({
  page,
}) => {
  await open(page);

  await page.goto(`/session/${remote}`);
  await expect(page.getByRole("heading", { name: "Move the fixtures", exact: true })).toBeVisible();
  await expect(page.getByText("Both fixture files are moved.", { exact: true })).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.location.pathname))
    .toBe(`/workspace/parent/session/${remote}`);

  const trigger = page.getByRole("button", { name: "Send later", exact: true });
  await trigger.click();

  const menu = page.getByRole("menu", { name: "Send later" });
  await expect(menu.getByRole("menuitem", { name: /^Tomorrow at / })).toBeVisible();
  await expect(page.getByText(/Scheduling is not available/)).toHaveCount(0);
  await expect(page.getByText(NOT_HOME, { exact: true })).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);

  await page.press("Escape");
  await page.getByLabel("Message your agent").fill("Try the second fixture file");
  await trigger.click();
  await menu.getByRole("menuitem", { name: /^Tomorrow at / }).click();

  await expect(page.getByLabel("Message your agent")).toHaveValue("");
  await expect(
    page.getByRole("button", { name: "Send later (1 scheduled)", exact: true }),
  ).toBeVisible();
});

test("sends a queued message now, from the object that hosts the session", async ({ page }) => {
  const { steered } = await open(page);
  await page.goto(`/workspace/parent/session/${remote}`);

  const queue = page.getByRole("region", { name: "Queued messages" });
  await expect(queue).toContainText("A second task");
  await queue.getByRole("button", { name: "Send now", exact: true }).click();

  await expect.poll(() => steered.length).toBe(1);
  expect(steered).toEqual([`/api/sessions/${remote}/queue/7/steer`]);

  await expect(page.getByText(NOT_HOME, { exact: true })).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(queue).toContainText("A second task");
});

test("a scheduler refusal no longer reads as a missing feature", async ({ page }) => {

  await open(page, { scheduled: "refused" });
  await page.goto(`/workspace/parent/session/${remote}`);

  await page.getByRole("button", { name: "Send later", exact: true }).click();

  const menu = page.getByRole("menu", { name: "Send later" });
  await expect(menu.getByRole("menuitem", { name: "Custom time…", exact: true })).toBeVisible();
  await expect(page.getByText(/Scheduling is not available/)).toHaveCount(0);
  await expect(page.getByText(NOT_HOME, { exact: true })).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("says what still lives on owner is not available yet without raising an alert", async ({
  page,
}) => {
  await open(page);
  await page.goto(`/workspace/parent/session/${remote}`);

  const child = sidebar(page).locator(".workspace-item").filter({ hasText: "Move the fixtures" });

  await child.hover();
  await child.getByRole("button", { name: "Archive session: Move the fixtures" }).click();

  const feedback = page.getByText(NOT_HOME, { exact: true });
  await expect(feedback).toBeVisible();
  await expect(feedback).toHaveAttribute("role", "status");
                                                         
  await expect(feedback).toHaveAttribute("class", /^feedback\s*$/);
  await expect(page.getByRole("alert")).toHaveCount(0);
});
