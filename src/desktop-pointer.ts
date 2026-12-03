/** A preview's width is in CSS pixels, independent of screenshot scale. */
export const DESKTOP_MIN_WIDTH = 761;

/**
 * Headless Browser Run has no mouse. Unlike a local Chrome launched with the e2e HOVER_FLAG,
 * BrowserRunAcquireOptions has no Blink/launch arguments and CDP's setEmulatedMedia does not
 * override pointer features. Install before navigation; leave a native desktop alone.
 * This approximates media queries in document stylesheets readable via CSSOM, not input events.
 */
export const DESKTOP_POINTER_SHIM = String.raw`(() => {
  const media = window.matchMedia.bind(window);
  if (media("(hover: hover) and (pointer: fine) and (any-hover: hover) and (any-pointer: fine)").matches) return;

  // Replace only these features; widths, preferences, negation and change events stay native.
  const rewrite = (query) => query.replace(
    /\(\s*(?:any-)?(hover|pointer)\s*(?::\s*([a-z]+)\s*)?\)/gi,
    (_, feature, value) => !value || value.toLowerCase() === (feature.toLowerCase() === "hover" ? "hover" : "fine")
      ? "(min-width: 0px)" : "(width < 0px)"
  );
  window.matchMedia = function(query) {
    // Preserve Web IDL coercion/errors (including missing arguments and Symbols).
    return !arguments.length || query == null || typeof query === "symbol"
      ? media(...arguments) : media(rewrite(String(query)));
  };

  const rules = (list) => {
    for (const rule of list) {
      if (rule instanceof CSSMediaRule) {
        const text = rule.media.mediaText;
        const next = rewrite(text);
        if (text !== next) rule.media.mediaText = next;
      }
      if (rule.cssRules) rules(rule.cssRules);
    }
  };
  const sheet = (node) => {
    try { if (node.sheet) rules(node.sheet.cssRules); } catch {} // e.g. cross-origin CSS
  };
  document.addEventListener("load", ({target}) => {
    if (target instanceof HTMLLinkElement) sheet(target);
  }, true);
  new MutationObserver((records) => {
    const changed = new Set();
    for (const {target, addedNodes} of records) {
      if (target instanceof HTMLStyleElement) changed.add(target);
      for (const node of addedNodes) {
        if (!(node instanceof Element)) continue;
        if (node.matches('style, link')) changed.add(node);
        else if (node.childElementCount)
          for (const child of node.querySelectorAll('style, link')) changed.add(child);
      }
    }
    for (const node of changed) sheet(node);
  }).observe(document, { childList: true, subtree: true });
})();`;
