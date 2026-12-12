import * as Schema from "effect/Schema";
import { expect as assert, test } from "vite-plus/test";
import { CdpConnection } from "./browser/cdp";
import { expect } from "./browser/expect";
import { Page, sleep } from "./browser/page";
import type { Locator } from "./browser/locator";
import { startTestWorker } from "./browser/setup";
import {
  captureDialog,
  captureHere,
  captureState,
  capturing,
  measure,
  shot,
  shotClip,
  shotClipViewport,
} from "./screens";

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

/** Read a control's CSS box at the phone width; icon-only controls must also be 44 wide. */
async function measureControl(page: Page, label: string, locator: Locator, iconOnly = false) {
  const box = await locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();

    return { width: rect.width, height: rect.height };
  });

  console.log(`CONTROL ${label} ${box.width.toFixed(1)}x${box.height.toFixed(1)}`);

  expect(box.height).toBeGreaterThanOrEqual(44);

  if (iconOnly) expect(box.width).toBeGreaterThanOrEqual(44);

  return box;
}

const ProjectsAnswer = Schema.Struct({
  projects: Schema.Array(
    Schema.Struct({
      code: Schema.String,
      title: Schema.String,
      ownerSession: Schema.optional(Schema.NullOr(Schema.String)),
      isGeneral: Schema.optional(Schema.Boolean),
      archived: Schema.Boolean,
      counts: Schema.optional(
        Schema.Struct({
          needsYou: Schema.Finite,
          inReview: Schema.Finite,
          done: Schema.Finite,
        }),
      ),
    }),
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

async function selectNative(page: Page, field: string, label: string) {
  await page.getByLabel(field, { exact: true }).evaluate((element, wanted) => {
    // SAFETY: the test passes the label of a native select.
    const select = element as HTMLSelectElement;
    const option = Array.from(select.options).find((entry) => entry.textContent === wanted);

    if (option === undefined) throw new Error(`no option ${wanted}`);

    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set;

    setter?.call(select, option.value);
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }, label);
}

async function dialogValueStart(page: Page, selector: string): Promise<number> {
  const { root } = await page.session.send<{ root: { nodeId: number } }>("DOM.getDocument", {
    depth: 0,
  });

  const { nodeId } = await page.session.send<{ nodeId: number }>("DOM.querySelector", {
    nodeId: root.nodeId,
    selector,
  });

  const { node } = await page.session.send<{
    node: { shadowRoots?: { backendNodeId: number }[] };
  }>("DOM.describeNode", { nodeId, pierce: true });

  const shadow = node.shadowRoots?.[0];

  if (shadow === undefined) throw new Error(`No value shadow tree for ${selector}`);

  const { object } = await page.session.send<{ object: { objectId: string } }>("DOM.resolveNode", {
    backendNodeId: shadow.backendNodeId,
  });

  try {
    const { result } = await page.session.send<{ result: { value?: number | null } }>(
      "Runtime.callFunctionOn",
      {
        objectId: object.objectId,
        functionDeclaration: `function() {
          const walker = document.createTreeWalker(this, NodeFilter.SHOW_TEXT);
          const range = document.createRange();
          for (let text = walker.nextNode(); text; text = walker.nextNode()) {
            range.selectNodeContents(text);
            const rect = range.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) return rect.x;
          }
          return null;
        }`,
        returnByValue: true,
      },
    );

    if (result.value == null) throw new Error(`No value text for ${selector}`);

    return result.value;
  } finally {
    await page.session.send("Runtime.releaseObject", { objectId: object.objectId });
  }
}

async function selectProject(page: Page, label: string) {
  await page.locator("#issues-project").click();
  await expect(page.getByRole("option", { name: label, exact: true })).toBeVisible();
  await page.getByRole("option", { name: label, exact: true }).click();
}

test.each(["list and detail", "create and manage forms"] as const)(
  "the issue tracker's %s work against the real Worker",
  { timeout: 180_000 },
  async (journey) => {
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

    const created = new Set<string>();

    const createProject = async (code: string, title: string) => {
      const project = decodeProject(
        await write("POST", "/projects", { code, title, requestId: uuid() }),
      );

      created.add(code);

      return project;
    };

    const archive = (code: string) =>
      write("POST", `/projects/${code}/archive`, { requestId: uuid() });

    const createEpic = async (code: string, title: string) =>
      decodeEpic(await write("POST", `/projects/${code}/epics`, { title, requestId: uuid() }));

    const FIXTURE_COMMENT = "Please pick this up.";

    const createIssue = async (
      code: string,
      title: string,
      status: string,
      description?: string,
    ) => {
      const base = { title, status, requestId: uuid() } satisfies WriteBody;

      const body = {
        ...base,
        ...(status === "needs you" && { comment: FIXTURE_COMMENT }),
        ...(description && { description }),
      };

      return decodeIssue(await write("POST", `/projects/${code}/issues`, body));
    };

    try {
      // Start from a known switch. Only projects this run creates are archived afterwards; a
      // pre-existing project is left exactly as it was, so a reused store gains no fixtures.
      await setTracker(true);

      const existing = await listProjects(true);
      const taken = new Set(existing.map((project) => project.code));

      const acme = newCode("A", taken);
      const bolt = newCode("B", taken);

      taken.add(acme);
      taken.add(bolt);
      await createProject(acme, "Acme");
      await createProject(bolt, "Bolt");

      const endpoint = process.env.BROWSER_WS_ENDPOINT;

      if (!endpoint) throw new Error("The browser suite did not provide a DevTools endpoint");

      connection = await CdpConnection.connect(endpoint, process.env.BROWSER_CDP_TOKEN);
      page = await Page.create(connection, process.env.E2E_PAGE_URL ?? worker.url, worker.url);

      await page.setViewportSize({ width: 1280, height: 900 });

      if (journey === "create and manage forms") {
        await open(page, `/issues?project=${acme}`, ".issues-inner");
        await exerciseForms({
          page,
          base,
          bolt,
          taken,
          created,
          write,
          createProject,
          listProjects,
        });

        return;
      }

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

      for (let index = 1; index <= 20; index += 1) {
        await write("POST", `/projects/${bolt}/issues/${boltNeeds.number}/pulls`, {
          repository: "acme/web",
          number: index,
          requestId: uuid(),
        });
      }

      const listed = await listProjects(false);

      const sum = (key: "needsYou" | "inReview" | "done") =>
        listed.reduce((count, project) => count + (project.counts?.[key] ?? 0), 0);

      const expectedNeeds = sum("needsYou");
      const expectedReview = sum("inReview");
      const expectedDone = sum("done");

      await setTracker(false);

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

        // The archived list is a different read; let it reach the Worker.
        if (new URL(route.request().url()).searchParams.has("archived")) {
          return route.fulfill({
            headers: { "content-type": "application/json" },
            body: await text("/projects?archived=1"),
          });
        }

        // Later creates and updates are real writes, not the list this route stages.
        if (route.request().method() !== "GET") {
          const target = new URL(route.request().url());

          const response = await fetch(new URL(`${target.pathname}${target.search}`, base), {
            method: route.request().method(),
            headers: { "content-type": "application/json" },
            body: route.request().postData() ?? undefined,
          });

          return route.fulfill({
            status: response.status,
            headers: { "content-type": "application/json" },
            body: await response.text(),
          });
        }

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
      await expect(
        page.getByText(
          "Projects and issues inside Dolly. Turn it on to show Issues in the sidebar.",
          { exact: true },
        ),
      ).toBeVisible();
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
      await expect(
        page.getByText("Projects and issues inside Dolly. On by default; turn it off here.", {
          exact: true,
        }),
      ).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("data-tracker-changed", "1");
      await captureState(page, "settings-on", ".issue-tracker-row", {
        crop: "element",
        within: ".issue-tracker-row, .archived-projects",
      });

      if (capturing) {
        // Nothing is archived yet, so the same page scrolled to its archived list shows it empty.
        await expect(page.getByText("No archived projects.", { exact: true })).toBeVisible();
        await captureState(page, "archived-empty", ".archived-projects", {
          crop: "element",
          within: ".issue-tracker-row, .archived-projects",
        });
      }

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

      await expect(issuesLink).toHaveText(new RegExp(`Issues\\s*${expectedNeeds} need you`));

      await issuesLink.click();
      await expect(page).toHaveURL(/\/issues$/);
      await expect(page.locator(".issues-section")).toHaveCount(3, { timeout: 15_000 });
      await dismissDialog(page);

      // The three sections, their whole-project counts, and the rows All projects merges.
      await expect(
        page.locator('section[aria-labelledby="issues-needs-you"] .issues-heading'),
      ).toHaveText(`Needs you ${expectedNeeds}`);
      await expect(
        page.locator('section[aria-labelledby="issues-in-review"] .issues-heading'),
      ).toHaveText(`In review ${expectedReview}`);
      await expect(
        page.locator('section[aria-labelledby="issues-done"] .issues-heading'),
      ).toHaveText(`Done ${expectedDone}`);

      await expect(page.getByText(acmeNeeds[0]!.key, { exact: true })).toBeVisible();
      await expect(page.getByText(acmeNeeds[1]!.key, { exact: true })).toBeVisible();
      await expect(page.getByText(boltNeeds.key, { exact: true })).toBeVisible();
      await expect(page.getByText(acmeReview.key, { exact: true })).toBeVisible();
      await expect(page.locator(".issue-project-pill").first()).toBeVisible();

      // Done is collapsed and remembered in this browser; reloading keeps it open.
      const doneToggle = page.locator(".issues-collapse");

      await expect(doneToggle).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByText(acmeDone[0]!.key, { exact: true })).not.toBeVisible();

      await doneToggle.click();
      await expect(doneToggle).toHaveAttribute("aria-expanded", "true");
      await expect(page.getByText(acmeDone[0]!.key, { exact: true })).toBeVisible();
      await expect(page.getByText(boltDone.key, { exact: true })).toBeVisible();

      await page.reload();
      await expect(page.locator(".issues-section")).toHaveCount(3, { timeout: 15_000 });
      await dismissDialog(page);
      await expect(page.locator(".issues-collapse")).toHaveAttribute("aria-expanded", "true");
      await expect(page.getByText(acmeDone[0]!.key, { exact: true })).toBeVisible();

      // Project pills under All projects, before one project is selected.
      await captureState(page, "all-projects", ".issues-inner");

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
      await captureState(page, "search-match", ".issues-inner");
      await expect(page.getByText(acmeNeeds[0]!.title, { exact: true })).toBeVisible();
      await expect(page.getByText(acmeNeeds[1]!.title, { exact: true })).toHaveCount(0);
      await search.fill("");
      await expect(needsHeading).toHaveText("Needs you 2");

      // A search that matches nothing says so, rather than drawing three zero-count sections.
      await search.fill("no such issue title");
      await expect(page.getByText("No matching issues", { exact: true })).toBeVisible();
      await captureState(page, "search-none", ".issues-inner");
      await page.setViewportSize({ width: 390, height: 844 });
      await measureControl(
        page,
        "Clear search",
        page.getByRole("button", { name: "Clear search and epic", exact: true }),
      );
      await page.setViewportSize({ width: 1280, height: 900 });
      await expect(page.locator(".issues-section")).toHaveCount(0);
      await page.getByRole("button", { name: "Clear search and epic", exact: true }).click();
      await expect(needsHeading).toHaveText("Needs you 2", { timeout: 15_000 });

      // The epic pill filters to the issue assigned to it; All epics clears it.
      const epicPill = page.locator(".issue-epic").nth(1);

      await expect(epicPill).toContainText(`${acme}-E${acmeEpic.number}`);
      await expect(page.locator(".issue-epic-status").first()).toHaveText("Needs you");
      await epicPill.click();
      await expect(needsHeading).toHaveText("Needs you 1");
      await expect(page.getByText(acmeNeeds[0]!.title, { exact: true })).toBeVisible();
      await expect(page.getByText(acmeNeeds[1]!.title, { exact: true })).toHaveCount(0);
      await page.locator(".issue-epic").nth(0).click();
      await expect(needsHeading).toHaveText("Needs you 2");

      await captureState(page, "list-project", ".issues-inner");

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

      // The empty tracker, before the paging fixtures fill it.
      await page.reload();
      await expect(page.locator(".issues-view")).toBeVisible({ timeout: 15_000 });
      await dismissDialog(page);
      await selectProject(page, `${paging} · Paging`);
      await expect(page.getByText("No issues yet", { exact: true })).toBeVisible();
      await captureState(page, "empty-tracker", ".issues-inner");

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
      await captureState(page, "done-expanded", ".issues-inner");

      // A filter over a partly loaded section says the matches are loaded rows only.
      const pagedSearch = page.locator('input[aria-label="Search issues by title"]');

      await pagedSearch.fill("Paged");
      await expect(page.getByText("Showing loaded matches.", { exact: true })).toBeVisible();

      if (capturing) {
        // The note and a Show more in one frame: the filter keeps only the loaded rows' last one.
        await pagedSearch.fill("Paged issue 49");
        await expect(page.getByText("Showing loaded matches.", { exact: true })).toBeVisible();
        await captureState(page, "showing-loaded", ".issues-inner");
      }

      await pagedSearch.fill("");

      const more = page.locator('section[aria-labelledby="issues-done"] .issues-more');

      await expect(more).toBeVisible();
      await more.click();
      await expect(pagedRows).toHaveCount(51, { timeout: 10_000 });
      await expect(more).toHaveCount(0);

      // A genuinely long title wraps in the row and the detail heading instead of overflowing.
      const longTitle =
        "A genuinely long issue title that keeps going across several lines so the layout has to wrap it cleanly on a phone";

      await createIssue(paging, longTitle, "done");
      await page.reload();
      await expect(page.locator(".issues-section")).toHaveCount(3, { timeout: 15_000 });
      await dismissDialog(page);
      await selectProject(page, `${paging} · Paging`);
      await page.locator('input[aria-label="Search issues by title"]').fill("genuinely long");
      await expect(page.getByText(longTitle, { exact: true })).toBeVisible();
      await captureState(page, "long-title", ".issues-inner");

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

      await page.setViewportSize({ width: 390, height: 844 });
      await measureControl(page, "search", page.locator(".issues-search"));
      await measureControl(
        page,
        "New issue",
        page.getByRole("button", { name: "New issue", exact: true }),
      );
      await measureControl(
        page,
        "New project",
        page.getByRole("button", { name: "New project", exact: true }),
      );
      await measureControl(
        page,
        "New epic",
        page.getByRole("button", { name: "New epic", exact: true }),
      );
      await measureControl(
        page,
        "Manage project",
        page.getByRole("button", { name: "Manage project", exact: true }),
      );
      await measureControl(page, "Show more", page.locator(".issues-more"));
      await page.setViewportSize({ width: 1280, height: 900 });

      // A row opens the detail beside the list. Comments, status moves and the comment a move
      // back to Needs you needs are all against the real Worker. Issue 1's read is staged with a
      // worker session id (only the spawn tool writes one); every write still goes to the Worker.
      await page.route("**/api/projects/*/issues/1", async (route) => {
        const request = route.request();
        const target = new URL(request.url());
        const apiPath = `${target.pathname}${target.search}`;
        const helperPath = apiPath.replace(/^\/api/, "");

        if (request.method() !== "GET") {
          const response = await fetch(new URL(apiPath, base), {
            method: request.method(),
            headers: { "content-type": "application/json" },
            body: request.postData() ?? undefined,
          });

          return route.fulfill({
            status: response.status,
            headers: { "content-type": "application/json" },
            body: await response.text(),
          });
        }

        const body = JSON.parse(await text(helperPath));

        body.issue.sessionId = "session-demo";

        return route.fulfill({ json: body });
      });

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
      await expect(page.locator("#issue-epic")).toHaveAttribute(
        "data-value",
        String(acmeEpic.number),
      );
      await expect(page.locator(".issue-epic-open")).toHaveText("Open epic");
      await expect(page.locator(".issue-session a")).toHaveAttribute(
        "href",
        "/session/session-demo",
      );

      // The detail assigns, changes and clears the epic through the real PATCH route.
      await page.locator("#issue-epic").click();
      await page.getByRole("option", { name: "No epic", exact: true }).click();
      await expect(page.locator("#issue-epic")).toHaveAttribute("data-value", "", {
        timeout: 15_000,
      });
      await page.locator("#issue-epic").click();

      const epicOption = page.getByRole("option", {
        name: `${acme}-E${acmeEpic.number}`,
        exact: false,
      });

      await epicOption.click();
      await expect(page.locator("#issue-epic")).toHaveAttribute(
        "data-value",
        String(acmeEpic.number),
        { timeout: 15_000 },
      );
      await expect(page.locator("#issue-epic")).toContainText("Login hardening", {
        timeout: 15_000,
      });

      // Open the epic's own panel: title, visible derived status, its issues and comments.
      await page.locator(".issue-epic-open").click();
      await expect(page.locator(".epic-detail")).toBeVisible({ timeout: 15_000 });
      await expect(page).toHaveURL(
        new RegExp(`/issues/${acme}-E${acmeEpic.number}\\?project=${acme}$`),
      );
      await expect(page.locator(".epic-detail h2")).toHaveText("Login hardening");
      await expect(page.locator(".epic-status-pill")).toHaveText("Needs you");
      await expect(page.locator(".epic-issue-row")).toContainText(acmeNeeds[0]!.title);
      await page.locator('button[aria-label="Edit epic"]').click();
      await page.getByLabel("Description", { exact: true }).fill("Edited from the epic panel.");
      await page.getByRole("button", { name: "Save", exact: true }).click();
      await expect(page.getByRole("dialog", { name: "Edit epic", exact: true })).toHaveCount(0);
      const epicPanel = page.locator(".epic-detail");
      await expect(epicPanel.locator(".issue-description")).toHaveText(
        "Edited from the epic panel.",
        { timeout: 15_000 },
      );

      const epicComment = epicPanel.locator("#epic-comment");
      await epicComment.fill("The epic-level note.");
      await expect(epicComment).toHaveValue("The epic-level note.");
      await epicPanel.getByRole("button", { name: "Add comment", exact: true }).click();
      await expect(
        epicPanel.locator(".issue-comment-list").getByText("The epic-level note.", { exact: true }),
      ).toBeVisible({ timeout: 15_000 });

      await captureState(page, "epic-detail", ".epic-detail");

      await page.locator('button[aria-label="Close epic"]').click();
      await expect(page).toHaveURL(new RegExp(`/issues\\?project=${acme}$`));
      await page.getByText(acmeNeeds[0]!.title, { exact: true }).click();
      await expect(page.locator(".issue-detail")).toBeVisible({ timeout: 15_000 });

      // An invalid pull reference is refused before any request, with its message.
      const pullInput = page.locator('input[aria-label="Pull request"]');

      await pullInput.fill("not a pull request");
      await page.locator(".issue-pull-form .secondary-button").click();
      await expect(
        page.getByText("Paste a pull request as owner/repo#41 or a GitHub pull request URL.", {
          exact: true,
        }),
      ).toBeVisible();
      await captureState(page, "invalid-pull", ".issue-pulls", { focus: ".issue-pull-form" });

      // Link a pull request through the panel as a pasted GitHub URL, then unlink it.
      await pullInput.fill("https://github.com/acme/web/pull/77");
      await page.locator(".issue-pull-form .secondary-button").click();
      await expect(page.getByText("acme/web#77", { exact: true })).toBeVisible({
        timeout: 15_000,
      });

      await captureState(page, "detail-linked-pull", ".issue-detail", { focus: ".issue-pulls" });

      await page.locator('button[aria-label="Unlink acme/web#77"]').click();
      await expect(page.getByText("No pull requests linked.", { exact: true })).toBeVisible({
        timeout: 15_000,
      });

      // At 20 linked pulls the add form stays visible but disabled, with the limit hint.
      await open(page, `/issues/${boltNeeds.key}?project=${bolt}`, ".issue-detail");
      await expect(
        page.getByText("20 linked pull requests is the limit. Unlink one to add another.", {
          exact: true,
        }),
      ).toBeVisible({ timeout: 15_000 });
      await expect(
        page.locator('.issue-pull-form input[aria-label="Pull request"]'),
      ).toBeDisabled();
      await expect(page.locator(".issue-pull-form .secondary-button")).toBeDisabled();
      await page.setViewportSize({ width: 390, height: 844 });
      await measureControl(page, "Link", page.locator(".issue-pull-form .secondary-button"));
      await measureControl(page, "Unlink", page.locator(".issue-pull-unlink").first());
      await captureState(page, "pull-limit", ".issue-pulls", { focus: ".issue-pull-form" });

      await open(page, `/issues/${acmeNeeds[0]!.key}?project=${acme}`, ".issue-detail");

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
      await expect(badge).toContainText("need you", { timeout: 15_000 });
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
      await expect(badge).toContainText("need you", { timeout: 15_000 });
      await expect(needsHeading).toHaveText("Needs you 2", { timeout: 15_000 });
      await expect(
        page.getByText("Back to the owner: the redirect still fails.", { exact: true }),
      ).toBeVisible();

      await page.reload();
      await dismissDialog(page);
      await expect(page.locator(".issue-detail")).toBeVisible({ timeout: 15_000 });
      await expect(page.locator(".issue-comment")).toHaveCount(3);
      await expect(page.locator(".issue-comment p").first()).toHaveText("Please pick this up.");
      await expect(page.locator(".issue-comment p").nth(1)).toHaveText(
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
      await expect(badge).toContainText("need you", { timeout: 15_000 });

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
      await expect(badge).toContainText("need you", { timeout: 15_000 });

      // All projects follows a scoped live frame too: a write in another project's tab must
      // add its row without a reload or a manual refresh.
      await open(page, "/issues", ".issues-view");
      await expect(page.locator(".issues-section")).toHaveCount(3, { timeout: 15_000 });
      await sleep(1_000);

      const liveAllTitle = "A live row from another project";

      await createIssue(bolt, liveAllTitle, "needs you");
      await expect(page.getByText(liveAllTitle, { exact: true })).toBeVisible({
        timeout: 15_000,
      });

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

      await page.setViewportSize({ width: 390, height: 844 });
      await measureControl(page, "issue picker", page.locator("#issues-project"));
      await measureControl(page, "epic picker", page.locator("#issue-epic"));
      await measureControl(
        page,
        "Edit issue",
        page.locator('button[aria-label="Edit issue"]'),
        true,
      );
      await measureControl(
        page,
        "Close issue",
        page.locator('button[aria-label="Close issue"]'),
        true,
      );
      await measureControl(page, "Link", page.locator(".issue-pull-form .secondary-button"));
      await measureControl(
        page,
        "Add comment",
        page.getByRole("button", { name: "Add comment", exact: true }),
      );
      await page.setViewportSize({ width: 1280, height: 900 });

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
      await captureState(page, "error-status-rollback", ".issue-detail");

      // A detail whose read fails says so and offers Retry.
      await page.goto(`/issues/${acmeReview.key}?project=${acme}`);
      await dismissDialog(page);
      await expect(page.getByText("The detail is unavailable.", { exact: true })).toBeVisible({
        timeout: 15_000,
      });
      await expect(page.locator(".issue-detail .inline-alert .secondary-button")).toBeVisible();
      await captureState(page, "error-detail", ".issue-detail");
      await page.setViewportSize({ width: 390, height: 844 });
      await measureControl(page, "Detail Retry", page.locator(".issue-detail .secondary-button"));
      await page.setViewportSize({ width: 1280, height: 900 });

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
      await captureState(page, "error-list", ".issues-inner");
      await page.setViewportSize({ width: 390, height: 844 });
      await measureControl(page, "List Retry", page.locator(".inline-alert .secondary-button"));
      await page.setViewportSize({ width: 1280, height: 900 });

      // Off means the link is gone and the page says how to turn it back on.
      await page.setViewportSize({ width: 1280, height: 900 });
      await open(page, "/settings/account", "#issue-tracker");

      const closing = page!.locator("#issue-tracker");

      await expect.poll(async () => await closing.evaluate(toggleReady)).toBe(true);
      await expect.poll(async () => await closing.evaluate(toggleChecked)).toBe(true);
      await closing.click();
      await expect.poll(async () => (await setting()).enabled).toBe(false);
      await expect.poll(async () => await closing.evaluate(toggleChecked)).toBe(false);
      await captureState(page, "settings-off", ".issue-tracker-row", {
        crop: "element",
        within: ".issue-tracker-row, .archived-projects",
      });

      await open(page, "/", "#workspace-navigation");
      await sleep(1_000);
      await page.evaluate(() => window.scrollTo(0, 0));
      await page.setViewportSize({ width: 1440, height: 900 });
      await shot(page, "tracker-off-1440");
      await page.setViewportSize({ width: 1280, height: 900 });
      await shotClip(page, "#workspace-navigation", "tracker-off-1280-2x");
      await page.setViewportSize({ width: 390, height: 844 });

      if (capturing) {
        // The phone navigation is a drawer: open it so the missing Issues row is the evidence.
        await page.locator('button[aria-label="Open navigation"]').click();
        await expect(page.locator(".sidebar-open")).toBeVisible({ timeout: 15_000 });
        await shot(page, "tracker-off-390");
        await measure(page, "tracker-off-390", "#workspace-navigation");
        await shotClipViewport(page, "#workspace-navigation", "tracker-off-390-2x");
      }

      await page.setViewportSize({ width: 1280, height: 900 });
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

      // Loading skeleton, staged last: hold the list reads, capture, then release and finish.
      await setTracker(true);

      let releaseLoading!: () => void;

      const loadingGate = new Promise<void>((resolve) => {
        releaseLoading = resolve;
      });

      await page.route("**/api/projects/*/issues?**", async (route) => {
        await loadingGate;

        const target = new URL(route.request().url());
        const response = await fetch(new URL(`${target.pathname}${target.search}`, base));

        return route.fulfill({
          status: response.status,
          headers: { "content-type": "application/json" },
          body: await response.text(),
        });
      });
      await page.goto("/issues");
      await expect(page.locator(".issues-loading")).toBeVisible({ timeout: 15_000 });
      await dismissDialog(page);
      await captureState(page, "loading-skeleton", ".issues-loading");
      releaseLoading();
      await page.unroute("**/api/projects/*/issues?**");
    } finally {
      // Hide only this run's fixtures, then leave the switch off. Pre-existing projects stay as
      // they were; a second run over this store sees none of the first run's rows.
      for (const code of created) await archive(code).catch(() => {});

      await setTracker(false).catch(() => {});
      await page?.close().catch(() => {});
      connection?.close();
      await worker.stop();
    }
  },
);

async function exerciseForms({
  page,
  base,
  bolt,
  taken,
  created,
  write,
  createProject,
  listProjects,
}: {
  page: Page;
  base: string;
  bolt: string;
  taken: Set<string>;
  created: Set<string>;
  write: (method: "POST" | "PUT" | "PATCH", path: string, body: WriteBody) => Promise<string>;
  createProject: (code: string, title: string) => Promise<ReturnType<typeof decodeProject>>;
  listProjects: (archived: boolean) => Promise<ReturnType<typeof decodeProjects>>;
}) {
  // Creates and edits go through the real routes: a new project, an issue in it, an edited
  // title, an epic, a project rename and an archive. A separate project keeps Acme's counts
  // out of it.
  const formProject = newCode("Q", taken);

  created.add(formProject);

  taken.add(formProject);

  await page.getByRole("button", { name: "New project", exact: true }).click();
  await captureDialog(page, "dialog-create-project");
  await page.getByLabel("Code", { exact: true }).fill(formProject);
  await page.getByLabel("Title", { exact: true }).fill("Form project");
  await page.getByLabel("Description", { exact: true }).fill("Made in the tracker.");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/issues\\?project=${formProject}$`), {
    timeout: 15_000,
  });
  await expect(page.locator("#issues-project")).toContainText(formProject);

  await page.getByRole("button", { name: "New issue", exact: true }).click();
  await captureDialog(page, "dialog-create-issue");
  await page.getByLabel("Title", { exact: true }).fill("A form-created issue");
  await page.getByLabel("Description", { exact: true }).fill("Opened from the toolbar.");
  const draftComment = page.locator(".issue-form").getByLabel("Comment", { exact: true });

  await draftComment.fill("Pick this up next.");
  await selectNative(page, "Status", "In review");
  await expect(draftComment).toBeVisible();
  await expect(draftComment).toHaveValue("Pick this up next.");
  await expect(page.locator("#issue-create-comment-hint")).toHaveCount(0);
  await captureDialog(page, "dialog-create-issue-status-changed");
  await selectNative(page, "Status", "Needs you");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/issues/${formProject}-1\\?project=${formProject}$`), {
    timeout: 15_000,
  });
  await expect(page.locator(".issue-detail h2")).toHaveText("A form-created issue");

  await page.locator('button[aria-label="Edit issue"]').click();
  await captureDialog(page, "dialog-edit-issue");
  await page.getByLabel("Title", { exact: true }).fill("A form-created issue, renamed");
  await page.getByLabel("Description", { exact: true }).fill("Edited in the panel.");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator(".issue-detail h2")).toHaveText("A form-created issue, renamed", {
    timeout: 15_000,
  });

  await page.getByRole("button", { name: "New epic", exact: true }).click();
  await captureDialog(page, "dialog-create-epic");
  await page.getByLabel("Title", { exact: true }).fill("A form-created epic");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.locator(".issue-epic[aria-pressed=true]")).toContainText(
    "A form-created epic",
    { timeout: 15_000 },
  );

  const renamedProject = newCode("R", taken);

  created.add(renamedProject);

  taken.add(renamedProject);

  const releasedId = "aaaaaaaaaaaaaaaa";
  const longOwnerTitledId = "bbbbbbbbbbbbbbbb";
  const storedOwner = "cccccccccccccccc";

  const longOwnerTitle =
    "Release manager for the whole platform and every downstream service that files issues";

  const sessionRow = (id: string, title: string, updatedAt: number) => ({
    id,
    model: "gpt-6-sol",
    title,
    repository: "",
    orchestrator: true,
    updatedAt,
  });

  const sessionList = /\/api\/sessions\?scope=active$/;
  let emptyOrchestrators = false;

  await page.route(sessionList, (route) =>
    route.fulfill({
      json: emptyOrchestrators
        ? []
        : [
            sessionRow(releasedId, "Release manager", 2),
            sessionRow(longOwnerTitledId, longOwnerTitle, 1),
          ],
    }),
  );

  await open(page, `/issues?project=${formProject}`, ".issues-inner");
  await page.getByRole("button", { name: "Manage project", exact: true }).click();
  await captureDialog(page, "dialog-manage-project");

  await page.setViewportSize({ width: 1440, height: 900 });

  const ownerStyles = await page.locator(".modal").evaluate((modal) => {
    const height = (selector: string) => {
      const element = modal.querySelector<HTMLElement>(selector);

      return element === null ? null : Math.round(element.getBoundingClientRect().height);
    };

    const rows = [...modal.querySelectorAll<HTMLElement>(".issue-field")].map((field) => ({
      label: (field.querySelector("label, span")?.textContent ?? "").trim(),
      tag: field.querySelector("input, textarea, select")?.tagName ?? "",
      height:
        Math.round(
          field.querySelector<HTMLElement>("input, textarea, select")?.getBoundingClientRect()
            .height ?? 0,
        ) || null,
    }));

    const owner = modal.querySelector<HTMLElement>("#project-owner");
    const hint = modal.querySelector<HTMLElement>("#project-owner-hint");

    return {
      rows,
      archive: height(".archive-button"),
      owner: height("#project-owner"),
      ownerColor: owner === null ? null : getComputedStyle(owner).color,
      hintColor: hint === null ? null : getComputedStyle(hint).color,
    };
  });

  assert(ownerStyles.owner).toBe(34);
  assert(ownerStyles.ownerColor).toBe("rgb(207, 207, 207)");
  assert(ownerStyles.hintColor).toBe("rgb(154, 154, 154)");
  assert(ownerStyles.archive).toBe(34);
  assert(ownerStyles.rows.filter((row) => row.tag === "INPUT").map((row) => row.height)).toEqual([
    34, 34,
  ]);

  const newCodeInput = page.getByLabel("New code", { exact: true });

  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 1440 ? 900 : 844 });
    await newCodeInput.fill("ACME");
    await expect(newCodeInput).toHaveValue("ACME");

    const titleX = await dialogValueStart(page, ".issue-form input");
    const codeX = await dialogValueStart(page, ".issue-form input[placeholder]");
    const ownerX = await dialogValueStart(page, "#project-owner");

    console.log(`VALUE X ${width}: title=${titleX} newCode=${codeX} owner=${ownerX}`);
    assert(Math.abs(titleX - ownerX)).toBeLessThanOrEqual(0.5);
    assert(Math.abs(codeX - ownerX)).toBeLessThanOrEqual(0.5);
  }

  await newCodeInput.fill("");
  await page.setViewportSize({ width: 320, height: 844 });
  assert(
    await page.locator(".modal").evaluate((element) => {
      const rect = element.getBoundingClientRect();

      return (
        rect.left >= 0 && rect.right <= innerWidth && element.scrollWidth <= element.clientWidth
      );
    }),
  ).toBe(true);
  await measureControl(page, "Owner session at 320px", page.locator("#project-owner"));
  await page.setViewportSize({ width: 1280, height: 900 });

  await expect(page.getByRole("option", { name: longOwnerTitle, exact: true })).toHaveCount(1);
  await selectNative(page, "Owner session", longOwnerTitle);
  await expect(page.getByLabel("Owner session", { exact: true })).toHaveAttribute(
    "title",
    longOwnerTitle,
  );
  await captureDialog(page, "dialog-manage-owner-long");
  await page.setViewportSize({ width: 390, height: 844 });
  await measureControl(
    page,
    "Dialog Cancel",
    page.locator(".issue-form-actions .secondary-button"),
  );
  await measureControl(page, "Dialog Save", page.locator(".issue-form-actions .primary-button"));
  await measureControl(
    page,
    "Archive project",
    page.getByRole("button", { name: "Archive project", exact: true }),
  );
  await measureControl(page, "Owner session", page.getByLabel("Owner session", { exact: true }));
  await measureControl(page, "Modal close", page.locator(".modal .icon-button"), true);
  await page.setViewportSize({ width: 1280, height: 900 });

  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  emptyOrchestrators = true;
  await open(page, `/issues?project=${formProject}`, ".issues-inner");
  await page.getByRole("button", { name: "Manage project", exact: true }).click();
  await expect(page.locator("#project-owner option")).toHaveCount(1);
  await expect(page.getByRole("option", { name: "No owner", exact: true })).toHaveCount(1);
  await expect(page.getByLabel("Owner session", { exact: true })).toHaveValue("");
  await captureDialog(page, "dialog-manage-owner-empty");
  emptyOrchestrators = false;

  const elsewhere = newCode("O", taken);

  created.add(elsewhere);
  taken.add(elsewhere);
  await createProject(elsewhere, "Owned elsewhere");
  await write("PUT", `/projects/${elsewhere}/owner`, {
    session: releasedId,
    requestId: uuid(),
  });

  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await open(page, `/issues?project=${formProject}`, ".issues-inner");
  await page.getByRole("button", { name: "Manage project", exact: true }).click();
  await selectNative(page, "Owner session", "Release manager");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    page.getByText(`Session \`${releasedId}\` already owns project`, { exact: false }),
  ).toBeVisible({ timeout: 15_000 });
  await captureDialog(page, "dialog-manage-owner-409");

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    page.getByText(`Session \`${releasedId}\` already owns project`, { exact: false }),
  ).toBeVisible({ timeout: 15_000 });
  await captureHere(page, "dialog-manage-owner-409-desktop-1440", ".modal");
  await page.setViewportSize({ width: 1280, height: 900 });

  await page.getByLabel("Title", { exact: true }).fill("Form project, saved");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    page.getByText(/The project was saved, but its owner was not changed/, { exact: false }),
  ).toBeVisible({ timeout: 15_000 });
  await captureDialog(page, "dialog-manage-owner-partial");

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    page.getByText(/The project was saved, but its owner was not changed/, { exact: false }),
  ).toBeVisible({ timeout: 15_000 });
  await captureHere(page, "dialog-manage-owner-partial-desktop-1440", ".modal");
  await page.setViewportSize({ width: 1280, height: 900 });

  expect((await listProjects(false)).find((project) => project.code === formProject)?.title).toBe(
    "Form project, saved",
  );
  await page.getByRole("button", { name: "Cancel", exact: true }).click();

  const ownerPath = `/api/projects/${formProject}/owner`;
  const ownerPut = `**${ownerPath}`;
  let ownerResponse = 0;

  await page.route(ownerPut, async (route) => {
    const response = await fetch(new URL(ownerPath, base), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: route.request().postData(),
    });

    ownerResponse = response.status;
    await route.abort();
  });
  await page.getByRole("button", { name: "Manage project", exact: true }).click();
  await selectNative(page, "Owner session", longOwnerTitle);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "Manage project", exact: false })).toHaveCount(0);
  expect(ownerResponse).toBe(200);
  expect(
    (await listProjects(false)).find((project) => project.code === formProject)?.ownerSession,
  ).toBe(longOwnerTitledId);
  await page.unroute(ownerPut);

  await write("PUT", `/projects/${formProject}/owner`, {
    session: storedOwner,
    requestId: uuid(),
  });
  await open(page, `/issues?project=${formProject}`, ".issues-inner");
  await page.getByRole("button", { name: "Manage project", exact: true }).click();
  await expect(
    page.getByRole("option", { name: `Session ${storedOwner}`, exact: true }),
  ).toHaveCount(1);
  await expect(page.locator("#project-owner")).toHaveValue(storedOwner);
  await captureDialog(page, "dialog-manage-owner");
  await selectNative(page, "Owner session", "No owner");

  await page.getByLabel("New code", { exact: true }).fill("AB");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(
    page.getByText("A new code is 3 to 6 uppercase letters, like ACME.", { exact: true }),
  ).toBeVisible();
  expect(
    (await listProjects(false)).find((project) => project.code === formProject)?.ownerSession,
  ).toBe(storedOwner);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel("New code", { exact: true }).fill(bolt);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByText(`Project \`${bolt}\` already exists`, { exact: true })).toBeVisible();
  expect(
    (await listProjects(false)).find((project) => project.code === formProject)?.ownerSession,
  ).toBe(storedOwner);
  await captureHere(page, "dialog-manage-409-phone-390");
  await captureHere(page, "dialog-manage-409-phone-390-2x", ".modal");
  await captureDialog(page, "dialog-manage-409");
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByLabel("New code", { exact: true }).fill("");

  await page.getByLabel("Title", { exact: true }).fill("Form project, renamed");
  await page.getByLabel("New code", { exact: true }).fill(renamedProject);
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/issues\\?project=${renamedProject}$`), {
    timeout: 15_000,
  });
  await expect(page.locator("#issues-project")).toContainText(renamedProject);
  expect(
    (await listProjects(false)).find((project) => project.code === renamedProject)?.ownerSession,
  ).toBe(null);

  await open(page, `/issues?project=${renamedProject}`, ".issues-inner");
  await page.getByRole("button", { name: "Manage project", exact: true }).click();
  await page.getByRole("button", { name: "Archive project", exact: true }).click();
  await expect(
    page.getByText(/Archive .*It will be hidden from the tracker/, { exact: false }),
  ).toBeVisible();
  await captureDialog(page, "dialog-archive-confirm");
  await page.setViewportSize({ width: 390, height: 844 });
  await measureControl(
    page,
    "Keep project",
    page.getByRole("button", { name: "Keep project", exact: true }),
  );
  await measureControl(
    page,
    "Yes, archive project",
    page.getByRole("button", { name: "Yes, archive project", exact: true }),
  );
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.getByRole("button", { name: "Keep project", exact: true }).click();
  await expect(page.getByRole("button", { name: "Archive project", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Archive project", exact: true }).click();
  await page.getByRole("button", { name: "Yes, archive project", exact: true }).click();
  await expect(page).toHaveURL(/\/issues$/, { timeout: 15_000 });
  await expect(page.locator("#issues-project")).toContainText("All projects");
  await expect(page.getByRole("option", { name: renamedProject, exact: false })).toHaveCount(0);

  const generalCode = newCode("G", taken);

  taken.add(generalCode);
  created.add(generalCode);
  await write("POST", "/projects/GEN/rename", {
    newCode: generalCode,
    requestId: uuid(),
  });
  await open(page, `/issues?project=${generalCode}`, ".issues-inner");
  await page.getByRole("button", { name: "Manage project", exact: true }).click();
  await expect(page.getByLabel("Owner session", { exact: true })).toHaveCount(0);
  await captureDialog(page, "dialog-manage-general");
  await page.getByRole("button", { name: "Cancel", exact: true }).click();

  // The archived project is listed in Settings and can be unarchived from there.
  await open(page, "/settings/account", "#issue-tracker");
  await expect(page.locator(".archived-projects")).toBeVisible({ timeout: 15_000 });
  const unarchive = page.locator(`button[aria-label="Unarchive ${renamedProject}"]`);

  await expect(unarchive).toBeVisible({ timeout: 15_000 });
  await page.setViewportSize({ width: 390, height: 844 });
  await measureControl(page, "Issue tracker switch", page.locator("#issue-tracker"), true);
  await measureControl(
    page,
    "Settings Save",
    page.locator(".connection-row:has(.chief-name-input) button[type=submit]"),
  );
  await measureControl(page, "Unarchive", unarchive);
  await captureState(page, "archived-one", ".archived-projects", {
    crop: "element",
    within: ".issue-tracker-row, .archived-projects",
  });
  await unarchive.click();
  await expect(unarchive).toHaveCount(0, { timeout: 15_000 });
  await open(page, `/issues?project=${renamedProject}`, "#issues-project");
  await expect(page.locator(".issues-section").first()).toBeVisible({ timeout: 15_000 });
  await expect(page.locator("#issues-project")).toContainText(renamedProject);
}
