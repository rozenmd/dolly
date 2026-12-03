import { expect, test } from "./browser";

test("desktop pointer queries agree in stylesheets and scripts", async ({ page }) => {
  await page.setViewportSize({ width: 761, height: 800 });
  await page.route("**/pointer.css", (route) =>
    route.fulfill({
      contentType: "text/css",
      body: "@media (any-pointer: fine) { body { --linked: yes } }",
    }),
  );
  await page.route("**/pointer.html", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><link rel="stylesheet" href="pointer.css">
        <style>@layer fixture { @media (hover: hover) and (min-width: 761px) { body { --hover: yes } } }</style>
        <body><script>
          // Web IDL DOMString arguments need not be JavaScript strings.
          document.body.dataset.mouse = matchMedia({ toString: () => '(pointer: fine)' }).matches;
        </script>`,
    }),
  );
  await page.goto("/pointer.html");

  const result = await page.evaluate(async () => {
    const style = document.createElement("style");
    document.head.append(style);
    style.textContent = "@media (any-hover: hover) { body { --dynamic: yes } }";
    await new Promise(requestAnimationFrame);
    const css = getComputedStyle(document.body);

    return {
      styles: ["--linked", "--hover", "--dynamic"].map((key) => css.getPropertyValue(key).trim()),
      mouse: document.body.dataset.mouse,
      touch: matchMedia("(hover: none), (pointer: coarse), (any-pointer: none)").matches,
      wide: matchMedia("(pointer: fine) and (min-width: 762px)").matches,
    };
  });

  expect(result).toEqual({
    styles: ["yes", "yes", "yes"],
    mouse: "true",
    touch: false,
    wide: false,
  });
});
