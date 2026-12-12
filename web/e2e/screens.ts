import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { sleep, type Page } from "./browser/page";

/**
 * Optional evidence capture for the issue tracker spec. `E2E_SCREENS=1` writes full viewport
 * shots, cropped 2x element shots and the phone controls' measured boxes under /tmp/dolly-screens;
 * without the variable the spec does no screenshot work. Kept out of the suite so the assertions
 * stay readable.
 */
const screens = process.env.E2E_SCREENS === "1";

/** Whether this run writes evidence, for staging a state only a screenshot needs. */
export const capturing = screens;

const dir = "/tmp/dolly-screens";

/** A crop of an element either whole, or only the part of it the viewport shows. */
type Crop = "element" | "viewport";

export async function shot(page: Page, name: string) {
  if (!screens) return;

  // A viewport change animates the sidebar and panes; capture once that layout has settled.
  await sleep(350);
  await mkdir(dir, { recursive: true });
  await page.screenshot({ path: `${dir}/${name}.png` });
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

  await mkdir(dir, { recursive: true });
  await writeFile(`${dir}/${name}.png`, Buffer.from(data, "base64"));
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

  await mkdir(dir, { recursive: true });
  await writeFile(`${dir}/${name}.png`, Buffer.from(data, "base64"));
}

/**
 * The CSS box of every control the phone frame shows in `within` (the regions the state changes),
 * appended to heights.jsonl beside the screenshots: the phone layout must keep each button and
 * input at least 44 tall. A control under that is logged as UNDER44 and left for the owner rather
 * than quietly passing.
 */
export async function measure(page: Page, name: string, within = ".issues-view") {
  if (!screens) return;

  const controls = await page.evaluate((scope: string) => {
    // An open dialog covers the page it was opened from; only what it shows is a target then.
    const roots = document.querySelector("dialog[open]")
      ? [document.querySelector("dialog[open]")!]
      : [...document.querySelectorAll(scope)];

    const nodes = roots.flatMap((root) =>
      Array.from(root.querySelectorAll("button, input, select, textarea, [role=button]")),
    );

    return nodes.flatMap((node) => {
      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);

      const shown =
        rect.width > 0 &&
        rect.height > 0 &&
        style.visibility !== "hidden" &&
        style.display !== "none" &&
        rect.bottom > 0 &&
        rect.right > 0 &&
        rect.top < window.innerHeight &&
        rect.left < window.innerWidth;

      if (!shown) return [];

      const label =
        node.getAttribute("aria-label") ||
        node.id ||
        (node.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 32) ||
        node.getAttribute("type") ||
        node.tagName.toLowerCase();

      const classes = (node.getAttribute("class") ?? "").split(" ").filter(Boolean).slice(0, 2);

      return [
        {
          label,
          tag: node.tagName.toLowerCase(),
          classes: classes.join("."),
          width: Math.round(rect.width * 10) / 10,
          height: Math.round(rect.height * 10) / 10,
        },
      ];
    });
  }, within);

  await mkdir(dir, { recursive: true });
  await appendFile(`${dir}/heights.jsonl`, `${JSON.stringify({ name, controls })}\n`);

  const short = controls.filter((control) => control.height < 44);

  // A short target is the owner's bug to fix, not something this capture run hides: name it and
  // keep the rest of the run going so the other states still have their evidence.
  if (short.length > 0)
    console.log(
      `UNDER44 ${name}: ${short
        .map((control) => `${control.tag}.${control.classes || control.label} ${control.height}`)
        .join(", ")}`,
    );

  console.log(
    `MEASURED ${name}: ${controls
      .map((control) => `${control.label} ${control.width}x${control.height}`)
      .join(" | ")}`,
  );
}

/** Scroll a region on screen; "nearest" leaves a region taller than the viewport at its top. */
export async function reveal(page: Page, selector: string) {
  if (!screens) return;

  await page.locator(selector).evaluate((element) => element.scrollIntoView({ block: "nearest" }));
  await sleep(200);
}

/**
 * The evidence set for one state: full desktop and phone frames, then a 2x crop of the region the
 * state changes at each width. `focus` is what a frame scrolls to when that is not the region
 * itself, such as a form inside the panel a crop shows. Leaves the page at the desktop width the
 * spec works at.
 */
export async function captureState(
  page: Page,
  name: string,
  region: string,
  {
    crop = "viewport",
    focus = region,
    within = ".issues-view, .workspace-header .header-actions",
  }: { crop?: Crop; focus?: string; within?: string } = {},
) {
  if (!screens) {
    // Callers rely on the documented desktop width even when a run captures no evidence.
    await page.setViewportSize({ width: 1280, height: 900 });

    return;
  }

  const clip = (selector: string, file: string) =>
    crop === "element" ? shotClip(page, selector, file) : shotClipViewport(page, selector, file);

  await page.setViewportSize({ width: 1440, height: 900 });
  await reveal(page, focus);
  await shot(page, `${name}-1440`);
  await page.setViewportSize({ width: 1280, height: 900 });
  await reveal(page, focus);
  await clip(region, `${name}-1280-2x`);
  await page.setViewportSize({ width: 390, height: 844 });
  await reveal(page, focus);
  await shot(page, `${name}-390`);
  await measure(page, `${name}-390`, within);
  await clip(region, `${name}-390-2x`);
  await page.setViewportSize({ width: 1280, height: 900 });
}

/** A dialog at 1440/390 and a 2x crop of it at 1280/390. Restores the 1280 desktop viewport. */
/**
 * One shot at the width the page is at now. A dialog's error text does not survive a re-layout at
 * another width (the modal is re-rendered), so a state that exists only just after a refused save
 * has to be caught here before any resize.
 */
export async function captureHere(page: Page, name: string, selector?: string) {
  if (!screens) return;

  if (selector === undefined) await shot(page, name);
  else await shotClip(page, selector, name);
}

export async function captureDialog(page: Page, name: string) {
  if (!screens) return;

  await page.setViewportSize({ width: 390, height: 844 });
  await shot(page, `${name}-390`);
  await measure(page, `${name}-390`, ".modal");
  await shotClip(page, ".modal", `${name}-390-2x`);
  await page.setViewportSize({ width: 1440, height: 900 });
  await shot(page, `${name}-1440`);
  await page.setViewportSize({ width: 1280, height: 900 });
  await shotClip(page, ".modal", `${name}-1280-2x`);
  await page.setViewportSize({ width: 1280, height: 900 });
}
