// Run via tests::seller_workbench. All accounts, catalog reads and writes are loopback fixtures.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { checkSectionPanel } from "./check-section-panel.mjs";
import { looseFolds } from "./closed-folds.mjs";
import { fixturePicture } from "./fixture-pictures.mjs";
import { axeRules, paintedContrast, unmarkedChoices } from "./forced-colors.mjs";
import { unreadableWhenHovered } from "./hovered-buttons.mjs";
import { printsAsInLight } from "./printed-light.mjs";
import { readerZone, timesAreTheReaders, zoneIsKnown } from "./reader-zone.mjs";
import { createVisualEvidenceRecorder } from "./visual-evidence.mjs";

const origin = process.argv[2];
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const browser = await chromium.launch();
const errors = [];
const evidence = createRequire(new URL("../../../infrastructure/playwright-evidence/package.json", import.meta.url));
const axe = createRequire(evidence.resolve("@axe-core/playwright"))("axe-core");
const violations = [];
const visualEvidence = createVisualEvidenceRecorder({
  output: fileURLToPath(
    new URL("../../../artifacts/corten-pilot/visual-evidence-seller-workbench.json", import.meta.url),
  ),
  producer: "smoke-seller-workbench",
});
const imports = "/account/inventory/imports";
const workspace = ["Shipping", "Inventory", "Listings", "Sales", "Browse"];
const batch = imports + "/imb_1";
const unlisted = "/account/inventory/unlisted";
const item = "/account/inventory/items/inv_1";
const sales = "/account/sales/shipments";
const printedSlip = sales + "/packing-slips?shipmentIds=shp_prints&format=";
const create = "/account/listings/new?inventoryItemId=";

// The fields that share one drawn box with their unit.
const unitBoxes = (page) => page.locator('main [class*="unit-box"] > input');

async function capture(page, name, theme, js = true) {
  await page.evaluate(() => document.fonts.ready);
  const width = page.viewportSize().width;
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  const wide = await page.evaluate(() =>
    Array.from(document.querySelectorAll("main *"))
      .filter((node) => node.checkVisibility() && node.getBoundingClientRect().right > innerWidth + 1)
      .slice(0, 5)
      .map((node) => `${node.localName}.${node.className}`),
  );
  assert.ok(overflow <= 1, `${name} overflows by ${overflow}px at ${width}: ${wide.join(", ")}`);
  const forced = await page.evaluate(() => matchMedia("(forced-colors: active)").matches);
  const suffix = (js ? "" : "-no-script") + (forced ? "-forced" : "");
  const file = new URL(`../../../artifacts/corten-pilot/shop-${name}-${theme}-${width}${suffix}.png`, import.meta.url);
  await visualEvidence.capture(page, fileURLToPath(file), {
    theme,
    state: /empty/i.test(name)
      ? "empty"
      : /error|missing/i.test(name)
        ? "error"
        : /loading/i.test(name)
          ? "loading"
          : "ready",
  });
}

async function visit(page, path, status = 200) {
  const known = await zoneIsKnown(page);
  const response = await page.goto(path, { waitUntil: "domcontentloaded" });
  assert.equal(response?.status(), status, path);
  await recordLoadingEvidence(page, path);
  await page.waitForLoadState("load"); // without a script only this waits for the styles
  await page.evaluate(() => document.fonts.ready);
  if (known) await timesAreTheReaders(page);
}

async function recordLoadingEvidence(page, path) {
  const evidence = await page.evaluate(() => {
    const [navigation] = performance.getEntriesByType("navigation");
    return {
      domContentLoadedMs: navigation?.domContentLoadedEventEnd ?? null,
      busy: document.querySelector("main")?.getAttribute("aria-busy") ?? null,
    };
  });
  assert(evidence.domContentLoadedMs !== null, `${path} loading evidence has navigation timing`);
  console.log("Loading evidence:", path, JSON.stringify(evidence));
}

async function audit(page, region, theme) {
  assert.deepEqual(await looseFolds(region), [], page.url() + " keeps no gap under a closed fold");
  if (!(await page.evaluate(() => Boolean(window.axe)))) await page.evaluate(axe.source);
  const forced = await page.evaluate(() => matchMedia("(forced-colors: active)").matches);
  if (forced) {
    assert.deepEqual(await paintedContrast(region), [], "forced colors keep text readable");
    const unmarked = await unmarkedChoices(page.locator("body"));
    assert.deepEqual(unmarked, [], page.url() + " marks each current choice in forced colors");
  }
  const findings = await region.evaluate(async (element, rules) => {
    const result = await window.axe.run(element, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      rules,
    });
    return {
      violations: result.violations.map((v) => [v.id, v.nodes[0].target, v.nodes[0].failureSummary]),
      incomplete: result.incomplete.map((v) => v.id),
    };
  }, axeRules(forced));
  console.log("Seller audit:", theme, page.viewportSize().width, JSON.stringify(findings));
  violations.push(...findings.violations);
}

async function checkDock(page, labels, current) {
  const dock = page.getByRole("navigation", { name: "Marketplace", exact: true });
  const links = dock.getByRole("link");
  await expect(links).toHaveText(labels);
  const inImports = new URL(page.url()).pathname === imports;
  await expect(dock.locator('a[aria-current="page"]')).toHaveCount(inImports ? 0 : 1);
  await expect(dock.locator(inImports ? 'li[aria-current="location"]' : 'a[aria-current="page"]')).toHaveText(current);
  await expect(links.locator("svg")).toHaveCount(labels.length);
  const sizes = await links.evaluateAll((items) =>
    items.map((item) => {
      const { width, height } = item.getBoundingClientRect();
      return { width, height, overflow: item.scrollWidth - item.clientWidth };
    }),
  );
  assert(
    sizes.every((item) => item.width >= 44 && item.height >= 44 && item.overflow <= 1),
    JSON.stringify(sizes),
  );
}

// Check before clicking: Playwright can otherwise scroll a covered action into view.
async function checkStickyActions(page, names) {
  await page.evaluate(() => scrollTo({ top: document.documentElement.scrollHeight / 2, behavior: "instant" }));
  const dock = page.getByRole("navigation", { name: "Marketplace", exact: true });
  await expect(dock).toBeVisible();
  const top = await dock.evaluate((el) => el.getBoundingClientRect().top);
  for (const name of names) {
    const button = page.getByRole("button", { name, exact: true });
    await expect(button).toBeEnabled();
    const reachable = await button.evaluate((el, dockTop) => {
      const box = el.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      return box.top >= 0 && box.bottom <= dockTop && el.contains(hit);
    }, top);
    assert.ok(reachable, name + " must receive taps above the phone navigation");
  }
}

async function reviewListings(page, account, width, theme, js) {
  const path = "/account/inventory/tcgplayer-listings";
  const main = page.getByRole("main");
  const writes = [];
  const record = (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === path) writes.push(request);
  };
  page.on("request", record);
  await visit(page, path);
  const question = main.getByRole("region", { name: "Are your TCGplayer listings raw cards?" });
  const raw = question.getByRole("button", { name: "Yes, all raw cards" });
  const mixed = question.getByRole("button", { name: "Some are graded slabs" });
  await expect(raw).toHaveCount(1);
  await expect(mixed).toBeVisible();
  await expect(question).toContainText("Listings waiting on this answer: 40");
  await expect(main.locator("dl dd")).toHaveText(["412", "42"]);
  await capture(page, "review", theme, js);
  if (width < 600) {
    const dock = await page.getByRole("navigation", { name: "Marketplace", exact: true }).boundingBox();
    for (const control of [raw, mixed]) {
      const box = await control.boundingBox();
      assert.ok(box.height >= 44 && box.y + box.height <= dock.y, "Both account choices must clear the phone dock");
      assert.ok(
        await control.evaluate((el) => {
          const { x, y, width, height } = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(x + width / 2, y + height / 2));
        }),
        "The account question should accept a tap without scrolling",
      );
    }
  } else if (width >= 1024) {
    const prompt = await question.boundingBox();
    const queue = await main.getByRole("region", { name: "Needs you" }).boundingBox();
    assert.ok(prompt.x + prompt.width <= queue.x && Math.abs(prompt.y - queue.y) <= 1, "Review beside the question");
  }
  if (js && (width === 390 || width === 1280)) await audit(page, main, theme);
  const umbreon = main.getByRole("listitem").filter({ hasText: "Umbreon ex" });
  await expect(umbreon).toContainText("Pokemon");
  await expect(umbreon).toContainText("Prismatic Evolutions");
  await expect(umbreon).toContainText("161/131");
  await expect(umbreon).toContainText("Near Mint");
  await expect(umbreon.getByText("Near Mint", { exact: true })).toHaveCSS("border-top-style", "solid");
  const choices = umbreon.getByRole("group", {
    name: "Umbreon ex, Pokemon, Prismatic Evolutions, 161/131, Near Mint",
    exact: true,
  });
  const printing = choices.getByRole("button", { name: "Reverse Holofoil" });
  const target = await printing.boundingBox();
  assert.ok(target.width >= 44 && target.height >= 44, "The printing choice needs a full tap target");
  await printing.focus();
  await expect(printing).toBeFocused();
  await printing.click({ trial: true });
  await main.getByRole("link", { name: "Show listings we can't link yet (3)" }).click();
  await expect(main.getByText("Link this again")).toBeVisible();
  const held = main.getByRole("region", { name: "Listings we can't link yet", exact: true });
  await expectReviewHeading(held);
  await capture(page, "held", theme, js);
  assert.equal(writes.length, 0, "Inspecting exceptions must not link stock");
  if (width === 390) {
    const [response] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === "POST" && new URL(r.url()).pathname === path),
      printing.press("Enter"),
    ]);
    assert.equal(response.status(), js ? 200 : 303);
    await expect(page.getByText("Saved.", { exact: true })).toBeVisible();
    await expect(main.getByText("Link this again")).toBeVisible();
    assert.equal(writes.length, 1);
    const sent = new URLSearchParams(writes[0].postData());
    assert.equal(sent.get("sku"), "7001001");
    assert.equal(sent.get("option"), "opt_reverse");
    assert.equal(sent.get("show"), "held");
    if (!js) {
      await page.reload();
      await expect(page.getByText("Saved.", { exact: true })).toHaveCount(0);
      assert.equal(writes.length, 1, "Reload must not repeat a listing choice");
    }
  }
  await account("slab_seller");
  await visit(page, path);
  const slabs = main.getByRole("region", { name: "Mark your graded slabs" });
  await expect(slabs.getByText("Charizard ex")).toBeVisible();
  const finish = slabs.getByRole("button", { name: "The rest are raw cards" });
  await expect(finish).toHaveCount(0);
  await capture(page, "slabs", theme, js);
  await slabs.getByRole("link", { name: "Show more" }).click();
  await expect(slabs.getByText("Blastoise ex")).toBeVisible();
  await expectReviewHeading(slabs);
  await expect(finish).toBeVisible();
  await finish.click({ trial: true });
  await account("reader");
  await visit(page, path);
  await expect(main.getByText("Ask an account owner to answer these.")).toBeVisible();
  await expect(main.locator("form[method=post]")).toHaveCount(0);
  assert.equal(writes.length, width === 390 ? 1 : 0, "Reviewing slabs must not apply a choice");
  page.off("request", record);
  await account("seller");
}

// Check where navigation actually landed, before a click or focus can scroll the list into view.
async function expectReviewHeading(region) {
  const heading = region.getByRole("heading", { level: 2 });
  await expect(heading).toBeInViewport({ ratio: 1 });
  await expect
    .poll(() =>
      heading.evaluate((el) => {
        const box = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + 1));
      }),
    )
    .toBe(true);
}

async function sellerStateEvidence(page, account, theme, js) {
  await account("empty_shop");
  await visit(page, "/account/listings");
  await expect(page.getByRole("main").locator("h1")).toHaveCount(1);
  await expect(page.getByText("No listings yet", { exact: true })).toBeVisible();
  await expect(page.locator('input[name="listingIds"]')).toHaveCount(0);
  await expect(page.locator("form#bulk-form").getByRole("button")).toHaveCount(0);
  if (js) await capture(page, "listings-empty", theme);

  await account("stock_dark");
  await visit(page, "/account/inventory/locations", 502);
  await expect(page.getByRole("main").locator("h1")).toHaveCount(1);
  await expect(page.getByRole("heading", { level: 1, name: "Something went wrong" })).toBeVisible();
  await expect(page.getByText("Chase Sets did not respond. Try again in a moment.", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Try again", exact: true })).toBeVisible();
  await expect(page.getByRole("main").getByRole("link", { name: "Browse items", exact: true })).toBeVisible();
  if (js) await capture(page, "locations-error", theme);

  await account("batches_dark");
  await visit(page, imports);
  await expect(page.getByRole("main").locator("h1")).toHaveCount(1);
  await expect(
    page.getByText("Recent imports are temporarily unavailable. Check again in a moment.", { exact: true }),
  ).toBeVisible();
  if (js) await capture(page, "imports-error", theme);

  await account("seller");
}

async function seller(width, theme, js, forcedColors = "none") {
  const otherTheme = theme === "dark" ? "light" : "dark";
  const context = await browser.newContext({
    baseURL: origin,
    timezoneId: readerZone,
    viewport: { width, height: width < 600 ? 844 : 920 },
    hasTouch: width < 600,
    isMobile: width < 600,
    // A system set the other way proves the saved choice wins. Forced colors always paint the system's.
    colorScheme: forcedColors === "active" ? theme : otherTheme,
    javaScriptEnabled: js,
    reducedMotion: theme === "light" ? "reduce" : "no-preference",
    forcedColors,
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
  assert.equal(await page.evaluate(() => matchMedia("(forced-colors: active)").matches), forcedColors === "active");
  assert.equal(
    await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches),
    theme === "light",
    "seller capture honors reduced-motion mode",
  );
  const commands = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().startsWith(origin + imports))
      commands.push(new URL(request.url()).pathname);
  });
  await reviewListings(page, account, width, theme, js);
  await expect(page.locator("main")).toHaveCount(1);
  await expect(page.locator("main h1")).toHaveCount(1);
  assert(
    await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
    `seller route overflow at ${width}`,
  );
  if (forcedColors === "active") {
    await visit(page, "/account/inventory/tcgplayer-listings");
    const focusTarget = page.getByRole("button", { name: "Yes, all raw cards", exact: true });
    await expect(focusTarget).toBeVisible();
    await focusTarget.focus();
    await expect(focusTarget).toBeFocused();
    await expect(focusTarget).toHaveCSS("outline-style", /^(?!none$)/);
    await expect(focusTarget).toHaveCSS("outline-width", /^(?!0px$)/);
  }
  if (js && width === 390 && theme === "dark" && forcedColors === "none") {
    await sellerStateEvidence(page, account, theme, js);
  }
  await visit(page, "/account/inventory/locations");
  await expect(page.getByRole("region", { name: "Your locations" }).getByRole("listitem").first()).toBeVisible();
  if (js) await capture(page, "locations", theme);
  const adding = page.locator("details", { has: page.locator("#create-form") });
  await expect(adding.getByLabel("Name", { exact: true })).toBeHidden();
  await adding.locator("summary").click();
  await expect(adding.getByLabel("Name", { exact: true })).toBeVisible();
  await expect(adding.getByRole("group", { name: "Ships from" }).getByLabel("Address line 1")).toBeVisible();
  if (js) await capture(page, "location-add", theme);
  await adding.locator("summary").click();
  const editing = page.locator("main li details").first();
  await editing.locator("summary").click();
  await expect(editing.getByRole("button", { name: "Save changes" })).toBeVisible();
  if (js) await capture(page, "location-edit", theme);
  await visit(page, "/account/inventory/restock-decisions");
  await checkSectionPanel(page, "Waiting for you");
  if (js) await capture(page, "restock", theme);
  await visit(page, imports);
  if (width < 600) await checkDock(page, ["Inventory", "Browse"], "Inventory");
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await expect(page.locator("#import-file")).toBeVisible();
  if (js) await capture(page, "intake", theme);
  await page
    .locator('a[href="' + batch + '"]')
    .filter({ hasText: "Open" })
    .click();
  await expect(page.getByRole("heading", { name: "Import summary" })).toBeVisible();
  await expect(page.locator("#import-file")).toBeHidden();
  await expect(page.getByRole("link", { name: /^Fix row \d+/ })).toHaveCount(1);
  const commit = page.getByRole("button", { name: "Import ready rows" });
  await expect(commit).toBeVisible();
  await expect(page.getByRole("link", { name: "Upload CSV" })).toHaveAttribute("href", imports);
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);
  if (js) await capture(page, "batch", theme);
  const resolve = page.getByRole("link", { name: "Fix rows" });
  if (width < 600) {
    await page.waitForLoadState("load"); // "Open" loaded a page of its own
    const box = await resolve.boundingBox();
    const dock = await page.getByRole("navigation", { name: "Marketplace", exact: true }).boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= dock.y, "the next action should be above the phone dock");
    await resolve.tap();
  } else await resolve.click();
  const drawer = page.getByRole("dialog");
  await expect(drawer).toBeVisible();
  await expect(drawer).toContainText("Row from your file");
  await expect(drawer.getByRole("button", { name: "Save fix" })).toBeDisabled();
  if (js) await expect(page.locator("dialog:modal")).toBeVisible();
  assert.ok(await drawer.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), "row picker overflow");
  if (js) await capture(page, "resolve", theme);
  await drawer.locator("input[name=q]").fill("twilight");
  if (!js) await drawer.locator("button[data-find]").click();
  await drawer.locator('button[name="choose"][value="cat_etb"]').click();
  const location = drawer.locator('select[name="storageLocationId"]');
  await location.selectOption("loc_main");
  const apply = drawer.getByRole("button", { name: "Save fix" });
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
  await expect(page.getByText(/ready to import\./)).toBeVisible();
  await expect(commit).toBeEnabled();
  if (!js) {
    await commit.click();
    await expect(page).toHaveURL(/jobId=job_commit/);
    assert.deepEqual(commands, [batch + "/rows/row_2/resolve", batch + "/commit"]);
  }
  await visit(page, imports + "/imb_held");
  await expect(page.locator('form[action$="/commit"]')).toHaveCount(0);
  await expect(page.getByText(/ready to import\./)).toHaveCount(0);
  // A matched item's name, printing and options, and the seller's own text, fit the row and the drawer.
  await visit(page, imports + "/imb_names");
  const named = page.locator("tbody tr").first();
  await expect(named).toContainText("In your import: Charizard 4/102");
  await named.evaluate((el) => el.scrollIntoView({ block: "center" }));
  if (js) await capture(page, "import-names", theme);
  await visit(page, imports + "/imb_names?resolveRowId=row_6");
  await expect(drawer).toContainText("Base Set");
  assert.ok(await drawer.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), "named row overflow");
  if (js) await capture(page, "import-names-fix", theme);
  await visit(page, imports + "/imb_done");
  await expect(page.getByRole("link", { name: "See draft listings" })).toHaveAttribute(
    "href",
    "/account/listings?status=draft",
  );
  if (js) await capture(page, "imported", theme);
  await visit(page, imports + "/imb_big");
  await expect(page.locator("tbody tr")).toHaveCount(100);
  // An import whose answer was lost: said, not sent again, with a way to look.
  await commit.click();
  await expect(page.getByText("We couldn’t confirm this import", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Check again" })).toHaveAttribute("href", imports + "/imb_big");
  await expect(commit).toBeDisabled();
  if (js) await capture(page, "import-unconfirmed", theme);
  await visit(page, imports);
  await page.locator("summary").filter({ hasText: "Paste rows instead" }).click();
  await page.locator('[name="csvText"]').fill("sku\nlost");
  await page.locator('form:has([name="csvText"]) button[type="submit"]').click();
  await expect(page.getByText("We couldn’t confirm your upload", { exact: true })).toBeVisible();
  await expect(page.locator('[name="csvText"]')).toHaveValue("sku\nlost");
  if (js) await capture(page, "upload-unconfirmed", theme);
  await visit(page, imports + "/imb_big");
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
  await adjust.getByRole("button", { name: "Save change" }).click();
  await expect(adjust).toContainText("Adjustment would make on-hand stock negative.");
  await expect(adjust.locator("input[name=quantityDelta]")).toBeVisible();
  await expect(adjust.locator("input[name=quantityDelta]")).toHaveValue("-9");
  await account("reader");
  await visit(page, item);
  await expect(page.locator("input[name=quantityDelta]")).toHaveCount(0);
  await expect(page.locator('form[action$="/release"]')).toHaveCount(0);
  await account("lister");
  await visit(page, "/account/listings");
  if (width < 600) await checkDock(page, ["Listings", "Browse"], "Listings");
  const health = page.locator('[aria-labelledby="health-title"]');
  await expect(health).toHaveCSS("flex-direction", "column");
  await expect(health).toHaveCSS("display", "flex");
  await expect(health.getByRole("link")).toHaveCount(4);
  await expect(page.locator("summary").filter({ hasText: "You're not away" })).toBeVisible();
  await expect(page.locator('[name="listingIds"]')).toHaveCount(2);
  if (js) await capture(page, "listings", theme);
  if (js && (width === 390 || width === 1280)) await audit(page, page.locator("main"), theme);
  const search = page.getByRole("searchbox", { name: "Search by title" });
  await expect(search).toBeInViewport({ ratio: 1 });
  const first = page.locator('input[value="lst_active"]');
  // A live patch can replace the row between finding the input and reading its box.
  await expect(first).toBeInViewport({ ratio: 1 });
  const dockTop =
    width < 768
      ? (await page.getByRole("navigation", { name: "Marketplace", exact: true }).boundingBox()).y
      : page.viewportSize().height;
  await expect
    .poll(
      () =>
        first.evaluateAll((inputs, limit) => {
          if (inputs.length !== 1) return false;
          const box = inputs[0].getBoundingClientRect();
          return box.width > 0 && box.height > 0 && box.top >= 0 && box.bottom <= limit;
        }, dockTop),
      { message: "one visible first checkbox above the bottom bar" },
    )
    .toBe(true);
  // The tiles choose the status, so the search has no second control for it and keeps the tile's choice.
  await expect(page.locator("[data-listings-search] select")).toHaveCount(0);
  if (width < 600) {
    // Query and measure in one browser task: a live patch detaches the previous list.
    const targets = await page.evaluate(() => {
      const controls = [...document.querySelectorAll("main :is(input, select, button, summary, a)")].filter((el) =>
        el.checkVisibility({ visibilityProperty: true }),
      );
      return {
        picks: controls.filter((el) => el.name === "listingIds").length,
        health: controls.filter((el) => el.matches('[aria-labelledby="health-title"] a')).length,
        short: controls.flatMap((el) => {
          const target = el.type === "checkbox" ? (el.closest("label") ?? el) : el;
          const { width, height } = target.getBoundingClientRect();
          return height < 40 ? [{ label: el.textContent.trim() || el.name || el.tagName, width, height }] : [];
        }),
      };
    });
    assert.deepEqual(targets, { picks: 2, health: 4, short: [] }, "phone controls on the current listings page");
  }
  const settings = page.locator("[data-time-away] details");
  await settings.locator("summary").click();
  await expect(page.getByLabel("Maximum open orders")).toBeVisible();
  await settings.locator("summary").click();
  const bulk = page.locator("form").filter({ has: page.locator('[value="bulk-pause-listings"]') });
  const picks = bulk.locator('[name="listingIds"]');
  await expect(bulk.locator("button")).toHaveCount(3);
  await expect(bulk.getByRole("button")).toHaveCount(0);
  await expect(bulk.getByText("Check listings to pause or withdraw them together.")).toBeVisible();
  // Select all is the script's. Without one it is not drawn, so there is no box that does nothing.
  const all = bulk.getByRole("checkbox", { name: "Select all on this page" });
  await expect(all).toHaveCount(js ? 1 : 0);
  if (js) {
    await all.check();
    await expect(picks.nth(0)).toBeChecked();
    await expect(picks.nth(1)).toBeChecked();
    await expect(bulk.locator("output")).toHaveText("2 selected");
    await picks.nth(1).uncheck();
    assert.equal(await all.evaluate((box) => box.indeterminate), true, "Select all is part checked");
    await picks.nth(1).check();
    await expect(all).toBeChecked();
    await all.uncheck();
    await expect(picks.nth(0)).not.toBeChecked();
    await expect(bulk.getByRole("button")).toHaveCount(0);
  }
  await page.locator('input[value="lst_active"]').check();
  await expect(bulk.getByRole("button")).toHaveCount(3);
  const reset = page.getByRole("button", { name: "Clear selection" });
  await expect(reset).toBeVisible();
  if (width < 600) await checkStickyActions(page, ["Pause selected", "Withdraw selected", "Clear selection"]);
  await reset.click();
  await expect(page.locator('input[value="lst_active"]')).not.toBeChecked();
  await expect(bulk.getByRole("button")).toHaveCount(0);
  if (!js || width === 1280) {
    await first.check();
    await reset.press("Enter");
    await expect(bulk.getByRole("button")).toHaveCount(0);
    await page.keyboard.press("Shift+Tab");
    await expect(bulk.getByRole("link", { name: "Next page" })).toBeFocused();
  }
  await visit(page, "/account/listings?search=Missing");
  await expect(bulk.getByText("No listings match these filters")).toBeVisible();
  await expect(bulk.getByText("No listings yet")).toHaveCount(0);
  await expect(bulk.getByRole("checkbox")).toHaveCount(0);
  await expect(bulk.getByRole("button")).toHaveCount(0);
  const hint = bulk.getByText("Change or clear your filters.", { exact: true });
  await expect(hint).toBeInViewport({ ratio: 1 });
  const box = await hint.boundingBox();
  assert.ok(box.y + box.height <= dockTop, "empty-list guidance above the navigation");
  await capture(page, "listings-empty-match", theme, js);
  await page.getByRole("link", { name: "Clear filters", exact: true }).click();
  await expect(picks).toHaveCount(2);
  await visit(page, "/account/listings?status=paused&search=Base%20Set&offset=300");
  await bulk.getByRole("link", { name: "Back to first page" }).click();
  await expect(page).toHaveURL(/\/account\/listings\?status=paused&search=Base%20Set$/);
  await visit(page, "/account/listings?search=Base%20Set&offset=100");
  await health.getByRole("link", { name: "Paused", exact: true }).click();
  await expect(page).toHaveURL(/\/account\/listings\?status=paused&search=Base%20Set$/);
  await expect(health.getByRole("link", { name: "Paused", exact: true })).toHaveAttribute("aria-current", "page");
  // A search from here keeps the tile's status.
  await page.getByRole("searchbox", { name: "Search by title" }).fill("Charizard");
  await page.locator("[data-listings-search]").getByRole("button", { name: "Search", exact: true }).click();
  await expect(page).toHaveURL(/\/account\/listings\?status=paused&search=Charizard$/);
  await page.goBack();
  await page.goBack();
  await expect(page).toHaveURL(/offset=100/);
  // The link covers its whole tile, so a held press on the count has to open it too. A live redraw can
  // take the tile away under the pointer, so the whole press is tried again.
  await visit(page, "/account/listings?search=Base%20Set");
  const count = health.locator("dd").filter({ hasText: /^\d/ }).nth(2);
  await expect(async () => {
    await count.scrollIntoViewIfNeeded({ timeout: 1000 });
    const box = await count.boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(150);
    await page.mouse.up();
    await expect(page).toHaveURL(/\/account\/listings\?status=paused&search=Base%20Set$/, { timeout: 2000 });
  }).toPass({ timeout: 15_000 });
  await visit(page, "/account/listings?settingsAction=set-order-capacity&maxOpenOrders=9");
  // An action parameter reopens settings. Without a receipt the server's cap still wins.
  await expect(page.getByText("Current cap: 5 open orders")).toBeVisible();
  await page.getByLabel("Maximum open orders").fill("12");
  await page.getByRole("button", { name: "Set capacity" }).click();
  await expect(page).toHaveURL(/settingsAction=set-order-capacity&maxOpenOrders=12/);
  await expect(page.getByLabel("Maximum open orders")).toBeVisible();
  // Time away covers what the seller chooses, and both to start with. What was chosen is on the address.
  const away = page.locator("[data-time-away]");
  const start = away.locator("form").filter({ has: page.getByRole("button", { name: "Start time away" }) });
  await expect(start.getByRole("radio", { name: "Listings and offers you've made" })).toBeChecked();
  await start.getByText("Only offers you've made", { exact: true }).click();
  await expect(start.getByRole("radio", { name: "Only offers you've made" })).toBeChecked();
  if (width < 600) {
    const short = await away
      .locator("input:not([type=hidden]), select, button")
      .evaluateAll((controls) =>
        controls
          .map(
            (control) => (control.type === "radio" ? control.closest("label") : control).getBoundingClientRect().height,
          )
          .filter((height) => height < 40),
      );
    assert.deepEqual(short, [], "time away's controls are at least 40px tall");
  }
  if (js) await capture(page, "time-away", theme);
  if (js && (width === 390 || width === 1280)) await audit(page, away, theme);
  const [reason, day] = await Promise.all(
    ["select", "input[type=date]"].map((control) => start.locator(control).boundingBox()),
  );
  assert.ok(Math.abs(reason.height - day.height) <= 1, `a date is drawn like the select beside it at ${width}`);
  if (width === 1280) assert.ok(Math.abs(reason.y - day.y) <= 1, "the reason and the day share a line");
  await start.getByRole("button", { name: "Start time away" }).click();
  await expect(page).toHaveURL(/availabilityAction=disabled.*&awayScope=offers/);
  for (const [session, note, words] of [
    ["away_offers", "Your offers are hidden", "They come back on Nov 9, 2026"],
    ["away_both", "Your listings and offers are hidden", "You planned to be back on Nov 12, 2026."],
    ["away_planned", "Time away is scheduled", "Hidden from Dec 1, 2026"],
  ]) {
    await account(session);
    await visit(page, "/account/listings");
    await expect(away.locator("summary").filter({ hasText: note })).toBeVisible();
    await expect(away).toContainText(words);
    await expect(away.getByRole("button", { name: "End time away" })).toHaveCount(session === "away_planned" ? 0 : 1);
    if (js) await capture(page, session.replace("away_", "time-away-"), theme);
    if (js && width === 390) await audit(page, away, theme);
  }
  await account("lister");
  if (width < 600) {
    await account("shop_floor");
    await visit(page, imports);
    const dock = page.getByRole("navigation", { name: "Marketplace", exact: true });
    await checkDock(page, workspace, "Inventory");
    if (js && width === 390) await audit(page, dock, theme);
    await expect(dock.getByRole("link", { name: "Shipping" })).toHaveAttribute("href", "/account/sales/shipments");
    await expect(dock.getByRole("link", { name: "Sales", exact: true })).toHaveAttribute("href", "/account/sales");
    await dock.getByRole("link", { name: "Shipping" }).tap();
    await expect(page).toHaveURL(origin + "/account/sales/shipments");
    await checkDock(page, workspace, "Shipping");
    await expect(dock.locator('li[aria-current="location"]')).toHaveCount(0);
    await dock.getByRole("link", { name: "Listings" }).tap();
    await expect(page).toHaveURL(origin + "/account/listings");
    await checkDock(page, workspace, "Listings");
    await expect(search).toBeInViewport({ ratio: 1 });
    await expect(page.locator('[data-shell-header-box="painted"] input[type="search"]')).toBeHidden();
    await expect(page.locator("main a[rel=next]")).toBeVisible();
    if (js) await capture(page, "floor", theme);
    // Switching shells can start a document navigation after the URL changes.
    if (js)
      await page.waitForFunction(
        () => window.__hydratedAt && !document.querySelector("main")?.hasAttribute("aria-busy"),
      );
    await dock.getByRole("link", { name: "Browse", exact: true }).tap();
    await expect(page).toHaveURL(origin + "/search");
    await expect(dock.getByRole("link", { name: /Buy Cart/ })).toBeVisible();
    const cartBadge = dock.locator('[data-badge="checkout.cart-count"]');
    await expect(cartBadge).toBeVisible();
    await expect(cartBadge).toHaveText("2");
    await expect(dock.getByRole("link", { name: "Inventory", exact: true })).toHaveCount(0);
    await expect(page.getByRole("combobox", { name: "Marketplace search" })).toBeVisible();
    if (js) {
      await page.waitForFunction(
        () => window.__hydratedAt && !document.querySelector("main")?.hasAttribute("aria-busy"),
      );
      await page.evaluate(() => navigation.transition?.finished);
      // e2e/support/early-back.ts covers a Back before `load`; this step is about the dock.
      await page.waitForLoadState("load");
    }
    await page.goBack();
    await expect(page).toHaveURL(origin + "/account/listings");
    await expect(search).toBeVisible();
    await checkDock(page, workspace, "Listings");
  }
  await account("shop_floor");
  await largeCatalog(page, width, theme, js);
  if (width < 600) {
    await account("shipper");
    await visit(page, "/account/sales/shipments/shp_full/packing");
    await checkStickyActions(page, ["Finish packing"]);
  }
  // The shipping home with orders to ship, then with batches to finish and one order to fix.
  for (const [name, who] of [
    ["shipping", "shipper"],
    ["shipping-finish", "to_finish"],
  ]) {
    await account(who);
    await visit(page, "/account/sales/shipments");
    const work = page.getByRole("region", { name: "TCGplayer and eBay orders" });
    // The most urgent come first: a shipment with a problem is above the channel orders.
    const problems = page.getByRole("region", { name: /^Problems \(/ });
    if (await problems.count()) {
      await expect(problems.getByRole("heading").first()).toBeInViewport();
      const [first, then] = [await problems.boundingBox(), await work.boundingBox()];
      assert.ok(first.y < then.y, `problems come before the channel orders at ${width}`);
      const more = problems.locator("details > summary").first();
      await expect(more.locator("svg")).toBeVisible();
    } else {
      await expect(work.getByRole("link").first()).toBeInViewport();
    }
    if (js) await audit(page, work, theme);
    await capture(page, name, theme, js);
  }
  await context.close();
  console.log("Seller workbench:", width, theme, js ? "touch and keyboard" : "no script");
}

async function largeCatalog(page, width, theme, js) {
  const health = page.locator('[aria-labelledby="health-title"]');
  await visit(page, "/account/listings?limit=250&offset=199500");
  if (width < 600) await checkDock(page, workspace, "Listings");
  const selection = page.locator("main input[name=listingIds]");
  await expect(selection).toHaveCount(250);
  await expect(page.getByText("Page 799 of 800", { exact: true })).toBeVisible();
  await expect(page.getByText("160,000", { exact: true })).toBeVisible();
  const figures = health.locator("dd:visible");
  const clipped = await figures.evaluateAll((nodes) =>
    nodes
      .filter(
        (el) =>
          el.scrollWidth > el.clientWidth + 1 ||
          (/^\d+$/.test(el.textContent) && el.clientHeight > 2 * parseFloat(getComputedStyle(el).fontSize)),
      )
      .map((el) => el.textContent),
  );
  assert.deepEqual(clipped, [], "large counts fit in full without wrapping");
  if (js && width >= 768) await capture(page, "floor", theme);
  const last = page.locator('main a[href="/account/listings/shop_199749"]');
  await last.focus();
  await expect(last).toBeFocused();
  await last.click({ trial: true });
  await expect(last).toBeInViewport({ ratio: 1 });
  const next = page.locator("main a[rel=next]");
  await expect(next).toHaveAttribute("href", /limit=250&offset=199750/);
  await next.click();
  await expect(page.getByText("Page 800 of 800", { exact: true })).toBeVisible();
  if (width < 600) await checkDock(page, workspace, "Listings");
  await expect(selection.first()).toHaveValue("shop_199750");
  await expect(selection.last()).toHaveValue("shop_199999");
  await expect(next).toHaveCount(0);
  await expect(page.locator("main a[rel=prev]")).toHaveAttribute("href", /limit=250&offset=199500/);
  console.log(
    "250-row seller page:",
    width,
    theme,
    js ? "script" : "no script",
    await page.evaluate(() => {
      const load = performance.getEntriesByType("navigation")[0];
      return { encodedDocumentBytes: load.encodedBodySize, domReadyMs: Math.round(load.domContentLoadedEventEnd) };
    }),
  );
}

// Buying labels, printing them with their packing slips and the pick list, at a phone's width and
// a desk's.
function labelScreens(width) {
  if (width !== 390 && width !== 1280) return [];
  const batch = (end) => `batch=123e4567-e89b-42d3-a456-426614174${end}`;
  return [
    ["labels", "shipper", sales + "/postage"],
    ["labels-review", "shipper", sales + "/postage"],
    ["labels-settings", "shipper", sales + "/postage/settings"],
    ["labels-bought", "shipper", `${sales}/postage?${batch("000")}`],
    ["labels-print", "shipper", `${sales}/postage/documents?${batch("555")}`],
    ["labels-void", "shipper", `${sales}/postage/documents?${batch("666")}`],
    ["labels-shipped", "shipper", `${sales}/postage/documents?${batch("333")}`],
    ["pick-list", "shipper", sales + "/pick-list"],
  ];
}

// The screens whose status or next step sits in a raised panel: text reads in both themes, and
// nothing in a bordered panel touches its border.
async function panels(width, theme) {
  const context = await browser.newContext({
    baseURL: origin,
    timezoneId: readerZone,
    viewport: { width, height: width < 600 ? 844 : 920 },
    colorScheme: theme,
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    const picture = fixturePicture(url);
    return picture ? route.fulfill(picture) : route.abort();
  });
  const page = await context.newPage();
  for (const [name, session, path, heading] of [
    ["payment", "payer", "/account/payments/pay_1"],
    ["pricing-health", "pricer", "/account/desk/pricing-health"],
    ["pricing-health-checking", "pricer", "/account/desk/pricing-health?policyId=rpp_busy"],
    ["repricing", "pricer", "/account/desk/repricing"],
    ["repricing-create", "pricer", "/account/desk/repricing?create=1"],
    [
      "repricing-categories",
      "pricer",
      "/account/desk/repricing?create=1&scope=catalog-filter&categories=cat-1&categories=cat-8&categories=cat-9",
      "Magic: The Gathering Singles",
    ],
    [
      "repricing-categories-unread",
      "pricer_unplaced",
      "/account/desk/repricing?create=1&scope=catalog-filter&categories=cat-1",
      "We couldn't load which game each category is in. Reload this page before you choose between categories with the same name.",
    ],
    ["repricing-policy", "pricer", "/account/desk/repricing/pol_1"],
    ["repricing-activity", "pricer", "/account/desk/repricing/pol_1", "Charizard ex"],
    ["repricing-last-sold", "pricer", "/account/desk/repricing/pol_1?after=lst_unsold", "$90.00 on Oct 28, 2026"],
    ["repricing-suggestions", "pricer", "/account/repricing"],
    ["repricing-file", "lister", "/account/bulk-reprice"],
    ["repricing-file-done", "lister", "/account/bulk-reprice?jobId=job_done"],
    ["import-check", "seller", imports + "/imb_check"],
    ["unlisted", "unlisted_ready", unlisted],
    ["unlisted-done", "unlisted_done", unlisted],
    ["unlisted-banner", "unlisted_new", "/account/inventory"],
    ["inventory-empty", "stock_empty", "/account/inventory"],
    ["inventory-retired", "seller", "/account/inventory?choose=cat_retired", "Withdrawn Promo"],
    ["sales", "merchant", "/account/sales"],
    ["sales-empty", "first_sale_channels", "/account/sales"],
    ["purchases", "shopper", "/account/purchases"],
    ["purchase-due", "shopper", "/account/purchases/ord_open"],
    ["purchase-due-total", "shopper", "/account/purchases/ord_open", "Order summary"],
    ["purchase-paid", "shopper", "/account/purchases/ord_paid"],
    ["purchase-part", "shopper", "/account/purchases/ord_part"],
    ["purchase-arrived", "shopper", "/account/purchases/ord_arrived"],
    ["support-case", "case_seller", "/account/support/sup_1"],
    ["sale-waiting", "merchant", "/account/sales/ord_open"],
    ["sale-sold", "merchant", "/account/sales/ord_sold"],
    ["sale-waiting-money", "merchant", "/account/sales/ord_open", "What you’ll be paid"],
    ["sale-sold-money", "merchant", "/account/sales/ord_sold", "What you’re paid"],
    ["channels", "channeler", "/account/channels"],
    ["channel-sync", "channeler", "/account/channels/publication/conn_active"],
    ["channel-sync-new", "channeler", "/account/channels/publication/conn_new"],
    ["channel-sync-held", "channeler", "/account/channels/conn_held_basis"],
    ["sync-download", "channeler", "/account/channels/conn_active", "Manual TCGplayer sync"],
    ["sync-uploading", "channeler", "/account/channels/conn_uploading", "Manual TCGplayer sync"],
    ["sync-confirming", "channeler", "/account/channels/conn_confirming", "Manual TCGplayer sync"],
    ["sync-pausing", "channeler", "/account/channels/conn_recovery", "Manual TCGplayer sync"],
    ["sync-paused", "channeler", "/account/channels/conn_left_paused", "Manual TCGplayer sync"],
    ["sync-returning", "channeler", "/account/channels/conn_returning", "Manual TCGplayer sync"],
    ["desk", "banker", "/account/desk"],
    ["desk-empty", "empty_shop", "/account/desk"],
    ["desk-earnings", "earner", "/account/desk", "At a glance"],
    ["desk-error", "lookout", "/account/desk"],
    ["money", "banker", "/account/desk/money"],
    ["money-reader", "payout_reader", "/account/desk/money"],
    ["money-incomplete", "busy_banker", "/account/desk/money"],
    ["money-correction", "banker", "/account/desk/money?drawer=wallet-adjustment&entity=WADJ-4"],
    ["payout-moving", "banker", "/account/desk/payouts/pyo_moving"],
    ["payout-failed", "banker", "/account/desk/payouts/pyo_failed"],
    ["payout-paid", "banker", "/account/desk/payouts/pyo_paid"],
    ["payout-account", "setter", "/account/desk/settings"],
    ["payout-account-held", "restricted_setter", "/account/desk/settings"],
    ["payout-account-ready", "banker", "/account/desk/settings"],
    ["pricing-verdict", "pricer", "/account/desk/pricing-health"],
    ["pricing-goals", "pricer", "/account/desk/pricing-health", "Compare pricing goals"],
    ["pricing-grades", "pricer", "/account/desk/pricing-health", "How accurate the forecasts are"],
    ["inventory", "seller", "/account/inventory"],
    ["inventory-item", "seller", item],
    ["sell-list", "trader", "/account/sell-list"],
    ["shipping-queue", "shipper", sales, "Needs a label (2)"],
    ["shipments", "shipper", "/account/shipments"],
    ["shipment-bought", "shipper", "/account/shipments/shp_done"],
    ["shipment-pack", "shipper", sales + "/shp_wait"],
    ["shipment-label", "shipper", sales + "/shp_parcel"],
    ["shipment-letter", "shipper", sales + "/shp_lbl"],
    ["shipment-ready", "shipper", sales + "/shp_rtd"],
    ["shipment-problem", "shipper", sales + "/shp_ex"],
    ["shipment-sold", "shipper", sales + "/shp_done"],
    ...labelScreens(width),
    ["sell-list-photos", "lister", "/account/sell-list", "A photo of the front"],
    ["create", "lister", "/account/listings/new"],
    ["create-retired", "lister", "/account/listings/new?catalogItemId=cat_retired", "Withdrawn Promo"],
    ["create-photos", "lister", create + "inv_bare", "Photos needed"],
    ["create-stock", "lister", create + "inv_card"],
    ["create-stock-photos", "lister", create + "inv_card", "Photos are optional"],
    ["create-options", "lister", "/account/listings/new?choose=cat_slab"],
    ["create-price", "lister", create + "inv_etb&priceAmount=45.00&preview=1", "Create and publish"],
    ["listing", "lister", "/account/listings/lst_active"],
    ["listing-draft", "lister", "/account/listings/lst_draft"],
    ["listing-photos", "lister", "/account/listings/lst_draft", "Photos"],
    [
      "listing-no-photos",
      "lister",
      "/account/listings/lst_bare",
      "This is the catalog's picture, not a photo of your item.",
    ],
    ["listing-optional-photos", "lister", "/account/listings/lst_bare", "Photos are optional"],
    ["listing-unpriced", "lister", "/account/listings/lst_unpriced"],
    ["listing-paused", "lister", "/account/listings/lst_paused"],
    ["listing-paused-stock", "lister", "/account/listings/lst_paused_stock"],
    ["listing-paused-channel", "lister", "/account/listings/lst_paused_channel"],
    ["listing-sold-seller", "lister", "/account/listings/lst_paused_sold_seller"],
    ["listing-sold-channel", "lister", "/account/listings/lst_paused_sold_channel"],
    ["listing-sold-prices", "lister", "/account/listings/lst_paused_sold_prices"],
    [
      "listings-sold-seller",
      "lister",
      "/account/listings?search=SoldSeller",
      "It was paused as well. Set a new quantity, then publish it.",
    ],
    [
      "listings-sold-channel",
      "lister",
      "/account/listings?search=SoldChannel",
      "We also paused it so it can't sell twice. A new quantity alone won't put it back on sale.",
    ],
    [
      "listings-sold-prices",
      "lister",
      "/account/listings?search=SoldPrices",
      "Its repricing policy also had no prices. After you set a new quantity, it waits for them.",
    ],
    ["listing-withdrawn", "lister", "/account/listings/lst_withdrawn"],
    ["listing-reader", "lookout", "/account/listings/lst_active"],
  ]) {
    await context.addCookies([
      { name: "chase_sets_session", value: session, url: origin },
      { name: "chase_sets_color_mode", value: theme, url: origin },
    ]);
    await visit(page, path);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const touching = await page.locator("main [data-surface-role]").evaluateAll((panels) =>
      panels
        .filter((panel) => panel.checkVisibility() && getComputedStyle(panel).borderLeftWidth !== "0px")
        .filter((panel) => {
          const edge = panel.getBoundingClientRect();
          return Array.from(panel.children, (child) => child.getBoundingClientRect()).some(
            (box) => box.width && (box.left - edge.left < 8 || edge.right - box.right < 8 || box.top - edge.top < 8),
          );
        })
        .map((panel) => panel.dataset.surfaceRole),
    );
    assert.deepEqual(touching, [], `${name} panels inset their contents at ${width}`);
    const cut = await page
      .locator("main table")
      .evaluateAll((tables) => tables.filter((t) => t.offsetWidth > t.parentElement.clientWidth + 1).length);
    assert.equal(cut, 0, `${name} tables fit their box at ${width}`);
    if (width >= 768) {
      const apart = await page.locator("[data-search-row-slot]").evaluate((search) => {
        const middle = (box) => box.top + box.height / 2;
        return middle(search.getBoundingClientRect()) - middle(search.nextElementSibling.getBoundingClientRect());
      });
      assert.ok(Math.abs(apart) < 8, `the search and account share a row on ${name} at ${width}: ${apart}`);
    }
    if (name === "labels-review") {
      await page.getByRole("button", { name: "Review labels", exact: true }).click();
      for (const title of ["Package weights", "Show each package and choose how it ships"]) {
        const summary = page.locator("summary").filter({ hasText: title });
        const fold = page.locator("details").filter({ has: summary });
        if (!(await fold.evaluate((details) => details.open))) await summary.click();
        await expect(fold.getByRole("button", { name: "Update total", exact: true })).toBeVisible();
      }
      assert.equal(await unitBoxes(page).count(), 2, "a weight for each package");
      await page.locator("summary").filter({ hasText: "Show each package" }).scrollIntoViewIfNeeded();
      await capture(page, "labels-packages", theme);
    }
    if (name === "purchase-due") await expect(page.locator("main")).toContainText("Pay by Oct 25, 2026, 10:10 AM CDT");
    if (name === "support-case") await expect(page.locator("main")).toContainText("Dec 31, 2098, 6:00 PM CST");
    if (name === "shipping-queue") await namedShipments(page);
    if (name === "labels-settings") {
      assert.ok((await unitBoxes(page).count()) > 0, "the settings' weights");
      const fills = await page.locator("main form").evaluate((form) => {
        const fill = (node) => getComputedStyle(node).backgroundColor;
        return {
          plain: fill(form.querySelector("select")),
          boxes: Array.from(form.querySelectorAll('[class*="unit-box"]'), fill),
        };
      });
      assert.ok(
        fills.boxes.every((box) => box === fills.plain),
        `a field with a unit is filled like the fields beside it: ${JSON.stringify(fills)}`,
      );
    }
    const spill = await unitBoxes(page).evaluateAll(
      (fields) =>
        fields.filter((field) => {
          const inner = field.getBoundingClientRect();
          const box = field.parentElement.getBoundingClientRect();
          return field.checkVisibility() && (inner.top < box.top + 0.5 || inner.bottom > box.bottom - 0.5);
        }).length,
    );
    assert.equal(spill, 0, `${name} fields stay inside the box they share with their unit at ${width}`);
    if (name === "shipment-ready") await foldedAction(page);
    if (name === "shipment-label") await foldedAddress(page);
    if (name === "sync-download") await evenSteps(page, width);
    if (name === "listing") await foldedChange(page);
    if (name === "create") await stockChoices(page);
    if (name === "sell-list-photos") await openAround(page.locator('input[name="listingPhoto"]').first());
    // An open dialog covers the rest of the page: once it has faded in, it is what there is to read and press.
    const dialog = page.locator("dialog:modal");
    if (name === "money-correction") await dialog.waitFor();
    const region = (await dialog.count()) > 0 ? dialog : page.locator("main");
    if (region === dialog)
      await dialog.evaluate((el) =>
        Promise.allSettled(el.getAnimations({ subtree: true }).map((change) => change.finished)),
      );
    await audit(page, region, theme);
    if (heading) {
      const target = page
        .getByRole("heading", { name: heading })
        .or(page.getByText(heading, { exact: true }))
        .first();
      await target.evaluate((node) => {
        node.style.scrollMarginTop = "9rem";
        node.scrollIntoView({ block: "start", behavior: "instant" });
      });
    }
    await capture(page, name, theme);
    if (width >= 1024) {
      const faint = await unreadableWhenHovered(page, region);
      assert.deepEqual(faint, [], `${name} buttons read while a pointer is over them`);
    }
  }
  await context.close();
}

// The manual sync's steps are one row, or one step a line: never two on one line and one on the next.
async function evenSteps(page, width) {
  const steps = await page
    .getByRole("navigation", { name: "Manual sync steps" })
    .getByRole("listitem")
    .evaluateAll((items) =>
      items.map((item) => item.getBoundingClientRect()).map(({ x, y }) => [Math.round(x), Math.round(y)]),
    );
  assert.equal(steps.length, 4, "the manual sync's steps");
  const [across, down] = [0, 1].map((axis) => new Set(steps.map((at) => at[axis])).size);
  assert.ok(
    (across === 4 && down === 1) || (across === 1 && down === 4),
    `the manual sync's steps wrap unevenly at ${width}: ${JSON.stringify(steps)}`,
  );
}

// What a sale ended as, and the selling pages around it, on a phone and a desktop.
async function afterSale(width, theme) {
  const context = await browser.newContext({
    baseURL: origin,
    timezoneId: readerZone,
    viewport: { width, height: width < 600 ? 844 : 920 },
    colorScheme: theme,
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  const page = await context.newPage();
  const review = "/checkout/sell/session/chk_one?readinessSnapshotId=srs_1&readinessSourceRevision=rev_7";
  for (const [name, session, path, checked, words] of [
    ["sale-review", "trader", review, true],
    ["sale-confirmed", "trader", "/checkout/sell/session/chk_done/confirmation", true],
    ["sale-confirmed-listed", "trader", "/checkout/sell/session/chk_listed/confirmation", true],
    ["sale-confirmed-kept", "trader", "/checkout/sell/session/chk_kept/confirmation", true],
    ["desk-offers", "trader", "/account/desk/offers", true],
    ["offer-matches", "trader", "/account/offers/matches"],
    ["offer-match", "trader", "/account/offers/matches/off_ready"],
    ["desk-offers-limit", "trader_full", "/account/desk/offers", true],
    ["sell-list-limit", "trader_full", "/account/sell-list", true],
    ["offer-matches-limit", "trader_full", "/account/offers/matches", true],
    ["offer-match-limit", "trader_full", "/account/offers/matches/off_ready", true],
    ["item-cheapest-full", "shopper", "/items/cheapest-full", true, "Best available listing"],
    ["item-all-full", "shopper", "/items/all-full", true, "Buy this product"],
    ["repricing-reasons", "pricer", "/account/desk/repricing/pol_7", true, "Price kept: no starting price"],
    // Channels has the change and its read does not yet, so the page reads itself again until it does.
    ["sync-saved", "channeler", "/account/channels/publication/conn_active?version=4&until=99999999999"],
    ["turnaround", "seller", "/account/desk/turnaround"],
  ]) {
    await context.addCookies([
      { name: "chase_sets_session", value: session, url: origin },
      { name: "chase_sets_color_mode", value: theme, url: origin },
    ]);
    await visit(page, path);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    if (checked) await audit(page, page.locator("main"), theme);
    if (words) {
      const said = page.getByText(words, { exact: true }).locator("visible=true").first();
      await said.evaluate((node) => node.scrollIntoView({ block: "center", behavior: "instant" }));
    }
    await capture(page, name, theme);
  }
  await context.close();
}

// The top bar keeps each name on one line for a buyer, a seller with several sections and a
// visitor, at every width it is laid out for.
async function topBar() {
  for (const width of [320, 390, 768, 1024, 1280]) {
    const context = await browser.newContext({
      baseURL: origin,
      timezoneId: readerZone,
      viewport: { width, height: width < 600 ? 844 : 920 },
      colorScheme: "light",
      serviceWorkers: "block",
    });
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    const page = await context.newPage();
    for (const [who, session, path] of [
      ["buyer", "shopper", "/account/purchases"],
      ["seller", "earner", "/account/sales"],
      ["visitor", null, "/items/charizard"],
    ]) {
      await context.clearCookies();
      await context.addCookies([
        ...(session ? [{ name: "chase_sets_session", value: session, url: origin }] : []),
        { name: "chase_sets_color_mode", value: "light", url: origin },
      ]);
      await visit(page, path);
      const broken = await page.locator('[data-shell-header-box="painted"]').evaluate((bar) => {
        const names = [];
        for (const control of bar.querySelectorAll("a, summary, button")) {
          if (!control.checkVisibility()) continue;
          const walker = document.createTreeWalker(control, NodeFilter.SHOW_TEXT);
          for (let text = walker.nextNode(); text; text = walker.nextNode()) {
            if (!text.data.trim()) continue;
            const range = document.createRange();
            range.selectNodeContents(text);
            const tops = Array.from(range.getClientRects(), (box) => box.top);
            if (Math.max(...tops) - Math.min(...tops) > 4) names.push(text.data.trim());
          }
        }
        return names;
      });
      assert.deepEqual(broken, [], `the top bar keeps each name on one line for a ${who} at ${width}`);
      await capture(page, "top-bar-" + who, "light");
    }
    await context.close();
  }
}

// Everything in stock goes on sale from one tap on a phone, and Enter in a price only saves it.
async function sellStock(js) {
  const context = await browser.newContext({
    baseURL: origin,
    timezoneId: readerZone,
    viewport: { width: 390, height: 844 },
    javaScriptEnabled: js,
    hasTouch: true,
    serviceWorkers: "block",
  });
  const page = await context.newPage();
  await context.addCookies([{ name: "chase_sets_session", value: "unlisted_ready", url: origin }]);
  const intents = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === unlisted) {
      intents.push(new URLSearchParams(request.postData()).get("intent"));
    }
  });
  await page.goto("/account/inventory");
  await page.getByRole("link", { name: "Review prices" }).tap();
  await expect(page).toHaveURL(unlisted);
  const list = page.getByRole("button", { name: "Put 298 items on sale", exact: true });
  await page.waitForLoadState();
  await page.evaluate(() => document.fonts.ready);
  await expect(list).toBeInViewport({ ratio: 1 });
  const dock = await page.getByRole("navigation", { name: "Marketplace", exact: true }).boundingBox();
  const box = await list.boundingBox();
  assert.ok(
    Math.round(box.height) >= 44 && box.y + box.height <= dock.y,
    `One tap puts everything on sale, without scrolling: ${JSON.stringify({ js, box, dock })}`,
  );
  assert.deepEqual(intents, [], "Opening the page lists nothing");

  const price = page.getByRole("textbox", { name: "Price for Card 0", exact: true });
  await price.fill("5.25");
  await price.press("Enter");
  await expect(page.getByText("Prices saved.", { exact: true })).toBeVisible();
  assert.deepEqual(intents, ["save"], "Enter in a price saves it and lists nothing");

  await page.getByRole("textbox", { name: "Price for Card 1", exact: true }).fill("five");
  await page.getByRole("button", { name: "Save prices", exact: true }).tap();
  const wrong = page.getByRole("textbox", { name: "Price for Card 1", exact: true });
  await expect(page.getByText("Some prices need fixing. Nothing was saved.", { exact: true })).toBeVisible();
  await expect(wrong).toHaveValue("five");
  await expect(wrong).toHaveAttribute("aria-invalid", "true");
  await wrong.fill("4.50");
  // It comes back to the same address, so only a form that is not this one shows that it has arrived.
  await wrong.evaluate((field) => field.form.setAttribute("data-left", ""));
  await list.tap();
  await expect.poll(() => intents.at(-1)).toBe("confirm");
  await expect(page.locator("form[data-left]")).toHaveCount(0);
  await expect(list).toBeVisible();
  await page.waitForLoadState();
  await expect(page).toHaveURL(unlisted);

  // Listing begins elsewhere while a price is typed, and saving it gets no answer.
  await context.addCookies([{ name: "chase_sets_color_mode", value: "light", url: origin }]);
  await page.goto(unlisted);
  await price.fill("5.25");
  await context.addCookies([{ name: "chase_sets_session", value: "unlisted_lost_listing", url: origin }]);
  await page.getByRole("button", { name: "Save prices", exact: true }).tap();
  await expect(page.getByRole("heading", { name: "We couldn’t confirm 1 price you changed" })).toBeVisible();
  await expect(page.getByText("$5.25", { exact: true })).toBeVisible();
  await page.waitForLoadState();
  if (js) await audit(page, page.locator("main"), "light");
  await capture(page, "unlisted-late", "light", js);
  await context.close();
}

// Browse has its own search, so the bar hides the shared one. The account and cart then stay beside
// the brand or the sections instead of taking a row by themselves.
async function catalogBar() {
  for (const width of [768, 1024]) {
    const context = await browser.newContext({
      baseURL: origin,
      timezoneId: readerZone,
      viewport: { width, height: 920 },
      colorScheme: "light",
      serviceWorkers: "block",
    });
    await context.route("**/*", (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    );
    const page = await context.newPage();
    for (const session of ["shopper", "seller", "banker"]) {
      await context.addCookies([
        { name: "chase_sets_session", value: session, url: origin },
        { name: "chase_sets_color_mode", value: "light", url: origin },
      ]);
      await visit(page, "/search?q=pika");
      const search = page.locator("[data-search-row-slot]");
      await expect(search).toBeHidden();
      const beside = await search.evaluate((slot) => {
        const ends = slot.nextElementSibling.getBoundingClientRect();
        const middle = ends.top + ends.height / 2;
        const tools = slot.parentElement;
        return Array.from(tools.parentElement.children)
          .filter((peer) => peer !== tools && peer.getBoundingClientRect().width)
          .some((peer) => {
            const box = peer.getBoundingClientRect();
            return Math.abs(box.top + box.height / 2 - middle) < 8;
          });
      });
      assert.ok(beside, `the account shares a row on Browse for ${session} at ${width}`);
      await capture(page, "browse-bar-" + session, "light");
    }
    await context.close();
  }
}

// Cancelling asks first, in words and in forced colors. Keeping the order sends nothing.
async function cancelOrder(width, theme, forcedColors) {
  const context = await browser.newContext({
    baseURL: origin,
    timezoneId: readerZone,
    viewport: { width, height: width < 600 ? 844 : 920 },
    colorScheme: theme,
    forcedColors,
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  const page = await context.newPage();
  const writes = [];
  page.on("request", (request) => {
    if (request.method() === "POST") writes.push(request.url());
  });
  for (const [name, session, path, action, title, keep] of [
    ["purchase", "shopper", "/account/purchases/ord_paid", "Cancel purchase", "Cancel this purchase?", "Keep purchase"],
    ["sale", "merchant", "/account/sales/ord_open", "Cancel sale", "Cancel this sale?", "Keep sale"],
  ]) {
    await context.addCookies([
      { name: "chase_sets_session", value: session, url: origin },
      { name: "chase_sets_color_mode", value: theme, url: origin },
    ]);
    await visit(page, path);
    await audit(page, page.locator("main"), theme);
    await capture(page, name + "-page", theme);
    const ask = page.getByRole("button", { name: action, exact: true });
    await ask.click();
    const dialog = page.getByRole("dialog", { name: title });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: action, exact: true })).toBeVisible();
    // The dialog fades in. Its text is judged once it has, not part way through.
    await dialog.evaluate((box) =>
      Promise.allSettled(box.getAnimations({ subtree: true }).map((fade) => fade.finished)),
    );
    await audit(page, dialog, theme);
    await capture(page, name + "-cancel", theme);
    await dialog.getByRole("button", { name: keep, exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(ask).toBeFocused();
  }
  assert.deepEqual(writes, [], "asking to cancel sends nothing");
  await context.close();
}

// Each shipment is named by what is in it, all of a long name shows inside its card, and a group of
// two or more starts with the one paid first.
async function namedShipments(page) {
  const group = page.getByRole("region", { name: "Needs a label (2)" });
  await expect(group.getByText("Oldest first", { exact: true })).toBeVisible();
  const names = group.getByRole("heading", { level: 3 });
  await expect(names).toHaveText([/Promotional Card \+2 more$/, "Romance Dawn Booster Box"]);
  await expect(group.getByText(/^Paid .+ · Shipment SHP-/)).toHaveCount(2);
  const cut = await page.locator("main li h3").evaluateAll((all) =>
    all
      .filter((node) => {
        const card = node.closest("li").getBoundingClientRect();
        const box = node.getBoundingClientRect();
        return node.scrollWidth > node.clientWidth + 1 || box.left < card.left || box.right > card.right;
      })
      .map((node) => node.textContent),
  );
  assert.deepEqual(cut, [], "a shipment's name fits its card");
}

// An action besides the next one is folded until it is wanted, and opening one folds the other.
async function foldedAction(page) {
  const report = page.locator('details[data-action="raise-exception"]');
  const send = page.getByRole("button", { name: "Report a problem", exact: true });
  await expect(send).toBeHidden();
  await page.locator('details[data-action="void-label"] > summary').click();
  await report.locator("summary").click();
  await expect(send).toBeVisible();
  await expect(page.getByRole("button", { name: "Void label", exact: true })).toBeHidden();
}

// Opens every fold around a control, outermost first, as a person would.
async function openAround(control) {
  const closed = control.locator("xpath=ancestor::details[not(@open)]");
  while (await closed.count()) await closed.first().locator("> summary").click();
  await expect(control).toBeVisible();
}

// What a listing says now is on its folded forms, and the button that saves is there once one opens.
async function foldedChange(page) {
  const change = page.locator("details").filter({ hasText: "Change quantity" });
  const save = page.getByRole("button", { name: "Save quantity", exact: true });
  await expect(save).toBeHidden();
  await change.locator("summary").click();
  await expect(save).toBeVisible();
}

// Choosing stock, then going back to none, redraws the form around the select without hiding it.
async function stockChoices(page) {
  const stock = page.locator('select[name="inventoryItemId"]');
  await openAround(stock);
  for (const [value, says] of [
    ["inv_etb", "Selling from your stock"],
    ["", null],
  ]) {
    await stock.selectOption(value);
    if (says) await expect(page.getByText(says, { exact: true })).toBeVisible();
    else await expect(page.locator("#notice-message")).toBeEmpty();
    await expect(stock).toBeVisible();
    await expect(stock).toHaveValue(value);
  }
}

// A complete address is one line. One that loses a required field cannot fold out of sight.
async function foldedAddress(page) {
  const group = page.locator("details").filter({ has: page.locator('input[name="recipient_city"]') });
  const summary = group.locator("summary");
  const city = group.locator('input[name="recipient_city"]');
  await expect(summary).toContainText("2 Buyer Road");
  await expect(city).toBeHidden();
  await summary.click();
  await city.fill("");
  await summary.click();
  await expect(city).toBeVisible();
  await expect(summary.getByText("Some details are missing", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Buy USPS label", exact: true }).click();
  await expect(city).toBeFocused();
  await city.fill("Denver");
  await expect(summary.getByText("Some details are missing", { exact: true })).toBeHidden();
}

// Create listing shows the product it will list: the seller's stock as it is, or an item whose options
// they choose. What it has not shown yet is not listed.
async function listingProduct(width, theme, js) {
  const context = await browser.newContext({
    baseURL: origin,
    timezoneId: readerZone,
    viewport: { width, height: 844 },
    colorScheme: theme,
    javaScriptEnabled: js,
    serviceWorkers: "block",
  });
  await context.addCookies([
    { name: "chase_sets_session", value: "lister", url: origin },
    { name: "chase_sets_color_mode", value: theme, url: origin },
  ]);
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(String(error)));
  const main = page.getByRole("main");
  const facts = main.locator("dl");
  const stock = page.locator('select[name="inventoryItemId"]');
  const option = (name) => main.getByRole("combobox", { name, exact: true });
  const save = main.getByRole("button", { name: "Save as draft", exact: true });
  const choose = async (name, value) => {
    const drawn = page.waitForResponse((answer) => answer.url().includes("=" + value));
    await option(name).selectOption(value);
    if (js) return drawn;
    await main.locator("p").getByRole("button", { name: "Update options", exact: true }).first().click();
    await drawn;
    await page.waitForURL((at) => Array.from(at.searchParams.values()).includes(value));
  };
  const sellFrom = async (value) => {
    await stock.selectOption(value);
    if (js) return;
    await main.getByRole("button", { name: "Use this inventory", exact: true }).click();
    await page.waitForURL((at) => at.searchParams.get("inventoryItemId") === value);
  };

  await visit(page, create + "inv_card");
  await expect(facts).toHaveText(/Form\s*Raw\s*Condition\s*Near Mint/);
  await expect(option("Form")).toHaveCount(0);
  await main.getByRole("button", { name: "Choose another item", exact: true }).click();
  await expect(main.locator("input[data-find]")).toBeVisible();
  await expect(facts).toHaveCount(0);
  await expect(stock).toHaveValue("");

  // A page opened before the form said which stock it showed, its stock changed since where no script
  // redraws it: the stock is shown, and pressing again lists it.
  const check = "Nothing was saved. Check that this is what you want to sell, then try again.";
  await visit(page, create + "inv_card&priceAmount=45.00");
  await main.locator('input[name="stockShown"]').evaluate((field) => field.remove());
  if (!js) await stock.selectOption("inv_etb");
  await save.click();
  await expect(main.getByText(check, { exact: true })).toBeVisible();
  await expect(main.locator('input[name="stockShown"]')).toHaveValue(js ? "inv_card" : "inv_etb");
  await expect(stock).toHaveValue(js ? "inv_card" : "inv_etb");
  await save.click();
  await expect(page).toHaveURL(/\/account\/listings\/lst_/);

  await visit(page, "/account/listings/new?choose=cat_slab");
  await expect(option("Form")).toHaveValue("");
  await page.locator('input[name="priceAmount"]').fill("45.00");
  // The browser stops the form at the first choice still to make.
  await save.click();
  await expect(option("Form")).toBeFocused();
  await choose("Form", "slab");
  await choose("Grade", "mint");
  await expect(option("Grading Company")).toHaveValue("");
  // Past the browser's own check, the page names what is missing and keeps the rest.
  await main.locator("form").evaluate((form) => (form.noValidate = true));
  await save.click();
  await expect(main.getByText("Choose the Grading Company.", { exact: true })).toBeVisible();
  await expect(option("Grading Company")).toHaveAttribute("aria-invalid", "true");
  await expect(option("Grade")).toHaveValue("mint");
  if (js) await audit(page, main, theme);
  await capture(page, "create-options-missing", theme, js);
  await choose("Grading Company", "psa");

  // Stock chosen is shown before it is listed: at once with the script, else when the form is sent.
  await openAround(stock);
  await stock.selectOption("inv_card");
  if (!js) {
    await save.click();
    await expect(main.getByText(check, { exact: true })).toBeVisible();
    await capture(page, "create-stock-changed", theme, js);
  }
  await expect(facts).toHaveText(/Form\s*Raw\s*Condition\s*Near Mint/);
  await expect(option("Form")).toHaveCount(0);
  await expect(page.locator('input[name="priceAmount"]')).toHaveValue("45.00");
  // Left again, the item chosen before it is back with its options.
  await sellFrom("");
  await expect(option("Grade")).toHaveValue("mint");
  await sellFrom("inv_card");
  await expect(facts).toBeVisible();
  await save.click();
  await expect(page).toHaveURL(/\/account\/listings\/lst_/);
  await context.close();
}

// Rows below the fold are skipped until they are scrolled near. Their controls must arrive in their
// own colors, not fade in from the browser's default link color.
async function steadyRows() {
  const page = await browser.newPage({
    baseURL: origin,
    timezoneId: readerZone,
    viewport: { width: 390, height: 500 },
    serviceWorkers: "block",
  });
  await page.context().addCookies([{ name: "chase_sets_session", value: "seller", url: origin }]);
  await visit(page, imports);
  // Each batch's link reads "Open" and is named after its batch.
  const skipped = page.getByRole("main").getByRole("link", { name: /^Open / });
  const drawn = () =>
    skipped.evaluateAll((all) => all.filter((el) => el.checkVisibility({ contentVisibilityAuto: true })).length);
  const before = await drawn();
  assert.ok(before < (await skipped.count()), "some rows start out of view and undrawn");
  await page.evaluate(() => {
    window.faded = [];
    addEventListener("transitionrun", (event) => {
      if (event.propertyName.endsWith("color")) window.faded.push(event.target.textContent.trim());
    });
  });
  await page.mouse.move(1, 250);
  await expect(async () => {
    await page.mouse.wheel(0, 300);
    assert.ok((await drawn()) > before, "scrolling draws a skipped row");
  }).toPass({ intervals: [50], timeout: 10_000 });
  for (let turn = 0; turn < 10; turn++) {
    await page.mouse.wheel(0, 300);
    await page.waitForTimeout(50);
  }
  assert.deepEqual(await page.evaluate(() => window.faded), [], "a row scrolled into view keeps its colors");
  await page.close();
}

// A stack of cards is counted in from one page: with or without a script, by touch or by keyboard.
async function intake(width, theme, js) {
  const context = await browser.newContext({
    baseURL: origin,
    timezoneId: readerZone,
    viewport: { width, height: width < 600 ? 844 : 920 },
    colorScheme: theme,
    javaScriptEnabled: js,
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  await context.addCookies([
    { name: "chase_sets_session", value: "intake_two", url: origin },
    { name: "chase_sets_color_mode", value: theme, url: origin },
  ]);
  const page = await context.newPage();
  await visit(page, "/account/inventory/add");
  const main = page.locator("main");
  const search = main.getByRole("searchbox");
  await search.fill("time");
  await search.press("Enter");
  const counts = main.getByRole("textbox", { name: /^Copies of / });
  await expect(counts).toHaveCount(49);
  await expect(counts.first()).toHaveValue("");
  await main.getByLabel("Add them to").selectOption({ label: "Main shelf" });

  await counts.nth(0).fill("4");
  await counts.nth(0).press("Enter");
  if (js) {
    await expect(counts.nth(1)).toBeFocused();
    await counts.nth(1).pressSequentially("2");
    await counts.nth(1).press("Enter");
    await expect(counts.nth(2)).toBeFocused();
  }
  // Without a script Enter searches again, which adds nothing and keeps what was typed.
  await expect(counts.nth(0)).toHaveValue("4");
  await expect(main.getByLabel("Add them to")).toHaveValue("loc_main");

  const add = main.getByRole("button", { name: "Add to inventory", exact: true });
  await expect(add).toBeInViewport({ ratio: 1 });
  if (width < 600) {
    const reached = await add.boundingBox();
    const dock = await page.getByRole("navigation", { name: "Marketplace", exact: true }).boundingBox();
    assert.ok(reached.y + reached.height <= dock.y + 1, `the add button clears the bottom bar at ${width}`);
  }
  if (js) {
    // A count reached by keyboard is never under the button that stays in view.
    for (let at = 3; at < 16; at++) {
      await counts.nth(at).focus();
      const [field, bar] = [await counts.nth(at).boundingBox(), await add.boundingBox()];
      assert.ok(field.y + field.height <= bar.y + 1, `count ${at} is clear of the add button at ${width}`);
    }
    await audit(page, main, theme);
  }
  await capture(page, "stock-intake", theme, js);

  await main.getByRole("button", { name: "Next page", exact: true }).click();
  await expect(main.getByText("51 to 100 of 120")).toBeVisible();
  const kept = main.getByText(/counted, not on this page$/);
  await kept.click();
  const carried = main.getByRole("textbox", { name: "Copies of Card 1", exact: true });
  await expect(carried).toHaveValue("4");
  await carried.fill("many");
  await add.click();
  await expect(main.getByText("Type a whole number, up to 10,000.")).toBeVisible();
  await capture(page, "stock-intake-error", theme, js);
  await main.getByRole("textbox", { name: "Copies of Card 1", exact: true }).fill("3");

  // One total is shown for each card first; going back keeps it, and adding from there adds it.
  await main.getByText("What you paid (optional)", { exact: true }).click();
  await main.getByLabel("Enter it as").selectOption({ label: "One total" });
  await main.getByLabel("Dollars or percent").fill("10");
  await add.click();
  const review = main.getByRole("heading", { name: "Check what each card costs", exact: true });
  await expect(review).toBeVisible();
  await expect(main.getByText("1 at $1.34, 2 at $1.33")).toBeVisible();
  await expect(add).toBeInViewport({ ratio: 1 });
  if (js) await audit(page, main, theme);
  await capture(page, "stock-intake-cost", theme, js);
  await main.getByRole("button", { name: "Go back", exact: true }).click();
  await expect(main.getByLabel("Dollars or percent")).toHaveValue("10");
  await expect(main.getByLabel("Enter it as")).toHaveValue("total");
  await add.click();
  await expect(review).toBeVisible();
  await add.click();
  await expect(page).toHaveURL(/after_write=/);
  await expect(main.getByText(/counted, not on this page$/)).toHaveCount(0);
  await context.close();
}

// Move the second listing into first place using the real server's next window of
// fixture rows. A live patch must not transfer keyboard focus to a different offer.
async function liveListingFocus() {
  const page = await browser.newPage({ baseURL: origin, timezoneId: readerZone, serviceWorkers: "block" });
  const release = Promise.withResolvers();
  await page.context().addCookies([{ name: "chase_sets_session", value: "shop_floor", url: origin }]);
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || route.request().method() !== "GET") return route.abort();
    if (url.pathname !== "/account/listings/live") return route.continue();
    await release.promise;
    url.searchParams.set("offset", "101");
    await route.continue({ url: url.href });
  });
  try {
    await visit(page, "/account/listings?limit=25&offset=100");
    const first = page.locator("main input[name=listingIds]").first();
    const chosen = page.locator('main input[value="shop_101"]');
    const open = page.locator('main a[href="/account/listings/shop_101"]');
    await expect(first).toHaveValue("shop_100");
    await chosen.check();
    await open.focus();
    await expect(open).toBeFocused();
    release.resolve();
    await expect(first).toHaveValue("shop_101");
    await expect(chosen).toBeChecked();
    await expect(page.locator("main input[name=listingIds]:checked")).toHaveCount(1);
    await expect(open).toBeFocused();
  } finally {
    release.resolve();
    await page.close();
  }
}

// What sales earned: from Sales, through a period and its pages, with and without a script.
async function saleEarnings(width, theme, js) {
  const context = await browser.newContext({
    baseURL: origin,
    timezoneId: readerZone,
    viewport: { width, height: 844 },
    javaScriptEnabled: js,
    serviceWorkers: "block",
  });
  const page = await context.newPage();
  await context.addCookies([
    { name: "chase_sets_session", value: "earner", url: origin },
    { name: "chase_sets_color_mode", value: theme, url: origin },
  ]);
  await visit(page, "/account/sales");
  await page.getByRole("link", { name: "What you earned", exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: "What you earned" })).toBeVisible();
  await page.getByRole("link", { name: "Last 90 days", exact: true }).click();
  await expect(page).toHaveURL("/account/sales/earnings?days=90");
  await expect(page.locator('main a[aria-current="page"]')).toHaveText("Last 90 days");
  const main = page.locator("main");
  await expect(main.getByText("Lost $8.12", { exact: true })).toBeInViewport();
  const periods = await page
    .getByRole("navigation", { name: "Period", exact: true })
    .getByRole("link")
    .evaluateAll((links) => links.map((link) => link.getBoundingClientRect().height));
  assert(
    // A box at a fraction of a pixel measures a hair under its 44.
    periods.every((height) => height >= 43.5),
    JSON.stringify(periods),
  );
  await page.waitForLoadState();
  if (js) await audit(page, main, theme);
  await capture(page, "earnings", theme, js);
  // At a phone's width the fixed bottom navigation can cover it where it stands.
  const how = main.getByText("How this is worked out", { exact: true });
  await how.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await how.click();
  await expect(main.getByText("Your oldest stock counts as sold first.", { exact: false })).toBeVisible();
  await page.getByRole("link", { name: "Last 7 days", exact: true }).click();
  await expect(main.getByText("No sales in the last 7 days.", { exact: true })).toBeVisible();
  if (width === 390) await capture(page, "earnings-empty", theme, js);

  // What a stamped letter costs: asked where the sales wait for it, then folded under what it counts.
  const cost = main.getByRole("textbox", { name: "Cost of one stamped letter, in US dollars", exact: true });
  await context.addCookies([{ name: "chase_sets_session", value: "stamp_new", url: origin }]);
  await visit(page, "/account/sales/earnings?days=90");
  await cost.fill("12");
  await main.getByRole("button", { name: "Save", exact: true }).click();
  await expect(main.getByText("Enter an amount from $0.01 to $10.00, like 0.78.", { exact: true })).toBeVisible();
  await expect(cost).toHaveValue("12");
  await expect(cost).toBeFocused();
  await expect(cost).toBeInViewport();
  await page.waitForLoadState();
  if (js) await audit(page, main, theme);
  await capture(page, "earnings-stamp-refused", theme, js);
  await cost.fill("0.78");
  await main.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL("/account/sales/earnings?days=90&saved=1");
  await context.addCookies([{ name: "chase_sets_session", value: "stamp_set", url: origin }]);
  await visit(page, "/account/sales/earnings?days=90&saved=1");
  await expect(main.getByText("Saved.", { exact: true })).toBeInViewport();
  await expect(
    main.getByText("1 sale in this period counts $0.78 for a stamped letter.", { exact: true }),
  ).toBeVisible();
  await expect(cost).toBeHidden();
  const change = main.getByText("Change the cost", { exact: true });
  await change.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await change.click();
  await expect(cost).toHaveValue("0.78");
  if (js) await audit(page, main, theme);
  await capture(page, "earnings-stamp", theme, js);
  await context.close();
}

// Finding an item in stock by its name, recording a sale from there, and a search that finds nothing.
async function searchStock(width, theme, js) {
  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width, height: width < 600 ? 844 : 920 },
    hasTouch: width < 600,
    isMobile: width < 600,
    colorScheme: theme,
    javaScriptEnabled: js,
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  await context.addCookies([
    { name: "chase_sets_session", value: "stock_many", url: origin },
    { name: "chase_sets_color_mode", value: theme, url: origin },
  ]);
  const page = await context.newPage();
  page.on("pageerror", (err) => errors.push(err.message));
  const stock = "/account/inventory";
  const main = page.locator("main");
  const box = main.getByRole("searchbox", { name: "Search by name, set, number or SKU", exact: true });
  const search = main.getByRole("button", { name: "Search", exact: true });
  const rows = main.locator("table tbody tr");
  const first = rows.first().getByRole("link").first();
  const onFirstScreen = async (state) => {
    if (width >= 600) return;
    const dock = await page.getByRole("navigation", { name: "Marketplace", exact: true }).boundingBox();
    const item = await first.boundingBox();
    assert.ok(
      item.y >= 0 && item.y + item.height <= dock.y,
      `${state}: the first item is on the first screen at ${width}`,
    );
  };
  // The page that arrives fades in, and half way there its colors are not the ones to judge.
  const settled = async () => {
    await page.waitForLoadState();
    if (js) await page.evaluate(() => Promise.allSettled(document.getAnimations().map((fade) => fade.finished)));
    await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
  };
  await visit(page, stock);
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await expect(rows).toHaveCount(5);
  await onFirstScreen("Everything in stock");
  if (width < 600) {
    // A name is a full touch target without adding room of its own above the words.
    const { missed, above, side } = await first.evaluate((link) => {
      const words = document.createRange();
      words.selectNodeContents(link);
      const [text, card] = [words.getBoundingClientRect(), link.closest("tr").getBoundingClientRect()];
      const middle = (text.top + text.bottom) / 2;
      const missed = [-21, 0, 21].filter((y) => document.elementFromPoint(text.left + 4, middle + y) !== link);
      return { missed, above: text.top - card.top, side: text.left - card.left };
    });
    assert.deepEqual(missed, [], `An item's name is easy to press at ${width}`);
    assert.ok(above <= side + 6, `An item's name starts at its card's padding at ${width}: ${above} / ${side}`);
  }
  for (const control of [box, search]) {
    const { height } = await control.boundingBox();
    assert.ok(
      Math.round(height) >= (control === search ? 44 : 40),
      `The search is easy to press at ${width}: ${height}`,
    );
  }

  await box.fill("charizard");
  await box.press("Enter");
  await expect(page).toHaveURL(stock + "?search=charizard");
  await expect(rows).toHaveCount(2);
  await expect(main.getByText("2 items match “charizard”", { exact: true })).toBeVisible();
  await expect(box).toHaveValue("charizard");
  await settled();
  await onFirstScreen("A search");
  if (js) await audit(page, main, theme);
  await capture(page, "inventory-search", theme, js);

  await main.getByRole("link", { name: "Record sale for Dark Charizard", exact: true }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.getByRole("dialog").getByRole("link", { name: "Close", exact: true }).click();
  await expect(page).toHaveURL(stock + "?search=charizard");
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await box.fill("mewtwo");
  await search.click();
  await expect(main.getByText("Nothing in your stock matches “mewtwo”", { exact: true })).toBeVisible();
  await expect(rows).toHaveCount(0);
  const clear = main.getByRole("link", { name: "Clear search", exact: true });
  await expect(clear).toHaveCount(1);
  await settled();
  await expect(clear).toBeInViewport({ ratio: 1 });
  if (js) await audit(page, main, theme);
  await capture(page, "inventory-search-none", theme, js);
  await clear.click();
  await expect(page).toHaveURL(stock);
  await expect(rows).toHaveCount(5);
  await expect(box).toHaveValue("");
  await context.close();
}

// A shipment change the pages cannot show yet: each says it is saved, offers no step, and its one way
// on is a link that asks again. The fixture never catches up with this attempt.
async function savedNotShown(width, theme, js) {
  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width, height: 844 },
    colorScheme: theme,
    javaScriptEnabled: js,
    serviceWorkers: "block",
  });
  await context.addCookies([{ name: "chase_sets_session", value: "shipper", url: origin }]);
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(String(error)));
  const attempt = "55555555-5555-4555-8555-555555555555";
  for (const [name, path] of [
    ["packing-saved", sales + "/shp_wait/packing?done=" + attempt],
    ["shipment-saved", sales + "/shp_rtd?done=" + attempt],
    ["shipping-saved", sales + "?done=" + attempt + "&shipment=shp_rtd"],
  ]) {
    await visit(page, path);
    const main = page.getByRole("main");
    await expect(main.getByText("Saved, but not shown yet", { exact: true })).toBeVisible();
    await expect(main.locator('form[method="post"]')).toHaveCount(0);
    const refresh = main.getByRole("link", { name: "Refresh", exact: true });
    assert.ok((await refresh.boundingBox()).height >= 44, name + ": Refresh is easy to tap");
    await expect(refresh).toBeInViewport({ ratio: 1 });
    if (js) await audit(page, main, theme);
    await capture(page, name, theme, js);
    await refresh.click();
    await expect(page).toHaveURL(new RegExp("[?&]check=" + attempt));
    await expect(main.getByText("Saved, but not shown yet", { exact: true })).toBeVisible();
  }
  await context.close();
}

// Cards that differ only in their printing are told apart in stock, where one is chosen to stock or sell, and once
// sold: on the order, the shipment, the packing list and the slip in the package.
async function printings(width, theme, js) {
  const longest = "Premium Parallel Set - Master Ball";
  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width, height: width < 600 ? 844 : 920 },
    hasTouch: width < 600,
    isMobile: width < 600,
    colorScheme: theme,
    javaScriptEnabled: js,
    timezoneId: readerZone,
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  const page = await context.newPage();
  page.on("pageerror", (err) => errors.push(err.message));
  const main = page.locator("main");
  for (const [name, session, path, printing, control, count = 1] of [
    ["inventory", "stock_printings", "/account/inventory", longest, "Record sale for Pikachu, " + longest],
    ["item", "stock_printings", "/account/inventory/items/inv_p4", longest],
    [
      "add-stock",
      "seller",
      "/account/inventory?q=slime&redraw=1",
      "Nonfoil",
      "Choose: Acidic Slime, Magic 2011 #161, Foil",
    ],
    ["create", "lister", "/account/listings/new?q=slime", "Nonfoil", "Choose: Acidic Slime, Magic 2011 #161, Foil"],
    ["create-chosen", "lister", "/account/listings/new?choose=cat_2", "Foil"],
    ["intake", "intake_two", "/account/inventory/add?q=printings", longest, "Copies of Acidic Slime, Foil"],
    ["sell-list", "trader", "/account/sell-list", longest, "Remove: Pikachu, " + longest, 2],
    ["offers", "trader", "/account/offers/submitted", longest, "Select your offer for Pikachu, " + longest, 3],
    ["offer", "trader", "/account/offers/submitted/off_open", longest],
    ["matches", "trader", "/account/offers/matches", longest, null, 4],
    ["match", "trader", "/account/offers/matches/off_ready", longest],
    ["listings", "lister", "/account/listings", longest, "Open: Charizard, " + longest, 2],
    ["listings-no-set", "lister", "/account/listings?search=Luna", "Foil", "Open: Luna plush, Foil"],
    ["listing", "lister", "/account/listings/lst_active", longest],
    ["purchase", "shopper", "/account/purchases/ord_prints", longest],
    ["sale", "merchant", "/account/sales/ord_prints", longest],
    ["shipment-bought", "shipper", "/account/shipments/shp_prints", longest],
    ["shipment-sold", "shipper", sales + "/shp_prints", longest],
    ["packing", "shipper", sales + "/shp_prints/packing", longest, "Packed 1 x Pikachu, " + longest],
    ["slip-letter", "shipper", printedSlip + "letter", longest],
    ["slip-thermal", "shipper", printedSlip + "thermal-4x6", longest],
  ]) {
    await context.addCookies([
      { name: "chase_sets_session", value: session, url: origin },
      { name: "chase_sets_color_mode", value: theme, url: origin },
    ]);
    await visit(page, path);
    const shown = main.getByText(printing, { exact: true }).filter({ visible: true });
    await expect(shown).toHaveCount(count);
    const said = shown.first();
    await expect(said).toBeVisible();
    if (control) await expect(main.getByLabel(control, { exact: true }).first()).toBeVisible();
    if (name === "purchase") {
      await expect(main.getByAltText("Acidic Slime, Foil evidence", { exact: true }).first()).toBeVisible();
    }
    const fits = await said.evaluate((el) => {
      const words = document.createRange();
      words.selectNodeContents(el);
      const [text, box] = [words.getBoundingClientRect(), el.getBoundingClientRect()];
      return text.right <= box.right + 1 && document.documentElement.scrollWidth <= innerWidth + 1;
    });
    assert.ok(fits, `The printing is whole on ${name} at ${width}`);
    if (name.startsWith("listings")) {
      const row = main
        .getByRole("listitem")
        .filter({ has: page.getByText(printing, { exact: true }) })
        .first();
      const title = await row.getByText(/^(Charizard|Luna plush)$/).boundingBox();
      const badge = await row.getByText("Active", { exact: true }).boundingBox();
      const line = await said.boundingBox();
      assert.ok(
        Math.abs(line.x - title.x) <= 1 && line.y >= title.y + title.height - 1 && line.y + line.height <= badge.y + 1,
        `The printing reads under the title and above the badges on ${name} at ${width}: ` +
          JSON.stringify({ title, line, badge }),
      );
    }
    if (js) await page.evaluate(() => Promise.allSettled(document.getAnimations().map((fade) => fade.finished)));
    if (js) await audit(page, main, theme);
    await said.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await capture(page, "printing-" + name, theme, js);
  }
  await context.close();
}

// Packing slips print on their own paper and nothing else: no page of another size, none left over.
async function printedSlips() {
  const context = await browser.newContext({ baseURL: origin, serviceWorkers: "block" });
  const page = await context.newPage();
  const labels = sales + "/postage/documents?batch=123e4567-e89b-42d3-a456-426614174000";
  const shipments = sales + "/packing-slips?shipmentIds=shp_done,shp_two";
  const long = sales + "/packing-slips?shipmentIds=shp_prints,shp_done";
  // Each prints two slips. The first label's cards do not fit on one 4x6 sheet, so it goes on to a second, and so
  // do the first shipment's when each says its printing.
  for (const [session, path, format, paper, sheets] of [
    ["stock_shipper", labels, "letter", "612x792", 2],
    ["stock_shipper", labels, "thermal-4x6", "288x432", 3],
    ["shipper", shipments, "letter", "612x792", 2],
    ["shipper", shipments, "thermal-4x6", "288x432", 2],
    ["shipper", long, "letter", "612x792", 2],
    ["shipper", long, "thermal-4x6", "288x432", 3],
  ]) {
    await context.addCookies([{ name: "chase_sets_session", value: session, url: origin }]);
    await visit(page, `${path}&format=${format}`);
    await expect(page.locator("main [data-format] > article")).toHaveCount(2);
    // Chromium writes each page's size in points, 72 to an inch.
    const pdf = (await page.pdf({ preferCSSPageSize: true })).toString("latin1");
    const pages = Array.from(
      pdf.matchAll(/\/MediaBox\s*\[\s*0\s+0\s+([\d.]+)\s+([\d.]+)\s*\]/g),
      ([, width, height]) => `${Math.round(width)}x${Math.round(height)}`,
    );
    assert.deepEqual(pages, Array(sheets).fill(paper), `${path} prints only its slips as ${format}`);
  }
  // On paper too, each card says which printing goes in the package, inside its sheet. The 4x6 slip takes two pages.
  await page.emulateMedia({ media: "print" });
  for (const [format, width, height] of [
    ["letter", 816, 1056],
    ["thermal-4x6", 384, 2 * 576],
  ]) {
    await page.setViewportSize({ width, height });
    await visit(page, printedSlip + format);
    const slip = page.locator("[data-packing-slip-page]");
    await expect(slip).toHaveCount(1);
    for (const printing of ["Nonfoil", "Foil", "Premium Parallel Set - Master Ball"]) {
      await expect(slip.getByText(printing, { exact: true })).toBeInViewport({ ratio: 1 });
    }
    const cut = await slip.evaluate((sheet) => sheet.scrollHeight - sheet.clientHeight);
    assert.ok(cut <= 1, `Nothing on the ${format} slip is cut off, but ${cut} px are`);
    const theme = await page.evaluate(() => document.documentElement.dataset.theme ?? "light");
    await capture(page, "printing-slip-paper-" + format, theme);
  }
  await page.emulateMedia({ media: "screen" });
  // A slip is paper on screen too, so in dark mode, chosen here or by the device, every word, line and fill of its
  // sheet is what light mode gives it.
  for (const [name, session, path] of [
    ["packing", "shipper", printedSlip + "letter"],
    ["packing-thermal", "shipper", printedSlip + "thermal-4x6"],
    ["label", "stock_shipper", labels + "&format=letter"],
  ]) {
    const drawn = [];
    for (const [mode, device] of [
      ["light", "light"],
      ["dark", "light"],
      ["system", "dark"],
    ]) {
      await context.addCookies([
        { name: "chase_sets_session", value: session, url: origin },
        { name: "chase_sets_color_mode", value: mode, url: origin },
      ]);
      await page.emulateMedia({ colorScheme: device });
      await page.setViewportSize({ width: 816, height: 1056 });
      await visit(page, path);
      const scheme = await page.evaluate(() => getComputedStyle(document.documentElement).colorScheme);
      assert.equal(scheme, mode === "light" ? "light" : "dark", `${path} is drawn in ${mode} mode`);
      const sheet = page.locator("main [data-format] > article, main [data-format] > article *");
      drawn.push(
        await sheet.evaluateAll((parts) =>
          parts.map((el) => {
            const { color, backgroundColor, borderBottomColor } = getComputedStyle(el);
            return `${el.localName}.${el.className}: ${color} on ${backgroundColor}, ${borderBottomColor}`;
          }),
        ),
      );
      if (mode === "dark") await capture(page, "slip-sheet-" + name, "dark");
    }
    const [light, dark, system] = drawn;
    assert.match(light[0], /^article.* on rgb\(255, 255, 255\)/);
    assert.deepEqual(dark, light, `${path} in dark mode`);
    assert.deepEqual(system, light, `${path} on a dark device`);
    await printsAsInLight(browser, origin, name + "-slip", session, (paper) => visit(paper, path));
  }
  await context.close();
}

// The pick list stays dark on screen and is pulled from on paper: the list being counted, and its print view.
async function printedPickList() {
  const button = (page, name) => page.locator("main").getByRole("button", { name, exact: true });
  const counting = async (page) => {
    await visit(page, sales + "/pick-list");
    await button(page, "Start picking").click();
    await expect(page.locator("main progress")).toBeVisible();
  };
  await printsAsInLight(browser, origin, "pick-list-counting", "shipper", counting);
  await printsAsInLight(browser, origin, "pick-list", "shipper", async (page) => {
    await counting(page);
    await button(page, "Print view").click();
    await expect(button(page, "Print pick list")).toBeVisible();
  });
}

try {
  await printedSlips();
  await printedPickList();
  await searchStock(390, "light", false);
  for (const width of [320, 390, 1280]) {
    for (const theme of ["dark", "light"]) await searchStock(width, theme, true);
  }
  await printings(320, "light", false);
  for (const width of [320, 390, 1280]) {
    for (const theme of ["dark", "light"]) await printings(width, theme, true);
  }
  await saleEarnings(390, "dark", false);
  for (const width of [320, 390, 768, 1280]) {
    for (const theme of ["dark", "light"]) await saleEarnings(width, theme, true);
  }
  await liveListingFocus();
  await steadyRows();
  for (const js of [true, false]) await sellStock(js);
  await catalogBar();
  await topBar();
  for (const width of [390, 1280]) {
    for (const theme of ["dark", "light"]) await afterSale(width, theme);
  }
  await savedNotShown(390, "light", false);
  for (const width of [320, 390, 1280]) {
    for (const theme of ["dark", "light"]) await savedNotShown(width, theme, true);
  }
  await cancelOrder(390, "light", "none");
  await cancelOrder(390, "dark", "active");
  await cancelOrder(1280, "light", "none");
  for (const js of [false, true]) {
    await listingProduct(390, "light", js);
    await listingProduct(1280, "dark", js);
  }
  await seller(390, "dark", false);
  await seller(390, "dark", true, "active");
  for (const width of [390, 1280, 320, 768]) {
    for (const theme of ["dark", "light"]) await seller(width, theme, true);
  }
  await intake(390, "light", false);
  for (const width of [390, 320, 1280]) {
    for (const theme of ["dark", "light"]) await intake(width, theme, true);
  }
  for (const width of [320, 390, 768, 1280]) {
    for (const theme of ["dark", "light"]) await panels(width, theme);
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(violations, []);
} finally {
  await visualEvidence.write();
  await browser.close();
}
