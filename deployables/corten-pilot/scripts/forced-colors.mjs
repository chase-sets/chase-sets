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

/**
 * The current choices in a region that look like the ones beside them. Forced colors drop fills and
 * shadows, so the current tab, page or option needs an outline, a border, an underline or a system
 * fill. Text color alone does not count. A radio button that is drawn marks itself; one hidden under
 * its label does not, so its label or the element after it must.
 */
export async function unmarkedChoices(region) {
  return region.evaluate((root) => {
    const hidden = "input[type='radio']";
    const kinds = ["a", "button", "[role='option']", "nav summary", hidden];
    const on = [
      "[aria-current]:not([aria-current='false'])",
      "li[aria-current] > a",
      "[aria-selected='true']",
      "[aria-pressed='true']",
      "details:not([open]):has([aria-current='page']) > summary",
      "input:checked",
    ].join(", ");
    // Forced colors keep a fill's alpha and drop its color, so a clear link on the page and a filled
    // one can look the same. Compare the color that shows, whatever its alpha.
    const fill = (el) => {
      for (let node = el; node; node = node.parentElement) {
        const color = getComputedStyle(node).backgroundColor;
        if (!/, 0\)$/.test(color))
          return color
            .match(/[\d.]+/g)
            .slice(0, 3)
            .join(" ");
      }
      return "255 255 255";
    };
    const drawn = (el) => (el.matches(hidden) ? (el.closest("label") ?? el) : el);
    const listed = (kind) =>
      [...root.querySelectorAll(kind)].filter(
        (el) => drawn(el).checkVisibility() && (kind !== hidden || getComputedStyle(el).opacity === "0"),
      );
    const look = (el) =>
      (el.matches(hidden) ? [drawn(el), el.nextElementSibling ?? el] : [el])
        .map((part) => {
          const s = getComputedStyle(part);
          // An outline and a border of one width and color are the same line to a reader, so the wider
          // of the two is what shows. One that is not drawn still has a color: the text's.
          const line = (style, width, color) => (style === "none" ? null : [Number.parseFloat(width), color]);
          const [edge] = [
            line(s.outlineStyle, s.outlineWidth, s.outlineColor),
            line(s.borderTopStyle, s.borderTopWidth, s.borderTopColor),
            line(s.borderBottomStyle, s.borderBottomWidth, s.borderBottomColor),
          ]
            .filter((drawn) => drawn !== null && drawn[0] > 0)
            .sort(([a], [b]) => b - a);
          return [...(edge ?? []), s.textDecorationLine, fill(part)].join("; ");
        })
        .join(" | ");
    const beside = (el, all) => {
      for (let box = el.parentElement, up = 0; box && up < 4; box = box.parentElement, up += 1) {
        const other = all.find((o) => o !== el && box.contains(o) && !o.matches(on));
        if (other) return other;
      }
      return null;
    };
    return kinds.flatMap((kind) => {
      const all = listed(kind);
      return all
        .filter((el) => el.matches(on))
        .filter((el) => {
          const other = beside(el, all);
          return other !== null && look(el) === look(other);
        })
        .map((el) => (el.textContent.trim() || el.ariaLabel || el.outerHTML).slice(0, 60));
    });
  });
}
