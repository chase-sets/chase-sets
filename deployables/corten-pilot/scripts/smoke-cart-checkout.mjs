// Run through tests::cart_checkout. The app and its API are local fixtures, whose cart keeps what is
// written to it and whose checkout is refused once the cart holds anything else.
// A buyer changes the cart and presses Check out at once, while the change is held back here: checkout
// starts once, from the cart with the change in it, or not at all when the change is not made.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";

const origin = process.argv[2];
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const pictures = new URL("../../../artifacts/corten-pilot/", import.meta.url);
await mkdir(pictures, { recursive: true });
const browser = await chromium.launch();
const errors = [];
let carts = 0;

const WRITES = /^\/account\/cart\/(quantity|remove|lock)$/;
const CHECKOUT = "/account/cart/checkout";
const PIKACHU = "cli_pikachu";
const CHARIZARD = "cli_charizard";

/** A buyer's own cart of two lines, one each, and the writes and checkouts its page sends, in order. */
async function open({ width = 390, theme = "light", js = true, quoted = false, before = async () => {} } = {}) {
  const touch = width < 600;
  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width, height: touch ? 844 : 900 },
    isMobile: touch,
    hasTouch: touch,
    javaScriptEnabled: js,
    colorScheme: theme,
    reducedMotion: "reduce",
    serviceWorkers: "block",
  });
  const session = `counting_${quoted ? "quoted_" : ""}${(carts += 1)}`;
  await context.addCookies([
    { name: "chase_sets_color_mode", value: theme, url: origin },
    { name: "chase_sets_session", value: session, url: origin },
  ]);
  const sent = [];
  const held = [];
  await context.route("**/*", (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (request.method() !== "POST") return route.continue();
    if (url.pathname === CHECKOUT) sent.push("checkout");
    const write = url.pathname.match(WRITES)?.[1];
    if (!write) return route.continue();
    const fields = new URLSearchParams(request.postData() ?? "");
    sent.push([write, fields.get("line_id"), ...(write === "quantity" ? [fields.get("quantity")] : [])].join(" "));
    if (!js) return route.continue();
    held.push(route);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(7000);
  page.on("pageerror", (error) => errors.push(`${page.url()}: ${error.message}`));
  await before(page);
  /** Lets the writes held so far go, or the first of them, or cuts them off. */
  const release = async (how = "continue", count = Infinity) => {
    await expect.poll(() => held.length).toBeGreaterThan(0);
    await Promise.all(held.splice(0, count).map((route) => route[how]().catch(() => undefined)));
  };
  const response = await page.goto("/account/cart", { waitUntil: "domcontentloaded" });
  assert.equal(response?.status(), 200);
  if (js) {
    await expect(page.locator("template[data-corten-read-now]")).toHaveCount(0);
    await expect(page.locator("form[data-sends-itself]")).toHaveCount(2);
  }
  return { page, sent, release };
}

const line = (page, id) => page.locator(`[data-cart-line="${id}"]`);
const quantity = (page, id) => line(page, id).getByRole("spinbutton", { name: "Quantity", exact: true });
const checkOut = (page) => page.locator(".cart-item__bar").getByRole("button", { name: "Check out", exact: true });
const unconfirmed = (page) => page.getByText(/^We couldn’t confirm your last change\./);
const pause = (page) => page.waitForTimeout(300);
const lowerPrice = (page) => page.getByRole("button", { name: "Use lower price", exact: true });
const refresh = (page) => page.locator(".cart-item__bar").getByRole("link", { name: "Refresh cart", exact: true });

/** The checkout of a cart with `one` Pikachu and `two` Charizards, and what it took to get there. */
async function started(page, sent, [one, two], writes) {
  await page.waitForURL((url) => url.pathname.startsWith("/checkout/"));
  assert.equal(new URL(page.url()).pathname, `/checkout/buy/session/chk_cart_${one}x${two}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Checkout");
  assert.deepEqual(sent, [...writes, "checkout"]);
}

/** The cart stays, and says why; nothing but `writes` was sent. */
async function stayed(page, sent, writes) {
  await pause(page);
  assert.match(new URL(page.url()).pathname, /^\/account\/cart/);
  assert.deepEqual(sent, writes);
  await expect(checkOut(page)).not.toHaveAttribute("aria-busy", "true");
}

const typed = `quantity ${PIKACHU} 3`;

/** Typed, and pressed twice before the write is answered. */
async function typedThenPressed(options, press = (button) => button.click()) {
  const { page, sent, release } = await open(options);
  await quantity(page, PIKACHU).fill("3");
  await press(checkOut(page));
  await expect(checkOut(page)).toHaveAttribute("aria-busy", "true");
  await pause(page);
  await press(checkOut(page));
  assert.deepEqual(sent, [typed], "checkout waits for the quantity");
  await release();
  await started(page, sent, [3, 1], [typed]);
  return page;
}

const scenes = {
  "a typed quantity, then the phone's bar": () => typedThenPressed({}, (button) => button.tap()),
  "a typed quantity, on a wide screen": () => typedThenPressed({ width: 1280, theme: "dark" }),
  // The costs beside Check out were for the cart before the change; they do not hold it back.
  "a typed quantity beside delivered costs": () => typedThenPressed({ quoted: true }),

  async "Enter in the field, then Enter on Check out"() {
    const { page, sent, release } = await open({ width: 1280 });
    await quantity(page, PIKACHU).fill("3");
    await quantity(page, PIKACHU).press("Enter");
    await checkOut(page).focus();
    await page.keyboard.press("Enter");
    await pause(page);
    assert.deepEqual(sent, [typed]);
    await release();
    await started(page, sent, [3, 1], [typed]);
  },

  // The runtime leaves behind what was typed while the first write was out: it goes after it.
  async "typed again while the first write is out"() {
    const { page, sent, release } = await open();
    await quantity(page, PIKACHU).fill("2");
    await quantity(page, PIKACHU).press("Tab");
    await expect.poll(() => sent.length).toBe(1);
    await quantity(page, PIKACHU).fill("3");
    await checkOut(page).tap();
    await release();
    await expect.poll(() => sent.length).toBe(2);
    await release();
    await started(page, sent, [3, 1], [`quantity ${PIKACHU} 2`, typed]);
  },
  async "stepped three times, without Check out"() {
    const { page, sent, release } = await open();
    const more = line(page, PIKACHU).getByRole("button", { name: "Increase", exact: true });
    for (let step = 0; step < 3; step++) await more.tap();
    await release();
    await release();
    await expect(quantity(page, PIKACHU)).toHaveAttribute("value", "4");
    await expect(quantity(page, PIKACHU)).toHaveValue("4");
    await stayed(page, sent, [`quantity ${PIKACHU} 2`, `quantity ${PIKACHU} 4`]);
  },

  // The page an answer leads to would cut off a write still out, so the second line's waits its turn.
  async "two lines"() {
    const { page, sent, release } = await open();
    const writes = [typed, `quantity ${CHARIZARD} 4`];
    await quantity(page, PIKACHU).fill("3");
    await quantity(page, CHARIZARD).fill("4");
    await checkOut(page).tap();
    await pause(page);
    assert.deepEqual(sent, writes.slice(0, 1));
    await release();
    await expect.poll(() => sent.length).toBe(2);
    await expect(checkOut(page)).toHaveAttribute("aria-busy", "true");
    await pause(page);
    assert.deepEqual(sent, writes, "checkout waits for the second line");
    await release();
    await started(page, sent, [3, 4], writes);
  },

  // The second line's was not sent: it stays as typed, with its button, and goes with the next press.
  async "two lines, the first refused"() {
    const { page, sent, release } = await open();
    await quantity(page, PIKACHU).fill("7");
    await quantity(page, CHARIZARD).fill("4");
    await checkOut(page).tap();
    await release();
    await expect(page.getByText("Only 2 are available.", { exact: true })).toBeVisible();
    await stayed(page, sent, [`quantity ${PIKACHU} 7`]);
    await expect(quantity(page, CHARIZARD)).toHaveValue("4");
    await expect(line(page, CHARIZARD).getByRole("button", { name: "Update quantity", exact: true })).toBeVisible();
    await quantity(page, PIKACHU).fill("2");
    await checkOut(page).tap();
    await release();
    await expect.poll(() => sent.length).toBe(3);
    await release();
    await page.waitForURL((url) => url.pathname === "/checkout/buy/session/chk_cart_2x4");
    assert.equal(sent.filter((one) => one === "checkout").length, 1);
  },

  // Two writes out at once, one of which the other's page may cut off: whatever comes of the press,
  // no checkout is started from a cart without both.
  async "a quantity and a line removed"() {
    const { page, sent, release } = await open();
    await quantity(page, PIKACHU).fill("3");
    await quantity(page, PIKACHU).press("Tab");
    await expect.poll(() => sent.length).toBe(1);
    await line(page, CHARIZARD)
      .getByRole("button", { name: /^Remove: / })
      .tap();
    await expect.poll(() => sent.length).toBe(2);
    await checkOut(page).tap();
    await pause(page);
    assert(!sent.includes("checkout"));
    await release();
    await page.waitForTimeout(1500);
    if (!new URL(page.url()).pathname.startsWith("/checkout/")) {
      await expect(line(page, CHARIZARD)).toHaveCount(0);
      assert(!sent.includes("checkout"));
      await checkOut(page).tap();
    }
    await page.waitForURL((url) => url.pathname === "/checkout/buy/session/chk_cart_3x0");
    assert.equal(sent.filter((one) => one === "checkout").length, 1);
  },
  async "a line removed"() {
    const { page, sent, release } = await open();
    await line(page, CHARIZARD)
      .getByRole("button", { name: /^Remove: / })
      .tap();
    await checkOut(page).tap();
    await pause(page);
    assert.deepEqual(sent, [`remove ${CHARIZARD}`]);
    await release();
    await started(page, sent, [1, 0], [`remove ${CHARIZARD}`]);
  },

  async "a lower price taken"() {
    const { page, sent, release } = await open();
    await quantity(page, PIKACHU).fill("3");
    await lowerPrice(page).tap();
    await pause(page);
    assert.deepEqual(sent, [typed]);
    await release();
    await started(page, sent, [3, 1], [typed]);
  },

  async "a quantity the API refuses"() {
    const { page, sent, release } = await open();
    await quantity(page, PIKACHU).fill("7");
    await checkOut(page).tap();
    await release();
    await expect(page.getByText("Only 2 are available.", { exact: true })).toBeVisible();
    await stayed(page, sent, [`quantity ${PIKACHU} 7`]);
    await expect(unconfirmed(page)).toBeHidden();
    // With a quantity there is, the next press goes on.
    await quantity(page, PIKACHU).fill("2");
    await checkOut(page).tap();
    await release();
    await started(page, sent, [2, 1], [`quantity ${PIKACHU} 7`, `quantity ${PIKACHU} 2`]);
  },

  async "a write that gets no answer"() {
    const { page, sent, release } = await open();
    await quantity(page, PIKACHU).fill("3");
    await checkOut(page).tap();
    await release("abort");
    await expect(unconfirmed(page)).toBeVisible();
    await stayed(page, sent, [typed]);
    await page.screenshot({ path: fileURLToPath(new URL("cart-unconfirmed-390-light.png", pictures)) });
    // What the field shows goes first when Check out is pressed again.
    // After a lost answer the runtime loads the cart in full, and the press does not outlive the page.
    await checkOut(page).tap();
    await release();
    await expect(quantity(page, PIKACHU)).toHaveAttribute("value", "3");
    await stayed(page, sent, [typed, typed]);
    await checkOut(page).tap();
    await started(page, sent, [3, 1], [typed, typed]);
  },

  async "a write that is never answered"() {
    const { page, sent, release } = await open({ width: 1280, before: (page) => page.clock.install() });
    await quantity(page, PIKACHU).fill("3");
    await checkOut(page).click();
    await page.clock.fastForward(10_000);
    await expect(checkOut(page)).toHaveAttribute("aria-busy", "true");
    await expect(unconfirmed(page)).toBeHidden();
    await page.clock.fastForward(6_000);
    await expect(unconfirmed(page)).toBeVisible();
    await stayed(page, sent, [typed]);
    await page.screenshot({ path: fileURLToPath(new URL("cart-unconfirmed-1280-light.png", pictures)) });
    // An answer that comes after all changes the cart and does not take the buyer away from it.
    await release();
    await expect(quantity(page, PIKACHU)).toHaveAttribute("value", "3");
    await stayed(page, sent, [typed]);
    await expect(unconfirmed(page)).toBeHidden();
  },

  async "a quantity that is not one"() {
    const { page, sent } = await open();
    await quantity(page, PIKACHU).fill("0");
    await checkOut(page).tap();
    await stayed(page, sent, []);
    await expect(quantity(page, PIKACHU)).toBeFocused();
  },

  // Such a browser loads the cart again instead of drawing it here, and the press does not outlive the page.
  async "a browser that opens the cart anew after a write"() {
    const { page, sent, release } = await open({
      before: (page) =>
        page.addInitScript(() => delete Object.getPrototypeOf(window).navigation && delete window.navigation),
    });
    assert.equal(await page.evaluate(() => "navigation" in window), false);
    await quantity(page, PIKACHU).fill("3");
    await checkOut(page).tap();
    await release();
    await expect(quantity(page, PIKACHU)).toHaveAttribute("value", "3");
    await stayed(page, sent, [typed]);
    await checkOut(page).tap();
    await started(page, sent, [3, 1], [typed]);
  },

  // The press belongs to the cart it was made on.
  async "another page opened while the write is out"() {
    const { page, sent, release } = await open();
    await quantity(page, PIKACHU).fill("3");
    await checkOut(page).tap();
    await expect.poll(() => sent.length).toBe(1);
    await page.goto("/search");
    await release("abort");
    await page.goto("/account/cart");
    await expect(page.locator("template[data-corten-read-now]")).toHaveCount(0);
    await stayed(page, sent, [typed]);
    await expect(quantity(page, PIKACHU)).toHaveAttribute("value", "1");
  },

  async "nothing on its way"() {
    const { page, sent } = await open();
    await checkOut(page).tap();
    await started(page, sent, [1, 1], []);
  },

  async "without a script"() {
    const { page, sent } = await open({ js: false });
    await quantity(page, PIKACHU).fill("3");
    await line(page, PIKACHU).getByRole("button", { name: "Update quantity", exact: true }).tap();
    await expect(quantity(page, PIKACHU)).toHaveAttribute("value", "3");
    await expect(unconfirmed(page)).toBeHidden();
    await checkOut(page).tap();
    await started(page, sent, [3, 1], [typed]);
  },
};

/** A change that may still apply: the cart offers no way to check out until it is read again. */
for (const width of [390, 1280])
  for (const theme of ["light", "dark"])
    for (const js of [true, false])
      scenes[`a quantity whose answer is lost at the API at ${width}, ${theme}${js ? "" : ", without a script"}`] =
        async () => {
          const { page, sent, release } = await open({ width, theme, js });
          await expect(lowerPrice(page)).toBeVisible();
          await quantity(page, PIKACHU).fill("9");
          if (js) {
            await checkOut(page).click();
            await release();
          } else {
            await line(page, PIKACHU).getByRole("button", { name: "Update quantity", exact: true }).click();
          }
          await expect(page.locator('[data-attempt="ambiguous"]')).toBeVisible();
          await pause(page);
          assert.deepEqual(sent, [`quantity ${PIKACHU} 9`]);
          await expect(checkOut(page)).toHaveCount(0);
          await expect(lowerPrice(page)).toHaveCount(0);
          await page.evaluate(() => document.fonts.ready);
          assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
          const name = `cart-paused-${width}-${theme}${js ? "" : "-no-script"}.png`;
          await page.screenshot({ path: fileURLToPath(new URL(name, pictures)) });
          await refresh(page).click();
          await expect(lowerPrice(page)).toBeVisible();
          assert.equal(new URL(page.url()).pathname, "/account/cart");
          await expect(quantity(page, PIKACHU)).toHaveAttribute("value", "1");
          await checkOut(page).click();
          await started(page, sent, [1, 1], [`quantity ${PIKACHU} 9`]);
        };

/** A checkout left open while its cart changed: an old tab, or Back. */
for (const width of [390, 1280])
  for (const theme of ["light", "dark"])
    for (const js of [true, false])
      scenes[`an old checkout at ${width}, ${theme}${js ? "" : ", without a script"}`] = async () => {
        const { page, sent } = await open({ width, theme, js });
        const response = await page.goto("/checkout/buy/session/chk_cart_3x1");
        assert.equal(response?.status(), 409);
        const main = page.getByRole("main");
        await expect(main.getByRole("heading", { level: 1 })).toHaveText(
          "Your cart changed after this checkout was started",
        );
        await page.evaluate(() => document.fonts.ready);
        assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        const name = `checkout-cart-changed-${width}-${theme}${js ? "" : "-no-script"}.png`;
        await page.screenshot({ path: fileURLToPath(new URL(name, pictures)) });
        await main.getByRole("link", { name: /^View buy cart$/i }).click();
        await page.waitForURL((url) => url.pathname === "/account/cart");
        await checkOut(page).click();
        await started(page, sent, [1, 1], []);
      };

const failed = [];
for (const [name, scene] of Object.entries(scenes)) {
  try {
    await scene();
    console.log(`ok   ${name}`);
  } catch (error) {
    failed.push(name);
    console.log(`FAIL ${name}: ${error.message}`);
  }
  await Promise.all(browser.contexts().map((context) => context.close()));
}
await browser.close();
assert.deepEqual(errors, []);
assert.deepEqual(failed, []);
