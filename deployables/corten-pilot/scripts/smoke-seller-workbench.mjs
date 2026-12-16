// Run via tests::seller_workbench. All accounts, catalog reads and writes are loopback fixtures.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";

const origin = process.argv[2];
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const browser = await chromium.launch();
const errors = [];
const imports = "/account/inventory/imports";
const batch = imports + "/imb_1";
const item = "/account/inventory/items/inv_1";

async function capture(page, name, theme) {
  await page.evaluate(() => document.fonts.ready);
  const width = page.viewportSize().width;
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  assert.ok(overflow <= 1, name + " overflows by " + overflow + "px at " + width);
  const file = new URL(`../../../artifacts/corten-pilot/shop-${name}-${theme}-${width}.png`, import.meta.url);
  await page.screenshot({ path: fileURLToPath(file), animations: "disabled" });
}

async function visit(page, path) {
  const response = await page.goto(path, { waitUntil: "domcontentloaded" });
  assert.equal(response?.status(), 200, path);
  await page.evaluate(() => document.fonts.ready);
}

async function seller(width, theme, js) {
  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width, height: width < 600 ? 844 : 920 },
    hasTouch: width < 600,
    isMobile: width < 600,
    colorScheme: theme === "dark" ? "light" : "dark",
    javaScriptEnabled: js,
    reducedMotion: theme === "light" ? "reduce" : "no-preference",
    serviceWorkers: "block",
  });
  await context.addCookies([{ name: "chase_sets_color_mode", value: theme, url: origin, httpOnly: true }]);
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  const account = (value) => context.addCookies([{ name: "chase_sets_session", value, url: origin }]);
  await account("seller");
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (err) => errors.push(err.message));
  const commands = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().startsWith(origin + imports))
      commands.push(new URL(request.url()).pathname);
  });
  await visit(page, imports);
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await expect(page.locator("#import-file")).toBeVisible();
  const art = page.locator('main img[src$="/sorter.svg"]');
  await expect(art).toHaveAttribute("alt", "");
  await expect.poll(() => art.evaluate((img) => img.naturalWidth)).toBeGreaterThan(0);
  if (js) await capture(page, "intake", theme);
  await page
    .locator('a[href="' + batch + '"]')
    .filter({ hasText: "Open" })
    .click();
  await expect(page.getByRole("heading", { name: "Batch summary" })).toBeVisible();
  await expect(art).toHaveCount(0);
  await expect(page.locator("#import-file")).toBeHidden();
  await expect(page.getByRole("link", { name: "Resolve", exact: true })).toHaveCount(1);
  const commit = page.getByRole("button", { name: "Commit accepted rows" });
  await expect(commit).toBeVisible();
  await expect(page.getByRole("link", { name: "Upload CSV" })).toHaveAttribute("href", imports);
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
  if (js) await capture(page, "batch", theme);
  const resolve = page.getByRole("link", { name: "Resolve rows" });
  if (width < 600) {
    const box = await resolve.boundingBox();
    const dock = await page.getByRole("navigation", { name: "Marketplace", exact: true }).boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= dock.y, "the next action should be above the phone dock");
    await resolve.tap();
  } else await resolve.click();
  const drawer = page.getByRole("dialog");
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText("fp_row_2");
  await expect(drawer.getByRole("button", { name: "Apply row fix" })).toBeDisabled();
  if (js) await expect(page.locator("dialog:modal")).toBeVisible();
  assert.ok(await drawer.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), "row picker overflow");
  if (js) await capture(page, "resolve", theme);
  await drawer.locator("input[name=q]").fill("twilight");
  if (!js) await drawer.locator("button[data-find]").click();
  await drawer.locator('button[name="choose"][value="cat_etb"]').click();
  const location = drawer.locator('select[name="storageLocationId"]');
  await location.selectOption("loc_main");
  const apply = drawer.getByRole("button", { name: "Apply row fix" });
  await expect(apply).toBeEnabled();
  await apply.scrollIntoViewIfNeeded();
  await apply.click({ trial: true });
  assert.deepEqual(commands, [], "search, choosing and previewing must not change stock");
  if (js) {
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
  } else {
    await apply.click();
    await expect(page).toHaveURL(/resolveRowId=row_4/);
    assert.deepEqual(commands, [batch + "/rows/row_2/resolve"]);
    await visit(page, batch);
  }
  await expect(page.getByText(/ready to commit\./)).toBeVisible();
  await expect(commit).toBeEnabled();
  if (!js) {
    await commit.click();
    await expect(page).toHaveURL(/jobId=job_commit/);
    assert.deepEqual(commands, [batch + "/rows/row_2/resolve", batch + "/commit"]);
  }
  await visit(page, imports + "/imb_held");
  await expect(page.locator('form[action$="/commit"]')).toHaveCount(0);
  await expect(page.getByText("Ready to commit", { exact: true })).toHaveCount(0);
  await visit(page, imports + "/imb_big");
  await expect(page.locator("tbody tr")).toHaveCount(100);
  await page.getByRole("link", { name: "Next 100 rows" }).click();
  await expect(page.locator("tbody tr")).toHaveCount(50);
  await expect(page.getByRole("link", { name: "Previous 100 rows" })).toBeVisible();
  await visit(page, item);
  await expect(page.getByRole("heading", { name: "Charizard" })).toBeVisible();
  await expect(page.locator('form[action$="/release"]')).toHaveCount(1);
  if (js) await capture(page, "stock", theme);
  const adjust = page.locator("details").filter({ has: page.locator("input[name=quantityDelta]") });
  await adjust.locator("summary").click();
  await adjust.locator("input[name=quantityDelta]").fill("-9");
  await adjust.locator("select[name=reasonCode]").selectOption("lost");
  await adjust.locator("input[name=reason]").fill("Refused");
  await adjust.getByRole("button", { name: "Apply adjustment" }).click();
  await expect(adjust).toContainText("Adjustment would make on-hand stock negative.");
  await expect(adjust.locator("input[name=quantityDelta]")).toBeVisible();
  await expect(adjust.locator("input[name=quantityDelta]")).toHaveValue("-9");
  await account("reader");
  await visit(page, item);
  await expect(page.locator("input[name=quantityDelta]")).toHaveCount(0);
  await expect(page.locator('form[action$="/release"]')).toHaveCount(0);
  await account("lister");
  await visit(page, "/account/listings");
  const health = page.locator('[aria-labelledby="health-title"]');
  await expect(health).toHaveCSS("flex-direction", "column");
  await expect(health).toHaveCSS("display", "flex");
  await expect(health.getByRole("link")).toHaveCount(4);
  await expect(page.locator("summary").filter({ hasText: "Listings available" })).toBeVisible();
  await expect(page.locator('[name="listingIds"]')).toHaveCount(2);
  if (js) await capture(page, "listings", theme);
  if (width < 600) {
    const short = await page.locator("main :is(input, select, button, summary, a):visible").evaluateAll((controls) =>
      controls
        .map((el) => (el.type === "checkbox" ? (el.closest("label") ?? el) : el))
        .filter((el) => el.getBoundingClientRect().height < 40)
        .map((el) => el.textContent.trim() || el.name || el.tagName),
    );
    assert.deepEqual(short, [], "small phone controls");
  }
  const settings = page.locator("details:has(> summary #time-away-title)");
  await settings.locator("summary").click();
  await expect(page.getByLabel("Maximum open orders")).toBeVisible();
  await settings.locator("summary").click();
  await page.locator('input[value="lst_active"]').check();
  const reset = page.getByRole("button", { name: "Clear selection" });
  await expect(reset).toBeVisible();
  await reset.click();
  await expect(page.locator('input[value="lst_active"]')).not.toBeChecked();
  await visit(page, "/account/listings?search=Base%20Set&offset=100");
  await page.getByRole("link", { name: "Paused listings", exact: true }).click();
  await expect(page).toHaveURL(/\/account\/listings\?status=paused&search=Base%20Set$/);
  await expect(page.getByRole("link", { name: "Paused listings", exact: true })).toHaveAttribute(
    "aria-current",
    "page",
  );
  await page.goBack();
  await expect(page).toHaveURL(/offset=100/);
  await visit(page, "/account/listings?settingsAction=set-order-capacity&maxOpenOrders=9");
  // An action parameter reopens settings. Without a receipt the server's cap still wins.
  await expect(page.getByText("Current cap: 5 open orders")).toBeVisible();
  await page.getByLabel("Maximum open orders").fill("12");
  await page.getByRole("button", { name: "Set capacity" }).click();
  await expect(page).toHaveURL(/settingsAction=set-order-capacity&maxOpenOrders=12/);
  await expect(page.getByLabel("Maximum open orders")).toBeVisible();
  await context.close();
  console.log("Seller workbench:", width, theme, js ? "touch and keyboard" : "no script");
}

try {
  await seller(390, "dark", false);
  for (const width of [390, 1280, 320, 768]) {
    for (const theme of ["dark", "light"]) await seller(width, theme, true);
  }
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
