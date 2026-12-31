import { expect, test, type Page, type TestInfo } from "@playwright/test";
import {
  captureAccessibilityEvidence,
  captureResponsiveEvidence,
  expectAccessibleDisclosure,
  expectAccessibleMain,
} from "@chase-sets/playwright-evidence";
import { registerSyntheticAccount, signInWithPassword, syntheticAccountFor } from "./support/auth";
import { registerEbayListingCheckTests } from "./support/ebay-listing-checks";
import { registerFirstPageAfterSaveTests } from "./support/first-page-after-save";
import { registerListingPhotoViewTests } from "./support/listing-photo-views";
import { registerMarketCoverageTests } from "./support/market-coverage";
import { registerMarketplaceInkFoilTests } from "./support/marketplace-ink-foil";
import { registerMarketplaceInteractionTests } from "./support/marketplace-interactions";
import { registerSellerPickTests } from "./support/seller-picks";
import { registerSellerPostageTests } from "./support/seller-postage";
import { registerSellerSkuReviewTests } from "./support/seller-sku-review";
import { marketplaceBrowserE2eSeedContract, marketplaceBrowserE2eSellerCredentials } from "./support/seed-contract";
import { settleSearchResults } from "./support/search-settle";
import { hasIdentifierSubmitHandler } from "./support/sign-in-readiness";
import { onCortenMarketplace, onDeployedMarketplace } from "./support/system";

// The required Corten browser gate runs an explicit list of specs that includes this file.
registerEbayListingCheckTests();
registerFirstPageAfterSaveTests();
registerListingPhotoViewTests();
registerMarketCoverageTests();
registerMarketplaceInkFoilTests();
registerMarketplaceInteractionTests();
registerSellerPickTests();
registerSellerPostageTests();
registerSellerSkuReviewTests();

const configuredMarketplaceAccount = {
  email: process.env.MARKETPLACE_E2E_EMAIL?.trim() ?? "",
  password: process.env.MARKETPLACE_E2E_PASSWORD?.trim() ?? "",
};

const searchQuery = process.env.MARKETPLACE_E2E_SEARCH_QUERY ?? "charizard";
const browseSearchQuery = marketplaceBrowserE2eSeedContract.browse.searchQuery;
const authProjectionTimeoutMs = 90_000;

const accountCriticalRoutes = [
  { path: "/account/cart", heading: /^Your cart$/i, flow: "buy cart" },
  { path: "/account/sell-list", heading: /^Sell List$/i, flow: "sell list" },
  { path: "/account/listings", heading: /^Listings$/i, flow: "listings" },
  { path: "/account/repricing", heading: /^Recommendations$/i, flow: "repricing" },
  { path: "/account/offers/submitted", heading: /^Your offers$/i, flow: "submitted offers" },
  { path: "/account/offers/matches", heading: /^Offer Matches$/i, flow: "offer matches" },
  { path: "/account/inventory", heading: /^Inventory$/i, flow: "inventory" },
  { path: "/account/purchases", heading: /^Purchases$/i, flow: "purchases" },
  { path: "/account/sales", heading: /^Sales$/i, flow: "sales" },
  { path: "/account/desk/money", heading: /^Money$/i, flow: "money" },
] as const;

type AccountRoute = {
  path: string;
  heading: RegExp;
  flow: string;
};

const protectedAccountRoutes = [
  { path: "/account/listings", flow: "listings" },
  { path: "/account/security", flow: "security" },
  { path: "/account/shipping-addresses", flow: "shipping addresses" },
  { path: "/account/support", flow: "support" },
  { path: "/account/reviews/written", flow: "written reviews" },
] as const;

async function expectPageOk(page: Page, path: string) {
  const response = await page.goto(path, { waitUntil: "domcontentloaded" });
  expect(response, `${path} did not return a page response`).not.toBeNull();
  expect(response!.status(), `${path} returned HTTP ${response!.status()}`).toBeLessThan(400);
}

async function submitSignInIdentifier(page: Page, onUnready?: () => void) {
  const identifier = page.getByLabel(/Email or phone/);
  const form = page.locator("form").filter({ has: identifier });
  await expect
    .poll(
      async () => {
        const ready = await form.evaluate(hasIdentifierSubmitHandler);
        if (!ready) onUnready?.();
        return ready;
      },
      { message: "Identifier form must have a callable client submit handler" },
    )
    .toBe(true);
  await identifier.fill("evidence@example.com");
  await page.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(page).toHaveURL((url) => url.pathname === "/sign-in" && url.search === "" && url.hash === "");
}

async function expectSelectedEmailOption(page: Page) {
  const emailOption = page.getByRole("radio", { name: "Email me a sign-in link", exact: true });
  await emailOption.click();
  await expect(emailOption).toHaveAttribute("aria-checked", "true");
  await page.getByRole("radiogroup").evaluate(async (group) => {
    await Promise.all(group.getAnimations({ subtree: true }).map((animation) => animation.finished));
  });
  await expect(page.getByText("We'll email you a one-time link.", { exact: true })).toBeVisible();
  const emailButton = page.getByRole("button", { name: "Email me a sign-in link", exact: true });
  await expect(emailButton).toBeEnabled();
  await expect(emailButton.locator("svg.lucide-mail")).toBeVisible();
  await expect(page).toHaveURL((url) => url.pathname === "/sign-in" && url.search === "" && url.hash === "");
}

async function withholdSignInHydration(page: Page) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let scriptBlocked = false;
  const identifierDocumentGets: string[] = [];
  page.on("request", (request) => {
    if (
      request.isNavigationRequest() &&
      request.method() === "GET" &&
      new URL(request.url()).searchParams.has("signInIdentifier")
    ) {
      identifierDocumentGets.push(request.url());
    }
  });
  await page.route("**/*", async (route) => {
    if (route.request().resourceType() === "script") {
      scriptBlocked = true;
      await released;
    }
    await route.continue();
  });
  return {
    hasBlockedScript: () => scriptBlocked,
    release,
    identifierDocumentGets,
    async dispose() {
      release();
      await page.unrouteAll({ behavior: "wait" });
    },
  };
}

async function expectAccountRouteReady(page: Page, route: AccountRoute) {
  await expect
    .poll(
      async () => {
        const response = await page.goto(route.path, { waitUntil: "domcontentloaded" });
        expect(response, `${route.path} did not return a page response`).not.toBeNull();
        expect(response!.status(), `${route.path} returned HTTP ${response!.status()}`).toBeLessThan(400);

        if (new URL(page.url()).pathname !== route.path) {
          return false;
        }

        await expect(page.getByRole("heading", { name: route.heading }).first()).toBeVisible();
        return true;
      },
      { intervals: [1_000, 2_000, 5_000], timeout: authProjectionTimeoutMs },
    )
    .toBe(true);
}

// The signed-in account's own permissions, as the marketplace host resolves its session.
async function accountPermissions(page: Page): Promise<readonly string[]> {
  const origin = new URL(page.url()).origin;
  const response = await page.request.get(`${origin}/api/auth/session`);
  expect(response.status(), "the signed-in marketplace session should resolve").toBe(200);
  const body = (await response.json()) as { actor?: { permissions?: unknown } };
  const permissions = body.actor?.permissions;
  if (!Array.isArray(permissions)) {
    throw new Error("The signed-in marketplace session did not resolve its permissions.");
  }
  return permissions.filter((permission): permission is string => typeof permission === "string");
}

function marketplaceAccountFor(testInfo: TestInfo) {
  if (configuredMarketplaceAccount.email) {
    if (!configuredMarketplaceAccount.password) {
      throw new Error("MARKETPLACE_E2E_PASSWORD is required when MARKETPLACE_E2E_EMAIL is configured.");
    }

    return {
      email: configuredMarketplaceAccount.email,
      password: configuredMarketplaceAccount.password,
      displayName: "Marketplace E2E Account",
      shouldRegister: false,
    };
  }

  return syntheticAccountFor(testInfo);
}

async function authenticateAccount(page: Page, testInfo: TestInfo) {
  await expectPageOk(page, "/");
  const origin = new URL(page.url()).origin;
  const credentials = marketplaceAccountFor(testInfo);

  if (credentials.shouldRegister) {
    return {
      ...credentials,
      sessionToken: await registerSyntheticAccount(page, origin, credentials),
    };
  }

  return {
    ...credentials,
    sessionToken: await signInWithPassword(page, origin, credentials),
  };
}

async function waitForPreferences(
  page: Page,
  expected: Readonly<{
    colorMode?: string;
    reducedMotion?: string;
  }>,
) {
  await expect
    .poll(
      async () => {
        const response = await page.request.get("/api/identity/preferences");
        expect(response.status()).toBe(200);
        return (await response.json()) as { colorMode?: string; reducedMotion?: string };
      },
      { timeout: authProjectionTimeoutMs },
    )
    .toMatchObject(expected);
}

async function openAccountColorThemeControl(page: Page) {
  const accountMenu = page.getByRole("button", { name: "Account menu" });
  const colorTheme = page.getByRole("group", { name: "Color theme" });

  await expect(accountMenu).toBeVisible();
  for (let attempt = 0; attempt < 10; attempt += 1) {
    await accountMenu.click();
    const opened = await colorTheme
      .waitFor({ state: "visible", timeout: 500 })
      .then(() => true)
      .catch(() => false);

    if (opened) {
      return colorTheme;
    }
  }

  await expect(colorTheme).toBeVisible();
  return colorTheme;
}

function expectFirstPaintChaseRoot(html: string, expected: Readonly<{ colorMode: string; reducedMotion: string }>) {
  const root = html.match(/<div\s[^>]*data-chase-theme=""[^>]*>/)?.[0] ?? "";

  expect(root, "first paint should include the design-system shell root").toContain('data-chase-theme=""');
  expect(root).toContain(`data-color-mode="${expected.colorMode}"`);
  expect(root).toContain(`data-reduced-motion="${expected.reducedMotion}"`);
  expect(root).not.toContain('data-color-mode="light"');
}

test.describe("marketplace critical flows", () => {
  test("6110 populated browse passes exclusion-free axe @marketplace-browse", async ({ page }, testInfo) => {
    test.skip(
      onCortenMarketplace,
      "reads marketplace-web's facet accordion (data-facet-list-presentation) and custom Sort listbox; the Corten search uses native disclosure and select controls",
    );
    await page.setViewportSize({ width: 1280, height: 720 });
    await expectPageOk(page, "/search?q=pokemon");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");
    const response = await page.request.get("/api/marketplace/items?search=pokemon&includeTotal=true&limit=24");
    expect(response.status()).toBe(200);
    const body = (await response.json()) as { total: number; items: { catalog_item_id: string; slug: string }[] };
    expect(body.total).toBe(10);
    expect(body.items).toHaveLength(10);
    const orderedIds = body.items.map((item) => item.catalog_item_id);
    expect(new Set(orderedIds).size).toBe(10);
    expect([...orderedIds].sort()).toEqual([...marketplaceBrowserE2eSeedContract.browse.itemCatalogIds].sort());
    expect(body.items.every((item) => typeof item.slug === "string" && item.slug.length > 0)).toBe(true);
    const expectedHrefs = body.items.map((item) => `/items/${item.slug}`).sort();
    const main = page.getByRole("main");
    const facets = main.locator('[data-facet-list-presentation="desktop"]');
    const cards = main.locator('article[data-card-layout="search-result"]');
    async function ready() {
      await expectAccessibleMain(page);
      await expect(facets).toBeVisible();
      for (const value of ["categories", "price-and-stock"]) {
        await expectAccessibleDisclosure(facets.locator(`[data-facet-item-value="${value}"]`));
      }
      await expect
        .poll(() =>
          facets
            .locator('input[role="spinbutton"]')
            .evaluateAll(
              (inputs) =>
                inputs.length === 2 &&
                inputs.every(
                  (input) =>
                    Array.from(document.querySelectorAll("label[for]")).filter(
                      (label) => label.getAttribute("for") === input.id,
                    ).length === 1 &&
                    Array.from(document.querySelectorAll("[id]")).filter((owner) => owner.id === input.id).length === 1,
                ),
            ),
        )
        .toBe(true);
      await expect(cards).toHaveCount(10);
      for (const card of await cards.all()) {
        await expect(card).toBeVisible();
        const link = card.getByRole("link", { name: /^View details for / });
        await expect(link).toHaveCount(1);
        await expect(link).toBeVisible();
      }
      await expect(cards.getByRole("link", { name: /^View details for / })).toHaveCount(10);
    }
    const snapshot = () =>
      cards.evaluateAll((elements) =>
        elements.map((card) => ({
          html: card.outerHTML,
          bounds: card.getBoundingClientRect().toJSON(),
          links: Array.from(card.querySelectorAll<HTMLAnchorElement>("a[aria-label]"))
            .filter((link) => /^View details for /.test(link.getAttribute("aria-label") ?? ""))
            .map((link) => ({
              href: link.getAttribute("href"),
              visible: link.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }),
            })),
          broadCount: card.querySelectorAll('a[href^="/items/"]').length,
          broadLinks: Array.from(card.querySelectorAll<HTMLAnchorElement>('a[href^="/items/"]'), (link) => ({
            href: link.getAttribute("href"),
            visible: link.checkVisibility({ checkVisibilityCSS: true, checkOpacity: true }),
          })),
        })),
      );
    await ready();
    let previous: Awaited<ReturnType<typeof snapshot>> | undefined;
    await expect
      .poll(async () => {
        const current = await snapshot();
        const equal = JSON.stringify(current) === JSON.stringify(previous);
        previous = current;
        return equal;
      })
      .toBe(true);
    const stable = previous!;
    function assertCards(snapshot: typeof stable) {
      expect(snapshot, "ten populated cards").toHaveLength(10);
      for (const card of snapshot) {
        expect(card.links, "one detail link per card").toHaveLength(1);
        expect(card.links[0]!.visible).toBe(true);
      }
      const hrefs = snapshot.flatMap((card) => card.links.map((link) => link.href));
      expect(hrefs).toHaveLength(10);
      expect(new Set(hrefs).size, "unique detail destinations").toBe(10);
      expect(
        hrefs.every((href) => typeof href === "string" && !/[?#]/.test(href)),
        "exact API detail destinations",
      ).toBe(true);
      expect([...hrefs].sort(), "exact API detail destinations").toEqual(expectedHrefs);
    }
    assertCards(stable);
    const hrefs = stable.flatMap((card) => card.links.map((link) => link.href));
    expect(() => assertCards(stable.map((card) => ({ ...card, links: card.broadLinks })))).toThrow(
      "one detail link per card",
    );
    for (const links of [[], [...stable[0]!.links, ...stable[0]!.links]]) {
      expect(() => assertCards([{ ...stable[0]!, links }, ...stable.slice(1)])).toThrow("one detail link per card");
    }
    for (const href of [
      "/items/6110-wrong-item",
      `${stable[0]!.links[0]!.href}?unexpected=1`,
      `${stable[0]!.links[0]!.href}#unexpected`,
    ]) {
      expect(() => assertCards([{ ...stable[0]!, links: [{ href, visible: true }] }, ...stable.slice(1)])).toThrow(
        "exact API detail destinations",
      );
    }
    expect(() => assertCards([{ ...stable[0]!, links: stable[1]!.links }, ...stable.slice(1)])).toThrow(
      "unique detail destinations",
    );
    expect(() => assertCards([])).toThrow("ten populated cards");
    await ready();
    expect(await snapshot()).toEqual(stable);
    await testInfo.attach("6110-browse-state", {
      body: JSON.stringify({
        status: response.status(),
        total: body.total,
        orderedIds,
        hrefs,
        cards: stable,
        facets: await facets.evaluate((element) => ({
          html: element.outerHTML,
          bounds: element.getBoundingClientRect().toJSON(),
          panels: Array.from(element.querySelectorAll('[role="region"]'), (panel) => ({
            id: panel.id,
            labelledBy: panel.getAttribute("aria-labelledby"),
            bounds: panel.getBoundingClientRect().toJSON(),
          })),
        })),
        viewport: page.viewportSize(),
        url: page.url(),
      }),
      contentType: "application/json",
    });
    await ready();
    expect(await snapshot()).toEqual(stable);
    await captureAccessibilityEvidence({ page, testInfo, surface: "6110-populated-browse" });
  });

  test("browse narrows the Result Set by a category Facet @marketplace-browse", async ({ page }) => {
    test.skip(
      onCortenMarketplace,
      "reads marketplace-web's facet accordion (data-facet-list-presentation) and custom Sort listbox; the Corten search uses native disclosure and select controls",
    );
    await expectPageOk(page, `/search?q=${encodeURIComponent(browseSearchQuery)}`);

    const resultLinks = page.getByRole("link", { name: /View details for/i });
    const initialResultCount = await settleSearchResults(page, resultLinks);
    expect(initialResultCount).toBeGreaterThan(2);

    const categoriesSection = page.locator(
      '[data-facet-list-presentation="desktop"] [data-accordion-item-value="categories"]',
    );
    const categoryPanel = categoriesSection.locator('[role="region"]');
    await expect(categoryPanel).toBeVisible();
    const categoryButtons = categoryPanel.getByRole("button");
    const categoryLabels = await categoryButtons.allTextContents();
    const categoryIndex = categoryLabels.findIndex((label) => {
      const count = Number(label.match(/\((\d+)\)\s*$/)?.[1]);
      return count >= 2 && count < initialResultCount;
    });
    expect(categoryIndex, "seeded browse needs a category that narrows to at least two results").toBeGreaterThanOrEqual(
      0,
    );
    const categoryChoice = categoryButtons.nth(categoryIndex);
    const categoryText = categoryLabels[categoryIndex]!;
    const categoryCount = Number(categoryText.match(/\((\d+)\)\s*$/)![1]);
    const categoryLabel = categoryText.replace(/\s*\(\d+\)\s*$/, "").trim();
    const selectedCategory = categoryPanel.getByRole("button", {
      name: new RegExp(`^${categoryLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\(`),
    });

    await categoryChoice.click();
    await expect(page).toHaveURL((url) => url.pathname.startsWith("/categories/") || url.searchParams.has("category"));
    await expect(selectedCategory).toHaveAttribute("aria-pressed", "true");
    const filteredResultCount = await settleSearchResults(page, resultLinks);
    expect(filteredResultCount).toBe(categoryCount);
    expect(filteredResultCount).not.toBe(initialResultCount);
  });

  test("browse Sort Order reverses the Result Set @marketplace-browse", async ({ page }) => {
    test.skip(
      onCortenMarketplace,
      "reads marketplace-web's facet accordion (data-facet-list-presentation) and custom Sort listbox; the Corten search uses native disclosure and select controls",
    );
    await expectPageOk(page, `/search?q=${encodeURIComponent(browseSearchQuery)}`);

    const resultLinks = page.getByRole("link", { name: /View details for/i });
    const initialResultCount = await settleSearchResults(page, resultLinks);
    expect(initialResultCount).toBeGreaterThan(2);
    const sort = page.getByRole("combobox", { name: "Sort" });

    await sort.click();
    await page.getByRole("option", { name: "Title A-Z" }).click();
    await expect(page).toHaveURL(/(?:\?|&)sort=title_asc(?:&|$)/);
    const ascendingResultCount = await settleSearchResults(page, resultLinks);
    expect(ascendingResultCount).toBe(initialResultCount);
    const ascendingResultHrefs = await resultLinks.evaluateAll((links) =>
      links.map((link) => link.getAttribute("href")),
    );
    expect(ascendingResultHrefs).toHaveLength(initialResultCount);

    await sort.click();
    await page.getByRole("option", { name: "Title Z-A" }).click();
    await expect(sort).toContainText("Title Z-A");
    await expect(page).toHaveURL(/(?:\?|&)sort=title_desc(?:&|$)/);
    const descendingResultCount = await settleSearchResults(page, resultLinks);
    expect(descendingResultCount).toBe(initialResultCount);
    const descendingResultHrefs = await resultLinks.evaluateAll((links) =>
      links.map((link) => link.getAttribute("href")),
    );
    expect(descendingResultHrefs).toEqual([...ascendingResultHrefs].reverse());
  });

  test("browse recovers from a zero-result search @marketplace-browse", async ({ page }) => {
    test.skip(
      onCortenMarketplace,
      "Clear search is a link on the Corten marketplace because it navigates; this spec asks for a button",
    );
    const testInfo = test.info();
    await expectPageOk(page, `/search?q=${encodeURIComponent(browseSearchQuery)}`);

    const searchBox = page.getByRole("searchbox", { name: "Marketplace search" });
    const resultLinks = page.getByRole("link", { name: /View details for/i });
    await settleSearchResults(page, resultLinks);
    await expect(searchBox).toHaveValue(browseSearchQuery);

    const invocationIdentity = syntheticAccountFor(testInfo).email.split("@", 1)[0];
    const missingQuery = `no-result-${invocationIdentity}`;
    await searchBox.fill(missingQuery);
    await searchBox.press("Enter");
    await expect(page).toHaveURL((url) => url.searchParams.get("q") === missingQuery);
    await expect(page.getByRole("heading", { name: "No items found" })).toBeVisible();
    const zeroResultCount = await settleSearchResults(page, resultLinks);
    expect(zeroResultCount).toBe(0);
    await captureAccessibilityEvidence({ page, testInfo, surface: "6111-zero-result" });

    await page.getByRole("button", { name: "Clear search" }).click();
    await expect(page).toHaveURL((url) => url.searchParams.get("q") === null);
    const recoveredResultCount = await settleSearchResults(page, resultLinks);
    expect(recoveredResultCount).toBeGreaterThan(0);
    await expect(searchBox).toHaveValue("");
  });

  test("signed-out shoppers can browse, search, and reach auth entry points @marketplace-browse", async ({ page }) => {
    await expectPageOk(page, "/search");

    const searchBox = onCortenMarketplace
      ? page.getByRole("main").getByRole("combobox", { name: "Marketplace search" })
      : page.getByRole("searchbox").first();
    await expect(searchBox).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText("Find trading cards worth chasing.");
    await expect(searchBox).toHaveAttribute(
      "placeholder",
      onCortenMarketplace ? "Search catalog items..." : "Search Charizard, Black Lotus, Dark Magician, Luffy...",
    );
    await expect(page.getByRole("link", { name: "Sign In" }).first()).toBeVisible();
    await expect(page.getByRole("link", { name: "Register" }).first()).toBeVisible();

    await searchBox.fill(searchQuery);
    await expect(searchBox).toHaveValue(searchQuery);
    await expect(page.getByRole("link", { name: /View details for/i }).first()).toBeVisible();

    await page.getByRole("link", { name: "Sign In" }).first().click();
    await expect(page).toHaveURL(/\/sign-in/);
    await expect(page.getByText(/^Sign in$/i).first()).toBeVisible();
    await expect(page.getByLabel(/Email or phone/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Continue" })).toBeVisible();

    await page.getByRole("link", { name: "Register" }).first().click();
    await expect(page).toHaveURL(/\/register/);
    await expect(page.getByRole("heading", { name: "Create your account", exact: true })).toBeVisible();
    await expect(page.getByText("Passkey").first()).toBeVisible();
  });

  test("records sign-in method list and email option at 390x844 @marketplace-account", async ({ page }, testInfo) => {
    test.skip(
      onCortenMarketplace,
      "the Corten sign-in identifier step is a script-free GET form with a plain method list, not marketplace-web's role=listitem list, Password radio and client submit handler",
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await expectPageOk(page, "/sign-in");
    await expect(page.getByLabel(/Email or phone/)).toHaveValue("");
    await expect(page.locator('main [role="listitem"]')).toHaveText([
      "Password",
      "Phone Code",
      "Email me a sign-in link",
      "Passkey",
    ]);
    await expect(page.getByRole("radiogroup")).toHaveCount(0);
    await expect(page).toHaveURL((url) => url.pathname === "/sign-in" && url.search === "" && url.hash === "");
    await captureResponsiveEvidence({ page, testInfo, claimId: "sign-in-methods-mobile" });

    await submitSignInIdentifier(page);
    await expectSelectedEmailOption(page);
    await captureResponsiveEvidence({ page, testInfo, claimId: "sign-in-email-option-mobile" });
  });

  test("records sign-in method list and email option at 1280x900 @marketplace-account", async ({ page }, testInfo) => {
    test.skip(
      onCortenMarketplace,
      "the Corten sign-in identifier step is a script-free GET form with a plain method list, not marketplace-web's role=listitem list, Password radio and client submit handler",
    );
    await page.setViewportSize({ width: 1280, height: 900 });
    await expectPageOk(page, "/sign-in");
    await expect(page.getByLabel(/Email or phone/)).toHaveValue("");
    await expect(page.locator('main [role="listitem"]')).toHaveText([
      "Password",
      "Phone Code",
      "Email me a sign-in link",
      "Passkey",
    ]);
    await expect(page.getByRole("radiogroup")).toHaveCount(0);
    await expect(page).toHaveURL((url) => url.pathname === "/sign-in" && url.search === "" && url.hash === "");
    await captureResponsiveEvidence({ page, testInfo, claimId: "sign-in-methods-desktop" });

    await submitSignInIdentifier(page);
    await expectSelectedEmailOption(page);
    await captureResponsiveEvidence({ page, testInfo, claimId: "sign-in-email-option-desktop" });
  });

  for (const viewport of [
    { width: 390, height: 844 },
    { width: 1280, height: 900 },
  ]) {
    const dimensions = `${viewport.width}x${viewport.height}`;

    test(`unhydrated identifier submits native GET without readiness at ${dimensions} @marketplace-account`, async ({
      page,
    }, testInfo) => {
      await page.setViewportSize(viewport);
      const hydration = await withholdSignInHydration(page);
      try {
        // Module scripts hold DOMContentLoaded; commit still exposes the SSR form.
        await page.goto("/sign-in", { waitUntil: "commit" });
        await expect.poll(hydration.hasBlockedScript).toBe(true);
        await expect(page.getByLabel(/Email or phone/)).toHaveValue("");
        await expect(page.getByRole("radiogroup")).toHaveCount(0);
        await page.getByLabel(/Email or phone/).fill("evidence@example.com");
        await page.getByRole("button", { name: "Continue", exact: true }).click({ noWaitAfter: true });
        await expect.poll(() => hydration.identifierDocumentGets.length).toBe(1);
        await page.waitForURL((url) => url.searchParams.has("signInIdentifier"), { waitUntil: "commit" });
        const submittedUrl = new URL(page.url());
        expect(submittedUrl.pathname).toBe("/sign-in");
        expect(submittedUrl.searchParams.get("signInIdentifier")).toBe("evidence@example.com");
        expect(submittedUrl.searchParams.get("signInMethod")).toBe("password");
        expect(submittedUrl.search).not.toBe("");
        await testInfo.attach("native-identifier-get", {
          body: JSON.stringify({ viewport, request: hydration.identifierDocumentGets[0], route: page.url() }),
          contentType: "application/json",
        });
      } finally {
        await hydration.dispose();
      }
    });

    test(`identifier waits for delayed hydration at ${dimensions} @marketplace-account`, async ({ page }) => {
      test.skip(
        onCortenMarketplace,
        "waits on marketplace-web's React hydration of the identifier form; the Corten sign-in form has no client submit handler",
      );
      await page.setViewportSize(viewport);
      const hydration = await withholdSignInHydration(page);
      let result: Promise<unknown> | undefined;
      try {
        await page.goto("/sign-in", { waitUntil: "commit" });
        await expect.poll(hydration.hasBlockedScript).toBe(true);
        await expect(page.getByLabel(/Email or phone/)).toHaveValue("");
        await expect(page.getByRole("radiogroup")).toHaveCount(0);
        let observedUnready = false;
        const interaction = submitSignInIdentifier(page, () => {
          observedUnready = true;
        });
        // Observe rejection immediately, including if a fixture assertion fails.
        result = interaction.then(
          () => null,
          (error: unknown) => error,
        );
        await expect.poll(() => observedUnready).toBe(true);
        await expect(page.getByLabel(/Email or phone/)).toHaveValue("");
        expect(hydration.identifierDocumentGets).toEqual([]);
        hydration.release();
        expect(await result).toBeNull();
        await expectSelectedEmailOption(page);
        expect(hydration.identifierDocumentGets).toEqual([]);
      } finally {
        await hydration.dispose();
        await result;
      }
    });

    test(`never-ready identifier fails without submission at ${dimensions} @marketplace-account`, async ({ page }) => {
      await page.setViewportSize(viewport);
      const hydration = await withholdSignInHydration(page);
      try {
        await page.goto("/sign-in", { waitUntil: "commit" });
        await expect.poll(hydration.hasBlockedScript).toBe(true);
        await expect(page.getByLabel(/Email or phone/)).toHaveValue("");
        await expect(submitSignInIdentifier(page)).rejects.toThrow(
          "Identifier form must have a callable client submit handler",
        );
        expect(hydration.identifierDocumentGets).toEqual([]);
        await expect(page.getByLabel(/Email or phone/)).toHaveValue("");
        await expect(page.getByRole("radiogroup")).toHaveCount(0);
        await expect(page.getByRole("button", { name: "Email me a sign-in link", exact: true })).toHaveCount(0);
        const unhydratedUrl = new URL(page.url());
        expect({ pathname: unhydratedUrl.pathname, search: unhydratedUrl.search, hash: unhydratedUrl.hash }).toEqual({
          pathname: "/sign-in",
          search: "",
          hash: "",
        });
      } finally {
        await hydration.dispose();
      }
    });
  }

  test("protected account routes preserve the requested return path @marketplace-account", async ({ page }) => {
    for (const route of protectedAccountRoutes) {
      await test.step(`open ${route.flow}`, async () => {
        await page.goto(route.path);
        await expect(page).toHaveURL(/\/sign-in/);

        const redirectedUrl = new URL(page.url());
        expect(redirectedUrl.searchParams.get("returnTo")).toBe(route.path);
        await expect(page.getByText(/^Sign in$/i).first()).toBeVisible();
      });
    }
  });

  test("signed-out checkout session access shows checkout recovery instead of root error @marketplace-checkout", async ({
    page,
  }) => {
    const response = await page.goto("/checkout/buy/session/chk_e2e_missing_access", {
      waitUntil: "domcontentloaded",
    });

    expect(response, "checkout recovery should return a page response").not.toBeNull();
    expect(response!.status(), "missing checkout access should not be a server error").toBe(401);
    await expect(page.getByRole("heading", { name: /^Checkout access required$/i })).toBeVisible();
    await expect(page.getByText("Your payment has not started.").first()).toBeVisible();
    await expect(page.getByRole("heading", { name: /^Marketplace error$/i })).toHaveCount(0);
  });

  test("checkout recovery reentry follows a safe action instead of root error @marketplace-checkout", async ({
    page,
  }) => {
    const recoveryResponse = await page.goto("/checkout/buy/session/chk_e2e_missing_access", {
      waitUntil: "domcontentloaded",
    });

    expect(recoveryResponse, "checkout recovery should return a page response").not.toBeNull();
    expect(recoveryResponse!.status(), "expected checkout access recovery should not be a server error").toBe(401);
    await expect(page.getByRole("heading", { name: /^Checkout access required$/i })).toBeVisible();
    await expect(page.getByRole("heading", { name: /^Marketplace error$/i })).toHaveCount(0);

    const browseAction = page.getByRole("link", { name: /^Browse marketplace$/i });
    await expect(browseAction).toBeVisible();

    // The hydrated marketplace follows this link with client-side routing, so
    // the safe recovery contract must not depend on a full document request.
    await browseAction.click();

    await expect(page).toHaveURL(/\/search(?:$|\?)/);
    const search = onCortenMarketplace
      ? page.getByRole("main").getByRole("combobox", { name: "Marketplace search" })
      : page.getByRole("searchbox").first();
    await expect(search).toBeVisible();
    await expect(page.getByRole("heading", { name: /^Marketplace error$/i })).toHaveCount(0);
  });

  test("account can authenticate and review cart @marketplace-checkout", async ({ page }, testInfo) => {
    test.skip(
      onDeployedMarketplace && !configuredMarketplaceAccount.email,
      "deployed registration is invitation-only, so a deployed run needs MARKETPLACE_E2E_EMAIL and MARKETPLACE_E2E_PASSWORD",
    );
    test.setTimeout(120_000);

    await page.goto("/sign-in?returnTo=%2Faccount%2Fcart");
    await authenticateAccount(page, testInfo);

    await expectAccountRouteReady(page, accountCriticalRoutes[0]);
    // A synthetic account always sells. A configured deployed account, such as the staging platform admin
    // fallback, may not: the listings page refuses it with 403, so it is checked only when the account can view it.
    if (!configuredMarketplaceAccount.email || (await accountPermissions(page)).includes("listings.view")) {
      await expectAccountRouteReady(page, accountCriticalRoutes[2]);
    } else {
      testInfo.annotations.push({
        type: "seller-listings",
        description: "not checked: the configured account cannot view listings",
      });
    }
  });

  test("seller add/remove receipt redirects keep Sell List and Desk current @marketplace-checkout", async ({
    page,
  }, testInfo) => {
    test.skip(
      onCortenMarketplace,
      "reads the item page's Sell List form by marketplace-web's field names (selectedOptions, productId); the Corten item page names them differently",
    );
    await authenticateAccount(page, testInfo);
    await expectPageOk(page, "/account/sell-list");
    await expect(page.getByText("Your Sell List is empty", { exact: true })).toBeVisible();
    const itemPath = marketplaceBrowserE2eSeedContract.itemDetail.selectedProductRoutePath;
    let lineId: string | null = null;
    const failures: unknown[] = [];
    const readLines = async () => {
      const response = await page.request.get("/api/marketplace/account/sell-list");
      expect(response.status(), "Sell List readback must succeed").toBe(200);
      const result: { items: Array<{ line_id: string }> } = await response.json();
      return result.items;
    };

    const submitAndFollow = async (path: string, fields: Record<string, string>, destination: string) => {
      const commandPromise = page.waitForResponse(
        (response) =>
          response.request().isNavigationRequest() &&
          response.request().method() === "POST" &&
          new URL(response.url()).pathname === new URL(path, page.url()).pathname,
      );
      const documentPromise = page.waitForResponse((response) => {
        const request = response.request();
        if (!request.isNavigationRequest()) return false;
        const pathname = new URL(response.url()).pathname;
        return (
          (request.method() === "GET" && request.redirectedFrom()?.method() === "POST" && pathname === destination) ||
          (request.method() === "POST" && pathname === new URL(path, page.url()).pathname && response.status() !== 302)
        );
      });
      // Native document submission exposes the command and its followed redirect separately.
      await page.evaluate(
        ({ path, fields }) => {
          const form = document.createElement("form");
          form.method = "post";
          form.action = path;
          for (const [name, value] of Object.entries(fields)) {
            const input = document.createElement("input");
            input.type = "hidden";
            input.name = name;
            input.value = value;
            form.append(input);
          }
          document.body.append(form);
          form.submit();
        },
        { path, fields },
      );
      const [command, documentResponse] = await Promise.all([commandPromise, documentPromise]);
      expect(command.status(), "mutation command must redirect successfully").toBe(302);
      const location = new URL(command.headers().location, page.url());
      expect(location.pathname).toBe(destination);
      expect(location.searchParams.get("afterWrite"), "the redirect must carry what the write returned").toBeTruthy();
      expect(documentResponse, "redirect must return a document").not.toBeNull();
      expect(documentResponse!.status(), "receipt-bearing destination must succeed").toBe(200);
      expect(new URL(documentResponse!.url()).pathname).toBe(destination);
    };

    try {
      for (const destination of ["/account/sell-list", "/account/desk/offers"]) {
        await expectPageOk(page, itemPath);
        const productForm = page
          .locator('form:has(input[name="selectedOptions"]):has(input[name="productId"][value]:not([value=""]))')
          .first();
        const productId = await productForm.locator('input[name="productId"]').inputValue();
        const selectedOptions = await productForm.locator('input[name="selectedOptions"]').inputValue();
        const productSummary = await productForm.locator('input[name="productSummary"]').inputValue();
        await submitAndFollow(
          itemPath,
          {
            intent: "add-product-to-sell-list",
            productId,
            quantity: "1",
            selectedOptions,
            productSummary,
          },
          "/account/sell-list",
        );
        const productLines = await readLines();
        expect(productLines).toHaveLength(1);
        lineId = productLines[0].line_id;
        await expect(page.getByText("Your Sell List is empty", { exact: true })).toHaveCount(0);
        await expect(page.getByRole("heading", { name: "Review items", exact: true })).toBeVisible();
        if (destination === "/account/desk/offers") {
          await expectPageOk(page, destination);
          expect(await readLines()).toEqual(productLines);
        }
        await submitAndFollow(destination, { intent: "remove-sell-list-line", lineId }, destination);
        lineId = null;
        await expect(page.getByText("Your Sell List is empty", { exact: true })).toBeVisible();
        expect(await readLines()).toEqual([]);
      }
    } catch (error) {
      failures.push(error);
    }
    try {
      // Read back and remove only this journey's line, including after a failed destination.
      await expectPageOk(page, "/account/sell-list");
      const productLines = await readLines();
      if (lineId === null && productLines.length === 1) {
        lineId = productLines[0].line_id;
      }
      if (lineId !== null) {
        await submitAndFollow("/account/sell-list", { intent: "remove-sell-list-line", lineId }, "/account/sell-list");
      }
      await expect(page.getByText("Your Sell List is empty", { exact: true })).toBeVisible();
      expect(await readLines()).toEqual([]);
      await expectPageOk(page, "/account/desk/offers");
      await expect(page.getByText("Your Sell List is empty", { exact: true })).toBeVisible();
    } catch (error) {
      failures.push(error);
    }
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        `Sell List receipt journey or cleanup failed:\n${failures
          .map((error) => (error instanceof Error ? error.message : String(error)))
          .join("\n")}`,
      );
    }
  });

  test("signed-in presentation preferences persist across reloads and converge across sessions @marketplace-account", async ({
    page,
    browser,
  }, testInfo) => {
    test.skip(
      onCortenMarketplace,
      "opens the account menu as a button; the Corten marketplace's account menu is a summary disclosure",
    );
    test.setTimeout(120_000);

    await page.goto("/sign-in?returnTo=%2Faccount%2Fcart");
    const account = await authenticateAccount(page, testInfo);
    await expectAccountRouteReady(page, accountCriticalRoutes[0]);

    const colorTheme = await openAccountColorThemeControl(page);
    const persistedPreferences = await page.request.get("/api/identity/preferences");
    expect(persistedPreferences.status()).toBe(200);
    const persisted = (await persistedPreferences.json()) as { colorMode: string };
    await expect(colorTheme.locator(`input[data-theme-choice="${persisted.colorMode}"]`)).toBeChecked();
    for (const choice of accountColorModeChanges(persisted.colorMode)) {
      const preferencesResponse = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === "/api/identity/preferences" && response.request().method() === "PUT",
      );
      await colorTheme
        .locator("label")
        .filter({ hasText: new RegExp(`^${choice === "light" ? "Light" : "Dark"}$`) })
        .click();
      expect((await preferencesResponse).status()).toBe(200);
      await expect(colorTheme.locator(`input[data-theme-choice="${choice}"]`)).toBeChecked();
      await waitForPreferences(page, { colorMode: choice });
    }

    await expect(page.locator('[data-color-mode="dark"]').first()).toBeVisible();
    await waitForPreferences(page, { colorMode: "dark" });

    const reducedMotionResponse = await page.request.put("/api/identity/preferences", {
      headers: { "Idempotency-Key": crypto.randomUUID() },
      data: { reducedMotion: "always" },
    });
    expect(reducedMotionResponse.status()).toBe(200);
    await waitForPreferences(page, { colorMode: "dark", reducedMotion: "always" });

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.locator('[data-color-mode="dark"]').first()).toBeVisible();
    await expect(page.locator('[data-reduced-motion="true"]').first()).toBeVisible();

    const firstPaintResponse = await page.request.get("/account/cart");
    expect(firstPaintResponse.status()).toBeLessThan(400);
    const firstPaintHtml = await firstPaintResponse.text();
    expectFirstPaintChaseRoot(firstPaintHtml, { colorMode: "dark", reducedMotion: "true" });

    const origin = new URL(page.url()).origin;
    const secondContext = await browser.newContext({ baseURL: origin });
    try {
      const secondPage = await secondContext.newPage();
      await signInWithPassword(secondPage, origin, account);
      await expectAccountRouteReady(secondPage, accountCriticalRoutes[0]);
      await expect(secondPage.locator('[data-color-mode="dark"]').first()).toBeVisible();
      await expect(secondPage.locator('[data-reduced-motion="true"]').first()).toBeVisible();
    } finally {
      await secondContext.close();
    }
  });

  test("seeded seller can open Sales from the Seller Desk Jump to row @marketplace-seller", async ({ page }) => {
    await page.goto("/sign-in?returnTo=%2Faccount%2Fdesk");
    await signInWithPassword(page, new URL(page.url()).origin, marketplaceBrowserE2eSellerCredentials());
    await expectAccountRouteReady(page, { path: "/account/desk", heading: /^Seller Desk$/i, flow: "seller desk" });

    const jumpTo = page.getByRole("heading", { name: "Jump to", exact: true }).locator("xpath=ancestor::section[1]");
    const sales = jumpTo.getByRole("link", { name: "Sales", exact: true });
    await expect(sales).toBeVisible();
    await expect(sales).toHaveAttribute("href", "/account/sales");
    await sales.click();
    await expect(page).toHaveURL(/\/account\/sales$/);
    await expect(page.getByRole("heading", { name: "Sales", level: 1, exact: true })).toBeVisible();
  });

  test("listing inventory redraw keeps the same live status regions @marketplace-seller @mobile", async ({ page }) => {
    test.skip(!onCortenMarketplace, "This checks the Corten listing form's patch targets.");
    const path = "/account/listings/new";
    await page.goto("/sign-in?returnTo=%2Faccount%2Flistings%2Fnew");
    await signInWithPassword(page, new URL(page.url()).origin, marketplaceBrowserE2eSellerCredentials());
    await page.route(
      (url) => url.pathname === path,
      (route) => (route.request().method() === "GET" ? route.continue() : route.abort()),
    );
    await expectAccountRouteReady(page, { path, heading: /^Create a listing$/i, flow: "create listing" });

    const advanced = page.getByText("Use your own stock or limit buyers", { exact: true });
    const form = page.locator("main form[data-patch]").filter({
      has: advanced,
    });
    // What the form says about the stock, then what the seller takes home.
    const regions = form.getByRole("status");
    await expect(regions).toHaveCount(2);
    const notice = regions.first();
    await expect(notice).toHaveAttribute("aria-live", "polite");
    await expect(notice).toHaveText("");
    const before = await regions.elementHandles();
    await advanced.click();
    const inventory = form.getByRole("combobox", { name: /^Stock to use/ });
    const item = await inventory.locator('option:not([value=""])').first().getAttribute("value");
    if (!item) throw new Error("The seeded seller needs an inventory item to redraw the listing form.");
    const redrawn = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return (
        response.request().method() === "GET" &&
        url.pathname === path &&
        url.searchParams.get("inventoryItemId") === item &&
        url.searchParams.get("redraw") === "stock"
      );
    });
    await inventory.selectOption(item);
    expect((await redrawn).headers()["corten-patch"]).toBe("1");
    await expect(notice.getByText("Selling from your stock", { exact: true })).toBeVisible();
    await expect(regions).toHaveCount(2);
    for (const [index, initial] of before.entries()) {
      expect(await regions.nth(index).evaluate((current, first) => current === first, initial)).toBe(true);
    }
  });

  test("seeded seller can reach critical marketplace commerce surfaces including repricing @marketplace-seller", async ({
    page,
  }) => {
    test.setTimeout(120_000);

    await page.goto("/sign-in?returnTo=%2Faccount%2Fcart");
    await signInWithPassword(page, new URL(page.url()).origin, marketplaceBrowserE2eSellerCredentials());
    await expectAccountRouteReady(page, accountCriticalRoutes[0]);

    for (const route of accountCriticalRoutes) {
      await test.step(`open ${route.flow}`, async () => {
        await expectAccountRouteReady(page, route);
      });
    }
  });
});

function accountColorModeChanges(current: string): readonly ("light" | "dark")[] {
  if (!["system", "light", "dark"].includes(current)) throw new Error("Unknown persisted color mode");
  return current === "dark" ? ["light", "dark"] : ["dark"];
}
