// Run through tests::lost_pictures in the marketplace, admin and public apps. The app and its API are
// local fixtures. Every picture's file is held back, then fails: the page shows the outline of a
// missing picture where the browser would show a broken one, and nothing else on it changes.
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { screenshotOnceDrawn } from "./visual-evidence.mjs";

const [origin, app] = process.argv.slice(2);
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);

/** `[name, address, session]`, each with at least one product, listing or evidence picture. */
const APPS = {
  marketplace: [
    ["home", "/"],
    ["browse", "/search?q=orbit"],
    ["item", "/items/charizard"],
    ["item-gallery", "/items/luna-plush"],
    ["public-listing", "/listings/halo-signal"],
    ["bulk-cart", "/search/cart?q=orbit"],
    ["cart", "/account/cart", "collector"],
    ["listings", "/account/listings", "lister"],
    ["listing", "/account/listings/lst_active", "lister"],
    ["listing-catalog-picture", "/account/listings/lst_bare", "lister"],
    ["sell-list", "/account/sell-list", "trader"],
    ["stock-intake", "/account/inventory/add?q=orbit", "intake_two"],
    ["payment-start", "/account/payments/new?orderIds=ord_pay", "payer"],
  ],
  admin: [
    ["support-request", "/support/requests?requestId=req_1", "support-agent"],
    ["source-observation", "/catalog/source-observations/obs_card", "staff"],
  ],
  public: [["landing", "/"]],
  "public-examples": [["landing", "/"]],
};
const PAGES = APPS[app];
assert(PAGES, `an app with pictures, not ${app}`);

const WORDS = "Picture didn't load";
/** The one file that loads. */
const GOOD = "/good.svg";
const good = { contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="50" height="70"/>' };
const browser = await chromium.launch();
const errors = [];

/** A page whose pictures wait in `gate.held` until `fail`, and its scripts too with `scripts: "hold"`. */
async function open({ width = 390, mode = "light", js = true, session = null, scripts = "run" } = {}) {
  const forced = mode === "forced";
  const theme = mode === "dark" ? "dark" : "light";
  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width, height: width < 600 ? 844 : 900 },
    javaScriptEnabled: js,
    colorScheme: theme,
    forcedColors: forced ? "active" : "none",
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  await context.addCookies([
    { name: "chase_sets_color_mode", value: theme, url: origin },
    ...(session ? [{ name: "chase_sets_session", value: session, url: origin }] : []),
  ]);
  const gate = { failing: false, held: [], scripts: scripts === "hold" ? [] : null };
  await context.route("**/*", (route) => {
    const request = route.request();
    if (new URL(request.url()).pathname === GOOD) return route.fulfill(good);
    if (request.resourceType() === "image") return gate.failing ? route.abort() : gate.held.push(route);
    if (gate.scripts && request.resourceType() === "script") return gate.scripts.push(route);
    return new URL(request.url()).origin === origin ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  page.on("pageerror", (error) => errors.push(`${page.url()}: ${error.message}`));
  const fail = async () => {
    gate.failing = true;
    await Promise.all(gate.held.splice(0).map((route) => route.abort().catch(() => undefined)));
  };
  const run = async () => {
    const waiting = gate.scripts ?? [];
    gate.scripts = null;
    await Promise.all(waiting.map((route) => route.continue()));
  };
  return { page, theme, fail, run };
}

/** The pictures a reader sees, without the ones that only decorate what is behind them. */
const pictures = (page) => page.locator("main img:visible:not([data-own-fallback])");

/** Opens an address, lets the parts it still reads arrive, and asks for the lazy pictures too. */
async function visit(page, address, theme) {
  const response = await page.goto(address, { waitUntil: "domcontentloaded" });
  assert.equal(response?.status(), 200, address);
  await expect(page.locator("template[data-corten-read-now]")).toHaveCount(0);
  await page.evaluate(async (theme) => {
    // An account's saved choice can differ from the one asked for here.
    document.documentElement.dataset.theme = theme;
    for (const fold of document.querySelectorAll("main details")) fold.open = true;
    await document.fonts.ready;
  }, theme);
  await reach(page);
}

/** Scrolls to each picture and stays until it is drawn: a browser asks for a lazy one only then. */
async function reach(page) {
  for (const picture of await pictures(page).all())
    await picture.evaluate(async (img) => {
      img.scrollIntoView({ block: "center" });
      for (let frame = 0; frame < 2; frame++) await new Promise((drawn) => requestAnimationFrame(drawn));
    });
  await page.evaluate(() => scrollTo(0, 0));
}

/** Each picture's box on the page, its text and the page's height. */
const layout = (page) =>
  page.evaluate(() => ({
    height: document.documentElement.scrollHeight,
    pictures: [...document.querySelectorAll("main img:not([data-own-fallback])")]
      .filter((img) => img.checkVisibility())
      .map((img) => {
        const { x, y, width, height } = img.getBoundingClientRect();
        return { alt: img.getAttribute("alt"), box: [x + scrollX, y + scrollY, width, height].map(Math.round) };
      }),
  }));

/** Every picture shows the outline, and it can be drawn. */
async function allLost(page, name) {
  const all = pictures(page);
  await expect
    .poll(() => all.evaluateAll((imgs) => imgs.filter((img) => !("lostPicture" in img.dataset)).length), {
      message: `${name}: pictures still drawn as broken`,
    })
    .toBe(0);
  const drawn = await all.evaluateAll((imgs) =>
    Promise.all(
      imgs.map(async (img) => ({
        file: decodeURIComponent(img.src),
        drawn: await img.decode().then(
          () => true,
          () => false,
        ),
      })),
    ),
  );
  for (const one of drawn) {
    assert(one.drawn, `${name}: the outline draws`);
    assert(one.file.includes(`>${WORDS}</text>`), `${name}: the outline has the words`);
  }
  assert(drawn.length > 0, `${name}: has a picture`);
  await expect(page.locator("main img[data-own-fallback]:visible"), `${name}: decoration is hidden`).toHaveCount(0);
}

// The pictures were still loading: the page keeps its shape and its words when they fail.
for (const [name, address, session] of PAGES) {
  for (const width of [390, 1280]) {
    for (const mode of ["light", "dark", "forced"]) {
      const at = `${name} at ${width} px, ${mode}`;
      const { page, theme, fail } = await open({ width, mode, session });
      await visit(page, address, theme);
      const before = await layout(page);
      const read = await page.locator("main").ariaSnapshot();
      await page.evaluate(() => {
        globalThis.moved = 0;
        new PerformanceObserver((list) => {
          for (const entry of list.getEntries()) globalThis.moved += entry.value;
        }).observe({ type: "layout-shift" });
      });
      await fail();
      await allLost(page, at);
      assert.deepEqual(await layout(page), before, `${at}: nothing moves`);
      assert.equal(await page.evaluate(() => globalThis.moved), 0, `${at}: nothing moves on the way either`);
      assert.equal(await page.locator("main").ariaSnapshot(), read, `${at}: read out as before`);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), `${at}: overflow`);
      await screenshotOnceDrawn(page, {
        path: fileURLToPath(
          new URL(`../../../artifacts/corten-pilot/lost-pictures/${app}-${name}-${width}-${mode}.png`, import.meta.url),
        ),
        fullPage: true,
      });
      await page.context().close();
    }
  }
}

const [first, address, session] = PAGES[0];

// They had all failed before the script ran.
{
  const { page, theme, fail, run } = await open({ session, scripts: "hold" });
  await fail();
  await page.goto(address, { waitUntil: "commit" });
  const one = pictures(page).first();
  await expect.poll(() => one.evaluate((img) => img.complete && !img.naturalWidth)).toBe(true);
  assert.equal(await page.locator("[data-lost-picture]").count(), 0, "no script yet");
  await run();
  await page.waitForLoadState("domcontentloaded");
  await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
  await reach(page);
  await allLost(page, `${first}, failed before the script`);
  await page.context().close();
}

// One had failed before the script ran and got another file while the script was still asking about it.
{
  const { page, theme, fail, run } = await open({ session, scripts: "hold" });
  await page.addInitScript(() => {
    const decode = HTMLImageElement.prototype.decode;
    const answered = new Promise((resolve) => (globalThis.answer = resolve));
    HTMLImageElement.prototype.decode = async function () {
      globalThis.asked = true;
      try {
        await decode.call(this);
      } finally {
        await answered;
      }
    };
  });
  await fail();
  await page.goto(address, { waitUntil: "commit" });
  const one = pictures(page).first();
  await expect.poll(() => one.evaluate((img) => img.complete && !img.naturalWidth)).toBe(true);
  await run();
  await expect.poll(() => page.evaluate(() => globalThis.asked)).toBe(true);
  await one.evaluate(async (img, src) => {
    img.id = "changed";
    img.removeAttribute("srcset");
    const loaded = new Promise((resolve) => img.addEventListener("load", resolve, { once: true }));
    img.src = src;
    await loaded;
    globalThis.answer();
  }, GOOD);
  await page.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
  await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 100)));
  const changed = page.locator("#changed");
  await expect(changed, "a picture that got another file is not lost").not.toHaveAttribute("data-lost-picture");
  await expect(changed).toHaveAttribute("src", GOOD);
  await page.context().close();
}

// One added later, and another theme.
{
  const { page, theme, fail } = await open({ session });
  await visit(page, address, theme);
  await fail();
  await allLost(page, first);
  await page.evaluate(() => {
    const late = Object.assign(new Image(96, 96), { src: "/gone.png", alt: "Added later", id: "late" });
    document.querySelector("main").append(late);
  });
  const late = page.locator("#late");
  await expect(late).toHaveAttribute("data-lost-picture", "");
  await expect(page.getByRole("img", { name: "Added later" })).toHaveCount(1);
  const light = await late.getAttribute("src");
  await page.evaluate(() => (document.documentElement.dataset.theme = "dark"));
  await expect(late).not.toHaveAttribute("src", light);
  await page.context().close();
}

// Without JavaScript the browser shows such a picture its own way, as before.
{
  const { page, fail } = await open({ session, js: false });
  await fail();
  await page.goto(address);
  assert.equal(await page.locator("[data-lost-picture]").count(), 0);
  await expect(page.getByText(WORDS)).toHaveCount(0);
  await page.context().close();
}

// Real redraws: a search drawn into the page, then a visit that keeps the shell.
if (app === "marketplace") {
  const { page, theme, fail } = await open({ session: "intake_two" });
  await visit(page, "/account/inventory/add", theme);
  await fail();
  const search = page.getByRole("searchbox").first();
  await search.fill("orbit");
  await search.press("Enter");
  await expect(pictures(page).first()).toBeAttached();
  await reach(page);
  await allLost(page, "a search's new rows");
  // Drawn again by a patch, which puts new pictures in the place of the lost ones.
  await pictures(page).evaluateAll((imgs) => imgs.forEach((img) => img.setAttribute("data-before", "")));
  await search.press("Enter");
  await expect(page.locator("[data-before]")).toHaveCount(0);
  await expect(pictures(page).first()).toBeAttached();
  await reach(page);
  await allLost(page, "the same rows drawn again");
  await page.context().close();
}
// After a write Corten reads the whole page, and keeps an element of the layout that holds a live region:
// it changes the attributes of what is inside. No page has a picture there today, so this one is written
// into the server's page.
if (app === "marketplace") {
  const { page, fail } = await open({ session: "intake_two" });
  await fail();
  let file = "/gone-1.png";
  await page.context().route("**/account/inventory/add*", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const aside = `<aside><p role="status"></p><img id="kept" src="${file}" alt="Kept" width="50" height="70"></aside>`;
    await route.fulfill({ response, body: (await response.text()).replace("</main>", `</main>${aside}`) });
  });
  await page.goto("/account/inventory/add");
  const search = page.getByRole("searchbox").first();
  await search.fill("orbit");
  const kept = page.locator("#kept");
  await expect(kept).toHaveAttribute("data-lost-picture", "");
  await kept.evaluate((img) => (globalThis.kept = img));
  const same = () => kept.evaluate((img) => img === globalThis.kept);

  file = GOOD;
  await search.press("Enter");
  await expect(kept).toHaveAttribute("src", GOOD);
  assert(await same(), "the redraw kept the picture's element");
  await expect(kept, "a good file is a picture again").not.toHaveAttribute("data-lost-picture");
  await expect(kept).not.toHaveAttribute("class");
  assert.equal(await kept.evaluate((img) => img.decode().then(() => img.naturalWidth)), 50);
  assert.equal(await kept.evaluate((img) => getComputedStyle(img).outlineStyle), "none");

  file = "/gone-2.png";
  await search.press("Enter");
  await expect(kept, "another broken file is lost again").toHaveAttribute("data-lost-picture", "");
  await expect(kept).toHaveAttribute("src", /^data:image\/svg/);
  assert(await same(), "the second redraw kept it too");
  await page.context().close();
}
if (app === "marketplace") {
  const { page, theme, fail } = await open();
  await visit(page, "/search?q=orbit", theme);
  await fail();
  await page.evaluate(() => (globalThis.sameDocument = true));
  await page.locator("main a[href^='/items/']").first().click();
  await page.waitForURL("**/items/**");
  await expect(page.locator("h1")).toBeVisible();
  assert(await page.evaluate(() => globalThis.sameDocument), "the visit kept the document");
  await reach(page);
  await allLost(page, "the next page");
  await page.context().close();
}

await browser.close();
assert.deepEqual(errors, []);
console.log("Lost pictures:", app, PAGES.length, "pages");
