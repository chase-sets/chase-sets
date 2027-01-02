// Run via tests::support_cases. All accounts, cases and reads are loopback fixtures.
// Support as a buyer, a seller and an account without cases see it: the list, reporting a problem,
// and a case, on a phone and a desktop, in both themes, without a script and in forced colors.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { chromium, expect } from "@playwright/test";
import { axeRules, paintedContrast, unmarkedChoices } from "./forced-colors.mjs";
import { createVisualEvidenceRecorder } from "./visual-evidence.mjs";

const origin = process.argv[2];
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const support = "/account/support";
const browser = await chromium.launch();
const errors = [];
const evidence = createRequire(new URL("../../../infrastructure/playwright-evidence/package.json", import.meta.url));
const axe = createRequire(evidence.resolve("@axe-core/playwright"))("axe-core");
const visualEvidence = createVisualEvidenceRecorder({
  output: fileURLToPath(new URL("../../../artifacts/corten-pilot/visual-evidence-support-cases.json", import.meta.url)),
  producer: "smoke-support-cases",
});

async function check(page, name, theme, js, forced) {
  await page.evaluate(() => document.fonts.ready);
  const width = page.viewportSize().width;
  const main = page.getByRole("main");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
  assert.ok(overflow <= 1, `${name} overflows by ${overflow}px at ${width}`);
  // A person reads words, never the API's codes.
  const codes = (await main.innerText()).match(
    /\b(?:product|waiting|ready|full|partial|return|cancel|support)(?:-[a-z]+)+\b/g,
  );
  assert.deepEqual(codes, null, `${name} shows codes`);
  const split = await main.locator("td").evaluateAll((cells) => {
    const broken = [];
    for (const cell of cells) {
      const words = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
      for (let node = words.nextNode(); node; node = words.nextNode()) {
        for (const word of node.data.matchAll(/[A-Za-z]+/g)) {
          const range = document.createRange();
          range.setStart(node, word.index);
          range.setEnd(node, word.index + word[0].length);
          if (new Set([...range.getClientRects()].map((r) => Math.round(r.top))).size > 1) broken.push(word[0]);
        }
      }
    }
    return broken;
  });
  assert.deepEqual(split, [], `${name} breaks words at ${width}`);
  const small = await main
    .locator("a, button, summary")
    .evaluateAll((controls) =>
      controls
        .filter((c) => c.checkVisibility() && c.getBoundingClientRect().height < 44)
        .map((c) => c.textContent.trim()),
    );
  assert.deepEqual(small, [], `${name} has small tap targets`);
  if (js) {
    if (forced) {
      assert.deepEqual(await paintedContrast(main), [], "forced colors keep text readable");
      const unmarked = await unmarkedChoices(page.locator("body"));
      assert.deepEqual(unmarked, [], `${name} marks each current choice in forced colors`);
    }
    if (!(await page.evaluate(() => Boolean(window.axe)))) await page.evaluate(axe.source);
    const findings = await main.evaluate(
      async (element, rules) =>
        (
          await window.axe.run(element, {
            runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
            rules,
          })
        ).violations.map((v) => [v.id, v.nodes[0].target, v.nodes[0].failureSummary]),
      axeRules(forced),
    );
    assert.deepEqual(findings, [], `${name} ${theme} ${width}`);
  }
  const suffix = (js ? "" : "-no-script") + (forced ? "-forced" : "");
  const file = new URL(
    `../../../artifacts/corten-pilot/support-${name}-${theme}-${width}${suffix}.png`,
    import.meta.url,
  );
  await visualEvidence.capture(page, fileURLToPath(file), { theme, state: name === "empty" ? "empty" : "ready" });
}

async function visit(page, path) {
  // Without a script nothing holds DOMContentLoaded back until the styles are there, and a color or a size
  // would be read from the unstyled page.
  const response = await page.goto(path, { waitUntil: "load" });
  assert.equal(response?.status(), 200, path);
}

async function cases(width, theme, { js = true, forced = false } = {}) {
  const phone = width < 600;
  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width, height: phone ? 844 : 920 },
    hasTouch: phone,
    isMobile: phone,
    colorScheme: theme,
    javaScriptEnabled: js,
    forcedColors: forced ? "active" : "none",
    serviceWorkers: "block",
  });
  await context.addCookies([{ name: "chase_sets_color_mode", value: theme, url: origin, httpOnly: true }]);
  const account = (value) => context.addCookies([{ name: "chase_sets_session", value, url: origin }]);
  await context.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", (error) => errors.push(error.message));
  const main = page.getByRole("main");

  await account("case_buyer");
  await visit(page, support);
  const bought = main.getByRole("region", { name: "Cases on your purchases" });
  await expect(bought.getByRole("link", { name: /Product arrived damaged.*SUP-2001/ })).toBeVisible();
  await expect(bought.getByText("Waiting on seller", { exact: true })).toBeVisible();
  // Urgent is for who the case waits on, and the deadline says how long is left.
  await expect(bought.getByText("Urgent", { exact: true })).toHaveCount(0);
  await expect(bought.getByText(/^Due in /)).toBeVisible();
  await expect(bought.getByText("Ship the item using the return label")).toBeVisible();
  await expect(main.getByRole("region", { name: "Cases on your sales" })).toHaveCount(0);
  await check(page, "buyer", theme, js, forced);
  // The rest of the resolution, and every problem's usual outcome, open without a script.
  const coverage = bought.getByText("The refund can be submitted after Chase Sets receives and checks the item.");
  await expect(coverage).toBeHidden();
  await bought.getByText("Coverage, return and refund timing").click();
  await expect(coverage).toBeVisible();
  const problems = main.getByRole("region", { name: "What happens for each problem" });
  await problems.getByText("Show every problem").click();
  await expect(problems.getByText("Product not received")).toBeVisible();
  await check(page, "buyer-open", theme, js, forced);

  await account("case_seller");
  await visit(page, support);
  const sold = main.getByRole("region", { name: "Cases on your sales" });
  // Both of the seller's cases are theirs to answer.
  await expect(sold.getByText("Waiting on you", { exact: true })).toHaveCount(2);
  await expect(sold.getByText("Urgent", { exact: true })).toHaveCount(2);
  await check(page, "seller", theme, js, forced);

  await account("case_stranger");
  await visit(page, support);
  await expect(main.getByText("No support cases")).toHaveCount(1);
  await check(page, "empty", theme, js, forced);

  await account("case_buyer");
  await visit(page, support + "?orderId=ord_two&line=ln_1&step=issue");
  // The browser's own blue is not a brand color. Forced colors reset it, as they should.
  const brand = await main.evaluate((element) => {
    const sample = document.createElement("span");
    sample.style.color = "var(--color-primary)";
    element.append(sample);
    const color = getComputedStyle(sample).color;
    sample.remove();
    return color;
  });
  await expect(main.getByRole("radio", { checked: true })).toHaveCSS("accent-color", forced ? "auto" : brand);
  await check(page, "report", theme, js, forced);
  await visit(page, support + "?orderId=ord_dup");
  await expect(main.getByText("A case is already open for this order")).toBeVisible();
  await check(page, "duplicate", theme, js, forced);
  await visit(page, support + "/sup_offer");
  await expect(main.getByRole("heading", { level: 1, name: "Product arrived damaged" })).toBeVisible();
  await expect(main.getByText("SUP-1001", { exact: true })).toBeVisible();
  await expect(main.getByText("Waiting on you", { exact: true })).toBeVisible();
  await expect(main.getByRole("link", { name: "ord_case" })).toHaveAttribute("href", "/account/purchases/ord_case");
  await check(page, "case", theme, js, forced);
  // Who has to act is sent to what they do, and each choice says what it does.
  const next = main.getByRole("link", { name: "Review the offer" });
  await next.click();
  const actions = main.getByRole("region", { name: "Next action" });
  await expect(actions.getByRole("heading", { level: 2 })).toBeInViewport({ ratio: 1 });
  await expect(actions.getByRole("button", { name: "Accept offer" })).toHaveAccessibleDescription(
    "If you accept, the case is resolved with this outcome.",
  );
  await expect(actions.getByRole("button", { name: "Decline offer" })).toHaveAccessibleDescription(
    "If you decline, the case goes to support for review.",
  );
  await expect(main.getByRole("button", { name: "Cancel case" })).toHaveAccessibleDescription(
    "This ends the case with no decision, so no refund, return or replacement comes from it.",
  );
  // The page's cards are one width, so their edges line up.
  const offer = await main.locator("[data-support-offer]").boundingBox();
  const cancel = await main.locator("form").filter({ hasText: "Cancel case" }).boundingBox();
  assert.ok(
    Math.abs(offer.x - cancel.x) < 1 && Math.abs(offer.width - cancel.width) < 1,
    `the offer and Cancel case cards differ at ${width}: ${offer.width} and ${cancel.width}`,
  );
  await check(page, "case-actions", theme, js, forced);
  // A case that cannot be shown says so, with the way back to the reader's own.
  const missing = await page.goto(support + "/sup_missing");
  assert.equal(missing.status(), 404);
  await expect(main.getByRole("heading", { level: 1, name: "Support case not found" })).toBeVisible();
  await expect(main.getByRole("link", { name: "Back to support" })).toHaveAttribute("href", support);
  await check(page, "case-missing", theme, js, forced);
  await context.close();
  console.log("Support:", width, theme, js ? (forced ? "forced colors" : "script") : "no script");
}

try {
  await cases(390, "dark", { js: false });
  await cases(390, "dark", { forced: true });
  for (const width of [390, 1280, 320, 768]) {
    for (const theme of ["dark", "light"]) await cases(width, theme);
  }
  assert.deepEqual(errors, []);
} finally {
  await visualEvidence.write();
  await browser.close();
}
