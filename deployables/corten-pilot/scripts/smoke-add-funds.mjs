// Run via tests::add_funds. All accounts, amounts and payments are loopback fixtures; Stripe is a stand-in.
// Adding funds as a seller sees it: from a label review the balance does not cover, through the amount,
// its fee and Stripe's fields, to the money in the balance and back to the same review; then every
// state of a payment, and withdrawing it to the card with every answer a refund gets, on a phone and a
// desktop, in both themes, and the pages without a script.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { stripeStandIn } from "./fixture-pictures.mjs";
import { plainFigures } from "./figures.mjs";
import { axeRules } from "./forced-colors.mjs";
import { createVisualEvidenceRecorder } from "./visual-evidence.mjs";

const origin = process.argv[2];
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const add = "/account/desk/money/add";
const postage = "/account/sales/shipments/postage";
const withdrawing = "/account/desk/money/withdraw";
const browser = await chromium.launch();
const errors = [];
const evidence = createRequire(new URL("../../../infrastructure/playwright-evidence/package.json", import.meta.url));
const axe = createRequire(evidence.resolve("@axe-core/playwright"))("axe-core");
const visualEvidence = createVisualEvidenceRecorder({
  output: fileURLToPath(new URL("../../../artifacts/corten-pilot/visual-evidence-add-funds.json", import.meta.url)),
  producer: "smoke-add-funds",
});

async function check(page, name, theme, js = true) {
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(400); // colors are read once the page has settled
  const width = page.viewportSize().width;
  const main = page.getByRole("main");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  assert.ok(overflow <= 1, `${name} overflows by ${overflow}px at ${width}`);
  const small = await main.locator("a, button, summary, input:not([type=hidden])").evaluateAll((controls) =>
    controls
      // A box or a radio is pressed anywhere in its label.
      .filter((c) => c.checkVisibility() && (c.closest("label") ?? c).getBoundingClientRect().height < 44)
      .map((c) => c.textContent.trim() || c.outerHTML),
  );
  assert.deepEqual(small, [], `${name} has small tap targets`);
  assert.deepEqual(await plainFigures(page), [], `${name}: a figure on its own is in the figure face`);
  if (js) {
    if (!(await page.evaluate(() => Boolean(window.axe)))) await page.evaluate(axe.source);
    const findings = await main.evaluate(
      async (element, rules) =>
        (
          await window.axe.run(element, {
            runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
            rules,
          })
        ).violations.map((v) => [v.id, v.nodes[0].target, v.nodes[0].failureSummary]),
      axeRules(false),
    );
    assert.deepEqual(findings, [], `${name} ${theme} ${width}`);
  }
  const file = new URL(
    `../../../artifacts/corten-pilot/add-funds-${name}-${theme}-${width}${js ? "" : "-no-script"}.png`,
    import.meta.url,
  );
  const state = /error|declined|unknown|off|refused|unsure|incomplete/.test(name) ? "error" : "ready";
  await visualEvidence.capture(page, fileURLToPath(file), { theme, state, fullPage: true });
}

async function open(width, theme, js = true) {
  const phone = width < 600;
  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width, height: phone ? 844 : 920 },
    hasTouch: phone,
    isMobile: phone,
    colorScheme: theme,
    javaScriptEnabled: js,
    serviceWorkers: "block",
  });
  await context.addCookies([
    { name: "chase_sets_color_mode", value: theme, url: origin, httpOnly: true },
    { name: "chase_sets_session", value: "funder", url: origin },
  ]);
  await context.route("**/*", (route) => {
    const url = route.request().url();
    if (new URL(url).origin === origin) return route.continue();
    const answer = stripeStandIn(url);
    return answer ? route.fulfill(answer) : route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (error) => errors.push(error.message));
  return { context, page, main: page.getByRole("main") };
}

async function visit(page, path) {
  const response = await page.goto(path, { waitUntil: "domcontentloaded" });
  assert.equal(response?.status(), 200, path);
}

/** Another member of the same browser: `Prepaid::of` in tests.rs has their balances. */
async function as(context, session) {
  await context.addCookies([{ name: "chase_sets_session", value: session, url: origin }]);
}

/** From labels the balance does not cover to the same review, covered. The payment is `wfp_new`, so once. */
async function journey(width, theme) {
  const { context, page, main } = await open(width, theme);
  await visit(page, postage);
  // The fixture's review with a short balance is the one that has order 7.
  await main.locator("form:has(input[name=order])").evaluate((form) => {
    const order = Object.assign(document.createElement("input"), { type: "hidden", name: "order" });
    order.value = "cfr_" + "7".repeat(64);
    form.append(order);
  });
  await main.locator("input[type=checkbox][name=order]").first().check();
  await main.getByRole("button", { name: "Review labels" }).click();
  await expect(main.getByText(/You need \$4\.72 more to buy them all\./)).toBeVisible();
  await check(page, "labels-short", theme);
  await main.getByRole("button", { name: "Add funds", exact: true }).click();
  await page.waitForURL((url) => url.pathname === add);
  await expect(main.getByText("You need $4.72 more to buy all of these labels.")).toBeVisible();
  await expect(main.getByRole("textbox", { name: "Amount to add" })).toHaveValue("5.00");
  await main.getByRole("button", { name: "Review", exact: true }).click();
  await expect(main.getByRole("heading", { name: "Check before you pay" })).toBeVisible();
  await main.getByRole("link", { name: "Change amount" }).click();
  await main.getByRole("link", { name: "$50.00" }).click();
  await expect(main.getByText("$51.00")).toBeVisible();
  await main.getByRole("button", { name: "Continue to card payment" }).click();
  await page.waitForURL((url) => url.pathname === `${add}/wfp_new`);
  const confirm = main.getByRole("button", { name: "Confirm payment" }).and(page.locator(":visible")).first();
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(main.getByRole("heading", { level: 1, name: "We’re confirming your payment" })).toBeVisible();
  await expect(main.locator("[data-payment-confirm]")).toHaveCount(0);
  await expect(main.getByRole("heading", { level: 1, name: "We got your payment" })).toBeVisible({ timeout: 15_000 });
  await expect(main.getByRole("heading", { level: 1, name: "$50.00 added to your balance" })).toBeVisible({
    timeout: 15_000,
  });
  // Back in the browser's own way, the payment is not asked for again.
  await page.reload();
  await expect(main.getByRole("heading", { level: 1, name: "$50.00 added to your balance" })).toBeVisible();
  await main.getByRole("button", { name: "Back to your labels" }).click();
  await expect(main.getByRole("button", { name: "Buy 2 labels for $5.72" })).toBeVisible();
  await context.close();
  console.log("Add funds: labels to labels", width, theme);
}

async function pages(width, theme) {
  const { context, page, main } = await open(width, theme);
  await visit(page, "/account/desk/money");
  await expect(main.getByRole("link", { name: "Add funds" })).toBeVisible();
  await check(page, "money", theme);
  // Stripe's pages have a security policy of their own, so the browser loads them whole.
  await Promise.all([page.waitForEvent("load"), main.getByRole("link", { name: "Add funds" }).click()]);
  await page.waitForURL((url) => url.pathname === add);
  await check(page, "amount", theme);
  await main.getByRole("textbox", { name: "Amount to add" }).fill("4");
  await main.getByRole("textbox", { name: "Amount to add" }).press("Enter");
  await expect(main.getByText("Enter at least $5.00.")).toBeVisible();
  await check(page, "amount-error", theme);
  await main.getByRole("textbox", { name: "Amount to add" }).fill("50");
  await main.getByRole("textbox", { name: "Amount to add" }).press("Enter");
  await expect(main.getByRole("heading", { name: "Check before you pay" })).toBeVisible();
  await check(page, "review", theme);
  await expect(main.getByRole("button", { name: "Continue to bank payment" })).toHaveCount(0);
  await as(context, "funder_bank");
  await visit(page, add + "?amount=50.00");
  await expect(main.getByText("$50.26")).toBeVisible();
  await main.getByRole("button", { name: "Continue to bank payment" }).click();
  await expect(main.getByRole("heading", { name: "Pay from a US bank account" })).toBeVisible();
  await expect(main.getByText("Stripe’s payment fields load here")).toBeVisible();
  await visit(page, add + "/wfp_processing");
  await expect(main.getByText(/Allow up to 4 business days/)).toBeVisible();
  await expect(main.locator("[data-payment-confirm]")).toHaveCount(0);
  await check(page, "bank-processing", theme);
  await as(context, "funder");
  for (const [id, title] of [
    ["ready", "Pay by card"],
    ["declined", "Pay by card"],
    ["processing", "We’re confirming your payment"],
    ["adding", "We got your payment"],
    ["added", "$50.00 added to your balance"],
    ["closed", "This payment is closed"],
    ["unknown", "We can’t tell yet if your payment went through"],
  ]) {
    await visit(page, `${add}/wfp_${id}`);
    await expect(main.getByRole("heading", { level: 1, name: title })).toBeVisible();
    if (id === "ready" || id === "declined") {
      await expect(main.getByText("Stripe’s payment fields load here")).toBeVisible();
      await expect(main.locator("[data-payment-confirm]:visible").first()).toBeEnabled();
    }
    await check(page, id, theme);
  }
  await visit(page, "/checkout/buy/session/chk_1");
  if (width < 1024) await main.getByText("Order summary").first().click();
  await expect(
    main.getByRole("link", { name: "Add funds to pay from your balance" }).and(page.locator(":visible")),
  ).toHaveCount(1);
  await check(page, "checkout", theme);
  // A new account's limits and waiting money, and an account that holds as much as it may.
  await as(context, "funder_new");
  await visit(page, "/account/desk/money");
  await expect(main.getByText("There’s room for $1,940.00 more.")).toBeVisible();
  await expect(main.getByText("$10.00 you added can’t be spent yet.")).toBeVisible();
  await check(page, "money-new-account", theme);
  await visit(page, add);
  await expect(main.getByRole("link", { name: "$100.00", exact: true })).toBeVisible();
  await expect(main.getByRole("link", { name: "$250.00", exact: true })).toHaveCount(0);
  await check(page, "amount-new-account", theme);
  await as(context, "funder_full");
  await visit(page, "/account/desk/money");
  await expect(main.getByText("There’s room for $3.00 more.")).toBeVisible();
  await expect(main.getByRole("link", { name: "Add funds" })).toHaveCount(0);
  await check(page, "money-at-cap", theme);
  await as(context, "funder_off");
  await visit(page, add);
  await expect(main.getByText("Adding funds isn’t open yet.")).toBeVisible();
  await check(page, "off", theme);
  await context.close();
  console.log("Add funds:", width, theme);
}

/** Withdrawing: what can be withdrawn, what each refund became, and a balance that can't be read. */
async function withdraw(width, theme) {
  const { context, page, main } = await open(width, theme);
  const fresh = (session) => as(context, `${session}.${width}-${theme}`);
  await as(context, "funder_history");
  await visit(page, "/account/desk/money");
  await check(page, "money-prepaid", theme);
  await main.getByRole("link", { name: "Withdraw added money" }).click();
  await page.waitForURL((url) => url.pathname === withdrawing);
  await expect(main.getByText("Checking with the processor. $6.00 is on hold.")).toBeVisible();
  await check(page, "withdraw", theme);

  // 130 payments, on two pages of Settlement's list: one press asks for both that are unspent.
  await fresh("funder_many");
  await visit(page, withdrawing);
  await main.getByRole("button", { name: "Withdraw $30.00" }).click();
  await expect(main.getByText("We requested $30.00 in refunds")).toBeVisible();
  await expect(main.locator("[data-withdraw-answer]")).toBeFocused();
  await expect(main.getByText("Refund submitted", { exact: true })).toHaveCount(1);
  await expect(main.getByText("You have nothing to withdraw right now")).toBeVisible();

  for (const [session, says] of [
    ["refused", "Not every refund was accepted."],
    ["unsure", "One request got no clear answer, so we stopped there."],
  ]) {
    await fresh(`funder_${session}`);
    await visit(page, withdrawing);
    await main.getByRole("button", { name: "Withdraw $35.00" }).click();
    await expect(main.getByText(says)).toBeVisible();
    await check(page, `withdraw-${session}`, theme);
  }
  await as(context, "funder_pages_down");
  await visit(page, withdrawing);
  await expect(main.getByText("Couldn’t load every funding, so nothing was withdrawn. Try again.")).toBeVisible();
  await expect(main.getByRole("button")).toHaveCount(0);
  await check(page, "withdraw-incomplete", theme);
  await as(context, "funder_empty");
  await visit(page, withdrawing);
  await expect(main.getByText("You have nothing to withdraw right now")).toBeVisible();
  await check(page, "withdraw-empty", theme);
  await context.close();
  console.log("Withdraw:", width, theme);
}

async function noScript(width, theme) {
  const { context, page, main } = await open(width, theme, false);
  await visit(page, add);
  await main.getByRole("textbox", { name: "Amount to add" }).fill("50");
  await main.getByRole("button", { name: "Review", exact: true }).click();
  await expect(main.getByRole("heading", { name: "Check before you pay" })).toBeVisible();
  await check(page, "review", theme, false);
  await visit(page, `${add}/wfp_ready`);
  // With scripts turned off by emulation Chromium reads a noscript's content but does not draw it.
  await main.locator("noscript").evaluateAll((notes) => {
    for (const note of notes) note.replaceWith(...note.childNodes);
  });
  await expect(main.getByText("Entering payment details needs JavaScript.")).toBeVisible();
  await check(page, "ready", theme, false);
  await visit(page, `${add}/wfp_processing`);
  await main.getByRole("link", { name: "Check again" }).click();
  await expect(main.getByRole("heading", { level: 1, name: "We’re confirming your payment" })).toBeVisible();
  await as(context, "funder_unsure.no-script");
  await visit(page, withdrawing);
  await main.getByRole("button", { name: "Withdraw $35.00" }).click();
  await expect(main.getByText("We requested $10.00 in refunds")).toBeVisible();
  await check(page, "withdraw-unsure", theme, false);
  await as(context, "payer");
  await visit(page, "/account/payments/new?orderIds=ord_pay");
  await main.getByRole("link", { name: "Review your agreements" }).click();
  const terms = main.getByRole("checkbox", { name: "I agree to the Terms of Service." });
  await expect(terms).not.toBeChecked();
  await expect(main.getByRole("link", { name: "Read the Terms of Service", exact: true })).toHaveAttribute(
    "href",
    /\/terms$/,
  );
  await check(page, "review-agreements", theme, false);
  await terms.check();
  await terms.locator("xpath=ancestor::form").getByRole("button", { name: "Save agreement" }).click();
  await expect(page).toHaveURL(/\/account\/payments\/new\?orderIds=ord_pay&afterWrite=/);
  await context.close();
  console.log("Add funds:", width, theme, "no script");
}

try {
  await journey(390, "dark");
  await noScript(390, "light");
  for (const width of [390, 1280, 320, 768]) {
    for (const theme of ["dark", "light"]) {
      await pages(width, theme);
      await withdraw(width, theme);
    }
  }
  assert.deepEqual(errors, []);
} finally {
  await visualEvidence.write();
  await browser.close();
}
