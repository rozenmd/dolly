import * as Schema from "effect/Schema";
import { expect, test, type Page } from "./browser";
import type { Preferences, SavedSession } from "../src/lib/api";

const now = Date.now();
const shots = process.env.SCREENSHOT_DIR;

const PreferencesBody = Schema.Struct({ chiefWorkspacesOpen: Schema.optional(Schema.Boolean) });

const session = (fields: Partial<SavedSession> & { id: string; title: string }): SavedSession => ({
  model: "gpt-6-sol",
  repository: "octocat/project",
  updatedAt: now,
  archived: false,
  ...fields,
});

const sessions: SavedSession[] = [
  session({
    id: "chief",
    title: "Dolly",
    chief: true,
    repository: "",
    updatedAt: now - 86_400_000,
  }),
  session({ id: "pinned", title: "Pinned work", updatedAt: now - 3_600_000, pinnedAt: now - 7e6 }),
  session({ id: "human-1", title: "Redesign onboarding flow", updatedAt: now - 120_000 }),
  session({
    id: "human-2",
    title: "Investigate flaky deploy",
    repository: "octocat/infra",
    updatedAt: now - 7_200_000,
  }),
  session({
    id: "spawned-1",
    parentId: "chief",
    title: "Fix the sidebar grouping",
    repository: "octocat/dolly",
    updatedAt: now - 60_000,
    running: true,
  }),
  session({
    id: "spawned-2",
    parentId: "chief",
    title: "Bump dependencies",
    repository: "octocat/dolly",
    updatedAt: now - 5_400_000,
  }),
  session({
    id: "spawned-3",
    parentId: "chief",
    title: "Triage open papercuts",
    repository: "octocat/infra",
    updatedAt: now - 10_800_000,
  }),
];

/** What the server has saved; undefined until a test sets it. */
let saved: Partial<Preferences> = {};
const writes: unknown[] = [];

// Sessions a test adds to the list.
let extra: SavedSession[] = [];

// How long the next save takes to reach the server, to model a slow request.
let nextWriteDelay = 0;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test.beforeEach(async ({ page }) => {
  saved = {};
  writes.length = 0;
  extra = [];
  nextWriteDelay = 0;

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;

    if (path === "/api/sessions") return route.fulfill({ json: [...sessions, ...extra] });

    if (path === "/api/settings/chief") return route.fulfill({ json: { name: "Dolly" } });

    if (path === "/api/settings/preferences") {
      if (request.method() === "PUT") {
        const body = Schema.decodeUnknownSync(PreferencesBody)(request.postDataJSON());
        const delay = nextWriteDelay;
        nextWriteDelay = 0;
        await pause(delay);
        writes.push(body);
        saved = { ...saved, ...body };
      }

      return route.fulfill({ json: { chiefWorkspacesOpen: true, busySend: "steer", ...saved } });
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
});

const toggle = (page: Page) => page.getByRole("button", { name: /^From Dolly 3/ });

const chiefList = (page: Page) =>
  page.getByRole("navigation", { name: "Workspaces from chief of staff", exact: true });

const ownList = (page: Page) => page.getByRole("navigation", { name: "Workspaces", exact: true });

test("lists the chief's workspaces in their own section above Recent", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/workspace/human-1/session/human-1");

  await expect(toggle(page)).toHaveAttribute("aria-expanded", "true");
  await expect(chiefList(page).locator(".workspace-row")).toHaveCount(3);
  await expect(chiefList(page)).toContainText("Fix the sidebar grouping");
  await expect(chiefList(page)).toContainText("Triage open papercuts");

  // The owner's own sessions stay in Recent, and pinned ones in Pinned, whoever started them.
  await expect(ownList(page).locator(".workspace-row")).toHaveCount(2);
  await expect(ownList(page)).toContainText("Redesign onboarding flow");
  await expect(ownList(page)).not.toContainText("Fix the sidebar grouping");
  await expect(page.getByText("Recent", { exact: false }).first()).toBeVisible();

  const order = await page.evaluate(() => {
    const chief = document.querySelector('nav[aria-label="Workspaces from chief of staff"]');
    const own = document.querySelector('nav[aria-label="Workspaces"]');

    return Boolean(
      chief && own && chief.compareDocumentPosition(own) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  expect(order).toBe(true);
  expect(writes).toEqual([]);
});

test("closing the section saves it for the owner, and a fresh browser opens it closed", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/workspace/human-1/session/human-1");
  await expect(chiefList(page)).toBeVisible();

  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute("aria-expanded", "false");
  await expect(chiefList(page)).toHaveCount(0);
  await expect.poll(() => writes).toEqual([{ chiefWorkspacesOpen: false }]);
  // A running workspace in the closed section still shows on its heading.
  await expect(toggle(page).getByLabel("Agent working")).toBeVisible();
  await expect(ownList(page)).toContainText("Redesign onboarding flow");

  // Another browser has nothing remembered: the server's preference still closes it.
  await page.evaluate(() => localStorage.clear());
  await page.reload();
  await expect(ownList(page)).toContainText("Redesign onboarding flow");
  await expect(toggle(page)).toHaveAttribute("aria-expanded", "false");
  await expect(chiefList(page)).toHaveCount(0);

  // A search looks inside the closed section without opening it for good.
  await page.getByRole("button", { name: "Search workspaces", exact: true }).click();
  await page.getByRole("searchbox", { name: "Search workspaces" }).fill("papercuts");
  await expect(chiefList(page).locator(".workspace-row")).toHaveCount(1);
  await expect(chiefList(page)).toContainText("Triage open papercuts");
  await page.getByRole("searchbox", { name: "Search workspaces" }).press("Escape");
  await expect(chiefList(page)).toHaveCount(0);

  await toggle(page).click();
  await expect(chiefList(page).locator(".workspace-row")).toHaveCount(3);
  await expect
    .poll(() => writes)
    .toEqual([{ chiefWorkspacesOpen: false }, { chiefWorkspacesOpen: true }]);
});

test("saves toggles in click order even when a save is slow", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/workspace/human-1/session/human-1");
  await expect(chiefList(page)).toBeVisible();

  // The close is slow to arrive; the reopen right after it must still be what the server keeps.
  nextWriteDelay = 1_500;
  await toggle(page).click();
  await toggle(page).click();
  await expect(toggle(page)).toHaveAttribute("aria-expanded", "true");
  await expect
    .poll(() => writes)
    .toEqual([{ chiefWorkspacesOpen: false }, { chiefWorkspacesOpen: true }]);
  expect(saved).toEqual({ chiefWorkspacesOpen: true });
});

test("a closed section's workspaces are not offered by Show older", async ({ page }) => {
  // Only the chief's workspaces have older ones.
  extra = Array.from({ length: 6 }, (_, index) =>
    session({
      id: `old-${index}`,
      parentId: "chief",
      title: `Old delegated ${index}`,
      updatedAt: now - (10 + index) * 86_400_000,
    }),
  );
  saved = { chiefWorkspacesOpen: false };

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/workspace/human-1/session/human-1");
  await expect(ownList(page)).toContainText("Redesign onboarding flow");

  // Closed, it counts every one of its workspaces and leaves nothing for Show older.
  const heading = page.getByRole("button", { name: /^From Dolly 9/ });
  await expect(heading).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByRole("button", { name: /^Show older/ })).toHaveCount(0);

  // Open, the old ones wait behind Show older as in Recent.
  await heading.click();
  await expect(chiefList(page).locator(".workspace-row")).toHaveCount(5);
  await page.getByRole("button", { name: "Show older (4)", exact: true }).click();
  await expect(chiefList(page).locator(".workspace-row")).toHaveCount(9);
});

test("screenshots the sidebar on desktop and phone", async ({ page }) => {
  for (const [name, width, height] of [
    ["desktop", 1440, 900],
    ["phone", 390, 844],
  ] as const) {
    saved = {};
    await page.setViewportSize({ width, height });
    await page.goto("/workspace/human-1/session/human-1");

    if (name === "phone")
      await page.getByRole("button", { name: "Open navigation", exact: true }).click();

    await expect(ownList(page)).toContainText("Redesign onboarding flow");

    if (shots) await page.screenshot({ path: `${shots}/${name}.png` });

    await toggle(page).click();
    await expect(chiefList(page)).toHaveCount(0);

    if (shots) await page.screenshot({ path: `${shots}/${name}-closed.png` });
  }
});
