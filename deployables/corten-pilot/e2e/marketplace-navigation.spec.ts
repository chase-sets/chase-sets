import { expect, test, type Locator, type Page, type TestInfo } from "@playwright/test";
import { captureResponsiveEvidence } from "@chase-sets/playwright-evidence";
import { signInWithPassword } from "./support/auth";
import { expectEarlyBackShowsItsPage } from "./support/early-back";
import { marketplaceBrowserE2eSeedContract, marketplaceBrowserE2eSellerCredentials } from "./support/seed-contract";
import { onCortenMarketplace, onDeployedMarketplace } from "./support/system";

// #9551: owner-manifest navigation for the seeded owner seller, whose permissions cover every
// Marketplace contribution. The unit parity and active matrices live in app/routes/layout.test.tsx.
const accountPath = "/account";
const notificationsPath = "/account/notifications";
const sellingChildren = ["Inventory", "Import", "Restock", "Listings", "Offer Matches", "Sales", "Shipping"];
const accountDestinations = [
  ["Payment methods", "/account/payment-methods"],
  ["Security", "/account/security"],
  ["Where you're signed in", "/account/sessions"],
  ["Connected agents", "/account/agents"],
  ["Your agreements", "/account/consents"],
] as const;

async function openAccountAt(page: Page, viewport: Readonly<{ width: number; height: number }>) {
  await page.setViewportSize(viewport);
  await page.goto("/", { waitUntil: "domcontentloaded" });
  await signInWithPassword(page, new URL(page.url()).origin, marketplaceBrowserE2eSellerCredentials());
  await page.goto(accountPath, { waitUntil: "domcontentloaded" });
  await expect(page).toHaveURL(/\/account$/);
}

function topNav(page: Page) {
  return page.getByRole("navigation", { name: "Primary navigation" });
}

function bottomNav(page: Page) {
  return page.locator("nav.fixed.inset-x-0.bottom-0");
}

// Every rendered navigation control must sit inside the viewport, and every label glyph and icon must sit
// inside the control's overflow-hidden clip box. `compression` records how far flex shrinking ate into the
// control's own padding; it is reported, not asserted, because it does not hide content.
async function expectUnclipped(region: Locator, testInfo: TestInfo, name: string) {
  const controls = await region.evaluate((root) =>
    [...root.querySelectorAll("a, button, summary")]
      .filter((element) => element.closest("details:not([open]) > div") === null && element.checkVisibility())
      .map((element) => {
        const box = element.getBoundingClientRect();
        const walker = element.ownerDocument.createTreeWalker(element, NodeFilter.SHOW_TEXT);
        const parts: DOMRect[] = [...element.querySelectorAll("svg")].map((icon) => icon.getBoundingClientRect());
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (!node.textContent?.trim() || !(node.parentElement?.checkVisibility() ?? false)) continue;
          if (node.parentElement?.closest(".sr-only")) continue;
          const range = element.ownerDocument.createRange();
          range.selectNodeContents(node);
          parts.push(range.getBoundingClientRect());
        }
        return {
          label: element.textContent?.trim() ?? "",
          left: box.left,
          right: box.right,
          width: box.width,
          compression: element.scrollWidth - element.clientWidth,
          hiddenContent: parts.filter(
            (part) => part.width > 0 && (part.left < box.left - 0.5 || part.right > box.right + 0.5),
          ).length,
        };
      }),
  );
  const viewportWidth = region.page().viewportSize()!.width;
  await testInfo.attach(`${name}-control-geometry`, {
    body: JSON.stringify({ viewportWidth, controls }, null, 2),
    contentType: "application/json",
  });
  expect(controls.length).toBeGreaterThan(0);
  expect(
    controls.filter((control) => control.width <= 0 || control.left < 0 || control.right > viewportWidth + 0.5),
    `${name} controls outside the viewport`,
  ).toEqual([]);
  expect(
    controls.filter((control) => control.hiddenContent > 0),
    `${name} clipped labels or icons`,
  ).toEqual([]);
}

async function expectNotificationsRoute(page: Page) {
  await expect(page).toHaveURL(new RegExp(`${notificationsPath}$`));
  await expect(page.getByRole("heading", { level: 1, name: "Notifications", exact: true })).toBeVisible();
  await expect(page.getByRole("dialog")).toHaveCount(0);
}

async function expectPopulatedBottomNav(page: Page, testInfo: TestInfo, viewportWidth: number) {
  const bottom = bottomNav(page);
  await expect(bottom).toBeVisible();
  for (const label of ["Browse", "Alerts", "Money"]) {
    await expect(bottom.getByRole("link", { name: label, exact: true }), label).toBeVisible();
  }
  await expect(bottom.getByRole("link", { name: /^Buy Cart/ })).toBeVisible();
  await expect(bottom.getByRole("link", { name: "Money", exact: true })).toHaveAttribute("href", "/account/desk/money");
  const topLevel = await bottom.evaluate(
    (root) =>
      [...root.querySelectorAll("a, details")].filter((element) => !element.parentElement?.closest("details")).length,
  );
  expect(topLevel, "Marketplace packs the bottom bar to five items").toBe(5);
  await expectUnclipped(bottom, testInfo, `bottom-nav-${viewportWidth}`);
}

async function expectBottomNavInteractions(page: Page) {
  const bottom = bottomNav(page);
  const sellGroup = bottom.locator("details").filter({ has: page.locator(":scope > summary", { hasText: /^Sell$/ }) });
  const sell = sellGroup.locator(":scope > summary");
  await sell.click();
  await expect(sellGroup).toHaveAttribute("open", "");
  for (const label of sellingChildren) {
    await expect(sellGroup.getByRole("link", { name: label, exact: true }), label).toBeVisible();
  }
  await sell.click();
  await expect(sellGroup).not.toHaveAttribute("open", "");
  await sell.focus();
  await page.keyboard.press("Enter");
  await expect(sellGroup).toHaveAttribute("open", "");
  await expect(sell).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(sellGroup).not.toHaveAttribute("open", "");

  await page.getByRole("button", { name: "Account menu" }).click();
  const accountMenu = page.getByRole("dialog", { name: "Account menu" });
  for (const [label, href] of accountDestinations) {
    await expect(accountMenu.getByRole("link", { name: label, exact: true }), label).toHaveAttribute("href", href);
  }
  await page.keyboard.press("Escape");
  await expect(accountMenu).toHaveCount(0);

  await bottom.getByRole("link", { name: "Alerts", exact: true }).click();
  await expectNotificationsRoute(page);

  await page.goto(accountPath, { waitUntil: "domcontentloaded" });
  await bottom.getByRole("link", { name: "Alerts", exact: true }).focus();
  await page.keyboard.press("Enter");
  await expectNotificationsRoute(page);
}

test.describe("marketplace page wait", () => {
  test("says the next page is on its way while it is slow @marketplace-browse", async ({ page }) => {
    test.skip(!onCortenMarketplace, "the line is the Corten layouts' own, drawn while their <main> is busy");
    const wait = () =>
      page.locator("main").evaluate((main) => {
        const line = getComputedStyle(main, "::before");
        return line.content === "none" ? "none" : line.opacity === "1" ? "shown" : "waiting";
      });
    let arrive: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    const { routePath } = marketplaceBrowserE2eSeedContract.itemDetail;
    await page.goto(`/search?q=${encodeURIComponent("charizard 4/102")}`);
    const detail = page.locator(`#results a[href="${routePath}"]`).filter({ visible: true }).first();
    await expect(detail).toBeVisible();
    expect(await wait()).toBe("none");
    await page.route(
      (url) => url.pathname === routePath,
      async (route) => {
        await held;
        await route.continue();
      },
    );
    try {
      await detail.click();
      await expect.poll(wait).toBe("shown");
      await expect(detail, "the page that was left stays up meanwhile").toBeVisible();
    } finally {
      arrive();
    }
    await expect(page).toHaveURL(new URL(routePath, page.url()).href);
    await expect(detail).toHaveCount(0);
    await expect.poll(wait).toBe("none");
  });
});

test.describe("marketplace early Back", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("Back before the next page has loaded shows the page it names @marketplace-seller @browser-e2e-seed", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace || onDeployedMarketplace, "Uses only the local Corten marketplace binary.");
    await expectEarlyBackShowsItsPage(page);
  });
});

test.describe("marketplace shell menus", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("a menu closes when its link is followed, on a press outside and on Escape @marketplace-account @browser-e2e-seed", async ({
    page,
  }) => {
    test.skip(!onCortenMarketplace, "the Corten marketplace's menus are <details> its shell keeps between pages");
    await openAccountAt(page, { width: 390, height: 844 });
    const menu = page.locator("details[data-shell-menu]").filter({ has: page.getByLabel("Account menu") });
    const button = menu.locator(":scope > summary");
    // The script is in place once a press outside closes the menu; before that the page is still loading.
    await expect(async () => {
      if (!(await menu.evaluate((details: HTMLDetailsElement) => details.open))) await button.click();
      // The open menu covers the middle of the heading, so the press is at its start.
      await page.getByRole("heading", { level: 1 }).click({ position: { x: 4, y: 4 } });
      await expect(menu).not.toHaveAttribute("open", "", { timeout: 500 });
    }).toPass();

    // Account pages share their shell, so nothing but the script closes the menu between them.
    await button.click();
    await menu.getByRole("link", { name: "Security", exact: true }).click();
    await expect(page).toHaveURL(/\/account\/security$/);
    await expect(menu).not.toHaveAttribute("open", "");

    await button.click();
    await menu.getByRole("link", { name: "Payment methods", exact: true }).focus();
    await page.keyboard.press("Escape");
    await expect(menu).not.toHaveAttribute("open", "");
    await expect(button).toBeFocused();
  });
});

test.describe("marketplace owner navigation", () => {
  test("records Marketplace owner navigation at 1280x900 @marketplace-account @browser-e2e-seed", async ({
    page,
  }, testInfo) => {
    test.skip(
      onCortenMarketplace,
      "locates marketplace-web's 'Primary navigation' nav and its bottom bar classes; the Corten marketplace labels and styles its navs differently",
    );
    await openAccountAt(page, { width: 1280, height: 900 });
    const top = topNav(page);
    await expect(top).toBeVisible();
    for (const label of [
      "Browse",
      "Purchases",
      "Seller Desk",
      "Sell List",
      "Pricing",
      "Channels",
      "Money",
      "Support",
      "Notifications",
    ]) {
      await expect(top.getByRole("link", { name: label, exact: true }), label).toBeVisible();
    }
    await expect(top.getByRole("link", { name: "Money", exact: true })).toHaveAttribute("href", "/account/desk/money");
    await expect(top.getByRole("link", { name: /^Buy Cart/ })).toBeVisible();
    await expectUnclipped(top, testInfo, "top-nav-1280");
    await captureResponsiveEvidence({ page, testInfo, claimId: "marketplace-navigation-desktop-1280" });

    const sell = top.getByRole("button", { name: "Sell", exact: true });
    await sell.click();
    await expect(sell).toHaveAttribute("aria-expanded", "true");
    const sellPopup = page.locator(`[id="${await sell.getAttribute("aria-controls")}"]`);
    for (const label of sellingChildren) {
      await expect(sellPopup.getByRole("link", { name: label, exact: true }), label).toBeVisible();
    }
    await page.keyboard.press("Escape");
    await expect(sell).toHaveAttribute("aria-expanded", "false");
    await expect(sell).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(sell).toHaveAttribute("aria-expanded", "true");
    await expect(sellPopup.getByRole("link", { name: "Inventory", exact: true })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(sell).toBeFocused();

    await page.getByRole("button", { name: "Account menu" }).click();
    const accountMenu = page.getByRole("menu", { name: "Account menu" });
    for (const [label, href] of accountDestinations) {
      await expect(accountMenu.getByRole("menuitem", { name: label, exact: true }), label).toHaveAttribute(
        "href",
        href,
      );
    }
    await page.keyboard.press("Escape");
    await expect(accountMenu).toHaveCount(0);

    await top.getByRole("link", { name: "Notifications", exact: true }).click();
    await expectNotificationsRoute(page);
    await expect(top.getByRole("link", { name: "Notifications", exact: true })).toHaveAttribute("aria-current", "page");

    await page.goto(accountPath, { waitUntil: "domcontentloaded" });
    await top.getByRole("link", { name: "Notifications", exact: true }).focus();
    await page.keyboard.press("Enter");
    await expectNotificationsRoute(page);
  });

  test("records Marketplace owner navigation at 360x800 @marketplace-account @browser-e2e-seed", async ({
    page,
  }, testInfo) => {
    test.skip(
      onCortenMarketplace,
      "locates marketplace-web's 'Primary navigation' nav and its bottom bar classes; the Corten marketplace labels and styles its navs differently",
    );
    await openAccountAt(page, { width: 360, height: 800 });
    await expectPopulatedBottomNav(page, testInfo, 360);
    await captureResponsiveEvidence({ page, testInfo, claimId: "marketplace-navigation-mobile-360" });
    await expectBottomNavInteractions(page);
  });

  test("records Marketplace owner navigation at 390x844 @marketplace-account @browser-e2e-seed", async ({
    page,
  }, testInfo) => {
    test.skip(
      onCortenMarketplace,
      "locates marketplace-web's 'Primary navigation' nav and its bottom bar classes; the Corten marketplace labels and styles its navs differently",
    );
    await openAccountAt(page, { width: 390, height: 844 });
    await expectPopulatedBottomNav(page, testInfo, 390);
    await captureResponsiveEvidence({ page, testInfo, claimId: "marketplace-navigation-mobile-390" });
    await expectBottomNavInteractions(page);
  });
});
