import { expect, test, type Locator, type Page } from "./browser";
import { CdpConnection } from "./browser/cdp";
import { Page as BrowserPage } from "./browser/page";
import {
  addedLine,
  concurrentText,
  conflictDraft,
  conflictMessage,
  createInstructionsFixture,
  effectiveReasons,
  effectivePrivacyRule,
  emptyPath,
  instructionsApi,
  instructionsPath,
  instructionSessions,
  instructionTitles,
  leaderHistory,
  leaderPath,
  leaderScope,
  removedLine,
  type FixtureResponse,
} from "./instructions-fixtures";

const globalPath = `${instructionsPath}/global`;
const chiefPath = `${instructionsPath}/chief`;
const source = leaderHistory.AGENTS[0]!;
const previous = leaderHistory.AGENTS[1]!;
const saveReason = "Document the agreed review sequence";
const editedText = `# Release coordination\n\n${addedLine}\n- Check the examples on a phone.`;

type Fixture = ReturnType<typeof createInstructionsFixture>;

type Call = { method: string; path: string; session: string | null; body: unknown };

type Override = (call: Call) => FixtureResponse | undefined | Promise<FixtureResponse | undefined>;

const headPath = `${instructionsApi}/${leaderScope}/AGENTS`;
const notesPath = `${instructionsApi}/${leaderScope}/NOTES`;
const restorePath = `${headPath}/restore`;
const resetPath = `${instructionsApi}/${leaderScope}/reset`;
const contextPath = `${instructionsApi}/${leaderScope}/context`;
const routePattern = /\/api\/(?:instructions(?:\/|\?|$)|auth(?:\?|$)|sessions(?:\?|$))/;

async function mount(
  page: Page,
  fixture: Fixture = createInstructionsFixture(),
  override?: Override,
) {
  const calls: Call[] = [];

  await page.route(/\/api\/sessions\/[^/]+$/, (route) =>
    route.fulfill({ json: { proposal: null } }),
  );
  await page.route(routePattern, async (route) => {
    const request = route.request();
    const url = new URL(request.url());

    const call = {
      method: request.method(),
      path: decodeURIComponent(url.pathname),
      session: url.searchParams.get("session"),
      body: request.postDataJSON(),
    };

    calls.push(call);

    return route.fulfill(
      (await override?.(call)) ?? fixture.respond(call.method, url, request.postData()),
    );
  });

  return calls;
}

const writes = (calls: Call[]) => calls.filter(({ method }) => method !== "GET");

const reads = (calls: Call[], path = headPath) =>
  calls.filter((call) => call.method === "GET" && call.path === path).length;

const button = (page: Page | Locator, name: string | RegExp) =>
  page.getByRole("button", { name, exact: true });

const link = (page: Page | Locator, name: string | RegExp) =>
  page.getByRole("link", { name, exact: true });

const text = (page: Page | Locator, value: string | RegExp) =>
  page.getByText(value, { exact: true });

const editor = (page: Page, name = "AGENTS.md") => page.getByRole("textbox", { name, exact: true });
const reason = (page: Page | Locator) => page.getByRole("textbox", { name: /reason/i });
const saved = (page: Page) => text(page, "Saved and verified.");

const pick = async (page: Page, label: string, choice: string) => {
  const native = page.getByRole("combobox", { name: label, exact: true });

  if ((await native.count()) > 0) {
    await native.evaluate((element, title) => {
      if (!(element instanceof HTMLSelectElement)) throw new Error("Expected a native select");
      const option = [...element.options].find((option) => option.label === title);

      if (!option) throw new Error(`No option named ${title}`);
      element.value = option.value;
      element.dispatchEvent(new Event("change", { bubbles: true }));
    }, choice);
  } else {
    await button(page, label).click();
    await page.getByRole("option", { name: choice, exact: true }).click();
  }
};

async function beginEdit(page: Page, draft = editedText, why = saveReason) {
  await editor(page).fill(draft);
  await reason(page).fill(why);
}

async function phoneHasNoHorizontalScroll(page: Page) {
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    .toBe(true);
}

test("lists global, chief, active and archived scopes with stable links at phone width", async ({
  page,
}) => {
  const calls = await mount(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(instructionsPath);
  const main = page.getByRole("main");
  await expect(main.getByRole("heading", { name: "Instructions", exact: true })).toBeVisible();
  await expect(link(main, /global/i)).toHaveAttribute(
    "href",
    new RegExp(`^${globalPath}(?:\\?panel=agents)?$`),
  );
  await expect(link(main, /chief/i)).toHaveAttribute(
    "href",
    new RegExp(`^${chiefPath}(?:\\?panel=agents)?$`),
  );
  await expect(link(main, new RegExp(instructionTitles.leader))).toHaveAttribute(
    "href",
    new RegExp(`^${leaderPath}(?:\\?panel=agents)?$`),
  );
  await expect(main.getByRole("heading", { name: /archived/i })).toBeVisible();
  await expect(link(main, /last quarter’s handbook migration/i)).toHaveAttribute(
    "href",
    new RegExp(
      `^${instructionsPath}/orchestrator/${instructionSessions.archived}(?:\\?panel=agents)?$`,
    ),
  );
  await phoneHasNoHorizontalScroll(page);

  await link(main, new RegExp(instructionTitles.leader)).click();
  await expect(page).toHaveURL(new RegExp(`${leaderPath}(?:\\?panel=agents)?$`));
  await expect(editor(page)).toHaveValue(source.text);
  await expect(text(main, "Where these files apply")).toBeVisible();
  await expect(main).toContainText(/public repositor/i);
  await expect(main).toContainText(/GitHub comment and review sessions/i);
  await expect(main).toContainText(/automation runs/i);
  await expect(main).toContainText(/Slack/i);
  await expect(main).toContainText(/direct workers receive CREW/i);
  await link(main, /^CREW(?:\.md)?$/).click();
  await expect(page).toHaveURL(`${leaderPath}?panel=crew`);
  await expect(link(main, /^CREW(?:\.md)?$/)).toHaveAttribute("aria-current", /^(page|true)$/);
  await expect(editor(page, "CREW.md")).toHaveValue(leaderHistory.CREW[0]!.text);
  await phoneHasNoHorizontalScroll(page);
  expect(writes(calls)).toEqual([]);
});

test("shows empty orchestrator, file and history states without creating a revision", async ({
  page,
}) => {
  const calls = await mount(page, createInstructionsFixture({ empty: true }));
  await page.goto(instructionsPath);
  const main = page.getByRole("main");
  await expect(main).toContainText(/no (active )?orchestrators/i);
  await expect(link(main, /archived/i)).toHaveCount(0);
  await link(main, /global/i).click();
  await expect(editor(page)).toHaveValue("");
  await expect(main).toContainText(/ordinary web sessions/i);
  await expect(link(main, /^CREW(?:\.md)?$/)).toHaveCount(0);
  await expect(link(main, /^NOTES(?:\.md)?$/)).toHaveCount(0);
  await expect(button(main, "Reset context")).toHaveCount(0);
  await expect(button(main, "Save revision")).toBeDisabled();
  await link(main, "History").click();
  await expect(main).toContainText(/no (revisions|history)/i);
  expect(writes(calls)).toEqual([]);
});

test("an empty file counts UTF-8 bytes without truncating a paste and saves only with a reason", async ({
  page,
}) => {
  const calls = await mount(page);
  await page.goto(emptyPath);
  await expect(editor(page)).toHaveValue("");
  const overLimit = "é".repeat(4097);
  await editor(page).fill(overLimit);
  await reason(page).fill(saveReason);
  await expect(editor(page)).toHaveValue(overLimit);
  await expect(page.getByRole("main")).toContainText(/8[,.\s]?194\s*\/\s*8[,.\s]?192/i);
  await expect(button(page, "Save revision")).toBeDisabled();
  await editor(page).fill("é");
  await reason(page).fill("   ");
  await expect(button(page, "Save revision")).toBeDisabled();
  await reason(page).fill(saveReason);
  expect(writes(calls)).toEqual([]);
  await button(page, "Save revision").press("Enter");
  await expect(saved(page)).toBeVisible();
  expect(writes(calls)).toMatchObject([
    { method: "PUT", body: { base: null, reason: saveReason, text: "é" } },
  ]);
});

test("save uses CAS and only confirms after a matching fresh GET", async ({ page }) => {
  const readback = Promise.withResolvers<void>();
  let wrote = false;

  const calls = await mount(page, createInstructionsFixture(), async (call) => {
    if (call.path === headPath && call.method === "PUT") wrote = true;

    if (call.path === headPath && call.method === "GET" && wrote) await readback.promise;

    return undefined;
  });

  try {
    await page.goto(leaderPath);
    await expect(editor(page)).toHaveValue(source.text);
    await beginEdit(page);
    const previousReads = reads(calls);
    expect(writes(calls)).toEqual([]);
    await button(page, "Save revision").press("Enter");
    await expect.poll(() => reads(calls)).toBe(previousReads + 1);
    await expect(saved(page)).toHaveCount(0);
    await expect(button(page, "Save revision")).toBeDisabled();
    expect(writes(calls)).toEqual([
      {
        method: "PUT",
        path: headPath,
        session: null,
        body: { base: source.revisionId, reason: saveReason, text: editedText },
      },
    ]);
    readback.resolve();
    await expect(saved(page)).toBeVisible();
    await expect(editor(page)).toBeFocused();
    await expect(editor(page)).toHaveValue(editedText);
  } finally {
    readback.resolve();
  }
});

test("a 409 compares the latest revision with the unchanged draft and never overwrites", async ({
  page,
}) => {
  const calls = await mount(page, createInstructionsFixture({ conflictOnWrite: true }));
  await page.goto(leaderPath);
  await expect(editor(page)).toHaveValue(source.text);
  await beginEdit(page, conflictDraft);
  await button(page, "Save revision").click();
  await expect(text(page, conflictMessage)).toBeVisible();
  await expect(editor(page)).toHaveValue(conflictDraft);
  await expect(reason(page)).toHaveValue(saveReason);
  await expect(saved(page)).toHaveCount(0);
  await text(page, "Compare latest vs draft").click();
  const main = page.getByRole("main");
  await expect(
    main.locator("pre").filter({ hasText: "A different tab changed the publish checklist." }),
  ).toBeVisible();
  await expect(
    main.locator("pre").filter({ hasText: "Propose publishing after the accessibility review." }),
  ).toBeVisible();
  await button(page, "Reload and discard draft").click();
  await expect(editor(page)).toHaveValue(concurrentText);
  await expect(text(page, conflictMessage)).toHaveCount(0);
  expect(writes(calls)).toHaveLength(1);
});

test("keep my draft retries only after a new save against the reviewed head", async ({ page }) => {
  const fixture = createInstructionsFixture({ conflictOnWrite: true });
  const calls = await mount(page, fixture);
  await page.goto(leaderPath);
  await expect(editor(page)).toHaveValue(source.text);
  await beginEdit(page, conflictDraft);
  await button(page, "Save revision").click();
  await expect(text(page, conflictMessage)).toBeVisible();
  const base = fixture.head(leaderScope, "AGENTS")?.revisionId;
  await button(page, "Keep my draft").click();
  await expect(editor(page)).toHaveValue(conflictDraft);
  await expect(reason(page)).toHaveValue(saveReason);
  expect(writes(calls)).toHaveLength(1);
  await button(page, "Save revision").click();
  await expect(saved(page)).toBeVisible();
  expect(writes(calls)[1]?.body).toEqual({ base, text: conflictDraft, reason: saveReason });
});

for (const status of [400, 503]) {
  test(`a definitive HTTP ${status} preserves the reason and shows server detail`, async ({
    page,
  }) => {
    const calls = await mount(page, createInstructionsFixture(), ({ method, path }) =>
      method === "PUT" && path === headPath
        ? { status, json: { error: "Revision storage is unavailable in this fixture" } }
        : undefined,
    );

    await page.goto(leaderPath);
    await expect(editor(page)).toHaveValue(source.text);
    await beginEdit(page, editedText, "🧭".repeat(241));
    await expect(reason(page)).toHaveValue("🧭".repeat(241));
    await expect(button(page, "Save revision")).toBeDisabled();
    await reason(page).fill("🧭".repeat(240));
    await button(page, "Save revision").click();
    await expect(page.getByRole("alert")).toContainText(
      "Revision storage is unavailable in this fixture",
    );
    await expect(reason(page)).toHaveValue("🧭".repeat(240));
    expect(writes(calls)).toHaveLength(1);
  });
}

for (const failure of ["wrong text", "wrong revision", "failed GET"] as const) {
  test(`an unverified save (${failure}) can retry the check without repeating the write`, async ({
    page,
  }) => {
    const fixture = createInstructionsFixture();
    let wrote = false;
    let retry = false;

    const calls = await mount(page, fixture, (call) => {
      if (call.path === headPath && call.method === "PUT") wrote = true;

      if (call.path !== headPath || call.method !== "GET" || !wrote || retry) return undefined;

      if (failure === "failed GET")
        return { status: 503, json: { error: "Could not read the file" } };
      const current = fixture.head(leaderScope, "AGENTS");

      if (!current) throw new Error("Expected a saved revision to verify");

      const head =
        failure === "wrong text"
          ? { ...current, text: source.text }
          : { ...current, revisionId: source.revisionId };

      return { status: 200, json: { head } };
    });

    await page.goto(leaderPath);
    await expect(editor(page)).toHaveValue(source.text);
    await beginEdit(page);
    await button(page, "Save revision").click();
    await expect(page.getByText(/Could not verify whether this was saved/i)).toBeVisible();
    await expect(saved(page)).toHaveCount(0);
    await expect(editor(page)).toHaveValue(editedText);
    const previousReads = reads(calls);
    retry = true;
    await button(page, "Retry check").click();
    await expect(saved(page)).toBeVisible();
    expect(reads(calls)).toBeGreaterThan(previousReads);
    expect(writes(calls)).toHaveLength(1);
  });
}

test("the save and verified readback survive moving to another scope while the write is pending", async ({
  page,
}) => {
  const commit = Promise.withResolvers<void>();

  const calls = await mount(page, createInstructionsFixture(), async (call) => {
    if (call.path === headPath && call.method === "PUT") await commit.promise;

    return undefined;
  });

  try {
    await page.goto(leaderPath);
    await expect(editor(page)).toHaveValue(source.text);
    await beginEdit(page);
    await button(page, "Save revision").click();
    await expect.poll(() => writes(calls).length).toBe(1);
    await link(page.getByRole("navigation", { name: "Settings" }), "Instructions").click();
    await expect(page).toHaveURL(instructionsPath);
    const before = reads(calls);
    commit.resolve();
    await expect.poll(() => reads(calls)).toBe(before + 1);
    await link(page.getByRole("main"), /chief/i).click();
    await expect(editor(page)).toHaveValue(/# Chief instructions/);
    await link(page.getByRole("navigation", { name: "Settings" }), "Instructions").click();
    await link(page.getByRole("main"), new RegExp(instructionTitles.leader)).click();
    await expect(editor(page)).toHaveValue(editedText);
    expect(writes(calls)).toHaveLength(1);
  } finally {
    commit.resolve();
  }
});

test("History cannot discard an editor draft after a pending save conflicts", async ({ page }) => {
  const commit = Promise.withResolvers<void>();
  const fixture = createInstructionsFixture({ conflictOnWrite: true });

  const calls = await mount(page, fixture, async (call) => {
    if (call.path === headPath && call.method === "PUT") await commit.promise;

    return undefined;
  });

  try {
    await page.goto(leaderPath);
    await expect(editor(page)).toHaveValue(source.text);
    await beginEdit(page, conflictDraft);
    await button(page, "Save revision").click();
    await expect.poll(() => writes(calls).length).toBe(1);
    await link(page, "History").click();
    await expect(page).toHaveURL(`${leaderPath}?panel=history`);
    commit.resolve();
    await expect(text(page, conflictMessage)).toBeVisible();
    await expect(button(page, /reload|discard/i)).toHaveCount(0);
    await link(page, "AGENTS").click();
    await expect(editor(page)).toHaveValue(conflictDraft);
    await expect(reason(page)).toHaveValue(saveReason);
    await expect(button(page, "Reload and discard draft")).toBeVisible();
  } finally {
    commit.resolve();
  }
});

test("a superseded saved revision no longer shows the verified notice", async ({ page }) => {
  const fixture = createInstructionsFixture();
  await mount(page, fixture);
  await page.goto(leaderPath);
  await expect(editor(page)).toHaveValue(source.text);
  await beginEdit(page);
  await button(page, "Save revision").click();
  await expect(saved(page)).toBeVisible();
  const next = fixture.append(leaderScope, "AGENTS", concurrentText, "Another tab saved");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(editor(page)).toHaveValue(next.text);
  await expect(saved(page)).toHaveCount(0);
});

test("History reloads its page when focus discovers a new revision chain", async ({ page }) => {
  const fixture = createInstructionsFixture();
  await mount(page, fixture);
  await page.goto(`${leaderPath}?panel=history`);
  const from = page.getByRole("combobox", { name: "From", exact: true });
  const to = page.getByRole("combobox", { name: "To", exact: true });
  await expect(from).toHaveValue(previous.revisionId);
  const parent = fixture.append(leaderScope, "AGENTS", "# Earlier edit", "Another tab saved");
  const head = fixture.append(leaderScope, "AGENTS", "# Latest edit", "A third tab saved");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(to).toHaveValue(head.revisionId);
  await expect(from).toHaveValue(parent.revisionId);
  await expect(page.getByRole("region", { name: "Line diff" })).toContainText(parent.text);
});

test("dirty navigation offers keyboard keep/discard choices and warns before unloading", async ({
  page,
}) => {
  const calls = await mount(page);
  await page.goto(leaderPath);
  await expect(editor(page)).toHaveValue(source.text);
  await beginEdit(page);
  await expect
    .poll(() =>
      page.evaluate(() => {
        const event = new Event("beforeunload", { cancelable: true });
        window.dispatchEvent(event);

        return event.defaultPrevented;
      }),
    )
    .toBe(true);
  const history = link(page, "History");
  const before = page.url();
  await history.press("Enter");
  const dialog = page.getByRole("dialog");
  const keep = button(dialog, "Keep editing");
  await expect(keep).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(history).toBeFocused();
  await expect(page).toHaveURL(before);
  await expect(editor(page)).toHaveValue(editedText);
  await history.press("Enter");
  await button(dialog, "Discard draft").press("Enter");
  await expect(page).toHaveURL(`${leaderPath}?panel=history`);
  expect(writes(calls)).toEqual([]);
});

test("focus and visibility refresh clean text but a stale second tab keeps its draft and base", async ({
  page,
}) => {
  const fixture = createInstructionsFixture();
  const calls = await mount(page, fixture);
  await page.goto(leaderPath);
  await expect(editor(page)).toHaveValue(source.text);
  const interim = fixture.append(leaderScope, "AGENTS", "# Focus refresh", "Change on the server");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(editor(page)).toHaveValue(interim.text);

  const endpoint = process.env.BROWSER_WS_ENDPOINT;
  const origin = process.env.E2E_BASE_URL;

  if (!endpoint || !origin) throw new Error("CDP test setup is required for the second tab");
  const connection = await CdpConnection.connect(endpoint, process.env.BROWSER_CDP_TOKEN);

  try {
    const other = await BrowserPage.create(connection, page.baseURL, origin);

    try {
      await mount(other, fixture);
      await other.routeWebSocket("**/api/events", () => {});
      await other.goto(leaderPath);
      await expect(editor(other)).toHaveValue(interim.text);
      await beginEdit(page, conflictDraft);
      await beginEdit(other, concurrentText);
      await button(other, "Save revision").click();
      await expect(saved(other)).toBeVisible();

      const previousReads = reads(calls);
      await page.evaluate(() => {
        Object.defineProperty(document, "visibilityState", {
          configurable: true,
          value: "visible",
        });
        document.dispatchEvent(new Event("visibilitychange"));
      });
      await expect.poll(() => reads(calls) > previousReads).toBe(true);
      await expect(editor(page)).toHaveValue(conflictDraft);
      await expect(reason(page)).toHaveValue(saveReason);
      await button(page, "Save revision").click();
      await expect(text(page, conflictMessage)).toBeVisible();
      await expect(editor(page)).toHaveValue(conflictDraft);
      expect(writes(calls)).toMatchObject([
        { body: { base: interim.revisionId, text: conflictDraft } },
      ]);
      expect(fixture.head(leaderScope, "AGENTS")?.text).toBe(concurrentText);
      expect(other.handlerErrors).toEqual([]);
    } finally {
      await other.close();
    }
  } finally {
    connection.close();
  }
});

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
]) {
  test(`history displays the previous/current line diff at ${viewport.width}px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const calls = await mount(page);
    await page.goto(`${leaderPath}?panel=history`);
    const main = page.getByRole("main");
    const split = main.getByRole("table", { name: "Side-by-side diff" });
    const unified = main.getByRole("table", { name: "Unified diff" });
    const diff = viewport.width === 1280 ? split : unified;
    await expect(link(main, "History")).toHaveAttribute("aria-current", /^(page|true)$/);
    await expect(diff).toBeVisible();
    await expect(diff).toContainText(/−\s*Removed:/);
    await expect(diff).toContainText(/\+\s*Added:/);
    await expect(diff).toContainText(removedLine);
    await expect(diff).toContainText(addedLine);
    await expect(diff).toContainText(/\d+ unchanged lines/);
    await expect(main.getByRole("combobox", { name: "From", exact: true })).toHaveValue(
      previous.revisionId,
    );
    await expect(main.getByRole("combobox", { name: "To", exact: true })).toHaveValue(
      source.revisionId,
    );
    await expect(main).toContainText(previous.reason);
    await expect(main).toContainText(source.reason);
    await expect(main).toContainText("Edited by owner");
    await expect(text(main, "Current")).toBeVisible();
    await expect
      .poll(() => reads(calls, `${headPath}/revisions/${previous.revisionId}`) > 0)
      .toBe(true);
    await expect
      .poll(() => reads(calls, `${headPath}/revisions/${source.revisionId}`) > 0)
      .toBe(true);

    if (viewport.width === 1280) {
      const toggle = button(main, "Unified diff");
      await expect(toggle).toBeVisible();
      await toggle.click();
      await expect(button(main, "Side-by-side diff")).toBeVisible();
      await expect(unified).toBeVisible();
      await expect(unified).toContainText(removedLine);
      await expect(unified).toContainText(addedLine);
      await button(main, "Load older revisions").click();
      await expect(button(main, /older revisions/i)).toHaveCount(0);
      const oldest = leaderHistory.AGENTS[2]!;
      await pick(page, "From", `${oldest.reason} · ${oldest.revisionId.slice(0, 8)}`);
      await expect(main.getByRole("region", { name: "Line diff" })).toContainText(
        "Publish after the weekly sync.",
      );
    } else {
      await phoneHasNoHorizontalScroll(page);
    }

    await pick(page, "File", "NOTES.md");
    await expect(main).toContainText("Edited by owner");
    await expect(main).toContainText(`Edited by agent · ${instructionSessions.leader}`);
    await expect(main).toContainText("Log the sample app result");
    expect(writes(calls)).toEqual([]);
  });
}

test("NOTES identify the author and saving them does not ask for or request a context reset", async ({
  page,
}) => {
  const calls = await mount(page);
  await page.goto(`${leaderPath}?panel=notes`);
  const main = page.getByRole("main");
  const notes = editor(page, "NOTES.md");
  await expect(notes).toHaveValue(leaderHistory.NOTES[0]!.text);
  await expect(main).toContainText(/Working notes are not instructions/i);
  await expect(main).toContainText(`Edited by agent · ${instructionSessions.leader}`);
  const next = "# Handoff\n\nThe example app is ready for the demo.";
  await notes.fill(next);
  await reason(page).fill("Record the demo handoff");
  await button(page, "Save revision").click();
  await expect(saved(page)).toBeVisible();
  await expect(main).toContainText("Edited by owner");
  await expect(page.getByRole("dialog")).toHaveCount(0);
  expect(writes(calls)).toMatchObject([{ method: "PUT", path: notesPath, body: { text: next } }]);
});

for (const concurrent of [false, true]) {
  test(`restore is cancellable and ${concurrent ? "rejects a stale base" : "appends a verified revision"}`, async ({
    page,
  }) => {
    const fixture = createInstructionsFixture();
    const calls = await mount(page, fixture);
    await page.goto(`${leaderPath}?panel=history`);
    await expect(page.getByRole("main")).toContainText(removedLine);
    const trigger = button(page, "Restore from revision");
    await trigger.press("Enter");
    const dialog = page.getByRole("dialog", { name: /Create a new revision from/i });
    await expect(dialog).toContainText(
      "It replaces the current text; existing revisions stay in history.",
    );
    await expect(button(dialog, "Restore revision")).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    expect(writes(calls)).toEqual([]);

    await trigger.click();

    const why = "Restore the previous release handoff";
    await reason(dialog).fill(why);

    if (concurrent) {
      const newer = fixture.append(
        leaderScope,
        "AGENTS",
        concurrentText,
        "Update from a separate tab",
      );

      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expect(page.locator("#instructions-history-to")).toHaveValue(newer.revisionId);
      await expect(reason(dialog)).toHaveValue(why);
    }

    await button(dialog, "Restore revision").click();

    if (concurrent) {
      await expect(
        page.getByText(/A newer revision was saved.*restore was not applied/i),
      ).toBeVisible();
      await expect(saved(page)).toHaveCount(0);
      expect(fixture.head(leaderScope, "AGENTS")?.text).toBe(concurrentText);
    } else {
      await expect(saved(page)).toBeVisible();
      await expect(page.getByRole("main")).toContainText(why);
      const revision = fixture.head(leaderScope, "AGENTS");
      expect(revision).toMatchObject({
        parentRevision: source.revisionId,
        restoredFrom: previous.revisionId,
        text: previous.text,
      });
      expect(revision?.revisionId).not.toBe(previous.revisionId);
      expect(reads(calls)).toBeGreaterThan(0);
    }

    expect(writes(calls)).toEqual([
      {
        method: "POST",
        path: restorePath,
        session: null,
        body: { base: source.revisionId, reason: why, revision: previous.revisionId },
      },
    ]);
  });
}

test("effective files show server reasons, escape raw text, and differ by target origin", async ({
  page,
}) => {
  const calls = await mount(page);
  await page.goto(`${leaderPath}?panel=effective`);
  const main = page.getByRole("main");
  await expect(main).toContainText(effectivePrivacyRule);
  await expect(main).toContainText("Prefer the smallest change that meets the request.");
  const section = (label: string) => main.getByRole("listitem").filter({ hasText: label });
  await expect(text(section("Leader AGENTS"), "included")).toBeVisible();
  await expect(text(section("Direct parent CREW"), "excluded")).toBeVisible();
  await expect(text(section("repository-guidance"), "included")).toBeVisible();
  await expect(main).toContainText(effectiveReasons.noParent);
  await expect(main).toContainText(effectiveReasons.repo);
  await expect(main).toContainText("<strong>sample</strong>");
  await expect(main).toContainText(/non.authoritative/i);
  await expect(main).toContainText(addedLine);
  await expect(main.getByRole("textbox")).toHaveCount(0);

  await pick(page, "Effective target", `Worker · ${instructionTitles.worker}`);
  await expect(main).toContainText("Attach a screenshot of each confirmed layout.");
  await expect(text(section("Leader AGENTS"), "excluded")).toBeVisible();
  await expect(text(section("Working notes"), "excluded")).toBeVisible();
  await expect(main).not.toContainText(addedLine);
  await pick(page, "Effective target", "GitHub review session");
  await expect(text(section("Leader AGENTS"), "excluded")).toBeVisible();
  await expect(main).toContainText(effectiveReasons.excluded);
  await expect(main).toContainText(
    "Owner instruction files do not apply to this session: GitHub review session.",
  );
  await expect(main).not.toContainText(addedLine);
  await expect(main).not.toContainText("Attach a screenshot of each confirmed layout.");
  await expect(main).not.toContainText(effectivePrivacyRule);

  const targets = calls
    .filter(({ path }) => path === `${instructionsApi}/effective`)
    .map(({ session }) => session);

  for (const id of [
    instructionSessions.leader,
    instructionSessions.worker,
    instructionSessions.review,
  ])
    expect(targets).toContain(id);
  expect(writes(calls)).toEqual([]);
});

test("held notes revision keyboard navigation focuses the snapshot without refocusing on retry", async ({
  page,
}) => {
  const fixture = createInstructionsFixture();
  const original = leaderHistory.NOTES[0]!;
  fixture.append(leaderScope, "AGENTS", editedText, saveReason);
  fixture.applyPolicy(leaderScope);

  const pending = Promise.withResolvers<void>();
  let attempts = 0;

  await mount(page, fixture, async ({ method, path }) => {
    if (method !== "GET" || path !== `${notesPath}/revisions/${original.revisionId}`) return;
    attempts++;

    if (attempts === 1) return { status: 503, json: { error: "Try again" } };
    await pending.promise;

    return undefined;
  });

  try {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${leaderPath}?panel=effective`);
    await link(page, "View held notes revision").press("Enter");
    const snapshot = page.getByRole("region", { name: "Held notes revision", exact: true });
    const heading = snapshot.getByRole("heading", { name: "Held notes revision", exact: true });
    await expect(heading).toBeFocused();
    await expect
      .poll(() =>
        heading.evaluate((element) => {
          const box = element.getBoundingClientRect();

          return box.top >= 0 && box.bottom <= window.innerHeight;
        }),
      )
      .toBe(true);

    await button(snapshot, "Retry").press("Enter");
    await expect.poll(() => attempts).toBe(2);
    const notes = editor(page, "NOTES.md");
    await notes.click();
    pending.resolve();
    await expect(snapshot.locator("pre")).toHaveText(original.text);
    await expect(notes).toBeFocused();
  } finally {
    pending.resolve();
  }
});

test("held notes revision link keeps NOTES as the only current panel", async ({ page }) => {
  const fixture = createInstructionsFixture();
  const original = leaderHistory.NOTES[0]!;
  await mount(page, fixture);
  await page.goto(`${leaderPath}?panel=notes&revision=${original.revisionId}`);
  const nav = page.getByRole("navigation", { name: "Instruction panels" });
  await expect(link(nav, "NOTES")).toHaveAttribute("aria-current", "page");
  await expect(nav.locator('[aria-current="page"]')).toHaveCount(1);
});

const notesPendingMessage =
  "Held while a context reset is pending. Keep notes after the reset applies.";

for (const outcome of ["delayed", "failed"] as const) {
  test(`unchanged NOTES cannot submit from a cold editor with ${outcome} context and Effective`, async ({
    page,
  }) => {
    const fixture = createInstructionsFixture();
    const pending = Promise.withResolvers<void>();
    fixture.respond("POST", new URL(`http://local${resetPath}`));

    const calls = await mount(page, fixture, async ({ method, path }) => {
      if (method !== "GET" || (path !== contextPath && path !== `${instructionsApi}/effective`))
        return;

      if (outcome === "delayed") await pending.promise;
      else return { status: 503, json: { error: "Try again" } };

      return undefined;
    });

    try {
      await page.goto(`${leaderPath}?panel=notes`);
      const notes = editor(page, "NOTES.md");
      await expect(notes).toHaveValue(leaderHistory.NOTES[0]!.text);
      await reason(page).fill("Retain the handoff");
      await reason(page).press("Enter");
      await expect(
        button(page, outcome === "delayed" ? "Checking reset status…" : "Reset status unavailable"),
      ).toBeDisabled();
      expect(writes(calls)).toEqual([]);

      await notes.fill("Updated the handoff with new findings.");
      await button(page, "Save revision").click();
      await expect(saved(page)).toBeVisible();
      expect(writes(calls)).toEqual([
        {
          method: "PUT",
          path: notesPath,
          session: null,
          body: {
            base: leaderHistory.NOTES[0]!.revisionId,
            reason: "Retain the handoff",
            text: "Updated the handoff with new findings.",
          },
        },
      ]);
    } finally {
      pending.resolve();
    }
  });
}

test("held notes cannot be kept during a pending reset but can be kept after it applies", async ({
  page,
}) => {
  const fixture = createInstructionsFixture();
  const why = "Keep the reviewed handoff after reset";
  const initial = leaderHistory.NOTES[0]!;
  const calls = await mount(page, fixture);
  await page.goto(`${leaderPath}?panel=effective`);
  const main = page.getByRole("main");
  const section = main.getByRole("listitem").filter({ hasText: "Working notes" });
  const heldLink = link(section, "View held notes revision");
  await expect(heldLink).toBeVisible();
  await button(page, "Reset context").click();
  await button(page.getByRole("dialog"), "Reset context").click();
  await expect(text(section, notesPendingMessage)).toBeVisible();

  const beforeReset = fixture.append(leaderScope, "NOTES", initial.text, "Saved on another device");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(heldLink).toHaveAttribute(
    "href",
    `${leaderPath}?panel=notes&revision=${beforeReset.revisionId}`,
  );
  await expect(section.locator("pre")).toHaveCount(0);
  await heldLink.click();
  const revision = main.getByRole("region", { name: "Held notes revision", exact: true });
  await expect(revision.locator("pre")).toHaveText(initial.text);
  await expect(revision.locator("pre")).toHaveJSProperty("isContentEditable", false);
  await expect(editor(page, "NOTES.md")).toHaveValue(initial.text);
  await expect(text(main, notesPendingMessage)).toBeVisible();
  await reason(page).fill(why);
  await expect(button(page, "Reset pending")).toBeDisabled();
  await expect(button(page, "Keep notes")).toHaveCount(0);
  await reason(page).press("Enter");
  expect(writes(calls)).toEqual([{ method: "POST", path: resetPath, session: null, body: null }]);

  fixture.applyReset(leaderScope);
  await button(page, "Check context status").click();
  await expect(main).toContainText(/Reset applied/i);
  await expect(text(main, effectiveReasons.heldNotes)).toBeVisible();
  await button(page, "Keep notes").click();
  await expect(saved(page)).toBeVisible();
  expect(writes(calls)).toEqual([
    { method: "POST", path: resetPath, session: null, body: null },
    {
      method: "PUT",
      path: notesPath,
      session: null,
      body: { base: beforeReset.revisionId, reason: why, text: initial.text },
    },
  ]);
  await link(main, "Effective").click();
  await expect(text(section, "included")).toBeVisible();
  await expect(section.locator("pre")).toHaveText(initial.text);
  await expect(heldLink).toHaveCount(0);
});

test("a withdrawn pending reset makes newer notes eligible without a write", async ({ page }) => {
  const fixture = createInstructionsFixture();
  const notes = fixture.append(leaderScope, "NOTES", "Ready for review", "Record handoff");
  const calls = await mount(page, fixture);
  await page.goto(`${leaderPath}?panel=effective`);
  const section = page.getByRole("listitem").filter({ hasText: "Working notes" });
  await expect(section.locator("pre")).toHaveText(notes.text);
  await button(page, "Reset context").click();
  await button(page.getByRole("dialog"), "Reset context").click();
  await expect(text(section, notesPendingMessage)).toBeVisible();
  await expect(section.locator("pre")).toHaveCount(0);
  fixture.withdrawReset(leaderScope);
  await button(page, "Check context status").click();
  await expect(section.locator("pre")).toHaveText(notes.text);
  expect(writes(calls)).toEqual([{ method: "POST", path: resetPath, session: null, body: null }]);
});

for (const operation of ["save", "restore"] as const) {
  const scenario =
    operation === "save"
      ? "Effective rereads when a pending save settles"
      : "Effective rereads when a restore started from the rendered history diff settles";

  test(scenario, async ({ page }) => {
    const commit = Promise.withResolvers<void>();

    const fixture = createInstructionsFixture();

    const calls = await mount(page, fixture, async ({ method, path }) => {
      if ((method === "PUT" && path === headPath) || (method === "POST" && path === restorePath)) {
        await commit.promise;
      }

      return undefined;
    });

    try {
      await page.goto(operation === "save" ? leaderPath : `${leaderPath}?panel=history`);

      if (operation === "save") {
        await expect(editor(page)).toHaveValue(source.text);
        await beginEdit(page);
        await button(page, "Save revision").click();
      } else {
        await expect(page.getByRole("region", { name: "Line diff", exact: true })).toBeVisible();
        await button(page, "Restore from revision").click();
        const dialog = page.getByRole("dialog");
        await reason(dialog).fill(saveReason);
        await button(dialog, "Restore revision").click();
      }

      await expect.poll(() => writes(calls).length).toBe(1);
      await link(page, "Effective").click();
      const main = page.getByRole("main");
      await expect(main).toContainText(addedLine);
      commit.resolve();
      await expect(main).toContainText(
        operation === "save" ? "Check the examples on a phone." : removedLine,
      );
      fixture.applyPolicy(leaderScope);
      await button(page, "Check context status").click();
      await expect(main).toContainText(/Context refreshed after an instruction change/i);
      await expect(main).not.toContainText(/Reset applied/i);
      expect(reads(calls, `${instructionsApi}/effective`)).toBeGreaterThan(1);
    } finally {
      commit.resolve();
    }
  });
}

test("reset is keyboard cancellable and moves from pending to applied only on readback", async ({
  page,
}) => {
  const fixture = createInstructionsFixture();
  const readback = Promise.withResolvers<void>();
  let requested = false;

  const calls = await mount(page, fixture, async ({ method, path }) => {
    if (method === "POST" && path === resetPath) requested = true;

    if (method === "GET" && path === contextPath && requested) await readback.promise;

    return undefined;
  });

  try {
    await page.goto(`${leaderPath}?panel=effective`);
    await expect(page.getByRole("main")).toContainText(addedLine);
    await expect(text(page, "No reset requested")).toBeVisible();
    const reset = button(page, "Reset context");
    await reset.press("Enter");
    const dialog = page.getByRole("dialog", { name: /^Reset context for / });
    await expect(dialog).toContainText(/clears the model context carried into/i);
    await expect(dialog).toContainText(/transcript, issues, workers, and waits are kept/i);
    await expect(dialog).toContainText(/instruction files and revision history are unchanged/i);
    await expect(button(dialog, "Cancel")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect(reset).toBeFocused();
    expect(writes(calls)).toEqual([]);

    const initialReads = reads(calls, contextPath);
    await reset.press("Enter");
    await button(dialog, "Reset context").press("Enter");
    await expect.poll(() => reads(calls, contextPath) > initialReads).toBe(true);
    await expect(page.getByRole("heading", { name: "Reset context", exact: true })).toBeFocused();
    const main = page.getByRole("main");
    await expect(main).not.toContainText(/reset (pending|applied)/i);
    readback.resolve();
    await expect(main).toContainText(/reset pending/i);
    const check = button(page, "Check context status");
    const previousReads = reads(calls, contextPath);
    const previousEffectiveReads = reads(calls, `${instructionsApi}/effective`);
    fixture.applyReset(leaderScope);
    await check.click();
    await expect(main).toContainText(/reset applied/i);
    await expect.poll(() => reads(calls, contextPath) > previousReads).toBe(true);
    await expect
      .poll(() => reads(calls, `${instructionsApi}/effective`) > previousEffectiveReads)
      .toBe(true);
    await expect(main).toContainText(addedLine);
    const lastReset = fixture.context(leaderScope).lastReset;
    fixture.append(leaderScope, "AGENTS", "# Policy updated later", saveReason);
    fixture.applyPolicy(leaderScope);
    await check.click();
    await expect(main).toContainText(/Context refreshed after an instruction change/i);
    await expect(main).toContainText(/Last reset applied/i);
    expect(fixture.context(leaderScope).lastReset).toEqual(lastReset);
    expect(writes(calls)).toMatchObject([{ method: "POST", path: resetPath }]);
  } finally {
    readback.resolve();
  }
});

test("a withdrawn pending reset restores the Reset action", async ({ page }) => {
  const fixture = createInstructionsFixture();
  const calls = await mount(page, fixture);
  await page.goto(leaderPath);
  await expect(text(page, "No reset requested")).toBeVisible();
  const reset = button(page, "Reset context");
  const dialog = page.getByRole("dialog");
  await reset.click();
  await button(dialog, "Reset context").click();
  await expect(page.getByRole("main")).toContainText(/Reset pending/i);
  await expect(reset).toBeDisabled();
  fixture.withdrawReset(leaderScope);
  await button(page, "Check context status").click();
  await expect(page.getByRole("main")).toContainText(
    "The reset was withdrawn before it took effect. You can reset again.",
  );
  await expect(reset).not.toBeDisabled();
  await expect(page.getByRole("heading", { name: "Reset context", exact: true })).toBeFocused();
  const check = button(page, "Check context status");
  await check.click();
  await expect(page.getByRole("main")).toContainText(/The reset was withdrawn/i);
  await beginEdit(page);
  await button(page, "Save revision").click();
  await expect(saved(page)).toBeVisible();
  fixture.applyPolicy(leaderScope);
  await check.click();
  await expect(page.getByRole("main")).toContainText(
    /Context refreshed after an instruction change/i,
  );
  await expect(page.getByRole("main")).not.toContainText(/The reset was withdrawn/i);
  await reset.click();
  await button(dialog, "Reset context").click();
  await expect(page.getByRole("main")).toContainText(/Reset pending/i);
  expect(writes(calls)).toMatchObject([
    { method: "POST", path: resetPath },
    { method: "PUT", path: headPath },
    { method: "POST", path: resetPath },
  ]);
});

test("the first successful context read refreshes Effective if it settles a reset", async ({
  page,
}) => {
  const fixture = createInstructionsFixture();
  let requested = false;

  const calls = await mount(page, fixture, ({ method, path }) => {
    if (method === "POST" && path === resetPath) requested = true;

    if (method === "GET" && path === contextPath) {
      if (!requested) return { status: 503, json: { error: "Initial read unavailable" } };
      fixture.applyReset(leaderScope);
    }

    return undefined;
  });

  await page.goto(`${leaderPath}?panel=effective`);
  const main = page.getByRole("main");
  await expect(main).toContainText(addedLine);
  await expect(main.getByRole("alert")).toContainText("Could not read context status.");
  await expect(text(page, "No reset requested")).toHaveCount(0);
  const before = reads(calls, `${instructionsApi}/effective`);
  await button(page, "Reset context").click();
  await button(page.getByRole("dialog"), "Reset context").click();
  await expect(main).toContainText(/Reset applied/i);
  await expect.poll(() => reads(calls, `${instructionsApi}/effective`) > before).toBe(true);
});

test("a failed reset reports an error without implying a pending request or changing instructions", async ({
  page,
}) => {
  const fixture = createInstructionsFixture({ resetFailure: true });
  const calls = await mount(page, fixture);
  await page.goto(leaderPath);
  await expect(editor(page)).toHaveValue(source.text);
  await button(page, "Reset context").click();
  await button(page.getByRole("dialog"), "Reset context").click();
  const main = page.getByRole("main");
  await expect(main.getByRole("alert")).toContainText(/(could not|failed).*reset|reset.*fail/i);
  await expect(main).not.toContainText(/\bpending\b/i);
  await expect(editor(page)).toHaveValue(source.text);
  expect(fixture.context(leaderScope).epoch).toBe(0);
  expect(writes(calls)).toMatchObject([{ method: "POST", path: resetPath }]);
});
