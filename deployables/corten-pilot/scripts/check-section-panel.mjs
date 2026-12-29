import assert from "node:assert/strict";
import { expect } from "@playwright/test";

// Exercise the loaded area's stylesheet, not just the classes emitted by the view.
export async function checkSectionPanel(page, name) {
  const heading = page.getByRole("heading", { level: 2, name, exact: true });
  await expect(heading).toBeVisible();
  const panel = heading.locator("+ div");
  await expect(panel).toBeVisible();
  const appearance = await panel.evaluate((el) => {
    const style = getComputedStyle(el);
    const bounds = el.getBoundingClientRect();
    const fits = el.scrollWidth <= el.clientWidth + 1 && bounds.left >= -1 && bounds.right <= innerWidth + 1;
    const reference = document.createElement("div");
    reference.style.cssText =
      "position:absolute;color:var(--color-text);background:var(--card);padding:var(--card-padding)";
    el.append(reference);
    const expected = getComputedStyle(reference);
    const result = {
      foreground: style.color === expected.color,
      surface: style.backgroundColor === expected.backgroundColor && style.backgroundColor !== "rgba(0, 0, 0, 0)",
      padding: style.paddingLeft === expected.paddingLeft && parseFloat(style.paddingLeft) > 0,
      // Its edge is drawn, so the panel is told from the page in both color modes.
      outlined: style.borderTopWidth === "1px" && style.boxShadow === "none",
      fits,
    };
    reference.remove();
    return result;
  });
  for (const [property, correct] of Object.entries(appearance)) {
    assert.ok(correct, name + " at " + page.viewportSize().width + "px: " + property);
  }
  return heading;
}
