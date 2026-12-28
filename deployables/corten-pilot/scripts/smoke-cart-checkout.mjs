// Run through tests::cart_checkout. The app and its API are local fixtures, whose cart keeps what is
// written to it and whose checkout is refused once the cart holds anything else.
// A buyer changes the cart and presses Check out at once, while the change is held back here: checkout
// starts once, from the cart with the change in it, or not at all when the change is not made.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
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
async function open({ width = 390, theme = "light", js = true, quoted = false } = {}) {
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
  /** Lets the writes held so far go, or cuts them off. */
  const release = async (how = "continue") => {
    await expect.poll(() => held.length).toBeGreaterThan(0);
    await Promise.all(held.splice(0).map((route) => route[how]().catch(() => undefined)));
  };
  const response = await page.goto("/account/cart", { waitUntil: "domcontentloaded" });
  assert.equal(response?.status(), 200);
  await expect(page.locator("template[data-corten-read-now]")).toHaveCount(js ? 0 : 1 * quoted);
  if (js) await expect(line(page, PIKACHU).locator("form[data-sends-itself]")).toHaveCount(1);
  return { page, context, sent, held, release };
}

const line = (page, id) => page.locator(`[data-cart-line="${id}"]`);
const quantity = (page, id) => line(page, id).getByRole("spinbutton", { name: "Quantity", exact: true });
const checkOut = (page) => page.locator(".cart-item__bar").getByRole("button", { name: "Check out", exact: true });

/** The checkout of a cart with `one` Pikachu and `two` Charizards, and what it took to get there. */
async function started(page, sent, [one, two], writes) {
  await page.waitForURL((url) => url.pathname.startsWith("/checkout/"));
  assert.equal(new URL(page.url()).pathname, `/checkout/buy/session/chk_cart_${one}x${two}`);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("Checkout");
  assert.deepEqual(sent, [...writes, "checkout"]);
}

async function typedThenPressed(options) {
  const { page, context, sent, release } = await open(options);
  await quantity(page, PIKACHU).fill("3");
  await checkOut(page).click();
  await page.waitForTimeout(300);
  assert.deepEqual(sent, ["quantity cli_pikachu 3"], "checkout waits for the quantity");
  await release();
  await started(page, sent, [3, 1], ["quantity cli_pikachu 3"]);
  await context.close();
}

/** What the page and the runtime do with two changes, to learn from. */
async function look(label, act) {
  const { page, context, sent, release } = await open({});
  await act(page);
  await page.waitForTimeout(200);
  await release();
  for (let i = 0; i < 6; i++) {
    await page.waitForTimeout(250);
    const shown = await page.evaluate(() =>
      [...document.querySelectorAll("[data-quantity]")].map((f) => `${f.id}=${f.value}/${f.defaultValue}`),
    );
    console.log(label, i, page.url().slice(origin.length, origin.length + 60), JSON.stringify(sent), shown.join(" "));
    if (i === 2) await release().catch(() => console.log(label, "nothing more held"));
  }
  await context.close();
}

const scenes = {
  typedThenPressed: () => typedThenPressed({}),
  twiceOnOneLine: () =>
    look("twice", async (page) => {
      await quantity(page, PIKACHU).fill("2");
      await quantity(page, PIKACHU).press("Tab");
      await page.waitForTimeout(100);
      await quantity(page, PIKACHU).fill("3");
      await quantity(page, PIKACHU).press("Tab");
    }),
  twoLines: () =>
    look("two", async (page) => {
      await quantity(page, PIKACHU).fill("2");
      await quantity(page, CHARIZARD).fill("4");
      await quantity(page, CHARIZARD).press("Tab");
    }),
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
}
await browser.close();
assert.deepEqual(errors, []);
assert.deepEqual(failed, []);
