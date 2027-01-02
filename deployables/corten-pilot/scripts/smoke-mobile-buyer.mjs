// Run only through tests::mobile_buyer_interactions. Its server and API are local fixtures.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { chromium, expect } from "@playwright/test";
import { looseFolds } from "./closed-folds.mjs";
import { coveredStops } from "./covered-stops.mjs";
import { fixturePicture } from "./fixture-pictures.mjs";
import { axeRules, paintedContrast, unmarkedChoices } from "./forced-colors.mjs";
import { menuWindowGivesFocusBack } from "./menu-windows.mjs";
import { readerZone, timesAreTheReaders, zoneIsKnown } from "./reader-zone.mjs";
import { createVisualEvidenceRecorder } from "./visual-evidence.mjs";

const origin = process.argv[2];
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const browser = await chromium.launch();
const evidence = createRequire(new URL("../../../infrastructure/playwright-evidence/package.json", import.meta.url));
const axe = createRequire(evidence.resolve("@axe-core/playwright"))("axe-core");
const errors = [];
const violations = [];
const visualEvidence = createVisualEvidenceRecorder({
  output: fileURLToPath(new URL("../../../artifacts/corten-pilot/visual-evidence-mobile-buyer.json", import.meta.url)),
  producer: "smoke-mobile-buyer",
});

async function open(javaScriptEnabled, reducedMotion, theme, forcedColors = "none") {
  const otherTheme = theme === "dark" ? "light" : "dark";
  const context = await browser.newContext({
    baseURL: origin,
    timezoneId: readerZone,
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    javaScriptEnabled,
    reducedMotion,
    forcedColors,
    // A system set the other way proves the saved choice wins. Forced colors always paint the system's.
    colorScheme: forcedColors === "active" ? theme : otherTheme,
    serviceWorkers: "block",
  });
  await context.addCookies([{ name: "chase_sets_color_mode", value: theme, url: origin, httpOnly: true }]);
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    const picture = fixturePicture(url);
    if (picture) return route.fulfill(picture);
    return url.origin === origin ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  page.on("pageerror", (error) => errors.push(error.message));
  assert.equal(await page.evaluate(() => matchMedia("(forced-colors: active)").matches), forcedColors === "active");
  return page;
}

async function checkChoices(page) {
  if (!(await page.evaluate(() => matchMedia("(forced-colors: active)").matches))) return;
  assert.deepEqual(await unmarkedChoices(page.locator("body")), [], page.url() + " marks each current choice");
}

async function visit(page, path) {
  const known = await zoneIsKnown(page);
  const response = await page.goto(path, { waitUntil: "domcontentloaded" });
  assert.equal(response?.status(), 200, path);
  await recordLoadingEvidence(page, path);
  await page.waitForLoadState("load"); // without a script only this waits for the styles
  await page.evaluate(() => document.fonts.ready);
  await checkChoices(page);
  if (known) await timesAreTheReaders(page);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), path + " overflow");
}

async function visitStatus(page, path, status) {
  const response = await page.goto(path, { waitUntil: "domcontentloaded" });
  assert.equal(response?.status(), status, `${path} (${response?.status()})`);
  await recordLoadingEvidence(page, path);
  await page.waitForLoadState("load"); // without a script only this waits for the styles
  await page.evaluate(() => document.fonts.ready);
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), path + " overflow");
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

async function capture(page, name, theme, js = true) {
  const forced = await page.evaluate(() => matchMedia("(forced-colors: active)").matches);
  await expect(page.locator("html")).toHaveCSS("color-scheme", forced ? "light dark" : theme);
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.allSettled(
      Array.from(document.images)
        .filter((img) => {
          const box = img.getBoundingClientRect();
          return box.height > 0 && box.top < innerHeight && box.bottom > 0;
        })
        .map((img) => img.decode()),
    );
  });
  const suffix = (js ? "" : "-no-script") + (forced ? "-forced" : "");
  const file = new URL(`../../../artifacts/corten-pilot/${name}${suffix}-${theme}.png`, import.meta.url);
  await visualEvidence.capture(page, fileURLToPath(file), {
    theme,
    state: /empty/i.test(name)
      ? "empty"
      : /error|not-found|missing/i.test(name)
        ? "error"
        : /loading/i.test(name)
          ? "loading"
          : "ready",
  });
}

// Drive real touch events so browser panning/cancellation competes with the gestures.
async function swipe(page, target, dx, dy, inspectDrag, scripted = true) {
  await target.scrollIntoViewIfNeeded();
  await target.evaluate(async (el) => {
    await Promise.allSettled(
      el
        .closest("dialog")
        ?.getAnimations()
        .map((a) => a.finished) ?? [],
    );
  });
  const box = await target.boundingBox();
  assert(box);
  const cdp = await page.context().newCDPSession(page);
  try {
    for (let i = 0; i <= 8; i++) {
      // Space the samples like a finger drag. A burst of same-frame CDP moves
      // makes Chromium suppress the next tap, even after a document reload.
      if (i && !scripted) {
        // There are no page animation callbacks without JS. Pace touch samples
        // in the driver at the same three frames per sample (60 Hz).
        await delay(50);
      } else if (i) {
        await page.evaluate(
          () =>
            new Promise((done) =>
              requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done))),
            ),
        );
      }
      const x = box.x + box.width / 2 + (dx * i) / 8;
      const y = box.y + box.height / 2 + (dy * i) / 8;
      await cdp.send("Input.dispatchTouchEvent", { type: i ? "touchMove" : "touchStart", touchPoints: [{ x, y }] });
      if (i === 5 && inspectDrag) await inspectDrag();
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await cdp.detach();
  }
}

async function checkCheckoutInset(page) {
  const cdp = await page.context().newCDPSession(page);
  const dock = page.getByRole("navigation", { name: "Marketplace", exact: true });
  // A full-page capture stretches the viewport; measure once the navigation is back on the screen.
  const foot = page.viewportSize().height;
  await expect
    .poll(async () => {
      const box = await dock.boundingBox();
      return box !== null && box.y + box.height <= foot;
    })
    .toBe(true);
  const before = await dock.boundingBox();
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom: 34 } });
  await expect.poll(async () => (await dock.boundingBox()).y).toBe(before.y - 34);
  const bar = page.locator(".checkout-page__bar");
  const top = (await dock.boundingBox()).y;
  const box = await bar.boundingBox();
  assert(box.y + box.height <= top, "checkout actions clear the phone navigation and home indicator");
  const actions = bar.locator("button:visible");
  assert((await actions.count()) > 0);
  for (const button of await actions.all()) {
    // What is at the button's middle instead of it, so a failure names what covers it. Pay now is off
    // until Stripe's fields load, and a kit button that is off lets the pointer through, so it is held
    // solid while asking what is on top there.
    const over = await button.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      el.style.pointerEvents = "auto";
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      el.style.pointerEvents = "";
      if (el.contains(hit)) return null;
      const at = `${Math.round(rect.y)} to ${Math.round(rect.bottom)} of ${innerHeight}`;
      return hit ? `${hit.localName}.${hit.className} at ${at}` : `nothing at ${at}`;
    });
    assert.equal(over, null, "checkout action receives taps");
  }
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: {} });
  await cdp.detach();
}

async function assertCheckoutRouteFrame(page, actionName) {
  await expect(page.locator("main")).toHaveCount(1);
  await expect(page.locator("main h1")).toHaveCount(1);
  await expect(page.locator("main h1")).toBeVisible();
  assert(
    (await page.getByRole("main").getByText(actionName, { exact: true }).count()) > 0,
    `${actionName} action missing`,
  );
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "checkout route overflow");
}

async function assertCheckoutRouteWidths(page) {
  const original = page.viewportSize();
  assert(original);
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: original.height });
    await expect(page.locator("main")).toHaveCount(1);
    await expect(page.locator("main h1")).toBeVisible();
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      `checkout route overflow at ${width}`,
    );
    if (width < 768) assert.deepEqual(await wrappedNavLabels(page), [], `phone navigation labels wrap at ${width}`);
    assert.equal(await unevenSteps(page, width < 640), null, `checkout steps at ${width}`);
  }
  await page.setViewportSize(original);
}

/**
 * What is wrong with the row of checkout steps: a step on a second line, a word broken in two or, on
 * a phone, a step the line does not reach.
 */
function unevenSteps(page, phone) {
  return page.evaluate((phone) => {
    const current = document.querySelector("main ol > li [aria-current='step']");
    if (!current) return null;
    const steps = [...current.closest("ol").children];
    const name = (li) => li.querySelector("a, span").firstChild.data.trim();
    const top = steps[0].getBoundingClientRect().top;
    const second = steps.find((li) => Math.abs(li.getBoundingClientRect().top - top) > 1);
    if (second) return `"${name(second)}" starts a second line`;
    for (const li of steps) {
      const text = li.querySelector("a, span").firstChild;
      for (const word of text.data.matchAll(/\S+/g)) {
        const range = document.createRange();
        range.setStart(text, word.index);
        range.setEnd(text, word.index + word[0].length);
        if (range.getClientRects().length > 1) return `"${word[0]}" is broken in two`;
      }
    }
    const loose = phone && steps.slice(1).find((li) => getComputedStyle(li, "::after").content === "none");
    return loose ? `no line leads to "${name(loose)}"` : null;
  }, phone);
}

/** The phone navigation's labels that do not fit on one line. */
async function wrappedNavLabels(page) {
  const entries = page.getByRole("navigation", { name: "Marketplace", exact: true }).locator("a, summary");
  await expect(entries.filter({ hasText: "Purchases" })).toBeVisible();
  return entries.evaluateAll((items) =>
    items
      .filter((item) =>
        [item, ...item.querySelectorAll("*")]
          .flatMap((element) => [...element.childNodes])
          .filter((node) => node.nodeType === Node.TEXT_NODE && node.nodeValue.trim())
          .some((node) => {
            const range = document.createRange();
            range.selectNodeContents(node);
            return range.getClientRects().length > 1;
          }),
      )
      .map((item) => item.textContent.trim()),
  );
}

async function assertCheckoutForcedColors(page, actionName) {
  assert(await page.evaluate(() => matchMedia("(forced-colors: active)").matches), "checkout forced-colors mode");
  // The phone bar and the desktop rail both draw this action; only the one on screen takes focus.
  const action = page.getByRole("main").locator("button:visible, a:visible").filter({ hasText: actionName }).first();
  await action.focus();
  await expect(action).toBeFocused();
  const focusStyle = await action.evaluate((el) => {
    const style = getComputedStyle(el);
    return { outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth };
  });
  assert.notEqual(focusStyle.outlineStyle, "none", "checkout keeps a visible forced-colors focus outline");
  assert(Number.parseFloat(focusStyle.outlineWidth) > 0, "checkout forced-colors focus outline has width");
}

// Holds the next page back, which is the only honest loading picture: the page that was left stays up
// and usable, and the line across the top says the next one is coming.
async function openWhileWaiting(page, path, press, name, theme) {
  let arrive;
  const held = new Promise((done) => (arrive = done));
  const next = (url) => url.origin === origin && url.pathname === path;
  await page.route(next, async (route) => {
    await held;
    await route.fallback();
  });
  const main = page.locator("main");
  const line = () =>
    main.evaluate((el) => {
      const style = getComputedStyle(el, "::before");
      return {
        drawn: style.content !== "none",
        opacity: Number(style.opacity),
        top: style.top,
        fills: Math.abs(Number.parseFloat(style.width) - document.documentElement.clientWidth) <= 1,
        delay: style.animationDelay.split(", ")[0],
        sweeps: style.animationName.includes("page-wait-sweep"),
      };
    });
  try {
    assert.equal((await line()).drawn, false, "no line while nothing is on its way");
    await press();
    await expect(main).toHaveAttribute("aria-busy", "true");
    await expect.poll(async () => (await line()).opacity).toBe(1);
    const reduced = await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
    assert.deepEqual(await line(), {
      drawn: true,
      opacity: 1,
      top: "0px",
      fills: true,
      delay: "0.2s",
      sweeps: !reduced,
    });
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "waiting overflow");
    await capture(page, name, theme);
  } finally {
    arrive();
  }
  await expect(main).not.toHaveAttribute("aria-busy");
  // The route stays: it now lets everything through, and removing it while the new page's pictures
  // are still being answered answers them twice.
  assert.equal((await line()).drawn, false, "the line goes when the page is drawn");
}

// How many lines a control's own words take: one, unless a word broke to fit.
const linesOf = (locator) =>
  locator.evaluateAll((all) =>
    all.map((el) => {
      const text = document.createRange();
      text.selectNodeContents(el);
      return new Set([...text.getClientRects()].map((box) => Math.round(box.top))).size;
    }),
  );

async function storefront(page, js, theme) {
  await visit(page, "/");
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  const words = page.locator("#search-words");
  const trigger = page.locator("#search-filter-trigger");
  const sheet = page.locator("#search-filters");
  const tiles = page.locator('[aria-labelledby="home-for-sale-heading"] li');
  const games = page.getByRole("region", { name: "Choose a game" }).getByRole("link");
  await expect(games).toHaveCount(2);
  await expect(tiles).toHaveCount(12);
  await expect(tiles.first().locator("h3 a")).toHaveAttribute("href", "/items/luna-plush");
  await expect(tiles.locator('form[method="post"]')).toHaveCount(0);
  await page
    .locator('.search-page__window img, [aria-labelledby="home-for-sale-heading"] li:nth-child(-n + 3) img')
    .evaluateAll((images) => Promise.all(images.map((image) => image.decode())));
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    await expect(page.locator('input[role="combobox"]:visible')).toHaveCount(1);
    await expect(words).toBeVisible();
    await expect(page.getByRole("main").getByRole("combobox", { name: "Marketplace search" })).toHaveAttribute(
      "placeholder",
      "Search catalog items...",
    );
    await expect(page.locator("h1 .brand-foil-text__foil")).toHaveCSS("background-image", /^linear-gradient\(/);
    await expect(trigger).toBeVisible();
    await expect(sheet).toBeHidden();
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "home at " + width);
    const first = await tiles.first().boundingBox();
    const second = await tiles.nth(1).boundingBox();
    assert(first && second && first.y === second.y && second.x > first.x, "shelf at " + width);
    const heading = await page.getByRole("heading", { name: "For sale now", exact: true }).boundingBox();
    assert(Math.abs(first.x - heading.x) <= 1, "the shelf starts at its heading's edge at " + width);
    await expect(tiles.locator('a:not([tabindex="-1"])')).toHaveCount(12);
    // A phone shows the games over its navigation without scrolling.
    if (width === 390) {
      const last = await games.last().boundingBox();
      const nav = await page.locator("nav").filter({ hasText: "Browse" }).last().boundingBox();
      assert(
        last.y + last.height <= nav.y,
        "the games end at " + (last.y + last.height) + ", over the navigation at " + nav.y,
      );
    }
    const rail = page.locator(".orientation-rail__orientation-rail");
    const lead = await rail.getByRole("heading", { level: 2 }).boundingBox();
    const choices = await rail.getByRole("list").boundingBox();
    assert.equal(lead.y + lead.height <= choices.y, width < 1280, "the rail's heading leads its choices at " + width);
    if (js && (width === 390 || width === 1280)) await capture(page, width === 390 ? "catalog" : "catalog-wide", theme);
  }
  await trigger.click();
  await sheet.locator('[command="close"]').click();
  await expect(trigger).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 });
  if (js) {
    await words.fill("twilight");
    const options = page.locator('#catalog-search-list [role="option"]');
    await expect(options.last()).toContainText("Twilight Masquerade");
    // The old item cannot be selected while waiting for the next suggestions.
    await words.fill("orbit");
    assert.equal(await options.count(), 1);
  }
  if (!js) await words.fill("orbit");
  if (js) {
    await expect(page.locator("#catalog-search-list")).toBeVisible();
    await words.press("Escape");
    await expect(page.locator("#catalog-search-list")).toBeHidden();
  }
  if (js) {
    await words.tap();
    await words.fill("orbit");
    await page.getByRole("option", { name: "Search for 'orbit'", exact: true }).tap();
  } else {
    await words.press("Enter");
  }
  await page.waitForURL((url) => url.pathname === "/search" && url.searchParams.get("q") === "orbit");
  const first = page.locator("#result-1");
  await expect(first).toContainText("Luna plush");
  await expect(first).toContainText("26.90");
  await expect(first.locator('button[aria-label^="Add "]')).toBeVisible();
  const second = page.locator("#result-2");
  await expect(second).toContainText("Lunar Tides");
  // Cards rise into place one after another, so compare the row once it has settled.
  await expect
    .poll(async () => Math.abs((await first.boundingBox()).y - (await second.boundingBox()).y))
    .toBeLessThan(0.1);
  if (js) await capture(page, "catalog-results", theme);
  await page.evaluate(() => scrollTo({ top: 380, behavior: "instant" }));
  assert((await page.evaluate(() => scrollY)) > 120);
  await expect(words).toBeInViewport({ ratio: 1 });
  await expect(trigger).toBeInViewport({ ratio: 1 });
  await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
  const detail = first.locator("h3 a");
  if (js) await openWhileWaiting(page, "/items/luna-plush", () => detail.click(), "item-loading", theme);
  else await detail.click();
  await page.waitForURL((url) => url.pathname === "/items/luna-plush");
  await expect(page.locator("h1")).toHaveText("Luna plush");
  await expect(page.locator(".market-nav__search-slot input")).toBeVisible();
  await page.goBack({ waitUntil: "commit" });
  await expect(words).toHaveValue("orbit");
  if (js) {
    await page.evaluate(() => window.navigation.transition?.finished);
    // Corten gives focus back to the link that was opened. After a tap it must not look like a keyboard stop.
    assert(
      await page.evaluate(() => document.querySelector(":focus-visible") === null),
      "a tap returns without a ring",
    );
    await page.evaluate(() => scrollTo({ top: 160, behavior: "instant" }));
    await expect(detail).toBeInViewport({ ratio: 1 });
    await detail.focus();
    const beforeDetail = await page.evaluate(() => scrollY);
    assert(beforeDetail > 0, "The keyboard round trip must start below the top");
    await page.keyboard.press("Enter");
    await expect(page.locator("h1")).toHaveText("Luna plush");
    await page.goBack({ waitUntil: "commit" });
    await expect(words).toHaveValue("orbit");
    await expect(detail).toBeFocused();
    await expect(detail).toBeInViewport();
    assert(Math.abs((await page.evaluate(() => scrollY)) - beforeDetail) <= 1, "Back moved the search results");
    await page.keyboard.press("Tab");
    await expect(first.locator(":focus")).toHaveCount(1);
    await expect(detail).not.toBeFocused();
  }
  const longQuery = "collector edition ".repeat(6) + "XL";
  await words.fill(longQuery);
  if (js) {
    await expect(page.locator("#catalog-search-list")).toContainText(longQuery);
    await words.press("ArrowDown");
  }
  await words.press("Enter");
  await page.waitForURL((url) => url.searchParams.get("q") === longQuery);
  await expect(words).toHaveValue(longQuery);
  await page.setViewportSize({ width: 320, height: 640 });
  await visit(page, "/search?q=orbit");
  const intents = await linesOf(page.locator(".search-page__intents > a"));
  assert(intents.length >= 6 && intents.every((lines) => lines === 1), "Buy, Sell and Watch keep their words whole");
  await page.setViewportSize({ width: 768, height: 1024 });
  const actions = page.locator(".item-tile__tile .search-page__intents");
  await page
    .locator(".item-tile__tile h3 a")
    .first()
    .evaluate((title) => title.append(" with a much longer printed name than its neighbor".repeat(2)));
  const [first768, second768] = [await actions.nth(0).boundingBox(), await actions.nth(1).boundingBox()];
  assert(first768.x < second768.x, "two results share a row at 768");
  assert(
    Math.abs(first768.y + first768.height - second768.y - second768.height) <= 1,
    "Buy, Sell and Watch line up across a row whatever stands above them",
  );
  await page.setViewportSize({ width: 320, height: 640 });
  await visit(page, "/search?q=one-print");
  const summary = "1 result in All Categories";
  await expect(page.locator(".search-page__summary")).toHaveText(summary);
  await trigger.tap();
  await expect(sheet.getByText(summary, { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect(trigger).toBeFocused();
  await page.setViewportSize({ width: 390, height: 844 });
}

// Browse with open offers is for selling: Sell leads, the asking price says it is one, and the item opens on its
// Sell side. Back finds the results as they were.
async function browseToSell(page, js, theme) {
  const tile = page.locator("#result-1");
  const links = tile.locator(".search-page__intents > a");
  const sells = async (where) => {
    await expect(links, where).toHaveText(["Sell", "Buy", "Watch"]);
    await expect(tile.locator(".search-page__price"), where).toHaveText("For sale from $26.90");
  };
  for (const [width, height] of [
    [320, 640],
    [1280, 900],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await visit(page, "/search?marketActivity=offers");
    await sells("at " + width);
    assert(
      (await linesOf(links)).every((lines) => lines === 1),
      "Sell, Buy and Watch keep their words whole at " + width,
    );
    const edges = await links.evaluateAll((all) => all.map((link) => getComputedStyle(link).borderTopColor));
    assert(edges[0] !== edges[1] && edges[1] === edges[2], "only Sell is outlined at " + width);
    if (js && width !== 320) await capture(page, "search-offers-" + width, theme);
  }
  await tile.locator("h3 a").click();
  await page.waitForURL((url) => url.pathname === "/items/luna-plush" && url.searchParams.get("market") === "sell");
  await expect(page.locator("h1")).toHaveText("Luna plush");
  // The held dock names the side on a phone, the switcher beside the rail on a wide screen.
  await expect(page.locator('#item-dock a[aria-current="page"]:visible')).toHaveText("Sell");
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(page.locator('[data-market-intents] a[aria-current="page"]:visible')).toHaveText("Sell");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goBack({ waitUntil: "commit" });
  await sells("after Back");
}

// A young market: one item for sale, an item without a picture, and one nobody sells.
async function emptyCatalog(page, js, theme) {
  await visit(page, "/");
  const tiles = page.locator('[aria-labelledby="home-for-sale-heading"] li');
  await tiles.evaluateAll((all) => all.slice(1).forEach((tile) => tile.remove()));
  for (const [width, height] of [
    [390, 844],
    [1280, 900],
  ]) {
    await page.setViewportSize({ width, height });
    const tile = await tiles.first().boundingBox();
    const shelf = await tiles.first().locator("..").boundingBox();
    assert(
      tile.width <= shelf.width * 0.76 && tile.height <= height * 0.6,
      "a lone item keeps a tile's size at " + width,
    );
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await visit(page, "/items/unpictured");
  const missing = page.locator(".item-detail__media [data-missing-picture]");
  await expect(missing.getByText("No image yet", { exact: true })).toBeVisible();
  const picture = await missing.boundingBox();
  const choices = await page.locator("#choose-options").boundingBox();
  assert(picture.height <= 260 && choices.y <= 844 * 0.8, "an item without a picture opens on its choices");
  await visit(page, "/items/unlisted");
  await expect(page.locator("#market-summary")).toHaveText("Lowest priceNo listings");
  await expect(page.getByRole("link", { name: "Select options", exact: true })).toHaveCount(1);
  if (js) await capture(page, "catalog-item-unlisted", theme);
  await visit(page, "/items/unlisted?dimension.dim_form=chc_raw&dimension.dim_condition=chc_nm");
  await expect(page.locator("#item-dock")).toContainText("No listings");
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "an unsold product fits");
  if (js) await capture(page, "catalog-product-unlisted", theme);
  // Someone who chose Sell to make an offer is one link from the offer.
  for (const [width, height] of [
    [1280, 900],
    [390, 844],
  ]) {
    await page.setViewportSize({ width, height });
    await visit(page, "/items/unlisted?market=sell&dimension.dim_form=chc_raw&dimension.dim_condition=chc_nm");
    const none = page.getByText("There are no offers to accept right now.", { exact: true });
    await none.scrollIntoViewIfNeeded();
    await expect(page.getByText("Want to buy it? Make an offer", { exact: true })).toBeVisible();
    if (js) await capture(page, "catalog-sell-unwanted-" + width, theme);
    await page.getByRole("link", { name: "Make an offer", exact: true }).click();
    await expect(page).toHaveURL(/#make-offer$/);
    assert(!new URL(page.url()).searchParams.has("market"), "the offer is on the Buy side");
    const offer = page.locator("#make-offer");
    await expect(offer.locator("summary")).toBeInViewport({ ratio: 1 });
    await offer.locator("summary").click();
    await expect(offer.locator("#offer-price")).toBeVisible();
  }
}

// A set's items: two tiles to a row on a phone, none of them pushing the page sideways, each with a
// title that can be tapped.
async function setPage(page) {
  for (const [width, height] of WIDTHS) {
    await page.setViewportSize({ width, height });
    await visit(page, "/sets/base-set");
    await expect(page.locator("h1")).toHaveText("Base Set");
    const tiles = page.locator("main ol > li");
    await expect(tiles).toHaveCount(2);
    const [first, second] = [await tiles.nth(0).boundingBox(), await tiles.nth(1).boundingBox()];
    assert(first.y === second.y && second.x >= first.x + first.width, "a set's tiles share a row at " + width);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "a set at " + width);
    for (const link of await page.locator("main ol h3 a, main p > a, main nav a").all())
      assert((await link.boundingBox()).height >= 40, "a set's links can be tapped at " + width);
    await page.getByRole("link", { name: "Unlimited (2)" }).click();
    await expect(page.locator("h1")).toHaveText("Base Set Unlimited");
    await expect(tiles).toHaveCount(1);
    await expect(page.getByRole("link", { name: "Unlimited (2)" })).toHaveAttribute("aria-current", "page");
  }
  await page.setViewportSize({ width: 390, height: 844 });
}

// A game's page: its newest sets in the first screen of a phone, nothing pushed sideways, each link tall
// enough to tap, and all of its sets narrowed by a name with or without a script.
async function gamePage(page, js, theme) {
  for (const [width, height] of WIDTHS) {
    await page.setViewportSize({ width, height });
    await visit(page, "/games/pokemon");
    await expect(page.locator("h1")).toHaveText("Pok\u00e9mon Trading Card Game");
    const newest = page.getByRole("region", { name: "Newest sets" }).getByRole("link");
    await expect(newest).toHaveCount(6);
    await expect(page.locator('input[type="search"]:visible')).toHaveCount(2);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), "a game at " + width);
    for (const link of await page.locator("main section a:visible, main header a").all())
      assert((await link.boundingBox()).height >= 24, "a game's links can be tapped at " + width);
    const cut = await page
      .locator("main li a")
      .evaluateAll((links) => links.filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => el.textContent));
    assert.deepEqual(cut, [], "a game's links are whole at " + width);
    if (width === 390) assert((await newest.first().boundingBox()).y < 620, "a set is in a phone's first screen");
    if (js) await capture(page, "game-" + width, theme);
    const find = page.getByRole("searchbox", { name: "Find a set" });
    await find.scrollIntoViewIfNeeded();
    if (js) await capture(page, "game-sets-" + width, theme);
    await find.fill("gallery");
    await page.getByRole("button", { name: "Find", exact: true }).click();
    await expect(page.getByText('Found for "gallery": 1.')).toBeVisible();
    await expect(page.getByRole("link", { name: /Galarian Gallery/ })).toBeVisible();
    await expect(find).toHaveValue("gallery");
  }
  await page.setViewportSize({ width: 390, height: 844 });
}

// Cards that differ only in their printing are told apart wherever they are offered, and the longest
// printing's name is whole in the narrowest tile.
const longest = "Premium Parallel Set - Master Ball";
async function printings(page, js, theme) {
  const show = (at) => at.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  for (const [width, height] of WIDTHS) {
    await page.setViewportSize({ width, height });
    await visit(page, "/search?q=printings");
    const tiles = page.locator("#results > li");
    for (const [n, printing] of ["Nonfoil", "Foil", "Standard Set", longest].entries())
      await expect(tiles.nth(n).getByText(printing, { exact: true })).toBeVisible();
    const name = tiles.nth(3).getByText(longest, { exact: true });
    const { lines, whole } = await name.evaluate((el) => {
      const [box, tile] = [el.getBoundingClientRect(), el.closest("li").getBoundingClientRect()];
      const words = document.createRange();
      words.selectNodeContents(el);
      const text = words.getBoundingClientRect();
      return {
        lines: Math.round(box.height / parseFloat(getComputedStyle(el).lineHeight)),
        whole:
          text.right <= tile.right + 1 && text.bottom <= box.bottom + 1 && getComputedStyle(el).overflow === "visible",
      };
    });
    assert(whole, "the longest printing is whole at " + width);
    if (width === 320) assert(lines > 1, "the longest printing takes more than a line at 320");
    // The tiles in the long one's row end level. Cards rise into place one after another, so this
    // waits for the row to settle.
    await expect
      .poll(() =>
        tiles.evaluateAll((all) => {
          const top = Math.round(all[3].getBoundingClientRect().top);
          const row = all.filter((tile) => Math.abs(tile.getBoundingClientRect().top - top) <= 1);
          const feet = row.map((tile) => tile.querySelector(".search-page__intents").getBoundingClientRect().bottom);
          return row.length > 1 && Math.max(...feet) - Math.min(...feet) <= 1;
        }),
      )
      .toBe(true);
    if (js) await capture(page, "printing-browse-" + width, theme);
    await show(tiles.nth(3));
    if (js) await capture(page, "printing-browse-long-" + width, theme);

    await visit(page, "/items/master-ball");
    const head = page.locator(".item-detail__identity");
    await expect(head.getByText(longest, { exact: true })).toBeVisible();
    if (js) await capture(page, "printing-item-" + width, theme);
    await visit(page, "/items/charizard");
    const like = page.getByRole("region", { name: "More like this" });
    await expect(like.getByText("Standard Set Foil", { exact: true })).toBeVisible();
    await show(like);
    if (js) await capture(page, "printing-similar-" + width, theme);
    await visit(page, "/items/box");
    const inside = page.getByRole("region", { name: "What's inside" });
    await expect(inside.getByRole("listitem")).toHaveCount(4);
    await expect(inside.getByText("Quantity: 2", { exact: true })).toBeVisible();
    await show(inside);
    if (js) await capture(page, "contents-inside-" + width, theme);
    const products = page.getByRole("region", { name: "Comes in" });
    await expect(products.getByRole("link", { name: /The case/ })).toBeVisible();
    await show(products);
    if (js) await capture(page, "contents-comes-in-" + width, theme);

    // Where money is spent: the bulk add, a listing, its seller's page, checkout start, the cart
    // and checkout. The last three read the printing by the item's id.
    const start = new URLSearchParams({
      source: "buy-now",
      listingId: "printed-4",
      catalogItemId: "cat_printed_4",
      itemTitle: "Pikachu",
      itemSubtitle: "Scarlet & Violet 151 #25",
      quantity: "1",
      priceAmount: "749.00",
      priceCurrencyCode: "USD",
      sellerName: "Chase Sets",
    });
    for (const [place, path, session, count = 1] of [
      ["bulk", "/search/cart?q=printings"],
      ["listing", "/listings/printed-4"],
      ["seller", "/accounts/printings"],
      ["checkout-start", "/checkout/buy/readiness?" + start],
      ["cart", "/account/cart", "buyer", 2],
      ["checkout", "/checkout/buy/session/chk_1", "payer"],
    ]) {
      if (session) await page.context().addCookies([{ name: "chase_sets_session", value: session, url: origin }]);
      await visit(page, path);
      // A phone folds checkout's summary above the form.
      if (place === "checkout" && width < 1024) await page.locator("[data-phone-summary] > summary").click();
      // The bulk add is a sheet over results that say it too.
      const region = page.locator(place === "bulk" ? "#bulk-cart" : "main");
      const shown = region.getByText(longest, { exact: true }).filter({ visible: true });
      await expect(shown).toHaveCount(count);
      const said = shown.first();
      const fits = await said.evaluate((el) => {
        const words = document.createRange();
        words.selectNodeContents(el);
        const [text, box] = [words.getBoundingClientRect(), el.getBoundingClientRect()];
        return text.right <= box.right + 1 && document.documentElement.scrollWidth <= innerWidth + 1;
      });
      assert(fits, "the longest printing is whole on " + place + " at " + width);
      if (place !== "listing") await show(said);
      if (js) await capture(page, "printing-" + place + "-" + width, theme);
    }
    await page.context().clearCookies({ name: "chase_sets_session" });
  }
  await page.setViewportSize({ width: 390, height: 844 });
  if (!js) return;
  await page.locator(".market-nav__search-slot input").fill("slime");
  const suggested = page.locator('#header-search-list [role="option"]');
  await expect(suggested.nth(1)).toContainText("Magic 2011 #161 \u00b7 Nonfoil");
  await expect(suggested.nth(2)).toContainText("Magic 2011 #161 \u00b7 Foil");
  await capture(page, "printing-suggestions-390", theme);
}

// An outline button is filled with `--background`. In the page that is a card's color, in both modes
// and also in the feature that is always dark, where the theme sets the name again.
async function outlineFill(page, theme) {
  await visit(page, "/");
  const [main, dark] = await page.evaluate(() =>
    ["main", 'main [data-theme="dark"]'].map((at) => {
      const style = getComputedStyle(document.querySelector(at));
      return ["--background", "--color-surface"].map((name) => style.getPropertyValue(name).trim());
    }),
  );
  for (const [fill, card] of [main, dark]) assert(fill && fill === card, "outline fill " + fill + ", card " + card);
  if (theme === "light") assert.notEqual(dark[0], main[0], "the dark feature keeps a dark fill on a light page");
}

const WIDTHS = [
  [320, 640],
  [390, 844],
  [768, 1024],
  [1280, 900],
];

// Games name their categories alike ("Singles"), so each place says which game's one is.
async function categoryNames(page, js, theme) {
  const sheet = page.locator("#search-filters");
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
  for (const [width, height] of WIDTHS) {
    await page.setViewportSize({ width, height });
    const at = async (name) => {
      assert(await fits(), name + " fits at " + width);
      if (js) await capture(page, name + "-" + width, theme);
    };
    await visit(page, "/");
    await at("category-home");
    await visit(page, "/categories/singles-x1");
    await expect(page.getByRole("heading", { name: "Newest sets" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "For sale now" })).toBeVisible();
    await at("category-opened");
    await visit(page, "/categories/singles-magic");
    await expect(page.locator("main h1")).toHaveText("Search results in Magic: The Gathering Singles");
    await at("category-page");
    if (width < 1024) await page.locator("#search-filter-trigger").click();
    const games = sheet.locator("ul[aria-labelledby^=game-name]:visible");
    await expect(games).toHaveCount(6);
    await expect(games.nth(1).locator("[aria-current=page]")).toHaveText(/Magic: The Gathering\s+Singles \(602\)/);
    const heights = await sheet
      .locator("p[id^=game-name]:visible")
      .evaluateAll((names) => names.map((el) => Math.round(el.getBoundingClientRect().height)));
    assert.equal(heights.length, 6);
    assert.equal(new Set(heights).size, 1, "game names with and without a page take the same space: " + heights);
    await expect(sheet.getByRole("link", { name: "Pokemon TCG Sealed Products (3)", exact: true })).toBeHidden();
    await at("category-filters");
    await sheet.getByText("Show more", { exact: true }).first().click();
    await expect(sheet.getByRole("link", { name: "Pokemon TCG Sealed Products (3)", exact: true })).toBeVisible();
    await games.nth(0).evaluate((el) => el.parentElement.scrollIntoView({ block: "start", behavior: "instant" }));
    await at("category-filters-all");
    if (width < 1024) await sheet.locator('[command="close"]').click();

    // A typed name that games share asks which.
    await visit(page, "/search?category=singles");
    assert.equal(new URL(page.url()).pathname, "/categories/Singles");
    const which = page.getByRole("list", { name: "There's more than one Singles category" });
    await expect(which.getByRole("link")).toHaveCount(5);
    await at("category-shared");

    await visit(page, "/search?q=absent-print");
    await expect(page.getByRole("list", { name: "Browse categories" }).getByRole("link")).toHaveCount(3);
    await at("category-none-empty");

    await visit(page, "/items/charizard?book=details");
    await expect(page.getByRole("navigation", { name: "Breadcrumb" }).getByRole("listitem")).toHaveText([
      "Home",
      "Pokemon TCG",
      "Singles",
      "Charizard",
    ]);
    await at("category-item");
    const named = page.getByText("Pokemon TCG Singles, Fire", { exact: true });
    await named.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await at("category-item-details");
  }
  await page.setViewportSize({ width: 390, height: 844 });
}

// Inspect the public gallery independently of the catalog and the purchase form.
async function listingEvidence(page, js, theme) {
  await visit(page, "/listings/halo-signal");
  const purchase = page.locator('[aria-labelledby="listing-buy-heading"]');
  await expect(purchase).toHaveCSS("display", "flex");
  await expect(purchase).toHaveCSS("flex-direction", "column");
  const actions = purchase.locator(".foil-panel__action");
  await expect(actions).toHaveCount(2);
  for (const action of await actions.all()) {
    const bounds = await action.boundingBox();
    assert(bounds && bounds.height >= 44 && bounds.width >= 44, "Listing action needs a full touch target");
  }
  const panel = page.locator(".listing-evidence__panel");
  const shot = panel.locator(".listing-evidence__shot:visible");
  const choices = panel.getByRole("radio");
  await expect(panel).toContainText("IF-80214");
  await expect(choices).toHaveCount(2);
  await expect(shot).toHaveAttribute("alt", "Halo Signal front");
  await shot.evaluate((img) => img.decode());
  const thumbs = await panel.locator("label").last().boundingBox();
  const tabs = await page.locator(".market-nav__phone").boundingBox();
  assert(thumbs && tabs && thumbs.y + thumbs.height <= tabs.y, "Seller photo choices clear the bottom navigation");
  await expect(panel.getByRole("link", { name: "Refresh photos" })).toHaveAttribute("href", "/listings/halo-signal");
  if (js) {
    await auditPanel(page, panel, "Seller evidence", theme);
    await auditPanel(page, purchase, "Listing purchase", theme);
    await capture(page, "listing-evidence", theme);
    await swipe(page, shot, -85, 0);
    await expect(choices.last()).toBeChecked();
    await swipe(page, shot, 85, 0);
    await expect(choices.first()).toBeChecked();
  } else {
    await choices.last().tap();
    await expect(choices.last()).toBeChecked();
    await choices.first().tap();
  }
  await choices.first().press("ArrowRight");
  await expect(shot).toHaveAttribute("alt", "Halo Signal back");
  await shot.evaluate((img) => img.decode());
  await choices.last().press("ArrowLeft");
  await expect(choices.first()).toBeChecked();
  const jump = page.getByRole("link", { name: "Buying options" });
  await page.setViewportSize({ width: 390, height: 568 });
  await jump.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator("#listing-buy-heading")).toBeFocused();
  await expect(page.locator("#listing-buy-heading")).toBeInViewport();
  // With a script the header slides away once the page has moved, so both are read at the same moment.
  const clear = () =>
    page.evaluate(() => {
      const heading = document.querySelector("#listing-buy-heading").getBoundingClientRect();
      const header = document.querySelector('[data-shell-header-box="painted"]').getBoundingClientRect();
      return Math.round(heading.top - header.bottom);
    });
  await expect.poll(clear, "Purchase heading obscured by the sticky header").toBeGreaterThanOrEqual(0);
  if (js) {
    await page.setViewportSize({ width: 390, height: 844 });
    await capture(page, "listing-options", theme);
  }
  await page.goBack({ waitUntil: "commit" });
  await expect(page).toHaveURL(origin + "/listings/halo-signal");
  // Reporting waits at the foot of the page behind its title: the form shows once the buyer opens it.
  const report = page.locator('section[aria-label="Report Listing"]');
  await expect(report.locator("form")).toBeHidden();
  for (const width of [320, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    if (width === 1280) await expect(jump).toBeHidden();
    else await expect(jump).toBeVisible();
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      "Listing overflow at " + width,
    );
    if (js) {
      await report.scrollIntoViewIfNeeded();
      await capture(page, "listing-report-" + width, theme);
    }
    if (js && width === 1280) {
      await page.evaluate(() => scrollTo(0, 0));
      await capture(page, "listing-evidence-wide", theme);
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await report.locator("summary").tap();
  await expect(report.locator("form")).toBeVisible();
  if (js) await capture(page, "listing-report-open", theme);
  await visit(page, "/listings/luna-pair");
  await expect(panel).toContainText("Yours may differ");
  await expect(panel.locator(".listing-evidence__grade")).toHaveCount(0);
  await visit(page, "/items/charizard?dimension.dim_form=chc_graded&dimension.dim_grade=chc_grade_7");
  await expect(panel).toHaveCount(0);
  await page.getByRole("link", { name: "Check seller photos" }).click();
  await expect(panel).toContainText("IF-70214");
  await expect(panel).toContainText("added photos to this listing");
  await expect(choices).toHaveCount(0);
  await expect(page.locator('form:has(button[value="add-listing"]) input[name="lock"]')).toHaveValue("lst_psa");
  await page.goBack({ waitUntil: "commit" });
  await expect(page.getByRole("link", { name: "Check seller photos" })).toBeVisible();
}

// Inspect the product detail surface itself, not only the links that lead to it.
async function itemDetail(page, js, theme, forcedColors = "none") {
  await visit(page, "/items/charizard?dimension.dim_form=chc_graded&dimension.dim_grade=chc_grade_7");
  const detail = page.locator('[data-surface-role="item-detail"]');
  const title = page.getByRole("heading", { level: 1 });
  const dock = page.locator("#item-dock");
  await expect(detail).toHaveCount(1);
  await expect(title).toContainText("Charizard");
  await expect(page.getByRole("heading", { name: "Market activity", exact: true })).toBeVisible();
  await expect(page.locator("#similar-items")).toBeVisible();
  assert.equal(
    await page.evaluate(() => matchMedia("(forced-colors: active)").matches),
    forcedColors === "active",
    "item detail forced-colors mode",
  );
  if (forcedColors === "active") {
    const focusTarget = page.locator('#item-dock a:visible, [aria-label="Choose market intent"] a:visible').first();
    await page.evaluate(() => document.activeElement?.blur());
    let keyboardFocused = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      await page.keyboard.press("Tab");
      if (await focusTarget.evaluate((element) => document.activeElement === element)) {
        keyboardFocused = true;
        break;
      }
    }
    assert(keyboardFocused, "item detail intent control receives keyboard focus");
    assert(
      await focusTarget.evaluate((element) => element.matches(":focus-visible")),
      "item detail focus is keyboard-visible",
    );
    const focusStyle = await focusTarget.evaluate((element) => {
      const style = getComputedStyle(element);
      return { outlineStyle: style.outlineStyle, outlineWidth: style.outlineWidth };
    });
    assert.notEqual(focusStyle.outlineStyle, "none", "item detail keeps a visible forced-colors focus outline");
    assert(Number.parseFloat(focusStyle.outlineWidth) > 0, "item detail forced-colors focus outline has width");
  }

  for (const [width, height] of [
    [320, 640],
    [390, 844],
    [768, 1024],
    [1280, 900],
  ]) {
    await page.setViewportSize({ width, height });
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      "item detail overflow at " + width,
    );
    // The best listing's card leads with its price, so the market is one row, not a second card.
    const strip = page.locator("#market-summary");
    const tops = await strip
      .locator("#market-price, dt")
      .evaluateAll((labels) => labels.map((label) => label.getBoundingClientRect().top));
    assert(Math.max(...tops) - Math.min(...tops) < 4, "item detail market strip wraps at " + width + ": " + tops);
    if (js && width === 320) {
      await strip.evaluate((element) => element.scrollIntoView({ block: "center" }));
      await capture(page, "item-market-small", theme);
      await page.evaluate(() => scrollTo(0, 0));
    }
    const controls = page.locator(
      '#item-dock a:visible, #item-dock button:visible, [aria-label="Choose market intent"] a:visible, .market-col button:visible',
    );
    for (const control of await controls.all()) {
      const box = await control.boundingBox();
      if (box && box.width > 0 && box.height > 0) {
        assert(box.height >= 40 && box.width >= 40, "item detail control is too small at " + width);
      }
    }
    // One place offers Buy, Sell and Make an offer at a time: the held dock on tall phones and
    // tablets, the in-page switcher where the dock would cover a short screen or beside the rail.
    const switcher = page.locator("[data-market-intents]");
    if (width < 1280 && height > 768) {
      await expect(dock).toBeVisible();
      await expect(dock.locator("a, button").first()).toBeInViewport({ ratio: 1 });
      await expect(switcher).toBeHidden();
    } else if (width < 1280) {
      await expect(dock).toHaveCSS("position", "static");
      await expect(switcher).toBeVisible();
    } else {
      await expect(dock).toBeHidden();
      await expect(switcher).toBeVisible();
    }
    await checkChoices(page);
    if (js && (width === 390 || width === 1280)) {
      await auditPanel(page, detail, "Item detail " + width, theme);
      await capture(page, width === 390 ? "item-detail" : "item-detail-wide", theme);
    }
  }
}

// Exercise the rendered forms against the loopback readiness and session APIs only.
async function inspectCart(page, js, theme) {
  const first = page.locator("[data-cart-line]").first();
  const bar = page.locator(".cart-item__bar");
  const offer = page.locator(".cart-item__savings");
  const toggle = offer.locator("summary");
  const lower = page.getByRole("button", { name: "Use lower price" });
  const loading = await page.evaluate(() => {
    const [nav] = performance.getEntriesByType("navigation");
    return { documentBytes: nav.decodedBodySize, domReadyMs: Math.round(nav.domContentLoadedEventEnd) };
  });
  console.log("Cart loopback load:", theme, js, JSON.stringify(loading));
  for (const [width, height] of [
    [390, 844],
    [320, 640],
    [768, 1024],
    [1024, 768],
    [1280, 900],
  ]) {
    await page.setViewportSize({ width, height });
    await page.evaluate(() => document.fonts.ready);
    const item = await first.boundingBox();
    const price = await first.locator("[data-price]").boundingBox();
    const checkout = await bar.boundingBox();
    assert(item && checkout && price);
    const quantity = await first.locator("form", { has: page.locator("[data-quantity]") }).evaluate((form) => {
      const column = form.getBoundingClientRect();
      const boxes = Array.from(form.querySelectorAll("button, input"), (el) => el.getBoundingClientRect()).filter(
        (box) => box.width > 0,
      );
      return {
        count: boxes.length,
        spill: Math.max(...boxes.flatMap((box) => [box.right - column.right, column.left - box.left])),
        smallest: Math.min(...boxes.flatMap((box) => [box.width, box.height])),
      };
    });
    assert(quantity.count > 0, "no quantity control was measured at " + width);
    assert(quantity.spill <= 1, "quantity controls leave their column by " + quantity.spill + "px at " + width);
    assert(quantity.smallest >= 43.5, "a quantity control is only " + quantity.smallest + "px at " + width);
    const visible = Math.min(height, checkout.y);
    if (width < 768) {
      const nav = await page.locator(".market-nav__phone").boundingBox();
      assert(nav);
      assert(price.y + price.height <= Math.min(visible, nav.y), "first price visible at " + width);
      if (width === 390) {
        if (js) await capture(page, "catalog-cart", theme);
        console.log(
          "Cart geometry:",
          theme,
          js,
          JSON.stringify({ itemBottom: item.y + item.height, checkoutTop: checkout.y, navTop: nav.y }),
        );
        assert(item.y + item.height <= visible, "first line and quantity visible above checkout");
        assert(checkout.y + checkout.height <= nav.y, "checkout sits above navigation");
        const buttons = await first.locator("button:visible").evaluateAll((nodes) =>
          nodes.map((button) => {
            const { width, height } = button.getBoundingClientRect();
            return { width, height };
          }),
        );
        assert(buttons.length >= 2 && buttons.every(({ width, height }) => width >= 44 && height >= 44));
      }
    }
    if (width >= 1024) {
      assert(checkout.x >= item.x + item.width && checkout.y + checkout.height < height, "order rail beside items");
      if (width === 1280 && js) await capture(page, "catalog-cart-wide", theme);
    }
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "cart fits at " + width);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(toggle).toContainText("Save $10.99 on items with Card Vault");
  const reputation = offer.locator(".cart-item__seller");
  await expect(reputation).toBeHidden();
  await expect(lower).toBeVisible();
  await toggle.tap();
  await expect(reputation).toBeVisible();
  await expect(lower).toBeVisible();
  await expect(offer.getByText(/Switching sellers can change shipping/)).toBeVisible();
  if (js) {
    await lower.hover();
    await lower.evaluate(async (button) => Promise.allSettled(button.getAnimations().map((a) => a.finished)));
    await auditPanel(page, page.locator("main"), "Cart comparison", theme);
  }
  await toggle.press("Enter");
  await expect(reputation).toBeHidden();
  await expect(lower).toBeVisible();
  await toggle.press("Space");
  await expect(reputation).toBeVisible();
  await expect(lower).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  const remove = first.getByRole("button", { name: /^Remove: / });
  await remove.focus();
  await expect(remove).toBeFocused();
  // The checkout bar leaves the screen edge while a line's control has focus, so nothing covers the control.
  await expect(bar).toHaveCSS("position", "static");
  const focused = await remove.boundingBox();
  const nav = await page.locator(".market-nav__phone").boundingBox();
  assert(focused && nav && focused.y + focused.height <= nav.y, "focused cart action remains above phone navigation");
}

// Keep the route contract honest with rendered empty and failed states, not just the happy path.
async function buyerStateEvidence(page, js, theme) {
  // The color mode cookie stays: these states must be drawn in the theme they are filed under.
  await page.context().clearCookies({ name: "chase_sets_session" });
  await visit(page, "/search?q=absent-print");
  await expect(page.locator("main h1")).toHaveCount(1);
  await expect(page.locator("#search-words")).toHaveValue("absent-print");
  await expect(page.locator("#search-words")).toBeInViewport({ ratio: 1 });
  await expect(page.locator("#results")).toHaveCount(0);
  await expect(page.locator(".search-page__summary")).toHaveText("0 results in All Categories");
  if (js) await capture(page, "browse-empty", theme);

  await visitStatus(page, "/search?q=broken", 502);
  await expect(page.locator("main h1")).toHaveCount(1);
  await expect(page.locator("#search-words")).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("heading", { name: "Search results didn't load", exact: true })).toBeVisible();
  await expect(page.getByRole("main").getByRole("link", { name: "Try again", exact: true })).toHaveAttribute(
    "href",
    "/search?q=broken",
  );
  const failed = page.locator(".callout__callout").first();
  const [box, retry, words] = [
    await failed.boundingBox(),
    await failed.getByRole("link").boundingBox(),
    await failed.locator("p").last().boundingBox(),
  ];
  assert(retry.width < box.width / 2, "an action in a notice keeps its own width");
  assert(retry.y - words.y - words.height >= 8, "an action in a notice stands clear of its text");
  // A failed read counted nothing: a category says its name, not that it is empty.
  await expect(page.locator("#search-filters")).not.toContainText("(0)");
  await expect(page.locator("#results")).toHaveCount(0);
  if (js) await capture(page, "browse-error", theme);

  await page.context().addCookies([{ name: "chase_sets_session", value: "empty", url: origin }]);
  await visit(page, "/account/cart");
  await expect(page.locator("main h1")).toHaveCount(1);
  await expect(page.getByText("Your buy cart is empty", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Keep shopping", exact: true })).toBeVisible();
  await expect(page.locator("[data-cart-line]")).toHaveCount(0);
  await expect(page.locator('form[action="/account/cart/checkout"]')).toHaveCount(0);
  if (js) await capture(page, "cart-empty", theme);

  await page.context().addCookies([{ name: "chase_sets_session", value: "down", url: origin }]);
  await visitStatus(page, "/account/cart", 503);
  await expect(page.locator("h1")).toHaveCount(1);
  await expect(page.getByText("We could not check who you are. Try again in a moment.", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Try again", exact: true })).toBeVisible();
  await expect(page.locator('form[action="/account/cart/checkout"]')).toHaveCount(0);
  if (js) await capture(page, "cart-error", theme);
  await page.context().clearCookies({ name: "chase_sets_session" });
}

async function deliveredCart(page, js, theme) {
  await page.context().addCookies([{ name: "chase_sets_session", value: "delivered", url: origin }]);
  await page.setViewportSize({ width: 390, height: 844 });
  const reads = [];
  const checkouts = [];
  const count = (req) => {
    const path = new URL(req.url()).pathname;
    if (path === "/account/cart/delivered") reads.push(req.method());
    if (path === "/account/cart/checkout") checkouts.push(req.method());
  };
  page.on("request", count);
  await visit(page, "/account/cart");
  const summary = page.locator(".cart-item__summary");
  const compare = page.getByRole("link", { name: "Compare delivered costs" });
  const items = page.locator("#cart-costs [data-items]");
  if (!js) {
    assert.deepEqual(reads, []);
    await expect(compare).toBeVisible();
    await expect(items).toHaveText("2");
    await compare.click();
  }
  const comparison = summary.getByRole("region", { name: "Compare delivered costs", exact: true });
  const costs = comparison.getByRole("table");
  await expect(costs).toBeVisible();
  await expect(items).toBeVisible();
  await expect(items).toHaveText("2");
  const totals = costs.getByRole("row", { name: /Delivered total/ }).getByRole("cell");
  async function expectComparisonInView() {
    await expect(costs.getByRole("columnheader", { name: "With the switch" })).toBeInViewport({ ratio: 1 });
    await expect(totals.last()).toBeInViewport({ ratio: 1 });
    await expect
      .poll(() =>
        costs.evaluate((table) =>
          [table.querySelector("thead th:last-child"), table.querySelector("tbody tr:last-child td:last-child")].every(
            (cell) => {
              const rect = cell.getBoundingClientRect();
              return cell.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
            },
          ),
        ),
      )
      .toBe(true);
  }
  if (!js) {
    await expectComparisonInView();
  } else {
    await expect(comparison).not.toHaveAttribute("autofocus");
    await expect(page.getByRole("heading", { name: "Your cart", exact: true })).toBeInViewport({ ratio: 1 });
  }
  await expect(totals).toHaveText(["$463.99Estimated", "$457.87Estimated"]);
  await expect(costs.getByRole("row", { name: /Shipping/ })).toContainText("$8.37");
  await expect(summary).toContainText("Save an estimated $6.12 delivered");
  await expect(summary).toContainText("Charizard, " + longest + " · Card Vault");
  await expect(summary).not.toContainText("$10.99");
  await expect(summary.locator('form:has(input[value="accepted"]) input[name="snapshot"]')).toHaveValue("cr_accepted");
  await expect(summary.locator('form:has(input[value="declined"]) input[name="snapshot"]')).toHaveValue("cr_declined");
  const change = summary.getByRole("button", { name: "Switch seller" });
  const update = summary.getByRole("link", { name: "Update totals" });
  await expect(update).toHaveCSS("touch-action", "manipulation");
  await expect(change).toHaveCSS("touch-action", "manipulation");
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: width === 1280 ? 900 : width === 320 ? 740 : 844 });
    await change.evaluate((button) => button.scrollIntoView({ block: "center", behavior: "instant" }));
    if (width < 768) {
      // Returning to the breakdown from checkout opens the shell's search row.
      await page.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: "instant" }));
      await page
        .locator('[data-shell-header-box="painted"] a')
        .first()
        .evaluate((a) => a.focus({ preventScroll: true }));
      if (js) await expect(page.locator("body")).toHaveAttribute("data-search-row-state", "expanded");
      const painted = page.locator('[data-shell-header-box="painted"]');
      await expect(painted.getByRole("combobox")).toBeInViewport({ ratio: 1 });
      const expanded = await painted.evaluate((el) => {
        const token = getComputedStyle(el).getPropertyValue("--shell-header-height").trim();
        const root = parseFloat(getComputedStyle(document.documentElement).fontSize);
        return parseFloat(token) * (token.endsWith("rem") ? root : 1);
      });
      await expect(painted).toHaveCSS("height", expanded + "px");
      const headings = costs.getByRole("columnheader");
      await expect(headings).toHaveText([/Items.*2/, "Your cart", "With the switch"]);
      if (width === 320) {
        await expect
          .poll(
            () =>
              costs.evaluate((table) => {
                const edge = document.querySelector('[data-shell-header-box="painted"]').getBoundingClientRect().bottom;
                const label = table.querySelector("thead").getBoundingClientRect();
                return table.getBoundingClientRect().top < edge && Math.abs(label.top - edge) < 1;
              }),
            { message: "Short phone pins cost labels right below search" },
          )
          .toBe(true);
      }
      await expect
        .poll(
          () =>
            headings.evaluateAll((cells) =>
              cells.every((cell) => {
                const r = cell.getBoundingClientRect();
                return cell.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
              }),
            ),
          { message: "Visible cost comparison headings with search expanded at " + width },
        )
        .toBe(true);
      await page.evaluate(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      });
    }
    assert(
      await change.evaluate((button) => {
        const r = button.getBoundingClientRect();
        return r.height >= 44 && button.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
      }),
      "seller switch is reachable at " + width,
    );
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (width === 1280) {
      const total = costs.getByRole("rowheader", { name: "Delivered total" });
      assert(
        await total.evaluate((el) => {
          const range = document.createRange();
          range.selectNodeContents(el);
          return range.getClientRects().length === 1;
        }),
        "the desktop total label is one line",
      );
    }
    if (width === 390) {
      // Playwright's drag detection waits on page script. Send the pointer events
      // directly so releasing outside the button works with scripting disabled too.
      const before = page.url();
      const reduced = await page.evaluate(() => {
        const setting = document.body.dataset.reducedMotion;
        return setting === "true" || (setting !== "false" && matchMedia("(prefers-reduced-motion: reduce)").matches);
      });
      const box = await change.boundingBox();
      const cdp = await page.context().newCDPSession(page);
      const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      try {
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mousePressed",
          ...point,
          button: "left",
          buttons: 1,
          clickCount: 1,
        });
        await expect(change).toHaveCSS("filter", "brightness(0.9)");
        await expect(change).toHaveCSS("scale", reduced ? "none" : "0.975");
      } finally {
        await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 2, y: 2, buttons: 1 });
        await cdp.send("Input.dispatchMouseEvent", {
          type: "mouseReleased",
          x: 2,
          y: 2,
          button: "left",
          clickCount: 1,
        });
        await cdp.detach();
      }
      await expect(change).toHaveCSS("scale", "none");
      await expect(change).toHaveCSS("filter", "none");
      await expect(costs).toBeVisible();
      assert.equal(page.url(), before);
      assert.deepEqual(checkouts, []);
    }
    if (js && width !== 320) {
      await capture(page, width === 390 ? "cart-delivered" : "cart-delivered-wide", theme);
      await auditPanel(page, page.locator("main"), "Delivered comparison " + width, theme);
    }
  }
  assert.deepEqual(reads, ["GET"]);
  assert.deepEqual(checkouts, []);
  if (!js) {
    await page.goBack();
    await expect(compare).toBeVisible();
    await compare.click();
    await expectComparisonInView();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  for (let i = 0; i < 2; i++) {
    const before = reads.length;
    const [response] = await Promise.all([
      page.waitForResponse(
        (r) => new URL(r.url()).pathname === "/account/cart/delivered" && r.request().isNavigationRequest(),
      ),
      update.click(),
    ]);
    assert.equal(response.status(), 200);
    await expect(comparison).toBeFocused();
    if (i === 0) await capture(page, "cart-refreshed", theme, js);
    await expectComparisonInView();
    const checkout = summary.getByRole("button", { name: "Check out", exact: true });
    await expect(summary.locator(".cart-item__bar")).toHaveCSS("position", "sticky");
    await expect(checkout).toBeInViewport({ ratio: 1 });
    assert(
      await checkout.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
      }),
      "Checkout remains reachable with focus on the refreshed costs",
    );
    assert.deepEqual(reads.slice(before), ["GET"]);
    assert.deepEqual(checkouts, []);
  }
  page.off("request", count);
}

// A guest who pressed Add to List or set a Watch alert is back from registering with an account.
async function guestReturns(page, js, theme) {
  await page.context().addCookies([
    { name: "chase_sets_session", value: "watcher", url: origin },
    { name: "chase_sets_anonymous_saved_lists", value: "anon_cmd_1", url: origin },
    { name: "chase_sets_anonymous_product_alerts", value: "anon_cmd_1", url: origin },
  ]);
  const dialog = page.locator("dialog#save-to-list");
  for (const [name, path] of [
    ["search", "/search?q=pika&claimSavedListIntent=sli_1"],
    ["item", "/items/charizard?claimSavedListIntent=sli_1"],
  ]) {
    for (const [size, viewport] of [
      ["", { width: 390, height: 844 }],
      ["-wide", { width: 1280, height: 900 }],
    ]) {
      await page.setViewportSize(viewport);
      await visit(page, path);
      await expect(dialog).toBeVisible();
      if (js) await expect.poll(() => dialog.evaluate((el) => el.matches(":modal"))).toBe(true);
      await expect(dialog).toContainText("Charizard · Raw / Near Mint");
      const add = dialog.getByRole("button", { name: "Add Product", exact: true });
      // In front of the buyer: the product, the lists and the button are on the first screen.
      await expect(dialog.getByRole("heading")).toBeInViewport({ ratio: 1 });
      await expect(add).toBeInViewport({ ratio: 1 });
      assert(
        await add.evaluate((el) => {
          const box = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
        }),
        `${name}${size} guest return: something covers Add Product`,
      );
      await capture(page, `guest-return-${name}${size}`, theme, js);
    }
    if (js) await auditPanel(page, dialog, `Guest return ${name}`, theme);
    await page.setViewportSize({ width: 320, height: 640 });
    await visit(page, path);
    assert(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `${name} guest return overflow at 320`);
    await dialog.getByRole("button", { name: "Add Product", exact: true }).click();
    await page.waitForURL((url) => !url.searchParams.has("claimSavedListIntent"));
    await expect(page.getByText("Added to Binder", { exact: true })).toBeVisible();
    await expect(dialog).toBeHidden();
    await page.setViewportSize({ width: 390, height: 844 });
  }
  // Opened by its own button the dialog is modal, with or without a script: fixed in the middle.
  await page.setViewportSize({ width: 1280, height: 900 });
  await visit(page, "/items/charizard?dimension.dim_form=chc_raw&dimension.dim_condition=chc_nm");
  await page.getByRole("button", { name: /^Add Charizard .* to a Saved List$/ }).click();
  await expect(dialog).toBeVisible();
  assert(await dialog.evaluate((el) => el.matches(":modal")), "Add to List's button opens a modal dialog");
  await expect(dialog).toHaveCSS("position", "fixed");
  const opened = await dialog.boundingBox();
  assert(opened && Math.abs(opened.x + opened.width / 2 - 640) <= 10, "the modal dialog is centered");
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toBeHidden();
  await page.setViewportSize({ width: 390, height: 844 });
  await visit(page, "/items/charizard?market=watch&claimProductAlertIntent=pai_1");
  assert(!page.url().includes("claimProductAlertIntent"), "the claimed alert leaves the page's own address");
  await expect(page.getByText("Watch alert saved", { exact: true })).toBeVisible();
  await capture(page, "guest-return-alert", theme, js);
}

async function mixedCart(page, js, theme) {
  await page.context().addCookies([{ name: "chase_sets_session", value: "collector", url: origin }]);
  await visit(page, "/account/cart");
  const plush = page.locator('[data-cart-line="cli_luna"]');
  if (js) {
    await expect(page.getByText(/Add a shipping address at checkout/)).toBeVisible();
    await expect(page.locator(".cart-item__quote")).not.toContainText("$0.00");
  }
  const box = page.locator('[data-cart-line="cli_tides"]');
  await expect(plush).toContainText("Luna plush");
  await expect(plush).toContainText("Midnight");
  await expect(plush.locator("[data-quantity]")).toHaveValue("2");
  await expect(plush.locator("[data-price]")).toHaveText("$53.80");
  await expect(box).toContainText("24 packs");
  await expect(box.locator("[data-price]")).toHaveText("from $104.20");
  await expect(page.locator("[data-items]")).toHaveText("3");
  await expect(page.locator("[data-total]")).toHaveText("$158.00");
  await expect(page.locator("main")).not.toContainText(/Near Mint|Grade|Raw/);
  await expect(page.locator(".cart-item__savings")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Check out" })).toHaveCount(1);
  if (js) {
    await capture(page, "cart-mixed", theme);
    await page.setViewportSize({ width: 1280, height: 900 });
    await capture(page, "cart-mixed-wide", theme);
    await auditPanel(page, page.locator("main"), "Cart mixed", theme);
    assert(
      await page
        .locator("[data-cart-line] img")
        .evaluateAll(
          (images) => images.length === 2 && images.every((image) => image.complete && image.naturalWidth > 0),
        ),
    );
  }
  await page.setViewportSize({ width: 320, height: 640 });
  await page.context().addCookies([{ name: "chase_sets_session", value: "blocked", url: origin }]);
  await visit(page, "/account/cart");
  await expect(page.getByText("Some items need attention", { exact: true })).toBeVisible();
  await expect(page.locator("[data-total]")).toHaveText("Priced at checkout");
  await expect(page.locator("[data-price]").filter({ hasText: "from $53.85" })).toHaveCount(1);
  await expect(page.getByRole("button", { name: "Check out" })).toHaveCount(0);
  const merged = page.locator('[data-cart-line="cli_pikachu_a"]');
  // The cart's one action is the first line to fix, below the header and with its badge in view.
  await page.getByRole("link", { name: "Review items" }).tap();
  await expect(merged).toBeFocused();
  await expect(merged.locator("[data-reason]")).toBeInViewport({ ratio: 1 });
  // On a taller phone, landing on that line keeps the checkout bar at the screen edge.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(merged).toBeFocused();
  await expect(page.locator(".cart-item__bar")).toHaveCSS("position", "sticky");
  await page.setViewportSize({ width: 320, height: 640 });
  await page.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    window.scrollTo(0, 0);
  });
  const input = merged.getByRole("spinbutton", { name: "Quantity" });
  await expect(input).toHaveValue("3");
  // The warning and merged lines extend below the short viewport. Pan as a buyer
  // would, then verify the real target is reachable above the fixed phone tabs.
  const submit = merged.getByRole("button", { name: js ? "Increase" : "Update quantity" });
  // With the script a change sends itself, so the plain Update quantity is put away; without it, it is the way to send.
  await expect(merged.getByRole("button", { name: "Update quantity" })).toHaveCount(js ? 0 : 1);
  const before = await submit.boundingBox();
  assert(before);
  await swipe(page, merged.locator("[data-reason]"), 0, -Math.min(360, before.y - 300), undefined, js);
  const target = await submit.boundingBox();
  const tabs = await page.locator(".market-nav__phone").boundingBox();
  console.log("Cart pan:", theme, js, JSON.stringify({ before, target, tabs }));
  assert(target && tabs && target.y > 0 && target.y + target.height <= tabs.y);
  const writes = [];
  const observe = (request) => {
    if (request.method() === "POST" && request.url() === origin + "/account/cart/quantity") {
      writes.push(new URLSearchParams(request.postData()));
    }
  };
  page.on("request", observe);
  if (!js) await input.fill("4");
  await submit.tap();
  await page.waitForURL((url) => url.pathname === "/account/cart" && url.searchParams.has("after_write"));
  page.off("request", observe);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].getAll("line_id"), ["cli_pikachu_a", "cli_pikachu_b"]);
  assert.deepEqual(writes[0].getAll("quantity"), ["4"]);
  await page.setViewportSize({ width: 390, height: 844 });
}

async function chooseCheckout(page, choice) {
  const form = page.locator(`form:has(input[name="offer"][value="${choice}"])`);
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url() === origin + "/account/cart/checkout" && r.request().method() === "POST"),
    form.getByRole("button").click(),
  ]);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(response.request().postData())), {
    offer: choice,
    line: "cli_charizard",
    listing: "lst_vault_charizard",
  });
  assert.equal(response.status(), 303);
  const next = new URL(response.headers().location, origin);
  assert.equal(next.origin, origin);
  assert.equal(next.pathname, "/checkout/buy/session/chk_1");
  assert(next.searchParams.has("afterWrite"));
}

async function signedInAppearance(js) {
  const page = await open(js, "no-preference", "light");
  const context = page.context();
  await context.addCookies([{ name: "chase_sets_session", value: "appearance-saved", url: origin }]);
  const response = await page.goto("/search?q=pika");
  const html = await response.text();
  assert.match(html, /<html [^>]*data-theme="dark"/);
  assert.match(html, /<body [^>]*data-reduced-motion="true"/);
  await expect(page.locator("html")).toHaveCSS("color-scheme", "dark");
  await expect(page.locator("[data-catalog-mast]")).toHaveCSS("transition-duration", "0s");
  const filters = page.locator("#search-filters");
  await page.locator("#search-filter-trigger").tap();
  await expect(filters).toBeVisible();
  await expect(filters).toHaveCSS("animation-name", "none");
  await expect(filters).toHaveCSS("transition-duration", "0s");
  if (js) {
    await swipe(page, filters.locator(".motion__grip"), 0, 150, async () => {
      assert.equal(await filters.evaluate((el) => el.getAnimations().length), 0, "no drag animation");
    });
  } else {
    await filters.locator('[command="close"]').tap();
  }
  await expect(filters).toBeHidden();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await context.addCookies([{ name: "chase_sets_session", value: "appearance-full", url: origin }]);
  await page.reload();
  await expect(page.locator("body")).toHaveAttribute("data-reduced-motion", "false");
  await page.evaluate(() => document.fonts.ready);
  await page.locator("#search-filter-trigger").tap();
  await expect(filters).toBeVisible();
  assert.notEqual(await filters.evaluate((el) => getComputedStyle(el).animationName), "none");
  await filters.evaluate((dialog) => Promise.allSettled(dialog.getAnimations().map((animation) => animation.finished)));
  await filters.locator('[command="close"]').tap();
  await context.clearCookies({ name: "chase_sets_session" });
  await page.reload();
  await expect(page.locator("html")).toHaveCSS("color-scheme", "light");
  await expect(page.locator("body")).not.toHaveAttribute("data-reduced-motion", "true");
  await context.close();
  console.log("Buyer account first paint, reduced sheet and sign-out:", js ? "scripted" : "no script");
}

async function auditPanel(page, panel, name, theme) {
  assert.deepEqual(await looseFolds(panel), [], name + " keeps no gap under a closed fold");
  if (!(await page.evaluate(() => Boolean(window.axe)))) await page.evaluate(axe.source);
  const forced = await page.evaluate(() => matchMedia("(forced-colors: active)").matches);
  if (forced) assert.deepEqual(await paintedContrast(panel), [], name + " keeps text readable in forced colors");
  const findings = await panel.evaluate(async (dialog, rules) => {
    const result = await window.axe.run(dialog, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      rules,
    });
    return {
      passes: result.passes.length,
      incomplete: result.incomplete.map((v) => v.id),
      violations: result.violations.map((v) => [v.id, v.nodes.map((n) => [n.target, n.failureSummary])]),
    };
  }, axeRules(forced));
  console.log(name + " audit:", theme, JSON.stringify(findings));
  if (findings.violations.length) violations.push({ name, theme, violations: findings.violations });
}

async function inspectAppearance(page, panel, theme) {
  // Saving dims the choices. Measure the settled sheet.
  await expect(panel.locator('form[aria-busy="true"]')).toHaveCount(0);
  await capture(page, "appearance-buyer", theme);
  await auditPanel(page, panel, "Appearance", theme);
  // axe cannot resolve every label over the modal. Composite the flat backgrounds
  // behind the actual text, not the neighboring decorative preview gradients.
  const contrast = await panel.evaluate((dialog) => {
    const ctx = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true });
    function luminance() {
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      if (a !== 255) throw new Error("The sheet needs an opaque background for this measurement");
      const linear = (v) => (v <= 10 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4);
      return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
    }
    const paint = (color) => {
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
    };
    return Array.from(dialog.querySelectorAll("h2, legend, label, button, p"), (el) => {
      ctx.clearRect(0, 0, 1, 1);
      const styles = [];
      for (let node = el; node && dialog.contains(node); node = node.parentElement) {
        const style = getComputedStyle(node);
        if (style.backgroundImage !== "none" || style.opacity !== "1") {
          throw new Error(
            `Check layered text manually: "${el.textContent.trim()}" is under ${node.outerHTML.slice(0, 120)} at opacity ${style.opacity}`,
          );
        }
        styles.unshift(style.backgroundColor);
      }
      styles.forEach(paint);
      const bg = luminance();
      paint(getComputedStyle(el).color);
      const fg = luminance();
      return [el.textContent.trim(), (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05)];
    });
  });
  assert(contrast.length >= 11);
  assert.deepEqual(
    contrast.filter(([, ratio]) => ratio < 4.5),
    [],
  );
  console.log("Appearance text minimum contrast:", theme, Math.min(...contrast.map(([, ratio]) => ratio)).toFixed(2));
  await page.setViewportSize({ width: 320, height: 568 });
  assert(
    await panel.evaluate(
      (el) => el.scrollWidth <= el.clientWidth + 1 && el.getBoundingClientRect().bottom <= innerHeight + 1,
    ),
  );
  for (const label of await panel.locator("label").all()) {
    assert(await label.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  }
  await page.setViewportSize({ width: 390, height: 844 });
}

async function editAppearance(js) {
  const page = await open(js, "no-preference", "light");
  const context = page.context();
  await context.addCookies([
    { name: "chase_sets_session", value: js ? "appearance-edit" : "appearance-plain", url: origin },
  ]);
  await visit(page, "/search?q=pika");
  const search = page.locator('input[form="search-form"][name=q]');
  if (js) await search.fill("unfinished deck");
  const account = page.locator('summary[aria-label="Account menu"]');
  await account.tap();
  const opener = page.getByRole("button", { name: "Appearance", exact: true });
  await opener.tap();
  const panel = page.getByRole("dialog", { name: "Appearance" });
  await expect(panel).toBeVisible();
  await expect(panel.getByLabel("Dark", { exact: true })).toBeChecked();
  await expect(panel.getByLabel("Reduce motion")).toBeChecked();
  assert(await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  if (js) {
    await inspectAppearance(page, panel, "dark");
    await panel.getByLabel("System", { exact: true }).check();
    await page.keyboard.press("Escape");
    await expect(opener).toBeFocused();
    await opener.tap();
    await expect(panel.getByLabel("Dark", { exact: true })).toBeChecked();
  }
  await panel.getByLabel("Light", { exact: true }).check();
  await panel.getByLabel("Follow device").check();
  await expect(page.locator("html")).toHaveAttribute("data-color-mode", "dark");
  const release = Promise.withResolvers();
  if (js) {
    await page.route(origin + "/account/appearance", async (route) => {
      await release.promise;
      await route.continue();
    });
  }
  const posted = page.waitForResponse(
    (r) => new URL(r.url()).pathname === "/account/appearance" && r.request().method() === "POST",
  );
  await panel.getByRole("button", { name: "Save appearance" }).tap();
  if (js) {
    try {
      await expect(panel.locator("fieldset[inert]")).toHaveCount(2);
      await expect(panel.getByRole("status")).toHaveCount(0);
      await expect(page.locator("html")).toHaveAttribute("data-color-mode", "dark");
      await expect(page.locator("body")).toHaveAttribute("data-reduced-motion", "true");
    } finally {
      release.resolve();
    }
  }
  assert.equal((await posted).status(), js ? 200 : 303);
  await expect(page.locator("html")).toHaveAttribute("data-color-mode", "light");
  await expect(page.locator("body")).not.toHaveAttribute("data-reduced-motion", "true");
  if (js) {
    await expect(panel.getByRole("status")).toHaveText("Appearance saved.");
    await expect(panel.locator("fieldset[inert]")).toHaveCount(0);
    await expect(search).toHaveValue("unfinished deck");
    await inspectAppearance(page, panel, "light");
    await panel.getByRole("button", { name: "Close" }).tap();
    await expect(opener).toBeFocused();
  }
  assert.equal(new URL(page.url()).search, "?q=pika");
  await page.reload();
  await expect(page.locator("html")).toHaveAttribute("data-color-mode", "light");
  const cookie = (await context.cookies()).find((c) => c.name === "chase_sets_color_mode");
  assert(cookie.httpOnly && cookie.sameSite === "Lax" && cookie.value === "light");
  await context.close();
  console.log("Buyer appearance saved:", js ? "scripted" : "no script");
}

async function refusedAppearance() {
  const page = await open(true, "reduce", "light");
  await page.context().addCookies([{ name: "chase_sets_session", value: "appearance-conflict", url: origin }]);
  await visit(page, "/search?q=pika");
  await page.locator('summary[aria-label="Account menu"]').tap();
  await page.getByRole("button", { name: "Appearance", exact: true }).tap();
  const panel = page.getByRole("dialog", { name: "Appearance" });
  await panel.getByLabel("System", { exact: true }).check();
  await panel.getByRole("button", { name: "Save appearance" }).tap();
  await expect(panel.getByRole("alert")).toContainText("Reload");
  await expect(panel.getByRole("status")).toHaveCount(0);
  await expect(panel.locator("fieldset[inert]")).toHaveCount(0);
  await expect(page.locator("html")).toHaveAttribute("data-color-mode", "dark");
  const cookie = (await page.context().cookies()).find((c) => c.name === "chase_sets_color_mode");
  assert.equal(cookie.value, "light");
  await page.context().close();
}

async function appearanceGivesFocusBack() {
  const page = await open(true, "reduce", "light");
  await page.context().addCookies([{ name: "chase_sets_session", value: "appearance-saved", url: origin }]);
  const menu = page.locator("details[data-shell-menu]").filter({ has: page.getByLabel("Account menu") });
  const opener = menu.getByRole("button", { name: "Appearance", exact: true });
  const window = page.getByRole("dialog", { name: "Appearance" });
  await menuWindowGivesFocusBack(page, "/account/security", {
    button: menu.locator(":scope > summary"),
    opener,
    link: menu.getByRole("link", { name: "Payment methods", exact: true }),
    window,
    choice: window.getByLabel("System", { exact: true }),
    focused: opener,
  });
  await page.context().close();
}

async function reviewMatches(js, theme) {
  const page = await open(js, theme === "dark" ? "no-preference" : "reduce", theme);
  const writes = [];
  page.on("request", (req) => {
    if (req.method() === "POST" && req.url() === origin + "/search/cart") writes.push(req.postData());
  });
  await visit(page, "/search?q=orbit");
  const openReview = page.getByRole("button", { name: "Add matching products to Buy Cart" });
  await openReview.tap();
  const sheet = page.getByRole("dialog", { name: "Add matching products to Buy Cart" });
  await expect(sheet).toBeVisible();
  const submit = sheet.getByRole("button", { name: "Add eligible products" });
  await expect(submit).toBeInViewport({ ratio: 1 });
  await expect(sheet.getByText(/Adds current matches/)).toBeInViewport({ ratio: 1 });
  await expect(sheet.getByText("Luna plush", { exact: true })).toBeVisible();
  await expect(sheet.getByText("Sealed · English", { exact: true })).toBeVisible();
  await expect(sheet.getByText("Medium", { exact: true })).toBeVisible();
  await expect(sheet.getByText("Qty 1", { exact: true })).toHaveCount(3);
  await expect(sheet.getByText("Catalog reference, not seller photos")).toBeVisible();
  const choice = sheet.getByRole("link", { name: /Charizard.*Choose a condition/ });
  await expect(choice).toHaveAttribute("href", "/items/charizard");
  await expect
    .poll(() => sheet.locator("img").evaluateAll((imgs) => imgs.filter((img) => img.naturalWidth > 0).length))
    .toBe(3);
  if (js) {
    await expect(page.locator("#bulk-cart:modal")).toBeVisible();
    await auditPanel(page, sheet, "Match review", theme);
    await capture(page, "match-review", theme);
    await page.setViewportSize({ width: 1280, height: 900 });
    await capture(page, "match-review-wide", theme);
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
    await expect(openReview).toBeFocused();
    await openReview.click();
  } else {
    await expect(sheet).toHaveCSS("position", "static");
    await submit.focus();
    await page.keyboard.press("Tab");
    const focused = page.locator(":focus");
    await expect(focused).toBeInViewport();
    assert(
      await focused.evaluate((el) => {
        const rect = el.getBoundingClientRect();
        const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        return !el.closest("dialog") && el.contains(hit);
      }),
      "the next keyboard target is not behind a non-modal sheet",
    );
  }
  await choice.click();
  await expect(page).toHaveURL(origin + "/items/charizard");
  await page.goBack();
  await expect(page).toHaveURL(js ? /\/search\?q=orbit/ : /\/search\/cart\?q=orbit/);
  await page.setViewportSize({ width: 320, height: 568 });
  await visit(page, "/search/cart?q=choices");
  await expect(sheet.getByRole("link")).toHaveCount(3);
  await expect(sheet.getByText("Choose a language.")).toBeVisible();
  await expect(sheet.getByRole("link", { name: /Card four/ })).toHaveAttribute("href", "/items/charizard");
  await expect(submit).toBeDisabled();
  await sheet.getByRole("button", { name: "Close", exact: true }).click();
  await expect(sheet).toBeHidden();
  await visit(page, "/search/cart?q=binder");
  await expect(submit).toBeInViewport({ ratio: 1 });
  await expect(sheet.getByText("Qty 1", { exact: true })).toHaveCount(250);
  const last = sheet.getByText("Card 250", { exact: true });
  await last.scrollIntoViewIfNeeded();
  await expect(last).toBeInViewport({ ratio: 1 });
  await expect(submit).toBeInViewport({ ratio: 1 });
  await expect(sheet.getByText(/Adds current matches/)).toBeInViewport({ ratio: 1 });
  assert(await sheet.evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
  await visit(page, "/search/cart?q=lots");
  await expect(sheet.getByText("Too many matches")).toBeVisible();
  await expect(submit).toBeDisabled();
  await visit(page, "/search/cart?q=partial");
  assert.deepEqual(writes, [], "reviewing, choosing and closing never change the cart");
  await submit.click();
  const partial = page.getByRole("dialog", { name: "Buy Cart updated" });
  await expect(partial).toContainText("Card 3: No listings are available.");
  await expect(partial.getByText("Ready to add")).toHaveCount(0);
  await expect(partial.getByRole("link", { name: "Review Buy Cart" })).toBeInViewport({ ratio: 1 });
  await visit(page, "/search/cart?q=refused");
  await submit.click();
  await expect(sheet.getByRole("alert")).toContainText("Buy Cart is closed for changes.");
  await expect(sheet.getByRole("heading", { name: "Ready to add", exact: true })).toBeVisible();
  await expect(sheet.getByText("Ready to add: 2. Products needing options: 1.", { exact: true })).toBeVisible();
  await expect(sheet.getByText("Card 3", { exact: true })).toBeVisible();
  await expect(submit).toBeEnabled();
  await visit(page, "/search/cart?q=lost");
  const attempt = await sheet.locator("input[name=attempt]").inputValue();
  await submit.click();
  await expect(sheet.getByRole("alert")).toContainText("may or may not");
  await expect(sheet.getByText("Ready to add")).toHaveCount(0);
  await expect(submit).toHaveCount(0);
  await expect(sheet.locator("input[name=attempt]")).toHaveValue(attempt);
  assert.equal(writes.length, 3, "no automatic retry after an uncertain write");
  await page.context().close();
}

// The page between a cart or a listing and its checkout: one heading, one step, and what is being bought.
// Nothing is submitted here; the router's tests own the writes.
async function checkoutStart(js, theme, forcedColors = "none") {
  const entry = "/checkout/buy/readiness";
  const listing =
    entry +
    "?source=buy-now&listingId=lst_vault&fulfillmentMode=locked-listing&lockedListingId=lst_vault" +
    "&catalogItemId=cat_charizard&productId=prd_vault&itemTitle=Charizard&itemSubtitle=Base%20Set%204%2F102" +
    "&quantity=2&priceAmount=389.00&priceCurrencyCode=USD&sellerName=Card%20Vault";
  const offer =
    entry +
    "?source=offer-intent&productId=prd_vault&itemTitle=Charizard&itemSubtitle=Base%20Set%204%2F102&quantity=1" +
    "&offerPriceAmount=24.50&offerPriceCurrencyCode=USD";
  const button = (name) => ({ role: "button", name });
  const link = (name) => ({ role: "link", name });
  const page = await open(js, "reduce", theme, forcedColors);
  for (const [session, path, heading, step, name] of [
    [null, listing, "How would you like to check out?", button("Continue as a guest"), "checkout-start-visitor"],
    [null, offer, "Sign in to make your offer", link("Sign in"), "checkout-start-offer-visitor"],
    [null, entry, "Your Buy Cart is empty", link("Browse marketplace"), "checkout-start-empty"],
    ["buyer", listing, "Start checkout", button("Continue to checkout"), "checkout-start"],
    ["buyer", offer, "Make your offer", null, "checkout-start-offer"],
    ["buyer", entry, "Start checkout", button("Continue to checkout"), "checkout-start-cart"],
  ]) {
    if (session) await page.context().addCookies([{ name: "chase_sets_session", value: session, url: origin }]);
    await visit(page, path);
    const main = page.getByRole("main");
    await expect(main.locator("h1")).toHaveCount(1);
    await expect(main.locator("h1")).toHaveText(heading);
    const action = step ? main.getByRole(step.role, { name: step.name, exact: true }) : main.locator("form button");
    await expect(action).toHaveCount(1);
    for (const [width, height] of [
      [320, 640],
      [390, 844],
      [768, 1024],
      [1280, 900],
    ]) {
      await page.setViewportSize({ width, height });
      assert(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        `${name} overflow at ${width}`,
      );
      // The step is one scroll away at most on the smallest phone, and on screen everywhere else.
      if (width > 320) await expect(action, `${name} step at ${width}`).toBeInViewport({ ratio: 1 });
      const box = await action.boundingBox();
      assert(box && box.height >= 44, `${name} step is ${box?.height}px tall at ${width}`);
      if (width === 390) await capture(page, name, theme, js);
      if (width === 1280) await capture(page, name + "-1280", theme, js);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await action.focus();
    await expect(action).toBeFocused();
    if (forcedColors === "active") {
      assert(Number.parseFloat(await action.evaluate((el) => getComputedStyle(el).outlineWidth)) > 0, name + " focus");
    }
  }
  await page.context().close();
  console.log("Checkout start:", theme, forcedColors, js ? "scripted" : "no script");
}

async function checkoutAwaitingQuote(js, theme, forcedColors = "none") {
  const page = await open(js, "reduce", theme, forcedColors);
  await page.context().addCookies([{ name: "chase_sets_session", value: "wallet_unread", url: origin }]);
  await visit(page, "/checkout/buy/session/chk_1");
  await assertCheckoutRouteFrame(page, "Update totals");
  await assertCheckoutRouteWidths(page);
  if (forcedColors === "active") await assertCheckoutForcedColors(page, "Update totals");
  const bar = page.locator(".checkout-page__bar");
  const summary = page.locator("[data-phone-summary]");
  await expect(page.locator('[data-commit="pay"]')).toHaveCount(0);
  await expect(bar.getByRole("button", { name: "Update totals" })).toBeVisible();
  await checkCheckoutInset(page);
  await expect(bar.locator(".checkout-page__amount")).toHaveText("Pending");
  await expect(summary.locator("summary")).toContainText("Pending");
  await summary.locator("summary").tap();
  await expect(summary.locator("[data-total]")).toHaveText("Pending");
  await expect(summary.locator("[data-fee]")).toHaveText("Calculated before payment");
  await expect(summary.locator("dl.foil-panel__amounts")).toContainText("$620.00");
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(page.locator("aside [data-total]")).toHaveText("Pending");
  await page.context().close();
}

/**
 * Orders that wait for payment: the page shows the address and shipping they were made with and
 * offers no change Checkout would refuse. How to pay can still change, and its total is asked for
 * before Pay now is back.
 */
async function checkoutAwaitingPayment(js, theme, forcedColors = "none") {
  const page = await open(js, "reduce", theme, forcedColors);
  await page.context().addCookies([{ name: "chase_sets_session", value: "payer", url: origin }]);
  await visit(page, "/checkout/buy/session/chk_ordered");
  await assertCheckoutRouteFrame(page, "Pay now");
  await assertCheckoutRouteWidths(page);
  await expect(page.getByRole("heading", { name: "Checkout details" })).toBeVisible();
  await expect(page.getByText("7 Kept Street", { exact: false })).toBeVisible();
  await expect(page.locator('[data-step="delivery"], [data-step="shipping"]')).toHaveCount(0);
  await expect(page.getByRole("link", { name: /^Edit/ })).toHaveCount(0);
  const bar = page.locator(".checkout-page__bar");
  const [pay, check] = ["pay", "refresh"].map((kind) => bar.locator(`[data-commit="${kind}"]`));
  await expect(pay).toBeVisible();
  await expect(bar.locator(".checkout-page__amount")).toHaveText("$638.83");
  await capture(page, "checkout-awaiting-payment", theme, js);
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(page.locator("aside dl.foil-panel__amounts")).toContainText("$620.00");
  await capture(page, "checkout-awaiting-payment-1280", theme, js);
  await page.setViewportSize({ width: 390, height: 844 });
  if (js) await expect(check).toBeHidden();
  await page.getByRole("combobox", { name: "Payment method", exact: true }).selectOption("bank-account");
  if (js) {
    await expect(pay).toBeHidden();
    await expect(page.locator("[data-checkout-stale]")).toContainText("You changed how you\u2019ll pay");
  }
  await expect(check).toHaveText("Check the total");
  await check.click();
  await page.waitForURL(/paymentMethodCategory=bank-account/);
  await expect(bar.locator(".checkout-page__amount")).toHaveText("$623.12");
  await expect(pay).toBeVisible();
  // Pay now takes focus only here: a card's waits for Stripe's fields, which this run has not.
  if (forcedColors === "active") await assertCheckoutForcedColors(page, "Pay now");
  await page.context().close();
}

/**
 * A buyer with two saved cards: another saved card, a new one and a bank account each stay picked
 * through Update totals, and saving the new card leaves Pay now where it is.
 */
async function checkoutSavedCards(js, theme) {
  const page = await open(js, "reduce", theme);
  await page.context().addCookies([{ name: "chase_sets_session", value: "card_keeper", url: origin }]);
  await visit(page, "/checkout/buy/session/chk_1");
  const main = page.getByRole("main");
  const method = page.getByRole("combobox", { name: "Payment method", exact: true });
  const saved = page.getByRole("combobox", { name: "Saved payment", exact: true });
  const bar = page.locator(".checkout-page__bar");
  const pay = bar.locator('[data-commit="pay"]');
  const update = async (address) => {
    if (js) await expect(pay).toBeHidden();
    await bar.locator('[data-commit="refresh"]').click();
    await page.waitForURL(address);
    await expect(pay).toBeVisible();
  };
  const change = () => main.getByRole("link", { name: "Edit payment" }).click();

  await expect(main.getByText("Visa ending in 4242", { exact: true })).toBeVisible();
  await change();
  await expect(saved).toHaveValue("ins_visa");
  await saved.selectOption("ins_amex");
  await update(/savedCheckoutInstrumentId=ins_amex/);
  await expect(main.getByText("Amex ending in 0005", { exact: true })).toBeVisible();
  await expect(main.getByText("Visa ending in 4242", { exact: true })).toHaveCount(0);

  await change();
  await expect(saved).toHaveValue("ins_amex");
  await saved.selectOption({ label: "Use a new card" });
  await update(/savedCheckoutInstrumentId=__new/);
  await expect(saved).toHaveValue("__new");
  await page.getByRole("checkbox", { name: /^Save this payment method/ }).check();
  await expect(pay).toBeVisible();
  await expect(page.locator("[data-checkout-stale]")).toBeHidden();
  // Stripe is out of reach here: the page says its form did not load, not that a payment failed, and
  // leaves no empty box where the fields would be.
  await expect(page.locator(".stripe-paper__paper")).toBeHidden();
  const why = js ? /^The payment form did not load\./ : /^Entering payment details needs JavaScript\./;
  await expect(main.getByText(why)).toBeVisible();
  await saved.scrollIntoViewIfNeeded();
  await capture(page, "checkout-saved-cards", theme, js);

  await method.selectOption("bank-account");
  await update(/paymentMethodCategory=bank-account/);
  await expect(method).toHaveValue("bank-account");
  await expect(saved).toHaveCount(0);
  await expect(bar.locator(".checkout-page__amount")).toHaveText("$623.12");
  await page.context().close();
}

/**
 * Pay now when a seller no longer has enough stock: the answer says what ran short and is in view at
 * once, and the way to fix it stands where Pay now was.
 */
async function checkoutShortOfStock(js, theme, forcedColors = "none") {
  const page = await open(js, "reduce", theme, forcedColors);
  await page.context().addCookies([{ name: "chase_sets_session", value: "payer", url: origin }]);
  // One whose earlier Pay now still holds stock offers to let it go, below Pay now.
  await visit(page, "/checkout/buy/session/chk_held");
  const release = page.getByRole("button", { name: "Cancel checkout" });
  await expect(release).toHaveAttribute("value", "cancel-checkout");
  await assertCheckoutRouteWidths(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await release.scrollIntoViewIfNeeded();
  await expect(release).toBeInViewport({ ratio: 1 });
  await capture(page, "checkout-held", theme, js);
  // The cart's checkout ends cancelled, so each run has one of its own.
  const cart = ["chk_short_cart", js ? "script" : "plain", forcedColors].join("_");
  for (const [name, session, wayOn, address] of [
    ["short-cart", cart, "Review buy cart", "/account/cart"],
    ["short", "chk_short", "Find another listing", "/search?q=Lugia"],
  ]) {
    await visit(page, "/checkout/buy/session/" + session);
    const answered = page.waitForResponse((response) => response.request().method() === "POST");
    // Stripe's fields cannot load here, so send the form as Pay now sends it once they have.
    await page.locator("form:has([data-commit])").evaluate((form) => {
      for (const [field, value] of [
        ["intent", "confirm-checkout"],
        ["confirmationTokenId", "ctoken_stand1"],
      ]) {
        const input = form.querySelector(`input[name="${field}"]`) ?? form.appendChild(document.createElement("input"));
        Object.assign(input, { type: "hidden", name: field, value });
      }
      form.noValidate = true;
      form.requestSubmit();
    });
    assert.equal((await answered).status(), 409, name);
    const notice = page.locator("[data-checkout-notice]");
    await expect(notice).toBeFocused();
    await expect(notice).toBeInViewport({ ratio: 1 });
    await expect(notice).toContainText("Not enough left in stock");
    await expect(notice.getByRole("listitem").first()).toHaveText(
      "Lugia \u00b7 Neo Genesis 9/111 Holo Rare, " + longest,
    );
    await expect(page.locator("[data-commit]")).toHaveCount(0);
    const bar = page.locator(".checkout-page__bar");
    const onward = bar.getByText(wayOn, { exact: true });
    if (name === "short") await expect(onward).toHaveAttribute("href", address);
    else await expect(onward).toHaveAttribute("value", "review-cart");
    const [says, below] = [await notice.boundingBox(), await bar.boundingBox()];
    assert(says.y + says.height <= below.y, "the bar does not cover why Pay now was refused");
    await assertCheckoutRouteFrame(page, wayOn);
    await assertCheckoutRouteWidths(page);
    if (forcedColors === "active") await assertCheckoutForcedColors(page, wayOn);
    await capture(page, "checkout-" + name, theme, js);
    await page.setViewportSize({ width: 1280, height: 900 });
    await capture(page, "checkout-" + name + "-1280", theme, js);
    await page.setViewportSize({ width: 390, height: 844 });
    if (name === "short-cart") {
      // What Pay now held for the other lines is let go on the way to the cart.
      await onward.click();
      await page.waitForURL(origin + address);
      await visit(page, "/checkout/buy/session/" + session);
      await expect(page.getByRole("heading", { name: "Checkout cancelled" })).toBeVisible();
      await expect(page.locator('main [name="intent"]')).toHaveCount(0);
      await assertCheckoutRouteWidths(page);
      await capture(page, "checkout-cancelled", theme, js);
    }
  }
  await page.context().close();
}

/**
 * The summary every page that ends in money folds above its work: shut it says the amount, open it
 * draws one frame, and from 64rem the page's own column says it instead.
 */
async function foldedSummaries(js, theme, forcedColors = "none") {
  const page = await open(js, "reduce", theme, forcedColors);
  for (const [name, session, path] of [
    ["checkout", "payer", "/checkout/buy/session/chk_1"],
    ["payment", "payer", "/account/payments/pay_1"],
    ["payment-start", "payer", "/account/payments/new?orderIds=ord_pay"],
    ["sell-list", "trader", "/account/sell-list"],
    [
      "sell-checkout",
      "trader",
      "/checkout/sell/session/chk_one?readinessSnapshotId=srs_1&readinessSourceRevision=rev_7",
    ],
  ]) {
    await page.context().addCookies([{ name: "chase_sets_session", value: session, url: origin }]);
    await page.setViewportSize({ width: 320, height: 740 });
    await visit(page, path);
    // The bar with the amount floats like the navigation under it: clear of the screen's edges and
    // of the navigation, with its own frame all round.
    const bar = page.locator(`.${name}-page__bar`);
    if (["checkout", "payment", "payment-start"].includes(name)) {
      const box = await bar.boundingBox();
      const nav = await page.getByRole("navigation", { name: "Marketplace", exact: true }).boundingBox();
      assert(box.x > 0 && box.x + box.width < 320, `${name} bar stands clear of the screen's edges`);
      assert(box.y + box.height <= nav.y, `${name} bar stands above the navigation`);
      await expect(bar).toHaveCSS("border-bottom-width", "1px");
      assert(await bar.evaluate((el) => el.scrollWidth <= el.clientWidth), `${name} bar holds its words at 320`);
    }
    // A phone has one Confirm payment, the bar's. From 48rem the bar goes and the card's own is the one.
    const confirm = page.getByRole("button", { name: "Confirm payment" });
    if (name === "payment") {
      await expect(page.locator("[data-payment-confirm]")).toHaveCount(2);
      await expect(confirm).toHaveCount(1);
    }
    const fold = page.locator("main [data-phone-summary]");
    const toggle = fold.locator(":scope > summary");
    const body = fold.locator(".phone-summary__body");
    await expect(fold).toHaveCount(1);
    await expect(body).toBeHidden();
    assert.match(
      await toggle.locator(".phone-summary__amount").innerText(),
      /\S/,
      `${name} says its amount while shut`,
    );
    assert(
      await toggle.evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && el.offsetHeight >= 44),
      `${name} summary fits at 320`,
    );
    await toggle.press("Enter");
    await expect(body).toBeVisible();
    await expect(toggle.locator("svg")).toHaveCSS("rotate", "180deg");
    const framed = await body
      .locator(":scope > *")
      .evaluateAll((parts) => parts.filter((part) => getComputedStyle(part).borderLeftWidth !== "0px").length);
    assert.equal(framed, 0, `${name} summary draws one frame`);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${name} open at 320`);
    await page.setViewportSize({ width: 390, height: 844 });
    // axe needs the page's own scripts to run.
    if (js) await auditPanel(page, fold, `Folded summary, ${name}`, theme);
    await fold.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await capture(page, `folded-summary-${name}`, theme, js);
    await page.setViewportSize({ width: 1280, height: 900 });
    await expect(fold).toBeHidden();
    await expect(page.locator("main aside").first()).toBeVisible();
    if (name === "payment") await expect(confirm).toHaveCount(1);
  }
  await page.context().close();
}

/** Every page that keeps a bar on a phone's screen: tabbing down it, no bar covers the control with focus. */
async function focusStaysInSight(js) {
  const page = await open(js, "reduce", "light");
  const main = page.locator("main");
  const shipping = "/account/sales/shipments";
  // A phone's screen with the browser's own bars on it.
  const screens = [
    [390, 664],
    [320, 568],
  ];
  const opened = {
    packing: () => capture(page, `packing-bar-${page.viewportSize().width}`, "light", js),
    // The saved address and email are rows to check, not fields to fill in again.
    "offer checkout": async () => {
      await expect(main.getByText("42 Binder Lane")).toBeVisible();
      await expect(main.locator('[type="email"], [data-step="delivery"]')).toHaveCount(0);
      await capture(page, `offer-checkout-${page.viewportSize().width}`, "light", js);
    },
    "pick list": async () => {
      await main.getByRole("button", { name: "Start picking", exact: true }).tap();
      await expect(main.locator("progress")).toBeVisible();
      await main.locator('input[type="number"]').last().focus();
      await capture(page, `pick-list-counting-${page.viewportSize().width}`, "light", js);
    },
    "buying labels": async () => {
      await main.getByRole("button", { name: "Review labels", exact: true }).tap();
      for (const title of ["Package weights", "Show each package and choose how it ships"]) {
        const fold = main.locator("details").filter({ has: page.locator("summary").filter({ hasText: title }) });
        if (!(await fold.evaluate((details) => details.open))) {
          const folded = fold.locator("summary");
          // Clear of the bar at the screen's end, as a reader scrolls it before pressing it.
          await folded.evaluate((summary) => summary.scrollIntoView({ block: "center" }));
          await folded.tap();
        }
        await expect(fold.getByRole("button", { name: "Update total", exact: true })).toBeVisible();
      }
      await main.getByRole("button", { name: "Update total", exact: true }).first().focus();
      await capture(page, `labels-weighing-${page.viewportSize().width}`, "light", js);
    },
    "adding stock": async () => {
      await main.getByRole("searchbox").fill("time");
      await page.keyboard.press("Enter");
      await expect(page.getByRole("textbox", { name: /^Copies of / })).toHaveCount(49);
    },
    listings: async () => {
      await main.locator('[name="listingIds"]').first().check();
      await expect(main.getByRole("button", { name: "Clear selection", exact: true })).toBeVisible();
    },
    "your offers": async () => {
      await main.getByLabel("Select your offer for Pikachu").check();
      await expect(main.getByRole("button", { name: "Clear", exact: true })).toBeVisible();
    },
  };
  const covered = [];
  for (const [name, session, path, sizes = screens] of [
    ["cart", "collector", "/account/cart"],
    // The item's bar is held in view on a tall phone only.
    [
      "item",
      "collector",
      "/items/charizard?dimension.dim_form=chc_graded&dimension.dim_grade=chc_grade_7",
      [[390, 844]],
    ],
    ["checkout", "payer", "/checkout/buy/session/chk_1"],
    ["offer checkout", "payer", "/checkout/buy/session/chk_offer"],
    ["payment", "payer", "/account/payments/pay_1"],
    ["payment start", "payer", "/account/payments/new?orderIds=ord_pay"],
    ["Sell List", "trader", "/account/sell-list"],
    [
      "seller checkout",
      "trader",
      "/checkout/sell/session/chk_one?readinessSnapshotId=srs_1&readinessSourceRevision=rev_7",
    ],
    ["offer match", "trader", "/account/offers/matches/off_ready"],
    ["your offers", "trader", "/account/offers/submitted"],
    ["listings", "lister", "/account/listings"],
    ["packing", "shipper", shipping + "/shp_full/packing"],
    ["pick list", "shipper", shipping + "/pick-list"],
    ["buying labels", "shipper", shipping + "/postage"],
    ["adding stock", "intake_two", "/account/inventory/add"],
  ]) {
    await page.context().addCookies([{ name: "chase_sets_session", value: session, url: origin }]);
    for (const [width, height] of sizes) {
      await page.setViewportSize({ width, height });
      await visit(page, path);
      await opened[name]?.();
      await page.waitForLoadState("load"); // a step may have loaded a page of its own
      const found = await coveredStops(page);
      assert(found.stops > 2, `${name} was tabbed through at ${width}: ${found.stops} controls`);
      const last = found.covered.at(-1) ?? "";
      assert(found.left, `${name} was tabbed to its end at ${width}: ${found.stops} controls. ${last}`);
      covered.push(...found.covered.map((stop) => `${name} at ${width}: ${stop}`));
    }
  }
  // The same two working pages with room beside their bars.
  await page.context().addCookies([{ name: "chase_sets_session", value: "shipper", url: origin }]);
  for (const [width, height] of [
    [768, 1024],
    [1280, 900],
  ]) {
    await page.setViewportSize({ width, height });
    await visit(page, shipping + "/shp_full/packing");
    await opened.packing();
    await visit(page, shipping + "/pick-list");
    await opened["pick list"]();
  }
  assert.deepEqual(covered, [], "a focused control is under a bar");

  // A phone draws only the bar's button to continue. Enter in the form's field still sends the form.
  await page.context().addCookies([{ name: "chase_sets_session", value: "eligible_rich", url: origin }]);
  await page.setViewportSize({ width: 390, height: 664 });
  await visit(page, "/account/payments/new?orderIds=ord_pay");
  await expect(main.getByRole("button", { name: "Continue to payment", exact: true })).toHaveCount(1);
  await main.getByLabel("Custom wallet amount").press("Enter");
  await expect(page).toHaveURL(/\/account\/payments\/pay_new\b/);
  await page.context().close();
}

/** A payment's status redraws its page. A summary the buyer had open stays open. */
async function foldedSummaryOutlivesARedraw(theme) {
  const page = await open(true, "reduce", theme);
  await page.context().addCookies([{ name: "chase_sets_session", value: "payer", url: origin }]);
  await page.route(/\/account\/payments\/pay_1\/status/, async (route) => {
    const paid = route.request().url().replace("/pay_1/", "/pay_paid/");
    await route.fulfill({ response: await route.fetch({ url: paid }) });
  });
  await visit(page, "/account/payments/pay_1");
  const fold = page.locator("main [data-phone-summary]");
  await fold.locator(":scope > summary").tap();
  await expect(fold).toHaveAttribute("open");
  await expect(page.getByRole("heading", { name: "Payment complete" })).toBeVisible({ timeout: 15_000 });
  await expect(fold).toHaveAttribute("open");
  await expect(fold.locator(".phone-summary__body")).toBeVisible();
  await page.context().close();
}

async function checkoutRecordedPayment(js, theme, forcedColors = "none") {
  const page = await open(js, "reduce", theme, forcedColors);
  await page.context().addCookies([{ name: "chase_sets_session", value: "payer", url: origin }]);
  // A different payment method in the URL must not reprice an existing payment.
  await visit(page, "/checkout/buy/session/chk_paid?paymentMethodCategory=bank-account");
  await assertCheckoutRouteFrame(page, "Continue to payment");
  await assertCheckoutRouteWidths(page);
  if (forcedColors === "active") await assertCheckoutForcedColors(page, "Continue to payment");
  const summary = page.locator("[data-phone-summary]");
  await expect(summary.locator("summary")).toContainText("$638.83");
  await summary.locator("summary").tap();
  await expect(summary.locator("[data-total]")).toHaveText("$638.83");
  await expect(summary.locator("[data-fee]")).toHaveText("$18.83");
  await expect(page.locator("[data-commit]")).toHaveCount(0);
  await expect(page.locator('[data-payment="pay_1"]')).toContainText("$638.83");
  await expect(page.locator('[data-payment="pay_1"]').getByRole("link", { name: "Continue to payment" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Continue to payment" })).toHaveCount(1);
  await visit(page, "/checkout/buy/session/chk_payment_captured");
  const recorded = page.locator('[data-payment="pay_captured"]');
  await expect(recorded.getByRole("heading", { name: "Paid", exact: true })).toBeVisible();
  await expect(recorded.getByRole("link", { name: "View payment" })).toHaveAttribute(
    "href",
    "/account/payments/pay_captured",
  );
  await expect(page.getByText("Continue to payment", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "View payment" })).toHaveCount(1);
  await expect(page.locator(".checkout-page__bar")).toHaveCount(0);
  await capture(page, "checkout-recorded", theme, js);
  await visit(page, "/checkout/buy/session/chk_paydown");
  await expect(summary.locator("summary")).toContainText("Pending");
  await expect(page.locator("[data-commit]")).toHaveCount(0);
  await page.context().close();
}

/** Where a buyer has orders sent: the first address, the saved ones, changing one and removing one. */
async function shippingAddresses(js, theme, forcedColors = "none") {
  const page = await open(js, "reduce", theme, forcedColors);
  const main = page.locator("main");
  const as = (session) => page.context().addCookies([{ name: "chase_sets_session", value: session, url: origin }]);
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
  const audit = (part, name) => (js ? auditPanel(page, part, name, theme) : undefined);
  await as("addresser_new");
  await page.setViewportSize({ width: 320, height: 740 });
  await visit(page, "/account/shipping-addresses");
  await expect(main.getByLabel("Recipient name")).toBeVisible();
  await expect(main.getByRole("listitem")).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await audit(main, "First address");
  await capture(page, "addresses-empty", theme, js);

  await as("addresser");
  await visit(page, "/account/shipping-addresses");
  const cards = main.getByRole("region", { name: "Saved addresses" }).getByRole("listitem");
  await expect(cards).toHaveCount(2);
  await expect(main.getByLabel("Recipient name").first()).toBeHidden();
  assert(
    await cards.first().evaluate((el) => el.getBoundingClientRect().top < innerHeight / 2 + 100),
    "a saved address is in view without scrolling past a form",
  );
  await audit(main, "Saved addresses");
  await capture(page, "addresses", theme, js);

  const work = cards.nth(1);
  await work.getByText("Edit address", { exact: true }).tap();
  await expect(work.getByLabel("City", { exact: true })).toHaveValue("Austin");
  await expect(work.getByLabel("Label", { exact: true })).toHaveAccessibleDescription(/We use the name and city/);
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    assert(await fits(), "editing an address fits at " + width);
    await work.evaluate((el) => el.scrollIntoView({ block: "start", behavior: "instant" }));
    if (width !== 320) await capture(page, "addresses-edit-" + width, theme, js);
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await work.getByLabel("Address line 1").fill("0 Nowhere");
  await work.getByRole("button", { name: "Save changes" }).tap();
  const undelivered = work.getByText("We could not confirm that mail can be delivered to this address.");
  await expect(undelivered).toBeInViewport({ ratio: 1 });
  await expect(undelivered.locator("..")).toBeFocused();
  await expect(work.getByLabel("Address line 1")).toHaveValue("0 Nowhere");
  await capture(page, "addresses-edit-refused", theme, js);
  await visit(page, "/account/shipping-addresses");
  await work.getByRole("button", { name: "Remove" }).tap();
  const asks = page.getByRole("dialog", { name: "Remove this address?" });
  await expect(asks).toBeVisible();
  assert(await asks.evaluate((el) => el.matches(":modal")), "Remove asks in a modal");
  await audit(asks, "Remove address");
  await capture(page, "addresses-remove", theme, js);
  await asks.getByRole("button", { name: "Cancel" }).tap();
  await expect(asks).toBeHidden();

  await main.getByText("Add an address", { exact: true }).tap();
  const add = page.locator("#add-form");
  await add.getByLabel("Recipient name").fill("Synthetic Collector");
  await add.getByLabel("Address line 1").fill("1 Suggest Way");
  await add.getByLabel("City").fill("Austin");
  await add.getByLabel("State").fill("TX");
  await add.getByLabel("Postal code").fill("78701");
  await add.getByRole("button", { name: "Save address" }).tap();
  const suggested = add.getByRole("button", { name: "Use suggested address" });
  await expect(suggested).toBeVisible();
  await suggested.scrollIntoViewIfNeeded();
  assert(await fits(), "the suggested address fits");
  await audit(add, "Suggested address");
  await capture(page, "addresses-suggested", theme, js);
  await add.getByRole("button", { name: "Use the address I entered" }).tap();
  await expect(main.getByText("Your change was saved")).toBeVisible();
  await page.context().close();
}

/** The account's own pages: what each says first, and the question asked before something is taken away. */
async function accountPages(js, theme, forcedColors = "none") {
  const page = await open(js, "reduce", theme, forcedColors);
  await page.context().addCookies([{ name: "chase_sets_session", value: "account_owner", url: origin }]);
  const main = page.locator("main");
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
  const audit = (part, name) => (js ? auditPanel(page, part, name, theme) : undefined);
  const asks = async (name, button, title) => {
    await button.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await button.tap();
    const dialog = page.getByRole("dialog", { name: title });
    await expect(dialog).toBeVisible();
    assert(await dialog.evaluate((el) => el.matches(":modal")), title + " asks in a modal");
    await audit(dialog, title);
    await capture(page, name, theme, js);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).tap();
    await expect(dialog).toBeHidden();
  };
  for (const [name, path, heading] of [
    ["account-home", "/account", "Synthetic Shop"],
    ["account-security", "/account/security", "Security"],
    ["account-sessions", "/account/sessions", "Where you're signed in"],
    ["account-sessions-all", "/account/sessions?status=all", "Where you're signed in"],
    ["account-session", "/account/sessions/ses_one", "Sign-in details"],
    ["account-team", "/account/team", "Team"],
    ["account-agreements", "/account/consents", "Your agreements"],
  ]) {
    await page.setViewportSize({ width: 390, height: 844 });
    await visit(page, path);
    await expect(page.getByRole("heading", { level: 1, name: heading, exact: true })).toBeVisible();
    await audit(main, name);
    for (const [width, height] of [
      [320, 844],
      [390, 844],
      [768, 1024],
      [1280, 900],
    ]) {
      await page.setViewportSize({ width, height });
      assert(await fits(), name + " fits at " + width);
      await capture(page, name + "-" + width, theme, js);
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });

  // What removes access or a record is the last thing its card offers.
  await visit(page, "/account/team");
  for (const card of await main
    .getByRole("listitem")
    .filter({ has: page.locator("[commandfor^='revoke-member-dialog-']") })
    .all()) {
    const last = card.locator("a[href], button:not(dialog button), summary").last();
    await expect(last).toHaveText("Remove");
  }

  await visit(page, "/account");
  const hub = main.getByRole("navigation", { name: "Manage your account" });
  await expect(hub.getByRole("link")).toHaveCount(10);
  for (const link of await hub.getByRole("link").all()) {
    assert((await link.boundingBox()).height >= 44, "each account page is an easy target");
  }

  await visit(page, "/account/security");
  await asks("account-replace-key", main.getByRole("button", { name: "Replace key" }), "Replace Shop sync?");
  const [current, next] = [main.getByLabel("Current password"), main.getByLabel("New password")];
  await current.fill("wrong");
  await next.fill("synthetic new password");
  await main.getByRole("button", { name: "Change password" }).tap();
  const why = main.getByText("That isn't your current password.");
  await expect(current).toBeFocused();
  await expect(why).toBeInViewport({ ratio: 1 });
  const [said, bar] = [await why.boundingBox(), await page.locator(".market-nav__phone").boundingBox()];
  assert(said.y + said.height <= bar.y, "why the password was refused is under the phone navigation");
  for (const field of [current, next]) await expect(field).toHaveValue("");
  await audit(main, "account-password-refused");
  await capture(page, "account-password-refused", theme, js);
  await current.fill("synthetic password");
  await next.fill("synthetic new password");
  await main.getByRole("button", { name: "Change password" }).tap();
  await expect(main.getByText("Your password was saved. You're signed out everywhere else.")).toBeVisible();

  await visit(page, "/account/sessions");
  const signIns = main.getByRole("region", { name: "Signed in now" }).getByRole("listitem");
  await expect(signIns).toHaveCount(3);
  await expect(signIns.first()).toContainText("This browser");
  await expect(signIns.first().getByRole("button", { name: "Sign out" })).toHaveCount(0);
  await asks(
    "account-sign-out",
    signIns.nth(1).getByRole("button", { name: "Sign out", exact: true }),
    "Sign out that browser?",
  );

  await visit(page, "/account/team");
  const people = main.getByRole("region", { name: "People" }).getByRole("listitem");
  await expect(people).toHaveCount(2);
  await expect(people.first()).toContainText("An account needs at least one owner.");
  await people.nth(1).evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  await people.nth(1).getByText("Change role", { exact: true }).tap();
  await expect(people.nth(1).getByLabel("Role")).toHaveValue("manager");
  await people.nth(1).evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  await capture(page, "account-team-role", theme, js);
  await asks("account-team-remove", people.nth(1).getByRole("button", { name: "Remove" }), "Remove Synthetic Manager?");
  const inviting = main.getByText("Invite someone", { exact: true });
  await inviting.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  await inviting.tap();
  const invite = page.locator("#invite-form");
  await expect(invite.getByLabel("Role", { exact: true })).toHaveValue("viewer");
  await invite.getByLabel("Email").fill("bad@chasesets.test");
  await audit(invite, "Invite someone");
  await invite.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  await capture(page, "account-team-invite", theme, js);
  await invite.getByRole("button", { name: "Send invitation" }).tap();
  await expect(invite.getByText("Some details are invalid.")).toBeInViewport({ ratio: 1 });
  await expect(invite.getByLabel("Email")).toHaveValue("bad@chasesets.test");
  await capture(page, "account-team-invite-refused", theme, js);

  await visit(page, "/account/consents");
  await asks(
    "account-withdraw",
    main.getByRole("button", { name: "Withdraw" }).first(),
    "Withdraw from the Terms of Service?",
  );
  await page.context().close();
}

/** The passkeys a person has: each says when it was added and used, asks before it goes, and stays when it is the only way in. */
async function ownPasskeys(js, theme, forcedColors = "none") {
  const page = await open(js, "reduce", theme, forcedColors);
  const as = (value) => page.context().addCookies([{ name: "chase_sets_session", value, url: origin }]);
  const main = page.locator("main");
  const removes = main.getByRole("button", { name: "Remove passkey", exact: true });
  const center = (part) => part.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  const inside = async (part, name) => {
    const [box, width] = [await part.boundingBox(), page.viewportSize().width];
    assert(box && box.x >= 0 && box.x + box.width <= width, name + " is inside the screen at " + width);
  };
  for (const [width, height] of [
    [320, 844],
    [1280, 900],
  ]) {
    await page.setViewportSize({ width, height });
    await as("guard");
    await visit(page, "/account/security");
    await expect(removes).toHaveCount(2);
    for (const remove of await removes.all()) {
      await inside(remove, "Remove passkey");
      assert((await remove.boundingBox()).height >= 44, "Remove passkey is an easy target");
    }
    await center(removes.last());
    await capture(page, "account-passkeys-" + width, theme, js);
    await removes.last().tap();
    const asks = page.getByRole("dialog", { name: /^Remove the passkey added / });
    await expect(asks).toBeVisible();
    assert(await asks.evaluate((el) => el.matches(":modal")), "removing a passkey asks in a modal");
    await inside(asks, "The question");
    await expect(asks.getByText(/You can still sign in with your password, an email link,/)).toBeInViewport({
      ratio: 1,
    });
    if (js) await auditPanel(page, asks, "Remove a passkey", theme);
    await capture(page, "account-passkey-remove-" + width, theme, js);
    await asks.getByRole("button", { name: "Cancel", exact: true }).tap();
    await expect(asks).toBeHidden();
    await removes.last().tap();
    await asks.getByRole("button", { name: "Remove passkey", exact: true }).tap();
    await expect(main.getByText(/^Your passkey was removed\. You're signed out everywhere else\./)).toBeInViewport({
      ratio: 1,
    });

    // A removal that was not confirmed says so first, and the same one can be sent again.
    await visit(page, "/account/security");
    await page
      .locator("#remove-passkey-dialog-crd_key input[name=passkey_id]")
      .evaluate((el) => (el.value = "crd_down"));
    await center(removes.last());
    await removes.last().tap();
    await asks.getByRole("button", { name: "Remove passkey", exact: true }).tap();
    await expect(main.getByText(/^We couldn't confirm that your passkey was removed/)).toBeInViewport({ ratio: 1 });
    await inside(main.getByRole("button", { name: "Try again", exact: true }), "Try again");
    await capture(page, "account-passkey-unconfirmed-" + width, theme, js);

    await as("guard_email");
    await visit(page, "/account/security");
    await expect(removes).toHaveCount(0);
    const stays = main.getByText(/^This is the only way you can sign in/);
    await center(stays);
    await capture(page, "account-passkey-only-" + width, theme, js);
  }
  await page.context().close();
}

/** The browser makes a passkey and the page hands it on. WebAuthn takes a named host, so this one is localhost. */
async function addPasskey() {
  const host = origin.replace("127.0.0.1", "localhost");
  const context = await browser.newContext({ baseURL: host, serviceWorkers: "block" });
  await context.addCookies([
    { name: "chase_sets_session", value: "account_owner", url: host },
    { name: "chase_sets_color_mode", value: "light", url: host },
  ]);
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  page.on("pageerror", (error) => errors.push(error.message));
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: false,
      automaticPresenceSimulation: true,
    },
  });
  const made = async () => (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials.length;
  const held = async () =>
    (await cdp.send("WebAuthn.getCredentials", { authenticatorId })).credentials.map((one) => one.credentialId);
  const add = page.getByRole("button", { name: "Add a passkey", exact: true });

  await page.goto("/account/security");
  await add.click();
  await expect(page.getByText("We couldn't create a passkey", { exact: true })).toBeVisible();
  assert.equal(await made(), 0, "a person who isn't verified makes no passkey");

  await cdp.send("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: true });
  await add.click();
  await expect(page.getByText("Your passkey was added. You can sign in with it now.")).toBeVisible();
  assert.equal(await made(), 1);

  // Another one leaves the first on the device: both are listed, so both must still sign in.
  const first = await held();
  await page.goto("/account/security");
  await add.click();
  await expect(page.getByText("Your passkey was added. You can sign in with it now.")).toBeVisible();
  assert.equal(await made(), 2, "a second passkey does not replace the first on the device");
  assert((await held()).includes(first[0]), "the first passkey is still on the device");

  // Auth has neither (this one's answers are made up), so the browser stops offering the one it used.
  const both = await held();
  const use = page.getByRole("button", { name: "Use a passkey", exact: true });
  await page.setViewportSize({ width: 320, height: 844 });
  await page.goto("/sign-in?signInIdentifier=collector%40example.test&signInMethod=passkey");
  await use.click();
  const unknown = page.getByText(/^We don't know this passkey\. It may have been removed\./);
  await expect(unknown).toBeInViewport({ ratio: 1 });
  await capture(page, "sign-in-passkey-unknown-320", "light");
  await page.setViewportSize({ width: 1280, height: 900 });
  await expect(unknown).toBeInViewport({ ratio: 1 });
  await capture(page, "sign-in-passkey-unknown-1280", "light");
  await expect.poll(made, { message: "the browser forgets a passkey Auth does not have" }).toBe(1);
  assert(both.includes((await held())[0]), "only that one");
  await expect(use).toBeEnabled();
  await context.close();
}
/** From an accepted offer to its order and from the order to its payment, with the time left to pay. */
async function offerToPayment(js, theme, forcedColors = "none") {
  const page = await open(js, "reduce", theme, forcedColors);
  await page.context().addCookies([{ name: "chase_sets_session", value: "offer_buyer", url: origin }]);
  const main = page.locator("main");
  const link = (name) => main.getByRole("link", { name, exact: true });
  for (const [name, path, shown] of [
    ["purchases", "/account/purchases", main.getByText(/^Pay by /)],
    ["purchase-to-pay", "/account/purchases/ord_open", link("Pay now")],
    ["purchase-confirming", "/account/purchases/ord_paying", link("Go to payment")],
    ["purchase-paid", "/account/purchases/ord_paid", main.getByText("You paid", { exact: true })],
    ["purchase-paid-together", "/account/purchases/ord_packed", main.getByText(/^You paid for 3 purchases together/)],
    ["offers-ordered", "/account/offers/submitted", link("Open order for Mewtwo, " + longest)],
    ["offer-ordered", "/account/offers/submitted/off_taken", link("Open order")],
  ]) {
    await page.setViewportSize({ width: 390, height: 844 });
    await visit(page, path);
    await expect(shown).toHaveCount(1);
    if (js) await auditPanel(page, main, name, theme);
    for (const width of [320, 390, 768, 1280]) {
      await page.setViewportSize({ width, height: width < 768 ? 844 : 900 });
      assert(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
        name + " fits at " + width,
      );
      if (name === "purchases") {
        // A card without a deadline sits beside one with it, and its button must not grow to fill the row.
        const heights = await main
          .getByRole("article")
          .getByRole("link")
          .evaluateAll((links) => links.map((el) => Math.round(el.getBoundingClientRect().height)));
        assert(heights.length > 1 && new Set(heights).size === 1, "card buttons at " + width + ": " + heights);
      }
      await shown.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
      await expect(shown).toBeInViewport({ ratio: 1 });
      await capture(page, name + "-" + width, theme, js);
    }
  }
  // The links lead through: the offer, its order, and what a paid order was paid with.
  await page.setViewportSize({ width: 390, height: 844 });
  await visit(page, "/account/offers/submitted");
  await link("Open order for Mewtwo, " + longest).tap();
  await expect(page).toHaveURL(/\/account\/purchases\/ord_open$/);
  await visit(page, "/account/purchases/ord_paid");
  await expect(link("View payment")).toHaveAttribute("href", "/account/payments/pay_alone");
  await page.context().close();
}

/** The buyer's offers and their automatic prices: choosing, withdrawing, setting a limit and checking before it is on. */
async function buyerOffers(js, theme, forcedColors = "none") {
  const page = await open(js, "reduce", theme, forcedColors);
  await page.context().addCookies([{ name: "chase_sets_session", value: "trader", url: origin }]);
  const main = page.locator("main");
  const list = "/account/offers/submitted";
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
  const audit = (part, name) => (js ? auditPanel(page, part, name, theme) : undefined);
  const asks = async (name, button, title) => {
    await button.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await button.tap();
    const dialog = page.getByRole("dialog", { name: title });
    await expect(dialog).toBeVisible();
    assert(await dialog.evaluate((el) => el.matches(":modal")), title + " asks in a modal");
    await audit(dialog, title);
    await capture(page, name, theme, js);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).tap();
    await expect(dialog).toBeHidden();
  };
  for (const [name, path, heading] of [
    ["offers", list, "Your offers"],
    ["offers-empty", list + "?status=withdrawn", "Your offers"],
    ["offers-review", list + "?policy=bop_new1", "Your offers"],
    ["offer-open", list + "/off_open", "Pikachu"],
    ["offer-held", list + "/off_open?policy=bop_held", "Pikachu"],
    ["offer-paused", list + "/off_paused", "Charizard"],
    ["offer-accepted", list + "/off_taken", "Mewtwo"],
  ]) {
    await page.setViewportSize({ width: 390, height: 844 });
    await visit(page, path);
    await expect(page.getByRole("heading", { level: 1, name: heading, exact: true })).toBeVisible();
    await audit(main, name);
    const review = main.getByRole("region", { name: "Check this before you turn it on" });
    if (name === "offers-review") await expect(review).toContainText("Your price changes from $17.75 to $16.50 each.");
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({ width, height: width === 1280 ? 900 : 844 });
      assert(await fits(), name + " fits at " + width);
      if (name === "offers-review") {
        await review.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
      }
      if (width !== 320) await capture(page, name + "-" + width, theme, js);
    }
  }

  // While the buyer is away sellers see none of the open offers, on the list and on an offer's page.
  await page.setViewportSize({ width: 320, height: 844 });
  await page.context().addCookies([{ name: "chase_sets_session", value: "offers_away", url: origin }]);
  for (const [name, path] of [
    ["offers-away", list],
    ["offer-away", list + "/off_open"],
  ]) {
    await visit(page, path);
    await expect(main.getByRole("link", { name: "Change your time away", exact: true })).toBeVisible();
    assert(await fits(), name + " fits at 320");
    await audit(main, name);
    await capture(page, name, theme, js);
  }
  await page.context().addCookies([{ name: "chase_sets_session", value: "trader", url: origin }]);

  await page.setViewportSize({ width: 390, height: 844 });
  await visit(page, list);
  const bar = main.getByRole("button", { name: "Clear", exact: true }).locator("xpath=..");
  await expect(bar).toBeHidden();
  await main.getByLabel("Select your offer for Pikachu").tap();
  await expect(bar).toBeVisible();
  if (js) await expect(bar).toContainText("1 selected");
  const dock = await page.getByRole("navigation", { name: "Marketplace", exact: true }).boundingBox();
  const box = await bar.boundingBox();
  assert(box.y + box.height <= dock.y + 1, "the chosen offers' actions clear the phone navigation");
  await audit(bar, "Chosen offers");
  await capture(page, "offers-chosen", theme, js);
  await asks(
    "offers-withdraw-chosen",
    bar.getByRole("button", { name: "Withdraw", exact: true }),
    "Withdraw the selected offers?",
  );
  await bar.getByRole("button", { name: "Clear", exact: true }).tap();
  await expect(bar).toBeHidden();
  await asks(
    "offers-withdraw",
    main.getByRole("button", { name: "Withdraw your offer for Pikachu" }),
    "Withdraw your offer for Pikachu, " + longest + "?",
  );

  const automatic = main.getByRole("region", { name: "Automatic offer prices" });
  await asks(
    "offers-stop-automatic",
    automatic.getByRole("button", { name: "Stop", exact: true }),
    "Stop this automatic price for good?",
  );
  await automatic.getByText("Set up an automatic price", { exact: true }).tap();
  const include = automatic.getByLabel("Pikachu, " + longest + ": ");
  const limit = automatic.getByLabel("Highest price each for Pikachu");
  await expect(include).toBeChecked();
  await expect(limit).toBeVisible();
  await expect(limit).toHaveAccessibleDescription(/^At least your price now/);
  await include.uncheck();
  await expect(limit).toBeHidden();
  await include.check();
  await expect(limit).toBeVisible();
  await page.setViewportSize({ width: 320, height: 740 });
  assert(await fits(), "setting up an automatic price fits at 320");
  await page.setViewportSize({ width: 390, height: 844 });
  await limit.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  await audit(automatic, "Set up an automatic price");
  await capture(page, "offers-set-up-automatic", theme, js);

  await visit(page, list);
  await main.getByRole("button", { name: "Pause your offer for Pikachu" }).tap();
  const said = main.getByText("Your offer for Pikachu, " + longest + " is paused.");
  await expect(said).toBeInViewport({ ratio: 1 });
  await capture(page, "offers-paused-one", theme, js);
  await page.context().close();
}

/** Reviews, an account's public page, notifications, saved payment methods and the ways to sign in. */
async function reviewsAndSignIn(js, theme, forcedColors = "none") {
  const page = await open(js, "reduce", theme, forcedColors);
  const main = page.locator("main");
  const as = (session) => page.context().addCookies([{ name: "chase_sets_session", value: session, url: origin }]);
  const fits = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
  const audit = (part, name) => (js ? auditPanel(page, part, name, theme) : undefined);
  const show = (part) => part.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
  // Tabbing down the page never leaves the control that has focus under the shell's top or bottom bar.
  const tabsClear = async (from, name) => {
    await from.focus();
    let seen = 0;
    for (; seen < 40; seen += 1) {
      const covered = await page.evaluate(() => {
        const el = document.activeElement;
        if (!el?.closest("main")) return null;
        const box = el.getBoundingClientRect();
        const top = document.querySelector("[data-shell-header-box='painted']").getBoundingClientRect().bottom;
        const bottom = document.querySelector(".market-nav__phone").getBoundingClientRect().top;
        return box.bottom > bottom || (box.top < top && scrollY > 0) ? el.outerHTML.slice(0, 120) : "";
      });
      if (covered === null) break;
      assert.equal(covered, "", name + ": a focused control is under a bar");
      await page.keyboard.press("Tab");
    }
    assert(seen > 5, name + " was tabbed through, " + seen + " controls");
  };
  const look = async (pages) => {
    for (const [name, path, heading] of pages) {
      await page.setViewportSize({ width: 390, height: 844 });
      await visit(page, path);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(heading);
      await audit(main, name);
      for (const [width, height] of [
        [320, 844],
        [390, 844],
        [768, 1024],
        [1280, 900],
      ]) {
        await page.setViewportSize({ width, height });
        assert(await fits(), name + " fits at " + width);
        await capture(page, name + "-" + width, theme, js);
      }
    }
    await page.setViewportSize({ width: 390, height: 844 });
  };

  // Nobody signed in: the ways in, each with one next step.
  await look([
    ["sign-in", "/sign-in?returnTo=%2Faccount%2Fcart", "Sign in"],
    ["sign-in-password", "/sign-in?signInIdentifier=buyer%40example.test&signInMethod=password", "Sign in"],
    ["register", "/register?returnTo=%2Faccount%2Fcart", "Create your account"],
    ["register-password", "/register?registrationMethod=password", "Create your account"],
    ["account-public", "/accounts/chase-sets", "Chase Sets"],
    ["account-public-empty", "/accounts/quiet", "Chase Sets"],
  ]);

  await as("buyer");
  await visit(page, "/accounts/chase-sets");
  const left = main.locator("#review-rev_1");
  await show(left);
  await capture(page, "account-public-reviews", theme, js);
  await left.getByRole("button", { name: "Report review" }).tap();
  const report = page.getByRole("dialog", { name: "Report review" });
  assert(await report.evaluate((el) => el.matches(":modal")), "Report review asks in a modal");
  await expect(report.getByLabel("Reason")).toHaveValue("");
  await audit(report, "Report review");
  await capture(page, "account-public-report", theme, js);

  await as("reviewer");
  await look([
    ["reviews", "/account/reviews", "Your reviews"],
    ["reviews-received", "/account/reviews/received", "Your reviews"],
    ["reviews-received-empty", "/account/reviews/received?role=buyer", "Your reviews"],
    ["reviews-written", "/account/reviews/written", "Your reviews"],
    ["review", "/account/reviews/rev_good", "Review from Binder Bob"],
    ["review-write", "/account/purchases/ord_rev/review", "Review Card Shop"],
    ["review-paused", "/account/purchases/ord_held/review", "Review Card Shop"],
  ]);

  // One who may open the orders gets the way to each from its review.
  await as("review_seller");
  await look([
    ["reviews-received-orders", "/account/reviews/received", "Your reviews"],
    ["review-order", "/account/reviews/rev_good", "Review from Binder Bob"],
  ]);
  await visit(page, "/account/reviews/received?role=seller");
  await expect(main.getByRole("link", { name: "View order with Binder Bob" })).toHaveAttribute(
    "href",
    "/account/sales/ord_rev_good",
  );
  await as("reviewer");

  // No star is chosen for the person, and a low one asks a buyer to have the order looked at first.
  await visit(page, "/account/purchases/ord_rev/review");
  const stars = main.getByRole("radio");
  await expect(stars).toHaveCount(5);
  await expect(main.getByRole("radio", { checked: true })).toHaveCount(0);
  await main.getByLabel("2 out of 5 stars").check();
  await main.getByText("Was there a problem with this order?", { exact: true }).tap();
  await tabsClear(main.getByLabel("2 out of 5 stars"), "writing a review");
  await main.getByLabel("Arrived damaged").check();
  await show(stars.first());
  // The box asks for five lines, so an empty one shows there is room to say what happened.
  const words = main.getByRole("textbox");
  assert((await words.boundingBox()).height >= 100, "the review box is too short for a few lines");
  await capture(page, "review-write-low", theme, js);
  await main.getByRole("button", { name: "Submit review" }).tap();
  const first = main.getByRole("group", { name: "Resolve this order first?" });
  await expect(first.getByRole("heading")).toBeInViewport({ ratio: 1 });
  await expect(first.getByRole("link", { name: "Report a problem" })).toBeVisible();
  await audit(main, "Resolve this order first");
  await capture(page, "review-write-resolve", theme, js);

  // A refused form comes back with why first, and what was typed still in it.
  const refused = async (words, name) => {
    const why = main.locator("[tabindex='-1']:focus");
    await expect(why).toContainText(words);
    await expect(why).toBeInViewport({ ratio: 1 });
    await audit(main, name);
    await capture(page, name, theme, js);
  };
  await visit(page, "/account/reviews/rev_good");
  await main.getByLabel("Your response").fill("See http://odd.example");
  await main.getByRole("button", { name: "Post response" }).tap();
  await refused("Links must start with https://", "review-reply-refused");
  await expect(main.getByLabel("Your response")).toHaveValue("See http://odd.example");
  await page.context().clearCookies({ name: "chase_sets_session" });
  await visit(page, "/register?registrationMethod=password");
  await main.getByLabel("Display name").fill("Someone");
  await main.getByLabel("Email").fill("taken@example.test");
  await main.getByLabel("Password").fill("hunter22-long");
  await main.getByRole("button", { name: "Create account" }).tap();
  await refused("If you already have an account, sign in instead.", "register-refused");
  await expect(main.getByLabel("Email")).toHaveValue("taken@example.test");
  await expect(main.getByLabel("Password")).toHaveValue("");

  await as("watcher");
  await look([
    ["notifications", "/account/notifications", "Notifications"],
    ["notifications-settings", "/account/notifications?view=settings", "Notifications"],
  ]);
  // Deleting a watched item asks first, and says how to watch it again.
  await visit(page, "/account/notifications?view=settings");
  const watched = main.locator("#product-alerts").getByRole("listitem").first();
  await show(watched);
  await watched.getByRole("button", { name: "Delete", exact: true }).tap();
  const stop = page.getByRole("dialog", { name: "Stop watching Charizard \u00b7 PSA 8?" });
  await expect(stop).toBeVisible();
  assert(await stop.evaluate((el) => el.matches(":modal")), "Delete asks in a modal");
  await expect(stop).toContainText("To watch it again, open the item and choose Watch.");
  await audit(stop, "Stop watching");
  await capture(page, "notifications-delete", theme, js);
  await stop.getByRole("button", { name: "Cancel", exact: true }).tap();
  await expect(stop).toBeHidden();

  await as("buyer");
  await look([
    ["account-agents", "/account/agents", "Connected agents"],
    ["account-agent", "/account/agents/lpa_one", "Synthetic Assistant"],
  ]);
  // With an assistant connected, how to connect one is folded: the connected one is on a phone's
  // first screen, and the steps open where they were.
  await page.setViewportSize({ width: 390, height: 844 });
  await visit(page, "/account/agents");
  const howTo = main.locator("details").filter({ hasText: "Connect an AI assistant" });
  assert(!(await howTo.evaluate((el) => el.open)), "how to connect is folded once one is connected");
  const connected = await main.getByRole("link", { name: /Synthetic Assistant/ }).boundingBox();
  assert(connected && connected.y + connected.height <= 844, "a connected assistant is on the first screen");
  await howTo.locator("summary").tap();
  await expect(howTo.getByText("Connector URL", { exact: true })).toBeVisible();
  await capture(page, "account-agents-how", theme, js);
  await as("payer");
  await look([["payment-methods", "/account/payment-methods", "Payment methods"]]);
  await as("card_none");
  await look([["payment-methods-empty", "/account/payment-methods", "Payment methods"]]);
  // A return is followed on its case: the buyer's label and the day to ship by come first.
  await as("case_ended");
  await look([
    ["support-return-send", "/account/support/sup_send", /\S/],
    ["support-return-back", "/account/support/sup_back", /\S/],
  ]);
  await visit(page, "/account/support/sup_send");
  const label = main.getByRole("link", { name: "Open return label", exact: true });
  await expect(label).toHaveCount(1);
  const box = await label.boundingBox();
  assert(box && box.height >= 44 && box.y + box.height <= 844, "the return label is on a phone's first screen");
  // Once it is back, both are told what the refund waits for.
  await as("case_ended_seller");
  await look([
    ["support-return-check", "/account/support/sup_back", /\S/],
    ["support-return-objected", "/account/support/sup_objected", /\S/],
  ]);
  await page.context().close();
}

try {
  await focusStaysInSight(true);
  await focusStaysInSight(false);
  await reviewsAndSignIn(true, "light");
  await reviewsAndSignIn(false, "dark");
  await reviewsAndSignIn(true, "dark", "active");
  await offerToPayment(true, "light");
  await offerToPayment(false, "dark");
  await offerToPayment(true, "dark", "active");
  await buyerOffers(true, "light");
  await buyerOffers(false, "dark");
  await buyerOffers(true, "dark", "active");
  await accountPages(true, "light");
  await accountPages(false, "dark");
  await accountPages(true, "dark", "active");
  await ownPasskeys(true, "light");
  await ownPasskeys(false, "dark");
  await ownPasskeys(true, "dark", "active");
  await addPasskey();
  await shippingAddresses(true, "light");
  await shippingAddresses(false, "dark");
  await shippingAddresses(true, "dark", "active");
  await checkoutStart(true, "dark");
  await checkoutStart(false, "light");
  await checkoutStart(true, "light", "active");
  await foldedSummaries(true, "light");
  await foldedSummaries(false, "dark");
  await foldedSummaries(true, "dark", "active");
  await foldedSummaryOutlivesARedraw("light");
  await checkoutRecordedPayment(true, "dark");
  await checkoutRecordedPayment(false, "light");
  await checkoutRecordedPayment(true, "dark", "active");
  await checkoutAwaitingQuote(true, "dark");
  await checkoutAwaitingQuote(false, "light");
  await checkoutAwaitingQuote(true, "dark", "active");
  await checkoutAwaitingPayment(true, "light");
  await checkoutAwaitingPayment(false, "dark");
  await checkoutAwaitingPayment(true, "dark", "active");
  await checkoutSavedCards(true, "light");
  await checkoutSavedCards(false, "dark");
  await checkoutShortOfStock(true, "light");
  await checkoutShortOfStock(false, "dark");
  await checkoutShortOfStock(true, "dark", "active");
  await reviewMatches(false, "dark");
  await reviewMatches(true, "dark");
  await reviewMatches(true, "light");
  await signedInAppearance(true);
  await signedInAppearance(false);
  await editAppearance(true);
  await editAppearance(false);
  await refusedAppearance();
  await appearanceGivesFocusBack();
  for (const [js, motion, theme] of [
    [true, "no-preference", "dark"],
    [true, "reduce", "light"],
    [false, "reduce", "dark"],
  ]) {
    const page = await open(js, motion, theme);
    await listingEvidence(page, js, theme);
    await itemDetail(page, js, theme);
    await storefront(page, js, theme);
    if (js) await buyerStateEvidence(page, js, theme);
    await visit(page, "/search?q=pika");
    const trigger = page.locator("#search-filter-trigger");
    const filters = page.locator("#search-filters");
    await trigger.tap();
    await filters.waitFor({ state: "visible" });
    const grip = filters.locator(".motion__grip");
    if (js) {
      await grip.waitFor({ state: "visible" });
      assert.equal(await filters.evaluate((el) => getComputedStyle(el).animationName === "none"), motion === "reduce");
      await swipe(page, grip, 0, 36);
      assert(await filters.evaluate((el) => el.open));
      const content = filters.locator(".search-page__facet").first();
      assert(await filters.evaluate((el) => el.scrollHeight > el.clientHeight));
      await swipe(page, content.locator("summary").first(), 0, -140);
      await page.waitForFunction(() => document.querySelector("#search-filters").scrollTop > 0);
      assert(await filters.evaluate((el) => el.open));
      await swipe(page, grip, 0, 150);
      await filters.waitFor({ state: "hidden" });
      assert.equal(await page.locator("#search-words").inputValue(), "pika");
      await trigger.press("Enter");
      await filters.waitFor({ state: "visible" });
      await page.keyboard.press("Escape");
      await filters.waitFor({ state: "hidden" });
      assert(await trigger.evaluate((el) => document.activeElement === el));
    } else {
      assert(!(await grip.isVisible()));
      await filters.locator('[command="close"]').tap();
      await filters.waitFor({ state: "hidden" });
    }
    await page.setViewportSize({ width: 1280, height: 900 });
    assert(await filters.isVisible());
    assert.equal(await filters.evaluate((el) => getComputedStyle(el).opacity), "1");
    await page.setViewportSize({ width: 390, height: 844 });
    await visit(page, "/items/pictured");
    const photos = page.locator('input[name="item-gallery"]');
    assert.equal(await photos.count(), 3);
    if (js) {
      await swipe(page, page.locator(".item-detail__shot:visible"), -85, 2);
      assert(await photos.nth(1).isChecked());
      await swipe(page, page.locator(".item-detail__shot:visible"), 85, 0);
      assert(await photos.first().isChecked());
      const before = await page.evaluate(() => scrollY);
      await swipe(page, page.locator(".item-detail__shot:visible"), 0, -140);
      await page.waitForFunction((y) => scrollY > y, before);
      assert(await photos.first().isChecked());
    }
    await photos.first().press("ArrowRight");
    assert(await photos.nth(1).isChecked());
    await emptyCatalog(page, js, theme);
    await browseToSell(page, js, theme);
    await setPage(page);
    await gamePage(page, js, theme);
    await printings(page, js, theme);
    await outlineFill(page, theme);
    await categoryNames(page, js, theme);
    await visit(page, "/items/luna-plush");
    await expect(page.getByText("Catalog reference, not seller photos")).toBeVisible();
    assert.equal(await page.locator("h1").innerText(), "Luna plush");
    await expect(page.getByRole("navigation", { name: "Choose market intent" })).toHaveCount(1);
    assert.equal(await page.locator('[name^="dimension."]').count(), 0);
    const shot = page.locator(".item-detail__shot:visible");
    await shot.evaluate((img) => img.decode());
    if (js) await capture(page, "catalog-item", theme);
    assert.equal(await shot.evaluate((img) => getComputedStyle(img).objectFit), "contain");
    if (js) await swipe(page, shot, -90, 0);
    else await page.locator(".item-detail__thumb").last().tap();
    assert(await photos.nth(1).isChecked());
    assert.equal(new URL(page.url()).pathname, "/items/luna-plush");
    await visit(page, "/items/charizard?dimension.dim_form=chc_raw");
    const graded = page.locator('a[href="/items/charizard?dimension.dim_form=chc_graded"]').first();
    await graded.click();
    const grade = page.locator('select[name="dimension.dim_grade"]');
    await grade.focus();
    // A live market update can replace the dock while the grade field keeps focus.
    await expect(page.locator("#item-dock")).toHaveCSS("position", "static");
    await expect(grade).toBeFocused();
    await grade.selectOption("chc_grade_7");
    await grade.locator("..").locator("button").click();
    await page.waitForURL(/dimension.dim_grade=chc_grade_7/);
    assert.equal(await grade.inputValue(), "chc_grade_7");
    const exact = new URL(page.url());
    const listing = page.locator('form:has(button[value="add-listing"])');
    await expect(listing.locator('input[name="lock"]')).toHaveValue("lst_psa");
    await expect(listing.locator('input[name="product"]')).toHaveValue(
      "cat_charizard::dim_form:chc_graded|dim_condition:-|dim_grade:chc_grade_7",
    );
    await expect(page.locator("#item-dock")).toContainText("735.00");
    await page.goBack({ waitUntil: "commit" });
    await page.waitForURL(/chc_graded$/);
    await page.goBack({ waitUntil: "commit" });
    await page.locator('a[href*="dim_condition=chc_nm"]').first().waitFor();
    await visit(page, exact.pathname + exact.search);
    const [add] = await Promise.all([
      page.waitForResponse((r) => r.url() === origin + "/items/charizard/cart" && r.request().method() === "POST"),
      listing.locator('button[value="add-listing"]').click(),
    ]);
    const added = new URLSearchParams(add.request().postData());
    assert.equal(added.get("lock"), "lst_psa");
    assert.equal(added.get("intent"), "add-listing");
    await expect(page.getByText("Added to buy cart", { exact: true })).toBeVisible();
    const viewCart = page.getByRole("link", { name: "View buy cart", exact: true });
    await expect(viewCart).toHaveAttribute("href", /^\/account\/cart\?after_write=/);
    await viewCart.click();
    const line = page.locator('[data-cart-line="cli_new"]');
    await expect(line).toContainText("Charizard");
    await expect(line).toContainText("Graded");
    await expect(line).toContainText("Grade 7");
    await expect(line).toContainText("Card Vault");
    await expect(line.locator("[data-price]")).toContainText("735.00");
    await expect(page.locator("[data-total]")).toContainText("735.00");
    await expect(page.locator(".cart-item__totals")).toContainText(/calculated at checkout/i);
    await page.context().clearCookies();
    await page.context().addCookies([
      { name: "chase_sets_session", value: "buyer", url: origin },
      { name: "chase_sets_color_mode", value: theme, url: origin, httpOnly: true },
    ]);
    await visit(page, "/account/cart");
    assert.match(await page.locator("[data-total]").innerText(), /421\.49/);
    await expect(page.locator(".cart-item__bar")).toContainText("Estimated item subtotal");
    await expect(page.locator(".cart-item__savings")).toContainText("Save $10.99 on items with Card Vault");
    await expect(page.locator(".cart-item__savings")).toContainText("Switching sellers can change shipping.");
    await expect(page.getByText("Estimated total", { exact: true })).toHaveCount(0);
    assert.match(await page.locator(".cart-item__totals").innerText(), /calculated at checkout/i);
    assert.equal(await page.locator('form[action="/account/cart/checkout"]').count(), 2);
    await expect(page.locator('.cart-item__savings input[name="offer"]')).toHaveValue("accepted");
    await expect(page.locator('.cart-item__bar input[name="offer"]')).toHaveValue("declined");
    await inspectCart(page, js, theme);
    await page.locator("[data-cart-line] [data-quantity]").first().focus();
    await expect(page.locator(".cart-item__bar")).toHaveCSS("position", "static");
    await chooseCheckout(page, "accepted");
    await visit(page, "/account/cart");
    await chooseCheckout(page, "declined");
    await deliveredCart(page, js, theme);
    await mixedCart(page, js, theme);
    await guestReturns(page, js, theme);
    // A different fixture owns the address-aware checkout quote. Never submit a payment.
    await page.context().addCookies([{ name: "chase_sets_session", value: "payer", url: origin }]);
    await visit(page, "/checkout/buy/session/chk_1");
    await page.setViewportSize({ width: 390, height: 844 });
    await checkCheckoutInset(page);
    const mobileSummary = page.locator("[data-phone-summary]");
    const toggle = mobileSummary.locator("summary");
    await expect(toggle.getByText("1 item", { exact: true })).toBeVisible();
    await expect(toggle.locator("svg")).toBeVisible();
    await page.setViewportSize({ width: 320, height: 740 });
    assert(await toggle.evaluate((el) => el.scrollWidth <= el.clientWidth + 1 && el.offsetHeight >= 44));
    await toggle.press("Enter");
    await expect(toggle.locator("svg")).toHaveCSS("rotate", "180deg");
    await expect(mobileSummary.getByRole("heading", { name: "Order summary", exact: true })).toHaveCount(1);
    await expect(mobileSummary.getByText("1 item", { exact: true })).toHaveCount(1);
    await expect(toggle.getByText("1 item", { exact: true })).toBeVisible();
    await toggle.press("Space");
    await expect(mobileSummary).not.toHaveAttribute("open");
    await page.setViewportSize({ width: 390, height: 844 });
    await toggle.tap();
    const quote = page.locator("[data-phone-summary] dl.foil-panel__amounts");
    await expect(quote).toBeVisible();
    await expect(quote.locator("[data-total]")).toContainText("$638.83");
    await expect(quote.locator("[data-fee]")).toContainText("$18.83");
    await expect(quote).toHaveCSS("display", "grid");
    if (js) {
      await auditPanel(page, quote, "Checkout quote", theme);
      await quote.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
      await capture(page, "checkout-quote", theme);
    }
    const summary = await page.locator("main").textContent();
    assert(summary.includes("$620.00") && summary.includes("$18.83") && summary.includes("$638.83"));
    await page.setViewportSize({ width: 1280, height: 900 });
    const rail = page.locator("aside dl.foil-panel__amounts");
    await expect(page.locator("aside .checkout-page__summary-head").getByText("1 item", { exact: true })).toBeVisible();
    await expect(rail).toBeVisible();
    await expect(rail.locator("[data-total]")).toHaveText("$638.83");
    await expect(rail.locator("[data-fee]")).toHaveText("$18.83");
    await page.context().close();
    console.log("Buyer mobile:", theme, motion, js ? "touch and keyboard" : "no script");
  }
  {
    const page = await open(true, "reduce", "light", "active");
    await visit(page, "/search?q=pika");
    await expect(page.locator("main")).toBeVisible();
    await expect(page.locator("#search-words")).toBeVisible();
    await expect(page.locator("#search-filter-trigger")).toBeVisible();
    const browseFocus = page.locator("#search-filter-trigger");
    await browseFocus.focus();
    await expect(browseFocus).toBeFocused();
    await expect(browseFocus).toHaveCSS("outline-width", /^(?!0px$)/);
    await expect(page.locator("main h1")).toHaveCount(1);
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      "browse forced-colors overflow",
    );
    const opened = page.locator("#result-1 h3 a");
    const path = await opened.evaluate((el) => new URL(el.href).pathname);
    await openWhileWaiting(page, path, () => opened.click(), "item-loading", "light");
    await itemDetail(page, true, "light", "active");
    await page.context().addCookies([{ name: "chase_sets_session", value: "buyer", url: origin }]);
    await visit(page, "/account/cart");
    await expect(page.locator("main h1")).toHaveCount(1);
    const cartFocus = page.getByRole("button", { name: /^Remove: / }).first();
    await cartFocus.focus();
    await expect(cartFocus).toBeFocused();
    await expect(cartFocus).toHaveCSS("outline-width", /^(?!0px$)/);
    assert(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      "cart forced-colors overflow",
    );
    await page.context().close();
    console.log("Buyer forced colors: browse, cart and item detail focus passed");
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(violations, []);
} finally {
  await visualEvidence.write();
  await browser.close();
}
