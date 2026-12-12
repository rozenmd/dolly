import { expect, test, type Page } from "./browser";
import type { SavedSession } from "../src/lib/api";

const now = Date.now();
const minutes = (count: number) => now - count * 60_000;

const session = (fields: Partial<SavedSession> & { id: string; title: string }): SavedSession => ({
  model: "gpt-6-sol",
  repository: "octocat/project",
  updatedAt: now,
  archived: false,
  ...fields,
});

const fixture = (): SavedSession[] => [
  session({
    id: "deploy",
    title: "Watch the deploy",
                                                                            
    updatedAt: minutes(1),
    promptedAt: minutes(180),
    createdAt: minutes(300),
  }),
  session({
    id: "login",
    title: "Fix the login bug",
    updatedAt: minutes(60),
    promptedAt: minutes(60),
    createdAt: minutes(400),
  }),
  session({
    id: "docs",
    title: "Write the docs",
    updatedAt: minutes(5),
    promptedAt: minutes(120),
    createdAt: minutes(500),
  }),
                                                                                                
  session({
    id: "worker-old",
    parentId: "docs",
    title: "Draft the API page",
    updatedAt: minutes(2),
    createdAt: minutes(110),
  }),
  session({
    id: "worker-new",
    parentId: "docs",
    title: "Draft the CLI page",
    updatedAt: minutes(30),
    createdAt: minutes(100),
  }),
  session({
    id: "worker-prompted",
    parentId: "docs",
    title: "Check the examples",
    updatedAt: minutes(40),
    promptedAt: minutes(20),
    createdAt: minutes(115),
  }),
                                                                                         
  session({
    id: "orch-old",
    title: "Billing",
    orchestrator: true,
    updatedAt: minutes(500),
    promptedAt: minutes(500),
    createdAt: minutes(900),
  }),
  session({
    id: "orch-new",
    title: "Growth",
    orchestrator: true,
    updatedAt: minutes(400),
    promptedAt: minutes(10),
    createdAt: minutes(800),
  }),
  session({
    id: "pin-first",
    title: "Pinned first",
    pinnedAt: minutes(1000),
    promptedAt: minutes(900),
    createdAt: minutes(1100),
  }),
  session({
    id: "pin-second",
    title: "Pinned second",
    pinnedAt: minutes(950),
    promptedAt: minutes(3),
    createdAt: minutes(1050),
  }),
];

let sessions: SavedSession[] = [];
let lists = 0;
const feeds: { send: (message: string) => void }[] = [];

async function titles(
  page: Page,
  role: "navigation" | "list",
  name: string,
  rows = ".workspace-row",
) {
  const list = page.getByRole(role, { name, exact: true }).locator(`${rows} .workspace-title`);
  const count = await list.count();

  return Promise.all(Array.from({ length: count }, (_, index) => list.nth(index).textContent()));
}

const workspaces = (page: Page) => titles(page, "navigation", "Workspaces");

test.beforeEach(async ({ page }) => {
  sessions = fixture();
  lists = 0;
  feeds.length = 0;
  await page.setViewportSize({ width: 1280, height: 800 });

  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;

    if (path === "/api/sessions") {
      lists++;

      return route.fulfill({ json: sessions });
    }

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
  await page.goto("/workspace/docs/session/docs");
});

test("orders workspaces and their workers by the owner's last prompt, and only it moves them", async ({
  page,
}) => {
  await expect
    .poll(() => workspaces(page))
    .toEqual(["Fix the login bug", "Write the docs", "Watch the deploy"]);

  expect(await titles(page, "list", "Spawned in Write the docs", ".workspace-child")).toEqual([
    "Check the examples",
    "Draft the CLI page",
    "Draft the API page",
  ]);

  expect(await titles(page, "navigation", "Orchestrators")).toEqual(["Billing", "Growth"]);
  expect(await titles(page, "navigation", "Pinned workspaces")).toEqual([
    "Pinned first",
    "Pinned second",
  ]);

  await expect.poll(() => feeds.length).toBe(1);
                                                                       
  sessions = sessions.map((item) =>
    item.id === "deploy" || item.id === "worker-old"
      ? { ...item, updatedAt: Date.now(), running: true }
      : item,
  );
  const refetched = lists;
  feeds[0]?.send(JSON.stringify({ type: "sessions" }));
  await expect.poll(() => lists > refetched).toBe(true);
  await expect(
    page
      .getByRole("navigation", { name: "Workspaces", exact: true })
      .locator(".workspace-item")
      .filter({ hasText: "Watch the deploy" })
      .getByLabel("Agent working"),
  ).toBeVisible();
  expect(await workspaces(page)).toEqual([
    "Fix the login bug",
    "Write the docs",
    "Watch the deploy",
  ]);

  sessions = sessions.map((item) =>
    item.id === "deploy" ? { ...item, promptedAt: Date.now() } : item,
  );
  feeds[0]?.send(JSON.stringify({ type: "sessions" }));
  await expect
    .poll(() => workspaces(page))
    .toEqual(["Watch the deploy", "Fix the login bug", "Write the docs"]);
});
