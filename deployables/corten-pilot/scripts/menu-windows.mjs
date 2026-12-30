// A window opened from a menu, by touch, by pointer and by keyboard, on a phone and on a wide screen: once it
// closes, the focus is back on the control that opened it, and the menu still closes as it should.
import { expect } from "@playwright/test";

const ways = {
  touch: (control) => control.tap(),
  pointer: (control) => control.click(),
  keyboard: (control) => control.press("Enter"),
};

/**
 * The page needs a context with touch. Nothing in the window is saved.
 * @param {import("@playwright/test").Page} page
 * @param {string} path the page the menu is opened on
 * @param {object} menu
 * @param {import("@playwright/test").Locator} menu.button what opens the menu
 * @param {import("@playwright/test").Locator} menu.opener the menu's control that opens the window
 * @param {import("@playwright/test").Locator} menu.link a link in the menu
 * @param {import("@playwright/test").Locator} menu.window
 * @param {import("@playwright/test").Locator} menu.choice a radio button in the window
 * @param {import("@playwright/test").Locator} menu.focused what has the focus once the window has closed
 */
export async function menuWindowGivesFocusBack(page, path, { button, opener, link, window, choice, focused }) {
  for (const [width, height] of [
    [390, 844],
    [1280, 900],
  ]) {
    await page.setViewportSize({ width, height });
    for (const [way, use] of Object.entries(ways)) {
      const said = `${path} at ${width} by ${way}`;
      await page.goto(path);
      for (const closing of ["Escape", "Close"]) {
        if (!(await opener.isVisible())) await use(button);
        await use(opener);
        await expect(window, said).toBeVisible();
        if (way === "keyboard") await choice.press("Space");
        else await use(choice);
        await expect(choice, said).toBeChecked();
        // Beside the window, which stays open.
        if (way === "touch") await page.touchscreen.tap(2, 2);
        if (way === "pointer") await page.mouse.click(2, 2);
        await expect(window, said).toBeVisible();
        if (closing === "Escape") await page.keyboard.press("Escape");
        else await use(window.getByRole("button", { name: "Close", exact: true }));
        await expect(window, said).toBeHidden();
        await expect(focused, `${said}, closed with ${closing}`).toBeFocused();
      }

      if (!(await opener.isVisible())) await use(button);
      if (way === "keyboard") await page.keyboard.press("Escape");
      // An open menu covers the middle of the heading.
      else await page.getByRole("heading", { level: 1 }).click({ position: { x: 4, y: 4 } });
      await expect(opener, `${said}, left`).toBeHidden();
      if (way === "keyboard") await expect(button, `${said}, left`).toBeFocused();

      await use(button);
      const to = new URL(await link.getAttribute("href"), page.url()).href;
      await use(link);
      await expect(page, said).toHaveURL(to);
      await expect(opener, `${said}, its link followed`).toBeHidden();
    }
  }
  console.log("A window opened from the menu gives the focus back:", path);
}
