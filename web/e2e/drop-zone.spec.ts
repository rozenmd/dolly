import { expect, test, type Page } from "./browser";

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

type DragOptions = {
  type: string;
  files?: string[];
  text?: string;
  on?: string;
  related?: string | null;
  x?: number;
  y?: number;
  bytes?: number;
};

/** Dispatches a drag event with a fresh DataTransfer; resolves with its defaultPrevented. */
function drag(page: Page, options: DragOptions) {
  return page.evaluate((options) => {
    const target = document.querySelector(options.on ?? "body");

    if (!target) throw new Error(`No element for ${options.on}`);

    const dataTransfer = new DataTransfer();

    for (const name of options.files ?? [])
      dataTransfer.items.add(
        new File([new Uint8Array(options.bytes ?? 5)], name, { type: "text/plain" }),
      );

    if (options.text) dataTransfer.setData("text/plain", options.text);

    const event = new DragEvent(options.type, {
      bubbles: true,
      cancelable: true,
      dataTransfer,
      relatedTarget: options.related ? document.querySelector(options.related) : null,
      clientX: options.x ?? 200,
      clientY: options.y ?? 200,
    });

    target.dispatchEvent(event);

    return event.defaultPrevented;
  }, options);
}

async function openSession(page: Page) {
  await page.routeWebSocket("**/api/sessions/drop/events", (socket) => {
    socket.send(JSON.stringify({ entries: [], docs: {} }));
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
            id: "drop",
            model: "gpt-6-luna",
            title: "Drop target",
            repository: "",
            updatedAt: 1,
          },
        ],
      });

    if (path === "/api/sessions/drop") return route.fulfill({ json: { entries: [], docs: {} } });

    return route.fulfill({ json: {} });
  });
  await page.goto("/session/drop", { waitUntil: "networkidle" });
  await expect(page.locator("form.composer")).toBeVisible();
}

test("shows one overlay for file drags and attaches a drop to the session composer", async ({
  page,
}) => {
  await openSession(page);
  const overlay = page.locator(".drop-overlay");
  const composer = page.locator("form.composer");

  // Text drags keep their normal behaviour: no overlay, no prevented default.
  expect(await drag(page, { type: "dragover", text: "hello", on: ".composer" })).toBe(false);
  await expect(overlay).toHaveCount(0);

  // A drag that started inside the page is ignored even when it carries files.
  await drag(page, { type: "dragstart", files: ["inside.txt"], on: "body" });
  expect(await drag(page, { type: "dragover", files: ["inside.txt"], on: ".composer" })).toBe(
    false,
  );
  await expect(overlay).toHaveCount(0);
  await drag(page, { type: "dragend", files: ["inside.txt"], on: "body" });

  // A file drag over the sidebar shows the overlay in the top layer.
  await drag(page, { type: "dragenter", files: ["notes.txt"], on: ".sidebar" });
  await expect(overlay).toBeVisible();
  await expect(overlay).toContainText("Attach files");
  await expect(overlay).toContainText("Drop anywhere to add them to your message.");
  expect(await overlay.evaluate((element) => element.matches(":popover-open"))).toBe(true);

  // The overlay never takes clicks: the composer under it stays usable while a drag is over.
  await page.locator("#prompt").click();
  await expect(page.locator("#prompt")).toBeFocused();

  // Crossing child elements keeps it: only leaving the window clears it.
  await drag(page, {
    type: "dragleave",
    files: ["notes.txt"],
    on: ".sidebar",
    related: ".main-panel",
  });
  await drag(page, { type: "dragover", files: ["notes.txt"], on: ".conversation-frame" });
  await expect(overlay).toBeVisible();

  // A drop on the conversation goes to the session composer, with the attach button's result.
  await drag(page, { type: "drop", files: ["notes.txt"], on: ".conversation-frame" });
  await expect(overlay).toHaveCount(0);
  await expect(composer.locator(".file-chip")).toHaveCount(1);
  await expect(composer).toContainText("notes.txt");
  await expect(page.locator("#prompt")).toBeFocused();

  // A drop on the composer itself attaches once, never twice.
  await drag(page, { type: "dragover", files: ["direct.txt"], on: "form.composer" });
  await drag(page, { type: "drop", files: ["direct.txt"], on: "form.composer" });
  await expect(composer.locator(".file-chip")).toHaveCount(2);
  await expect(
    page.getByText("Wait for the current attachments to finish loading.", { exact: true }),
  ).toHaveCount(0);

  // Limits and their messages are unchanged.
  await drag(page, {
    type: "drop",
    files: ["huge.bin"],
    bytes: 20 * 1024 * 1024 + 1,
    on: "form.composer",
  });
  await expect(
    page.getByText("huge.bin is too large: files can be at most 20 MB.", { exact: true }),
  ).toBeVisible();
  await expect(composer.locator(".file-chip")).toHaveCount(2);
});

test("clears the overlay on leaving, Escape, blur, a hidden page and an idle drag", async ({
  page,
}) => {
  await openSession(page);
  const overlay = page.locator(".drop-overlay");

  const show = async () => {
    await drag(page, { type: "dragover", files: ["notes.txt"], on: ".main-panel" });
    await expect(overlay).toBeVisible();
  };

  await show();
  await drag(page, {
    type: "dragleave",
    files: ["notes.txt"],
    on: ".main-panel",
    related: null,
  });
  await expect(overlay).toHaveCount(0);

  await show();
  await drag(page, { type: "dragleave", files: ["notes.txt"], on: ".main-panel", x: 0, y: 300 });
  await expect(overlay).toHaveCount(0);

  await show();
  await page.evaluate(() =>
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
  await expect(overlay).toHaveCount(0);

  await show();
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await expect(overlay).toHaveCount(0);

  await show();
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(overlay).toHaveCount(0);

  // Browsers do not reliably fire dragleave for a cancelled drag, so an idle one gives up.
  await show();
  await page.waitForTimeout(500);
  await expect(overlay).toHaveCount(0);
});

test("gives the drop to the new-session dialog, and Settings has no target", async ({ page }) => {
  await openSession(page);
  const overlay = page.locator(".drop-overlay");

  await page.getByRole("button", { name: "New session", exact: true }).first().click();
  const dialog = page.getByRole("dialog", { name: "New session" });
  await expect(dialog).toBeVisible();

  // The dialog's composer is the most recent target, and the overlay is above the dialog.
  await drag(page, { type: "dragover", files: ["dialog.txt"], on: ".conversation-frame" });
  await expect(overlay).toBeVisible();
  expect(await overlay.evaluate((element) => element.matches(":popover-open"))).toBe(true);

  await drag(page, { type: "drop", files: ["dialog.txt"], on: "#new-session-prompt" });
  await expect(overlay).toHaveCount(0);
  await expect(dialog.locator(".file-chip")).toHaveCount(1);
  await expect(dialog).toContainText("dialog.txt");
  await expect(page.locator("form.composer .file-chip")).toHaveCount(0);
  await expect(page.locator("#new-session-prompt")).toBeFocused();

  // Settings has no composer: no overlay, but a file drop still cannot navigate the browser.
  await page.goto("/settings", { waitUntil: "networkidle" });
  await expect(page.locator(".settings-page")).toBeVisible();
  await drag(page, { type: "dragover", files: ["settings.txt"], on: "body" });
  await expect(overlay).toHaveCount(0);
  expect(await drag(page, { type: "drop", files: ["settings.txt"], on: "body" })).toBe(true);
  await expect(overlay).toHaveCount(0);
});
