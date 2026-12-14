import { expect, test, type Page } from "./browser";
import {
  createInstructionsFixture,
  instructionsApi,
  leaderHistory,
  leaderPath,
  leaderScope,
} from "./instructions-fixtures";

const historyPath = `${leaderPath}?panel=history`;
const headPath = `${instructionsApi}/${leaderScope}/AGENTS`;
const restorePath = `${headPath}/restore`;

async function mount(
  page: Page,
  fixture = createInstructionsFixture(),
  readback?: () => Promise<void>,
) {
  const restores: unknown[] = [];
  await page.route(
    /\/api\/(?:instructions(?:\/|\?|$)|auth(?:\?|$)|sessions(?:\?|$))/,
    async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const path = decodeURIComponent(url.pathname);
      const method = request.method();

      if (method === "POST" && path === restorePath) restores.push(request.postDataJSON());

      if (method === "GET" && path === headPath && restores.length) await readback?.();
      await route.fulfill(fixture.respond(method, url, request.postData()));
    },
  );

  return restores;
}

async function openRestore(page: Page) {
  await page.getByRole("button", { name: "Restore from revision" }).press("Enter");

  return page.getByRole("dialog", { name: /^Create a new revision from / });
}

test("phone revision picker leads with Current and the reason and abbreviates long labels", async ({
  page,
}) => {
  const fixture = createInstructionsFixture();
  const why = "Document the checklist for the next release after a separate accessibility pass";
  const head = fixture.append(leaderScope, "AGENTS", "# Updated checklist", why);
  const previous = leaderHistory.AGENTS[0]!;
  await mount(page, fixture);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(historyPath);
  const from = page.getByRole("combobox", { name: "From", exact: true });
  const to = page.getByRole("combobox", { name: "To", exact: true });
  await expect(from).toHaveValue(previous.revisionId);
  await expect(to).toHaveValue(head.revisionId);

  const selectedLabel = (element: Element) => {
    if (!(element instanceof HTMLSelectElement)) throw new Error("Expected a native select");

    return element.selectedOptions[0]?.label ?? "";
  };

  expect(await to.evaluate(selectedLabel)).toBe(
    `Current · Document the checklist for… · ${head.revisionId.slice(0, 8)}`,
  );
  expect(await from.evaluate(selectedLabel)).toBe(
    `${previous.reason} · ${previous.revisionId.slice(0, 8)}`,
  );
  await expect(page.getByText(why, { exact: false })).toBeVisible();
  await expect(page.getByText(head.revisionId, { exact: false })).toBeVisible();
  await expect
    .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    .toBe(true);
});

test("restore keeps an over-limit reason intact and explains why it cannot be submitted", async ({
  page,
}) => {
  const restores = await mount(page);
  await page.goto(historyPath);
  const dialog = await openRestore(page);
  const reason = dialog.getByRole("textbox", { name: /reason/i });
  const submit = dialog.getByRole("button", { name: "Restore revision" });
  const overLimit = "🧭".repeat(241);
  await reason.fill(overLimit);
  await expect(reason).toHaveValue(overLimit);
  await expect(reason).toHaveAttribute("aria-invalid", "true");
  await expect(dialog.getByRole("alert")).toContainText("241 / 240 characters — over the limit");
  await expect(submit).toBeDisabled();
  await reason.press("Enter");
  expect(restores).toEqual([]);
  await reason.fill(`  ${"🧭".repeat(240)}  `);
  await expect(dialog.getByRole("alert")).toHaveCount(0);
  await expect(submit).not.toBeDisabled();
});

test("keyboard restore leaves focus on the history file picker through verified readback", async ({
  page,
}) => {
  const readback = Promise.withResolvers<void>();
  let checking = false;
  const fixture = createInstructionsFixture();
  const [head, source] = leaderHistory.AGENTS;

  const restores = await mount(page, fixture, () => {
    checking = true;

    return readback.promise;
  });

  try {
    await page.goto(historyPath);
    const dialog = await openRestore(page);
    const why = "Restore the last release handoff";
    await dialog.getByRole("textbox", { name: /reason/i }).fill(why);
    await dialog.getByRole("button", { name: "Restore revision" }).press("Enter");
    await expect(dialog).toHaveCount(0);
    await expect.poll(() => checking).toBe(true);
    const file = page.getByRole("combobox", { name: "File", exact: true });
    await expect(file).toBeFocused();
    const saved = page.getByText("Saved and verified.", { exact: true });
    await expect(saved).toHaveCount(0);
    readback.resolve();
    await expect(saved).toBeVisible();
    const next = fixture.head(leaderScope, "AGENTS");
    expect(next).toMatchObject({ restoredFrom: source!.revisionId, text: source!.text });
    await expect(page.getByRole("combobox", { name: "To", exact: true })).toHaveValue(
      next!.revisionId,
    );
    await expect(file).toBeFocused();
    expect(restores).toEqual([
      { base: head!.revisionId, reason: why, revision: source!.revisionId },
    ]);
  } finally {
    readback.resolve();
  }
});
