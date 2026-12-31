import { expect, type Locator } from "@playwright/test";

// Presses a control once its page has come to rest: loaded, with its fonts, and the control twice in the same place
// with nothing over it. Without a script Playwright can't try a click again on a control it found moving or covered:
// it pauses with a timer in the page, which never ends there, so the click would wait until the test's time is up.
// The waiting is done from here instead, and the control is still clicked once.
export async function press(target: Locator) {
  await target.waitFor();
  await target.page().waitForLoadState("load");
  let before = "";
  await expect
    .poll(
      async () => {
        const now = await target.evaluate((el) => {
          const place = () => {
            const { x, y, width, height } = el.getClientRects()[0] ?? el.getBoundingClientRect();
            const top = document.elementFromPoint(x + width / 2, y + height / 2);
            return top !== null && el.contains(top) ? [x, y, width, height].join(" ") : "";
          };
          if (!place()) el.scrollIntoView({ block: "center", behavior: "instant" });
          return document.fonts.status === "loaded" ? place() : "";
        });
        const still = now !== "" && now === before;
        before = now;
        return still;
      },
      { message: "the control is moving or under another element", intervals: [50] },
    )
    .toBe(true);
  await target.click();
}
