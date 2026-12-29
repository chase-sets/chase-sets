// Run through tests::collector_landing only. Both the Corten app and its API are local fixtures.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { unmarkedChoices } from "./forced-colors.mjs";
import { printsAsInLight } from "./printed-light.mjs";

const [origin, catalog] = process.argv.slice(2);
for (const url of [origin, catalog]) assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
const browser = await chromium.launch();
const errors = [];
const evidence = createRequire(new URL("../../../infrastructure/playwright-evidence/package.json", import.meta.url));
const axe = createRequire(evidence.resolve("@axe-core/playwright"))("axe-core");

// A lazy example starts loading only once chosen, and decode() can reject before it has loaded.
async function shown(panel) {
  const art = panel.locator("img:visible");
  await expect.poll(() => art.evaluate((image) => image.complete && image.naturalWidth > 0)).toBe(true);
  await art.evaluate((image) => image.decode());
}

async function checkPrintFrame(hand) {
  // Centering a focused control must not pan the artwork inside the fieldset.
  await hand
    .getByRole("radio", { checked: true })
    .evaluate((input) => input.scrollIntoView({ block: "center", behavior: "instant" }));
  expect(await hand.evaluate((frame) => frame.scrollTop)).toBe(0);
  await expect(hand.locator("strong:visible")).toBeInViewport({ ratio: 1 });
}

async function open(width, javaScriptEnabled = true, forcedColors = "none") {
  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width, height: width < 600 ? 844 : 900 },
    isMobile: width < 600,
    hasTouch: width < 600,
    javaScriptEnabled,
    colorScheme: "light",
    reducedMotion: width === 320 ? "reduce" : "no-preference",
    forcedColors,
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto("/");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator("h1:visible")).toHaveText("Finish a set. Stock a shop.");
  const hand = page.getByRole("group", { name: "Explore three sets" });
  await expect(hand.getByRole("radio")).toHaveCount(3);
  await expect(hand.getByText("Bulbasaur")).toBeVisible();
  await expect(hand.locator('img[loading="eager"]')).toHaveCount(1);
  await expect(hand.locator('img[loading="lazy"]')).toHaveCount(2);
  for (const label of await hand.locator("label").all()) {
    await expect(label).toBeInViewport({ ratio: 1 });
    const box = await label.boundingBox();
    assert(box && box.width >= 44 && box.height >= 44, "each set selector is fully tappable");
  }
  await expect(hand.getByRole("radio", { name: /166\/165/i })).toBeChecked();
  await expect(page.getByRole("link", { name: "Search the marketplace" })).toHaveAttribute(
    "href",
    "https://marketplace.chasesets.com/search",
  );
  // Trading is not open: the rail offers the catalog and the form, and no way in to buy or sell.
  const rail = page.getByRole("region", { name: "Take a look" });
  await expect(rail.getByRole("listitem")).toHaveCount(2);
  await expect(rail.getByRole("link")).toHaveText(["Search the marketplace", "Request early access"]);
  await expect(rail.getByRole("link", { name: "Request early access" })).toHaveAttribute("href", "/#waitlist-form");
  const ways = await rail.getByRole("listitem").evaluateAll((all) => all.map((item) => item.getBoundingClientRect()));
  assert(Math.abs(ways[0].top - ways[1].top) <= 1 && ways[1].left > ways[0].right, "the two choices share one row");
  // The sample order is on the page with or without script: a table, labelled as a sample.
  const sample = page.locator("#compare-shipping");
  await expect(sample.getByText("Sample order", { exact: true })).toBeVisible();
  await expect(sample.getByText("Illustration only. These are not listings or a delivery quote.")).toBeVisible();
  const carts = sample.getByRole("table", { name: "Three cards to go" });
  await expect(carts.getByRole("columnheader")).toHaveText([
    /Lowest item prices\s*2 packages/,
    /One seller\s*1 package/,
  ]);
  await expect(carts.getByRole("row", { name: /3 cards/ }).getByRole("cell")).toHaveText(["$4.00", "$4.75"]);
  await expect(carts.getByRole("row", { name: /^Shipping/ }).getByRole("cell")).toHaveText(["$3.50", "$1.50"]);
  await expect(carts.getByRole("row", { name: /Estimated before tax/ }).getByRole("cell")).toHaveText([
    "$7.50",
    "$6.25",
  ]);
  await expect(sample.getByRole("link")).toHaveCount(0);
  await expect(sample.getByRole("radio")).toHaveCount(0);
  await expect(page.locator('form[method="post"][action="/"]')).toHaveCount(2);
  await expect(page.locator('form[method="post"][action="/appearance"]')).toHaveCount(1);
  await expect(page.locator('[data-sticky="mobile"]')).toBeHidden();
  return page;
}

async function checkLandingFit(page) {
  await page.evaluate(() => document.fonts.ready);
  const fit = await page.evaluate(() => ({
    width: document.documentElement.clientWidth,
    height: document.documentElement.scrollHeight,
    screens: document.documentElement.scrollHeight / innerHeight,
    words: document.querySelector("main").innerText.trim().split(/\s+/).length,
  }));
  console.log("Landing fit:", new URL(page.url()).search, fit);
  // The deployed limit is 8 screens. Live prints and announcements vary, so keep room for them here.
  assert.ok(fit.screens <= 7.75 && fit.words <= 600, JSON.stringify(fit));
}

// Catalog's newest art and names replace the examples once promoted, and must not stretch the page.
async function checkCatalogPrints() {
  const context = await browser.newContext({
    baseURL: catalog,
    isMobile: true,
    hasTouch: true,
    serviceWorkers: "block",
  });
  const art = fileURLToPath(new URL("../public/static/home/bulbasaur-166.webp", import.meta.url));
  await context.route("**/*", (route) => {
    const { origin: from } = new URL(route.request().url());
    if (from === catalog) return route.continue();
    return from === "https://assets.chasesets.com" ? route.fulfill({ path: art }) : route.abort();
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => errors.push(error.message));
  for (const [width, height] of [
    [390, 664],
    [375, 667],
    [320, 640],
  ]) {
    await page.setViewportSize({ width, height });
    for (const path of ["/", "/?intent=buy"]) {
      // The first visit may draw the examples while the read fills the kept prints.
      await expect(async () => {
        await page.goto(path);
        await expect(page.locator("[data-catalog-prints] a")).toHaveCount(3, { timeout: 500 });
      }).toPass();
      const gallery = page.locator("[data-catalog-prints]");
      const heights = await gallery.locator("img").evaluateAll((all) => all.map((img) => img.clientHeight));
      assert.equal(new Set(heights).size, 1, "prints share one height: " + heights);
      const frame = await gallery.boundingBox();
      const guide = await gallery.getByText("From the catalog").boundingBox();
      for (const link of await gallery.getByRole("link").all()) {
        const box = await link.boundingBox();
        assert(box.y >= guide.y + guide.height, "a print covers the gallery's label");
        assert(box.y + box.height <= frame.y + frame.height && box.height >= 44, "a print leaves its frame");
      }
      if (width > 320) await checkLandingFit(page);
    }
    await capture(page, "public-catalog-prints-" + width);
  }
  await context.close();
}

async function checkInvitation(page, width) {
  const games = page.locator('[data-cta="game_roster"]');
  await expect(games).toHaveCount(5);
  for (const link of await games.all()) {
    const box = await link.boundingBox();
    assert(box && box.height >= 44 && box.x >= 0 && box.x + box.width <= width, "game target");
  }
  await expect(page.getByRole("form", { name: "Request early access" })).toBeVisible();
  const scenario = page.getByRole("columnheader", { name: "Chase Sets (Founders draft)" });
  await expect(scenario).toBeVisible();
  const bounds = await scenario.boundingBox();
  assert(bounds.x >= 0 && bounds.x + bounds.width <= width, "draft qualifier outside the page");
  const fees = await page.locator('section[data-section="fee_comparison"] table').evaluate((table) => ({
    columns: table.querySelectorAll("thead th").length,
    hidden: table.parentElement.scrollWidth - table.parentElement.clientWidth,
  }));
  assert.deepEqual(
    fees,
    { columns: 4, hidden: 0 },
    "every marketplace is compared without a sideways scroll at " + width,
  );
  // The Founders draft is one line under the fee table: its name, that it is not in effect, its terms.
  const draft = page.locator('section[data-section="fee_comparison"] section[data-section="founders_offer"]');
  await expect(page.locator('section[data-section="founders_offer"]')).toHaveCount(1);
  await expect(draft.getByRole("heading", { name: "Founders offer draft" })).toBeVisible();
  await expect(draft).toContainText("The offer isn’t in effect.");
  const terms = draft.getByRole("link", { name: "Read the draft terms" });
  await expect(terms).toHaveAttribute("href", "/founders");
  const termsBox = await terms.boundingBox();
  assert(termsBox.height >= 24 && termsBox.x >= 0 && termsBox.x + termsBox.width <= width, "draft terms link");
  const table = await page.locator('section[data-section="fee_comparison"] .home-page__table-box').boundingBox();
  const line = await draft.boundingBox();
  assert(
    line.y >= table.y + table.height && line.y - (table.y + table.height) <= 32,
    "the draft's line follows the table",
  );
  // The request comes first: Discord follows the full form, and no byline stands before it.
  const closing = page.locator('section[data-section="final_cta"]');
  await expect(closing).not.toContainText("Founder, Chase Sets");
  const discordAfterForm = await closing.evaluate((section) => {
    const form = section.querySelector("form");
    const discord = section.querySelector('[data-cta="final_cta"][data-target="discord"]');
    return Boolean(form.compareDocumentPosition(discord) & Node.DOCUMENT_POSITION_FOLLOWING);
  });
  assert(discordAfterForm, "Discord follows the full form");
  const theme = await page.locator("html").getAttribute("data-theme");
  for (const section of ["game_roster", "fee_comparison", "final_cta"]) {
    const name = `public-${section}-${theme}-${width}.png`;
    const path = fileURLToPath(new URL("../../../artifacts/corten-pilot/" + name, import.meta.url));
    await page.locator(`section[data-section="${section}"]`).screenshot({ path, animations: "disabled" });
  }
}

async function capture(page, name, fullPage = false) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(
      [...document.images]
        .filter((img) => img.getBoundingClientRect().height && img.loading !== "lazy")
        .map((img) => img.decode()),
    );
  });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  assert.ok(overflow <= 1, name + " overflows by " + overflow + "px");
  const path = fileURLToPath(new URL("../../../artifacts/corten-pilot/" + name + ".png", import.meta.url));
  await page.screenshot({ path, animations: "disabled", fullPage });
}

// The pages a visitor opens next, and the parts of the landing page no other picture shows.
async function checkOtherPages(width) {
  const page = await open(width);
  for (const theme of ["dark", "light"]) {
    await page.context().addCookies([{ name: "chase_sets_color_mode", value: theme, url: origin }]);
    for (const [name, path, status] of [
      ["compare", "/compare/ebay?price=40&cards=3", 200],
      ["help", "/help", 200],
      ["help-category", "/help/selling", 200],
      ["welcome", "/welcome?signup=wls_01&key=k-1&role=sell", 200],
      ["welcome-again", "/welcome?signup=wls_01&already=1&role=sell", 200],
      ["founders-terms", "/founders", 200],
      ["missing", "/no-such-page", 404],
    ]) {
      const response = await page.goto(path);
      assert.equal(response.status(), status, path);
      await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
      if (name === "compare") {
        // Every answer reads without a sideways scroll: a phone stacks each row under its topic.
        const comparison = page.locator('[data-public-presence-section="compare_table"] table');
        const hidden = await comparison.evaluate(
          (table) => table.parentElement.scrollWidth - table.parentElement.clientWidth,
        );
        assert.equal(hidden, 0, "the comparison scrolls sideways at " + width);
        // The calculator keeps all three marketplaces in view too.
        const sums = page.locator('[data-public-presence-section="fee_calculator"] table');
        const cut = await sums.evaluate((table) => table.parentElement.scrollWidth - table.parentElement.clientWidth);
        assert.equal(cut, 0, "the calculator scrolls sideways at " + width);
        await expect(sums.getByRole("row", { name: /^You keep before shipping/ })).toContainText("$108.30");
        await expect(comparison.getByText("Pokémon (English and Japanese)", { exact: false })).toBeVisible();
        if (width < 640) {
          const labels = await comparison
            .locator("tbody td")
            .evaluateAll((cells) => [...new Set(cells.map((cell) => getComputedStyle(cell, "::before").content))]);
          assert.deepEqual(labels, ['"Chase Sets"', '"eBay"'], "each stacked answer names its marketplace");
        }
      }
      if (name === "welcome") await expect(page.getByText("Pokémon", { exact: true }).first()).toBeVisible();
      await capture(page, `public-${name}-${theme}-${width}`, true);
    }
    await page.goto("/");
    const part = async (locator, name) => {
      await expect(locator).toBeVisible();
      const file = `public-${name}-${theme}-${width}.png`;
      const path = fileURLToPath(new URL("../../../artifacts/corten-pilot/" + file, import.meta.url));
      await locator.screenshot({ path, animations: "disabled" });
    };
    await part(page.getByRole("region", { name: "Marketplace announcements" }), "announcements");
    await part(page.locator('section[data-section="founders_offer"]'), "founders_offer");
    await page.locator('section[data-section="game_roster"]').evaluate((section) => section.scrollIntoView());
    await part(page.locator(`[data-sticky="${width < 768 ? "mobile" : "desktop"}"]`), "sticky");
  }
  await page.context().close();
}

async function auditMain(page, name) {
  if (!(await page.evaluate(() => Boolean(window.axe)))) await page.evaluate(axe.source);
  const audit = await page.locator("main").evaluate(async (main) => {
    const { violations, incomplete } = await window.axe.run(main, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
    });
    return {
      violations: violations.map((v) => [v.id, v.nodes[0].target, v.nodes[0].failureSummary]),
      incomplete: incomplete.map((v) => [v.id, v.nodes.map((n) => [n.target, n.any[0]?.data?.fgColor])]),
    };
  });
  console.log("Main audit:", name, JSON.stringify(audit));
  assert.deepEqual(audit.violations, []);
}

async function choose(page, name, current, shot, scripted = true, nextField = null) {
  const trigger = page.getByRole("button", { name: "Appearance", exact: true });
  await trigger.focus();
  await page.keyboard.press("Enter");
  const choices = page.getByRole("form", { name: "Appearance" });
  await expect(choices).toBeVisible();
  // The browser animates the native popover even with scripting disabled. Wait for
  // its final position before taking a screenshot, measuring contrast or clicking.
  await choices.evaluate((form) => Promise.allSettled(form.getAnimations({ subtree: true }).map((a) => a.finished)));
  await expect(choices.getByRole("button", { name: current, exact: true })).toHaveAttribute("aria-pressed", "true");
  if (shot && page.viewportSize().width < 640) {
    const search = page.getByRole("link", { name: "Search the marketplace" });
    const menu = await choices.boundingBox();
    assert(menu.x >= 12 && menu.x + menu.width <= page.viewportSize().width - 12, "Appearance needs side gutters");
    assert(menu.y + menu.height <= (await search.boundingBox()).y, "Appearance covers the search action");
    const modes = choices.getByRole("button");
    await expect(modes).toHaveCount(3);
    for (const mode of await modes.all()) {
      await expect(mode).toBeInViewport({ ratio: 1 });
      const box = await mode.boundingBox();
      assert(box.width >= 44 && box.height >= 44, "small appearance target");
    }
  }
  if (shot) await capture(page, shot);
  if (scripted && page.viewportSize().width === 390) {
    if (!(await page.evaluate(() => Boolean(window.axe)))) await page.evaluate(axe.source);
    const audit = await choices.evaluate(async (form) => {
      const result = await window.axe.run(form, {
        runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      });
      return {
        violations: result.violations.map((v) => [v.id, v.nodes[0].failureSummary]),
        incomplete: result.incomplete.map((v) => v.id),
      };
    });
    console.log("Appearance audit:", current, audit);
    assert.deepEqual(audit.violations, []);
  }
  const button = choices.getByRole("button", { name, exact: true });
  await expect(button).toBeInViewport({ ratio: 1 });
  const before = page.url();
  const posted = page.waitForResponse(
    (res) => res.url() === origin + "/appearance" && res.request().method() === "POST",
  );
  if (scripted) {
    const pending = Promise.withResolvers();
    await page.route("**/appearance", (route) => pending.resolve(route), { times: 1 });
    const clicked = button.click();
    const route = await pending.promise;
    try {
      await expect(page.locator("html")).toHaveAttribute("data-color-mode", current.toLowerCase());
      if (nextField) {
        await page.keyboard.press("Escape");
        await nextField.focus();
        await expect(nextField).toBeFocused();
      }
    } finally {
      await route.continue();
    }
    await clicked;
  } else {
    await button.click();
  }
  assert.equal((await posted).status(), scripted ? 200 : 303);
  await expect(page.locator("html")).toHaveAttribute("data-color-mode", name.toLowerCase());
  await expect(page).toHaveURL(before);
  // Without a script this is a new page, which has no colors until its stylesheet is in.
  await page.waitForLoadState("load");
  const toolbar = await page.evaluate(() =>
    [...document.querySelectorAll('meta[name="theme-color"]')]
      .filter((tag) => matchMedia(tag.media).matches)
      .map((tag) => tag.dataset.scheme),
  );
  assert.deepEqual(toolbar, [await page.locator("html").evaluate((el) => getComputedStyle(el).colorScheme)]);
  if (scripted) {
    await expect(choices).toBeHidden();
    // Check after the patch's popover and focus restoration, even if we already dismissed it.
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    await expect(nextField ?? trigger).toBeFocused();
  }
  const cookie = (await page.context().cookies()).find((entry) => entry.name === "chase_sets_color_mode");
  assert.ok(cookie?.httpOnly && cookie.value === name.toLowerCase());
}

// Both carts and every amount are in view together, inside their panel, at this width.
async function checkSample(page, width, snapshot) {
  const sample = page.locator("#compare-shipping");
  await sample.scrollIntoViewIfNeeded();
  const panel = await sample.boundingBox();
  assert(panel.x >= 0 && panel.x + panel.width <= width, "the sample order leaves the page at " + width);
  const carts = sample.getByRole("table");
  for (const cell of await carts.locator("th, td").all()) {
    const box = await cell.boundingBox();
    assert(
      box.x >= panel.x && box.x + box.width <= panel.x + panel.width + 1,
      "a cart's amount leaves the sample order at " + width,
    );
  }
  const columns = await carts.getByRole("columnheader").evaluateAll((all) => all.map((cell) => cell.offsetWidth));
  assert(Math.abs(columns[0] - columns[1]) <= 1, "the two carts get the same room: " + columns);
  await expect(sample.getByText("The cards cost more from one seller", { exact: false })).toBeVisible();
  if (snapshot) {
    const path = fileURLToPath(new URL("../../../artifacts/corten-pilot/" + snapshot + ".png", import.meta.url));
    await sample.screenshot({ path, animations: "disabled" });
  }
}

try {
  for (const [width, height] of [
    [375, 667],
    [390, 664],
    [768, 1024],
    [1440, 900],
  ]) {
    const page = await open(width);
    await page.setViewportSize({ width, height });
    await page.evaluate(() => document.fonts.ready);
    const nav = await page.locator("nav").boundingBox();
    const heading = await page.locator("h1:visible").boundingBox();
    const art = await page.locator("[data-collection-art]").boundingBox();
    assert(Math.abs(heading.x - nav.x) <= 1 && Math.abs(art.x + art.width - nav.x - nav.width) <= 1, "hero gutters");
    if (width >= 768) {
      assert(art.x > heading.x + heading.width && art.width > nav.width * 0.45, "side-by-side collector art");
    } else {
      assert(Math.abs(art.x - nav.x) <= 1 && art.y >= heading.y + heading.height, "stacked collector art");
      for (const path of ["/", "/?intent=buy"]) {
        await page.goto(path);
        // A 390px desktop viewport can leave only 375px for content with a classic scrollbar.
        await expect(page.locator('[data-cta="final_cta"][data-target="discord"]')).toBeVisible();
        await checkLandingFit(page);
        const access = page.locator('nav [data-cta="nav"]');
        await expect(access).toBeInViewport({ ratio: 1 });
        await expect(page.getByRole("radio", { name: /166\/165/i })).toBeInViewport({ ratio: 1 });
        await access.click();
        await expect(page.locator('#waitlist-form input[name="email"]')).toBeInViewport({ ratio: 1 });
        if (width === 390)
          await expect(page.locator('#waitlist-form button[type="submit"]')).toBeInViewport({ ratio: 1 });
      }
    }
    await page.context().close();
  }
  await checkCatalogPrints();
  {
    const page = await open(390, true, "active");
    assert(await page.evaluate(() => matchMedia("(forced-colors: active)").matches));
    assert.deepEqual(await unmarkedChoices(page.locator("body")), [], "forced colors mark each current choice");
    await capture(page, "public-forced-390");
    await page.context().close();
  }
  for (const width of [390, 1280, 320, 768]) {
    const page = await open(width);
    const theme = page.getByRole("button", { name: "Appearance", exact: true });
    await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
    await capture(page, "public-dark-" + width);
    if (width === 390) {
      const art = await page.evaluate(() => {
        const images = performance.getEntriesByType("resource").filter((entry) => entry.initiatorType === "img");
        return {
          requests: images.length,
          bytes: images.reduce((sum, entry) => sum + entry.encodedBodySize, 0),
        };
      });
      console.log("First mobile visit, image requests and encoded body bytes:", art);
      assert.ok(
        art.requests === 1 && art.bytes > 0 && art.bytes < 50_000,
        "only the selected publisher example should load on entry, under 50 KB",
      );
    }
    await capture(page, "public-landing-dark-" + width, true);
    if (width === 390) {
      await expect(page.locator('#waitlist-form button[type="submit"]')).toBeInViewport({ ratio: 1 });
      await auditMain(page, "landing dark");
      const hand = page.getByRole("group", { name: "Explore three sets" });
      const left = hand.getByRole("radio", { name: /OP01-003/i });
      await left.tap();
      await expect(left).toBeChecked();
      await expect(hand.getByText("Monkey.D.Luffy")).toBeVisible();
      await shown(hand);
      await checkPrintFrame(hand);
      await capture(page, "hand-left");
      await left.press("ArrowRight");
      const center = hand.getByRole("radio", { name: /166\/165/i });
      await expect(center).toBeFocused();
      await center.press("ArrowRight");
      await expect(hand.getByRole("radio", { name: /137\/204/i })).toBeChecked();
      await expect(hand.getByText("Ariel - Whoseit Collector")).toBeVisible();
      await shown(hand);
      await checkPrintFrame(hand);
      await capture(page, "hand-right");
      await expect(page.locator('#waitlist-form input[value="both"]')).toBeChecked();
    }
    const nav = page.locator('[data-cta="nav"]');
    const themeBox = await theme.boundingBox();
    const navBox = await nav.boundingBox();
    assert.ok(Math.abs(themeBox.y - navBox.y) < 2, "navigation should fit in a single row");
    await checkSample(page, width, width === 390 ? "public-shipping" : null);
    await checkInvitation(page, width);
    const draft = page.locator('#waitlist-form input[type="email"]');
    await draft.fill("collector@example.test");
    await page.evaluate(() => window.scrollTo(0, 0));
    await choose(page, "Light", "Dark", "public-appearance-" + width);
    await expect(draft).toHaveValue("collector@example.test");
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(page.locator("html")).toHaveCSS("color-scheme", "light");
    await capture(page, "public-light-" + width);
    await capture(page, "public-landing-light-" + width, true);
    if (width === 390) {
      await auditMain(page, "landing light");
      await page.setViewportSize({ width, height: 664 });
      await checkLandingFit(page);
    }
    await checkInvitation(page, width);
    await nav.click();
    await expect(page.locator("#waitlist-form")).toBeInViewport();
    await page.locator('#waitlist-form label:has-text("Buy")').click();
    await expect(page.locator("h1:visible")).toHaveText("One card short of a full set?");
    await expect(page.locator('[data-variant-copy="seller_first_v2"]')).toBeVisible();
    await expect(page.locator('[data-variant-invitation="seller_first_v2"]')).toBeVisible();
    await expect(page.locator('#waitlist-form-final select[name="role"]')).toHaveValue("buy");
    await expect(page.locator('[data-sticky="mobile"]')).toBeHidden();
    await page.goBack();
    await expect(page).toHaveURL(origin + "/");
    if (width === 390) {
      await page.goto("/compare/ebay?price=40&cards=3");
      const amount = page.locator("#fee-calculator-price");
      await amount.fill("52");
      const result = page.locator('[data-public-presence-section="fee_calculator"] caption');
      await expect(result).toContainText("$156.00");
      // Order Protection comes off the order as its own line, and what is kept is before shipping.
      const calculator = page.locator('[data-public-presence-section="fee_calculator"]');
      await expect(calculator.getByRole("row", { name: /^Order Protection/ })).toContainText("$1.56");
      await expect(calculator.getByRole("row", { name: /^You keep before shipping/ })).toContainText("$141.06");
      await choose(page, "System", "Light", null, true, amount);
      await expect(page.locator("html")).not.toHaveAttribute("data-theme", /.+/);
      await expect(amount).toHaveValue("52");
      await expect(result).toContainText("$156.00");
    }
    await page.context().close();
  }
  for (const scripted of [true, false]) {
    const market = await open(390, scripted);
    for (const choice of ["dark", "light", "system"]) {
      const response = await market.goto("/market/twilight");
      assert.equal(response.status(), 200);
      assert.equal(response.headers()["cache-control"], "private, no-cache");
      await expect(market.locator("html")).toHaveAttribute("data-color-mode", choice);
      await expect(market.locator("html")).toHaveCSS("color-scheme", choice === "dark" ? "dark" : "light");
      await expect(market.getByRole("heading", { level: 1 })).toHaveText("Twilight Masquerade Elite Trainer Box");
      await expect(market.getByText("Starting at $43.25", { exact: true })).toBeInViewport({ ratio: 1 });
      const listings = market.getByRole("link", { name: "View active listings" });
      await expect(listings).toBeInViewport({ ratio: 1 });
      await expect(listings).toHaveAttribute("href", /\/items\/twilight$/);
      if (scripted) {
        await capture(market, "market-" + choice + "-390");
        await auditMain(market, "mobile " + choice);
      }
      if (choice === "dark") await choose(market, "Light", "Dark", null, scripted);
      if (choice === "light") await choose(market, "System", "Light", null, scripted);
    }
    const promos = market.getByRole("region", { name: "Marketplace announcements" });
    await expect(promos).toHaveCount(0);
    await market.getByRole("link", { name: "Home", exact: true }).click();
    await expect(market).toHaveURL(origin + "/");
    await expect(promos).toBeVisible();
    await market.goBack();
    await expect(market.getByRole("heading", { level: 1 })).toHaveText("Twilight Masquerade Elite Trainer Box");
    await expect(promos).toHaveCount(0);
    await market.context().close();
  }
  const history = await open(1280);
  await history.goto("/market/charizard");
  for (const choice of ["dark", "light"]) {
    await expect(history.getByRole("heading", { name: "Price history (USD)" })).toBeVisible();
    await expect(history.getByRole("heading", { name: "Market stats (CAD)" })).toBeVisible();
    await expect(history.getByText("Price unavailable", { exact: true })).toHaveCount(1);
    await capture(history, "market-" + choice + "-1280");
    await auditMain(history, "desktop " + choice);
    if (choice === "dark") await choose(history, "Light", "Dark", null);
  }
  await history.context().close();
  for (const width of [390, 1280, 320, 768]) await checkOtherPages(width);
  const noScript = await open(390, false);
  await choose(noScript, "Light", "Dark", null, false);
  await noScript.reload();
  await expect(noScript.locator("html")).toHaveAttribute("data-theme", "light");
  await choose(noScript, "System", "Light", null, false);
  await expect(noScript.locator("html")).not.toHaveAttribute("data-theme", /.+/);
  await expect(noScript.locator("html")).toHaveCSS("color-scheme", "light");
  await noScript.emulateMedia({ colorScheme: "dark" });
  await expect(noScript.locator("html")).toHaveCSS("color-scheme", "dark");
  await noScript.goto("/compare/ebay?price=40&cards=3");
  await choose(noScript, "Dark", "System", null, false);
  for (const [slug, title] of [
    ["one-piece-card-game", "Monkey.D.Luffy"],
    ["disney-lorcana", "Ariel - Whoseit Collector"],
    ["pokemon", "Bulbasaur"],
  ]) {
    await noScript.goto("/?game=" + slug);
    const panel = noScript.locator("[data-checklist]");
    await expect(panel.getByText(title)).toBeVisible();
    await expect(panel.locator('img[fetchpriority="high"]')).toBeVisible();
    await expect(panel.locator("img:visible")).toHaveCount(1);
    await shown(panel);
  }
  await noScript.goto("/");
  await noScript.locator('[data-cta="game_roster"][data-target="one-piece-card-game"]').tap();
  await expect(noScript).toHaveURL(origin + "/?game=one-piece-card-game#waitlist-form");
  await expect(noScript.locator("#waitlist-form")).toContainText("One Piece");
  await noScript.goBack();
  const print = noScript.getByRole("radio", { name: /OP01-003/i });
  await print.tap();
  await expect(print).toBeChecked();
  await checkPrintFrame(noScript.getByRole("group", { name: "Explore three sets" }));
  await checkSample(noScript, 390, null);
  await noScript.locator('[data-cta="nav"]').click();
  await expect(noScript.locator("#waitlist-form")).toBeInViewport();
  await noScript.context().close();
  await printsAsInLight(browser, origin, "terms", null, async (page) => {
    await page.goto("/terms");
    await expect(page.getByRole("button", { name: "Print", exact: false }).first()).toBeVisible();
    // The gold mark beside the name keeps the screen's shade on paper: its colors stay out of print.css.
    const marks = page.locator("svg:has(linearGradient)");
    await expect(marks.first()).toBeVisible();
    await marks.evaluateAll((all) => all.forEach((mark) => (mark.style.visibility = "hidden")));
  });
  assert.deepEqual(errors, []);
  console.log("Collector landing: four widths, both themes, keyboard, Back, waitlist role sync and no-script passed.");
} finally {
  await browser.close();
}
