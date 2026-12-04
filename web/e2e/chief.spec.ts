import * as Schema from "effect/Schema";
import { expect, test } from "./browser";
import type { SavedSession } from "../src/lib/api";

const Rename = Schema.Struct({ name: Schema.String });
const Update = Schema.Struct({ archived: Schema.optional(Schema.Boolean) });

const now = Date.now();

const chief = {
  id: "chief",
  title: "Dolly",
  chief: true,
  model: "gpt-6-sol",
  repository: "",
  // Older than every workspace: it still comes first.
  updatedAt: now - 30 * 86_400_000,
  archived: false,
};

let chiefName = "Dolly";

// Sessions a test adds to the list, such as the chief's delegated ones.
let extra: SavedSession[] = [];
const shots = process.env.SCREENSHOT_DIR;
const updates: { id: string; body: unknown }[] = [];
const renames: unknown[] = [];

// Bodies of the sessions a test creates.
const created: unknown[] = [];

// Holds archive requests until a test releases them, to act while one is pending.
let holdArchive: Promise<void> | undefined;

test.beforeEach(async ({ page }) => {
  chiefName = "Dolly";
  extra = [];
  updates.length = 0;
  renames.length = 0;
  created.length = 0;
  holdArchive = undefined;
  await page.setViewportSize({ width: 1280, height: 800 });

  const sessions = () => [
    { ...chief, title: chiefName },
    {
      id: "pinned",
      title: "Pinned work",
      model: "gpt-6-sol",
      repository: "octocat/project",
      updatedAt: now - 3_600_000,
      archived: false,
      pinnedAt: now - 7_200_000,
    },
    {
      id: "recent",
      title: "Recent work",
      model: "gpt-6-sol",
      repository: "octocat/project",
      updatedAt: now,
      archived: false,
    },
    ...extra,
  ];

  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;

    if (path === "/api/sessions" && request.method() === "POST") {
      created.push(request.postDataJSON());

      return route.fulfill({ status: 201, json: { id: "new", model: "gpt-6-sol" } });
    }

    if (path === "/api/sessions") return route.fulfill({ json: sessions() });

    if (path === "/api/settings/chief") {
      if (request.method() === "PUT") {
        const body = Schema.decodeUnknownSync(Rename)(request.postDataJSON());
        renames.push(body);
        chiefName = body.name.trim();
      }

      return route.fulfill({ json: { name: chiefName } });
    }

    if (path.startsWith("/api/sessions/") && request.method() === "PUT") {
      const id = path.split("/").at(-1) ?? "";
      const body = request.postDataJSON();
      const { archived } = Schema.decodeUnknownSync(Update)(body);
      updates.push({ id, body });

      if (archived !== undefined && holdArchive) await holdArchive;

      // Archiving sticks, so a refreshed session list agrees.
      if (archived !== undefined)
        extra = extra.map((item) => (item.id === id ? { ...item, archived } : item));

      return route.fulfill({ json: request.postDataJSON() });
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

test("shows the chief of staff first, above pinned workspaces, with no archive control", async ({
  page,
}) => {
  await page.goto("/");

  const chiefList = page.getByRole("navigation", { name: "Chief of staff", exact: true });
  await expect(chiefList.locator(".workspace-row")).toHaveCount(1);
  await expect(chiefList).toContainText("Dolly");

  const pinned = page.getByRole("navigation", { name: "Pinned workspaces", exact: true });
  await expect(pinned).toContainText("Pinned work");

  // The chief is not also listed as a workspace.
  const workspaces = page.getByRole("navigation", { name: "Workspaces", exact: true });
  await expect(workspaces.locator(".workspace-row")).toHaveCount(1);
  await expect(workspaces).toContainText("Recent work");
  await expect(page.getByText("Archived workspaces (0)", { exact: true })).toBeVisible();

  const order = await page.evaluate(() => {
    const chief = document.querySelector('nav[aria-label="Chief of staff"]');
    const pinned = document.querySelector('nav[aria-label="Pinned workspaces"]');

    return Boolean(
      chief && pinned && chief.compareDocumentPosition(pinned) & Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  expect(order).toBe(true);

  // No archive, pin or rename control for it, in the sidebar or the header once it is open: its
  // name is set in Settings > Account.
  await expect(page.getByRole("button", { name: "Archive workspace: Dolly" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Pin workspace: Dolly" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Rename workspace: Dolly" })).toHaveCount(0);
  await chiefList.locator(".workspace-row").click();
  await expect(page.getByRole("heading", { name: "Dolly", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Archive session", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Pin workspace", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Rename session", exact: true })).toHaveCount(0);
  expect(updates).toEqual([]);

  // Other workspaces keep theirs.
  await workspaces.locator(".workspace-row").click();
  await expect(page.getByRole("button", { name: "Archive session", exact: true })).toBeVisible();
});

test("renames the chief of staff from Settings", async ({ page }) => {
  await page.goto("/settings/account");

  const name = page.getByLabel("Chief of staff");
  await expect(name).toHaveValue("Dolly");
  const save = page.getByRole("button", { name: "Save", exact: true });
  await expect(save).toBeDisabled();

  await name.fill("  Ada  ");
  await save.click();
  await expect(name).toHaveValue("Ada");
  expect(renames).toEqual([{ name: "Ada" }]);
  await expect(save).toBeDisabled();

  // Forty characters are allowed however many UTF-16 units they take; forty-one are not.
  await name.fill("🦊".repeat(41));
  await expect(save).toBeDisabled();
  await name.fill("🦊".repeat(40));
  await save.click();
  await expect(name).toHaveValue("🦊".repeat(40));
  expect(renames).toEqual([{ name: "Ada" }, { name: "🦊".repeat(40) }]);

  await page.getByRole("link", { name: "Back to app" }).click();
  const chiefList = page.getByRole("navigation", { name: "Chief of staff", exact: true });
  await expect(chiefList).toContainText("🦊".repeat(40));
});

test("lists each session the chief spawns as a workspace of its repository, marked as the chief's", async ({
  page,
}) => {
  extra = [
    {
      id: "delegated",
      parentId: "chief",
      // As an older server described it: in the chief's workspace.
      workspaceId: "chief",
      title: "Fix the sidebar grouping",
      model: "gpt-6-sol",
      repository: "octocat/dolly",
      updatedAt: now - 60_000,
      archived: false,
      running: true,
    },
    {
      id: "delegated-helper",
      parentId: "delegated",
      title: "Read the CI logs",
      model: "gpt-6-sol",
      repository: "octocat/dolly",
      updatedAt: now - 30_000,
      archived: false,
    },
    {
      id: "nested",
      parentId: "recent",
      title: "Child of recent work",
      model: "gpt-6-sol",
      repository: "octocat/project",
      updatedAt: now - 1_000,
      archived: false,
    },
  ];

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");

  const workspaces = page.getByRole("navigation", { name: "Workspaces", exact: true });
  await expect(workspaces).toContainText("Recent work");

  if (shots) await page.screenshot({ path: `${shots}/chief-spawned-desktop.png` });

  // It is listed in the chief's own section, above Recent, rather than among the owner's.
  const fromChief = page.getByRole("navigation", {
    name: "Workspaces from chief of staff",
    exact: true,
  });

  await expect(page.getByRole("button", { name: "From Dolly 1", exact: true })).toBeVisible();
  await expect(fromChief.locator(".workspace-row")).toHaveCount(1);
  await expect(workspaces.locator(".workspace-row")).toHaveCount(1);

  const delegated = fromChief
    .locator(".workspace-row")
    .filter({ hasText: "Fix the sidebar grouping" });

  // Badged with its own repository, octocat/dolly, not the chief's (none).
  await expect(delegated.locator(".repo-badge")).toHaveText("D");
  await expect(delegated.getByRole("img", { name: "Started by Dolly" })).toBeVisible();
  await expect(delegated.getByLabel("Agent working")).toBeVisible();

  // Other sessions' children, and the delegated session's own, are listed under their parent's row.
  await expect(
    workspaces.locator(".workspace-child").filter({ hasText: "Child of recent work" }),
  ).toHaveCount(1);
  await expect(
    fromChief.locator(".workspace-child").filter({ hasText: "Read the CI logs" }),
  ).toHaveCount(1);
  await expect(fromChief.locator(".workspace-from")).toHaveCount(1);

  // It opens as its own workspace, with a breadcrumb back to the chief and no keep-as-tab toggle.
  await delegated.click();
  await expect(page.getByRole("heading", { name: "Fix the sidebar grouping" })).toBeVisible();
  await expect(page).toHaveURL(/\/workspace\/delegated\/session\/delegated$/);
  await expect(page.getByRole("button", { name: "Dolly", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Keep as workspace tab" })).toHaveCount(0);

  // The phone sidebar lists it too.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/workspace/recent/session/recent");
  await page.getByRole("button", { name: "Open navigation", exact: true }).click();
  await expect(workspaces).toContainText("Recent work");

  if (shots) await page.screenshot({ path: `${shots}/chief-spawned-phone.png` });

  await expect(fromChief).toContainText("Fix the sidebar grouping");
});

test("lists orchestrators in their own section below the chief of staff, and starts one", async ({
  page,
}) => {
  extra = [
    {
      id: "api",
      title: "Own the public API",
      orchestrator: true,
      model: "gpt-6-sol",
      repository: "octocat/project",
      updatedAt: now - 60_000,
      createdAt: now - 86_400_000,
      archived: false,
    },
    {
      id: "rate",
      parentId: "api",
      title: "Add rate limit headers",
      model: "gpt-6-sol",
      repository: "octocat/project",
      updatedAt: now - 30_000,
      archived: false,
      running: true,
    },
  ];
  await page.goto("/");

  const chiefList = page.getByRole("navigation", { name: "Chief of staff", exact: true });
  const orchestrators = page.getByRole("navigation", { name: "Orchestrators", exact: true });
  // The chief of staff stays on its own.
  await expect(chiefList.locator(".workspace-row")).toHaveCount(1);
  await expect(orchestrators.locator(".workspace-row")).toHaveText(/Own the public API/);
  // Orchestrators start collapsed, so its worker shows once the row is opened.
  await orchestrators.getByRole("button", { name: "Show workers of Own the public API" }).click();
  await expect(orchestrators.locator(".workspace-child")).toHaveText(/Add rate limit headers/);

  // Not also a workspace of its own.
  const workspaces = page.getByRole("navigation", { name: "Workspaces", exact: true });
  await expect(workspaces).not.toContainText("Own the public API");

  if (shots) await page.screenshot({ path: `${shots}/orchestrators.png` });

  // It keeps its place: no pin, and no archive from the row (open it to archive from its header).
  await expect(orchestrators.getByRole("button", { name: /^Pin workspace/ })).toHaveCount(0);
  await expect(orchestrators.getByRole("button", { name: /^Archive workspace/ })).toHaveCount(0);
  await expect(
    orchestrators.getByRole("button", {
      name: "Rename workspace: Own the public API",
      exact: true,
    }),
  ).toHaveCount(1);

  // A search that only an orchestrator matches shows it, without an empty state.
  await page.getByRole("button", { name: "Search workspaces", exact: true }).click();
  await page.getByRole("searchbox", { name: "Search workspaces" }).fill("public API");
  await expect(orchestrators.locator(".workspace-row")).toHaveCount(1);
  await expect(page.getByText("No matching workspaces.")).toHaveCount(0);
  await page.getByRole("searchbox", { name: "Search workspaces" }).press("Escape");

  // The section's + opens the new session dialog as a new orchestrator.
  await page.getByRole("button", { name: "New orchestrator", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("New orchestrator");
  await expect(dialog.getByRole("button", { name: "Orchestrator", exact: true })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await dialog.getByRole("textbox", { name: "Task" }).fill("Own the billing service");
  await dialog.getByRole("button", { name: /Create/ }).click();
  await expect.poll(() => created.length).toBe(1);
  expect(created[0]).toMatchObject({ orchestrator: true });
});

test("shows an orchestrator's status, not a pull request, while its workers keep theirs", async ({
  page,
}) => {
  const pull = (number: number) => ({
    repository: "octocat/project",
    number,
    url: `https://github.com/octocat/project/pull/${number}`,
    state: "open" as const,
  });

  extra = [
    {
      id: "api",
      title: "Own the public API",
      orchestrator: true,
      model: "gpt-6-sol",
      repository: "octocat/project",
      updatedAt: now - 60_000,
      createdAt: now - 86_400_000,
      archived: false,
      // A pull request it read or linked, besides its worker's.
      pullRequest: pull(41),
    },
    {
      id: "rate",
      parentId: "api",
      title: "Add rate limit headers",
      model: "gpt-6-sol",
      repository: "octocat/project",
      updatedAt: now - 30_000,
      archived: false,
      pullRequest: pull(42),
    },
    {
      id: "billing",
      title: "Own billing",
      orchestrator: true,
      model: "gpt-6-sol",
      repository: "octocat/project",
      updatedAt: now - 120_000,
      createdAt: now - 2 * 86_400_000,
      archived: false,
      running: true,
    },
    {
      id: "search",
      title: "Own search",
      orchestrator: true,
      model: "gpt-6-sol",
      repository: "octocat/project",
      updatedAt: now - 180_000,
      createdAt: now - 3 * 86_400_000,
      archived: false,
    },
    {
      id: "ranking",
      parentId: "search",
      title: "Tune the ranking",
      model: "gpt-6-sol",
      repository: "octocat/project",
      updatedAt: now - 20_000,
      archived: false,
      running: true,
      pullRequest: pull(45),
    },
    {
      id: "docs",
      title: "Fix the docs",
      model: "gpt-6-sol",
      repository: "octocat/project",
      updatedAt: now - 10_000,
      archived: false,
      pullRequest: pull(43),
    },
  ];
  await page.goto("/");

  const orchestrators = page.getByRole("navigation", { name: "Orchestrators", exact: true });
  const api = orchestrators.locator(".workspace-row").filter({ hasText: "Own the public API" });
  await expect(api.getByLabel("Idle", { exact: true })).toHaveCount(1);
  await expect(api.locator(".workspace-icon")).toHaveCount(0);

  const billing = orchestrators.locator(".workspace-row").filter({ hasText: "Own billing" });
  await expect(billing.getByLabel("Agent working", { exact: true })).toHaveCount(1);

  // Workers start collapsed; open the orchestrator's to see their own status.
  await orchestrators.getByRole("button", { name: "Show workers of Own the public API" }).click();

  // Waiting on a running worker, an orchestrator reads as working, like any workspace.
  const search = orchestrators.locator(".workspace-row").filter({ hasText: "Own search" });
  await expect(search.getByLabel("Agent working", { exact: true })).toHaveCount(1);

  // Its worker, and a workspace outside the section, still show their pull requests.
  await expect(
    orchestrators.locator(".workspace-child").getByLabel("Pull request open #42", { exact: true }),
  ).toHaveCount(1);
  await expect(
    page
      .getByRole("navigation", { name: "Workspaces", exact: true })
      .getByLabel("Pull request open #43", { exact: true }),
  ).toHaveCount(1);

  if (shots) await page.screenshot({ path: `${shots}/orchestrator-status.png` });

  // Archived from its header (its sidebar row has no Archive), it still shows no pull request.
  await api.click();
  await expect(
    page.getByRole("heading", { name: "Own the public API", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Archive session", exact: true }).click();
  await page.getByRole("button", { name: /^Archived workspaces/ }).click();

  const archivedRow = page
    .getByRole("navigation", { name: "Workspaces", exact: true })
    .locator(".workspace-row")
    .filter({ hasText: "Own the public API" });

  await expect(archivedRow.getByLabel("Idle", { exact: true })).toHaveCount(1);
  await expect(archivedRow.getByLabel(/Pull request/)).toHaveCount(0);
});

test("archives a worker under an orchestrator, leaving the orchestrator and its other workers", async ({
  page,
}) => {
  extra = [
    {
      id: "api",
      title: "Own the public API",
      orchestrator: true,
      model: "gpt-6-sol",
      repository: "octocat/project",
      updatedAt: now - 60_000,
      createdAt: now - 86_400_000,
      archived: false,
    },
    {
      id: "rate",
      parentId: "api",
      title: "Add rate limit headers",
      model: "gpt-6-sol",
      repository: "octocat/project",
      updatedAt: now - 30_000,
      createdAt: now - 50_000,
      archived: false,
      running: true,
    },
    {
      id: "cursors",
      parentId: "api",
      title: "Document the pagination cursors",
      model: "gpt-6-sol",
      // Spawned into another repository than its orchestrator's.
      repository: "octocat/docs",
      updatedAt: now - 40_000,
      createdAt: now - 45_000,
      archived: false,
    },
  ];
  await page.goto("/");

  const orchestrators = page.getByRole("navigation", { name: "Orchestrators", exact: true });
  await orchestrators.getByRole("button", { name: "Show workers of Own the public API" }).click();
  const workers = orchestrators.getByRole("list", { name: "Spawned in Own the public API" });
  const worker = workers.locator(".workspace-item").filter({ hasText: "Document the pagination" });

  const archive = worker.getByRole("button", {
    name: "Archive session: Document the pagination cursors",
    exact: true,
  });

  await expect(workers.locator(".workspace-child")).toHaveCount(2);
  // Workers keep their place: archive only, no pin.
  await expect(workers.getByRole("button", { name: /^Pin/ })).toHaveCount(0);

  // Hidden until the row is hovered, as on workspace rows.
  await expect(archive).toHaveCSS("opacity", "0");
  await worker.hover();
  await expect(archive).toHaveCSS("opacity", "1");

  // And reached from the keyboard: Tab from the worker moves to its Archive.
  await page.mouse.move(1000, 700);
  await worker.locator(".workspace-child").focus();
  await expect(archive).toHaveCSS("opacity", "1");
  await page.keyboard.press("Tab");
  await expect(archive).toBeFocused();
  await page.keyboard.press("Enter");

  await expect.poll(() => updates).toEqual([{ id: "cursors", body: { archived: true } }]);
  await expect(workers.locator(".workspace-child")).toHaveCount(1);
  await expect(workers).not.toContainText("Document the pagination cursors");
  // The orchestrator and its other worker stay where they were.
  await expect(orchestrators.locator(".workspace-row")).toHaveText(/Own the public API/);
  await expect(workers).toContainText("Add rate limit headers");

  await page.getByRole("button", { name: "Archived workspaces (1)", exact: true }).click();
  const archived = page.getByRole("navigation", { name: "Workspaces", exact: true });
  await expect(archived.locator(".workspace-row")).toHaveCount(1);
  await expect(archived).toContainText("Document the pagination cursors");

  // Found by its own repository, not its orchestrator's.
  await page.getByRole("button", { name: "Search workspaces", exact: true }).click();
  await page.getByRole("searchbox", { name: "Search workspaces" }).fill("octocat/docs");
  await expect(archived.locator(".workspace-row")).toHaveCount(1);
  await page.getByRole("searchbox", { name: "Search workspaces" }).fill("octocat/project");
  await expect(archived.locator(".workspace-row")).toHaveCount(0);
  await page.getByRole("searchbox", { name: "Search workspaces" }).press("Escape");

  // Opened from Archived, it is the worker's own session, in the orchestrator's workspace.
  await archived.getByRole("button", { name: /Document the pagination cursors/ }).click();
  await expect(page).toHaveURL(/\/session\/cursors$/);

  await page.getByRole("button", { name: "Back to recent", exact: true }).click();
  await expect(orchestrators.locator(".workspace-row")).toHaveText(/Own the public API/);
  await expect(workers.locator(".workspace-child")).toHaveCount(1);
  await expect(workers).toContainText("Add rate limit headers");
});

test("archives an orchestrator from its session, never from its sidebar row", async ({ page }) => {
  extra = [
    {
      id: "api",
      title: "Own the public API",
      orchestrator: true,
      model: "gpt-6-sol",
      repository: "octocat/project",
      updatedAt: now - 60_000,
      createdAt: now - 86_400_000,
      archived: false,
    },
    {
      id: "rate",
      parentId: "api",
      title: "Add rate limit headers",
      model: "gpt-6-sol",
      repository: "octocat/project",
      updatedAt: now - 30_000,
      archived: false,
    },
    {
      id: "docs",
      title: "Fix the docs",
      model: "gpt-6-sol",
      repository: "octocat/project",
      updatedAt: now - 10_000,
      archived: false,
    },
  ];
  await page.goto("/");

  const orchestrators = page.getByRole("navigation", { name: "Orchestrators", exact: true });
  const api = orchestrators.locator(".workspace-item").filter({ hasText: "Own the public API" });

  await orchestrators.getByRole("button", { name: "Show workers of Own the public API" }).click();
  await api.hover();
  // Rename stays; there is no Pin (it keeps its place) and no Archive to hit by accident.
  await expect(
    api.getByRole("button", { name: "Rename workspace: Own the public API", exact: true }),
  ).toHaveCSS("opacity", "1");
  await expect(api.getByRole("button", { name: /^Pin workspace/ })).toHaveCount(0);
  await expect(api.getByRole("button", { name: /^Archive workspace/ })).toHaveCount(0);
  // No gap where Archive was: the title leaves room for one button, and the time makes way for it.
  await expect(api.locator(".workspace-row")).toHaveCSS("padding-right", "36px");

  // A worker under it keeps its own Archive, and it still works.
  const worker = orchestrators
    .getByRole("list", { name: "Spawned in Own the public API" })
    .locator(".workspace-item")
    .filter({ hasText: "Add rate limit headers" });

  const archiveWorker = worker.getByRole("button", {
    name: "Archive session: Add rate limit headers",
    exact: true,
  });

  await expect(archiveWorker).toHaveCount(1);

  // At phone width it is still Rename only: no action in reach of a thumb, and the time stays.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Open navigation", exact: true }).click();
  await expect(api.getByRole("button", { name: /^Archive/ })).toHaveCount(0);
  await expect(api.locator(".workspace-time")).toBeVisible();
  await expect(archiveWorker).toHaveCount(1);

  if (shots) await page.screenshot({ path: `${shots}/orchestrator-phone-actions.png` });

  await page.setViewportSize({ width: 1280, height: 800 });

  // The worker's Archive still works.
  await worker.hover();
  await archiveWorker.click();
  await expect.poll(() => updates).toEqual([{ id: "rate", body: { archived: true } }]);

  // So does an ordinary workspace's.
  const workspaces = page.getByRole("navigation", { name: "Workspaces", exact: true });
  const docs = workspaces.locator(".workspace-item").filter({ hasText: "Fix the docs" });

  const archiveDocs = docs.getByRole("button", {
    name: "Archive workspace: Fix the docs",
    exact: true,
  });

  await expect(archiveDocs).toHaveCount(1);
  await docs.hover();
  await archiveDocs.click();
  await expect.poll(() => updates.map((update) => update.id)).toEqual(["rate", "docs"]);
  await expect(workspaces).not.toContainText("Fix the docs");

  // On a touch screen the row has no action to take its time's place, so focusing it keeps the
  // time: no blank patch where the archive button used to be.
  await page.emulateTouch();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  expect(await page.evaluate(() => matchMedia("(hover: none)").matches)).toBe(true);
  await page.getByRole("button", { name: "Open navigation", exact: true }).click();
  await api.locator(".workspace-row").focus();
  await expect(api.locator(".workspace-time")).toHaveCSS("opacity", "1");
  await expect(api.getByRole("button", { name: /^Archive/ })).toHaveCount(0);

  // Inside the session, the header keeps the deliberate way to archive it.
  await page.setViewportSize({ width: 1280, height: 800 });
  await api.locator(".workspace-row").click();
  await expect(
    page.getByRole("heading", { name: "Own the public API", exact: true }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Archive session", exact: true }).click();
  await expect
    .poll(() => updates.find((update) => update.id === "api")?.body)
    .toEqual({ archived: true });
  await expect(orchestrators).not.toContainText("Own the public API");

  // It waits in Archived like any other session.
  await page.getByRole("button", { name: /^Archived workspaces/ }).click();
  await expect(
    page
      .getByRole("navigation", { name: "Workspaces", exact: true })
      .locator(".workspace-row")
      .filter({ hasText: "Own the public API" }),
  ).toHaveCount(1);
});

test("a pending worker archive doesn't pull the owner away from the session they opened since", async ({
  page,
}) => {
  extra = [
    {
      id: "api",
      title: "Own the public API",
      orchestrator: true,
      model: "gpt-6-sol",
      repository: "octocat/project",
      updatedAt: now - 60_000,
      createdAt: now - 86_400_000,
      archived: false,
    },
    ...["Add rate limit headers", "Document the pagination cursors"].map((title, index) => ({
      id: `worker-${index}`,
      parentId: "api",
      title,
      model: "gpt-6-sol",
      repository: "octocat/project",
      updatedAt: now - 30_000 - index,
      createdAt: now - 50_000 + index,
      archived: false,
    })),
  ];

  let release = () => {};

  holdArchive = new Promise((resolve) => (release = resolve));
  await page.goto("/");

  const orchestrators = page.getByRole("navigation", { name: "Orchestrators", exact: true });

  await orchestrators.getByRole("button", { name: "Show workers of Own the public API" }).click();
  const workers = orchestrators.getByRole("list", { name: "Spawned in Own the public API" });

  // Open the first worker, archive it, and open the other while the request is pending.
  await workers.locator(".workspace-child").filter({ hasText: "Add rate limit headers" }).click();
  await expect(page).toHaveURL(/\/session\/worker-0$/);
  const first = workers.locator(".workspace-item").filter({ hasText: "Add rate limit headers" });
  await first.hover();
  await first.getByRole("button", { name: "Archive session: Add rate limit headers" }).click();
  await expect.poll(() => updates.length).toBe(1);
  await workers
    .locator(".workspace-child")
    .filter({ hasText: "Document the pagination cursors" })
    .click();
  await expect(page).toHaveURL(/\/session\/worker-1$/);

  release();
  await expect(workers.locator(".workspace-child")).toHaveCount(1);
  // Still on the worker they opened, not sent to the orchestrator.
  await expect(page).toHaveURL(/\/session\/worker-1$/);
});
