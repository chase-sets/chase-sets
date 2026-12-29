// Run via tests::proposed_sets against the real admin router and its loopback API: the button that creates
// the chosen sets says so in every state of the bar, with and without JavaScript.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { screenshotOnceDrawn } from "./visual-evidence.mjs";

const origin = process.argv[2];
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);

async function proposed(browser, width, javaScriptEnabled) {
  const context = await browser.newContext({ baseURL: origin, viewport: { width, height: 844 }, javaScriptEnabled });
  await context.addCookies([{ name: "chase_sets_session", value: "staff", url: origin }]);
  const page = await context.newPage();
  page.setDefaultTimeout(8500);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const bar = page.locator("#catalog-bulk");
  const create = bar.locator("button[type=submit]");
  const count = bar.locator("output");
  const row = (name) => page.locator("#catalog-rows tbody tr").filter({ hasText: name }).getByRole("checkbox");
  const says = async (state, counted, enabled) => {
    await expect(count, state).toHaveText(counted);
    await expect(create, state).toHaveCount(1);
    await expect(create, state).toHaveText("Create chosen sets");
    if (enabled) await expect(create, state).toBeEnabled();
    else await expect(create, state).toBeDisabled();
  };
  const waiting = "51 proposed sets";
  const selected = (n) => new RegExp(`^Selected .+: ${n}$`);

  await page.goto("/catalog/scopes/proposed");
  if (javaScriptEnabled) {
    await says("no set is checked", waiting, false);
    await row("Time Spiral").check();
    await says("one set is checked", selected(1), true);
    const shot = new URL(`../../../artifacts/corten-pilot/proposed-sets-${width}.png`, import.meta.url);
    await screenshotOnceDrawn(page, { path: fileURLToPath(shot), animations: "disabled" });
    await page.getByRole("checkbox", { name: "Select all rows" }).check();
    await says("every set is checked", selected(2), true);
    await bar.getByRole("button", { name: "Clear Selection" }).click();
    await says("the selection is cleared", waiting, false);
    // The rows are drawn again: another page of them, and back.
    await page.locator('a[href*="page=2"]').first().click();
    await expect(row("Alliances")).toBeVisible();
    await says("the next page is drawn", waiting, false);
    await row("Alliances").check();
    await says("a set on the next page is checked", selected(1), true);
    await page.goBack();
    await expect(row("Time Spiral")).toBeVisible();
    await expect(create).toHaveText("Create chosen sets");
  } else {
    await says("without the script", waiting, true);
  }
  await row("Time Spiral").check();
  await create.click();
  await expect(page.getByText("2 sets are in the Catalog.")).toBeVisible();
  await expect(create, "after the answer").toHaveText("Create chosen sets");
  assert.deepEqual(errors, [], `script errors at ${width}`);
  await context.close();
  console.log("Proposed sets:", width, javaScriptEnabled ? "scripted" : "no script");
}

const browser = await chromium.launch();
try {
  await proposed(browser, 390, false);
  await proposed(browser, 390, true);
  await proposed(browser, 1280, true);
} finally {
  await browser.close();
}
