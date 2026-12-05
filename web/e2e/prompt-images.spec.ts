import { createHash } from "node:crypto";
import { expect, test, type Locator, type Page } from "./browser";
import { png } from "./image";
import type { Snapshot } from "../src/lib/api";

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

const session = {
  id: "prompt-images",
  model: "gpt-6-sol",
  title: "Prompt images",
  repository: "",
  updatedAt: 1,
};

function screenshot(width: number, height: number) {
  const bytes = png(width, height);

  return { bytes, hash: createHash("sha256").update(bytes).digest("hex") };
}

const wide = screenshot(1200, 700);
const portrait = screenshot(700, 1200);
const small = screenshot(40, 24);
const screenshots = [wide, portrait, small];

type View = typeof Snapshot.Type;

type Entry = View["entries"][number];

type Content = Extract<NonNullable<Entry["model"]>[number]["content"], readonly unknown[]>;

const imageBlock = (name: string, hash: string) => ({
  type: "image" as const,
  mimeType: "image/png" as const,
  data: `r2://screenshots/png/${hash}`,
  name,
});

const promptEntry = (
  id: number,
  text: string,
  images: readonly ReturnType<typeof imageBlock>[] = [],
): Entry => ({
  id,
  kind: "pi.user",
  model: [
    {
      role: "user",
      timestamp: id,
      content: [...(text ? [{ type: "text" as const, text }] : []), ...images] satisfies Content,
    },
  ],
});

const snapshot: View = {
  entries: [
    promptEntry(1, "One screenshot", [imageBlock("wide.png", wide.hash)]),
    promptEntry(
      2,
      "Three screenshots",
      [1, 2, 3].map((i) => imageBlock(`wide-${i}.png`, wide.hash)),
    ),
    promptEntry(3, "", [imageBlock("only.png", small.hash)]),
    promptEntry(
      4,
      "Three portraits",
      [1, 2, 3].map((i) => imageBlock(`portrait-${i}.png`, portrait.hash)),
    ),
  ],
  docs: {},
};

type Fixture = {
  push: (snapshot: View) => void;
};

async function mock(page: Page, initial: View, screenshotGate?: Promise<void>): Promise<Fixture> {
  const sockets: { send: (message: string) => void }[] = [];
  let current = initial;

  await page.routeWebSocket("**/api/sessions/*/events", (socket) => {
    sockets.push(socket);
    socket.send(JSON.stringify(current));
  });

  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;

    if (path === "/api/auth") return route.fulfill({ json: signedIn });

    if (path === "/api/auth/chatgpt") return route.fulfill({ json: { state: "connected" } });

    if (path === "/api/auth/anthropic") return route.fulfill({ json: { connected: false } });

    if (path === "/api/integrations/github/repositories")
      return route.fulfill({ json: { repositories: [] } });

    if (path === "/api/sessions") return route.fulfill({ json: [session] });

    if (path === `/api/sessions/${session.id}`) return route.fulfill({ json: current });

    if (path.startsWith("/api/screenshots/png/")) {
      const image = screenshots.find((item) => path === `/api/screenshots/png/${item.hash}`);

      if (!image) return route.fulfill({ status: 404 });
      await screenshotGate;

      return route.fulfill({ body: image.bytes, contentType: "image/png" });
    }

    if (path === `/api/sessions/${session.id}/messages`)
      return route.fulfill({ status: 202, json: { submissionId: 1, promptedAt: Date.now() } });

    return route.fulfill({ json: {} });
  });

  return {
    push: (next) => {
      current = next;

      for (const socket of sockets) socket.send(JSON.stringify(next));
    },
  };
}

async function open(page: Page, width: number, initial: View = snapshot, gate?: Promise<void>) {
  await page.setViewportSize({ width, height: width < 500 ? 844 : 900 });
  const fixture = await mock(page, initial, gate);

  await page.goto(`/session/${session.id}`, { waitUntil: "networkidle" });
  await expect(page.locator("form.composer")).toBeVisible();

  return { fixture, composer: page.locator("form.composer") };
}

async function box(locator: Locator) {
  return locator.evaluate((element) => {
    const rect = element.getBoundingClientRect();

    return {
      top: rect.top,
      right: rect.right,
      bottom: rect.bottom,
      left: rect.left,
      width: rect.width,
      height: rect.height,
    };
  });
}

for (const width of [1280, 390]) {
  test(`shows prompt images above the bubble at ${width}px`, async ({ page }) => {
    await open(page, width);

    const articles = page.getByRole("article", { name: "user message" });
    await expect(articles).toHaveCount(4);

    // One image with text: outside and above the bubble, right-aligned, within the limits.
    const first = articles.nth(0);
    const single = first.locator(".prompt-images.single");
    const singleImage = single.getByRole("button", { name: "Preview wide.png" });
    const bubble = first.locator(".prompt-bubble");

    await expect(singleImage).toBeVisible();
    expect(await bubble.locator(".prompt-image").count()).toBe(0);
    expect(await bubble.locator(".prompt-images").count()).toBe(0);

    const imageBox = await box(singleImage);
    const bubbleBox = await box(bubble);
    const column = await box(first);

    expect(imageBox.bottom).toBeLessThanOrEqual(bubbleBox.top);
    expect(Math.abs(imageBox.right - bubbleBox.right)).toBeLessThanOrEqual(1);
    expect(imageBox.right).toBeLessThanOrEqual(column.right + 1);
    expect(imageBox.width).toBeLessThanOrEqual(width === 1280 ? 480 : column.width);
    expect(imageBox.height).toBeLessThanOrEqual(width === 1280 ? 320 : 240);
    expect(imageBox.width / imageBox.height).toBeCloseTo(1200 / 700, 1);

    // The same image opens the shared preview.
    await singleImage.click();
    await expect(page.getByRole("dialog", { name: "Preview: wide.png" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Preview: wide.png" })).toHaveCount(0);

    // A third portrait fits beside the first two, but must start a new, right-aligned row.
    for (const [article, prefix, naturalWidth] of [
      [1, "wide", 1200],
      [3, "portrait", 700],
    ] as const) {
      const multiple = articles.nth(article).locator(".prompt-images.multiple");
      const buttons = multiple.getByRole("button");
      await expect(buttons).toHaveCount(3);

      const [first, second, third] = await Promise.all(
        [1, 2, 3].map(async (i) => {
          const button = multiple.getByRole("button", { name: `Preview ${prefix}-${i}.png` });
          await expect(button.locator("img")).toHaveJSProperty("naturalWidth", naturalWidth);

          return box(button);
        }),
      );

      const column = await box(articles.nth(article));

      expect(first.top).toBeCloseTo(second.top, 0);
      expect(second.left - first.right).toBeCloseTo(8, 0);
      expect(third.top - first.bottom).toBeCloseTo(8, 0);
      expect(second.right).toBeCloseTo(column.right, 0);
      expect(third.right).toBeCloseTo(column.right, 0);

      for (const item of [first, second, third]) {
        expect(item.height).toBeLessThanOrEqual(width === 1280 ? 160 : 120);
        expect(item.width).toBeLessThanOrEqual((column.width - 8) / 2 + 1);
      }
    }

    // No bubble and no upscaling: the small image keeps its 40×24 content and 1px border.
    const only = articles.nth(2);
    const tiny = only.getByRole("button", { name: "Preview only.png" }).locator("img");
    await expect(tiny).toHaveJSProperty("naturalWidth", 40);
    expect(await box(tiny)).toMatchObject({ width: 42, height: 26 });
    expect(await only.locator(".prompt-bubble").count()).toBe(0);
  });

  test(`shows a pending prompt's images like the delivered message at ${width}px`, async ({
    page,
  }) => {
    const screenshotGate = Promise.withResolvers<void>();

    const { fixture, composer } = await open(
      page,
      width,
      { entries: [], docs: {} },
      screenshotGate.promise,
    );

    await composer.locator('input[type="file"]').setInputFiles({
      name: "pending.png",
      mimeType: "image/png",
      buffer: wide.bytes,
    });
    await expect(composer.getByRole("button", { name: "Preview pending.png" })).toBeVisible();
    await page.getByRole("textbox", { name: "Message your agent" }).fill("Pending image");
    await composer.getByRole("button", { name: "Send message" }).click();

    const pending = page.locator("[data-sending]");
    await expect(pending).toHaveCount(1);
    const pendingImage = pending.getByRole("button", { name: "Preview pending.png" });
    const pendingBubble = pending.locator(".prompt-bubble");

    await expect(pendingImage).toBeVisible();
    expect(await pendingBubble.locator(".prompt-image").count()).toBe(0);

    await expect(pendingImage.locator("img")).toHaveJSProperty("naturalWidth", 1200);
    const pendingBox = await box(pendingImage);
    const pendingBubbleBox = await box(pendingBubble);

    expect(pendingBox.bottom).toBeLessThanOrEqual(pendingBubbleBox.top);
    expect(
      await pending
        .locator(".prompt-images")
        .evaluate((element) => getComputedStyle(element).opacity),
    ).toBe("0.6");

    await pendingImage.click();
    await expect(page.getByRole("dialog", { name: "Preview: pending.png" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog", { name: "Preview: pending.png" })).toHaveCount(0);

    // Paste/file pickers can reuse names. A new draft must not change the sent image's size.
    await composer.locator('input[type="file"]').setInputFiles({
      name: "pending.png",
      mimeType: "image/png",
      buffer: portrait.bytes,
    });
    await expect(composer.getByRole("button", { name: "Remove pending.png" })).toBeVisible();
    await composer.getByRole("button", { name: "Remove pending.png" }).click();

    fixture.push({
      entries: [promptEntry(1, "Pending image", [imageBlock("pending.png", wide.hash)])],
      docs: {},
    });
    await expect(pending).toHaveCount(0);

    const delivered = page.getByRole("article", { name: "user message" });
    const deliveredImage = delivered.getByRole("button", { name: "Preview pending.png" });
    const deliveredBubble = delivered.locator(".prompt-bubble");

    await expect(deliveredImage).toBeVisible();
    expect(await deliveredBubble.locator(".prompt-image").count()).toBe(0);

    const remote = deliveredImage.locator("img");

    async function expectSameLayout() {
      const deliveredBox = await box(deliveredImage);
      const bubbleBox = await box(deliveredBubble);

      expect(deliveredBox.width).toBeCloseTo(pendingBox.width, 0);
      expect(deliveredBox.height).toBeCloseTo(pendingBox.height, 0);
      expect(bubbleBox.top).toBeCloseTo(pendingBubbleBox.top, 0);
    }

    try {
      await expect(remote).toHaveAttribute("src", `/api/screenshots/png/${wide.hash}`);
      await expect(remote).toHaveJSProperty("naturalWidth", 0);
      await expectSameLayout();
    } finally {
      screenshotGate.resolve();
    }

    await expect(remote).toHaveJSProperty("naturalWidth", 1200);
    await expectSameLayout();
  });
}
