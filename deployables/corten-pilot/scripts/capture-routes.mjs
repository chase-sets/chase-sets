// Draws every page and state in packages/design-system/ROUTE_VISUAL_CONTRACT.json for one host, checks
// each as a person would meet it, and keeps the picture. Run only through that host's
// tests::route_evidence: its server and API are local fixtures.
// Usage: node scripts/capture-routes.mjs <host> <origin> [origin with an empty catalog]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { fixturePicture, stripeStandIn } from "./fixture-pictures.mjs";
import { axeRules, paintedContrast, unmarkedChoices } from "./forced-colors.mjs";
import { rivalActions } from "./leading-actions.mjs";
import { drawnStates, readRouteContract, within } from "./route-evidence.mjs";
import { createVisualEvidenceRecorder } from "./visual-evidence.mjs";

const PAGES_AT_ONCE = 4;
// Well past every wait below added up. A page that takes this long has stopped answering.
const PAGE_LIMIT = 120_000;
const [host, origin, emptyOrigin] = process.argv.slice(2);
const contract = readRouteContract();
const routes = contract.routes.filter((route) => route.host === host);
assert(routes.length > 0, `the contract has no routes on ${host}`);
for (const address of [origin, emptyOrigin ?? origin]) assert.match(address, /^http:\/\/127\.0\.0\.1:\d+$/);

const folder = new URL(`../../../artifacts/corten-pilot/routes/${host}/`, import.meta.url);
const picture = (name) => fileURLToPath(new URL(`${name}.png`, folder));
const evidence = createVisualEvidenceRecorder({
  output: fileURLToPath(new URL("manifest.json", folder)),
  producer: `capture-routes ${host}`,
  // What is checked out, not GITHUB_SHA: a run that follows a deployment reports the branch's head there.
  commit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
});
const packages = createRequire(new URL("../../../infrastructure/playwright-evidence/package.json", import.meta.url));
const axe = createRequire(packages.resolve("@axe-core/playwright"))("axe-core");
const browser = await chromium.launch();

async function open(base, cell, session) {
  const { width, height } = contract.viewports.find((viewport) => viewport.name === cell.viewport);
  const context = await browser.newContext({
    baseURL: base,
    viewport: { width, height },
    isMobile: width < 1024,
    hasTouch: width < 1024,
    colorScheme: cell.theme,
    reducedMotion: cell.motion,
    forcedColors: cell.forcedColors,
    serviceWorkers: "block",
  });
  const cookies = { chase_sets_color_mode: cell.theme, ...(session ? { chase_sets_session: session } : {}) };
  await context.addCookies(Object.entries(cookies).map(([name, value]) => ({ name, value, url: base })));
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === base) return route.continue();
    const answer = fixturePicture(url) ?? stripeStandIn(url);
    return answer ? route.fulfill(answer) : route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.problems = [];
  page.on("pageerror", (error) => page.problems.push(error.message));
  return page;
}

/** Fonts and the pictures on screen, drawn. `evaluate` has no time limit of its own. */
async function settle(page) {
  const drawn = page.evaluate(async () => {
    await document.fonts.ready;
    const near = Array.from(document.images).filter((image) => {
      const box = image.getBoundingClientRect();
      return box.height > 0 && box.top < innerHeight && box.bottom > 0;
    });
    await Promise.allSettled(near.map((image) => image.decode()));
  });
  await within(10_000, drawn, `fonts or pictures never finished loading on ${page.url()}`);
}

async function visit(page, address, status = 200) {
  const response = await page.goto(address, { waitUntil: "load" });
  assert.equal(response?.status(), status, `${address} answered ${response?.status()}`);
  await settle(page);
}

/** Amounts that stand alone in a face other than the one figures have. One in a sentence or a control keeps its words' face. */
function plainAmounts(page) {
  return page.evaluate(() => {
    const texts = document.createTreeWalker(document.querySelector("main"), NodeFilter.SHOW_TEXT);
    const found = [];
    while (texts.nextNode()) {
      const text = texts.currentNode.data.trim();
      if (!/^[-+\u2212]?\$\d[\d,]*(?:\.\d+)?$/.test(text)) continue;
      const own = texts.currentNode.parentElement;
      let box = own;
      while (getComputedStyle(box).display === "inline") box = box.parentElement;
      if (box.textContent.trim() !== text || own.closest("a, button, label, option, summary") || !own.checkVisibility())
        continue;
      if (!/mono/i.test(getComputedStyle(own).fontFamily.split(",")[0]))
        found.push(`${text} in ${box.className || box.localName}`);
    }
    return found;
  });
}

/** What must hold on every page, whatever it says. */
async function checkFrame(page) {
  await expect(page.locator("main")).toHaveCount(1);
  await expect(page.locator("h1:visible")).toHaveCount(1);
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  assert(overflow <= 1, `scrolls sideways by ${overflow}px`);
  assert.deepEqual(await plainAmounts(page), [], "an amount on its own is in the design system's figure face");
  assert.deepEqual(await rivalActions(page, "main"), [], "one filled button leads a page");
}

const control = (page, name) =>
  page
    .getByRole("main")
    .getByRole("link", { name })
    .or(page.getByRole("main").getByRole("button", { name }))
    .or(page.getByRole("main").getByRole("tab", { name }))
    .filter({ visible: true })
    .first();

/** The page's next step can be seen, reached, pressed and found by keyboard. */
async function checkAction(page, name) {
  const action = control(page, name);
  await expect(action, `the action "${name}"`).toBeVisible();
  await expect(action, `the action "${name}"`).toBeEnabled();
  await action.scrollIntoViewIfNeeded();
  const box = await action.boundingBox();
  assert(box && box.width >= 24 && box.height >= 24, `"${name}" is ${box?.width} by ${box?.height}`);
  // Playwright's own test that nothing covers it, without pressing it.
  await action.click({ trial: true });
  const look = () =>
    action.evaluate((el) => {
      const { outlineStyle, outlineWidth, outlineColor, boxShadow, borderColor } = getComputedStyle(el);
      return [outlineStyle === "none" ? "" : outlineWidth + outlineColor, boxShadow, borderColor].join(" ");
    });
  const before = await look();
  await action.focus();
  await expect(action).toBeFocused();
  await expect.poll(look, { message: `"${name}" shows no focus` }).not.toBe(before);
}

async function checkReading(page, forced) {
  if (forced) {
    assert.deepEqual(await paintedContrast(page.locator("body")), [], "forced colors keep text readable");
    assert.deepEqual(await unmarkedChoices(page.locator("body")), [], "forced colors mark the current choice");
  }
  await page.evaluate(axe.source);
  const violations = await page.evaluate(async (rules) => {
    const result = await window.axe.run(document, {
      runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      rules,
    });
    return result.violations.map((v) => [v.id, v.nodes[0].target, v.nodes[0].failureSummary]);
  }, axeRules(forced));
  assert.deepEqual(violations, [], "accessibility");
}

/** Leaves `leaving` for a page that never answers, until the page says the next one is on its way. */
async function startWaiting(page, { leaving, address }) {
  await visit(page, leaving);
  const { pathname } = new URL(address, page.url());
  await page.route(
    (url) => url.origin === new URL(page.url()).origin && url.pathname === pathname,
    () => {},
  );
  await page.evaluate((to) => {
    const { committed, finished } = window.navigation.navigate(to);
    for (const outcome of [committed, finished]) outcome.catch(() => {});
  }, address);
  await expect(page.locator("main")).toHaveAttribute("aria-busy", "true");
  const line = () => page.locator("main").evaluate((main) => getComputedStyle(main, "::before").opacity);
  await expect.poll(line, { message: "nothing says the next page is on its way" }).toBe("1");
}

async function draw(route, how, cell) {
  const page = await open(how.catalog === "empty" ? emptyOrigin : origin, cell, how.session);
  try {
    if (how.state === "loading") {
      await startWaiting(page, how);
    } else {
      // A read kept between visits (the landing page's prints) may still be filling on the first one.
      await expect(async () => {
        await visit(page, how.address, how.status);
        await expect(page.locator("h1:visible")).toHaveText(how.heading, { timeout: 1000 });
        if (how.shows) {
          const said = page.getByText(how.shows).filter({ visible: true }).first();
          await expect(said, `"${how.shows}"`).toBeVisible({ timeout: 1000 });
        }
      }).toPass({ timeout: 30_000 });
      // A part Corten reads once the page is there (`ReadAgain::now`): the cart's costs, with its button.
      // The tag is the runtime's own. If a new Corten renames it, this wait passes without waiting.
      const awaited = page.locator("template[data-corten-read-now]");
      await expect(awaited, "a part of the page is still being read").toHaveCount(0);
      await settle(page);
      if (route.surfaceRole && how.state === "ready") {
        await expect(page.locator(`[data-surface-role="${route.surfaceRole}"]`).first()).toBeVisible();
      }
      await expect(control(page, how.action), `the action "${how.action}"`).toBeEnabled();
    }
    await checkFrame(page);
    const name = [how.state, cell.viewport, cell.theme]
      .concat(cell.motion === "reduce" ? "reduced" : [], cell.forcedColors === "active" ? "forced" : [])
      .join("-");
    await evidence.capture(page, picture(`${route.name}/${name}`), {
      reference: route.name,
      state: how.state,
      theme: cell.theme,
      fullPage: how.state !== "loading",
    });
    if (how.state !== "loading") {
      await checkAction(page, how.action);
      if (["phone", "desktop"].includes(cell.viewport)) await checkReading(page, cell.forcedColors === "active");
    }
    assert.deepEqual(page.problems, [], "script errors");
  } finally {
    await page.context().unrouteAll({ behavior: "ignoreErrors" });
    await page.context().close();
  }
}

/** Opens the last link to `to` on the page by keyboard, goes Back, and reads where that left the reader. */
async function drawReturn({ from, to }, viewport) {
  const [source, destination] = [from, to].map((name) => routes.find((route) => route.name === name).states.ready);
  const page = await open(origin, { viewport, theme: "light", motion: "no-preference", forcedColors: "none" });
  try {
    await visit(page, source.address);
    const link = page.getByRole("main").locator(`a[href="${destination.address}"]:visible`).last();
    await link.evaluate((el) => el.scrollIntoView({ block: "center", behavior: "instant" }));
    await link.focus();
    const scrollBefore = await page.evaluate(() => scrollY);
    await page.keyboard.press("Enter");
    await expect(page.locator("h1")).toHaveText(destination.heading);
    await page.goBack();
    await expect(page.locator("h1")).toHaveText(source.heading);
    await expect.poll(() => page.evaluate(() => Math.round(scrollY))).toBe(Math.round(scrollBefore));
    await expect(link).toBeFocused();
    await settle(page);
    const { screenshot } = await evidence.capture(page, picture(`returns/${from}-${to}-${viewport}`), {
      state: "ready",
      theme: "light",
    });
    const scrollAfter = await page.evaluate(() => scrollY);
    const focusReturned = await link.evaluate((el) => el === document.activeElement);
    assert.deepEqual(page.problems, [], "script errors");
    return { from, to, viewport, scrollBefore, scrollAfter, focusReturned, screenshot };
  } finally {
    await page.context().close();
  }
}

const returns = [];
const work = routes.flatMap((route) =>
  drawnStates(route).flatMap((how) =>
    contract.cells.map((cell) => [
      [route.name, how.state, ...Object.values(cell)].join(" "),
      () => draw(route, how, cell),
    ]),
  ),
);
for (const pair of contract.returns.filter(({ from }) => routes.some((route) => route.name === from))) {
  for (const viewport of pair.viewports) {
    const name = `${pair.from} to ${pair.to} and back ${viewport}`;
    work.push([name, async () => returns.push(await drawReturn(pair, viewport))]);
  }
}

const count = work.length;
const failures = [];
async function worker() {
  for (let next = work.shift(); next; next = work.shift()) {
    const [name, run] = next;
    try {
      await within(PAGE_LIMIT, run(), "the page stopped answering");
    } catch (error) {
      failures.push(name);
      console.error(`FAIL ${name}\n${error.message}\n`);
    }
  }
}
await Promise.all(Array.from({ length: PAGES_AT_ONCE }, worker));
// No manifest without every page in order: the pictures alone are for finding out why. Before the browser
// is closed, which would wait for a page that stopped answering; a failed run takes the browser with it.
assert.deepEqual(failures, [], `${failures.length} of ${count} pages are not fit to show`);
await browser.close();
await evidence.write({ returns });
console.log(`captured ${evidence.entries.length} pictures of ${host}`);
