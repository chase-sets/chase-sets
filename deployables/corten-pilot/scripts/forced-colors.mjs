/**
 * axe reads a control's authored text color under forced colors, not the system color the browser
 * paints (it reports 1.13:1 for a button computed and drawn white on black). There its contrast
 * rule is replaced by `paintedContrast`, which reads the computed pair.
 */
export function axeRules(forced) {
  return forced ? { "color-contrast": { enabled: false } } : {};
}

/**
 * The visible text in a region painted below 4.5:1, prices and totals included. Disabled controls
 * are exempt, as in WCAG. A color that is not `rgb()` cannot be measured here and is reported too.
 */
export async function paintedContrast(region) {
  return region.evaluate((root) => {
    const channels = (value) => (/^rgba?\(/.test(value) ? value.match(/[\d.]+/g).map(Number) : null);
    const luminance = ([r, g, b]) => {
      const linear = (v) => (v <= 10 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4);
      return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
    };
    const behind = (el) => {
      for (let node = el; node; node = node.parentElement) {
        const color = channels(getComputedStyle(node).backgroundColor);
        if (color === null || (color[3] ?? 1) === 1) return color;
      }
      return [255, 255, 255];
    };
    const ownText = (el) =>
      Array.from(el.childNodes, (node) => (node.nodeType === Node.TEXT_NODE ? node.data : ""))
        .join("")
        .trim();
    return [root, ...root.querySelectorAll("*")]
      .filter((el) => ownText(el) && el.checkVisibility() && !el.closest(":disabled, [aria-disabled='true'], svg"))
      .map((el) => {
        const label = ownText(el).slice(0, 40);
        const [color, background] = [channels(getComputedStyle(el).color), behind(el)];
        if (color === null || background === null) return [label, "unmeasured color"];
        const [text, back] = [luminance(color), luminance(background)];
        return [label, (Math.max(text, back) + 0.05) / (Math.min(text, back) + 0.05)];
      })
      .filter(([, ratio]) => !(ratio >= 4.5));
  });
}
