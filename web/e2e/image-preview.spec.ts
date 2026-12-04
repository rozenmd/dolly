import { expect, test, type Page } from "./browser";
import { png } from "./image";

const app = {
  connected: true,
  owner: "octocat",
  appSlug: "dolly-test",
  installUrl: "https://github.com/apps/dolly-test/installations/new",
  settingsUrl: "https://github.com/settings/apps/dolly-test",
  ingress: "https://dolly-ingress.example.workers.dev/hooks/github",
  senders: ["octocat"],
};

const signedIn = { github: app, ownerClaimed: true, user: { login: "octocat" } };
const hash = "a".repeat(64);
const image = { type: "image", mimeType: "image/png", data: `r2://screenshots/png/${hash}` };
const pngBytes = png();

const snapshot = {
  entries: [
    {
      id: 1,
      kind: "pi.user",
      model: [
        {
          role: "user",
          timestamp: 1,
          content: [
            { type: "text", text: "Does this mock look right?" },
            { ...image, name: "mock.png" },
            {
              type: "text",
              text: `<document name="design.pdf" type="application/pdf" pages="2" ref="r2://documents/pdf/${"b".repeat(64)}" />`,
            },
          ],
        },
      ],
    },
    {
      id: 2,
      kind: "pi.assistant",
      model: [{ role: "assistant", content: "The palette works.", stopReason: "stop" }],
    },
  ],
  docs: {},
};

async function mockSession(page: Page) {
  const sent: unknown[] = [];

  await page.routeWebSocket("**/api/sessions/preview/events", (socket) => {
    socket.send(JSON.stringify(snapshot));
  });
  await page.route("**/api/**", (route) => {
    const path = new URL(route.request().url()).pathname;

    if (path === "/api/auth") return route.fulfill({ json: signedIn });

    if (path === "/api/auth/chatgpt") return route.fulfill({ json: { state: "connected" } });

    if (path === "/api/auth/anthropic") return route.fulfill({ json: { connected: false } });

    if (path === "/api/integrations/github/repositories")
      return route.fulfill({ json: { repositories: [] } });

    if (path === "/api/sessions")
      return route.fulfill({
        json: [
          {
            id: "preview",
            model: "gpt-6-luna",
            title: "Image preview",
            repository: "",
            updatedAt: 1,
          },
        ],
      });

    if (path === "/api/sessions/preview") return route.fulfill({ json: snapshot });

    if (path === "/api/sessions/preview/messages") {
      sent.push(route.request().postDataJSON());

      return route.fulfill({ status: 202, json: {} });
    }

    if (path.startsWith("/api/screenshots/png/"))
      return route.fulfill({ body: pngBytes, contentType: "image/png" });

    return route.fulfill({ json: {} });
  });

  return sent;
}

async function openSession(page: Page) {
  const sent = await mockSession(page);

  await page.goto("/session/preview", { waitUntil: "networkidle" });
  await expect(page.locator("form.composer")).toBeVisible();

  return sent;
}

async function rect(page: Page, selector: string) {
  return page.locator(selector).evaluate((element) => {
    const box = element.getBoundingClientRect();

    return { top: box.top, right: box.right, bottom: box.bottom, left: box.left };
  });
}

async function attach(page: Page, name = "draft.png") {
  await page
    .locator('form.composer input[type="file"]')
    .setInputFiles({ name, mimeType: "image/png", buffer: pngBytes });
  await expect(page.getByRole("button", { name: `Preview ${name}` })).toBeVisible();
}

test("opens a draft image above the live composer, keeps typing, and closes without touching the draft", async ({
  page,
}) => {
  await openSession(page);
  await attach(page);

  // The remove control is a sibling and removes without opening the preview.
  await page.getByRole("button", { name: "Remove draft.png" }).click();
  await expect(page.getByRole("dialog", { name: "Preview: draft.png" })).toHaveCount(0);
  await expect(page.locator(".attachment-image")).toHaveCount(0);
  await attach(page);

  await page.getByRole("button", { name: "Preview draft.png" }).click();
  const dialog = page.getByRole("dialog", { name: "Preview: draft.png" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Close" })).toBeFocused();
  await expect(dialog.getByRole("img", { name: "draft.png" })).toBeVisible();
  await expect(dialog.getByRole("link", { name: "Download" })).toHaveAttribute(
    "download",
    "draft.png",
  );
  await expect(dialog.getByRole("link", { name: "Open in new tab" })).toHaveAttribute(
    "href",
    /^blob:/,
  );

  // It never grows past its natural size and stays above the composer.
  const fitted = await dialog.getByRole("img", { name: "draft.png" }).evaluate((element) => {
    if (!(element instanceof HTMLImageElement)) throw new Error("not an image");

    return {
      width: element.clientWidth,
      height: element.clientHeight,
      naturalWidth: element.naturalWidth,
      naturalHeight: element.naturalHeight,
    };
  });

  expect(fitted.width).toBeLessThanOrEqual(fitted.naturalWidth);
  expect(fitted.height).toBeLessThanOrEqual(fitted.naturalHeight);

  const imageBox = await rect(page, ".image-preview-image");
  const composerBox = await rect(page, ".composer-shell");
  const toolbarBox = await rect(page, ".image-preview-toolbar");

  expect(imageBox.bottom).toBeLessThanOrEqual(composerBox.top);
  expect(toolbarBox.bottom).toBeLessThanOrEqual(imageBox.top);
  expect(await page.locator(".sidebar").evaluate((element) => element.inert)).toBe(true);
  expect(await page.locator(".conversation-frame").evaluate((element) => element.inert)).toBe(true);

  // Typing and attaching keep the preview open; the composer grows and the image refits.
  await page.locator("#prompt").fill("A much longer draft line that wraps.\n".repeat(6));
  await expect(dialog).toBeVisible();
  await attach(page, "second.png");
  await expect(dialog).toBeVisible();

  // Another thumbnail switches the preview to that image.
  await page.getByRole("button", { name: "Preview second.png" }).click();
  await expect(page.getByRole("dialog", { name: "Preview: second.png" })).toBeVisible();
  await page.getByRole("button", { name: "Preview draft.png" }).click();
  await expect(dialog).toBeVisible();

  const grown = await rect(page, ".composer-shell");
  const refit = await rect(page, ".image-preview-image");

  expect(grown.top).toBeLessThan(composerBox.top);
  expect(refit.bottom).toBeLessThanOrEqual(grown.top);

  // A composer menu keeps Escape first, then Escape closes the preview without stopping a run.
  await page.locator("#session-model").click();
  await expect(page.getByRole("menu").first()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu").first()).toHaveCount(0);
  await expect(dialog).toBeVisible();

  await page.locator("#prompt").press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator("#prompt")).toHaveValue(/A much longer draft line/);
  expect(await page.locator(".sidebar").evaluate((element) => element.inert)).toBe(false);

  // The backdrop closes it too, and focus returns to the thumbnail that opened it.
  await page.getByRole("button", { name: "Preview draft.png" }).click();
  await expect(dialog).toBeVisible();
  await page.locator(".image-preview-backdrop").nth(3).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Preview draft.png" })).toBeFocused();

  // Sending closes the preview.
  await page.getByRole("button", { name: "Preview draft.png" }).click();
  await expect(dialog).toBeVisible();
  await page.getByRole("button", { name: "Send message" }).click();
  await expect(dialog).toHaveCount(0);
});

test("opens sent images from the served screenshot route, including after a reload", async ({
  page,
}) => {
  await openSession(page);

  const sent = page.getByRole("button", { name: "Preview mock.png" });
  await expect(sent).toBeVisible();
  await expect(page.getByRole("img", { name: "mock.png" }).first()).toHaveAttribute(
    "src",
    `/api/screenshots/png/${hash}`,
  );
  // Non-image attachments keep their chips and have no preview button.
  await expect(page.getByText("design.pdf")).toBeVisible();
  await expect(page.getByRole("button", { name: /Preview design/ })).toHaveCount(0);

  await sent.click();
  const dialog = page.getByRole("dialog", { name: "Preview: mock.png" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("img", { name: "mock.png" })).toBeVisible();
  await expect(dialog.getByRole("link", { name: "Download" })).toHaveAttribute(
    "download",
    "mock.png",
  );

  // Escape from the preview returns focus to the sent image.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(sent).toBeFocused();

  // A reload loads the same image from the transcript snapshot, not a local data URL.
  await page.reload({ waitUntil: "networkidle" });
  await expect(sent).toBeVisible();
  await sent.click();
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("img", { name: "mock.png" })).toHaveAttribute(
    "src",
    `/api/screenshots/png/${hash}`,
  );
});

test("previews a draft image in the new-session dialog and Escape closes only the preview", async ({
  page,
}) => {
  await openSession(page);
  await page.getByRole("button", { name: "New session", exact: true }).first().click();
  const dialog = page.getByRole("dialog", { name: "New session" });
  await expect(dialog).toBeVisible();

  await dialog
    .locator('input[type="file"]')
    .setInputFiles({ name: "dialog.png", mimeType: "image/png", buffer: pngBytes });
  await dialog.getByRole("button", { name: "Preview dialog.png" }).click();
  const preview = page.getByRole("dialog", { name: "Preview: dialog.png" });
  await expect(preview).toBeVisible();

  await dialog.getByLabel("Task", { exact: true }).fill("Keep the dialog open");
  await page.keyboard.press("Escape");
  await expect(preview).toHaveCount(0);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel("Task", { exact: true })).toHaveValue("Keep the dialog open");
});

test("closes the preview when browser Back returns to the feed", async ({ page }) => {
  await mockSession(page);
  await page.goto("/feed", { waitUntil: "networkidle" });

  const row = page.locator(".feed-list button").first();
  await expect(row).toBeVisible();
  await row.click();
  await expect(page.locator("form.composer")).toBeVisible();

  await page.getByRole("button", { name: "Preview mock.png" }).click();
  const dialog = page.getByRole("dialog", { name: "Preview: mock.png" });
  await expect(dialog).toBeVisible();

  await page.evaluate(() => history.back());
  await expect(page).toHaveURL(/\/feed$/);
  await expect(row).toBeVisible();
  await expect(dialog).toHaveCount(0);
  expect(await page.locator(".sidebar").evaluate((element) => element.inert)).toBe(false);
});

test("fits the preview above a grown composer on a phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openSession(page);
  await attach(page);
  await page.getByRole("button", { name: "Preview draft.png" }).click();
  const dialog = page.getByRole("dialog", { name: "Preview: draft.png" });
  await expect(dialog).toBeVisible();
  await page.locator("#prompt").fill("Typing on the phone\n".repeat(5));

  const image = await rect(page, ".image-preview-image");
  const composer = await rect(page, ".composer-shell");
  const toolbar = await rect(page, ".image-preview-toolbar");

  const close = await dialog.getByRole("button", { name: "Close" }).evaluate((element) => {
    const box = element.getBoundingClientRect();

    return { width: box.width, height: box.height };
  });

  expect(image.bottom).toBeLessThanOrEqual(composer.top);
  expect(toolbar.bottom).toBeLessThanOrEqual(image.top);
  expect(close.width).toBeGreaterThanOrEqual(40);
  expect(close.height).toBeGreaterThanOrEqual(40);
  expect(image.left).toBeGreaterThanOrEqual(0);
  expect(image.right).toBeLessThanOrEqual(390);
});
