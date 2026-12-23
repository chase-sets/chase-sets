import { expect, test } from "@playwright/test";
import { captureResponsiveEvidence } from "@chase-sets/playwright-evidence";
import {
  registerSyntheticAccount,
  signInWithPassword,
  signInThroughMarketplaceForm,
  syntheticAccountFor,
} from "./support/auth";
import { marketplaceBrowserE2eBuyerCredentials, marketplaceBrowserE2eSeedContract } from "./support/seed-contract";
import { onCortenMarketplace, onDeployedMarketplace } from "./support/system";

test.describe("marketplace buyer purchase journey", () => {
  // The staging advisory runs the cart steps in the desktop project, which has no touch of its own.
  test.use({ hasTouch: true });

  test("phone buyer searches, adds a product and reaches payment review @marketplace-checkout @mobile @browser-e2e-seed", async ({
    page,
  }, testInfo) => {
    test.setTimeout(120_000);

    async function expectNoHorizontalOverflow(step: string) {
      const scrollWidth = await page.evaluate(() => document.documentElement.scrollWidth);
      expect(scrollWidth, `${step} must fit the phone viewport`).toBeLessThanOrEqual(page.viewportSize()!.width);
    }

    await page.goto("/", { waitUntil: "domcontentloaded" });
    await registerSyntheticAccount(page, new URL(page.url()).origin, syntheticAccountFor(testInfo), {
      freshReadRoute: "/account",
    });
    const line = page.locator("[data-marketplace-cart-line]");
    if (testInfo.retry > 0) {
      await page.goto("/account/cart", { waitUntil: "domcontentloaded" });
      await expect(page).toHaveURL(/\/account\/cart$/);
      // The retry resumes this test's account; an earlier attempt may have added the product.
      if (await line.count()) {
        const removal = page.waitForResponse(
          (response) =>
            response.request().method() === "POST" &&
            /\/account\/cart(?:\.data)?$/.test(new URL(response.url()).pathname),
        );
        await line.getByRole("button", { name: "Remove", exact: true }).tap();
        expect((await removal).ok()).toBe(true);
        await expect(line).toHaveCount(0);
      }
    }
    await page.goto("/", { waitUntil: "domcontentloaded" });

    const search = onCortenMarketplace
      ? page.getByRole("main").getByRole("combobox", { name: "Marketplace search", exact: true })
      : page.getByRole("combobox", { name: "Search marketplace" });
    await expect(search).toBeVisible();
    const searchResults = /\/search\?q=charizard$/;
    const submitSearch = page.getByRole("option", { name: "Search for 'charizard'", exact: true });
    await expect(async () => {
      if (!searchResults.test(page.url())) {
        await search.tap();
        await search.fill("charizard");
        await submitSearch.tap({ timeout: 1_000 });
      }
      await expect(page).toHaveURL(searchResults, { timeout: 1_000 });
    }).toPass({ timeout: 20_000 });
    const searchSuggestions = page.getByRole("listbox", { name: "Search marketplace" });
    if (await searchSuggestions.isVisible()) {
      await search.press("Escape");
    }
    await expect(searchSuggestions).toBeHidden();

    const detailPath = marketplaceBrowserE2eSeedContract.itemDetail.routePath;
    // marketplace-web drew each result as an <article>; the Corten marketplace draws an <li> in the
    // results list.
    const result = onCortenMarketplace
      ? page.locator(`#results a[href="${detailPath}"]`).first()
      : page.locator(`article > a[href="${detailPath}"]`);
    await expect(result).toBeVisible();
    await expectNoHorizontalOverflow("Search results");
    // Tap the media side of the full-card link, away from overlapping commerce controls.
    await result.tap({ position: { x: 24, y: 24 } });
    await expect(page).toHaveURL(new URL(detailPath, page.url()).href);
    if (onCortenMarketplace) {
      // The phone steps after the item page find marketplace-web's markup (the product-detail-mobile-dock
      // test id, its Buy dialog, data-marketplace-cart-line and data-optimistic-status), which the
      // Corten marketplace does not draw, so on it the journey ends at the item page.
      await expectNoHorizontalOverflow("Item detail");
      return;
    }

    const buy = page.getByTestId("product-detail-mobile-dock").getByRole("button", { name: "Buy" });
    await expect(buy).toBeVisible();
    await expectNoHorizontalOverflow("Item detail");
    const buyDialog = page.getByRole("dialog");
    await expect(async () => {
      await buy.tap();
      await expect(buyDialog).toBeVisible({ timeout: 1_000 });
    }).toPass({ timeout: 20_000 });
    await buyDialog.getByRole("button", { name: /^Selected product/ }).tap();
    const addToCart = buyDialog.getByRole("button", { name: "Add product to Buy Cart" });
    await expect(addToCart).toBeVisible();
    await expectNoHorizontalOverflow("Add to Buy Cart");
    await addToCart.tap();
    const viewCart = buyDialog.getByRole("link", { name: "View buy cart" });
    await expect(viewCart).toBeVisible();
    await expectNoHorizontalOverflow("Added to Buy Cart");
    await viewCart.tap();
    await expect(page).toHaveURL(/\/account\/cart(?:\?|$)/);

    await expect(line).toHaveCount(1);
    await expect(line).toContainText("Charizard");
    await expectNoHorizontalOverflow("Buy Cart");
    const quantity = line.getByRole("spinbutton", { name: "Quantity" });
    await expect(quantity).toHaveValue("1");
    const increase = line.getByRole("button", { name: "Increase" });
    await expect(increase).toBeVisible();
    await increase.tap();
    await expect(quantity).toHaveValue("2");
    const quantityStatus = line.locator("[data-optimistic-status]").filter({
      has: page.getByRole("spinbutton", { name: "Quantity" }),
    });
    await expect(quantityStatus).toHaveAttribute("data-optimistic-status", "idle");
    await expect(quantity).toHaveValue("2");
    await expectNoHorizontalOverflow("Updated Buy Cart");

    const checkout = page.getByRole("button", { name: "Check out", exact: true }).filter({ visible: true });
    await expect(checkout).toBeVisible();
    await checkout.tap();
    await expect(page).toHaveURL(/\/checkout\/buy\/session\/[^/?]+/);
    await expect(page.getByRole("heading", { name: "Checkout", exact: true })).toBeVisible();
    const orderSummary = page.locator("details").filter({ has: page.locator("summary").getByText("Order summary") });
    const openSummary = orderSummary.locator("summary");
    await expect(openSummary).toBeVisible();
    await openSummary.tap();
    await expect(orderSummary.getByText("Charizard", { exact: true })).toBeVisible();
    await expectNoHorizontalOverflow("Payment review");
  });

  test("Corten cart steps write once per tap and stop at one @marketplace-checkout @mobile @browser-e2e-staging-safe", async ({
    page,
  }, testInfo) => {
    test.skip(!onCortenMarketplace, "Exercises the Corten NumberField and cart patch form.");
    test.setTimeout(120_000);
    await page.setViewportSize({ width: 390, height: 844 });

    await page.goto("/");
    const origin = new URL(page.url()).origin;
    if (onDeployedMarketplace) {
      await signInWithPassword(page, origin, marketplaceBrowserE2eBuyerCredentials());
    } else {
      await registerSyntheticAccount(page, origin, syntheticAccountFor(testInfo), { freshReadRoute: "/account" });
    }
    const line = page.locator("li[data-cart-line]");
    // The configured staging account is shared with other read-only checks. Start from an
    // empty cart so this evidence is deterministic, and clean the line up again below.
    await page.goto("/account/cart");
    while (await line.count()) {
      const previousLineCount = await line.count();
      await line.first().getByRole("button", { name: "Remove", exact: true }).tap();
      await expect(line).toHaveCount(previousLineCount - 1, { timeout: 35_000 });
    }

    await page.goto(marketplaceBrowserE2eSeedContract.itemDetail.selectedProductRoutePath);
    // The rail also holds the Make an offer disclosure, whose description mentions the selected product.
    const rail = page.locator('[aria-labelledby="rail-title"]');
    await rail.locator("summary", { hasText: /^\s*Selected product/ }).tap();
    await rail.getByRole("button", { name: "Add product to Buy Cart", exact: true }).tap();
    await rail.getByRole("link", { name: "View buy cart", exact: true }).tap();
    await expect(page).toHaveURL(/\/account\/cart(?:\?|$)/);
    await expect(line).toHaveCount(1, { timeout: 35_000 });
    await expect(line).toContainText("Charizard");
    const cookieNames = (await page.context().cookies(origin)).map((cookie) => cookie.name);
    expect(cookieNames).not.toContain("chase_sets_anonymous_cart");

    const quantity = line.getByRole("spinbutton", { name: "Quantity", exact: true });
    const decrease = line.getByRole("button", { name: "Decrease", exact: true });
    const increase = line.getByRole("button", { name: "Increase", exact: true });
    // The quote replaces the subtotal list with a comparison table, keeping the same count.
    const items = page.locator("#cart-costs [data-items]");
    await expect(items).toBeVisible();
    await expect(quantity).toHaveValue("1");
    await expect(items).toHaveText("1");

    const writes: string[][] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && new URL(request.url()).pathname === "/account/cart/quantity") {
        writes.push(new URLSearchParams(request.postData() ?? "").getAll("quantity"));
      }
    });

    // The field steps immediately. Only the receipt-backed cart redraw changes the item count.
    await increase.tap();
    await expect(items).toHaveText("2", { timeout: 35_000 });
    await expect(quantity).toHaveValue("2");
    // The value attribute only changes when the server-drawn line replaces the stepped field.
    await expect(quantity).toHaveAttribute("value", "2");
    expect(writes).toEqual([["2"]]);
    const cartUrl = new URL(page.url());
    await captureResponsiveEvidence({
      page,
      testInfo,
      claimId: "mobile-buy-cart-quantity",
      routePath: cartUrl.pathname + cartUrl.search,
    });

    await decrease.tap();
    await expect(items).toHaveText("1", { timeout: 35_000 });
    await expect(quantity).toHaveValue("1");
    await expect(quantity).toHaveAttribute("value", "1");
    expect(writes).toEqual([["2"], ["1"]]);

    await expect(decrease).toBeDisabled();
    // Force only bypasses Playwright's enabled check; the browser still receives a real tap.
    await decrease.tap({ force: true });
    await expect(quantity).toHaveValue("1");
    await page.reload();
    await expect(items).toHaveText("1", { timeout: 35_000 });
    await expect(quantity).toHaveValue("1");
    expect(writes).toEqual([["2"], ["1"]]);
    await line.getByRole("button", { name: "Remove", exact: true }).tap();
    await expect(page.getByText("Your buy cart is empty", { exact: true })).toBeVisible({ timeout: 35_000 });
  });

  test("seeded buyer submits the marketplace sign-in form @marketplace-account @browser-e2e-seed", async ({ page }) => {
    test.skip(
      onCortenMarketplace,
      "the Corten sign-in identifier step is a script-free GET form with a plain method list, not marketplace-web's role=listitem list, Password radio and client submit handler",
    );
    await page.goto("/sign-in?returnTo=%2Faccount%2Fcart", { waitUntil: "domcontentloaded" });
    await signInThroughMarketplaceForm(page, marketplaceBrowserE2eBuyerCredentials());

    await expect(page).toHaveURL(/\/account\/cart(?:\?|$)/);
    await expect(page.getByRole("heading", { name: /^Your cart$/i }).first()).toBeVisible();
  });

  test("seeded buyer walks the real cart to the checkout-session boundary @marketplace-checkout @browser-e2e-seed", async ({
    page,
  }) => {
    test.skip(
      onCortenMarketplace,
      "the Corten sign-in identifier step is a script-free GET form with a plain method list, not marketplace-web's role=listitem list, Password radio and client submit handler",
    );
    test.setTimeout(120_000);

    await page.goto("/sign-in?returnTo=%2Faccount%2Fcart", { waitUntil: "domcontentloaded" });
    await signInThroughMarketplaceForm(page, marketplaceBrowserE2eBuyerCredentials());
    await expect(page).toHaveURL(/\/account\/cart(?:\?|$)/);
    await expect(page.getByRole("heading", { name: /^Your cart$/i }).first()).toBeVisible();

    // The seeded buyer's cart is genuinely non-vacuous: exactly the seeded line count,
    // the item-only subtotal label, and the single deferral caption. These are
    // hard contracts backed by real seed data (checkout_cart_line_pages for the collector
    // account), so they stay hard.
    const cartLines = page.locator("[data-marketplace-cart-line]");
    await expect(
      cartLines,
      `browser-e2e seed contract requires ${marketplaceBrowserE2eSeedContract.cart.lineCount} cart lines for ${marketplaceBrowserE2eSeedContract.buyer.email}`,
    ).toHaveCount(marketplaceBrowserE2eSeedContract.cart.lineCount);
    await expect(page.getByText("Estimated item subtotal", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("Estimated total", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Final total confirmed at checkout")).toHaveCount(1);

    // Clicking "Check out" creates a REAL checkout session from the seeded cart and
    // navigates to it — a genuine, non-vacuous hand-off from cart to the checkout
    // context. This stays hard.
    const checkoutButton = page.getByRole("button", { name: /^Check out$/i }).first();
    await expect(checkoutButton, "browser-e2e seed contract requires a ready buyer cart").toBeVisible();
    await checkoutButton.click();

    await expect(page).toHaveURL(/\/checkout\/buy\/session\/[^/?]+/);

    // The seeded collector's email is unverified (the identity seed gives it no verifiedAt), so
    // Auth withholds orders.manage and Payments would refuse to start the payment. Checkout
    // offers email verification where Pay now would be and reserves and orders nothing until
    // the buyer verifies; the link signs in by magic link and returns to this session.
    const verifyEmail = page.getByRole("link", { name: /^Verify your email to pay$/i }).first();
    await expect(
      verifyEmail,
      "an unverified buyer must be offered email verification in place of Pay now",
    ).toBeVisible();
    await expect(verifyEmail).toHaveAttribute(
      "href",
      /^\/sign-in\?returnTo=%2Fcheckout%2Fbuy%2Fsession%2F[^&]+%3FverifyEmail%3Dpay-checkout&signInMethod=magic-link$/,
    );
    await expect(page.getByRole("button", { name: /^Pay now$/i })).toHaveCount(0);
  });
});
