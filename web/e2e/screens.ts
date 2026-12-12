import { mkdir, writeFile } from "node:fs/promises";
import { sleep, type Page } from "./browser/page";

/**
 * Optional evidence capture for the issue tracker spec. `E2E_SCREENS=1` writes full viewport
 * shots and cropped 2x element shots under /tmp/dolly-screens; without the variable the spec does
 * no screenshot work. Kept out of the suite so the assertions stay readable.
 */
const screens = process.env.E2E_SCREENS === "1";

export async function shot(page: Page, name: string) {
  if (!screens) return;

  // A viewport change animates the sidebar and panes; capture once that layout has settled.
  await sleep(350);
  await mkdir("/tmp/dolly-screens", { recursive: true });
  await page.screenshot({ path: `/tmp/dolly-screens/${name}.png` });
}

export async function shotClip(page: Page, selector: string, name: string) {
  if (!screens) return;

  await sleep(350);

  const box = await page.locator(selector).evaluate((element) => {
    const rect = element.getBoundingClientRect();

    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  });

  if (box.width < 1 || box.height < 1) {
    throw new Error(`screenshot ${name}: ${selector} has a ${box.width}x${box.height} box`);
  }

  const { data } = await page.session.send("Page.captureScreenshot", {
    format: "png",
    clip: { ...box, scale: 2 },
  });

  await mkdir("/tmp/dolly-screens", { recursive: true });
  await writeFile(`/tmp/dolly-screens/${name}.png`, Buffer.from(data, "base64"));
}

/** A 2x crop of the part of an element that is actually in the viewport. */
export async function shotClipViewport(page: Page, selector: string, name: string) {
  if (!screens) return;

  await sleep(350);

  const box = await page.locator(selector).evaluate((element) => {
    const rect = element.getBoundingClientRect();

    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height };
  });

  const viewport = await page.session.send("Page.getLayoutMetrics");
  const view = viewport.cssVisualViewport;
  const x = Math.max(0, box.x);
  const y = Math.max(0, box.y);
  const width = Math.min(box.width - (x - box.x), view.clientWidth - x);
  const height = Math.min(box.height - (y - box.y), view.clientHeight - y);

  if (width < 1 || height < 1) throw new Error(`screenshot ${name}: ${selector} is off screen`);

  const { data } = await page.session.send("Page.captureScreenshot", {
    format: "png",
    clip: { x, y, width, height, scale: 2 },
  });

  await mkdir("/tmp/dolly-screens", { recursive: true });
  await writeFile(`/tmp/dolly-screens/${name}.png`, Buffer.from(data, "base64"));
}

/** A dialog at 1440/390 and a 2x crop of it at 1280/390. Restores the 1280 desktop viewport. */
export async function captureDialog(page: Page, name: string) {
  await page.setViewportSize({ width: 390, height: 844 });
  await shot(page, `${name}-390`);
  await shotClip(page, ".modal", `${name}-390-2x`);
  await page.setViewportSize({ width: 1440, height: 900 });
  await shot(page, `${name}-1440`);
  await page.setViewportSize({ width: 1280, height: 900 });
  await shotClip(page, ".modal", `${name}-1280-2x`);
  await page.setViewportSize({ width: 1280, height: 900 });
}
