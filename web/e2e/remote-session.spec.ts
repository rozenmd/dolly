import { expect, test, type Page } from "./browser";

// A session hosted by its own object: `owner` lists the row its session pushed (session-facts),
// nests it under its parent and lights its running dot, and the per-session routes that read and
// write the session's own object — its transcript, queue, schedule and workspace — are answered
// there. The routes that still live on `owner` (a session's list row: rename, archive, kept,
// pinned, settings; and the child registry) answer 409 "Not available for this session yet", which
// the page must show as a plain status rather than an error the owner is expected to act on.
const now = Date.now();

/** The fixture's public id is a legacy UUID; nothing in the app parses a session id as a number. */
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

/** The parent the worker belongs to, then the worker itself, with the facts its object pushed. */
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
  // One message waiting for the run: `pi.inbox` is the queue the composer shows, published by the
  // object that hosts the session.
  docs: { "pi.inbox": { items: [{ id: 7, mode: "followUp", content: "A second task" }] } },
});

type Pending = { id: string; at: string; prompt: string; source: "agent" | "owner" };

/**
 * Serve the API a session hosted by its own object answers. `scheduled` picks what the scheduler's
 * list route says: the object's pending prompts, or the refusal a route that still lives on `owner`
 * gives, which is what the menu used to turn into its own line.
 */
async function open(page: Page, options: { scheduled?: "pending" | "refused" } = {}) {
  // What the session object's scheduler holds, as the menu reads it back.
  const pending: Pending[] = [];
  // The queue actions this session's own object was asked to perform.
  const steered: string[] = [];

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;

    if (path === "/api/sessions") return route.fulfill({ json: fixture });

    if (path === "/api/auth") return route.fulfill({ json: signedIn });

    // The scheduler lives in the session's own object: the menu lists what is pending there and
    // schedules into it.
    if (path === `/api/sessions/${remote}/scheduled` && route.request().method() === "POST") {
      const body = route.request().postDataJSON();

      pending.push({ id: "41", at: body.at, prompt: body.content, source: "owner" });

      return route.fulfill({ status: 201, json: { id: "41", at: body.at } });
    }

    if (path === `/api/sessions/${remote}/scheduled` && options.scheduled === "refused")
      return route.fulfill({ status: 409, json: { error: NOT_HOME } });

    if (path === `/api/sessions/${remote}/scheduled`)
      return route.fulfill({ json: { now: new Date().toISOString(), scheduled: pending } });

    // The queue lives there too: the composer's "Send now" steers the queued message there, so the
    // fixture answers the route the app actually posts, and records it.
    if (path === `/api/sessions/${remote}/queue/7/steer`) {
      steered.push(path);

      return route.fulfill({ status: 202, json: { state: "steering" } });
    }

    // Archive is still `owner`'s route for a session with a home: the refusal the app turns into a
    // plain status line.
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

  // One workspace row, named after the parent, working because its remote worker is.
  const row = sidebar(page).locator(".workspace-row");
  await expect(row).toHaveCount(1);
  await expect(row).toHaveText(/Ship the migration/);
  await expect(row.locator(".status-dot.working")).toBeVisible();

  // The worker is a child of that row, not a row of its own, and carries its own dot.
  const child = sidebar(page).locator(".workspace-child");
  await expect(child).toHaveCount(1);
  await expect(child).toHaveText(/Move the fixtures/);
  await expect(child.locator(".status-dot.working")).toBeVisible();
});

test("opens a remote session's transcript, and schedules and steers in its own object", async ({
  page,
}) => {
  await open(page);

  // A bare session link works with a legacy UUID public id, and the app rewrites it to the
  // session's workspace.
  await page.goto(`/session/${remote}`);
  await expect(page.getByRole("heading", { name: "Move the fixtures", exact: true })).toBeVisible();
  await expect(page.getByText("Both fixture files are moved.", { exact: true })).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => window.location.pathname))
    .toBe(`/workspace/parent/session/${remote}`);

  // Scheduling is answered by the object that hosts the session, so the menu offers its picks
  // instead of saying the panel is missing.
  const trigger = page.getByRole("button", { name: "Send later", exact: true });
  await trigger.click();

  const menu = page.getByRole("menu", { name: "Send later" });
  await expect(menu.getByRole("menuitem", { name: /^Tomorrow at / })).toBeVisible();
  await expect(page.getByText(/Scheduling is not available/)).toHaveCount(0);
  await expect(page.getByText(NOT_HOME, { exact: true })).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);

  // A pick schedules the draft there, and the menu counts it.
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

  // The session object publishes its own queue, so the composer lists the waiting message.
  const queue = page.getByRole("region", { name: "Queued messages" });
  await expect(queue).toContainText("A second task");
  await queue.getByRole("button", { name: "Send now", exact: true }).click();

  // "Send now" steers the message: the request names the route the object that hosts the session
  // answers, and no other. A route the app does not post would leave the queue as it was, and the
  // action would pass unnoticed.
  await expect.poll(() => steered.length).toBe(1);
  expect(steered).toEqual([`/api/sessions/${remote}/queue/7/steer`]);

  // No refusal line and no alert: nothing here is a missing feature any more.
  await expect(page.getByText(NOT_HOME, { exact: true })).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(queue).toContainText("A second task");
});

test("a scheduler refusal no longer reads as a missing feature", async ({ page }) => {
  // The route this PR made the session object answer used to be the one the menu turned into
  // "Scheduling is not available for this session yet."; that line is gone, so even a refusal
  // leaves the menu as an ordinary menu, with no sentence about the session.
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

  // Archiving a session is still `owner`'s route for a session it does not host: the plain refusal
  // reads as a status beside the working transcript, never as a failure to act on.
  const child = sidebar(page).locator(".workspace-item").filter({ hasText: "Move the fixtures" });

  // The row's actions show on hover, as for any other worker.
  await child.hover();
  await child.getByRole("button", { name: "Archive session: Move the fixtures" }).click();

  const feedback = page.getByText(NOT_HOME, { exact: true });
  await expect(feedback).toBeVisible();
  await expect(feedback).toHaveAttribute("role", "status");
  // The banner's only class, with no `error-text` on it.
  await expect(feedback).toHaveAttribute("class", /^feedback\s*$/);
  await expect(page.getByRole("alert")).toHaveCount(0);
});
