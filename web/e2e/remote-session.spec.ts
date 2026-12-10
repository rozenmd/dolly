import { expect, test, type Page } from "./browser";

// A session hosted by its own object: `owner` lists the row its session pushed (session-facts),
// nests it under its parent and lights its running dot, and its per-session routes answer 409
// "Not available for this session yet" until the route moves. The transcript, prompts and messages
// already come from the object that hosts it, so the page must still open — and say plainly that
// the one panel is not available, never present that sentence as an error.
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
  // One message waiting for the run: its actions are `owner` routes too, so they answer the same
  // refusal (`pi.inbox` is the queue the composer shows).
  docs: { "pi.inbox": { items: [{ id: 7, mode: "followUp", content: "A second task" }] } },
});

async function open(page: Page) {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;

    if (path === "/api/sessions") return route.fulfill({ json: fixture });

    if (path === "/api/auth") return route.fulfill({ json: signedIn });

    // Every route still on `owner` for a session with a home: scheduling and the queue are the two
    // this journey needs, and they answer the refusal the app turns into a plain "not yet" line.
    if (path === `/api/sessions/${remote}/scheduled`)
      return route.fulfill({ status: 409, json: { error: NOT_HOME } });

    if (path === `/api/sessions/${remote}/queue/7/steer`)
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

test("opens a remote session's transcript and says a panel is not available yet, not an error", async ({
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

  // The panel that cannot answer yet says so plainly: not the raw Worker sentence, and not as an
  // alert the owner is expected to act on.
  await page.getByRole("button", { name: "Send later", exact: true }).click();
  const menu = page.getByRole("menu", { name: "Send later" });
  await expect(menu.getByText("Scheduling is not available for this session yet.")).toBeVisible();
  await expect(page.getByText(NOT_HOME, { exact: true })).toHaveCount(0);
  await expect(page.getByRole("alert")).not.toContainText(NOT_HOME);
});

test("says a queue action is not available yet without raising an alert", async ({ page }) => {
  await open(page);
  await page.goto(`/workspace/parent/session/${remote}`);

  // The session object publishes its own queue, so the composer lists the waiting message.
  const queue = page.getByRole("region", { name: "Queued messages" });
  await expect(queue).toContainText("A second task");
  await queue.getByRole("button", { name: "Send now", exact: true }).click();

  // The action's 409 is the same missing-route sentence, said as a plain status: the transcript and
  // the queue stay as they are, and nothing is styled or announced as a failure to act on.
  const feedback = page.getByText(NOT_HOME, { exact: true });
  await expect(feedback).toBeVisible();
  await expect(feedback).toHaveAttribute("role", "status");
  // The banner's only class, with no `error-text` on it.
  await expect(feedback).toHaveAttribute("class", /^feedback\s*$/);
  await expect(page.getByRole("alert")).not.toContainText(NOT_HOME);
});
