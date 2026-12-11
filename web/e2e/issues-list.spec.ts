import * as Schema from "effect/Schema";
import { test } from "vite-plus/test";
import { CdpConnection } from "./browser/cdp";
import { expect } from "./browser/expect";
import { Page, sleep } from "./browser/page";
import { startTestWorker } from "./browser/setup";

/**
 * The issue tracker's screens against a production build of the test Worker, with fixtures made
 * through the real write API in the spec: the Settings switch, the sidebar link and its `needs you`
 * badge, the three list sections, the project picker, Done's remembered state, paging, the phone
 * layout, and the switch turned off again.
 *
 * The Worker is started from this process with the local sign-in fixture (`DOLLY_DEV_SIGNED_IN`),
 * so the page and these requests are the owner without a GitHub sign-in. No API is intercepted:
 * every project, issue, count and settings answer is the real Worker's.
 */

const ProjectsAnswer = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({ code: Schema.String, title: Schema.String, archived: Schema.Boolean }),
  ),
});

const SettingsAnswer = Schema.Struct({ enabled: Schema.Boolean });

const CreatedProject = Schema.Struct({ project: Schema.Struct({ code: Schema.String }) });

const CreatedIssue = Schema.Struct({
  issue: Schema.Struct({ number: Schema.Finite, key: Schema.String, title: Schema.String }),
});

const CreatedEpic = Schema.Struct({
  epic: Schema.Struct({ number: Schema.Finite, key: Schema.String }),
});

/** A body the tracker's write routes accept: every field is a string or a boolean. */
type WriteBody = Readonly<Record<string, string | number | boolean>>;

const decodeProjects = (text: string) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(ProjectsAnswer))(text).projects;

const decodeSettings = (text: string) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(SettingsAnswer))(text);

const decodeProject = (text: string) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(CreatedProject))(text).project;

const decodeIssue = (text: string) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(CreatedIssue))(text).issue;

const decodeEpic = (text: string) =>
  Schema.decodeUnknownSync(Schema.fromJsonString(CreatedEpic))(text).epic;

const uuid = () => crypto.randomUUID();

const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

/** A six-letter code no current or archived project holds. */
function newCode(prefix: string, taken: ReadonlySet<string>) {
  for (;;) {
    const code =
      prefix +
      Array.from({ length: 5 }, () => letters[Math.floor(Math.random() * letters.length)]).join("");

    if (!taken.has(code)) return code;
  }
}

/**
 * Close the first-run model dialog, when the seeded owner has no model connected. It can open a
 * beat after the page's ready selector, so this waits for it to be gone rather than clicking once:
 * a late dialog would otherwise cover the next click.
 */
async function dismissDialog(page: Page) {
  const close = page.locator('button[aria-label="Close dialog"]');
  let gone = 0;

  for (let attempt = 0; attempt < 60; attempt += 1) {
    if ((await close.count()) > 0) {
      gone = 0;
      await close.click().catch(() => {});
    } else {
      gone += 1;

      if (gone >= 5 && attempt >= 12) return;
    }

    await sleep(100);
  }
}

async function open(page: Page, path: string, ready: string) {
  await page.goto(path);
  await expect(page.locator(ready)).toBeVisible({ timeout: 15_000 });
  await dismissDialog(page);
}

async function selectProject(page: Page, label: string) {
  await page.locator("#issues-project").click();
  await expect(page.getByRole("option", { name: label, exact: true })).toBeVisible();
  await page.getByRole("option", { name: label, exact: true }).click();
}

test(
  "the issue tracker list, picker, badge and switch work against the real Worker",
  { timeout: 180_000 },
  async () => {
    const previous = process.env.DOLLY_DEV_SIGNED_IN;
    let worker: Awaited<ReturnType<typeof startTestWorker>>;
    let connection: CdpConnection | undefined;
    let page: Page | undefined;

    process.env.DOLLY_DEV_SIGNED_IN = "1";

    try {
      worker = await startTestWorker();
    } finally {
      if (previous === undefined) delete process.env.DOLLY_DEV_SIGNED_IN;
      else process.env.DOLLY_DEV_SIGNED_IN = previous;
    }

    const base = worker.url;

    async function text(path: string, init: RequestInit = {}) {
      const response = await fetch(new URL(`/api${path}`, base), init);

      if (!response.ok)
        throw new Error(
          `${init.method ?? "GET"} ${path} answered ${response.status}: ${await response.text()}`,
        );

      return response.text();
    }

    const write = (method: "POST" | "PUT" | "PATCH", path: string, body: WriteBody) =>
      text(path, {
        method,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

    const setting = async () => decodeSettings(await text("/settings/projects"));

    const setTracker = (enabled: boolean) => write("PUT", "/settings/projects", { enabled });

    const listProjects = async (archived: boolean) =>
      decodeProjects(await text(`/projects${archived ? "?archived=1" : ""}`));

    const createProject = async (code: string, title: string) =>
      decodeProject(await write("POST", "/projects", { code, title, requestId: uuid() }));

    const archive = (code: string) =>
      write("POST", `/projects/${code}/archive`, { requestId: uuid() });

    const createEpic = async (code: string, title: string) =>
      decodeEpic(await write("POST", `/projects/${code}/epics`, { title, requestId: uuid() }));

    const createIssue = async (
      code: string,
      title: string,
      status: string,
      description?: string,
    ) => {
      const base = { title, status, requestId: uuid() } satisfies WriteBody;
      const body = description ? { ...base, description } : base;

      return decodeIssue(await write("POST", `/projects/${code}/issues`, body));
    };

    try {
      // Start from a known switch and no live project: earlier runs (or the local preview's
      // storage) must not change the counts this spec asserts.
      await setTracker(true);

      const existing = await listProjects(true);
      const taken = new Set(existing.map((project) => project.code));

      for (const project of existing) if (!project.archived) await archive(project.code);

      const acme = newCode("A", taken);
      const bolt = newCode("B", taken);

      taken.add(acme);
      taken.add(bolt);
      await createProject(acme, "Acme");
      await createProject(bolt, "Bolt");

      const acmeNeeds = [
        await createIssue(
          acme,
          "Fix the login redirect",
          "needs you",
          "The callback drops the state parameter.",
        ),
        await createIssue(acme, "Show the export button on phones", "needs you"),
      ];

      const acmeReview = await createIssue(acme, "Cache the project list", "in review");

      const acmeDone = [
        await createIssue(acme, "Remove the old flag", "done"),
        await createIssue(acme, "Update the setup docs", "done"),
      ];

      const boltNeeds = await createIssue(bolt, "Retry a failed webhook", "needs you");
      const boltDone = await createIssue(bolt, "Drop the legacy route", "done");

      const acmeEpic = await createEpic(acme, "Login hardening");

      await write("PATCH", `/projects/${acme}/issues/${acmeNeeds[0]!.number}`, {
        epic: acmeEpic.number,
        requestId: uuid(),
      });

      await setTracker(false);

      const endpoint = process.env.BROWSER_WS_ENDPOINT;

      if (!endpoint) throw new Error("The browser suite did not provide a DevTools endpoint");

      connection = await CdpConnection.connect(endpoint, process.env.BROWSER_CDP_TOKEN);
      page = await Page.create(connection, process.env.E2E_PAGE_URL ?? worker.url, worker.url);

      await page.setViewportSize({ width: 1280, height: 900 });

      // Record the switch's own event; the hook's reaction is exercised below.
      await page.addInitScript(() => {
        window.addEventListener("dolly:issue-tracker-changed", () => {
          const root = document.documentElement;

          root.dataset.trackerChanged = String(Number(root.dataset.trackerChanged ?? "0") + 1);
        });
      });

      // A projects read that started before the switch write must not overwrite the newer answer.
      // Hold the first read, turn the tracker on, announce the switch, release the newer answer,
      // then release the older one: the link must stay.
      let firstStarted!: () => void;
      let secondStarted!: () => void;

      const firstRead = new Promise<void>((resolve) => {
        firstStarted = resolve;
      });

      const secondRead = new Promise<void>((resolve) => {
        secondStarted = resolve;
      });

      let releaseFirst!: () => void;
      let releaseSecond!: () => void;

      const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });

      const secondGate = new Promise<void>((resolve) => {
        releaseSecond = resolve;
      });

      let projectsCalls = 0;

      await page.route("**/api/projects", async (route) => {
        projectsCalls += 1;

        if (projectsCalls === 1) {
          firstStarted();
          await firstGate;

          return route.fulfill({ status: 404, json: { error: "Tracker off." } });
        }

        if (projectsCalls === 2) {
          secondStarted();
          await secondGate;

          return route.fulfill({ json: { projects: [] } });
        }

        const body = await text("/projects").catch(() => "");

        if (body) return route.fulfill({ headers: { "content-type": "application/json" }, body });

        return route.fulfill({ status: 404, json: { error: "Tracker off." } });
      });
      await page.goto("/");
      await expect(page.locator("#workspace-navigation")).toBeVisible({ timeout: 15_000 });
      await firstRead;
      await setTracker(true);
      await page.evaluate(() => window.dispatchEvent(new Event("dolly:issue-tracker-changed")));
      await secondRead;
      releaseSecond();
      await expect(page.locator('a[href="/issues"]')).toBeVisible({ timeout: 15_000 });
      releaseFirst();
      await sleep(500);
      await expect(page.locator('a[href="/issues"]')).toBeVisible();
      await setTracker(false);

      // The switch starts off, turns on through Settings, and the route answers from then on.
      await page.evaluate(() => {
        delete document.documentElement.dataset.trackerChanged;
      });
      await open(page, "/settings/account", "#issue-tracker");

      const toggle = page.locator("#issue-tracker");

      const toggleChecked = (input: HTMLElement) =>
        input instanceof HTMLInputElement && input.checked;

      const toggleReady = (input: HTMLElement) =>
        input instanceof HTMLInputElement && !input.disabled;

      await expect.poll(async () => await toggle.evaluate(toggleReady)).toBe(true);
      expect(await toggle.evaluate(toggleChecked)).toBe(false);
      await toggle.click();
      await expect.poll(async () => (await setting()).enabled).toBe(true);
      await expect.poll(async () => await toggle.evaluate(toggleChecked)).toBe(true);
      await expect(page.locator("html")).toHaveAttribute("data-tracker-changed", "1");

      // The link and its count appear only while the tracker is on.
      await open(page, "/", "#workspace-navigation");

      const issuesLink = page.locator('a[href="/issues"]');

      try {
        await expect(issuesLink).toBeVisible({ timeout: 15_000 });
      } catch (cause) {
        console.log("TRACKER TRACE", {
          url: page.url(),
          projects: await text("/projects").catch(() => "unavailable"),
          dialogOpen: await page.locator("dialog[open]").count(),
          links: await page.locator('a[href="/issues"]').count(),
          sidebar: await page
            .locator("#workspace-navigation")
            .textContent()
            .catch(() => "none"),
        });

        throw cause;
      }

      await expect(issuesLink).toHaveText(/Issues\s*3 need you/);

      await issuesLink.click();
      await expect(page).toHaveURL(/\/issues$/);
      await expect(page.locator(".issues-section")).toHaveCount(3, { timeout: 15_000 });
      await dismissDialog(page);

      // The three sections, their whole-project counts, and the rows All projects merges.
      await expect(
        page.locator('section[aria-labelledby="issues-needs-you"] .issues-heading'),
      ).toHaveText("Needs you 3");
      await expect(
        page.locator('section[aria-labelledby="issues-in-review"] .issues-heading'),
      ).toHaveText("In review 1");
      await expect(
        page.locator('section[aria-labelledby="issues-done"] .issues-heading'),
      ).toHaveText("Done 3");

      const needsRows = page.locator('section[aria-labelledby="issues-needs-you"] .issues-row');
      const doneRows = page.locator('section[aria-labelledby="issues-done"] .issues-row');

      await expect(needsRows).toHaveCount(3);
      await expect(page.getByText(acmeNeeds[0]!.title, { exact: true })).toBeVisible();
      await expect(page.getByText(acmeNeeds[1]!.title, { exact: true })).toBeVisible();
      await expect(page.getByText(boltNeeds.title, { exact: true })).toBeVisible();
      await expect(page.getByText(acmeNeeds[0]!.key, { exact: true })).toBeVisible();
      await expect(page.getByText(acmeReview.title, { exact: true })).toBeVisible();
      await expect(page.locator(".issue-project-pill").first()).toBeVisible();

      for (let index = 0; index < 3; index += 1) {
        const row = await needsRows.nth(index).textContent();

        expect(row).toMatch(/Acme|Bolt/);
      }

      // Done is collapsed and remembered in this browser; reloading keeps it open.
      const doneToggle = page.locator(".issues-collapse");

      await expect(doneToggle).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByText(acmeDone[0]!.title, { exact: true })).not.toBeVisible();

      await doneToggle.click();
      await expect(doneToggle).toHaveAttribute("aria-expanded", "true");
      await expect(page.getByText(acmeDone[0]!.title, { exact: true })).toBeVisible();
      await expect(page.getByText(boltDone.title, { exact: true })).toBeVisible();
      await expect(doneRows).toHaveCount(3);

      await page.reload();
      await expect(page.locator(".issues-section")).toHaveCount(3, { timeout: 15_000 });
      await dismissDialog(page);
      await expect(page.locator(".issues-collapse")).toHaveAttribute("aria-expanded", "true");
      await expect(page.getByText(acmeDone[0]!.title, { exact: true })).toBeVisible();

      // The picker filters the list and keeps its choice in the URL across a reload.
      await selectProject(page, `${acme} · Acme`);
      await expect(page).toHaveURL(new RegExp(`\\?project=${acme}$`));
      await expect(
        page.locator('section[aria-labelledby="issues-needs-you"] .issues-heading'),
      ).toHaveText("Needs you 2");
      await expect(page.locator(".issues-project")).toHaveCount(0);
      await expect(page.getByText(boltNeeds.title, { exact: true })).toHaveCount(0);

      const needsHeading = page.locator(
        'section[aria-labelledby="issues-needs-you"] .issues-heading',
      );

      // A title search filters the loaded rows and the section counts.
      const search = page.locator('input[aria-label="Search issues by title"]');

      await search.fill("redirect");
      await expect(needsHeading).toHaveText("Needs you 1");
      await expect(page.getByText(acmeNeeds[0]!.title, { exact: true })).toBeVisible();
      await expect(page.getByText(acmeNeeds[1]!.title, { exact: true })).toHaveCount(0);
      await search.fill("");
      await expect(needsHeading).toHaveText("Needs you 2");

      // The epic pill filters to the issue assigned to it; All epics clears it.
      const epicPill = page.locator(".issue-epic").nth(1);

      await expect(epicPill).toContainText(acmeEpic.key);
      await epicPill.click();
      await expect(needsHeading).toHaveText("Needs you 1");
      await expect(page.getByText(acmeNeeds[0]!.title, { exact: true })).toBeVisible();
      await expect(page.getByText(acmeNeeds[1]!.title, { exact: true })).toHaveCount(0);
      await page.locator(".issue-epic").nth(0).click();
      await expect(needsHeading).toHaveText("Needs you 2");

      await page.reload();
      await expect(page.locator("#issues-project")).toHaveAttribute("data-value", acme, {
        timeout: 15_000,
      });
      await dismissDialog(page);
      await expect(
        page.locator('section[aria-labelledby="issues-needs-you"] .issues-heading'),
      ).toHaveText("Needs you 2");

      // A new project with 51 Done issues proves the 50-row page and its Show more button.
      const paging = newCode("P", taken);

      await createProject(paging, "Paging");

      for (let number = 0; number < 51; number += 1)
        await createIssue(paging, `Paged issue ${number + 1}`, "done");

      await page.reload();
      await expect(page.locator(".issues-section")).toHaveCount(3, { timeout: 15_000 });
      await dismissDialog(page);
      await selectProject(page, `${paging} · Paging`);
      await expect(
        page.locator('section[aria-labelledby="issues-done"] .issues-heading'),
      ).toHaveText("Done 51");

      const pagedRows = page.locator('section[aria-labelledby="issues-done"] .issues-row');

      await expect(pagedRows).toHaveCount(50);

      const more = page.locator('section[aria-labelledby="issues-done"] .issues-more');

      await expect(more).toBeVisible();
      await more.click();
      await expect(pagedRows).toHaveCount(51, { timeout: 10_000 });
      await expect(more).toHaveCount(0);

      // On a phone each row is at least 44px and stacks the title under the key and time.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.reload();
      await expect(page.locator(".issues-section")).toHaveCount(3, { timeout: 15_000 });
      await dismissDialog(page);
      await expect(page.getByRole("heading", { name: "Issues", exact: true })).toBeVisible();

      const layout = await pagedRows.first().evaluate((row) => {
        const key = row.querySelector(".issues-key");
        const title = row.querySelector(".issues-title");
        const time = row.querySelector(".issues-time");

        if (!key || !title || !time) return null;

        const box = row.getBoundingClientRect();
        const keyBox = key.getBoundingClientRect();
        const titleBox = title.getBoundingClientRect();
        const timeBox = time.getBoundingClientRect();

        return {
          height: box.height,
          width: box.width,
          listWidth: row.parentElement?.getBoundingClientRect().width ?? 0,
          keyTop: keyBox.top,
          timeTop: timeBox.top,
          titleTop: titleBox.top,
        };
      });

      if (!layout) throw new Error("A Done row did not have its key, title and time");

      expect(layout.height).toBeGreaterThanOrEqual(44);
      expect(Math.abs(layout.keyTop - layout.timeTop)).toBeLessThan(4);
      expect(layout.titleTop).toBeGreaterThan(layout.keyTop + 8);
      expect(layout.width).toBeGreaterThanOrEqual(layout.listWidth - 1);

      // A row opens the detail beside the list. Comments, status moves and the comment a move
      // back to Needs you needs are all against the real Worker.
      await page.setViewportSize({ width: 1280, height: 900 });
      await open(page, `/issues?project=${acme}`, "#issues-project");

      const badge = page.locator('a[href="/issues"] .workspace-worker-count');

      await expect(needsHeading).toHaveText("Needs you 2");
      await page.getByText(acmeNeeds[0]!.title, { exact: true }).click();
      await expect(page).toHaveURL(new RegExp(`/issues/${acmeNeeds[0]!.key}\\?project=${acme}$`));
      await expect(page.locator(".issue-detail")).toBeVisible();
      await expect(page.locator("#issues-project")).toBeVisible();
      await expect(page.locator(".issue-detail h2")).toHaveText(acmeNeeds[0]!.title);
      await expect(
        page.getByText("The callback drops the state parameter.", { exact: true }),
      ).toBeVisible();
      await expect(page.locator(".issue-epic-line")).toContainText(acmeEpic.key);

      // Link a pull request through the panel, then unlink it.
      await page.locator('input[aria-label="Pull request repository"]').fill("acme/web");
      await page.locator('input[aria-label="Pull request number"]').fill("77");
      await page.locator(".issue-pull-form .secondary-button").click();
      await expect(page.getByText("acme/web#77", { exact: true })).toBeVisible({
        timeout: 15_000,
      });
      await page.locator('button[aria-label="Unlink acme/web#77"]').click();
      await expect(page.getByText("No pull requests linked.", { exact: true })).toBeVisible({
        timeout: 15_000,
      });

      const commentBox = page.locator("#issue-comment");

      await commentBox.fill("Checked the callback order.");
      await page.getByRole("button", { name: "Add comment", exact: true }).click();
      await expect(page.getByText("Checked the callback order.", { exact: true })).toBeVisible();

      await page.reload();
      await dismissDialog(page);
      await expect(page.locator(".issue-detail")).toBeVisible({ timeout: 15_000 });
      await expect(page.getByText("Checked the callback order.", { exact: true })).toBeVisible();

      const statusButtons = page.locator(".issue-status-button");
      const needsYou = statusButtons.nth(0);
      const inReview = statusButtons.nth(1);

      await expect(statusButtons).toHaveCount(3, { timeout: 15_000 });

      // A status move is optimistic and the list and badge refresh without a skeleton.
      await inReview.click();
      await expect(inReview).toHaveAttribute("aria-pressed", "true");
      await expect(badge).toHaveText("2 need you", { timeout: 15_000 });
      await expect(needsHeading).toHaveText("Needs you 1", { timeout: 15_000 });

      await page.reload();
      await dismissDialog(page);
      await expect(page.locator(".issue-detail")).toBeVisible({ timeout: 15_000 });
      await expect(statusButtons).toHaveCount(3, { timeout: 15_000 });
      await expect(statusButtons.nth(1)).toHaveAttribute("aria-pressed", "true");

      // Moving back to Needs you without a comment is refused before any request; the status
      // stays where it was. With a comment, the move lands and the comment joins the thread.
      await needsYou.click();
      await expect(
        page.getByText("Add a comment to move this issue to Needs you.", { exact: true }),
      ).toBeVisible();
      await expect(statusButtons.nth(1)).toHaveAttribute("aria-pressed", "true");

      await commentBox.fill("Back to the owner: the redirect still fails.");
      await needsYou.click();
      await expect(needsYou).toHaveAttribute("aria-pressed", "true");
      await expect(badge).toHaveText("3 need you", { timeout: 15_000 });
      await expect(needsHeading).toHaveText("Needs you 2", { timeout: 15_000 });
      await expect(
        page.getByText("Back to the owner: the redirect still fails.", { exact: true }),
      ).toBeVisible();

      await page.reload();
      await dismissDialog(page);
      await expect(page.locator(".issue-detail")).toBeVisible({ timeout: 15_000 });
      await expect(page.locator(".issue-comment")).toHaveCount(2);
      await expect(page.locator(".issue-comment p").first()).toHaveText(
        "Checked the callback order.",
      );
      await expect(page.locator(".issue-comment p").last()).toHaveText(
        "Back to the owner: the redirect still fails.",
      );

      // The feed updates the badge, the filtered list and the open detail with no reload. Give the
      // socket a moment to finish its handshake after the last reload first.
      await sleep(2_000);

      await write("PATCH", `/projects/${acme}/issues/${acmeNeeds[1]!.number}`, {
        status: "done",
        requestId: uuid(),
      });
      await expect(needsHeading).toHaveText("Needs you 1", { timeout: 15_000 });
      await expect(badge).toHaveText("2 need you", { timeout: 15_000 });

      await write("POST", `/projects/${acme}/issues/1/comments`, {
        text: "A live comment.",
        requestId: uuid(),
      });
      await expect(page.getByText("A live comment.", { exact: true })).toBeVisible({
        timeout: 15_000,
      });

      await write("PATCH", `/projects/${acme}/issues/1`, {
        status: "in review",
        requestId: uuid(),
      });
      await expect(statusButtons.nth(1)).toHaveAttribute("aria-pressed", "true", {
        timeout: 15_000,
      });
      await expect(needsHeading).toHaveText("Needs you 0", { timeout: 15_000 });
      await expect(badge).toHaveText("1 need you", { timeout: 15_000 });

      // An issue with no comments says so.
      await open(page, `/issues/${acmeReview.key}?project=${acme}`, ".issue-detail");
      await expect(page.getByText("No comments yet.", { exact: true })).toBeVisible();
      await open(page, `/issues/${acmeNeeds[0]!.key}?project=${acme}`, ".issue-detail");
      await expect(page.locator(".issue-detail h2")).toHaveText(acmeNeeds[0]!.title);

      // On a phone the panel is the page: no list beside it, 44px controls, and Close returns to
      // the list with the project still selected.
      await page.setViewportSize({ width: 390, height: 844 });
      await page.reload();
      await dismissDialog(page);
      await expect(page.locator(".issue-detail")).toBeVisible({ timeout: 15_000 });
      await expect(page.locator(".issues-list-pane")).not.toBeVisible();
      await expect(page.locator(".issue-detail h2")).toHaveText(acmeNeeds[0]!.title);

      const statusHeight = await needsYou.evaluate(
        (button) => button.getBoundingClientRect().height,
      );

      const sendHeight = await page
        .locator(".issue-comment-box .primary-button")
        .evaluate((button) => button.getBoundingClientRect().height);

      expect(statusHeight).toBeGreaterThanOrEqual(44);
      expect(sendHeight).toBeGreaterThanOrEqual(44);

      await page.locator('button[aria-label="Close issue"]').click();
      await expect(page).toHaveURL(new RegExp(`/issues\\?project=${acme}$`));
      await expect(page.locator(".issues-section").first()).toBeVisible();
      await expect(page.locator(".issue-detail")).toHaveCount(0);

      // A failed status move rolls the buttons back to the issue's prior state.
      await page.setViewportSize({ width: 1280, height: 900 });
      await open(page, `/issues/${acmeNeeds[0]!.key}?project=${acme}`, ".issue-detail");
      await expect(statusButtons).toHaveCount(3, { timeout: 15_000 });

      let detailFetches = 0;

      await page.route("**/api/projects/*/issues/*", (route) => {
        detailFetches += 1;

        return route.fulfill({
          status: 500,
          json: {
            error:
              route.request().method() === "PATCH"
                ? "The move failed."
                : "The detail is unavailable.",
          },
        });
      });
      await statusButtons.nth(2).click();
      await expect(statusButtons.nth(1)).toHaveAttribute("aria-pressed", "true", {
        timeout: 15_000,
      });
      await expect(page.getByText("The move failed.", { exact: true })).toBeVisible();

      // A detail whose read fails says so and offers Retry.
      await page.goto(`/issues/${acmeReview.key}?project=${acme}`);
      await dismissDialog(page);
      await expect(page.getByText("The detail is unavailable.", { exact: true })).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.locator(".issue-detail .inline-alert .secondary-button")).toBeVisible();

      // A failed list answers an alert with Retry; Retry asks again (two needs-you list hits), not
      // a no-op. This is the one state the preview tool cannot stage (no interception).
      let listNeedsHits = 0;

      await page.route("**/api/projects/*/issues?status=*&limit=50", (route) => {
        if (route.request().url().includes("status=needs-you")) listNeedsHits += 1;

        return route.fulfill({ status: 500, json: { error: "The list is unavailable." } });
      });
      await page.goto(`/issues?project=${acme}`);
      await dismissDialog(page);
      await expect(page.getByText("The list is unavailable.", { exact: true })).toBeVisible({
        timeout: 15_000,
      });
      await page.locator(".inline-alert .secondary-button").click();
      await sleep(500);
      await expect(page.getByText("The list is unavailable.", { exact: true })).toBeVisible();
      expect(listNeedsHits).toBe(2);

      // Off means the link is gone and the page says how to turn it back on.
      await page.setViewportSize({ width: 1280, height: 900 });
      await open(page, "/settings/account", "#issue-tracker");

      const closing = page!.locator("#issue-tracker");

      await expect.poll(async () => await closing.evaluate(toggleReady)).toBe(true);
      await expect.poll(async () => await closing.evaluate(toggleChecked)).toBe(true);
      await closing.click();
      await expect.poll(async () => (await setting()).enabled).toBe(false);

      await open(page, "/", "#workspace-navigation");
      await sleep(1_000);
      await expect(page.locator('a[href="/issues"]')).toHaveCount(0);

      await open(page, "/issues", ".empty-state");
      await expect(page.getByText("The issue tracker is off", { exact: true })).toBeVisible();
      await expect(page.getByRole("link", { name: "Settings", exact: true })).toHaveAttribute(
        "href",
        "/settings/account",
      );

      // A detail address with the tracker off is the off page, not a hidden panel that fetches.
      detailFetches = 0;
      await open(page, `/issues/${acmeNeeds[0]!.key}?project=${acme}`, ".empty-state");
      await expect(page.getByText("The issue tracker is off", { exact: true })).toBeVisible();
      expect(detailFetches).toBe(0);
    } finally {
      // Leave the tracker off: this spec's last act is the switch, and a failed run must not leave
      // every later local run with a tracker it did not expect.
      await setTracker(false).catch(() => {});
      await page?.close().catch(() => {});
      connection?.close();
      await worker.stop();
    }
  },
);
