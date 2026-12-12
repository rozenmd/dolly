import { appendFile, mkdir, writeFile } from "node:fs/promises";
import { sleep, type Page } from "./browser/page";

const screens = process.env.E2E_SCREENS === "1";

export const capturing = screens;

const dir = "/tmp/dolly-screens";

type Crop = "element" | "viewport";

export async function shot(page: Page, name: string) {
  if (!screens) return;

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

export async function measure(page: Page, name: string, within = ".issues-view") {
  if (!screens) return;

  const controls = await page.evaluate((scope: string) => {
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

export async function reveal(page: Page, selector: string) {
  if (!screens) return;

  await page.locator(selector).evaluate((element) => element.scrollIntoView({ block: "nearest" }));
  await sleep(200);
}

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
